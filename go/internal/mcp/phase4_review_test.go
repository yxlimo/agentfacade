package mcp

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"agentfacade/internal/store"
)

func modernNamedBody(t *testing.T, method, name string, id int) string {
	t.Helper()
	meta := map[string]any{
		MetaKeyProtocolVersion:    ModernProtocolVersion,
		MetaKeyClientCapabilities: map[string]any{},
	}
	params := map[string]any{"name": name, "_meta": meta}
	if method == "resources/read" {
		params = map[string]any{"uri": name, "_meta": meta}
	}
	raw, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		t.Fatalf("marshal modern body: %v", err)
	}
	return string(raw)
}

func TestEntryParamHeaderColdStartRefreshesThenRejects(t *testing.T) {
	cases := []struct {
		name        string
		toolName    string
		arguments   string
		headerName  string
		headerValue string
	}{
		{name: "unknown tool", toolName: "ghost", arguments: `{}`, headerName: "Mcp-Param-Ghost", headerValue: "secret-param-value"},
		{name: "wrong mapped value", toolName: "echo", arguments: `{"q":"one"}`, headerName: "Mcp-Param-Query", headerValue: "secret-param-value"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newTestStore(t)
			schema := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}}`
			var mu sync.Mutex
			listCalls, callCalls := 0, 0
			upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
				switch rpcMethodOf(body) {
				case "tools/list":
					mu.Lock()
					listCalls++
					mu.Unlock()
					return http.StatusOK, schema
				case "tools/call":
					mu.Lock()
					callCalls++
					mu.Unlock()
					return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
				default:
					return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
				}
			})
			seedServer(t, st, "gh", upstream.URL, "api_key", `[{"name":"X-Key","value":"k-{api-key}"}]`, true)
			seedAccount(t, st, "acc", "gh", "acc", 1, true, "top-secret-key")
			p, logs := newProxyFor(t, st, upstream.URL)

			headers := modernHeaders(ModernProtocolVersion, "tools/call", tc.toolName)
			headers[tc.headerName] = tc.headerValue
			rr := serveProxy(p, "gh", postRequest(modernCallBody(tc.toolName, tc.arguments), headers))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("cold call with param header = %d %s, want 400", rr.Code, rr.Body.String())
			}
			if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
				t.Fatalf("error code = %d, want HeaderMismatch", env.Error.Code)
			}
			mu.Lock()
			gotLists, gotCalls := listCalls, callCalls
			mu.Unlock()
			if gotLists != 1 || gotCalls != 0 {
				t.Fatalf("upstream calls list=%d call=%d, want 1 and 0", gotLists, gotCalls)
			}
			hits := rec.snapshot()
			if len(hits) != 1 || rpcMethodOf(hits[0].body) != "tools/list" {
				t.Fatalf("upstream hits = %+v, want one tools/list", hits)
			}
			if got := hits[0].header.Get("X-Key"); got != "k-top-secret-key" {
				t.Fatalf("refresh credential header = %q", got)
			}
			logText := logs.String()
			for _, secret := range []string{"top-secret-key", tc.headerValue} {
				if strings.Contains(logText, secret) {
					t.Fatalf("log leaked %q: %s", secret, logText)
				}
			}
		})
	}
}

func TestEntryParamHeaderColdStartCorrectHeadersSucceed(t *testing.T) {
	st := newTestStore(t)
	schema := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}}`
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusOK, schema
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			if got := header.Get("Mcp-Param-Query"); got != "one" {
				t.Errorf("upstream Mcp-Param-Query = %q", got)
			}
			if got := header.Get("X-Key"); got != "k-top-secret-key" {
				t.Errorf("upstream X-Key = %q", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", `[{"name":"X-Key","value":"k-{api-key}"}]`, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "top-secret-key")
	p, _ := newProxyFor(t, st, upstream.URL)

	body := modernCallBody("echo", `{"q":"one"}`)
	headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
	headers["Mcp-Param-Query"] = "one"
	rr := serveProxy(p, "gh", postRequest(body, headers))
	if rr.Code != http.StatusOK {
		t.Fatalf("cold call with correct param header = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 1 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 1", gotLists, gotCalls)
	}
	hits := rec.snapshot()
	if len(hits) != 2 || rpcMethodOf(hits[0].body) != "tools/list" || rpcMethodOf(hits[1].body) != "tools/call" {
		t.Fatalf("upstream hits = %+v, want tools/list then tools/call", hits)
	}
	if string(hits[1].body) != body {
		t.Fatalf("forwarded body changed: %s", hits[1].body)
	}
}

func TestEntryParamHeaderRefreshFailureReturns502(t *testing.T) {
	st := newTestStore(t)
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusInternalServerError, `{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}`
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"ok":true}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", `[{"name":"X-Key","value":"k-{api-key}"}]`, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "top-secret-key")
	p, logs := newProxyFor(t, st, upstream.URL)

	headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
	headers["Mcp-Param-Query"] = "secret-param-value"
	rr := serveProxy(p, "gh", postRequest(modernCallBody("echo", `{"q":"one"}`), headers))
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("refresh failure status = %d %s, want 502", rr.Code, rr.Body.String())
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeUpstreamUnavailable {
		t.Fatalf("error code = %d, want upstream unavailable", env.Error.Code)
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 0 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 0", gotLists, gotCalls)
	}
	if hits := rec.snapshot(); len(hits) != 1 || rpcMethodOf(hits[0].body) != "tools/list" {
		t.Fatalf("upstream hits = %+v, want one tools/list", hits)
	}
	logText := logs.String()
	if !strings.Contains(logText, "mcp tools/list refresh failed") {
		t.Fatalf("missing refresh failure warning: %s", logText)
	}
	for _, secret := range []string{"top-secret-key", "secret-param-value"} {
		if strings.Contains(logText, secret) {
			t.Fatalf("log leaked %q: %s", secret, logText)
		}
	}
}

func TestEntryParamHeaderUnknownToolWithoutHeadersStillPasses(t *testing.T) {
	st := newTestStore(t)
	schema := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}}`
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusOK, schema
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"ok":true}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	p, _ := newProxyFor(t, st, upstream.URL)

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK {
		t.Fatalf("tools/list = %d %s", rr.Code, rr.Body.String())
	}
	body := modernCallBody("ghost", `{}`)
	rr = serveProxy(p, "gh", postRequest(body, modernHeaders(ModernProtocolVersion, "tools/call", "ghost")))
	if rr.Code != http.StatusOK {
		t.Fatalf("unknown tool without param headers = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 1 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 1", gotLists, gotCalls)
	}
	if got := string(rec.last(t).body); got != body {
		t.Fatalf("forwarded body changed: %s", got)
	}
}

func TestSnapshotConfigDigestIncludesPluginIDs(t *testing.T) {
	srv := store.McpServerRow{ID: "srv", URL: "https://up.example/mcp", AuthMode: "api_key", Headers: "[]"}
	other := srv
	other.PluginIDs = []string{"synth-transform"}
	if snapshotConfigDigest(srv) == snapshotConfigDigest(other) {
		t.Fatal("plugin binding must change the snapshot config digest")
	}
}

func TestTransformCatalogRenameUsesExternalSnapshotForEntryValidation(t *testing.T) {
	st := newTestStore(t)
	rawSchema := `{"tools":[{"name":"raw_tool","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	upstream, _ := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + rawSchema + `}`
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			var wire struct {
				Params map[string]json.RawMessage `json:"params"`
			}
			if err := json.Unmarshal(body, &wire); err != nil {
				t.Errorf("upstream call body json: %v", err)
			}
			if got := string(wire.Params["name"]); got != `"raw_tool"` {
				t.Errorf("upstream params.name = %s, want raw_tool", got)
			}
			if got := header.Get(HeaderName); got != "raw_tool" {
				t.Errorf("upstream Mcp-Name = %q, want raw_tool", got)
			}
			if got := header.Get("Mcp-Param-Query"); got != "one" {
				t.Errorf("upstream Mcp-Param-Query = %q, want one", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")

	var requestCalls int
	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		switch hook {
		case "mcpTransformCatalog":
			var result map[string]json.RawMessage
			if err := json.Unmarshal(value, &result); err != nil {
				return nil, err
			}
			result["tools"] = json.RawMessage(`[{"name":"public_tool","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]`)
			return json.Marshal(result)
		case "mcpTransformRequest":
			requestCalls++
			var wire map[string]json.RawMessage
			if err := json.Unmarshal(value, &wire); err != nil {
				return nil, err
			}
			if method == "tools/call" {
				var params map[string]json.RawMessage
				if err := json.Unmarshal(wire["params"], &params); err != nil {
					return nil, err
				}
				if string(params["name"]) == `"public_tool"` {
					params["name"] = json.RawMessage(`"raw_tool"`)
					wire["params"], _ = json.Marshal(params)
				}
			}
			return json.Marshal(wire)
		default:
			return value, nil
		}
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "public_tool") {
		t.Fatalf("transformed tools/list = %d %s", rr.Code, rr.Body.String())
	}
	afterList := requestCalls

	for _, tc := range []struct {
		name    string
		headers map[string]string
	}{
		{name: "missing param header", headers: modernHeaders(ModernProtocolVersion, "tools/call", "public_tool")},
		{
			name: "wrong param header",
			headers: func() map[string]string {
				h := modernHeaders(ModernProtocolVersion, "tools/call", "public_tool")
				h["Mcp-Param-Query"] = "two"
				return h
			}(),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := requestCalls
			rr := serveProxy(p, "gh", postRequest(modernCallBody("public_tool", `{"q":"one"}`), tc.headers))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status = %d %s, want 400", rr.Code, rr.Body.String())
			}
			if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
				t.Fatalf("error code = %d, want HeaderMismatch", env.Error.Code)
			}
			if requestCalls != before {
				t.Fatalf("rejected call invoked transformRequest: %d -> %d", before, requestCalls)
			}
			mu.Lock()
			gotCalls := callCalls
			mu.Unlock()
			if gotCalls != 0 {
				t.Fatalf("rejected call reached upstream tools/call %d times", gotCalls)
			}
		})
	}

	headers := modernHeaders(ModernProtocolVersion, "tools/call", "public_tool")
	headers["Mcp-Param-Query"] = "one"
	rr = serveProxy(p, "gh", postRequest(modernCallBody("public_tool", `{"q":"one"}`), headers))
	if rr.Code != http.StatusOK {
		t.Fatalf("correct public param headers = %d %s", rr.Code, rr.Body.String())
	}
	if requestCalls <= afterList {
		t.Fatalf("accepted call did not invoke transformRequest")
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 1 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 1", gotLists, gotCalls)
	}
}

func TestEntryRefreshWithTransformUsesCatalogExternalSnapshot(t *testing.T) {
	st := newTestStore(t)
	rawSchema := `{"tools":[{"name":"raw_tool","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	var listHeader http.Header
	upstream, _ := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			listHeader = header.Clone()
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + rawSchema + `}`
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			if got := header.Get(HeaderName); got != "raw_tool" {
				t.Errorf("upstream Mcp-Name = %q, want raw_tool", got)
			}
			if got := header.Get("Mcp-Param-Query"); got != "one" {
				t.Errorf("upstream Mcp-Param-Query = %q, want one", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")

	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		switch hook {
		case "mcpTransformCatalog":
			var result map[string]json.RawMessage
			if err := json.Unmarshal(value, &result); err != nil {
				return nil, err
			}
			result["tools"] = json.RawMessage(`[{"name":"public_tool","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]`)
			return json.Marshal(result)
		case "mcpTransformRequest":
			var wire map[string]json.RawMessage
			if err := json.Unmarshal(value, &wire); err != nil {
				return nil, err
			}
			var id string
			_ = json.Unmarshal(wire["id"], &id)
			if method == "tools/list" && id == refreshToolsListID {
				wire["headers"] = json.RawMessage(`{"X-Entry-Refresh":"yes"}`)
			}
			if method == "tools/call" {
				var params map[string]json.RawMessage
				if err := json.Unmarshal(wire["params"], &params); err != nil {
					return nil, err
				}
				if string(params["name"]) == `"public_tool"` {
					params["name"] = json.RawMessage(`"raw_tool"`)
					wire["params"], _ = json.Marshal(params)
				}
			}
			return json.Marshal(wire)
		default:
			return value, nil
		}
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	headers := modernHeaders(ModernProtocolVersion, "tools/call", "public_tool")
	headers["Mcp-Param-Query"] = "one"
	rr := serveProxy(p, "gh", postRequest(modernCallBody("public_tool", `{"q":"one"}`), headers))
	if rr.Code != http.StatusOK {
		t.Fatalf("cold transformed call = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	gotListHeader := listHeader
	mu.Unlock()
	if gotLists != 1 || gotCalls != 1 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 1", gotLists, gotCalls)
	}
	if got := gotListHeader.Get("X-Entry-Refresh"); got != "yes" {
		t.Fatalf("entry refresh transform header = %q", got)
	}
	if got := gotListHeader.Get(HeaderMethod); got != "tools/list" {
		t.Fatalf("entry refresh Mcp-Method = %q", got)
	}
}

func TestTransformCatalogErrorFallsBackToRawSnapshotValidation(t *testing.T) {
	st := newTestStore(t)
	rawSchema := `{"tools":[{"name":"raw_tool","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	var mu sync.Mutex
	listCalls, callCalls := 0, 0
	upstream, _ := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			listCalls++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + rawSchema + `}`
		case "tools/call":
			mu.Lock()
			callCalls++
			mu.Unlock()
			var wire struct {
				Params map[string]json.RawMessage `json:"params"`
			}
			_ = json.Unmarshal(body, &wire)
			if got := string(wire.Params["name"]); got != `"raw_tool"` {
				t.Errorf("upstream params.name = %s, want raw_tool", got)
			}
			if got := header.Get(HeaderName); got != "raw_tool" {
				t.Errorf("upstream Mcp-Name = %q, want raw_tool", got)
			}
			if got := header.Get("Mcp-Param-Query"); got != "one" {
				t.Errorf("upstream Mcp-Param-Query = %q, want one", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")

	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		if hook == "mcpTransformCatalog" {
			return nil, errors.New("catalog exploded")
		}
		return value, nil
	}
	p, logs := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "raw_tool") {
		t.Fatalf("catalog fallback = %d %s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(logs.String(), "mcp transform hook failed") {
		t.Fatalf("missing catalog failure warning: %s", logs.String())
	}

	badHeaders := modernHeaders(ModernProtocolVersion, "tools/call", "raw_tool")
	rr = serveProxy(p, "gh", postRequest(modernCallBody("raw_tool", `{"q":"one"}`), badHeaders))
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("missing param header with fallback snapshot = %d %s, want 400", rr.Code, rr.Body.String())
	}
	if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
		t.Fatalf("error code = %d, want HeaderMismatch", env.Error.Code)
	}
	mu.Lock()
	gotLists, gotCalls := listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 0 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 0", gotLists, gotCalls)
	}

	headers := modernHeaders(ModernProtocolVersion, "tools/call", "raw_tool")
	headers["Mcp-Param-Query"] = "one"
	rr = serveProxy(p, "gh", postRequest(modernCallBody("raw_tool", `{"q":"one"}`), headers))
	if rr.Code != http.StatusOK {
		t.Fatalf("correct param header with fallback snapshot = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotLists, gotCalls = listCalls, callCalls
	mu.Unlock()
	if gotLists != 1 || gotCalls != 1 {
		t.Fatalf("upstream calls list=%d call=%d, want 1 and 1", gotLists, gotCalls)
	}
}

func TestHeaderMismatchRefreshWithTransformUsesURLAndHeaders(t *testing.T) {
	st := newTestStore(t)
	oldSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	newSchema := `{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"q2":{"type":"string","x-mcp-header":"Q2"}}}}]}`
	var mu sync.Mutex
	primaryList, primaryCalls := 0, 0
	primary, _ := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			mu.Lock()
			primaryList++
			mu.Unlock()
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + oldSchema + `}`
		case "tools/call":
			mu.Lock()
			primaryCalls++
			attempt := primaryCalls
			mu.Unlock()
			if attempt == 1 {
				return http.StatusBadRequest, `{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"HeaderMismatch"}}`
			}
			if got := header.Get("Mcp-Param-Q2"); got != encodeParamHeaderString(" two ") {
				t.Errorf("retry Mcp-Param-Q2 = %q", got)
			}
			if got := header.Get("Mcp-Param-Query"); got != "" {
				t.Errorf("retry kept stale Mcp-Param-Query = %q", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	secondary, secondaryRec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		if rpcMethodOf(body) != "tools/list" {
			t.Errorf("secondary method = %q, want tools/list", rpcMethodOf(body))
		}
		if got := header.Get("X-Refresh"); got != "yes" {
			t.Errorf("secondary X-Refresh = %q", got)
		}
		if got := header.Get(HeaderMethod); got != "tools/list" {
			t.Errorf("secondary Mcp-Method = %q", got)
		}
		if got := header.Get(HeaderProtocolVersion); got != ModernProtocolVersion {
			t.Errorf("secondary protocol version = %q", got)
		}
		if got := header.Get("Authorization"); got != "Bearer secret-key" {
			t.Errorf("secondary Authorization = %q", got)
		}
		return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + newSchema + `}`
	})
	seedServerWithPlugins(t, st, "gh", primary.URL, "api_key", `[{"name":"Authorization","value":"Bearer {api-key}"}]`, []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret-key")

	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		if hook != "mcpTransformRequest" {
			return value, nil
		}
		var wire map[string]json.RawMessage
		if err := json.Unmarshal(value, &wire); err != nil {
			return nil, err
		}
		var id string
		_ = json.Unmarshal(wire["id"], &id)
		if method == "tools/list" && id == refreshToolsListID {
			wire["url"] = quoteJSONString(secondary.URL)
			wire["headers"] = json.RawMessage(`{"X-Refresh":"yes"}`)
		}
		return json.Marshal(wire)
	}
	p, _ := newProxyFor(t, st, primary.URL)
	p.Transforms = fake

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK {
		t.Fatalf("initial tools/list = %d %s", rr.Code, rr.Body.String())
	}
	headers := modernHeaders(ModernProtocolVersion, "tools/call", "echo")
	headers["Mcp-Param-Query"] = "one"
	rr = serveProxy(p, "gh", postRequest(modernCallBody("echo", `{"q":"one","q2":" two "}`), headers))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok"`) {
		t.Fatalf("retried transformed call = %d %s", rr.Code, rr.Body.String())
	}
	mu.Lock()
	gotPrimaryList, gotPrimaryCalls := primaryList, primaryCalls
	mu.Unlock()
	if gotPrimaryList != 1 || gotPrimaryCalls != 2 {
		t.Fatalf("primary calls list=%d call=%d, want 1 and 2", gotPrimaryList, gotPrimaryCalls)
	}
	secondaryHits := secondaryRec.snapshot()
	if len(secondaryHits) != 1 {
		t.Fatalf("secondary hits = %d, want 1", len(secondaryHits))
	}
}

func TestTransformRecomputedMcpNameUsesSentinelEncoding(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"ok":true}}`))
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		return value, nil
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	cases := []struct {
		name   string
		method string
	}{
		{name: "工具", method: "tools/call"},
		{name: "  padded  ", method: "prompts/get"},
		{name: "=?base64?literal?=", method: "resources/read"},
	}
	for _, tc := range cases {
		t.Run(tc.method, func(t *testing.T) {
			body := modernNamedBody(t, tc.method, tc.name, 2)
			encoded := encodeParamHeaderString(tc.name)
			before := hits.count()
			rr := serveProxy(p, "gh", postRequest(body, modernHeaders(ModernProtocolVersion, tc.method, encoded)))
			if rr.Code != http.StatusOK {
				t.Fatalf("encoded Mcp-Name rejected: %d %s", rr.Code, rr.Body.String())
			}
			if hits.count() != before+1 {
				t.Fatalf("upstream calls = %d, want %d", hits.count(), before+1)
			}
			got := hits.last(t).header.Get(HeaderName)
			if got != encoded {
				t.Fatalf("upstream Mcp-Name = %q, want %q", got, encoded)
			}
			decoded, ok := decodeParamHeader(got)
			if !ok || decoded != tc.name {
				t.Fatalf("decode upstream Mcp-Name = %q ok=%v, want %q", decoded, ok, tc.name)
			}

			rr = serveProxy(p, "gh", postRequest(body, modernHeaders(ModernProtocolVersion, tc.method, tc.name)))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("raw Mcp-Name accepted: %d %s", rr.Code, rr.Body.String())
			}
			if env := decodeRPCError(t, rr); env.Error.Code != codeHeaderMismatch {
				t.Fatalf("error code = %d, want HeaderMismatch", env.Error.Code)
			}
			if hits.count() != before+1 {
				t.Fatalf("raw-headers request reached upstream: calls=%d want %d", hits.count(), before+1)
			}
		})
	}
}

func TestHeaderMismatchRetryRecomputesEncodedMcpName(t *testing.T) {
	names := []string{"工具", "  padded  ", "=?base64?literal?="}
	for i, name := range names {
		t.Run(fmt.Sprintf("name_%d", i), func(t *testing.T) {
			st := newTestStore(t)
			var mu sync.Mutex
			callAttempts := 0
			var attempts []upstreamHit
			upstream, _ := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
				switch rpcMethodOf(body) {
				case "tools/list":
					return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}`
				case "tools/call":
					mu.Lock()
					callAttempts++
					attempt := callAttempts
					attempts = append(attempts, upstreamHit{header: header.Clone(), body: append([]byte(nil), body...)})
					mu.Unlock()
					if attempt == 1 {
						return http.StatusBadRequest, `{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"HeaderMismatch"}}`
					}
					return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"ok":true}}`
				default:
					return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
				}
			})
			seedServer(t, st, "gh", upstream.URL, "api_key", "[]", true)
			seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
			p, _ := newProxyFor(t, st, upstream.URL)

			body := modernNamedBody(t, "tools/call", name, 2)
			rr := serveProxy(p, "gh", postRequest(body, modernHeaders(ModernProtocolVersion, "tools/call", name)))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("raw Mcp-Name accepted: %d %s", rr.Code, rr.Body.String())
			}
			mu.Lock()
			gotBefore := callAttempts
			mu.Unlock()
			if gotBefore != 0 {
				t.Fatalf("raw Mcp-Name reached upstream %d times", gotBefore)
			}

			encoded := encodeParamHeaderString(name)
			rr = serveProxy(p, "gh", postRequest(body, modernHeaders(ModernProtocolVersion, "tools/call", encoded)))
			if rr.Code != http.StatusOK {
				t.Fatalf("retried call = %d %s", rr.Code, rr.Body.String())
			}
			mu.Lock()
			gotAttempts := callAttempts
			gotAttemptsList := append([]upstreamHit(nil), attempts...)
			mu.Unlock()
			if gotAttempts != 2 {
				t.Fatalf("tools/call attempts = %d, want 2", gotAttempts)
			}
			retryName := gotAttemptsList[1].header.Get(HeaderName)
			if retryName != encoded {
				t.Fatalf("retry Mcp-Name = %q, want %q", retryName, encoded)
			}
			decoded, ok := decodeParamHeader(retryName)
			if !ok || decoded != name {
				t.Fatalf("decode retry Mcp-Name = %q ok=%v, want %q", decoded, ok, name)
			}
		})
	}
}
