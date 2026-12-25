package agentchat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"agentfacade/internal/store"
)

func selfMCPToolCall(t *testing.T, handler http.Handler, name, args string) (string, bool) {
	t.Helper()
	params := fmt.Sprintf(`{"name":%q,"arguments":%s,%s}`, name, args, selfMCPModernMeta())
	rr := selfMCPModern(t, handler, "tools/call", params)
	if rr.Code != 200 {
		t.Fatalf("tools/call %s status = %d body=%s", name, rr.Code, rr.Body.String())
	}
	env := decodeSelfMCP(t, rr)
	if env.Error != nil {
		t.Fatalf("tools/call %s error = %+v body=%s", name, env.Error, rr.Body.String())
	}
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil || len(result.Content) != 1 {
		t.Fatalf("tools/call %s result = %s err=%v", name, rr.Body.String(), err)
	}
	return result.Content[0].Text, result.IsError
}

func selfMCPToolSchemas(t *testing.T, handler http.Handler) map[string]map[string]any {
	t.Helper()
	rr := selfMCPModern(t, handler, "tools/list", `{`+selfMCPModernMeta()+`}`)
	env := decodeSelfMCP(t, rr)
	if env.Error != nil {
		t.Fatalf("tools/list error = %+v", env.Error)
	}
	var result struct {
		Tools []struct {
			Name        string         `json:"name"`
			InputSchema map[string]any `json:"inputSchema"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(env.Result, &result); err != nil {
		t.Fatalf("tools/list decode: %v", err)
	}
	out := map[string]map[string]any{}
	for _, tool := range result.Tools {
		out[tool.Name] = tool.InputSchema
		if strings.HasPrefix(tool.Name, "mcp__") {
			t.Fatalf("self MCP listed external tool %s", tool.Name)
		}
	}
	return out
}

func selfMCPQuerySvc() (*Service, *fakeAdmin) {
	svc, admin, _ := selfMCPSvc()
	svc.MCPBaseURL = func(*http.Request) string { return "http://127.0.0.1:1" }
	return svc, admin
}
func TestSelfMCPQueryToolsAreRegisteredWithBoundedSchemas(t *testing.T) {
	svc, _ := selfMCPQuerySvc()
	svc.Store = &fakeStore{servers: []store.McpServerRow{{ID: "gh", Enabled: true, TimeoutMs: 5000}}}
	schemas := selfMCPToolSchemas(t, svc.SelfMCPHandler())
	for _, name := range []string{"list_platforms", "list_upstream_errors", "mcp_list_servers"} {
		schema, ok := schemas[name]
		if !ok {
			t.Fatalf("tools/list missing %s", name)
		}
		props, _ := schema["properties"].(map[string]any)
		if _, ok := props["query"]; !ok {
			t.Fatalf("%s schema missing query: %+v", name, schema)
		}
		if _, ok := props["limit"]; !ok {
			t.Fatalf("%s schema missing limit: %+v", name, schema)
		}
	}
	if _, ok := schemas["list_upstream_errors"]["properties"].(map[string]any)["status"]; !ok {
		t.Fatalf("list_upstream_errors schema missing status: %+v", schemas["list_upstream_errors"])
	}
}

func TestSelfMCPMcpListServersFilterLimitAndRedaction(t *testing.T) {
	svc, admin := selfMCPQuerySvc()
	admin.servers = []MCPServerView{
		{ID: "alpha", Label: "Alpha One", URL: "https://alpha.example/mcp", Endpoint: "/mcp/alpha", State: "READY", PrimaryID: 11, Enabled: true,
			Headers: []HeaderView{{Name: "Authorization", Value: "[redacted]"}}},
		{ID: "beta", Label: "Beta Two", URL: "https://beta.example/mcp", Endpoint: "/mcp/beta", State: "NO_CREDENTIAL", PrimaryID: 12, Enabled: true},
		{ID: "gamma", Label: "Gamma Three", URL: "https://gamma.example/mcp", Endpoint: "/mcp/gamma", State: "DISABLED", PrimaryID: 13, Enabled: false},
	}
	handler := svc.SelfMCPHandler()

	text, isErr := selfMCPToolCall(t, handler, "mcp_list_servers", `{}`)
	if isErr {
		t.Fatalf("mcp_list_servers failed: %s", text)
	}
	var all []MCPServerView
	if err := json.Unmarshal([]byte(text), &all); err != nil || len(all) != 3 {
		t.Fatalf("mcp_list_servers = %s err=%v", text, err)
	}
	if all[0].State != "READY" || all[0].Endpoint != "/mcp/alpha" || all[0].PrimaryID != 11 {
		t.Fatalf("mcp_list_servers missing state/endpoint/primaryId: %+v", all[0])
	}
	if all[0].Headers[0].Value != "[redacted]" {
		t.Fatalf("sensitive header leaked: %+v", all[0].Headers)
	}

	wantIDs := map[string]string{"GAMMA": "gamma", "Beta Two": "beta", "beta.example": "beta"}
	for query, wantID := range wantIDs {
		text, isErr = selfMCPToolCall(t, handler, "mcp_list_servers", fmt.Sprintf(`{"query":%q}`, query))
		if isErr {
			t.Fatalf("mcp_list_servers query %s: %s", query, text)
		}
		var filtered []MCPServerView
		if err := json.Unmarshal([]byte(text), &filtered); err != nil || len(filtered) != 1 || filtered[0].ID != wantID {
			t.Fatalf("query %q gave %s err=%v, want id %s", query, text, err, wantID)
		}
	}
	text, isErr = selfMCPToolCall(t, handler, "mcp_list_servers", `{"limit":2}`)
	var limited []MCPServerView
	if isErr || json.Unmarshal([]byte(text), &limited) != nil || len(limited) != 2 {
		t.Fatalf("limit=2 gave %s isErr=%v", text, isErr)
	}

	admin.servers = make([]MCPServerView, 125)
	for i := range admin.servers {
		admin.servers[i] = MCPServerView{ID: fmt.Sprintf("srv-%03d", i), Label: "S", URL: "https://s.example/mcp"}
	}
	text, isErr = selfMCPToolCall(t, handler, "mcp_list_servers", `{"limit":9999}`)
	var capped []MCPServerView
	if isErr || json.Unmarshal([]byte(text), &capped) != nil || len(capped) != adminQueryLimitMax {
		t.Fatalf("limit cap gave %d rows isErr=%v, want %d", len(capped), isErr, adminQueryLimitMax)
	}
	text, isErr = selfMCPToolCall(t, handler, "mcp_list_servers", `{}`)
	var defaulted []MCPServerView
	if isErr || json.Unmarshal([]byte(text), &defaulted) != nil || len(defaulted) != adminQueryLimitDefault {
		t.Fatalf("default limit gave %d rows isErr=%v, want %d", len(defaulted), isErr, adminQueryLimitDefault)
	}
}

func TestSelfMCPListPlatformsForwardsQueryAndLimit(t *testing.T) {
	svc, admin := selfMCPQuerySvc()
	admin.platforms = []PlatformView{
		{PrimaryID: 3, ID: "plat-a", Label: "Alpha", Kind: "api", Enabled: true, State: "READY", Models: []string{"m-1"}, ModelCount: 1},
	}
	handler := svc.SelfMCPHandler()

	text, isErr := selfMCPToolCall(t, handler, "list_platforms", `{"query":"M-1","limit":7}`)
	if isErr {
		t.Fatalf("list_platforms failed: %s", text)
	}
	var platforms []PlatformView
	if err := json.Unmarshal([]byte(text), &platforms); err != nil || len(platforms) != 1 || platforms[0].PrimaryID != 3 || platforms[0].State != "READY" {
		t.Fatalf("list_platforms = %s err=%v", text, err)
	}
	if admin.lastPlatformQ != "m-1" || admin.lastPlatformLim != 7 {
		t.Fatalf("list_platforms forwarded q=%q limit=%d, want m-1/7", admin.lastPlatformQ, admin.lastPlatformLim)
	}

	_, isErr = selfMCPToolCall(t, handler, "list_platforms", `{"limit":9999}`)
	if isErr || admin.lastPlatformLim != adminQueryLimitMax {
		t.Fatalf("list_platforms limit cap: isErr=%v limit=%d", isErr, admin.lastPlatformLim)
	}
	_, isErr = selfMCPToolCall(t, handler, "list_platforms", `{}`)
	if isErr || admin.lastPlatformQ != "" || admin.lastPlatformLim != adminQueryLimitDefault {
		t.Fatalf("list_platforms defaults: q=%q limit=%d isErr=%v", admin.lastPlatformQ, admin.lastPlatformLim, isErr)
	}
}

func TestSelfMCPListUpstreamErrorsForwardsFiltersAndBoundedLimit(t *testing.T) {
	svc, admin := selfMCPQuerySvc()
	admin.errorGroups = UpstreamErrorListView{
		Groups:   []UpstreamErrorGroupView{{UpstreamID: "up1", Model: "m1", UpstreamStatus: 429, Message: "rate limited", Count: 2}},
		Total:    1,
		ByStatus: map[int32]int64{429: 2},
	}
	handler := svc.SelfMCPHandler()

	text, isErr := selfMCPToolCall(t, handler, "list_upstream_errors", `{"query":"RATE","limit":5,"window":"24h","status":429}`)
	if isErr {
		t.Fatalf("list_upstream_errors failed: %s", text)
	}
	var view UpstreamErrorListView
	if err := json.Unmarshal([]byte(text), &view); err != nil || len(view.Groups) != 1 || view.Groups[0].Message != "rate limited" || view.ByStatus[429] != 2 {
		t.Fatalf("list_upstream_errors = %s err=%v", text, err)
	}
	if admin.lastErrorQ != "rate" || admin.lastErrorLim != 5 || admin.lastErrorWindow != "24h" || admin.lastErrorStatus != 429 {
		t.Fatalf("forwarded filters = q:%q lim:%d win:%q status:%d", admin.lastErrorQ, admin.lastErrorLim, admin.lastErrorWindow, admin.lastErrorStatus)
	}

	_, isErr = selfMCPToolCall(t, handler, "list_upstream_errors", `{"limit":9999}`)
	if isErr || admin.lastErrorLim != adminQueryLimitMax {
		t.Fatalf("list_upstream_errors limit cap: isErr=%v limit=%d", isErr, admin.lastErrorLim)
	}
}
