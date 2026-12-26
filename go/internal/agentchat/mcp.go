package agentchat

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"agentfacade/internal/store"
)

const (
	mcpHeaderProtocolVersion  = "MCP-Protocol-Version"
	mcpHeaderMethod           = "Mcp-Method"
	mcpHeaderName             = "Mcp-Name"
	mcpHeaderSessionID        = "Mcp-Session-Id"
	mcpMetaProtocolVersion    = "io.modelcontextprotocol/protocolVersion"
	mcpMetaClientCapabilities = "io.modelcontextprotocol/clientCapabilities"
)

type mcpToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	params      []mcpParamMapping
}

type mcpParamKind int

const (
	mcpParamString mcpParamKind = iota
	mcpParamInteger
	mcpParamBoolean
)

type mcpParamMapping struct {
	headerName string
	path       []string
	kind       mcpParamKind
}

func mcpIsTokenChar(b byte) bool {
	if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') {
		return true
	}
	switch b {
	case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	}
	return false
}

func mcpValidHeaderToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !mcpIsTokenChar(s[i]) {
			return false
		}
	}
	return true
}

func mcpCollectParams(schema map[string]json.RawMessage, path []string, seen map[string]bool, out *[]mcpParamMapping) bool {
	rawProps, ok := schema["properties"]
	if !ok {
		return true
	}
	var props map[string]json.RawMessage
	if err := json.Unmarshal(rawProps, &props); err != nil || props == nil {
		return false
	}
	for propName, rawProp := range props {
		var prop map[string]json.RawMessage
		if json.Unmarshal(rawProp, &prop) != nil || prop == nil {
			return false
		}
		propPath := append(append([]string(nil), path...), propName)
		if rawHeader, has := prop["x-mcp-header"]; has {
			var headerName string
			if json.Unmarshal(rawHeader, &headerName) != nil || !mcpValidHeaderToken(headerName) {
				return false
			}
			full := "Mcp-Param-" + headerName
			key := strings.ToLower(full)
			if seen[key] {
				return false
			}
			seen[key] = true
			rawType, tw := prop["type"]
			var typeName string
			if !tw || json.Unmarshal(rawType, &typeName) != nil {
				return false
			}
			var kind mcpParamKind
			switch typeName {
			case "string":
				kind = mcpParamString
			case "integer":
				kind = mcpParamInteger
			case "boolean":
				kind = mcpParamBoolean
			default:
				return false
			}
			*out = append(*out, mcpParamMapping{headerName: full, path: propPath, kind: kind})
			continue
		}
		if _, hasProps := prop["properties"]; hasProps {
			if !mcpCollectParams(prop, propPath, seen, out) {
				return false
			}
		}
	}
	return true
}

func mcpParamMappingsOf(schema json.RawMessage) []mcpParamMapping {
	trimmed := bytes.TrimSpace(schema)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil
	}
	seen := map[string]bool{}
	var out []mcpParamMapping
	if !mcpCollectParams(obj, nil, seen, &out) {
		return nil
	}
	return out
}

func mcpLookupParam(arguments json.RawMessage, path []string) (json.RawMessage, bool) {
	cur := arguments
	for i, segment := range path {
		trimmed := bytes.TrimSpace(cur)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || trimmed[0] != '{' {
			return nil, false
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
			return nil, false
		}
		raw, ok := obj[segment]
		if !ok {
			return nil, false
		}
		if i == len(path)-1 {
			if string(bytes.TrimSpace(raw)) == "null" {
				return nil, false
			}
			return raw, true
		}
		cur = raw
	}
	return nil, false
}

func mcpCanonicalParam(kind mcpParamKind, raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false
	}
	switch kind {
	case mcpParamString:
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return "", false
		}
		return s, true
	case mcpParamBoolean:
		var b bool
		if err := json.Unmarshal(trimmed, &b); err != nil {
			return "", false
		}
		if b {
			return "true", true
		}
		return "false", true
	case mcpParamInteger:
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var v any
		if err := dec.Decode(&v); err != nil {
			return "", false
		}
		num, ok := v.(json.Number)
		if !ok {
			return "", false
		}
		const maxSafe = int64(1<<53 - 1)
		if iv, err := num.Int64(); err == nil {
			if iv > maxSafe || iv < -maxSafe {
				return "", false
			}
			return strconv.FormatInt(iv, 10), true
		}
		f, err := num.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) || f > float64(maxSafe) || f < -float64(maxSafe) {
			return "", false
		}
		return strconv.FormatInt(int64(f), 10), true
	}
	return "", false
}

func mcpParamHeaders(mappings []mcpParamMapping, args json.RawMessage) map[string]string {
	if len(mappings) == 0 {
		return nil
	}
	out := map[string]string{}
	for _, pm := range mappings {
		raw, present := mcpLookupParam(args, pm.path)
		if !present {
			continue
		}
		val, ok := mcpCanonicalParam(pm.kind, raw)
		if !ok {
			continue
		}
		out[pm.headerName] = encodeMCPHeaderName(val)
	}
	return out
}

type mcpServerSession struct {
	modern    bool
	sessionID string
}

// mcpClient is one independent MCP server connection: it drives the
// gateway's own /mcp/{server} entry for one server and owns that server's
// session and tool list. It never touches the proxy directly so entry auth,
// plugin transforms, header validation and routing are exercised exactly like
// external MCP clients.
type mcpClient struct {
	baseURL    string
	apiKey     string
	httpClient *http.Client
	logger     logger
	// scrub keeps upstream error bodies and JSON-RPC messages free of the
	// credentials this client was built with
	scrub  func(string) string
	mu     sync.Mutex
	server store.McpServerRow
	// session and tools belong to this server only.
	session *mcpServerSession
	tools   []mcpToolDef
	nextID  atomic.Int64
}

func newMCPClient(baseURL, apiKey string, client *http.Client, log logger) *mcpClient {
	if client == nil {
		client = &http.Client{}
	}
	return &mcpClient{
		baseURL:    strings.TrimRight(baseURL, "/"),
		apiKey:     apiKey,
		httpClient: client,
		logger:     log,
	}
}

// forServer creates an independent connection for one registered MCP server.
func (c *mcpClient) forServer(srv store.McpServerRow) *mcpClient {
	return &mcpClient{
		baseURL:    c.baseURL,
		apiKey:     c.apiKey,
		httpClient: c.httpClient,
		logger:     c.logger,
		scrub:      c.scrub,
		server:     srv,
	}
}

func (c *mcpClient) serverEndpoint() string {
	return c.baseURL + "/mcp/" + url.PathEscape(c.server.ID)
}

func (c *mcpClient) sessionOf() *mcpServerSession {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.session == nil {
		return nil
	}
	cp := *c.session
	return &cp
}

func (c *mcpClient) setSession(st *mcpServerSession) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.session = st
}

func (c *mcpClient) nextRequestID() string {
	return "agentchat-" + strconv.FormatInt(c.nextID.Add(1), 10)
}

func encodeMCPHeaderName(s string) string {
	needs := false
	if s == "" {
		return ""
	}
	if s[0] == ' ' || s[0] == '\t' || s[len(s)-1] == ' ' || s[len(s)-1] == '\t' {
		needs = true
	}
	for i := 0; i < len(s) && !needs; i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			needs = true
		}
	}
	const sentinelPrefix = "=?base64?"
	const sentinelSuffix = "?="
	if needs || (strings.HasPrefix(s, sentinelPrefix) && strings.HasSuffix(s, sentinelSuffix)) {
		return sentinelPrefix + base64.StdEncoding.EncodeToString([]byte(s)) + sentinelSuffix
	}
	return s
}

func mcpHeaders(c *mcpClient, session *mcpServerSession, method string, name string) http.Header {
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	h.Set("Accept", "application/json, text/event-stream")
	if c.apiKey != "" {
		h.Set("Authorization", "Bearer "+c.apiKey)
	}
	if session != nil && session.modern {
		h.Set(mcpHeaderProtocolVersion, modernMCPVersion)
		h.Set(mcpHeaderMethod, method)
		if name != "" {
			h.Set(mcpHeaderName, encodeMCPHeaderName(name))
		}
	} else if session != nil {
		h.Set(mcpHeaderProtocolVersion, legacyMCPSessionVersion)
		if session.sessionID != "" {
			h.Set(mcpHeaderSessionID, session.sessionID)
		}
	}
	return h
}

func withModernMeta(params json.RawMessage) (json.RawMessage, error) {
	obj := map[string]json.RawMessage{}
	trimmed := bytes.TrimSpace(params)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
			return nil, fmt.Errorf("params must be a JSON object")
		}
	}
	meta := map[string]json.RawMessage{}
	if raw, ok := obj["_meta"]; ok {
		_ = json.Unmarshal(raw, &meta)
		if meta == nil {
			meta = map[string]json.RawMessage{}
		}
	}
	pv, _ := json.Marshal(modernMCPVersion)
	meta[mcpMetaProtocolVersion] = pv
	meta[mcpMetaClientCapabilities] = json.RawMessage(`{}`)
	metaRaw, err := json.Marshal(meta)
	if err != nil {
		return nil, err
	}
	obj["_meta"] = metaRaw
	return json.Marshal(obj)
}

// JSON-RPC error codes that mean "this method or this request shape is not
// spoken here", which is what a protocol-era mismatch looks like
const (
	mcpCodeInvalidRequest = -32600
	mcpCodeMethodNotFound = -32601
)

// mcpRPCError keeps the protocol facts of a failed call apart from its text.
// The legacy fallback decision needs the status and the JSON-RPC code: matching
// substrings of a message would let any business error trigger a retry
type mcpRPCError struct {
	serverID string
	method   string
	status   int
	code     int
	codeRaw  any
	message  string
}

func (e *mcpRPCError) Error() string {
	if e.status != 0 {
		return "mcp " + e.serverID + " " + e.method + ": http " + strconv.Itoa(e.status) + ": " + e.message
	}
	codeText := strconv.Itoa(e.code)
	if e.codeRaw != nil {
		codeText = fmt.Sprint(e.codeRaw)
	}
	return "mcp error " + codeText + ": " + e.message
}

// newMCPError builds a JSON-RPC level failure and parses the numeric code when
// the upstream sent one as a number
func newMCPError(serverID, method string, status int, codeRaw any, message string, scrub func(string) string) *mcpRPCError {
	err := &mcpRPCError{serverID: serverID, method: method, status: status, codeRaw: codeRaw, message: message}
	if n, ok := codeRaw.(float64); ok {
		err.code = int(n)
		err.codeRaw = nil
	}
	err.message = boundedScrub(message, scrub)
	return err
}

// noteSnippet renders an upstream error body for an error message: bounded,
// UTF-8 safe and scrubbed, because error bodies quote request credentials
func (c *mcpClient) noteSnippet(payload []byte) string {
	return boundedScrub(string(payload), c.scrub)
}

// boundedScrub keeps an error fragment short, whole in UTF-8 terms and free of
// credential text
func boundedScrub(text string, scrub func(string) string) string {
	const maxErrorText = 300
	trimmed := strings.TrimSpace(text)
	if scrub != nil {
		trimmed = scrub(trimmed)
	}
	if len(trimmed) > maxErrorText {
		trimmed = headValidUTF8(trimmed, maxErrorText) + "..."
	}
	return trimmed
}

// doRPC performs one JSON-RPC POST and decodes either JSON or SSE response.
func (c *mcpClient) doRPC(ctx context.Context, session *mcpServerSession, method string, params json.RawMessage, name string, extraHeaders map[string]string) (json.RawMessage, error) {
	id := c.nextRequestID()
	bodyParams := params
	if session != nil && session.modern {
		merged, err := withModernMeta(params)
		if err != nil {
			return nil, err
		}
		bodyParams = merged
	}
	if len(bytes.TrimSpace(bodyParams)) == 0 {
		bodyParams = json.RawMessage(`{}`)
	}
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  json.RawMessage(bodyParams),
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.serverEndpoint(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header = mcpHeaders(c, session, method, name)
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	limited := io.LimitReader(resp.Body, 8*1024*1024)
	payload, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// An upstream error body may quote the credential it was called with,
		// and a fixed-width cut would split a multi-byte character
		return nil, &mcpRPCError{
			serverID: c.server.ID,
			method:   method,
			status:   resp.StatusCode,
			message:  c.noteSnippet(payload),
		}
	}
	media, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    any    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	parseEnvelope := func(raw []byte) error {
		if err := json.Unmarshal(raw, &envelope); err != nil {
			return fmt.Errorf("invalid MCP JSON-RPC response: %w", err)
		}
		return nil
	}
	if strings.EqualFold(media, "text/event-stream") {
		messages := sseJSONMessages(payload)
		found := false
		for _, msg := range messages {
			var probe struct {
				ID json.RawMessage `json:"id"`
			}
			if json.Unmarshal(msg, &probe) == nil && len(probe.ID) > 0 {
				if err := parseEnvelope(msg); err != nil {
					return nil, err
				}
				found = true
				// The matching response may arrive after notifications.
				if envelope.Result != nil || envelope.Error != nil {
					break
				}
			}
		}
		if !found {
			return nil, fmt.Errorf("mcp %s %s: empty SSE response", c.server.ID, method)
		}
	} else if err := parseEnvelope(payload); err != nil {
		return nil, err
	}
	if envelope.Error != nil {
		return nil, newMCPError(c.server.ID, method, 0, envelope.Error.Code, envelope.Error.Message, c.scrub)
	}
	if envelope.Result == nil {
		return nil, fmt.Errorf("mcp %s %s: response has no result", c.server.ID, method)
	}
	return envelope.Result, nil
}

func sseJSONMessages(payload []byte) [][]byte {
	var out [][]byte
	scanner := bufio.NewScanner(bytes.NewReader(payload))
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		out = append(out, []byte(data))
	}
	return out
}

func (c *mcpClient) initializeLegacy(ctx context.Context) (*mcpServerSession, error) {
	id := c.nextRequestID()
	body, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": legacyMCPSessionVersion,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "agentfacade-agentchat", "version": "1.0"},
		},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.serverEndpoint(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &mcpRPCError{
			serverID: c.server.ID,
			method:   "initialize",
			status:   resp.StatusCode,
			message:  c.noteSnippet(payload),
		}
	}
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    any    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(payload, &envelope); err != nil {
		return nil, fmt.Errorf("mcp %s initialize: invalid response: %w", c.server.ID, err)
	}
	if envelope.Error != nil {
		return nil, newMCPError(c.server.ID, "initialize", 0, envelope.Error.Code, envelope.Error.Message, c.scrub)
	}
	if envelope.Result == nil {
		return nil, fmt.Errorf("mcp %s initialize: no result", c.server.ID)
	}
	sessionID := strings.TrimSpace(resp.Header.Get(mcpHeaderSessionID))
	if sessionID == "" {
		return nil, fmt.Errorf("mcp %s initialize: no session id", c.server.ID)
	}
	return &mcpServerSession{modern: false, sessionID: sessionID}, nil
}

// mcpProtocolUnsupported reports whether a failure during the very first
// handshake means "this server speaks another protocol era". Only structural
// signals count: a business error that merely mentions a status or the word
// unsupported must never trigger a second attempt
func mcpProtocolUnsupported(err error) bool {
	var rpc *mcpRPCError
	if !errors.As(err, &rpc) {
		return false
	}
	if rpc.status != 0 {
		switch rpc.status {
		case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotAcceptable, http.StatusUnsupportedMediaType:
			return true
		}
	}
	switch rpc.code {
	case mcpCodeMethodNotFound, mcpCodeInvalidRequest:
		return true
	}
	return false
}

// request sends one method exactly once: the era of the server is settled with
// a read-only probe first, so a legacy fallback never replays the caller's
// method. tools/call is not idempotent, and replaying it after an upstream
// refusal would run the tool twice
func (c *mcpClient) request(ctx context.Context, method string, params json.RawMessage, name string, extraHeaders map[string]string) (json.RawMessage, error) {
	sess, probe, err := c.ensureSession(ctx, method, params)
	if err != nil {
		return nil, err
	}
	if probe != nil {
		// The handshake probe answered with the caller's own tools/list page
		return probe, nil
	}
	return c.doRPC(ctx, sess, method, params, name, extraHeaders)
}

// ensureSession resolves the protocol era of a server once and caches it. The
// probe is tools/list, a read-only method, which is also the caller's own
// method during registry build, so that first page is reused instead of paid
// for twice
func (c *mcpClient) ensureSession(ctx context.Context, method string, params json.RawMessage) (*mcpServerSession, json.RawMessage, error) {
	if sess := c.sessionOf(); sess != nil {
		return sess, nil, nil
	}
	modern := &mcpServerSession{modern: true}
	probeParams := json.RawMessage(`{}`)
	if method == "tools/list" {
		probeParams = params
	}
	probeResult, probeErr := c.doRPC(ctx, modern, "tools/list", probeParams, "", nil)
	if probeErr == nil {
		c.setSession(modern)
		if method == "tools/list" {
			return modern, probeResult, nil
		}
		return modern, nil, nil
	}
	if !mcpProtocolUnsupported(probeErr) {
		return nil, nil, probeErr
	}
	legacy, legacyInitErr := c.initializeLegacy(ctx)
	if legacyInitErr != nil {
		return nil, nil, fmt.Errorf("%v; legacy initialize: %v", probeErr, legacyInitErr)
	}
	c.setSession(legacy)
	return legacy, nil, nil
}

func (c *mcpClient) listTools(ctx context.Context) ([]mcpToolDef, error) {
	var all []mcpToolDef
	cursor := ""
	for page := 0; page < 20; page++ {
		params := json.RawMessage(`{}`)
		if cursor != "" {
			raw, _ := json.Marshal(map[string]any{"cursor": cursor})
			params = raw
		}
		result, err := c.request(ctx, "tools/list", params, "", nil)
		if err != nil {
			return nil, err
		}
		var pageResult struct {
			Tools      []mcpToolDef `json:"tools"`
			NextCursor string       `json:"nextCursor"`
		}
		if err := json.Unmarshal(result, &pageResult); err != nil {
			return nil, fmt.Errorf("mcp %s tools/list: invalid result: %w", c.server.ID, err)
		}
		for i := range pageResult.Tools {
			pageResult.Tools[i].params = mcpParamMappingsOf(pageResult.Tools[i].InputSchema)
		}
		all = append(all, pageResult.Tools...)
		if pageResult.NextCursor == "" {
			break
		}
		cursor = pageResult.NextCursor
	}
	c.tools = all
	return all, nil
}

type mcpCallResult struct {
	Text    string
	IsError bool
}

func mcpContentText(result json.RawMessage) (string, bool) {
	var obj struct {
		Content []struct {
			Type     string          `json:"type"`
			Text     string          `json:"text"`
			MimeType string          `json:"mimeType"`
			URI      string          `json:"uri"`
			Resource json.RawMessage `json:"resource"`
		} `json:"content"`
		StructuredContent json.RawMessage `json:"structuredContent"`
		IsError           bool            `json:"isError"`
	}
	if err := json.Unmarshal(result, &obj); err != nil {
		return string(result), false
	}
	var parts []string
	for _, item := range obj.Content {
		switch item.Type {
		case "text":
			parts = append(parts, item.Text)
		case "image":
			parts = append(parts, "[image content omitted: "+item.MimeType+"]")
		case "audio":
			parts = append(parts, "[audio content omitted: "+item.MimeType+"]")
		case "resource":
			var res struct {
				URI      string `json:"uri"`
				MimeType string `json:"mimeType"`
				Text     string `json:"text"`
				Blob     string `json:"blob"`
			}
			if json.Unmarshal(item.Resource, &res) == nil {
				if res.Text != "" {
					parts = append(parts, res.Text)
				} else {
					parts = append(parts, "[resource "+res.URI+" omitted]")
				}
			}
		default:
			if item.Text != "" {
				parts = append(parts, item.Text)
			}
		}
	}
	text := strings.Join(parts, "\n")
	if strings.TrimSpace(text) == "" && len(bytes.TrimSpace(obj.StructuredContent)) > 0 {
		var buf bytes.Buffer
		if json.Compact(&buf, obj.StructuredContent) == nil {
			text = buf.String()
		}
	}
	if strings.TrimSpace(text) == "" {
		var buf bytes.Buffer
		if json.Compact(&buf, result) == nil {
			text = buf.String()
		} else {
			text = string(result)
		}
	}
	return text, obj.IsError
}

func (c *mcpClient) callTool(ctx context.Context, toolName string, args json.RawMessage, mappings []mcpParamMapping) (mcpCallResult, error) {
	if len(bytes.TrimSpace(args)) == 0 {
		args = json.RawMessage(`{}`)
	}
	params, err := json.Marshal(map[string]any{
		"name":      toolName,
		"arguments": json.RawMessage(args),
	})
	if err != nil {
		return mcpCallResult{}, err
	}
	result, err := c.request(ctx, "tools/call", params, toolName, mcpParamHeaders(mappings, args))
	if err != nil {
		return mcpCallResult{Text: err.Error(), IsError: true}, nil
	}
	text, isError := mcpContentText(result)
	return mcpCallResult{Text: text, IsError: isError}, nil
}

func (c *mcpClient) resourceMethod(ctx context.Context, method string, params json.RawMessage, name string) (json.RawMessage, error) {
	return c.request(ctx, method, params, name, nil)
}

func decodeResourceRead(result json.RawMessage) (string, bool) {
	var obj struct {
		Contents []struct {
			URI      string `json:"uri"`
			MimeType string `json:"mimeType"`
			Text     string `json:"text"`
			Blob     string `json:"blob"`
		} `json:"contents"`
	}
	if err := json.Unmarshal(result, &obj); err != nil || len(obj.Contents) == 0 {
		var buf bytes.Buffer
		if json.Compact(&buf, result) == nil {
			return buf.String(), false
		}
		return string(result), false
	}
	var parts []string
	for _, item := range obj.Contents {
		if item.Text != "" {
			parts = append(parts, item.Text)
			continue
		}
		if item.Blob != "" {
			parts = append(parts, fmt.Sprintf("[binary resource %s (%s) omitted: %d base64 bytes]", item.URI, item.MimeType, len(item.Blob)))
		}
	}
	if len(parts) == 0 {
		return "", false
	}
	return strings.Join(parts, "\n"), false
}

// timing helper retained for per-server list calls
func mcpServerTimeout(srv store.McpServerRow) time.Duration {
	if srv.TimeoutMs > 0 {
		return time.Duration(srv.TimeoutMs) * time.Millisecond
	}
	return 30 * time.Second
}

var _ = utf8.Valid
