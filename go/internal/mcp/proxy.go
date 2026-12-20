package mcp

// proxy.go is the single-server MCP proxy skeleton (design §4, §5.2, §7.1):
// every registered upstream gets one /mcp/{server} entry, requests are
// forwarded byte-for-byte with the proxy only validating the entry contract,
// choosing an account, and injecting that account's credential headers.

import (
	"bytes"
	"context"
	"encoding/json"

	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"sort"
	"sync"
	"time"

	"agentfacade/internal/headers"
	"agentfacade/internal/store"
)

// Store is the read face the proxy needs. *store.Store satisfies it; tests
// inject a real store opened on a temporary data dir.
type Store interface {
	GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
}

// Proxy forwards one MCP server's traffic. Store/Logger/Client are injected so
// the handler stays testable with an httptest upstream and a temporary store.
type Proxy struct {
	Store  Store
	Logger *slog.Logger
	Client *http.Client

	// Plugins is the MCP auth plugin face (design §5.3). Nil means oauth
	// servers answer missing_auth_plugin instead of sending an
	// unauthenticated request.
	Plugins AuthPlugins

	sessions     *sessionStore
	sessionsOnce sync.Once
	flights      refreshFlights
}

// NewProxy builds the production handler. A nil client means the process
// default; the per-server timeout comes from the request context instead of a
// client-wide deadline so SSE streams can still be bounded by timeout_ms.
func NewProxy(st Store, logger *slog.Logger, client *http.Client) *Proxy {
	if logger == nil {
		logger = slog.Default()
	}
	if client == nil {
		client = http.DefaultClient
	}
	return &Proxy{Store: st, Logger: logger, Client: client}
}

type era int

const (
	eraModern era = iota
	eraLegacyInitialize
	eraLegacySession
)

type rpcRequest struct {
	id      json.RawMessage
	hasID   bool
	method  string
	params  json.RawMessage
	rawBody []byte
}

type proxyError struct {
	status  int
	code    int
	message string
	data    any
}

func (e *proxyError) write(w http.ResponseWriter, id json.RawMessage) {
	writeRPCError(w, e.status, id, e.code, e.message, e.data)
}

func invalidParams(message string) *proxyError {
	return &proxyError{status: http.StatusBadRequest, code: codeInvalidParams, message: message}
}

func invalidRequest(message string) *proxyError {
	return &proxyError{status: http.StatusBadRequest, code: codeInvalidRequest, message: message}
}

func unsupportedProtocol(version string) *proxyError {
	data := map[string]any{"supported": supportedVersionList()}
	if version != "" {
		data["requested"] = version
	}
	return &proxyError{
		status:  http.StatusBadRequest,
		code:    codeUnsupportedProtocolVersion,
		message: "unsupported protocol version",
		data:    data,
	}
}

func headerMismatch(message string) *proxyError {
	return &proxyError{status: http.StatusBadRequest, code: codeHeaderMismatch, message: message}
}

func invalidSession() *proxyError {
	return &proxyError{
		status:  http.StatusBadRequest,
		code:    codeInvalidRequest,
		message: "invalid or expired session",
		data:    map[string]any{"type": "InvalidSession"},
	}
}

func (p *Proxy) logger() *slog.Logger {
	if p.Logger != nil {
		return p.Logger
	}
	return slog.Default()
}

func (p *Proxy) sessionStore() *sessionStore {
	p.sessionsOnce.Do(func() {
		if p.sessions == nil {
			p.sessions = newSessionStore()
		}
	})
	return p.sessions
}

// ServeHTTP handles one /mcp/{server} request. The HTTP API layer resolves the
// path segment and wraps this in the gateway API KEY middleware; the proxy
// itself owns the MCP entry contract.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request, serverID string) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeRPCError(w, http.StatusMethodNotAllowed, nil, codeInvalidRequest, "only POST is supported", nil)
		return
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) {
			writeRPCError(w, http.StatusForbidden, nil, codeInvalidRequest, "origin not allowed", nil)
			return
		}
	}
	if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || !strings.EqualFold(media, "application/json") {
		writeRPCError(w, http.StatusUnsupportedMediaType, nil, codeInvalidRequest, "content-type must be application/json", nil)
		return
	}
	if !acceptsMCPStream(r.Header.Values("Accept")) {
		writeRPCError(w, http.StatusNotAcceptable, nil, codeInvalidRequest,
			"accept must include application/json and text/event-stream", nil)
		return
	}

	srv, found, err := p.lookupServer(r.Context(), serverID)
	if err != nil {
		p.logger().Warn("mcp server read failed", "server", serverID)
		writeRPCError(w, http.StatusInternalServerError, nil, codeInternalError, "mcp server read failed", nil)
		return
	}
	if !found || !srv.Enabled {
		writeRPCError(w, http.StatusNotFound, nil, codeServerNotFound, "unknown mcp server", nil)
		return
	}

	body, err := io.ReadAll(r.Body)
	if err != nil {
		writeRPCError(w, http.StatusBadRequest, nil, codeParseError, "parse error", nil)
		return
	}
	req, perr := parseRPCRequest(body)
	if perr != nil {
		perr.write(w, req.id)
		return
	}
	// Notifications are accepted but never forwarded: the proxy has no
	// client-notification business to perform (design §4.1).
	if !req.hasID {
		writeAccepted(w)
		return
	}

	requestEra := eraOf(r, req)
	switch requestEra {
	case eraLegacyInitialize:
		if perr := validateLegacyInitialize(req); perr != nil {
			perr.write(w, req.id)
			return
		}
	case eraLegacySession:
		if perr := p.validateLegacySession(r.Context(), srv, r); perr != nil {
			perr.write(w, req.id)
			return
		}
	default:
		if perr := validateModern(r, req); perr != nil {
			perr.write(w, req.id)
			return
		}
	}

	cred, perr := p.selectCredential(r.Context(), srv)
	if perr != nil {
		perr.write(w, req.id)
		return
	}

	var session *sessionEntry
	if requestEra == eraLegacySession {
		entry, ok := p.sessionStore().Lookup(srv.ID, strings.TrimSpace(r.Header.Get(HeaderSessionID)))
		if !ok {
			invalidSession().write(w, req.id)
			return
		}
		session = &entry
	}
	p.forward(w, r, srv, req, requestEra, cred, session)
}

func (p *Proxy) lookupServer(ctx context.Context, serverID string) (store.McpServerRow, bool, error) {
	if p.Store == nil || serverID == "" {
		return store.McpServerRow{}, false, nil
	}
	return p.Store.GetMcpServer(ctx, serverID)
}

func parseRPCRequest(body []byte) (rpcRequest, *proxyError) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return rpcRequest{}, &proxyError{status: http.StatusBadRequest, code: codeParseError, message: "parse error"}
	}
	if trimmed[0] == '[' {
		return rpcRequest{}, invalidRequest("batch requests are not supported")
	}
	if trimmed[0] != '{' {
		return rpcRequest{}, &proxyError{status: http.StatusBadRequest, code: codeParseError, message: "parse error"}
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return rpcRequest{}, &proxyError{status: http.StatusBadRequest, code: codeParseError, message: "parse error"}
	}
	req := rpcRequest{rawBody: body}
	if raw, ok := obj["id"]; ok {
		req.hasID = true
		req.id = raw
	}
	if raw, ok := obj["jsonrpc"]; !ok {
		return req, invalidRequest("invalid jsonrpc version")
	} else {
		var version string
		if err := json.Unmarshal(raw, &version); err != nil || version != "2.0" {
			return req, invalidRequest("invalid jsonrpc version")
		}
	}
	rawMethod, ok := obj["method"]
	if !ok {
		return req, invalidRequest("missing method")
	}
	if err := json.Unmarshal(rawMethod, &req.method); err != nil || strings.TrimSpace(req.method) == "" {
		return req, invalidRequest("invalid method")
	}
	req.params = obj["params"]
	return req, nil
}

func eraOf(r *http.Request, req rpcRequest) era {
	if req.method == "initialize" {
		return eraLegacyInitialize
	}
	version := strings.TrimSpace(r.Header.Get(HeaderProtocolVersion))
	session := strings.TrimSpace(r.Header.Get(HeaderSessionID))
	if isLegacyProtocolVersion(version) || session != "" {
		return eraLegacySession
	}
	return eraModern
}

func validateLegacyInitialize(req rpcRequest) *proxyError {
	params, perr := paramsObject(req.params)
	if perr != nil {
		return perr
	}
	raw, ok := params["protocolVersion"]
	if !ok {
		return unsupportedProtocol("")
	}
	var version string
	if err := json.Unmarshal(raw, &version); err != nil || !isLegacyProtocolVersion(version) {
		return unsupportedProtocol(version)
	}
	return nil
}

func (p *Proxy) validateLegacySession(ctx context.Context, srv store.McpServerRow, r *http.Request) *proxyError {
	sessionID := strings.TrimSpace(r.Header.Get(HeaderSessionID))
	if sessionID == "" {
		return invalidSession()
	}
	if _, ok := p.sessionStore().Lookup(srv.ID, sessionID); !ok {
		return invalidSession()
	}
	return nil
}

func validateModern(r *http.Request, req rpcRequest) *proxyError {
	version := strings.TrimSpace(r.Header.Get(HeaderProtocolVersion))
	if version == "" {
		return invalidParams("missing MCP-Protocol-Version header")
	}
	if version != ModernProtocolVersion {
		return unsupportedProtocol(version)
	}
	params, perr := paramsObject(req.params)
	if perr != nil {
		return perr
	}
	meta, perr := objectAt(params, "_meta")
	if perr != nil {
		return perr
	}
	rawVersion, ok := meta[MetaKeyProtocolVersion]
	if !ok {
		return invalidParams("missing protocolVersion in params._meta")
	}
	var metaVersion string
	if err := json.Unmarshal(rawVersion, &metaVersion); err != nil {
		return invalidParams("protocolVersion in params._meta must be a string")
	}
	if metaVersion != ModernProtocolVersion {
		return unsupportedProtocol(metaVersion)
	}
	rawCaps, ok := meta[MetaKeyClientCapabilities]
	if !ok {
		return invalidParams("missing clientCapabilities in params._meta")
	}
	var caps map[string]json.RawMessage
	if err := json.Unmarshal(rawCaps, &caps); err != nil || caps == nil {
		return invalidParams("clientCapabilities in params._meta must be an object")
	}
	if headerMethod := strings.TrimSpace(r.Header.Get(HeaderMethod)); headerMethod == "" || headerMethod != req.method {
		return headerMismatch("Mcp-Method does not match the request body")
	}
	expectedName := ""
	switch req.method {
	case "tools/call", "prompts/get":
		expectedName = stringAt(params, "name")
	case "resources/read":
		expectedName = stringAt(params, "uri")
	}
	if expectedName != "" || req.method == "tools/call" || req.method == "prompts/get" || req.method == "resources/read" {
		if headerName := strings.TrimSpace(r.Header.Get(HeaderName)); headerName == "" || headerName != expectedName {
			return headerMismatch("Mcp-Name does not match the request body")
		}
	}
	return nil
}

func paramsObject(raw json.RawMessage) (map[string]json.RawMessage, *proxyError) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, invalidParams("params must be an object")
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(raw, &params); err != nil || params == nil {
		return nil, invalidParams("params must be an object")
	}
	return params, nil
}

func objectAt(params map[string]json.RawMessage, key string) (map[string]json.RawMessage, *proxyError) {
	raw, ok := params[key]
	if !ok {
		return nil, invalidParams("missing params." + key)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return nil, invalidParams("params." + key + " must be an object")
	}
	return obj, nil
}

func stringAt(params map[string]json.RawMessage, key string) string {
	raw, ok := params[key]
	if !ok {
		return ""
	}
	var v string
	if err := json.Unmarshal(raw, &v); err != nil {
		return ""
	}
	return v
}

func acceptsMCPStream(values []string) bool {
	jsonOK, streamOK := false, false
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			media, _, err := mime.ParseMediaType(strings.TrimSpace(part))
			if err != nil {
				continue
			}
			switch strings.ToLower(media) {
			case "application/json":
				jsonOK = true
			case "text/event-stream":
				streamOK = true
			}
		}
	}
	return jsonOK && streamOK
}

type credential struct {
	accountID string
	key       string
	// oauth marks the plugin-authenticated branch: only cred.headers cross to
	// the upstream, and the platform header templates stay unused (design
	// §5.3: the two auth modes never mix).
	oauth   bool
	headers map[string]string
	// pluginID is the auth plugin a refresh goes back to.
	pluginID string
}

func (p *Proxy) selectCredential(ctx context.Context, srv store.McpServerRow) (credential, *proxyError) {
	switch strings.TrimSpace(srv.AuthMode) {
	case "oauth":
		pluginID, perr := p.authPluginFor(srv)
		if perr != nil {
			return credential{}, perr
		}
		cred, perr := p.selectOAuthCredential(ctx, srv, pluginID)
		if perr != nil {
			return credential{}, perr
		}
		cred.pluginID = pluginID
		return cred, nil
	case "", "api_key":
	default:
		return credential{}, &proxyError{
			status:  http.StatusBadGateway,
			code:    codeMissingCredential,
			message: "mcp credential unavailable",
			data:    map[string]any{"reason": "unsupported_auth_mode"},
		}
	}
	if p.Store == nil {
		return credential{}, missingCredential()
	}
	rows, err := p.Store.ListProviders(ctx)
	if err != nil {
		return credential{}, &proxyError{
			status:  http.StatusInternalServerError,
			code:    codeInternalError,
			message: "mcp account read failed",
		}
	}
	for _, row := range rows {
		if row.Platform != srv.ID || !row.Enabled {
			continue
		}
		key, err := p.apiKeyOf(ctx, row.ID)
		if err != nil {
			return credential{}, &proxyError{
				status:  http.StatusInternalServerError,
				code:    codeInternalError,
				message: "mcp credential read failed",
			}
		}
		if key != "" {
			return credential{accountID: row.ID, key: key}, nil
		}
	}
	return credential{}, missingCredential()
}

func missingCredential() *proxyError {
	return &proxyError{
		status:  http.StatusBadGateway,
		code:    codeMissingCredential,
		message: "mcp credential unavailable",
		data:    map[string]any{"reason": "missing_credential"},
	}
}

// apiKeyOf reads the account's key:provider:<id>:key slot. The value is
// consumed only for header rendering and never logged or echoed in an error.
func (p *Proxy) apiKeyOf(ctx context.Context, accountID string) (string, error) {
	rec, found, err := p.Store.GetSecret(ctx, "key:provider:"+accountID+":key")
	if err != nil || !found {
		return "", err
	}
	var values map[string]any
	if err := json.Unmarshal([]byte(rec.Data), &values); err != nil {
		return "", nil // a broken row reads as no key, matching getSecret
	}
	for _, field := range []string{"apiKey", "value"} {
		if v, ok := values[field].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v), nil
		}
	}
	return "", nil
}

type headerTemplate struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

func serverHeaderTemplates(raw string) []headerTemplate {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var in []headerTemplate
	if err := json.Unmarshal([]byte(raw), &in); err != nil {
		return nil
	}
	out := make([]headerTemplate, 0, len(in))
	for _, t := range in {
		if strings.TrimSpace(t.Name) == "" || t.Value == "" {
			continue
		}
		if strings.ContainsAny(t.Name, "\r\n:") || strings.ContainsAny(t.Value, "\r\n") {
			continue
		}
		out = append(out, t)
	}
	return out
}

func (p *Proxy) forward(w http.ResponseWriter, r *http.Request, srv store.McpServerRow, req rpcRequest, requestEra era, cred credential, session *sessionEntry) {
	ctx := r.Context()
	timeout := time.Duration(srv.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	build := func(c credential) (*http.Request, []string, error) {
		outReq, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, bytes.NewReader(req.rawBody))
		if err != nil {
			return nil, nil, err
		}
		return outReq, p.applyUpstreamHeaders(outReq, r.Header, srv, c, requestEra, session), nil
	}

	outReq, injected, err := build(cred)
	if err != nil {
		writeRPCError(w, http.StatusBadGateway, req.id, codeUpstreamUnavailable, "upstream unavailable", nil)
		return
	}
	p.logger().Info("mcp request",
		"server", srv.ID,
		"account", cred.accountID,
		"method", req.method,
		"injected_headers", injected,
	)

	resp, err := p.Client.Do(outReq)
	if err != nil {
		p.logger().Warn("mcp upstream request failed", "server", srv.ID, "account", cred.accountID, "method", req.method)
		writeRPCError(w, http.StatusBadGateway, req.id, codeUpstreamUnavailable, "upstream unavailable", nil)
		return
	}
	if cred.oauth && resp.StatusCode == http.StatusUnauthorized {
		// oauth 401: refresh once per server+account (concurrent requests join
		// the same refresh) and retry the original request exactly once. A
		// failed refresh must not resend with the stale token.
		challenge := resp.Header.Get("WWW-Authenticate")
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		headers, ok := p.refresh(ctx, cred.pluginID, srv, cred.accountID, challenge)
		if !ok {
			p.logger().Warn("mcp oauth refresh rejected",
				"server", srv.ID, "account", cred.accountID, "plugin", cred.pluginID)
			writeRPCError(w, http.StatusBadGateway, req.id, codeMissingCredential,
				"mcp credential unavailable", map[string]any{"reason": "oauth_refresh_failed"})
			return
		}
		cred.headers = headers
		outReq, injected, err = build(cred)
		if err != nil {
			writeRPCError(w, http.StatusBadGateway, req.id, codeUpstreamUnavailable, "upstream unavailable", nil)
			return
		}
		p.logger().Info("mcp request retried after oauth refresh",
			"server", srv.ID,
			"account", cred.accountID,
			"method", req.method,
			"injected_headers", injected,
		)
		resp, err = p.Client.Do(outReq)
		if err != nil {
			p.logger().Warn("mcp upstream request failed", "server", srv.ID, "account", cred.accountID, "method", req.method)
			writeRPCError(w, http.StatusBadGateway, req.id, codeUpstreamUnavailable, "upstream unavailable", nil)
			return
		}
		// A second 401 falls through as the upstream's own response: the
		// gateway does not loop refreshes.
	}
	defer resp.Body.Close()

	if requestEra == eraLegacyInitialize {
		p.forwardInitialize(w, req.id, srv, resp)
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if isEventStream(contentType) {
		p.forwardSSE(w, resp, contentType)
		return
	}
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	w.WriteHeader(resp.StatusCode)
	_, copyErr := io.Copy(w, resp.Body)
	if copyErr == nil {
		p.logger().Info("mcp response", "server", srv.ID, "account", cred.accountID, "method", req.method, "status", resp.StatusCode)
	}
}

func (p *Proxy) applyUpstreamHeaders(outReq *http.Request, client http.Header, srv store.McpServerRow, cred credential, requestEra era, session *sessionEntry) []string {
	for name, values := range client {
		lower := strings.ToLower(name)
		// The client-held session id never crosses to the upstream: legacy
		// requests carry the recorded upstream id below, modern requests carry
		// none at all.
		if lower == strings.ToLower(HeaderSessionID) {
			continue
		}
		if !forwardableHeader(lower) {
			continue
		}
		for _, value := range values {
			outReq.Header.Add(name, value)
		}
	}
	if cred.oauth {
		// oauth mode sends exactly the plugin's headers: the platform template
		// and the account API key belong to the other mode and must not leak
		// into an OAuth request (design §5.3 last paragraph).
		injected := make([]string, 0, len(cred.headers))
		for name, value := range cred.headers {
			outReq.Header.Set(name, value)
			injected = append(injected, name)
		}
		sort.Strings(injected)
		if requestEra == eraLegacySession && session != nil && session.upstreamSessionID != "" {
			outReq.Header.Set(HeaderSessionID, session.upstreamSessionID)
		}
		return injected
	}
	templates := serverHeaderTemplates(srv.Headers)
	injected := make([]string, 0, len(templates))
	if len(templates) > 0 {
		rendered := headers.Render(
			templatesToHeaders(templates),
			headers.Vars{APIKey: cred.key, HasAPIKey: true},
		)
		for _, t := range rendered {
			outReq.Header.Set(t.Name, t.Value)
			injected = append(injected, t.Name)
		}
	}
	if requestEra == eraLegacySession && session != nil && session.upstreamSessionID != "" {
		outReq.Header.Set(HeaderSessionID, session.upstreamSessionID)
	}
	return injected
}

func templatesToHeaders(in []headerTemplate) []headers.Template {
	out := make([]headers.Template, len(in))
	for i, t := range in {
		out[i] = headers.Template{Name: t.Name, Value: t.Value}
	}
	return out
}

func forwardableHeader(lower string) bool {
	// Only MCP protocol / content-negotiation / safe client headers cross.
	// Authorization, x-api-key, Cookie, hop-by-hop headers and agentfacade_*
	// stay with the gateway; injected templates are applied afterwards.
	switch lower {
	case "content-type", "accept", "user-agent":
		return true
	}
	return strings.HasPrefix(lower, "mcp-")
}

func (p *Proxy) forwardInitialize(w http.ResponseWriter, id json.RawMessage, srv store.McpServerRow, resp *http.Response) {
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		writeRPCError(w, http.StatusBadGateway, id, codeUpstreamUnavailable, "upstream unavailable", nil)
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if initializeSucceeded(resp.StatusCode, contentType, body) {
		upstreamSession := strings.TrimSpace(resp.Header.Get(HeaderSessionID))
		entry := p.sessionStore().Create(srv.ID, upstreamSession)
		w.Header().Set(HeaderSessionID, entry.id)
	}
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

func initializeSucceeded(status int, contentType string, body []byte) bool {
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		return false
	}
	if media, _, err := mime.ParseMediaType(contentType); err == nil && !strings.EqualFold(media, "application/json") {
		return false
	}
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return false
	}
	return envelope.Result != nil && envelope.Error == nil
}

func isEventStream(contentType string) bool {
	media, _, err := mime.ParseMediaType(contentType)
	return err == nil && strings.EqualFold(media, "text/event-stream")
}

func (p *Proxy) forwardSSE(w http.ResponseWriter, resp *http.Response, contentType string) {
	if contentType == "" {
		contentType = "text/event-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(resp.StatusCode)
	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			return
		}
	}
}
