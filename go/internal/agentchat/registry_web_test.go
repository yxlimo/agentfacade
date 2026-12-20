package agentchat

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

func TestRegistryWebToolGatingAndBuiltinDedupe(t *testing.T) {
	builtin := store.McpServerRow{ID: "web-tools", URL: "https://builtin.example/mcp", Enabled: true, Builtin: true, TimeoutMs: 5000}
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
		// The builtin server is never contacted; the base only has to be fixed
		Store:     &fakeStore{servers: []store.McpServerRow{builtin}},
		MCPBaseURL: func(*http.Request) string { return "http://127.0.0.1:6450" },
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
	if strings.Contains(firstBody, `"mcp__web-tools__`) {
		t.Fatalf("builtin web-tools MCP copies not deduped: %s", firstBody)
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
