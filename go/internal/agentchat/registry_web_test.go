package agentchat

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

func TestRegistryWebSearchSchemaHasNoProvider(t *testing.T) {
	var firstBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models: model,
		Admin:  &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		WebAccess: &fakeWeb{
			searchAvailable: true,
			fetchAvailable:  true,
		},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "tools"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if !strings.Contains(firstBody, `"web_search"`) {
		t.Fatalf("available web_search missing from registry: %s", firstBody)
	}
	schema := findToolSchemaInBody(t, []byte(firstBody), "web_search")
	props, _ := schema["properties"].(map[string]any)
	if _, ok := props["provider"]; ok {
		t.Fatalf("web_search schema still exposes provider: %s", firstBody)
	}
	for _, key := range []string{"query", "queries", "numResults", "includeContent", "recencyFilter", "domainFilter", "category", "objective", "model"} {
		if _, ok := props[key]; !ok {
			t.Fatalf("web_search schema missing %q: %s", key, firstBody)
		}
	}
	fetchSchema := findToolSchemaInBody(t, []byte(firstBody), "web_fetch")
	fetchProps, _ := fetchSchema["properties"].(map[string]any)
	if _, ok := fetchProps["url"]; !ok {
		t.Fatalf("web_fetch schema missing url: %s", firstBody)
	}
	if _, ok := fetchProps["provider"]; ok {
		t.Fatalf("web_fetch schema still exposes provider: %s", firstBody)
	}
}

func findToolSchemaInBody(t *testing.T, body []byte, name string) map[string]any {
	t.Helper()
	var root any
	if err := json.Unmarshal(body, &root); err != nil {
		t.Fatalf("decode request body: %v", err)
	}
	var visit func(any) map[string]any
	visit = func(v any) map[string]any {
		switch x := v.(type) {
		case map[string]any:
			if x["name"] == name {
				for _, key := range []string{"inputSchema", "input_schema", "parameters", "schema"} {
					if schema, ok := x[key].(map[string]any); ok {
						return schema
					}
				}
			}
			for _, child := range x {
				if schema := visit(child); schema != nil {
					return schema
				}
			}
		case []any:
			for _, child := range x {
				if schema := visit(child); schema != nil {
					return schema
				}
			}
		}
		return nil
	}
	schema := visit(root)
	if schema == nil {
		t.Fatalf("tool %q schema not found in request body: %s", name, body)
	}
	return schema
}

func TestRegistryWebToolGating(t *testing.T) {
	var firstBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models: model,
		Admin:  &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		// No MCP store at all: web_fetch is a native chat capability and
		// must appear without any MCP server existing, let alone a web one
		WebAccess: &fakeWeb{
			searchAvailable: false,
			fetchAvailable:  true,
		},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "tools"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if !strings.Contains(firstBody, `"web_fetch"`) {
		t.Fatalf("available web_fetch missing from registry: %s", firstBody)
	}
	if strings.Contains(firstBody, `"web_search"`) {
		t.Fatalf("unavailable web_search exposed: %s", firstBody)
	}
	if strings.Contains(firstBody, `"mcp__`) {
		t.Fatalf("web tools must not be exposed through MCP tool names: %s", firstBody)
	}
	// read_output_file is always available so truncation pointers stay usable.
	if !strings.Contains(firstBody, `"read_output_file"`) {
		t.Fatalf("read_output_file missing: %s", firstBody)
	}
}

func TestRegistryWithoutWebAccessExposesNoWebTools(t *testing.T) {
	var firstBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "tools"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if strings.Contains(firstBody, `"web_search"`) || strings.Contains(firstBody, `"web_fetch"`) {
		t.Fatalf("web tools exposed without webaccess wiring: %s", firstBody)
	}
	if !strings.Contains(firstBody, `"read_output_file"`) {
		t.Fatalf("read_output_file missing: %s", firstBody)
	}
}

// TestChatRequestEffortReachesModelRequest pins the panel thinking-level
// passthrough: the optional effort field must land on the normalized
// request the model streamer receives, not be dropped at the chat edge
func TestChatRequestEffortReachesModelRequest(t *testing.T) {
	var firstBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"effort":   "high",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "think hard"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if !strings.Contains(firstBody, `"reasoning_effort":"high"`) && !strings.Contains(firstBody, `"effort":"high"`) {
		t.Fatalf("effort=high did not reach the model request body: %s", firstBody)
	}
}

// TestMCPListServersReturnsOnlyRealServers pins the chat management tool
// against the Admin face production actually has after the builtin web
// MCP server removal: only real registered servers are listed
func TestMCPListServersReturnsOnlyRealServers(t *testing.T) {
	admin := &fakeAdmin{
		info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}},
		servers: []MCPServerView{
			{ID: "scys-mcp", Label: "SCYS", URL: "https://scys.example/mcp", Enabled: true},
			{ID: "docs", Label: "Docs", URL: "https://docs.example/mcp", Enabled: true},
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("c1", "mcp_list_servers", `{}`) {
				if err := sink(ev); err != nil {
					return err
				}
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{
		Models:    model,
		Admin:     admin,
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "list servers"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	body := string(res.body)
	if !strings.Contains(body, "scys-mcp") || !strings.Contains(body, "docs") {
		t.Fatalf("mcp_list_servers result missing real servers: %s", body)
	}
	if strings.Contains(body, "builtin") || strings.Contains(body, "web-tools") {
		t.Fatalf("mcp_list_servers result mentions a web/builtin server: %s", body)
	}
}

// TestWebToolsStayChatNativeAndCallableOutsideMCP pins the boundary after the
// web tools were removed from /mcp/agentfacade: the chat registry still owns
// web_search/web_fetch as Kind "web", the system prompt still guides their use,
// and a chat tool call still reaches WebAccess.
func TestWebToolsStayChatNativeAndCallableOutsideMCP(t *testing.T) {
	web := &fakeWeb{searchAvailable: true, fetchAvailable: true}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("c-web", "web_search", `{"query":"q"}`) {
				if err := sink(ev); err != nil {
					return err
				}
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		WebAccess: web,
		OutputDir: t.TempDir(),
	}

	req := httptest.NewRequest(http.MethodPost, "/admin/chat/stream", nil)
	chatReg, _, err := svc.buildRegistry(context.Background(), req, nil, func(s string) string { return s })
	if err != nil {
		t.Fatalf("buildRegistry: %v", err)
	}
	for _, name := range []string{"web_search", "web_fetch"} {
		tool, ok := chatReg.byName[name]
		if !ok || tool.Kind != "web" {
			t.Fatalf("chat registry tool %s = %+v (ok=%v), want Kind web", name, tool, ok)
		}
	}
	if prompt := chatSystemPrompt(chatReg); !strings.Contains(prompt, "web_fetch") {
		t.Fatalf("chat system prompt lost web guidance: %s", prompt)
	}

	selfReg, _, err := svc.selfMCPRegistry(context.Background(), req)
	if err != nil {
		t.Fatalf("selfMCPRegistry: %v", err)
	}
	for _, name := range []string{"web_search", "web_fetch"} {
		if _, ok := selfReg.byName[name]; ok {
			t.Fatalf("self MCP registry still exposes %s", name)
		}
	}

	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "search"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if got := web.searchCalls.Load(); got != 1 {
		t.Fatalf("chat web_search executions = %d, want 1", got)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["result"] != "search-result" {
		t.Fatalf("chat web_search tool_result = %v, want search-result", results)
	}
}
