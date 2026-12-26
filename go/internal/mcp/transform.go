package mcp

// transform.go implements the optional mcpTransform plugin capability (design
// §4.3): catalog/request/result/streamFrame hooks with strict error isolation.
// A server only transforms when one of its plugin_ids is an active
// mcp_transform plugin; without a binding every hook is skipped and bytes stay
// untouched.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"agentfacade/internal/store"
)

// TransformPlugins is the plugin face for mcpTransform hooks. The pluginrt
// host satisfies it; tests inject a fake.
type TransformPlugins interface {
	McpTransformPluginIDs() []string
	CallHook(ctx context.Context, pluginID, accountID, hook string, input any) (json.RawMessage, error)
}

type effectiveRequest struct {
	id           json.RawMessage
	hasID        bool
	method       string
	params       json.RawMessage
	body         []byte
	url          string
	extraHeaders map[string]string
}

// transformPluginFor picks the first active mcp_transform plugin from the
// server's own plugin_ids. A global plugin that is not bound to the server
// must never activate transforms.
func (p *Proxy) transformPluginFor(srv store.McpServerRow) string {
	if p.Transforms == nil {
		return ""
	}
	available := p.Transforms.McpTransformPluginIDs()
	if len(available) == 0 {
		return ""
	}
	has := make(map[string]bool, len(available))
	for _, id := range available {
		has[strings.TrimSpace(id)] = true
	}
	for _, id := range srv.PluginIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" && has[trimmed] {
			return trimmed
		}
	}
	return ""
}

// transformInputObj builds the hook input without any account identity
// because the host binding in ctx is the only authoritative identity source
func transformInputObj(serverID, method string, value json.RawMessage) map[string]any {
	return map[string]any{
		"serverId": serverID,
		"method":   method,
		"value":    value,
	}
}

func (p *Proxy) callTransformHook(ctx context.Context, pluginID string, srv store.McpServerRow, accountID, hook, method string, value json.RawMessage) (json.RawMessage, bool) {
	raw, err := p.Transforms.CallHook(ctx, pluginID, accountID, hook,
		transformInputObj(srv.ID, method, value))
	if err != nil {
		p.logger().Warn("mcp transform hook failed",
			"server", srv.ID, "plugin", pluginID, "account", accountID, "hook", hook, "reason", "hook_error")
		return nil, false
	}
	return raw, true
}

func marshalJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func rawOrNull(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return json.RawMessage("null")
	}
	return append(json.RawMessage(nil), trimmed...)
}

func quoteJSONString(s string) json.RawMessage {
	raw, err := json.Marshal(s)
	if err != nil {
		return json.RawMessage(`""`)
	}
	return json.RawMessage(raw)
}

func isValidHeaderValue(v string) bool {
	for i := 0; i < len(v); i++ {
		b := v[i]
		if b == '\t' {
			continue
		}
		if b < 0x20 || b == 0x7f {
			return false
		}
	}
	return true
}

var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"proxy-connection":    true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

// isForbiddenTransformHeader keeps hop-by-hop and core credential headers out
// of plugin-supplied request headers. Core auth injection also runs last, so
// even a skipped filter could not override the gateway's credential.
func isForbiddenTransformHeader(lower string) bool {
	if hopByHopHeaders[lower] {
		return true
	}
	switch lower {
	case "authorization", "x-api-key", "cookie":
		return true
	}
	return strings.HasPrefix(lower, "agentfacade_")
}

func validTransformURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if parsed.Host == "" {
		return "", false
	}
	return trimmed, true
}

func encodeEffectiveRequest(eff effectiveRequest) ([]byte, error) {
	type wire struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params,omitempty"`
	}
	w := wire{JSONRPC: "2.0", ID: rawOrNull(eff.id), Method: eff.method}
	if len(bytes.TrimSpace(eff.params)) > 0 {
		w.Params = eff.params
	}
	return marshalJSONNoEscape(w)
}

// transformRequest runs mcpTransformRequest for one request with an id. Any
// call error or malformed reply falls back to the original request untouched.
func (p *Proxy) transformRequest(ctx context.Context, pluginID string, srv store.McpServerRow, cred credential, req rpcRequest) (effectiveRequest, bool) {
	orig := effectiveRequest{
		id:     req.id,
		hasID:  req.hasID,
		method: req.method,
		params: req.params,
		body:   req.rawBody,
		url:    srv.URL,
	}
	if !req.hasID || p.Transforms == nil {
		return orig, false
	}
	wire := map[string]json.RawMessage{
		"jsonrpc": json.RawMessage(`"2.0"`),
		"id":      rawOrNull(req.id),
		"method":  quoteJSONString(req.method),
		"params":  rawOrNull(req.params),
	}
	payload, err := marshalJSONNoEscape(wire)
	if err != nil {
		return orig, false
	}
	raw, ok := p.callTransformHook(ctx, pluginID, srv, cred.accountID, "mcpTransformRequest", req.method, json.RawMessage(payload))
	if !ok {
		return orig, false
	}
	trimmed := bytes.TrimSpace(raw)
	if !isJSONObject(trimmed) {
		p.logger().Warn("mcp transform hook returned invalid reply",
			"server", srv.ID, "plugin", pluginID, "hook", "mcpTransformRequest", "reason", "not_object")
		return orig, false
	}
	var reply map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &reply); err != nil {
		return orig, false
	}
	eff := orig
	if rawMethod, present := reply["method"]; present && !isJSONNull(rawMethod) {
		var method string
		if err := json.Unmarshal(rawMethod, &method); err != nil || strings.TrimSpace(method) == "" {
			p.logger().Warn("mcp transform hook returned invalid reply",
				"server", srv.ID, "plugin", pluginID, "hook", "mcpTransformRequest", "reason", "invalid_method")
			return orig, false
		}
		eff.method = method
	}
	if rawParams, present := reply["params"]; present {
		eff.params = append(json.RawMessage(nil), bytes.TrimSpace(rawParams)...)
	}
	if rawID, present := reply["id"]; present {
		eff.id = append(json.RawMessage(nil), bytes.TrimSpace(rawID)...)
		eff.hasID = true
	}
	if rawHeaders, present := reply["headers"]; present && !isJSONNull(rawHeaders) {
		var headerReply map[string]json.RawMessage
		if err := json.Unmarshal(rawHeaders, &headerReply); err != nil || headerReply == nil {
			p.logger().Warn("mcp transform hook returned invalid reply",
				"server", srv.ID, "plugin", pluginID, "hook", "mcpTransformRequest", "reason", "invalid_headers")
		} else {
			for name, rawValue := range headerReply {
				var value string
				if err := json.Unmarshal(rawValue, &value); err != nil {
					continue
				}
				if !isValidHeaderToken(name) || !isValidHeaderValue(value) {
					continue
				}
				if isForbiddenTransformHeader(strings.ToLower(name)) {
					continue
				}
				if eff.extraHeaders == nil {
					eff.extraHeaders = map[string]string{}
				}
				eff.extraHeaders[name] = value
			}
		}
	}
	if rawURL, present := reply["url"]; present && !isJSONNull(rawURL) {
		var candidate string
		if err := json.Unmarshal(rawURL, &candidate); err == nil {
			if accepted, ok := validTransformURL(candidate); ok {
				eff.url = accepted
			} else {
				p.logger().Warn("mcp transform hook url ignored",
					"server", srv.ID, "plugin", pluginID, "hook", "mcpTransformRequest", "reason", "invalid_url")
			}
		} else {
			p.logger().Warn("mcp transform hook url ignored",
				"server", srv.ID, "plugin", pluginID, "hook", "mcpTransformRequest", "reason", "invalid_url")
		}
	}
	encoded, err := encodeEffectiveRequest(eff)
	if err != nil {
		return orig, false
	}
	eff.body = encoded
	return eff, true
}

func isCatalogMethod(method string) bool {
	switch method {
	case "server/discover", "tools/list", "resources/list", "resources/templates/list", "prompts/list":
		return true
	}
	return false
}

// transformCatalogResult runs mcpTransformCatalog on one result object. A
// failed hook or invalid reply reports false so callers keep the raw result.
func (p *Proxy) transformCatalogResult(ctx context.Context, pluginID string, srv store.McpServerRow, accountID, method string, rawResult json.RawMessage) (json.RawMessage, bool) {
	if !isJSONObject(rawResult) {
		return nil, false
	}
	reply, ok := p.callTransformHook(ctx, pluginID, srv, accountID, "mcpTransformCatalog", method, rawResult)
	if !ok {
		return nil, false
	}
	trimmed := bytes.TrimSpace(reply)
	if !isJSONObject(trimmed) {
		p.logger().Warn("mcp transform hook returned invalid reply",
			"server", srv.ID, "plugin", pluginID, "account", accountID, "hook", "mcpTransformCatalog", "reason", "not_object")
		return nil, false
	}
	return append(json.RawMessage(nil), trimmed...), true
}

// transformCatalogBody applies mcpTransformCatalog to one buffered JSON body
// and returns the rewritten body plus the transformed result so callers can
// parse the external tools/list snapshot without invoking the hook twice.
func (p *Proxy) transformCatalogBody(ctx context.Context, pluginID string, srv store.McpServerRow, accountID, method string, body []byte) ([]byte, json.RawMessage, bool) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(body, &envelope); err != nil || envelope == nil {
		return body, nil, false
	}
	rawResult, hasResult := envelope["result"]
	if !hasResult || len(bytes.TrimSpace(rawResult)) == 0 || isJSONNull(rawResult) {
		return body, nil, false
	}
	transformedResult, ok := p.transformCatalogResult(ctx, pluginID, srv, accountID, method, rawResult)
	if !ok {
		return body, nil, false
	}
	envelope["result"] = transformedResult
	encoded, err := marshalJSONNoEscape(envelope)
	if err != nil {
		return body, nil, false
	}
	return encoded, transformedResult, true
}

// transformResponseBody applies the catalog or result hook to one buffered
// JSON response body. Errors or invalid plugin replies return the original
// body bytes unchanged.
func (p *Proxy) transformResponseBody(ctx context.Context, pluginID string, srv store.McpServerRow, accountID, method string, status int, body []byte) []byte {
	if isCatalogMethod(method) {
		out, _, ok := p.transformCatalogBody(ctx, pluginID, srv, accountID, method, body)
		if !ok {
			return body
		}
		return out
	}
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(body, &envelope); err != nil || envelope == nil {
		return body
	}
	rawResult, hasResult := envelope["result"]
	if !hasResult || len(bytes.TrimSpace(rawResult)) == 0 || isJSONNull(rawResult) {
		return body
	}
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		return body
	}
	reply, ok := p.callTransformHook(ctx, pluginID, srv, accountID, "mcpTransformResult", method, rawResult)
	if !ok {
		return body
	}
	trimmed := bytes.TrimSpace(reply)
	if !isJSONObject(trimmed) {
		p.logger().Warn("mcp transform hook returned invalid reply",
			"server", srv.ID, "plugin", pluginID, "account", accountID, "hook", "mcpTransformResult", "reason", "not_object")
		return body
	}
	envelope["result"] = append(json.RawMessage(nil), trimmed...)
	encoded, err := marshalJSONNoEscape(envelope)
	if err != nil {
		return body
	}
	return encoded
}

func isBlankSSELine(line []byte) bool {
	if len(line) == 0 {
		return false
	}
	for _, b := range line {
		if b == '\r' || b == '\n' {
			continue
		}
		return false
	}
	return true
}

func splitLineEnding(line string) (string, string) {
	if strings.HasSuffix(line, "\r\n") {
		return line[:len(line)-2], "\r\n"
	}
	if strings.HasSuffix(line, "\n") {
		return line[:len(line)-1], "\n"
	}
	return line, ""
}

// transformSSEBlock rewrites the data line of one SSE event block when the
// event carries valid JSON and the plugin returns a replacement JSON value.
// Comments, event/id/retry lines and non-JSON events pass through untouched.
func (p *Proxy) transformSSEBlock(ctx context.Context, srv store.McpServerRow, cred credential, pluginID, method string, lines [][]byte) []byte {
	if len(lines) == 0 {
		return nil
	}
	var raw bytes.Buffer
	for _, line := range lines {
		raw.Write(line)
	}
	hasData := false
	var dataValues []string
	for _, line := range lines {
		content, _ := splitLineEnding(string(line))
		if !strings.HasPrefix(content, "data:") {
			continue
		}
		hasData = true
		value := content[len("data:"):]
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		dataValues = append(dataValues, value)
	}
	if !hasData {
		return raw.Bytes()
	}
	joined := strings.Join(dataValues, "\n")
	trimmed := strings.TrimSpace(joined)
	if trimmed == "" || !json.Valid([]byte(trimmed)) {
		return raw.Bytes()
	}
	reply, ok := p.callTransformHook(ctx, pluginID, srv, cred.accountID, "mcpTransformStreamFrame", method, json.RawMessage(trimmed))
	if !ok {
		return raw.Bytes()
	}
	trimmedReply := bytes.TrimSpace(reply)
	if len(trimmedReply) == 0 || isJSONNull(trimmedReply) || !json.Valid(trimmedReply) {
		p.logger().Warn("mcp transform hook returned invalid reply",
			"server", srv.ID, "plugin", pluginID, "account", cred.accountID, "hook", "mcpTransformStreamFrame", "reason", "invalid_json")
		return raw.Bytes()
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmedReply); err != nil {
		return raw.Bytes()
	}
	var out bytes.Buffer
	wroteData := false
	for _, line := range lines {
		content, ending := splitLineEnding(string(line))
		if strings.HasPrefix(content, "data:") {
			if !wroteData {
				out.WriteString("data: ")
				out.Write(compact.Bytes())
				out.WriteString(ending)
				wroteData = true
			}
			continue
		}
		out.WriteString(content)
		out.WriteString(ending)
	}
	return out.Bytes()
}

// forwardSSETransform streams upstream SSE events through the streamFrame
// hook, preserving flush and cancellation semantics.
func (p *Proxy) forwardSSETransform(w http.ResponseWriter, ctx context.Context, srv store.McpServerRow, cred credential, pluginID, method string, resp *http.Response, contentType string) {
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
	reader := bufio.NewReader(resp.Body)
	var block [][]byte
	writeBlock := func(lines [][]byte, terminator []byte) bool {
		out := p.transformSSEBlock(ctx, srv, cred, pluginID, method, lines)
		if len(out) > 0 {
			if _, err := w.Write(out); err != nil {
				return false
			}
		}
		if len(terminator) > 0 {
			if _, err := w.Write(terminator); err != nil {
				return false
			}
		}
		if flusher != nil {
			flusher.Flush()
		}
		return true
	}
	for {
		line, err := reader.ReadBytes('\n')
		if ctx.Err() != nil {
			return
		}
		if len(line) > 0 {
			if isBlankSSELine(line) {
				if !writeBlock(block, line) {
					return
				}
				block = nil
			} else {
				block = append(block, append([]byte(nil), line...))
			}
		}
		if err != nil {
			if len(block) > 0 {
				if !writeBlock(block, nil) {
					return
				}
			}
			return
		}
	}
}

// readLimited reads at most maxBytes from r; tooLarge is true when the body
// exceeds the limit.
func readLimited(r io.Reader, maxBytes int64) ([]byte, bool, error) {
	if maxBytes <= 0 {
		maxBytes = 10485760
	}
	limited := io.LimitReader(r, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, false, err
	}
	if int64(len(data)) > maxBytes {
		return nil, true, nil
	}
	return data, false, nil
}
