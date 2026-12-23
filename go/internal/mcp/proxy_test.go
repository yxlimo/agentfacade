package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/store"
)

// fake upstream records every request so tests can assert exactly what crossed
// the boundary: raw body bytes, forwarded MCP headers, and stripped credentials
type upstreamHit struct {
	method string
	header http.Header
	body   []byte
}

type upstreamRecorder struct {
	mu   sync.Mutex
	hits []upstreamHit
}

func (r *upstreamRecorder) add(hit upstreamHit) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.hits = append(r.hits, hit)
}

func (r *upstreamRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.hits)
}

func (r *upstreamRecorder) last(t *testing.T) upstreamHit {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.hits) == 0 {
		t.Fatal("upstream was not called")
	}
	return r.hits[len(r.hits)-1]
}

// newUpstream starts an httptest upstream and records every hit before handing
// it to respond; a nil respond answers a minimal successful JSON-RPC result
func newUpstream(t *testing.T, respond func(http.ResponseWriter, *http.Request)) (*httptest.Server, *upstreamRecorder) {
	t.Helper()
	rec := &upstreamRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		rec.add(upstreamHit{method: r.Method, header: r.Header.Clone(), body: body})
		if respond != nil {
			respond(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	}))
	t.Cleanup(srv.Close)
	return srv, rec
}

func newTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("store migrate: %v", err)
	}
	return st
}

func seedServer(t *testing.T, st *store.Store, id, upstreamURL, authMode, headers string, enabled bool) {
	t.Helper()
	err := st.InsertMcpServer(context.Background(), store.McpServerRow{
		ID: id, Label: id, URL: upstreamURL, AuthMode: authMode,
		Enabled: enabled, Headers: headers,
	})
	if err != nil {
		t.Fatalf("insert mcp server %s: %v", id, err)
	}
}

func seedAccount(t *testing.T, st *store.Store, id, platform, alias string, weight int, enabled bool, key string) {
	t.Helper()
	now := time.Now().UTC()
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: id, Platform: platform, Alias: alias, Enabled: enabled,
		Weight: weight, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
	if key == "" {
		return
	}
	payload, err := json.Marshal(map[string]string{"apiKey": key})
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	if err := st.SetSecret(context.Background(), "key:provider:"+id+":key", "key", string(payload)); err != nil {
		t.Fatalf("set secret for %s: %v", id, err)
	}
}

func newProxyFor(t *testing.T, st Store, upstream string) (*Proxy, *bytes.Buffer) {
	t.Helper()
	logs := &bytes.Buffer{}
	logger := slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	return NewProxy(st, logger, nil), logs
}

func serveProxy(p *Proxy, serverID string, req *http.Request) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	p.ServeHTTP(rr, req, serverID)
	return rr
}

func postRequest(body string, headers map[string]string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/mcp/test", strings.NewReader(body))
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	return req
}

func baseHeaders(extra map[string]string) map[string]string {
	h := map[string]string{
		"Content-Type": "application/json",
		"Accept":       "application/json, text/event-stream",
	}
	for name, value := range extra {
		h[name] = value
	}
	return h
}

func modernHeaders(version, method, name string) map[string]string {
	h := baseHeaders(map[string]string{
		HeaderProtocolVersion: version,
		HeaderMethod:          method,
	})
	if name != "" {
		h[HeaderName] = name
	}
	return h
}

func modernBody(method, name string) string {
	if method == "resources/read" {
		return `{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"` + name + `","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`
	}
	return `{"jsonrpc":"2.0","id":1,"method":"` + method + `","params":{"name":"` + name + `","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`
}

type rpcErrorEnvelope struct {
	ID    json.RawMessage `json:"id"`
	Error struct {
		Code    int            `json:"code"`
		Message string         `json:"message"`
		Data    map[string]any `json:"data"`
	} `json:"error"`
}

func decodeRPCError(t *testing.T, rr *httptest.ResponseRecorder) rpcErrorEnvelope {
	t.Helper()
	var envelope rpcErrorEnvelope
	if err := json.Unmarshal(rr.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode error body %q: %v", rr.Body.String(), err)
	}
	return envelope
}

func TestModernForwardingInjectsCredentialAndStripsCallerSecrets(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key",
		`[{"name":"Authorization","value":"Bearer {api-key}"},{"name":"X-Upstream-Account","value":"mcp-live"}]`, true)
	seedAccount(t, st, "acc-low", "github", "low", 10, true, "low-secret")
	seedAccount(t, st, "acc-high", "github", "high", 50, true, "live-secret")
	seedAccount(t, st, "acc-off", "github", "off", 100, false, "off-secret")

	p, logs := newProxyFor(t, st, upstream.URL)
	rawBody := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`
	req := postRequest(rawBody, modernHeaders("2026-07-28", "tools/call", "echo"))
	req.Header.Set("Authorization", "Bearer caller-secret")
	req.Header.Set("x-api-key", "caller-key")
	req.Header.Set("Cookie", "session=caller-cookie")
	req.Header.Set("User-Agent", "mcp-test-client")

	rr := serveProxy(p, "github", req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rr.Code, rr.Body.String())
	}

	hit := hits.last(t)
	if !bytes.Equal(hit.body, []byte(rawBody)) {
		t.Fatalf("raw body changed:\n got %q\nwant %q", hit.body, rawBody)
	}
	if got := hit.header.Get("Authorization"); got != "Bearer live-secret" {
		t.Fatalf("upstream Authorization = %q, want the highest enabled account key", got)
	}
	if got := hit.header.Get("X-Upstream-Account"); got != "mcp-live" {
		t.Fatalf("rendered template header = %q", got)
	}
	for _, name := range []string{"Cookie", "x-api-key", "Mcp-Session-Id"} {
		if got := hit.header.Get(name); got != "" {
			t.Fatalf("caller header %s leaked upstream: %q", name, got)
		}
	}
	if got := hit.header.Get(HeaderMethod); got != "tools/call" {
		t.Fatalf("Mcp-Method = %q", got)
	}
	if got := hit.header.Get(HeaderName); got != "echo" {
		t.Fatalf("Mcp-Name = %q", got)
	}
	if got := hit.header.Get("User-Agent"); got != "mcp-test-client" {
		t.Fatalf("safe client header dropped: %q", got)
	}

	for _, secret := range []string{"live-secret", "caller-secret", "caller-key", "caller-cookie", "low-secret"} {
		if strings.Contains(logs.String(), secret) {
			t.Fatalf("log leaked credential %q: %s", secret, logs.String())
		}
	}
	if !strings.Contains(logs.String(), "injected_headers") || !strings.Contains(logs.String(), "acc-high") {
		t.Fatalf("log did not record account/header names: %s", logs.String())
	}
}

func TestHTTPEntryRejections(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	validBody := modernBody("tools/list", "")
	tests := []struct {
		name    string
		req     *http.Request
		server  string
		status  int
		code    int
		message string
	}{
		{
			name:   "non-post is 405",
			req:    httptest.NewRequest(http.MethodGet, "/mcp/github", nil),
			server: "github", status: http.StatusMethodNotAllowed, code: codeInvalidRequest,
			message: "only POST is supported",
		},
		{
			name: "origin mismatch is 403",
			req: postRequest(validBody, baseHeaders(map[string]string{
				HeaderProtocolVersion: "2026-07-28", HeaderMethod: "tools/list", "Origin": "https://evil.example",
			})),
			server: "github", status: http.StatusForbidden, code: codeInvalidRequest, message: "origin not allowed",
		},
		{
			name: "content-type must be json",
			req: postRequest(validBody, baseHeaders(map[string]string{
				HeaderProtocolVersion: "2026-07-28", HeaderMethod: "tools/list", "Content-Type": "text/plain",
			})),
			server: "github", status: http.StatusUnsupportedMediaType, code: codeInvalidRequest,
			message: "content-type must be application/json",
		},
		{
			name: "accept needs both media types",
			req: postRequest(validBody, baseHeaders(map[string]string{
				HeaderProtocolVersion: "2026-07-28", HeaderMethod: "tools/list", "Accept": "application/json",
			})),
			server: "github", status: http.StatusNotAcceptable, code: codeInvalidRequest,
			message: "accept must include application/json and text/event-stream",
		},
		{
			name: "empty body is parse error",
			req: postRequest("", baseHeaders(map[string]string{
				HeaderProtocolVersion: "2026-07-28", HeaderMethod: "tools/list",
			})),
			server: "github", status: http.StatusBadRequest, code: codeParseError, message: "parse error",
		},
		{
			name: "invalid json is parse error",
			req: postRequest("{not json", baseHeaders(map[string]string{
				HeaderProtocolVersion: "2026-07-28", HeaderMethod: "tools/list",
			})),
			server: "github", status: http.StatusBadRequest, code: codeParseError, message: "parse error",
		},
		{
			name:   "batch is invalid request",
			req:    postRequest(`[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]`, modernHeaders("2026-07-28", "tools/list", "")),
			server: "github", status: http.StatusBadRequest, code: codeInvalidRequest, message: "batch requests are not supported",
		},
		{
			name:   "jsonrpc version is required",
			req:    postRequest(`{"jsonrpc":"1.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`, modernHeaders("2026-07-28", "tools/list", "")),
			server: "github", status: http.StatusBadRequest, code: codeInvalidRequest, message: "invalid jsonrpc version",
		},
		{
			name:   "unknown server is 404",
			req:    postRequest(validBody, modernHeaders("2026-07-28", "tools/list", "")),
			server: "nope", status: http.StatusNotFound, code: codeServerNotFound, message: "unknown mcp server",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rr := serveProxy(p, tc.server, tc.req)
			if rr.Code != tc.status {
				t.Fatalf("status = %d, want %d; body=%s", rr.Code, tc.status, rr.Body.String())
			}
			env := decodeRPCError(t, rr)
			if env.Error.Code != tc.code || env.Error.Message != tc.message {
				t.Fatalf("error = %d %q, want %d %q", env.Error.Code, env.Error.Message, tc.code, tc.message)
			}
		})
	}
}

func TestDisabledServerIsNotFound(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "off", upstream.URL, "api_key", "[]", false)
	p, _ := newProxyFor(t, st, upstream.URL)
	rr := serveProxy(p, "off", postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", "")))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rr.Code)
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeServerNotFound {
		t.Fatalf("code = %d, want %d", env.Error.Code, codeServerNotFound)
	}
	if hits.count() != 0 {
		t.Fatalf("disabled server reached upstream %d times", hits.count())
	}
}

func TestModernValidationRejections(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	validMeta := `{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}`
	tests := []struct {
		name   string
		body   string
		header map[string]string
		code   int
		text   string
		data   map[string]any
	}{
		{
			name:   "missing protocol header",
			body:   `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":` + validMeta + `}}`,
			header: baseHeaders(map[string]string{HeaderMethod: "tools/list"}),
			code:   codeInvalidParams, text: "missing MCP-Protocol-Version header",
		},
		{
			name:   "unsupported protocol version",
			body:   `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":` + validMeta + `}}`,
			header: modernHeaders("2099-01-01", "tools/list", ""),
			code:   codeUnsupportedProtocolVersion, text: "unsupported protocol version",
			data: map[string]any{"supported": []any{}, "requested": "2099-01-01"},
		},
		{
			name:   "missing meta",
			body:   `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`,
			header: modernHeaders("2026-07-28", "tools/list", ""),
			code:   codeInvalidParams, text: "missing params._meta",
		},
		{
			name:   "meta protocol version mismatch",
			body:   `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2025-06-18","io.modelcontextprotocol/clientCapabilities":{}}}}`,
			header: modernHeaders("2026-07-28", "tools/list", ""),
			code:   codeUnsupportedProtocolVersion, text: "unsupported protocol version",
			data: map[string]any{"supported": []any{}, "requested": "2025-06-18"},
		},
		{
			name:   "missing client capabilities",
			body:   `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}`,
			header: modernHeaders("2026-07-28", "tools/list", ""),
			code:   codeInvalidParams, text: "missing clientCapabilities in params._meta",
		},
		{
			name:   "method header mismatch",
			body:   modernBody("tools/list", ""),
			header: modernHeaders("2026-07-28", "resources/list", ""),
			code:   codeHeaderMismatch, text: "Mcp-Method does not match the request body",
		},
		{
			name:   "missing name header for tools/call",
			body:   modernBody("tools/call", "echo"),
			header: modernHeaders("2026-07-28", "tools/call", ""),
			code:   codeHeaderMismatch, text: "Mcp-Name does not match the request body",
		},
		{
			name:   "wrong name header for tools/call",
			body:   modernBody("tools/call", "echo"),
			header: modernHeaders("2026-07-28", "tools/call", "other"),
			code:   codeHeaderMismatch, text: "Mcp-Name does not match the request body",
		},
		{
			name:   "wrong name header for resources/read",
			body:   modernBody("resources/read", "file:///a"),
			header: modernHeaders("2026-07-28", "resources/read", "file:///b"),
			code:   codeHeaderMismatch, text: "Mcp-Name does not match the request body",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.count()
			rr := serveProxy(p, "github", postRequest(tc.body, tc.header))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", rr.Code, rr.Body.String())
			}
			env := decodeRPCError(t, rr)
			if env.Error.Code != tc.code || env.Error.Message != tc.text {
				t.Fatalf("error = %d %q, want %d %q", env.Error.Code, env.Error.Message, tc.code, tc.text)
			}
			if tc.data != nil {
				if got, ok := env.Error.Data["requested"].(string); !ok || got != tc.data["requested"] {
					t.Fatalf("data.requested = %v, want %v", env.Error.Data["requested"], tc.data["requested"])
				}
				supported, ok := env.Error.Data["supported"].([]any)
				if !ok || len(supported) != len(supportedProtocolVersions) {
					t.Fatalf("data.supported = %#v, want %d versions", env.Error.Data["supported"], len(supportedProtocolVersions))
				}
				if supported[0] != ModernProtocolVersion {
					t.Fatalf("supported[0] = %v, want modern version", supported[0])
				}
			}
			if hits.count() != before {
				t.Fatalf("rejected request reached upstream")
			}
		})
	}
}

func TestNotificationAcceptedWithoutUpstream(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)
	rr := serveProxy(p, "github", postRequest(
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		modernHeaders("2026-07-28", "notifications/initialized", ""),
	))
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", rr.Code)
	}
	if rr.Body.Len() != 0 {
		t.Fatalf("notification body = %q, want empty", rr.Body.String())
	}
	if hits.count() != 0 {
		t.Fatalf("notification reached upstream %d times", hits.count())
	}
}

func TestMissingCredentialAndUnsupportedAuthMode(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc-empty", "github", "empty", 1, true, "")
	// An oauth server without the core OAuth service is not an
	// unsupported mode, it is a missing credential: report
	// missing_credential and never reach the upstream.
	seedServer(t, st, "oauth", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-oauth", "oauth", "oauth", 1, true, "")
	p, _ := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "github", postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", "")))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("missing key status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if env.Error.Code != codeMissingCredential {
		t.Fatalf("missing key code = %d, want %d", env.Error.Code, codeMissingCredential)
	}
	if reason, _ := env.Error.Data["reason"].(string); reason != "missing_credential" {
		t.Fatalf("reason = %q", reason)
	}
	if hits.count() != 0 {
		t.Fatalf("missing key reached upstream")
	}

	rr = serveProxy(p, "oauth", postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", "")))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("oauth status = %d, want 502", rr.Code)
	}
	env = decodeRPCError(t, rr)
	if env.Error.Code != codeMissingCredential {
		t.Fatalf("oauth code = %d, want %d", env.Error.Code, codeMissingCredential)
	}
	if reason, _ := env.Error.Data["reason"].(string); reason != "missing_credential" {
		t.Fatalf("oauth reason = %q", reason)
	}
	if hits.count() != 0 {
		t.Fatalf("oauth mode reached upstream")
	}
}

func TestUpstreamErrorPassesThrough(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"upstream":"rate limited"}`))
	})
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)
	rr := serveProxy(p, "github", postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", "")))
	if rr.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", rr.Code)
	}
	if got := rr.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("content-type = %q", got)
	}
	if got := rr.Body.String(); got != `{"upstream":"rate limited"}` {
		t.Fatalf("body = %q, want upstream body unchanged", got)
	}
}

type flushRecorder struct {
	*httptest.ResponseRecorder
	flushes int
}

func (f *flushRecorder) Flush() {
	f.flushes++
	f.ResponseRecorder.Flush()
}

func TestSSEStreamIsFlushed(t *testing.T) {
	st := newTestStore(t)
	chunks := []string{"event: message\ndata: {\"n\":1}\n\n", "event: message\ndata: {\"n\":2}\n\n"}
	upstream, _ := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		for _, chunk := range chunks {
			_, _ = w.Write([]byte(chunk))
			if flusher != nil {
				flusher.Flush()
			}
		}
	})
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	rr := &flushRecorder{ResponseRecorder: httptest.NewRecorder()}
	p.ServeHTTP(rr, postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", "")), "github")
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d", rr.Code)
	}
	if got := rr.Header().Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("content-type = %q", got)
	}
	if got := rr.Header().Get("X-Accel-Buffering"); got != "no" {
		t.Fatalf("x-accel-buffering = %q", got)
	}
	if got := rr.Body.String(); got != chunks[0]+chunks[1] {
		t.Fatalf("body = %q", got)
	}
	if rr.flushes == 0 {
		t.Fatal("stream was copied without flushing")
	}
}

func TestLegacyInitializeMintsGatewaySession(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(HeaderSessionID, "upstream-session-1")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}`))
	})
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"test"},"capabilities":{}}}`
	rr := serveProxy(p, "github", postRequest(initBody, baseHeaders(nil)))
	if rr.Code != http.StatusOK {
		t.Fatalf("initialize status = %d body=%s", rr.Code, rr.Body.String())
	}
	gatewaySession := rr.Header().Get(HeaderSessionID)
	if gatewaySession == "" {
		t.Fatal("initialize did not mint Mcp-Session-Id")
	}
	if gatewaySession == "upstream-session-1" {
		t.Fatal("gateway leaked the upstream session id")
	}
	if got := rr.Body.String(); got != `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}` {
		t.Fatalf("initialize body = %q", got)
	}
	if hit := hits.last(t); hit.header.Get(HeaderSessionID) != "" {
		t.Fatalf("initialize forwarded session header %q", hit.header.Get(HeaderSessionID))
	}

	req := postRequest(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		baseHeaders(map[string]string{
			HeaderProtocolVersion: "2025-06-18",
			HeaderSessionID:       gatewaySession,
		}))
	req.Header.Set(HeaderSessionID, gatewaySession)
	rr = serveProxy(p, "github", req)
	if rr.Code != http.StatusOK {
		t.Fatalf("session follow-up status = %d body=%s", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get(HeaderSessionID); got != "upstream-session-1" {
		t.Fatalf("follow-up upstream session = %q, want recorded upstream id", got)
	}

	rr = serveProxy(p, "github", postRequest(`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
		baseHeaders(map[string]string{HeaderProtocolVersion: "2025-06-18", HeaderSessionID: "not-minted"})))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("unknown session status = %d", rr.Code)
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeInvalidRequest || env.Error.Data["type"] != "InvalidSession" {
		t.Fatalf("unknown session error = %d %#v", env.Error.Code, env.Error.Data)
	}
}

const sseInitializeBody = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"figma\",\"version\":\"1.0\"}}}\n\n"

const legacyInitializeBody = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"test"},"capabilities":{}}}`

func TestLegacyInitializeSSEWithUpstreamSessionMintsGatewaySession(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set(HeaderSessionID, "upstream-session-sse")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(sseInitializeBody))
	})
	seedServer(t, st, "figma", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "figma", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "figma", postRequest(legacyInitializeBody, baseHeaders(nil)))
	if rr.Code != http.StatusOK {
		t.Fatalf("initialize status = %d body=%s", rr.Code, rr.Body.String())
	}
	if got := rr.Header().Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("initialize content-type = %q, want text/event-stream preserved", got)
	}
	if got := rr.Body.String(); got != sseInitializeBody {
		t.Fatalf("initialize body changed:\n got %q\nwant %q", got, sseInitializeBody)
	}
	gatewaySession := rr.Header().Get(HeaderSessionID)
	if gatewaySession == "" {
		t.Fatal("SSE initialize did not mint Mcp-Session-Id")
	}
	if gatewaySession == "upstream-session-sse" {
		t.Fatal("gateway leaked the upstream session id")
	}
	if hit := hits.last(t); hit.header.Get(HeaderSessionID) != "" {
		t.Fatalf("initialize forwarded session header %q", hit.header.Get(HeaderSessionID))
	}

	rr = serveProxy(p, "figma", postRequest(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		baseHeaders(map[string]string{
			HeaderProtocolVersion: "2025-06-18",
			HeaderSessionID:       gatewaySession,
		})))
	if rr.Code != http.StatusOK {
		t.Fatalf("session follow-up status = %d body=%s", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get(HeaderSessionID); got != "upstream-session-sse" {
		t.Fatalf("follow-up upstream session = %q, want recorded upstream id", got)
	}
}

func TestLegacyInitializeSSEWithoutUpstreamSessionMintsGatewaySession(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(sseInitializeBody))
	})
	seedServer(t, st, "figma", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "figma", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "figma", postRequest(legacyInitializeBody, baseHeaders(nil)))
	if rr.Code != http.StatusOK {
		t.Fatalf("initialize status = %d body=%s", rr.Code, rr.Body.String())
	}
	if got := rr.Header().Get("Content-Type"); got != "text/event-stream; charset=utf-8" {
		t.Fatalf("initialize content-type = %q, want upstream value preserved", got)
	}
	if got := rr.Body.String(); got != sseInitializeBody {
		t.Fatalf("initialize body changed:\n got %q\nwant %q", got, sseInitializeBody)
	}
	gatewaySession := rr.Header().Get(HeaderSessionID)
	if gatewaySession == "" {
		t.Fatal("SSE initialize without upstream session did not mint Mcp-Session-Id")
	}

	rr = serveProxy(p, "figma", postRequest(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		baseHeaders(map[string]string{
			HeaderProtocolVersion: "2025-06-18",
			HeaderSessionID:       gatewaySession,
		})))
	if rr.Code != http.StatusOK {
		t.Fatalf("session follow-up status = %d body=%s", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get(HeaderSessionID); got != "" {
		t.Fatalf("follow-up upstream session = %q, want empty when upstream sent none", got)
	}
}

func TestLegacyInitializeSSEFailuresDoNotMintSession(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{"rpc error", http.StatusOK, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"boom\"}}\n\n"},
		{"malformed data", http.StatusOK, "event: message\ndata: {not-json\n\n"},
		{"no result", http.StatusOK, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"notifications/progress\",\"params\":{}}\n\n"},
		{"non-2xx with result", http.StatusBadGateway, sseInitializeBody},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newTestStore(t)
			upstream, _ := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set(HeaderSessionID, "upstream-session-sse")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			seedServer(t, st, "figma", upstream.URL, "api_key", "[]", true)
			seedAccount(t, st, "acc", "figma", "acc", 1, true, "key")
			p, _ := newProxyFor(t, st, upstream.URL)

			rr := serveProxy(p, "figma", postRequest(legacyInitializeBody, baseHeaders(nil)))
			if rr.Code != tc.status {
				t.Fatalf("initialize status = %d, want upstream %d body=%s", rr.Code, tc.status, rr.Body.String())
			}
			if got := rr.Header().Get(HeaderSessionID); got != "" {
				t.Fatalf("failed SSE initialize minted session %q", got)
			}
			if got := rr.Body.String(); got != tc.body {
				t.Fatalf("initialize body changed:\n got %q\nwant %q", got, tc.body)
			}
		})
	}
}

func TestLegacyInitializeValidation(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "github", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "github", "acc", 1, true, "key")
	p, _ := newProxyFor(t, st, upstream.URL)

	cases := []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2099-01-01"}}`,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
	}
	for _, body := range cases {
		rr := serveProxy(p, "github", postRequest(body, baseHeaders(nil)))
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("status = %d body=%s", rr.Code, rr.Body.String())
		}
		env := decodeRPCError(t, rr)
		if env.Error.Code != codeUnsupportedProtocolVersion {
			t.Fatalf("code = %d, want %d", env.Error.Code, codeUnsupportedProtocolVersion)
		}
		supported, ok := env.Error.Data["supported"].([]any)
		if !ok || len(supported) != len(supportedProtocolVersions) {
			t.Fatalf("supported = %#v", env.Error.Data["supported"])
		}
		if supported[0] != ModernProtocolVersion || supported[1] != "2025-11-25" {
			t.Fatalf("supported order = %#v", supported)
		}
	}
	if hits.count() != 0 {
		t.Fatalf("invalid initialize reached upstream")
	}
}
