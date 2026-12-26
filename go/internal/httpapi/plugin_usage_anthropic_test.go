package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
)

// usageSynthPluginJS is a minimal synthetic plugin (arbitrary id) that emits
// Anthropic-shaped usage (input_tokens=10 excludes cache_read=5 and
// cache_creation=2) on the forward path. The host must account
// prompt_tokens = 10 + 5 + 2 = 17 for an Anthropic-dialect target.
const usageSynthPluginJS = `export const manifest = { id: "usageplug", api: "^1", kind: "anthropic", label: "Usage Plug", login: "key" };
export async function handle(ctx, call) {
  return Response.json({
    id: "msg_usage",
    type: "message",
    role: "assistant",
    model: call.modelId,
    content: [{ type: "text", text: "plg-ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
  }, { status: 200 });
}
`

// TestPluginAnthropicUsageCacheAccounting drives a synthetic plugin through
// the gateway's Anthropic forward path against an Anthropic-dialect target
// and asserts prompt_tokens includes cache read + cache creation.
func TestPluginAnthropicUsageCacheAccounting(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "usageplug")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(usageSynthPluginJS), 0o644); err != nil {
		t.Fatal(err)
	}
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{AllowInternal: true})
	ctx := context.Background()
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan usage plugin: %v", err)
	}
	if !host.HasHook("usageplug", "handle") {
		t.Fatal("usageplug must export handle")
	}

	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"seed-model": {{
			PluginID: "usageplug", AccountRef: "uacct", PlatformID: "uplat",
			PlatformKind: "acme-chat", BaseURL: "https://uplat.example",
			Dialect: dialect.DialectAnthropic, Weight: 10,
		}},
	}}
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://uplat.example", Dialect: dialect.DialectChat},
		Routing:  catalog,
		Usage:    usage,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/anthropic/v1/messages", reqBody, nil)
	if status != http.StatusOK || !strings.Contains(string(body), "plg-ok") {
		t.Fatalf("POST = %d (%s), want 200 with plg-ok", status, body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if !row.Ok || row.Status != 200 {
		t.Fatalf("usage row = %+v, want ok/200", row)
	}
	if row.Input != 17 || row.Output != 3 {
		t.Fatalf("usage tokens input=%d output=%d, want input=17 (10+5+2) output=3", row.Input, row.Output)
	}
	if row.Client != "uplat" {
		t.Fatalf("usage client = %q, want %q", row.Client, "Anthropic 兼容")
	}
}

// TestUsageInputExcludesCacheFlagDrivesAccounting pins the event-carried
// usage shape: the flag, not a plugin/kind name or target dialect, decides
// whether cache cells are added to Input.
func TestUsageInputExcludesCacheFlagDrivesAccounting(t *testing.T) {
	exclusive := tokensOfEventsFor([]ir.Event{{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 3, CacheRead: 5, CacheWrite: 2, InputExcludesCache: true}}}, false)
	if exclusive.Prompt != 17 {
		t.Fatalf("exclusive Input prompt = %d, want 17 (10+5+2)", exclusive.Prompt)
	}
	inclusive := tokensOfEventsFor([]ir.Event{{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 3, CacheRead: 5, CacheWrite: 2}}}, false)
	if inclusive.Prompt != 10 {
		t.Fatalf("inclusive Input prompt = %d, want 10", inclusive.Prompt)
	}
}
