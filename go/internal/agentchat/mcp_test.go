package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"agentfacade/internal/ir"
	"agentfacade/internal/mcp"
	"agentfacade/internal/store"
)

type mcpHit struct {
	Path    string
	Method  string
	Headers http.Header
	Body    []byte
}

func cloneHit(r *http.Request, body []byte) mcpHit {
	return mcpHit{
		Path:    r.URL.Path,
		Method:  r.Method,
		Headers: r.Header.Clone(),
		Body:    append([]byte(nil), body...),
	}
}

type mcpProxyStore struct {
	server   store.McpServerRow
	provider store.ProviderRow
	key      string
}

func (s *mcpProxyStore) GetMcpServer(_ context.Context, id string) (store.McpServerRow, bool, error) {
	if id != s.server.ID {
		return store.McpServerRow{}, false, nil
	}
	return s.server, true, nil
}

func (s *mcpProxyStore) ListProviders(context.Context) ([]store.ProviderRow, error) {
	return []store.ProviderRow{s.provider}, nil
}

func (s *mcpProxyStore) GetSecret(_ context.Context, id string) (store.SecretRow, bool, error) {
	if id != "key:provider:"+s.provider.ID+":key" {
		return store.SecretRow{}, false, nil
	}
	data, _ := json.Marshal(map[string]any{"apiKey": s.key})
	return store.SecretRow{ID: id, Kind: "api_key", Data: string(data)}, true, nil
}

type fakeMCPUpstream struct {
	mu        sync.Mutex
	hits      []mcpHit
	toolsList []map[string]any
	longText  string
}

func (u *fakeMCPUpstream) record(r *http.Request, body []byte) {
	u.mu.Lock()
	u.hits = append(u.hits, cloneHit(r, body))
	u.mu.Unlock()
}

func (u *fakeMCPUpstream) hitsSnapshot() []mcpHit {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]mcpHit(nil), u.hits...)
}

func (u *fakeMCPUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	u.record(r, body)
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	writeResult := func(result any) {
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		_, _ = w.Write(resp)
	}
	switch req.Method {
	case "initialize":
		w.Header().Set("Mcp-Session-Id", "sess-upstream")
		writeResult(map[string]any{"protocolVersion": legacyMCPSessionVersion})
	case "tools/list":
		writeResult(map[string]any{"tools": u.toolsList})
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(req.Params, &params)
		if params.Name == "fail" {
			writeResult(map[string]any{
				"isError": true,
				"content": []any{map[string]any{"type": "text", "text": "upstream said no"}},
			})
			return
		}
		if params.Name == "long" {
			u.mu.Lock()
			longText := u.longText
			u.mu.Unlock()
			writeResult(map[string]any{
				"content": []any{map[string]any{"type": "text", "text": longText}},
			})
			return
		}
		var args struct {
			Text string `json:"text"`
		}
		_ = json.Unmarshal(params.Arguments, &args)
		writeResult(map[string]any{
			"content": []any{map[string]any{"type": "text", "text": "echo:" + args.Text}},
		})
	case "resources/list":
		writeResult(map[string]any{"resources": []any{map[string]any{"uri": "mem://one", "name": "one"}}})
	case "resources/templates/list":
		writeResult(map[string]any{"resourceTemplates": []any{map[string]any{"uriTemplate": "mem://{id}", "name": "tpl"}}})
	case "resources/read":
		var params struct {
			URI string `json:"uri"`
		}
		_ = json.Unmarshal(req.Params, &params)
		writeResult(map[string]any{"contents": []any{map[string]any{"uri": params.URI, "mimeType": "text/plain", "text": "resource body"}}})
	default:
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"error":   map[string]any{"code": -32601, "message": "method not found"},
		})
		_, _ = w.Write(resp)
	}
}

func echoToolSchema() map[string]any {
	return map[string]any{
		"name":        "echo",
		"description": "Echo text",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"text": map[string]any{"type": "string", "x-mcp-header": "Text"},
				"nested": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"count": map[string]any{"type": "integer", "x-mcp-header": "Nested-Count"},
					},
				},
				"flag": map[string]any{"type": "boolean", "x-mcp-header": "Flag"},
			},
		},
	}
}

type mcpHarness struct {
	svc          *Service
	gateway      *httptest.Server
	upstream     *fakeMCPUpstream
	entryHits    func() []mcpHit
	upstreamSrv  *httptest.Server
	upstreamAddr string
	store        *fakeStore
}

func startMCPHarness(t *testing.T, upstreamTools []map[string]any, modelFn func(ctx context.Context, call int, body []byte, headers map[string][]string, sink func(ir.Event) error) error) *mcpHarness {
	t.Helper()
	up := &fakeMCPUpstream{toolsList: upstreamTools}
	upSrv := httptest.NewServer(up)
	t.Cleanup(upSrv.Close)

	row := store.McpServerRow{
		ID:        "srv",
		Label:     "Server",
		URL:       upSrv.URL + "/upstream",
		AuthMode:  "api_key",
		TimeoutMs: 5000,
		Enabled:   true,
		Headers:   `[{"name":"Authorization","value":"Bearer {api-key}"}]`,
	}
	proxy := mcp.NewProxy(&mcpProxyStore{
		server:   row,
		provider: store.ProviderRow{ID: "acc1", Platform: "srv", Enabled: true},
		key:      "up-secret",
	}, nil, upSrv.Client())

	var mu sync.Mutex
	var entryHits []mcpHit
	recordEntry := func(r *http.Request, body []byte) {
		mu.Lock()
		entryHits = append(entryHits, cloneHit(r, body))
		mu.Unlock()
	}

	model := &fakeModel{fn: modelFn}
	storeFake := &fakeStore{servers: []store.McpServerRow{row}}
	// The MCP callback target is fixed, never taken from the request; the
	// harness points it at the gateway it is about to start
	var gatewayBase string
	svc := &Service{
		Models:        model,
		Admin:         &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store:         storeFake,
		OutputDir:     t.TempDir(),
		MCPBaseURL:    func(*http.Request) string { return gatewayBase },
		RequireAPIKey: func(context.Context) bool { return true },
		GatewayAPIKeyOf: func(context.Context) string {
			return "gw-key"
		},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.HandleFunc("/mcp/", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		recordEntry(r, body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		if r.Header.Get("Authorization") != "Bearer gw-key" {
			http.Error(w, "missing gateway key", http.StatusUnauthorized)
			return
		}
		serverID := strings.TrimPrefix(r.URL.Path, "/mcp/")
		proxy.ServeHTTP(w, r, serverID)
	})
	gw := httptest.NewServer(mux)
	gatewayBase = gw.URL
	t.Cleanup(gw.Close)
	return &mcpHarness{
		svc:          svc,
		gateway:      gw,
		upstream:     up,
		entryHits:    func() []mcpHit { mu.Lock(); defer mu.Unlock(); return append([]mcpHit(nil), entryHits...) },
		upstreamSrv:  upSrv,
		upstreamAddr: upSrv.URL,
		store:        storeFake,
	}
}

func postChatTo(t *testing.T, baseURL string, svc *Service, reqBody any) chatStreamResult {
	t.Helper()
	payload := jsonBody(t, reqBody)
	req, err := http.NewRequest(http.MethodPost, baseURL+"/admin/chat/stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post chat: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	res := chatStreamResult{status: resp.StatusCode, header: resp.Header.Clone(), body: body}
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		res.events = parseSSE(t, body)
	}
	return res
}

func TestMCPToolsTraverseEntryWithProtocolAndParamHeaders(t *testing.T) {
	harness := startMCPHarness(t, []map[string]any{echoToolSchema()}, func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			args := `{"text":"hello world","nested":{"count":7},"flag":true}`
			for _, ev := range toolCallEvent("c1", "mcp__srv__echo", args) {
				_ = sink(ev)
			}
			for _, ev := range toolCallEvent("c2", "mcp__srv__echo", `{"text":"second"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "echo:hello world") || !strings.Contains(string(body), "echo:second") {
			t.Errorf("second model request missing MCP tool results: %s", body)
		}
		return textDeltaSink(sink, "done")
	})
	res := postChatTo(t, harness.gateway.URL, harness.svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "use mcp"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("tool results = %v events=%s", results, res.body)
	}
	if results[0].Data["isError"] != false || results[0].Data["result"] != "echo:hello world" {
		t.Fatalf("first result = %v", results[0].Data)
	}
	if results[1].Data["isError"] != false || results[1].Data["result"] != "echo:second" {
		t.Fatalf("second result = %v", results[1].Data)
	}

	entries := harness.entryHits()
	if len(entries) == 0 {
		t.Fatal("no requests hit /mcp/{server} entry")
	}
	var sawToolCall bool
	for _, hit := range entries {
		if hit.Path != "/mcp/srv" {
			t.Fatalf("entry path = %q, want /mcp/srv", hit.Path)
		}
		if hit.Headers.Get("Authorization") != "Bearer gw-key" {
			t.Fatalf("entry authorization = %q", hit.Headers.Get("Authorization"))
		}
		var payload struct {
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		_ = json.Unmarshal(hit.Body, &payload)
		if payload.Method == "tools/call" && hit.Headers.Get("Mcp-Name") == "echo" && strings.Contains(string(hit.Body), "hello world") {
			sawToolCall = true
			if hit.Headers.Get("Mcp-Protocol-Version") != modernMCPVersion {
				t.Fatalf("protocol header = %q", hit.Headers.Get("Mcp-Protocol-Version"))
			}
			if hit.Headers.Get("Mcp-Method") != "tools/call" {
				t.Fatalf("Mcp-Method = %q", hit.Headers.Get("Mcp-Method"))
			}
			if hit.Headers.Get("Mcp-Param-Text") == "" {
				t.Fatalf("missing Mcp-Param-Text header: %v", hit.Headers)
			}
			if hit.Headers.Get("Mcp-Param-Nested-Count") != "7" {
				t.Fatalf("Mcp-Param-Nested-Count = %q", hit.Headers.Get("Mcp-Param-Nested-Count"))
			}
			if hit.Headers.Get("Mcp-Param-Flag") != "true" {
				t.Fatalf("Mcp-Param-Flag = %q", hit.Headers.Get("Mcp-Param-Flag"))
			}
		}
	}
	if !sawToolCall {
		t.Fatalf("no tools/call passed through entry; hits=%+v", entries)
	}

	upHits := harness.upstream.hitsSnapshot()
	var sawUpstreamCall bool
	for _, hit := range upHits {
		var payload struct {
			Method string `json:"method"`
		}
		_ = json.Unmarshal(hit.Body, &payload)
		if payload.Method == "initialize" {
			t.Fatalf("modern server unexpectedly used legacy initialize: %s", hit.Body)
		}
		if payload.Method == "tools/call" && strings.Contains(string(hit.Body), "hello world") {
			sawUpstreamCall = true
			if got := hit.Headers.Get("Authorization"); got != "Bearer up-secret" {
				t.Fatalf("upstream authorization = %q, want injected account credential", got)
			}
			if !strings.Contains(string(hit.Body), `"`+mcpMetaProtocolVersion+`":"`+modernMCPVersion+`"`) {
				t.Fatalf("upstream body missing modern protocol meta: %s", hit.Body)
			}
			if !strings.Contains(string(hit.Body), mcpMetaClientCapabilities) {
				t.Fatalf("upstream body missing client capabilities meta: %s", hit.Body)
			}
		}
	}
	if !sawUpstreamCall {
		t.Fatalf("no tools/call reached upstream; hits=%d", len(upHits))
	}
}

func TestMCPToolIsErrorContinuesLoop(t *testing.T) {
	harness := startMCPHarness(t, []map[string]any{echoToolSchema(), map[string]any{
		"name":        "fail",
		"description": "Always fails",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	}}, func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("f", "mcp__srv__fail", `{}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "upstream said no") {
			t.Errorf("second request missing upstream tool error: %s", body)
		}
		return textDeltaSink(sink, "recovered")
	})
	res := postChatTo(t, harness.gateway.URL, harness.svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != true || results[0].Data["result"] != "upstream said no" {
		t.Fatalf("results = %v", results)
	}
	finish, _ := lastEventOf(res.events, "finish")
	if finish.Data["reason"] != "stop" {
		t.Fatalf("finish = %v", finish.Data)
	}
}

func TestMCPResourcesThroughEntry(t *testing.T) {
	harness := startMCPHarness(t, []map[string]any{echoToolSchema()}, func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			calls := append(toolCallEvent("r1", "list_mcp_resources", `{"server":"srv"}`), toolCallEvent("r2", "list_mcp_resource_templates", `{"server":"srv"}`)...)
			calls = append(calls, toolCallEvent("r3", "read_mcp_resource", `{"server":"srv","uri":"mem://one"}`)...)
			for _, ev := range calls {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "resources ok")
	})
	res := postChatTo(t, harness.gateway.URL, harness.svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 3 {
		t.Fatalf("tool results = %v", results)
	}
	if results[0].Data["isError"] != false || !strings.Contains(results[0].Data["result"].(string), "mem://one") {
		t.Fatalf("list resources = %v", results[0].Data)
	}
	if results[1].Data["isError"] != false || !strings.Contains(results[1].Data["result"].(string), "mem://{id}") {
		t.Fatalf("templates = %v", results[1].Data)
	}
	if results[2].Data["isError"] != false || results[2].Data["result"] != "resource body" {
		t.Fatalf("read resource = %v", results[2].Data)
	}
	var sawRead bool
	for _, hit := range harness.entryHits() {
		var payload struct {
			Method string `json:"method"`
		}
		_ = json.Unmarshal(hit.Body, &payload)
		if payload.Method == "resources/read" {
			sawRead = true
			if hit.Path != "/mcp/srv" {
				t.Fatalf("resource read path = %q", hit.Path)
			}
			if hit.Headers.Get("Mcp-Name") != "mem://one" {
				t.Fatalf("Mcp-Name = %q", hit.Headers.Get("Mcp-Name"))
			}
		}
	}
	if !sawRead {
		t.Fatalf("resources/read did not traverse entry: %+v", harness.entryHits())
	}
}

func TestAssignMCPNameMapping(t *testing.T) {
	r := newRegistry()
	name := r.assignMCPName("my-server", "do.stuff")
	if name != "mcp__my_server__do_stuff" {
		t.Fatalf("name = %q", name)
	}
	r.add(Tool{Name: name, ServerID: "my-server", RemoteName: "do.stuff"})
	serverID, tool := "x", "y"
	if sid, tn, ok := r.resolveMCP(name); !ok || sid != "my-server" || tn != "do.stuff" {
		t.Fatalf("resolve(%q) = %q,%q,%v", name, sid, tn, ok)
	}
	_ = serverID
	_ = tool

	longServer := strings.Repeat("s", 40)
	longTool := strings.Repeat("t", 40)
	longName := r.assignMCPName(longServer, longTool)
	if len(longName) > 64 {
		t.Fatalf("long name length = %d (%q)", len(longName), longName)
	}
	if !strings.Contains(longName, "_") {
		t.Fatalf("long name missing hash suffix: %q", longName)
	}
	r.add(Tool{Name: longName, ServerID: longServer, RemoteName: longTool})
	if sid, tn, ok := r.resolveMCP(longName); !ok || sid != longServer || tn != longTool {
		t.Fatalf("long resolve failed: %q %q %v", sid, tn, ok)
	}

	// Sanitization collisions and built-in collisions both get distinct hashed names.
	first := r.assignMCPName("s", "a.b")
	r.add(Tool{Name: first, ServerID: "s", RemoteName: "a.b"})
	second := r.assignMCPName("s", "a_b")
	if second == first {
		t.Fatalf("collision produced same name %q", first)
	}
	if len(second) > 64 || !strings.HasPrefix(second, "mcp__s__a_b_") {
		t.Fatalf("collision name = %q", second)
	}
	r.add(Tool{Name: second, ServerID: "s", RemoteName: "a_b"})
	if sid, tn, ok := r.resolveMCP(second); !ok || sid != "s" || tn != "a_b" {
		t.Fatalf("collision resolve = %q %q %v", sid, tn, ok)
	}

	r2 := newRegistry()
	r2.add(Tool{Name: "mcp__s__a_b", Kind: "builtin"})
	hashed := r2.assignMCPName("s", "a_b")
	if hashed == "mcp__s__a_b" || len(hashed) > 64 {
		t.Fatalf("builtin collision not hashed: %q", hashed)
	}
}

func TestMCPLegacyInitializeFallback(t *testing.T) {
	up := &fakeMCPUpstream{toolsList: []map[string]any{echoToolSchema()}}
	upSrv := httptest.NewServer(up)
	t.Cleanup(upSrv.Close)

	var mu sync.Mutex
	var seen []mcpHit
	entry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		mu.Lock()
		seen = append(seen, cloneHit(r, body))
		mu.Unlock()
		// Reject modern era like a legacy-only proxy entry.
		if r.Header.Get("Mcp-Protocol-Version") == modernMCPVersion {
			// A legacy-only entry does not know the modern era at all
			http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
			return
		}
		up.ServeHTTP(w, r)
	})

	row := store.McpServerRow{ID: "legacy", Label: "Legacy", URL: upSrv.URL, Enabled: true, TimeoutMs: 5000}
	svc := &Service{
		Admin: &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store: &fakeStore{servers: []store.McpServerRow{row}},
	}
	// The callback target is fixed by the wiring; the harness passes the gateway
	// it starts below
	var gatewayBase string
	svc.MCPBaseURL = func(*http.Request) string { return gatewayBase }
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("l1", "mcp__legacy__echo", `{"text":"hi legacy"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "echo:hi legacy") {
			t.Errorf("second request missing legacy tool result: %s", body)
		}
		return textDeltaSink(sink, "legacy done")
	}
	svc.Models = model

	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.HandleFunc("/mcp/", entry.ServeHTTP)
	gw := httptest.NewServer(mux)
	gatewayBase = gw.URL
	t.Cleanup(gw.Close)

	res := postChatTo(t, gw.URL, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != false || results[0].Data["result"] != "echo:hi legacy" {
		t.Fatalf("results = %v", results)
	}

	mu.Lock()
	hits := append([]mcpHit(nil), seen...)
	mu.Unlock()
	methods := make([]string, 0, len(hits))
	var sawInit, sawList, sawCallWithSession bool
	for _, hit := range hits {
		var payload struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.Unmarshal(hit.Body, &payload)
		methods = append(methods, payload.Method)
		switch payload.Method {
		case "initialize":
			sawInit = true
			if payload.Params["protocolVersion"] != legacyMCPSessionVersion {
				t.Fatalf("legacy initialize protocolVersion = %v", payload.Params["protocolVersion"])
			}
		case "tools/list":
			if hit.Headers.Get("Mcp-Session-Id") == "sess-upstream" {
				sawList = true
			}
		case "tools/call":
			if hit.Headers.Get("Mcp-Session-Id") == "sess-upstream" && hit.Headers.Get("Mcp-Protocol-Version") == legacyMCPSessionVersion {
				sawCallWithSession = true
			}
		}
	}
	if !sawInit || !sawList || !sawCallWithSession {
		t.Fatalf("legacy fallback incomplete: init=%v list=%v call=%v methods=%v", sawInit, sawList, sawCallWithSession, methods)
	}
	// The first list attempt must be modern and rejected before falling back.
	if len(methods) == 0 || methods[0] != "tools/list" {
		t.Fatalf("expected modern tools/list attempt first, got %v", methods)
	}
	if hits[0].Headers.Get("Mcp-Protocol-Version") != modernMCPVersion {
		t.Fatalf("first attempt was not modern: %v", hits[0].Headers)
	}
}

func TestMCPRegistryDoesNotSpecialCaseBuiltinRows(t *testing.T) {
	up := &fakeMCPUpstream{toolsList: []map[string]any{echoToolSchema()}}
	row := store.McpServerRow{ID: "web-tools", URL: "https://legacy.example/mcp", Enabled: true, Builtin: true, TimeoutMs: 5000}
	var firstBody string
	svc := &Service{
		Admin:           &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store:           &fakeStore{servers: []store.McpServerRow{row}},
		WebAccess:       &fakeWeb{searchAvailable: true, fetchAvailable: true},
		RequireAPIKey:   func(context.Context) bool { return true },
		GatewayAPIKeyOf: func(context.Context) string { return "gw" },
		MCPBaseURL:      func(*http.Request) string { return "" },
	}
	svc.Models = &fakeModel{fn: func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}}
	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.HandleFunc("/mcp/", up.ServeHTTP)
	gw := httptest.NewServer(mux)
	t.Cleanup(gw.Close)
	svc.MCPBaseURL = func(*http.Request) string { return gw.URL }
	res := postChatTo(t, gw.URL, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	// The builtin MCP concept is gone: the registry must not filter rows
	// by the legacy Builtin flag, so this server's tools are listed like
	// any other registered MCP server through the gateway path
	if !strings.Contains(firstBody, `"mcp__web_tools__echo"`) {
		t.Fatalf("registry special-cased the legacy builtin row instead of listing its tools: %s", firstBody)
	}
	if up.hitsSnapshot() == nil {
		t.Fatal("gateway MCP path was never contacted for the legacy builtin row")
	}
}
