package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type transformCall struct {
	pluginID  string
	accountID string
	hook      string
	method    string
	value     json.RawMessage
}

type fakeTransforms struct {
	ids []string

	mu      sync.Mutex
	calls   []transformCall
	handler func(hook, method string, value json.RawMessage) (json.RawMessage, error)
}

func (f *fakeTransforms) McpTransformPluginIDs() []string {
	return f.ids
}

func (f *fakeTransforms) CallHook(_ context.Context, pluginID, accountID, hook string, input any) (json.RawMessage, error) {
	var method string
	var value json.RawMessage
	if v, ok := input.(map[string]any); ok {
		if m, ok := v["method"].(string); ok {
			method = m
		}
		if raw, ok := v["value"].(json.RawMessage); ok {
			value = raw
		}
	}
	f.mu.Lock()
	f.calls = append(f.calls, transformCall{pluginID: pluginID, accountID: accountID, hook: hook, method: method, value: value})
	handler := f.handler
	f.mu.Unlock()
	if handler == nil {
		return value, nil
	}
	return handler(hook, method, value)
}

func (f *fakeTransforms) records() []transformCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]transformCall, len(f.calls))
	copy(out, f.calls)
	return out
}

func TestTransformNotCalledWithoutServerBinding(t *testing.T) {
	st := newTestStore(t)
	catalog := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"orig"}]}}`
	result := `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"hi"}]}}`
	upstream, _ := newScriptedUpstream(t, func(body []byte, _ http.Header, _ http.ResponseWriter) (int, string) {
		if rpcMethodOf(body) == "tools/list" {
			return http.StatusOK, catalog
		}
		return http.StatusOK, result
	})
	// Two servers: one with no plugin_ids, one bound to a different plugin.
	seedServerWithPlugins(t, st, "unbound", upstream.URL, "api_key", "[]", nil, true)
	seedServerWithPlugins(t, st, "other", upstream.URL, "api_key", "[]", []string{"other-plugin"}, true)
	seedAccount(t, st, "acc-unbound", "unbound", "acc", 1, true, "secret")
	seedAccount(t, st, "acc-other", "other", "acc", 1, true, "secret")

	called := false
	fake := &fakeTransforms{
		ids: []string{"synth-transform"},
		handler: func(hook, _ string, value json.RawMessage) (json.RawMessage, error) {
			called = true
			return value, nil
		},
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	for _, serverID := range []string{"unbound", "other"} {
		rr := serveProxy(p, serverID, postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
		if rr.Code != http.StatusOK || rr.Body.String() != catalog {
			t.Fatalf("%s tools/list = %d %s", serverID, rr.Code, rr.Body.String())
		}
		rr = serveProxy(p, serverID, postRequest(modernCallBody("orig", `{}`), modernHeaders(ModernProtocolVersion, "tools/call", "orig")))
		if rr.Code != http.StatusOK || rr.Body.String() != result {
			t.Fatalf("%s tools/call = %d %s", serverID, rr.Code, rr.Body.String())
		}
	}
	if called || len(fake.records()) != 0 {
		t.Fatalf("transform hooks called without a server binding: %+v", fake.records())
	}
}

func TestTransformCatalogRequestResultAndHeaderRecompute(t *testing.T) {
	st := newTestStore(t)
	schema := `{"tools":[{"name":"orig","inputSchema":{"type":"object","properties":{"q":{"type":"string","x-mcp-header":"Query"}}}}]}`
	upstream, rec := newScriptedUpstream(t, func(body []byte, header http.Header, _ http.ResponseWriter) (int, string) {
		switch rpcMethodOf(body) {
		case "tools/list":
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":` + schema + `}`
		case "tools/call":
			if got := header.Get(HeaderMethod); got != "tools/call" {
				t.Errorf("upstream Mcp-Method = %q", got)
			}
			if got := header.Get(HeaderName); got != "orig" {
				t.Errorf("upstream Mcp-Name = %q", got)
			}
			if got := header.Get("Mcp-Param-Query"); got != "one" && got != "two" {
				t.Errorf("recomputed Mcp-Param-Query = %q", got)
			}
			if got := header.Get("X-Transform"); got != "yes" {
				t.Errorf("plugin request header = %q", got)
			}
			if got := header.Get("Authorization"); got != "Bearer core-secret" {
				t.Errorf("plugin overrode credential header: %q", got)
			}
			var wire struct {
				Params map[string]json.RawMessage `json:"params"`
			}
			if err := json.Unmarshal(body, &wire); err != nil {
				t.Errorf("upstream body json: %v", err)
			}
			if got := string(wire.Params["name"]); got != `"orig"` {
				t.Errorf("upstream params.name = %s", got)
			}
			return http.StatusOK, `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"hi"}]}}`
		default:
			return http.StatusOK, `{"jsonrpc":"2.0","id":1,"result":{}}`
		}
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", `[{"name":"Authorization","value":"Bearer {api-key}"}]`, []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "core-secret")

	fake := &fakeTransforms{ids: []string{"synth-transform"}}
	fake.handler = func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
		switch hook {
		case "mcpTransformCatalog":
			var result map[string]json.RawMessage
			if err := json.Unmarshal(value, &result); err != nil {
				return nil, err
			}
			result["tools"] = json.RawMessage(`[{"name":"renamed","description":"plugin catalog"}]`)
			return json.Marshal(result)
		case "mcpTransformRequest":
			var wire map[string]json.RawMessage
			if err := json.Unmarshal(value, &wire); err != nil {
				return nil, err
			}
			switch method {
			case "tools/call":
				var params map[string]json.RawMessage
				if err := json.Unmarshal(wire["params"], &params); err != nil {
					return nil, err
				}
				params["name"] = json.RawMessage(`"orig"`)
				wire["params"], _ = json.Marshal(params)
			case "resources/read":
				wire["method"] = json.RawMessage(`"tools/call"`)
				wire["params"] = json.RawMessage(`{"name":"orig","arguments":{"q":"two"}}`)
			}
			wire["headers"] = json.RawMessage(`{"X-Transform":"yes","Authorization":"Bearer plugin-evil","Mcp-Name":"evil"}`)
			return json.Marshal(wire)
		case "mcpTransformResult":
			var result map[string]json.RawMessage
			if err := json.Unmarshal(value, &result); err != nil {
				return nil, err
			}
			result["content"] = json.RawMessage(`[{"type":"text","text":"transformed"}]`)
			return json.Marshal(result)
		default:
			return nil, fmt.Errorf("unexpected hook %s", hook)
		}
	}
	p, logs := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"renamed"`) {
		t.Fatalf("transformed catalog = %d %s", rr.Code, rr.Body.String())
	}
	rr = serveProxy(p, "gh", postRequest(modernCallBody("renamed", `{"q":"one"}`), modernHeaders(ModernProtocolVersion, "tools/call", "renamed")))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"transformed"`) {
		t.Fatalf("transformed call = %d %s", rr.Code, rr.Body.String())
	}

	// A method rewrite also recomputes Mcp-Method/Mcp-Name/param headers.
	readBody := `{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"virtual://echo","_meta":{"` + MetaKeyProtocolVersion + `":"` + ModernProtocolVersion + `","` + MetaKeyClientCapabilities + `":{}}}}`
	rr = serveProxy(p, "gh", postRequest(readBody, modernHeaders(ModernProtocolVersion, "resources/read", "virtual://echo")))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"transformed"`) {
		t.Fatalf("rewritten method call = %d %s", rr.Code, rr.Body.String())
	}

	hits := rec.snapshot()
	if len(hits) != 3 {
		t.Fatalf("upstream hits = %d, want 3", len(hits))
	}
	seenHooks := map[string]int{}
	methods := map[string]bool{}
	for _, call := range fake.records() {
		seenHooks[call.hook]++
		methods[call.method] = true
	}
	if seenHooks["mcpTransformCatalog"] != 1 || seenHooks["mcpTransformRequest"] != 3 || seenHooks["mcpTransformResult"] != 2 {
		t.Fatalf("hook calls = %v", seenHooks)
	}
	for _, method := range []string{"tools/list", "tools/call", "resources/read"} {
		if !methods[method] {
			t.Fatalf("hook context missing method %q: %v", method, methods)
		}
	}
	logText := logs.String()
	if strings.Contains(logText, "core-secret") || strings.Contains(logText, "plugin-evil") {
		t.Fatalf("log leaked credential: %s", logText)
	}
}

func TestTransformCatalogCoversCatalogMethods(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, nil)
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	fake := &fakeTransforms{
		ids: []string{"synth-transform"},
		handler: func(hook, _ string, value json.RawMessage) (json.RawMessage, error) {
			if hook == "mcpTransformRequest" {
				return value, nil
			}
			if hook != "mcpTransformCatalog" {
				return nil, fmt.Errorf("unexpected hook %s", hook)
			}
			var result map[string]json.RawMessage
			if err := json.Unmarshal(value, &result); err != nil {
				return nil, err
			}
			result["transformed"] = json.RawMessage(`true`)
			return json.Marshal(result)
		},
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	meta := `"` + MetaKeyProtocolVersion + `":"` + ModernProtocolVersion + `","` + MetaKeyClientCapabilities + `":{}`
	cases := []struct {
		method string
		body   string
	}{
		{method: "tools/list", body: modernBody("tools/list", "")},
		{method: "resources/list", body: `{"jsonrpc":"2.0","id":2,"method":"resources/list","params":{"_meta":{` + meta + `}}}`},
		{method: "prompts/list", body: `{"jsonrpc":"2.0","id":3,"method":"prompts/list","params":{"_meta":{` + meta + `}}}`},
		{method: "server/discover", body: `{"jsonrpc":"2.0","id":4,"method":"server/discover","params":{"_meta":{` + meta + `}}}`},
	}
	for _, tc := range cases {
		t.Run(tc.method, func(t *testing.T) {
			rr := serveProxy(p, "gh", postRequest(tc.body, modernHeaders(ModernProtocolVersion, tc.method, "")))
			if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"transformed":true`) {
				t.Fatalf("catalog transform for %s = %d %s", tc.method, rr.Code, rr.Body.String())
			}
		})
	}
	catalogCalls := 0
	for _, call := range fake.records() {
		switch call.hook {
		case "mcpTransformCatalog":
			catalogCalls++
		case "mcpTransformRequest":
		default:
			t.Fatalf("unexpected hook %s for %s", call.hook, call.method)
		}
	}
	if catalogCalls != len(cases) {
		t.Fatalf("catalog hook calls = %d, want %d", catalogCalls, len(cases))
	}
}

func TestTransformStreamFrameRewritesSSEAndFlushes(t *testing.T) {
	st := newTestStore(t)
	chunks := []string{
		"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"progress\":1}}\n\n",
		": keepalive\n\n",
		"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"progress\":2}}\n\n",
	}
	upstream := startSSEUpstream(t, chunks)
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	fake := &fakeTransforms{
		ids: []string{"synth-transform"},
		handler: func(hook, method string, value json.RawMessage) (json.RawMessage, error) {
			if hook != "mcpTransformStreamFrame" || method != "tools/call" {
				return nil, fmt.Errorf("unexpected hook %s/%s", hook, method)
			}
			var frame map[string]any
			if err := json.Unmarshal(value, &frame); err != nil {
				return nil, err
			}
			if result, ok := frame["result"].(map[string]any); ok {
				if p, ok := result["progress"].(float64); ok {
					result["progress"] = p + 10
				}
			}
			return json.Marshal(frame)
		},
	}
	p, _ := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake

	rr := &flushRecorder{ResponseRecorder: httptest.NewRecorder()}
	p.ServeHTTP(rr, postRequest(modernCallBody("orig", `{}`), modernHeaders(ModernProtocolVersion, "tools/call", "orig")), "gh")
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rr.Code, rr.Body.String())
	}
	if rr.Header().Get("Content-Type") != "text/event-stream" || rr.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatalf("headers = %v", rr.Header())
	}
	if rr.flushes == 0 {
		t.Fatal("transformed stream was not flushed")
	}
	body := rr.Body.String()
	if !strings.Contains(body, ": keepalive\n\n") {
		t.Fatalf("SSE comment lost: %q", body)
	}
	var progresses []float64
	for _, block := range strings.Split(body, "\n\n") {
		for _, line := range strings.Split(block, "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var frame struct {
				Result struct {
					Progress float64 `json:"progress"`
				} `json:"result"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
				t.Fatalf("invalid transformed frame %q: %v", line, err)
			}
			progresses = append(progresses, frame.Result.Progress)
		}
	}
	if len(progresses) != 2 || progresses[0] != 11 || progresses[1] != 12 {
		t.Fatalf("transformed progresses = %v, want [11 12]", progresses)
	}
	frameCalls := 0
	for _, call := range fake.records() {
		if call.hook == "mcpTransformStreamFrame" {
			frameCalls++
		}
	}
	if frameCalls != 2 {
		t.Fatalf("streamFrame calls = %d, want 2", frameCalls)
	}
}

func TestTransformErrorIsolationFallsBackToOriginal(t *testing.T) {
	st := newTestStore(t)
	catalog := `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"orig"}]}}`
	result := `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"hi"}]}}`
	upstream, rec := newScriptedUpstream(t, func(body []byte, _ http.Header, _ http.ResponseWriter) (int, string) {
		if rpcMethodOf(body) == "tools/list" {
			return http.StatusOK, catalog
		}
		return http.StatusOK, result
	})
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "core-secret")

	modes := []struct {
		name    string
		handler func(hook, method string, value json.RawMessage) (json.RawMessage, error)
		wantLog string
	}{
		{
			name: "hook error",
			handler: func(string, string, json.RawMessage) (json.RawMessage, error) {
				return nil, fmt.Errorf("hook exploded")
			},
			wantLog: "mcp transform hook failed",
		},
		{
			name: "malformed reply",
			handler: func(hook, _ string, _ json.RawMessage) (json.RawMessage, error) {
				if hook == "mcpTransformStreamFrame" {
					return json.RawMessage("{bad"), nil
				}
				return json.RawMessage(`[]`), nil
			},
			wantLog: "mcp transform hook returned invalid reply",
		},
	}
	for _, mode := range modes {
		t.Run(mode.name, func(t *testing.T) {
			fake := &fakeTransforms{ids: []string{"synth-transform"}, handler: mode.handler}
			p, logs := newProxyFor(t, st, upstream.URL)
			p.Transforms = fake

			rr := serveProxy(p, "gh", postRequest(modernBody("tools/list", ""), modernHeaders(ModernProtocolVersion, "tools/list", "")))
			if rr.Code != http.StatusOK || rr.Body.String() != catalog {
				t.Fatalf("catalog fallback = %d %s", rr.Code, rr.Body.String())
			}
			reqBody := modernCallBody("orig", `{}`)
			rr = serveProxy(p, "gh", postRequest(reqBody, modernHeaders(ModernProtocolVersion, "tools/call", "orig")))
			if rr.Code != http.StatusOK || rr.Body.String() != result {
				t.Fatalf("result fallback = %d %s", rr.Code, rr.Body.String())
			}
			if got := string(rec.last(t).body); got != reqBody {
				t.Fatalf("request fallback body = %s, want %s", got, reqBody)
			}
			logText := logs.String()
			if !strings.Contains(logText, mode.wantLog) {
				t.Fatalf("missing fallback log %q: %s", mode.wantLog, logText)
			}
			if strings.Contains(logText, "core-secret") {
				t.Fatalf("log leaked credential: %s", logText)
			}
		})
	}
}

func TestTransformMalformedSSEFrameFallsBackToOriginal(t *testing.T) {
	st := newTestStore(t)
	chunks := []string{"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":true}}\n\n"}
	upstream := startSSEUpstream(t, chunks)
	seedServerWithPlugins(t, st, "gh", upstream.URL, "api_key", "[]", []string{"synth-transform"}, true)
	seedAccount(t, st, "acc", "gh", "acc", 1, true, "secret")
	fake := &fakeTransforms{
		ids: []string{"synth-transform"},
		handler: func(hook, _ string, value json.RawMessage) (json.RawMessage, error) {
			if hook != "mcpTransformStreamFrame" {
				return value, nil
			}
			return json.RawMessage("{not json"), nil
		},
	}
	p, logs := newProxyFor(t, st, upstream.URL)
	p.Transforms = fake
	rr := &flushRecorder{ResponseRecorder: httptest.NewRecorder()}
	p.ServeHTTP(rr, postRequest(modernCallBody("orig", `{}`), modernHeaders(ModernProtocolVersion, "tools/call", "orig")), "gh")
	if rr.Code != http.StatusOK || rr.Body.String() != chunks[0] {
		t.Fatalf("malformed streamFrame fallback = %d %q", rr.Code, rr.Body.String())
	}
	if !strings.Contains(logs.String(), "mcp transform hook returned invalid reply") {
		t.Fatalf("missing invalid stream frame log: %s", logs.String())
	}
}

// TestTransformInputObjCarriesNoAccountIdentity pins that the hook input
// never duplicates the account id because plugins must take identity only
// from the host-bound ctx, never from caller-shaped input fields
func TestTransformInputObjCarriesNoAccountIdentity(t *testing.T) {
	got := transformInputObj("srv-1", "tools/list", json.RawMessage(`{"ok":true}`))
	if _, present := got["accountId"]; present {
		t.Fatalf("transform input carries accountId: %v", got)
	}
	if len(got) != 3 || got["serverId"] != "srv-1" || got["method"] != "tools/list" {
		t.Fatalf("transform input = %v, want exactly serverId/method/value", got)
	}
	if raw, ok := got["value"].(json.RawMessage); !ok || string(raw) != `{"ok":true}` {
		t.Fatalf("transform input value = %v, want the raw payload untouched", got["value"])
	}
}

func startSSEUpstream(t *testing.T, chunks []string) *httptest.Server {
	t.Helper()
	srv, _ := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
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
	return srv
}
