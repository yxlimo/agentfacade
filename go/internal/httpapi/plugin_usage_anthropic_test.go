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
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
)

// usageSynthPluginJS is a minimal synthetic plugin (arbitrary id) that emits
// Anthropic-shaped usage (input_tokens=10 excludes cache_read=5 and
// cache_creation=2) on the forward path. The host must account
// prompt_tokens = 10 + 5 + 2 = 17 for an Anthropic-dialect target.
const usageSynthPluginJS = `export const manifest = { id: "usageplug", api: "^1", kind: "anthropic", label: "Usage Plug", login: "key" };
export async function forward(req, emit) {
  emit({ Kind: 1, Text: "plg-ok" });
  emit({ Kind: 11, Usage: { Input: 10, Output: 3, CacheRead: 5, CacheWrite: 2 } });
  emit({ Kind: 10, Stop: "stop" });
  return { status: 200 };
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
	if !host.HasHook("usageplug", "forward") {
		t.Fatal("usageplug must export forward")
	}

	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"seed-model": {{
			PluginID: "usageplug", AccountRef: "uacct", PlatformID: "uplat",
			PlatformKind: "anthropic", BaseURL: "https://uplat.example",
			Dialect: dialect.DialectAnthropic, Weight: 10,
		}},
	}}
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://uplat.example", Dialect: dialect.DialectAnthropic},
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

// TestAnthropicUsageSelection pins the generic dialect-driven input-token
// 口径 selection: Anthropic dialect uses the cache-inclusive口径, other
// dialects and arbitrary plugin ids keep the total口径.
func TestAnthropicUsageSelection(t *testing.T) {
	cases := []struct {
		name         string
		pluginID     string
		platformKind string
		d            dialect.Dialect
		want         bool
	}{
		{"anthropic direct", "", "", dialect.DialectAnthropic, true},
		{"chat direct", "", "", dialect.DialectChat, false},
		{"responses direct", "", "", dialect.DialectResponses, false},
		{"arbitrary plugin chat", "acme-plugin", "openai", dialect.DialectChat, false},
	}
	for _, tc := range cases {
		if got := anthropicUsage(tc.pluginID, tc.platformKind, tc.d); got != tc.want {
			t.Errorf("%s: anthropicUsage(%q, %q, %q) = %v, want %v", tc.name, tc.pluginID, tc.platformKind, tc.d, got, tc.want)
		}
	}
}
