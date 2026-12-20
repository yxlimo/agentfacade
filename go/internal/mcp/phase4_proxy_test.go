package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/store"
)

func seedServerWithPlugins(t *testing.T, st *store.Store, id, upstreamURL, authMode, headers string, pluginIDs []string, enabled bool) {
	t.Helper()
	err := st.InsertMcpServer(context.Background(), store.McpServerRow{
		ID:        id,
		Label:     id,
		URL:       upstreamURL,
		AuthMode:  authMode,
		Headers:   headers,
		PluginIDs: pluginIDs,
		Enabled:   enabled,
	})
	if err != nil {
		t.Fatalf("insert mcp server %s: %v", id, err)
	}
}

func newScriptedUpstream(t *testing.T, respond func(body []byte, header http.Header, w http.ResponseWriter) (int, string)) (*httptest.Server, *upstreamRecorder) {
	t.Helper()
	rec := &upstreamRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		header := r.Header.Clone()
		rec.add(upstreamHit{method: r.Method, header: header, body: body})
		status, out := respond(body, header, w)
		if status == 0 {
			status = http.StatusOK
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(out))
	}))
	t.Cleanup(srv.Close)
	return srv, rec
}

func rpcMethodOf(body []byte) string {
	var envelope struct {
		Method string `json:"method"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ""
	}
	return envelope.Method
}

func (r *upstreamRecorder) snapshot() []upstreamHit {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]upstreamHit, len(r.hits))
	copy(out, r.hits)
	return out
}

func modernCallBody(name, arguments string) string {
	return `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"` + name + `","arguments":` + arguments + `,"_meta":{"` + MetaKeyProtocolVersion + `":"` + ModernProtocolVersion + `","` + MetaKeyClientCapabilities + `":{}}}}`
}

func TestEntryParamHeaderValidationRejectsMismatch(t *testing.T) {
	st := newTestStore(t)
	schema := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"},"nested":{"type":"object","properties":{"count":{"type":"integer","x-mcp-header":"Count"},"flag":{"type":"boolean","x-mcp-header":"Flag"}}}}}}]}}`
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(schema))
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", `[{"name":"X-Key","value":"k-{api-key}"}]`, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, logs := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK || rr.Body.String() != schema {
		t.Fatalf("tools/list = %d %s", rr.Code, rr.Body.String())
	}

	callArgs := `{"q":" hi ","nested":{"count":3,"flag":true}}`
	validHeaders := func() map[string]string {
		h := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
		h["Mcp-Param-Query"] = encodeParamHeaderString(" hi ")
		h["Mcp-Param-Count"] = "3"
		h["Mcp-Param-Flag"] = "true"
		return h
	}
	validBody := modernCallBody("echo", callArgs)
	rr = serveProxy(p, "gh", postRequest(validBody, validHeaders()))
	if rr.Code != http.StatusOK {
		t.Fatalf("valid param headers rejected: %d %s logs=%s", rr.Code, rr.Body.String(), logs.String())
	}
	hit := hits.last(t)
	if string(hit.body) != validBody {
		t.Fatalf("body changed: %s", hit.body)
	}
	if hit.header.Get("Mcp-Param-Query") != encodeParamHeaderString(" hi ") ||
		hit.header.Get("Mcp-Param-Count") != "3" ||
		hit.header.Get("Mcp-Param-Flag") != "true" {
		t.Fatalf("upstream param headers = %v", hit.header)
	}
	if got := hit.header.Get("X-Key"); got != "k-secret" {
		t.Fatalf("injected credential = %q", got)
	}

	cases := []struct {
		name   string
		body   string
		header func() (*http.Request, map[string]string)
	}{
		{
			name: "missing present param header",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				delete(h, "Mcp-Param-Count")
				return nil, h
			},
		},
		{
			name: "wrong value",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				h["Mcp-Param-Query"] = "hi"
				return nil, h
			},
		},
		{
			name: "malformed sentinel",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				h["Mcp-Param-Query"] = "=?base64?***?="
				return nil, h
			},
		},
		{
			name: "integer value mismatch",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				h["Mcp-Param-Count"] = "4"
				return nil, h
			},
		},
		{
			name: "header for absent argument",
			body: modernCallBody("echo", `{"q":" hi ","nested":{"count":3}}`),
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				return nil, h
			},
		},
		{
			name: "unknown Mcp-Param header",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				h := validHeaders()
				h["Mcp-Param-Extra"] = "x"
				return nil, h
			},
		},
		{
			name: "duplicate header values",
			body: validBody,
			header: func() (*http.Request, map[string]string) {
				return nil, validHeaders()
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.count()
			req := postRequest(tc.body, nil)
			for name, value := range func() map[string]string {
				if tc.header == nil {
					return validHeaders()
				}
				_, h := tc.header()
				return h
			}() {
				req.Header.Set(name, value)
			}
			if tc.name == "duplicate header values" {
				req.Header.Add("Mcp-Param-Query", encodeParamHeaderString(" hi "))
			}
			rr := serveProxy(p, "gh", req)
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", rr.Code, rr.Body.String())
			}
			env := decodeRPCError(t, rr)
			if env.Error.Code != codeHeaderMismatch || env.Error.Message != "Mcp-Param headers do not match the request body" {
				t.Fatalf("error = %d %q", env.Error.Code, env.Error.Message)
			}
			if hits.count() != before {
				t.Fatal("rejected param headers reached upstream")
			}
		})
	}
	if strings.Contains(logs.String(), "secret") {
		t.Fatalf("log leaked credential: %s", logs.String())
	}
}

func TestInvalidToolSchemaBlocksParamHeadersButPassesPlainCall(t *testing.T) {
	st := newTestStore(t)
	schema := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"bad","inputSchema":{"type":"object","properties":{"n":{"type":"number","x-mcp-header":"N"}}}}]}}`
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(schema))
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, logs := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK || rr.Body.String() != schema {
		t.Fatalf("invalid tool altered catalog response: %d %s", rr.Code, rr.Body.String())
	}
	afterList := hits.count()
	headers := modernHeaders(ModernProtocolVersion, "tools/call", "bad")
	headers["Mcp-Param-N"] = "whatever"
	rr = serveProxy(p, "gh", postRequest(modernCallBody("bad", `{"n":1}`), headers))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("call with invalid schema and param header = %d %s, want 400", rr.Code, rr.Body.String())
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
		t.Fatalf("error code = %d, want HeaderMismatch", env.Error.Code)
	}
	if hits.count() != afterList {
		t.Fatal("invalid tool call with param header reached upstream")
	}

	plainHeaders := modernHeaders(ModernProtocolVersion, "tools/call", "bad")
	rr = serveProxy(p, "gh", postRequest(modernCallBody("bad", `{"n":1}`), plainHeaders))
	if rr.Code != http.StatusOK {
		t.Fatalf("plain call to invalid schema tool was blocked: %d %s", rr.Code, rr.Body.String())
	}
	logText := logs.String()
	if !strings.Contains(logText, "mcp tool schema invalid") ||
		!strings.Contains(logText, "unsupported_x_mcp_header_type") {
		t.Fatalf("missing invalid schema warning: %s", logText)
	}
}

func TestHeaderMismatchRefreshesSnapshotAndRetries(t *testing.T) {
	for _, errorStatus := range []int{http.StatusBadRequest, http.StatusOK} {
		t.Run(fmt.Sprintf("upstream_http_%d", errorStatus), func(t *testing.T) {
			st := newTestStore(t)
			oldSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
			newSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q2":{"type":"string","x-mcp-header":"Q2"}}}}]}`
			var mu sync.Mutex
			listCalls := 0
			callAttempts := 0
			upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
				switch rpcMethodOf(body) {
				case "tools/list":
					mu.Lock()
					listCalls++
					current := listCalls
					mu.Unlock()
					page := oldSchema
					if current >= 2 {
						page = newSchema
					}
					return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + page + `}`
				case "tools/call":
					mu.Lock()
					callAttempts++
					attempt := callAttempts
					mu.Unlock()
					if attempt == 1 {
						return errorStatus, `{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"HeaderMismatch"}}`
					}
					if got := header.Get("Mcp-Param-Q2"); got != encodeParamHeaderString(" two ") {
						t.Errorf("retry Mcp-Param-Q2 = %q, want %q", got, encodeParamHeaderString(" two "))
					}
					if got := header.Get("Mcp-Param-Query"); got != "" {
						t.Errorf("retry kept stale Mcp-Param-Query = %q", got)
					}
					return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
				default:
					return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
				}
			})
			seedServer(t, st, "gh", upstream.URL, "api_key", `[{"name":"Authorization","value":"Bearer {api-key}"}]`, true)
			seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret-key")
			p, _ := newProxyFor(t, st, upstream.URL)

			rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
			if rr.Code != http.StatusOK {
				t.Fatalf("initial tools/list = %d %s", rr.Code, rr.Body.String())
			}
			headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
			headers["Mcp-Param-Query"] = "one"
			rr = serveProxy(p, "gh", postRequest(modernCallBody("echo", `{"q":"one","q2":" two "}`), headers))
			if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"text":"ok"`) {
				t.Fatalf("retried call = %d %s", rr.Code, rr.Body.String())
			}
			mu.Lock()
			gotCalls := callAttempts
			gotLists := listCalls
			mu.Unlock()
			if gotCalls != 2 {
				t.Fatalf("tools/call attempts = %d, want 2", gotCalls)
			}
			if gotLists != 2 {
				t.Fatalf("tools/list requests = %d, want 2 (initial + refresh)", gotLists)
			}
			hits := rec.snapshot()
			if len(hits) != 4 {
				t.Fatalf("upstream hits = %d, want 4: %+v", len(hits), hits)
			}
			refresh := hits[2]
			if rpcMethodOf(refresh.body) != "tools/list" {
				t.Fatalf("refresh method = %q", rpcMethodOf(refresh.body))
			}
			if refresh.header.Get(HeaderMethod) != "tools/list" ||
				refresh.header.Get(HeaderProtocolVersion) != ModernProtocolVersion {
				t.Fatalf("refresh protocol headers = %v", refresh.header)
			}
			if refresh.header.Get("Authorization") != "Bearer secret-key" {
				t.Fatalf("refresh auth header = %q", refresh.header.Get("Authorization"))
			}
			retryHit := hits[3]
			if retryHit.header.Get("Authorization") != "Bearer secret-key" {
				t.Fatalf("retry auth header = %q", retryHit.header.Get("Authorization"))
			}
			if got := retryHit.header.Get("Mcp-Param-Q2"); got != encodeParamHeaderString(" two ") {
				t.Fatalf("retry Q2 header = %q", got)
			}
			if got := retryHit.header.Get("Mcp-Param-Query"); got != "" {
				t.Fatalf("retry Query header = %q", got)
			}
		})
	}
}

func TestHeaderMismatchRetryStopsAfterOneRetry(t *testing.T) {
	st := newTestStore(t)
	schema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	errorBody := `{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"HeaderMismatch"}}`
	var mu sync.Mutex
	listCalls := 0
	callAttempts := 0
	upstream, rec := newScriptedUpstream(t, func(body []byte, _ http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + schema + `}`
		case "tools/call":
			mu.Lock()
			callAttempts++
			mu.Unlock()
			return http.StatusBadRequest, errorBody
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, _ := newProxyFor(t, st, upstream.URL)
	serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))

	headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
	headers["Mcp-Param-Query"] = "one"
	rr := serveProxy(p, "gh", postRequest(modernCallBody("echo", `{"q":"one"}`), headers))
	if rr.Code != http.StatusBadRequest || rr.Body.String() != errorBody {
		t.Fatalf("exhausted retry = %d %s, want original upstream error", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotCalls := callAttempts
	gotLists := listCalls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("tools/call attempts = %d, want exactly 2 (call + one retry)", gotCalls)
	}
	if gotLists != 2 {
		t.Fatalf("tools/list requests = %d, want exactly 2 (initial + one refresh)", gotLists)
	}
	if len(rec.snapshot()) != 4 {
		t.Fatalf("upstream hits = %d, want 4", len(rec.snapshot()))
	}
}

func TestHeaderMismatchAndOAuthRefreshShareBoundedAttempts(t *testing.T) {
	st := newTestStore(t)
	oldSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	newSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q2":{"type":"string","x-mcp-header":"Q2"}}}}]}`
	var mu sync.Mutex
	listCalls := 0
	callAttempts := 0
	upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, w http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			current := listCalls
			mu.Unlock()
			page := oldSchema
			if current >= 2 {
				page = newSchema
			}
			if current >= 2 && header.Get("Authorization") != "Bearer new-token" {
				t.Errorf("refresh auth = %q", header.Get("Authorization"))
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + page + `}`
		case "tools/call":
			mu.Lock()
			callAttempts++
			attempt := callAttempts
			mu.Unlock()
			switch attempt {
			case 1:
				if header.Get("Authorization") != "Bearer old-token" {
					t.Errorf("attempt 1 auth = %q", header.Get("Authorization"))
				}
				w.Header().Set("WWW-Authenticate", `Bearer realm="mcp"`)
				return http.StatusUnauthorized, `{"error":"unauthorized"}`
			case 2:
				if header.Get("Authorization") != "Bearer new-token" {
					t.Errorf("attempt 2 auth = %q", header.Get("Authorization"))
				}
				return http.StatusBadRequest, `{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"HeaderMismatch"}}`
			case 3:
				if header.Get("Authorization") != "Bearer new-token" {
					t.Errorf("attempt 3 auth = %q", header.Get("Authorization"))
				}
				if got := header.Get("Mcp-Param-Q2"); got != encodeParamHeaderString("two") {
					t.Errorf("attempt 3 Q2 header = %q", got)
				}
				return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
			default:
				t.Errorf("unexpected attempt %d", attempt)
				return http.StatusInternalServerError, `{}`
			}
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	// The scripted upstream writes WWW-Authenticate but newScriptedUpstream sets
	// Content-Type only; override response headers are added before WriteHeader.
	_ = upstream
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 1, true, "")
	auth := newFakeAuthPlugins("auth")
	auth.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer old-token"), nil }
	auth.refresh["acc-1"] = func(string) (string, error) { return readyReply("Authorization", "Bearer new-token"), nil }
	p := newOAuthProxy(t, st, auth)

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK {
		t.Fatalf("initial list = %d %s", rr.Code, rr.Body.String())
	}
	headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
	headers["Mcp-Param-Query"] = "one"
	rr = serveProxy(p, "gh", postRequest(modernCallBody("echo", `{"q":"one","q2":"two"}`), headers))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"text":"ok"`) {
		t.Fatalf("combined refresh call = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotCalls := callAttempts
	gotLists := listCalls
	mu.Unlock()
	if gotCalls != 3 {
		t.Fatalf("tools/call attempts = %d, want 3", gotCalls)
	}
	if gotLists != 2 {
		t.Fatalf("tools/list requests = %d, want 2", gotLists)
	}
	if got := auth.countHook("mcpAuthRefresh", "acc-1"); got != 1 {
		t.Fatalf("oauth refresh hook calls = %d, want 1", got)
	}
	hits := rec.snapshot()
	if len(hits) != 5 {
		t.Fatalf("upstream hits = %d, want 5", len(hits))
	}
}

func TestClientCancelPropagatesToUpstream(t *testing.T) {
	st := newTestStore(t)
	started := make(chan struct{})
	canceled := make(chan struct{})
	stop := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-stop:
		}
	}))
	t.Cleanup(upstream.Close)
	defer close(stop)
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, _ := newProxyFor(t, st, upstream.URL)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := postRequest(modernCallBody("echo", `{}`), modernHeaders(ModernProtocolVersion, "tools/call", "echo")).WithContext(ctx)
	rr := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		p.ServeHTTP(rr, req, "gh")
		close(done)
	}()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream request did not start")
	}
	cancel()
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("client cancel did not propagate to the upstream request context")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("proxy did not return after client cancel")
	}
}

func TestFullMethodPassthroughKeepsRawBodyAndHeaders(t *testing.T) {
	st := newTestStore(t)
	upstreamBody := `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(upstreamBody))
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, _ := newProxyFor(t, st, upstream.URL)

	meta := `"` + MetaKeyProtocolVersion + `":"` + ModernProtocolVersion + `","` + MetaKeyClientCapabilities + `":{}`
	cases := []struct {
		method string
		name   string
		body   string
	}{
		{method: "resources/read", name: "file:///a", body: `{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"file:///a","_meta":{` + meta + `}}}`},
		{method: "prompts/get", name: "greet", body: `{"jsonrpc":"2.0","id":2,"method":"prompts/get","params":{"name":"greet","_meta":{` + meta + `}}}`},
		{method: "resources/list", name: "", body: modernBody("resources/list", "")},
		{method: "prompts/list", name: "", body: modernBody("prompts/list", "")},
		{method: "server/discover", name: "", body: modernBody("server/discover", "")},
	}
	for _, tc := range cases {
		t.Run(tc.method, func(t *testing.T) {
			headers := modernHeaders(ModernProtocolVersion, tc.method, tc.name)
			rr := serveProxy(p, "gh", postRequest(tc.body, headers))
			if rr.Code != http.StatusOK || rr.Body.String() != upstreamBody {
				t.Fatalf("response = %d %s", rr.Code, rr.Body.String())
			}
			hit := hits.last(t)
			if string(hit.body) != tc.body {
				t.Fatalf("raw body changed: %s", hit.body)
			}
			if hit.header.Get(HeaderMethod) != tc.method || hit.header.Get(HeaderName) != tc.name {
				t.Fatalf("protocol headers = method %q name %q", hit.header.Get(HeaderMethod), hit.header.Get(HeaderName))
			}
		})
	}
}

func TestMcpNameSentinelIsDecodedBeforeComparison(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, _ := newProxyFor(t, st, upstream.URL)

	toolName := "工具"
	headers := modernHeaders(ModernProtocolVersion, "tools/call", encodeParamHeaderString(toolName))
	body := `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"` + toolName + `","arguments":{},"_meta":{"` + MetaKeyProtocolVersion + `":"` + ModernProtocolVersion + `","` + MetaKeyClientCapabilities + `":{}}}}`
	rr := serveProxy(p, "gh", postRequest(body, headers))
	if rr.Code != http.StatusOK {
		t.Fatalf("sentinel Mcp-Name rejected: %d %s", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get(HeaderName); got != encodeParamHeaderString(toolName) {
		t.Fatalf("upstream Mcp-Name = %q", got)
	}
	headers[HeaderName] = encodeParamHeaderString("other")
	rr = serveProxy(p, "gh", postRequest(body, headers))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("unencoded non-ASCII Mcp-Name status = %d", rr.Code)
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
		t.Fatalf("code = %d, want HeaderMismatch", env.Error.Code)
	}
}
