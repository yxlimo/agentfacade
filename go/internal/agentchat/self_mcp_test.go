package agentchat

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/mcp"
	"agentfacade/internal/store"
)

func selfMCPSvc() (*Service, *fakeAdmin, *fakeWeb) {
	admin := &fakeAdmin{}
	web := &fakeWeb{searchAvailable: true, fetchAvailable: true}
	svc := &Service{
		Admin:     admin,
		WebAccess: web,
		Plugins:   &fakePluginOps{plugins: []PluginSnapshot{{ID: "demo", State: "active"}}},
	}
	return svc, admin, web
}

func selfMCPModernMeta() string {
	return `"_meta":{"` + mcp.MetaKeyProtocolVersion + `":"` + mcp.ModernProtocolVersion + `","` + mcp.MetaKeyClientCapabilities + `":{}}`
}

func selfMCPRequest(t *testing.T, handler http.Handler, method string, params string, extra func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	idPart := `,"id":1`
	if strings.HasPrefix(method, "notifications/") {
		idPart = ""
	}
	body := fmt.Sprintf(`{"jsonrpc":"2.0"%s,"method":%q,"params":%s}`, idPart, method, params)
	req := httptest.NewRequest(http.MethodPost, "/mcp/agentfacade", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if extra != nil {
		extra(req)
	}
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	return rr
}

func selfMCPModern(t *testing.T, handler http.Handler, method string, params string) *httptest.ResponseRecorder {
	t.Helper()
	return selfMCPRequest(t, handler, method, params, func(req *http.Request) {
		req.Header.Set(mcp.HeaderProtocolVersion, mcp.ModernProtocolVersion)
		req.Header.Set(mcp.HeaderMethod, method)
		if method == "tools/call" {
			var probe struct {
				Name string `json:"name"`
			}
			_ = json.Unmarshal([]byte(params), &probe)
			req.Header.Set(mcp.HeaderName, probe.Name)
		}
	})
}

type selfMCPEnvelope struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int             `json:"code"`
		Message string          `json:"message"`
		Data    json.RawMessage `json:"data"`
	} `json:"error"`
}

func decodeSelfMCP(t *testing.T, rr *httptest.ResponseRecorder) selfMCPEnvelope {
	t.Helper()
	var env selfMCPEnvelope
	if err := json.Unmarshal(rr.Body.Bytes(), &env); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, rr.Body.String())
	}
	return env
}

func selfMCPToolNames(t *testing.T, rr *httptest.ResponseRecorder) map[string]bool {
	t.Helper()
	env := decodeSelfMCP(t, rr)
	if env.Error != nil {
		t.Fatalf("tools/list error: %+v body=%s", env.Error, rr.Body.String())
	}
	var result struct {
		Tools []struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			InputSchema json.RawMessage `json:"inputSchema"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil {
		t.Fatalf("tools/list result: %v (%s)", err, rr.Body.String())
	}
	names := map[string]bool{}
	for _, tool := range result.Tools {
		names[tool.Name] = true
		if len(tool.InputSchema) == 0 || !json.Valid(tool.InputSchema) {
			t.Fatalf("tool %s has invalid inputSchema %s", tool.Name, tool.InputSchema)
		}
	}
	return names
}

func TestSelfMCPModernToolsListExcludesWebTools(t *testing.T) {
	svc, _, _ := selfMCPSvc()
	handler := svc.SelfMCPHandler()

	rr := selfMCPModern(t, handler, "tools/list", `{`+selfMCPModernMeta()+`}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	names := selfMCPToolNames(t, rr)
	for _, want := range []string{
		"mcp_list_servers", "mcp_add_server", "mcp_update_server", "mcp_delete_server",
		"mcp_list_accounts", "mcp_add_account", "mcp_begin_login", "mcp_get_login_status", "mcp_cancel_login",
		"plugin_list", "plugin_reload", "list_platforms", "list_upstream_errors",
	} {
		if !names[want] {
			t.Fatalf("tools/list missing %s: %v", want, names)
		}
	}
	for _, unwanted := range []string{"web_search", "web_fetch", "read_output_file"} {
		if names[unwanted] {
			t.Fatalf("tools/list must not expose %s: %v", unwanted, names)
		}
	}
}

func TestSelfMCPToolsCallRunsRegistryExecute(t *testing.T) {
	svc, admin, web := selfMCPSvc()
	admin.platforms = []PlatformView{{PrimaryID: 3, ID: "p-1", State: "READY"}}
	handler := svc.SelfMCPHandler()

	params := `{"name":"list_platforms","arguments":{},` + selfMCPModernMeta() + `}`
	rr := selfMCPModern(t, handler, "tools/call", params)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	env := decodeSelfMCP(t, rr)
	if env.Error != nil {
		t.Fatalf("tools/call error: %+v", env.Error)
	}
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil {
		t.Fatalf("call result: %v", err)
	}
	if len(result.Content) != 1 || result.Content[0].Type != "text" || !strings.Contains(result.Content[0].Text, `"p-1"`) {
		t.Fatalf("call result = %+v, want one text block listing p-1", result)
	}
	if result.IsError {
		t.Fatalf("call isError = true, want false")
	}
	if admin.platformCalls != 1 {
		t.Fatalf("list_platforms executions = %d, want 1", admin.platformCalls)
	}

	for _, bad := range []string{"web_search", "web_fetch", "read_output_file", "no_such_tool"} {
		params := `{"name":"` + bad + `","arguments":{},` + selfMCPModernMeta() + `}`
		rr := selfMCPModern(t, handler, "tools/call", params)
		env := decodeSelfMCP(t, rr)
		if env.Error == nil || env.Error.Code != -32602 {
			t.Fatalf("call %s: error = %+v, want JSON-RPC -32602; body=%s", bad, env.Error, rr.Body.String())
		}
	}
	if web.searchCalls.Load() != 0 || web.fetchCalls.Load() != 0 {
		t.Fatalf("self MCP executed web tools: search=%d fetch=%d, want 0/0", web.searchCalls.Load(), web.fetchCalls.Load())
	}
}

func TestSelfMCPBeginLoginReceivesRequestOrigin(t *testing.T) {
	svc, admin, _ := selfMCPSvc()
	handler := svc.SelfMCPHandler()

	params := `{"name":"mcp_begin_login","arguments":{"serverId":"scys-mcp","accountId":"acct-1"},` + selfMCPModernMeta() + `}`
	rr := selfMCPRequest(t, handler, "tools/call", params, func(req *http.Request) {
		req.Host = "panel.example"
		req.Header.Set("Origin", "https://panel.example")
		req.Header.Set(mcp.HeaderProtocolVersion, mcp.ModernProtocolVersion)
		req.Header.Set(mcp.HeaderMethod, "tools/call")
		req.Header.Set(mcp.HeaderName, "mcp_begin_login")
	})
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	if admin.beginOrigin != "https://panel.example" {
		t.Fatalf("begin origin = %q, want https://panel.example from the MCP request Origin", admin.beginOrigin)
	}
	if !strings.Contains(rr.Body.String(), "authorizationUrl") {
		t.Fatalf("begin login result missing authorizationUrl: %s", rr.Body.String())
	}
}

func TestSelfMCPLegacyInitializeSessionFlow(t *testing.T) {
	svc, _, _ := selfMCPSvc()
	handler := svc.SelfMCPHandler()

	rr := selfMCPRequest(t, handler, "initialize", `{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"legacy-test","version":"1.0"}}`, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("initialize status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	sessionID := rr.Header().Get(mcp.HeaderSessionID)
	if sessionID == "" {
		t.Fatalf("initialize must mint Mcp-Session-Id; headers=%v", rr.Header())
	}
	env := decodeSelfMCP(t, rr)
	var initResult struct {
		ProtocolVersion string `json:"protocolVersion"`
		ServerInfo      struct {
			Name string `json:"name"`
		} `json:"serverInfo"`
	}
	if err := json.Unmarshal(env.Result, &initResult); err != nil {
		t.Fatalf("initialize result: %v", err)
	}
	if initResult.ProtocolVersion != "2025-06-18" || initResult.ServerInfo.Name != "agentfacade" {
		t.Fatalf("initialize result = %+v", initResult)
	}

	// The initialized notification is accepted with 202 and no body.
	rr = selfMCPRequest(t, handler, "notifications/initialized", `{}`, func(req *http.Request) {
		req.Header.Set(mcp.HeaderSessionID, sessionID)
	})
	if rr.Code != http.StatusAccepted {
		t.Fatalf("notification status = %d, want 202; body=%s", rr.Code, rr.Body.String())
	}

	// Legacy tools/list with the minted session works.
	rr = selfMCPRequest(t, handler, "tools/list", `{}`, func(req *http.Request) {
		req.Header.Set(mcp.HeaderProtocolVersion, "2025-06-18")
		req.Header.Set(mcp.HeaderSessionID, sessionID)
	})
	if rr.Code != http.StatusOK {
		t.Fatalf("legacy tools/list status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	if names := selfMCPToolNames(t, rr); !names["plugin_list"] {
		t.Fatalf("legacy tools/list missing plugin_list: %v", names)
	}

	// The same legacy request without the session is refused.
	rr = selfMCPRequest(t, handler, "tools/list", `{}`, func(req *http.Request) {
		req.Header.Set(mcp.HeaderProtocolVersion, "2025-06-18")
		req.Header.Set(mcp.HeaderSessionID, "mcp-forged")
	})
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("forged session status = %d, want 400; body=%s", rr.Code, rr.Body.String())
	}
	if env := decodeSelfMCP(t, rr); env.Error == nil || !strings.Contains(env.Error.Message, "session") {
		t.Fatalf("forged session error = %+v, want session error", env.Error)
	}
}

func TestSelfMCPModernValidationPingAndUnknownMethod(t *testing.T) {
	svc, _, _ := selfMCPSvc()
	handler := svc.SelfMCPHandler()

	// ping under the modern contract.
	rr := selfMCPModern(t, handler, "ping", `{`+selfMCPModernMeta()+`}`)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"result":{}`) {
		t.Fatalf("ping = %d %s, want 200 result {}", rr.Code, rr.Body.String())
	}

	// Unknown method is a JSON-RPC method-not-found error.
	rr = selfMCPModern(t, handler, "bogus/method", `{`+selfMCPModernMeta()+`}`)
	env := decodeSelfMCP(t, rr)
	if env.Error == nil || env.Error.Code != -32601 {
		t.Fatalf("unknown method error = %+v, want -32601; body=%s", env.Error, rr.Body.String())
	}

	// Missing modern protocol header is invalid params.
	rr = selfMCPRequest(t, handler, "tools/list", `{`+selfMCPModernMeta()+`}`, nil)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("missing protocol header status = %d, want 400; body=%s", rr.Code, rr.Body.String())
	}
	if env := decodeSelfMCP(t, rr); env.Error == nil || env.Error.Code != -32602 {
		t.Fatalf("missing protocol header error = %+v, want -32602", env.Error)
	}

	// Wrong Mcp-Method header is a header mismatch.
	rr = selfMCPRequest(t, handler, "tools/list", `{`+selfMCPModernMeta()+`}`, func(req *http.Request) {
		req.Header.Set(mcp.HeaderProtocolVersion, mcp.ModernProtocolVersion)
		req.Header.Set(mcp.HeaderMethod, "tools/call")
	})
	if env := decodeSelfMCP(t, rr); env.Error == nil || env.Error.Code != -32020 {
		t.Fatalf("method mismatch error = %+v, want -32020; body=%s", env.Error, rr.Body.String())
	}

	// Content-Type and Accept negotiation mirror the proxy entry.
	rr = selfMCPRequest(t, handler, "tools/list", `{}`, func(req *http.Request) {
		req.Header.Set("Content-Type", "text/plain")
	})
	if rr.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("bad content-type status = %d, want 415", rr.Code)
	}
	rr = selfMCPRequest(t, handler, "tools/list", `{}`, func(req *http.Request) {
		req.Header.Set("Accept", "application/json")
	})
	if rr.Code != http.StatusNotAcceptable {
		t.Fatalf("bad accept status = %d, want 406", rr.Code)
	}

	// Non-POST is 405 like the proxy.
	req := httptest.NewRequest(http.MethodGet, "/mcp/agentfacade", nil)
	rr = httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusMethodNotAllowed || rr.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("GET = %d Allow=%q, want 405 POST", rr.Code, rr.Header().Get("Allow"))
	}
}

func TestSelfMCPExcludesExternalUpstreamTools(t *testing.T) {
	// Fake gateway MCP upstream: self MCP must never load its tool catalog or
	// proxy tools/call to it, even when the server is enabled
	var upstreamCalls atomic.Int64
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		var probe struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &probe)
		w.Header().Set("Content-Type", "application/json")
		switch probe.Method {
		case "tools/list":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","description":"Echo back","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}}]}}`, probe.ID)
		case "tools/call":
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"echoed"}],"isError":false}}`, probe.ID)
		default:
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"nope"}}`, probe.ID)
		}
	}))
	defer fake.Close()

	svc, _, _ := selfMCPSvc()
	svc.Store = &fakeStore{servers: []store.McpServerRow{{ID: "gh", Enabled: true, TimeoutMs: 5000}}}
	svc.MCPBaseURL = func(*http.Request) string { return fake.URL }
	handler := svc.SelfMCPHandler()

	rr := selfMCPModern(t, handler, "tools/list", `{`+selfMCPModernMeta()+`}`)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	names := selfMCPToolNames(t, rr)
	if names["mcp__gh__echo"] {
		t.Fatalf("tools/list leaked external MCP tool mcp__gh__echo: %v", names)
	}
	for _, want := range []string{
		"mcp_list_servers", "plugin_list",
		"list_mcp_resources", "read_mcp_resource", "list_platforms", "list_upstream_errors",
	} {
		if !names[want] {
			t.Fatalf("tools/list missing gateway tool %s: %v", want, names)
		}
	}
	for _, unwanted := range []string{"web_search", "web_fetch", "read_output_file", "mcp__gh__echo"} {
		if names[unwanted] {
			t.Fatalf("tools/list exposed non-MCP tool %s: %v", unwanted, names)
		}
	}
	if got := upstreamCalls.Load(); got != 0 {
		t.Fatalf("external upstream calls during self MCP tools/list = %d, want 0", got)
	}

	params := `{"name":"mcp__gh__echo","arguments":{"text":"hi"},` + selfMCPModernMeta() + `}`
	rr = selfMCPModern(t, handler, "tools/call", params)
	env := decodeSelfMCP(t, rr)
	if env.Error == nil || env.Error.Code != -32602 {
		t.Fatalf("external tool call error = %+v, want JSON-RPC -32602; body=%s", env.Error, rr.Body.String())
	}
	if got := upstreamCalls.Load(); got != 0 {
		t.Fatalf("external upstream calls after self MCP tools/call = %d, want 0", got)
	}
}
