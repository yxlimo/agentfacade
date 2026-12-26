package agentchat

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/httpapi"
	"agentfacade/internal/ir"
	"agentfacade/internal/mcp"
	"agentfacade/internal/store"
)

// TestChatInternalMCPSelfCallThroughRealGatewayGate drives the production
// shape end to end: the chat loop calls an external MCP tool through the
// gateway /mcp/{server} entry while REQUIRE_API_KEY is on and the external
// verifier accepts only the real gateway key. Success is only possible
// when the httpapi gate accepts the process-only internal token carried
// by the chat MCP client, because that token is not a gateway key.
func TestChatInternalMCPSelfCallThroughRealGatewayGate(t *testing.T) {
	const internalToken = "internal-process-token-for-e2e"
	const realGatewayKey = "real-gateway-key-for-e2e"

	up := &fakeMCPUpstream{toolsList: []map[string]any{echoToolSchema()}}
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
	}, nil, nil)

	model := &fakeModel{fn: func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("c1", "mcp__srv__echo", `{"text":"hello world"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "echo:hello world") {
			t.Errorf("second model request missing MCP tool result: %s", body)
		}
		return textDeltaSink(sink, "done")
	}}

	var gatewayBase string
	svc := &Service{
		Models:        model,
		Admin:         &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store:         &fakeStore{servers: []store.McpServerRow{row}},
		OutputDir:     t.TempDir(),
		MCPBaseURL:    func(*http.Request) string { return gatewayBase },
		RequireAPIKey: func(context.Context) bool { return true },
		GatewayAPIKeyOf: func(context.Context) string {
			return internalToken
		},
		CredentialValues: func(context.Context) []string { return []string{internalToken} },
	}

	gateway := &httpapi.Server{
		MCP:             proxy,
		SelfMCP:         svc.SelfMCPHandler(),
		RequireAPIKeyOf: func(context.Context) bool { return true },
		GatewayAPIKeyVerifierOf: func(_ context.Context, token string) bool {
			return token == realGatewayKey
		},
		InternalMCPTokenOf: func(context.Context) string { return internalToken },
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.Handle("/", gateway.Handler())
	gw := httptest.NewServer(mux)
	t.Cleanup(gw.Close)
	gatewayBase = gw.URL

	res := postChatTo(t, gw.URL, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "use mcp"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("chat status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 {
		t.Fatalf("tool results = %v events=%s", results, res.body)
	}
	if results[0].Data["isError"] != false || results[0].Data["result"] != "echo:hello world" {
		t.Fatalf("tool result did not traverse the gated entry: %v", results[0].Data)
	}
	if strings.Contains(string(res.body), internalToken) {
		t.Fatalf("chat response leaked the internal token")
	}
	sawUpstreamCall := false
	for _, hit := range up.hitsSnapshot() {
		if strings.Contains(string(hit.Body), `"tools/call"`) && strings.Contains(string(hit.Body), "hello world") {
			sawUpstreamCall = true
		}
	}
	if !sawUpstreamCall {
		t.Fatal("fake MCP upstream never saw the tool call through the gateway")
	}

	// The built-in self MCP entry is reachable with the internal token
	// over real HTTP, and a wrong token is a 401 with no credential in
	// the body.
	selfList := func(token string) (int, string) {
		body := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{%s}}`, selfMCPModernMeta())
		req, err := http.NewRequest(http.MethodPost, gw.URL+"/mcp/agentfacade", strings.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set(mcp.HeaderProtocolVersion, mcp.ModernProtocolVersion)
		req.Header.Set(mcp.HeaderMethod, "tools/list")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /mcp/agentfacade: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	status, body := selfList(internalToken)
	if status != http.StatusOK || !strings.Contains(body, `"tools"`) {
		t.Fatalf("self mcp tools/list with internal token = %d %q, want 200 with tools", status, body)
	}
	if strings.Contains(body, internalToken) || strings.Contains(body, realGatewayKey) {
		t.Fatalf("self mcp response leaked a credential: %q", body)
	}
	for _, token := range []string{"wrong-token", ""} {
		status, body = selfList(token)
		if status != http.StatusUnauthorized {
			t.Fatalf("self mcp with token %q = %d %q, want 401", token, status, body)
		}
		if strings.Contains(body, internalToken) {
			t.Fatalf("401 body leaked the internal token: %q", body)
		}
	}

	// Least privilege on the real gateway: the internal token must not
	// open the model forwarding entry.
	req, err := http.NewRequest(http.MethodPost, gw.URL+"/v1/chat/completions", bytes.NewReader([]byte(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`)))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+internalToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("internal token on /v1/chat/completions = %d, want 401", resp.StatusCode)
	}
}
