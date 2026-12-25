package agentchat

// self_mcp.go exposes the panel chat tool registry as the gateway's own
// built-in MCP server at /mcp/agentfacade. The entry contract mirrors the
// /mcp/{server} proxy (Content-Type/Accept negotiation, modern 2026-07-28
// headers, legacy initialize/session era, notification 202) but the tools
// run locally through the same registry snapshot the chat loop builds, so a
// harness registers one server and gets the gateway's own tools.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"agentfacade/internal/mcp"
)

// SelfMCPServerID is the reserved id of the built-in MCP entry. User MCP
// servers may not register under it, so /mcp/agentfacade always means this
// handler and never a stored upstream row.
const SelfMCPServerID = "agentfacade"

const (
	selfMCPCodeParseError     = -32700
	selfMCPCodeInvalidRequest = -32600
	selfMCPCodeMethodNotFound = -32601
	selfMCPCodeInvalidParams  = -32602
	selfMCPCodeInternalError  = -32603
)

// selfMCPLegacyVersions mirrors the legacy protocol versions the proxy
// entry accepts in initialize, in the order it advertises them back.
var selfMCPLegacyVersions = []string{
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
}

func selfMCPIsLegacyVersion(v string) bool {
	for _, known := range selfMCPLegacyVersions {
		if v == known {
			return true
		}
	}
	return false
}

func selfMCPSupportedVersions() []string {
	out := make([]string, 0, len(selfMCPLegacyVersions)+1)
	out = append(out, mcp.ModernProtocolVersion)
	out = append(out, selfMCPLegacyVersions...)
	return out
}

// SelfMCPHandler is the /mcp/agentfacade handler. Sessions live on the
// Service, so every handler value built from one Service shares the legacy
// session table.
func (s *Service) SelfMCPHandler() http.Handler {
	return http.HandlerFunc(s.serveSelfMCP)
}

type selfMCPRPC struct {
	id     json.RawMessage
	hasID  bool
	method string
	params json.RawMessage
}

type selfMCPError struct {
	status  int
	code    int
	message string
	data    any
}

func (e *selfMCPError) write(w http.ResponseWriter, id json.RawMessage) {
	errObj := map[string]any{"code": e.code, "message": e.message}
	if e.data != nil {
		errObj["data"] = e.data
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      selfMCPRPCID(id),
		"error":   errObj,
	})
}

func selfMCPRPCID(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return json.RawMessage("null")
	}
	return raw
}

func selfMCPWriteResult(w http.ResponseWriter, id json.RawMessage, result any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      selfMCPRPCID(id),
		"result":  result,
	})
}

func selfMCPInvalidRequest(message string) *selfMCPError {
	return &selfMCPError{status: http.StatusBadRequest, code: selfMCPCodeInvalidRequest, message: message}
}

func selfMCPInvalidParams(message string) *selfMCPError {
	return &selfMCPError{status: http.StatusBadRequest, code: selfMCPCodeInvalidParams, message: message}
}

func selfMCPUnsupportedProtocol(version string) *selfMCPError {
	data := map[string]any{"supported": selfMCPSupportedVersions()}
	if version != "" {
		data["requested"] = version
	}
	return &selfMCPError{
		status:  http.StatusBadRequest,
		code:    sdk.CodeUnsupportedProtocolVersion,
		message: "unsupported protocol version",
		data:    data,
	}
}

func selfMCPHeaderMismatch(message string) *selfMCPError {
	return &selfMCPError{status: http.StatusBadRequest, code: sdk.CodeHeaderMismatch, message: message}
}

func (s *Service) serveSelfMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		(&selfMCPError{status: http.StatusMethodNotAllowed, code: selfMCPCodeInvalidRequest, message: "only POST is supported"}).write(w, nil)
		return
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) {
			(&selfMCPError{status: http.StatusForbidden, code: selfMCPCodeInvalidRequest, message: "origin not allowed"}).write(w, nil)
			return
		}
	}
	if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || !strings.EqualFold(media, "application/json") {
		(&selfMCPError{status: http.StatusUnsupportedMediaType, code: selfMCPCodeInvalidRequest, message: "content-type must be application/json"}).write(w, nil)
		return
	}
	if !selfMCPAcceptsStream(r.Header.Values("Accept")) {
		(&selfMCPError{status: http.StatusNotAcceptable, code: selfMCPCodeInvalidRequest, message: "accept must include application/json and text/event-stream"}).write(w, nil)
		return
	}

	body, err := io.ReadAll(r.Body)
	if err != nil {
		(&selfMCPError{status: http.StatusBadRequest, code: selfMCPCodeParseError, message: "parse error"}).write(w, nil)
		return
	}
	req, perr := selfMCPParseRPC(body)
	if perr != nil {
		perr.write(w, req.id)
		return
	}
	// Notifications are accepted but never executed, exactly like the proxy
	// entry: a client finishes initialization with one before tools/list.
	if !req.hasID {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	if req.method == "initialize" {
		s.serveSelfMCPInitialize(w, r, req)
		return
	}

	if perr := s.validateSelfMCPEra(r, req); perr != nil {
		perr.write(w, req.id)
		return
	}

	switch req.method {
	case "ping":
		selfMCPWriteResult(w, req.id, map[string]any{})
	case "tools/list":
		s.serveSelfMCPToolsList(w, r, req)
	case "tools/call":
		s.serveSelfMCPToolsCall(w, r, req)
	default:
		(&selfMCPError{status: http.StatusBadRequest, code: selfMCPCodeMethodNotFound, message: "method not found: " + req.method}).write(w, req.id)
	}
}

func selfMCPAcceptsStream(values []string) bool {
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

func selfMCPParseRPC(body []byte) (selfMCPRPC, *selfMCPError) {
	trimmed := bytes.TrimSpace(body)
	parseErr := func() *selfMCPError {
		return &selfMCPError{status: http.StatusBadRequest, code: selfMCPCodeParseError, message: "parse error"}
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return selfMCPRPC{}, parseErr()
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return selfMCPRPC{}, parseErr()
	}
	req := selfMCPRPC{}
	if raw, ok := obj["id"]; ok {
		req.hasID = true
		req.id = raw
	}
	rawVersion, ok := obj["jsonrpc"]
	if !ok {
		return req, selfMCPInvalidRequest("invalid jsonrpc version")
	}
	var version string
	if err := json.Unmarshal(rawVersion, &version); err != nil || version != "2.0" {
		return req, selfMCPInvalidRequest("invalid jsonrpc version")
	}
	rawMethod, ok := obj["method"]
	if !ok {
		return req, selfMCPInvalidRequest("missing method")
	}
	if err := json.Unmarshal(rawMethod, &req.method); err != nil || strings.TrimSpace(req.method) == "" {
		return req, selfMCPInvalidRequest("invalid method")
	}
	req.params = obj["params"]
	return req, nil
}

func selfMCPParamsObject(raw json.RawMessage) (map[string]json.RawMessage, *selfMCPError) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, selfMCPInvalidParams("params must be an object")
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(raw, &params); err != nil || params == nil {
		return nil, selfMCPInvalidParams("params must be an object")
	}
	return params, nil
}

func selfMCPStringAt(params map[string]json.RawMessage, key string) string {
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

// serveSelfMCPInitialize answers both eras: a legacy protocolVersion mints
// a session id the legacy flow then requires, while the modern version
// stays stateless and gets no session header.
func (s *Service) serveSelfMCPInitialize(w http.ResponseWriter, r *http.Request, req selfMCPRPC) {
	params, perr := selfMCPParamsObject(req.params)
	if perr != nil {
		perr.write(w, req.id)
		return
	}
	version := selfMCPStringAt(params, "protocolVersion")
	switch {
	case version == mcp.ModernProtocolVersion:
		selfMCPWriteResult(w, req.id, selfMCPInitializeResult(version))
	case selfMCPIsLegacyVersion(version):
		sessionID := s.mintSelfMCPSession()
		w.Header().Set(mcp.HeaderSessionID, sessionID)
		selfMCPWriteResult(w, req.id, selfMCPInitializeResult(version))
	default:
		selfMCPUnsupportedProtocol(version).write(w, req.id)
	}
	_ = r
}

func selfMCPInitializeResult(version string) map[string]any {
	return map[string]any{
		"protocolVersion": version,
		"capabilities":    map[string]any{"tools": map[string]any{}},
		"serverInfo":      map[string]any{"name": SelfMCPServerID, "version": "1.0"},
	}
}

// validateSelfMCPEra applies the proxy's era rules: a legacy protocol
// header or a session id selects the legacy session flow, anything else
// must satisfy the modern header contract.
func (s *Service) validateSelfMCPEra(r *http.Request, req selfMCPRPC) *selfMCPError {
	version := strings.TrimSpace(r.Header.Get(mcp.HeaderProtocolVersion))
	sessionID := strings.TrimSpace(r.Header.Get(mcp.HeaderSessionID))
	if selfMCPIsLegacyVersion(version) || sessionID != "" {
		if !s.lookupSelfMCPSession(sessionID) {
			return &selfMCPError{
				status:  http.StatusBadRequest,
				code:    selfMCPCodeInvalidRequest,
				message: "invalid or expired session",
				data:    map[string]any{"type": "InvalidSession"},
			}
		}
		return nil
	}
	return selfMCPValidateModern(r, req)
}

func selfMCPValidateModern(r *http.Request, req selfMCPRPC) *selfMCPError {
	version := strings.TrimSpace(r.Header.Get(mcp.HeaderProtocolVersion))
	if version == "" {
		return selfMCPInvalidParams("missing MCP-Protocol-Version header")
	}
	if version != mcp.ModernProtocolVersion {
		return selfMCPUnsupportedProtocol(version)
	}
	params, perr := selfMCPParamsObject(req.params)
	if perr != nil {
		return perr
	}
	metaRaw, ok := params["_meta"]
	if !ok {
		return selfMCPInvalidParams("missing params._meta")
	}
	var meta map[string]json.RawMessage
	if err := json.Unmarshal(metaRaw, &meta); err != nil || meta == nil {
		return selfMCPInvalidParams("params._meta must be an object")
	}
	rawVersion, ok := meta[mcp.MetaKeyProtocolVersion]
	if !ok {
		return selfMCPInvalidParams("missing protocolVersion in params._meta")
	}
	var metaVersion string
	if err := json.Unmarshal(rawVersion, &metaVersion); err != nil {
		return selfMCPInvalidParams("protocolVersion in params._meta must be a string")
	}
	if metaVersion != mcp.ModernProtocolVersion {
		return selfMCPUnsupportedProtocol(metaVersion)
	}
	capsRaw, ok := meta[mcp.MetaKeyClientCapabilities]
	if !ok {
		return selfMCPInvalidParams("missing clientCapabilities in params._meta")
	}
	var caps map[string]json.RawMessage
	if err := json.Unmarshal(capsRaw, &caps); err != nil || caps == nil {
		return selfMCPInvalidParams("clientCapabilities in params._meta must be an object")
	}
	if headerMethod := strings.TrimSpace(r.Header.Get(mcp.HeaderMethod)); headerMethod == "" || headerMethod != req.method {
		return selfMCPHeaderMismatch("Mcp-Method does not match the request body")
	}
	expectedName := ""
	switch req.method {
	case "tools/call", "prompts/get":
		expectedName = selfMCPStringAt(params, "name")
	case "resources/read":
		expectedName = selfMCPStringAt(params, "uri")
	}
	if expectedName != "" || req.method == "tools/call" || req.method == "prompts/get" || req.method == "resources/read" {
		headerName := strings.TrimSpace(r.Header.Get(mcp.HeaderName))
		if headerName == "" || expectedName == "" {
			return selfMCPHeaderMismatch("Mcp-Name does not match the request body")
		}
		decoded, ok := selfMCPDecodeHeaderName(headerName)
		if !ok || decoded != expectedName {
			return selfMCPHeaderMismatch("Mcp-Name does not match the request body")
		}
	}
	return nil
}

// selfMCPDecodeHeaderName reverses the base64 sentinel wrapping a client
// applies to header values that are not plain printable ASCII.
func selfMCPDecodeHeaderName(raw string) (string, bool) {
	const prefix = "=?base64?"
	const suffix = "?="
	if !strings.HasPrefix(raw, prefix) || !strings.HasSuffix(raw, suffix) {
		return raw, true
	}
	if len(raw) < len(prefix)+len(suffix) {
		return "", false
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(raw[len(prefix) : len(raw)-len(suffix)])
	if err != nil || !utf8.Valid(decoded) {
		return "", false
	}
	return string(decoded), true
}

const (
	selfMCPSessionTTL      = 60 * time.Minute
	selfMCPSessionCapacity = 1024
)

func (s *Service) mintSelfMCPSession() string {
	s.selfMCPSessionsMu.Lock()
	defer s.selfMCPSessionsMu.Unlock()
	if s.selfMCPSessions == nil {
		s.selfMCPSessions = map[string]time.Time{}
	}
	now := time.Now()
	for id, at := range s.selfMCPSessions {
		if now.Sub(at) > selfMCPSessionTTL {
			delete(s.selfMCPSessions, id)
		}
	}
	for len(s.selfMCPSessions) >= selfMCPSessionCapacity {
		oldestID := ""
		var oldest time.Time
		for id, at := range s.selfMCPSessions {
			if oldestID == "" || at.Before(oldest) {
				oldestID = id
				oldest = at
			}
		}
		if oldestID == "" {
			break
		}
		delete(s.selfMCPSessions, oldestID)
	}
	for {
		buf := make([]byte, 24)
		if _, err := rand.Read(buf); err != nil {
			id := fmt.Sprintf("mcp-self-%d", now.UnixNano())
			if _, exists := s.selfMCPSessions[id]; !exists {
				s.selfMCPSessions[id] = now
				return id
			}
			continue
		}
		id := "mcp-" + hex.EncodeToString(buf)
		if _, exists := s.selfMCPSessions[id]; !exists {
			s.selfMCPSessions[id] = now
			return id
		}
	}
}

func (s *Service) lookupSelfMCPSession(id string) bool {
	if id == "" {
		return false
	}
	s.selfMCPSessionsMu.Lock()
	defer s.selfMCPSessionsMu.Unlock()
	at, ok := s.selfMCPSessions[id]
	if !ok {
		return false
	}
	now := time.Now()
	if now.Sub(at) > selfMCPSessionTTL {
		delete(s.selfMCPSessions, id)
		return false
	}
	s.selfMCPSessions[id] = now
	return true
}

// selfMCPRegistry builds the built-in server's own tool snapshot. It skips
// external MCP tool catalogs so tools/list never calls out to registered
// upstream servers; the output store stays nil because read_output_file is
// chat-run state and is filtered out of every self-MCP answer below.
func (s *Service) selfMCPRegistry(ctx context.Context, r *http.Request) (*Registry, func(string) string, error) {
	values := []string{}
	if s.CredentialValues != nil {
		values = s.CredentialValues(ctx)
	}
	scrub := s.defaultScrubber(values)
	reg, _, err := s.buildRegistryWith(ctx, r, nil, scrub, registryOptions{skipExternalMCPTools: true})
	if err != nil {
		return nil, scrub, err
	}
	return reg, scrub, nil
}

// selfMCPTools returns the gateway's own tools: chat-run state and tools from
// registered external MCP servers never belong to /mcp/agentfacade
func selfMCPTools(reg *Registry) []Tool {
	tools := make([]Tool, 0, len(reg.tools))
	for _, t := range reg.tools {
		if t.Name == "read_output_file" || t.Kind == "mcp" {
			continue
		}
		tools = append(tools, t)
	}
	return tools
}

func (s *Service) serveSelfMCPToolsList(w http.ResponseWriter, r *http.Request, req selfMCPRPC) {
	reg, scrub, err := s.selfMCPRegistry(r.Context(), r)
	if err != nil {
		s.runLogger().Warn("agentchat self-mcp registry build failed", "error", scrub(err.Error()))
		(&selfMCPError{status: http.StatusInternalServerError, code: selfMCPCodeInternalError, message: "tool registry unavailable"}).write(w, req.id)
		return
	}
	tools := []map[string]any{}
	for _, t := range selfMCPTools(reg) {
		schema := t.Schema
		if len(bytes.TrimSpace(schema)) == 0 || !json.Valid(schema) {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		tools = append(tools, map[string]any{
			"name":        t.Name,
			"description": t.Description,
			"inputSchema": schema,
		})
	}
	selfMCPWriteResult(w, req.id, map[string]any{"tools": tools})
}

func (s *Service) serveSelfMCPToolsCall(w http.ResponseWriter, r *http.Request, req selfMCPRPC) {
	params, perr := selfMCPParamsObject(req.params)
	if perr != nil {
		perr.write(w, req.id)
		return
	}
	name := strings.TrimSpace(selfMCPStringAt(params, "name"))
	if name == "" {
		selfMCPInvalidParams("tools/call requires params.name").write(w, req.id)
		return
	}
	args := params["arguments"]
	if len(bytes.TrimSpace(args)) == 0 || string(bytes.TrimSpace(args)) == "null" {
		args = json.RawMessage(`{}`)
	}

	reg, scrub, err := s.selfMCPRegistry(r.Context(), r)
	if err != nil {
		s.runLogger().Warn("agentchat self-mcp registry build failed", "error", scrub(err.Error()))
		(&selfMCPError{status: http.StatusInternalServerError, code: selfMCPCodeInternalError, message: "tool registry unavailable"}).write(w, req.id)
		return
	}
	tool, ok := reg.byName[name]
	if !ok || name == "read_output_file" || tool.Kind == "mcp" || tool.execute == nil {
		selfMCPInvalidParams("unknown tool: "+name).write(w, req.id)
		return
	}

	ctx := r.Context()
	if s.ToolTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, s.ToolTimeout)
		defer cancel()
	}
	text, isError := tool.execute(ctx, args)
	selfMCPWriteResult(w, req.id, map[string]any{
		"content": []map[string]any{{"type": "text", "text": scrub(text)}},
		"isError": isError,
	})
}
