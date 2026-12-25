package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
)

// TestPluginForwardFailureHTTPStatus drives a real plugin forward hook
// through the non-stream HTTP path and asserts every plugin failure returns a
// real failure status + error body (never a 200 carrying events) and records
// a failed usage_event with the expected status/upstream facts.
func TestPluginForwardFailureHTTPStatus(t *testing.T) {
	cases := []struct {
		name         string
		code         string
		kerrStatus   int
		text         string
		retStatus    int
		noKError     bool
		wantStatus   int
		wantUpstream int
		wantBody     string
	}{
		{name: "queued 429", code: "queued", kerrStatus: 429, text: "model queued", retStatus: 429, wantStatus: 429, wantUpstream: 429, wantBody: "model queued"},
		{name: "403", code: "permission_error", kerrStatus: 403, text: "denied by upstream", retStatus: 200, wantStatus: 403, wantUpstream: 403, wantBody: "denied by upstream"},
		{name: "429", code: "rate_limit_error", kerrStatus: 429, text: "too many requests", retStatus: 200, wantStatus: 429, wantUpstream: 429, wantBody: "too many requests"},
		{name: "402", code: "no_balance", kerrStatus: 402, text: "insufficient balance", retStatus: 200, wantStatus: 402, wantUpstream: 402, wantBody: "insufficient balance"},
		{name: "402 beats transport 500", code: "no_balance", kerrStatus: 402, text: "insufficient balance", retStatus: 500, wantStatus: 402, wantUpstream: 402, wantBody: "insufficient balance"},
		{name: "500", code: "api_error", kerrStatus: 500, text: "upstream failed", retStatus: 500, wantStatus: 500, wantUpstream: 500, wantBody: "upstream failed"},
		{name: "200 business envelope", code: "11128", kerrStatus: 200, text: "upstream rejected the request", retStatus: 200, wantStatus: 502, wantUpstream: 200, wantBody: "upstream rejected the request"},
		{name: "no KError transport 502", noKError: true, retStatus: 502, wantStatus: 502, wantUpstream: 502, wantBody: "plugin forward failed with status 502"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			pdir := filepath.Join(dir, "failplug")
			if err := os.MkdirAll(pdir, 0o755); err != nil {
				t.Fatal(err)
			}
			src := `export const manifest = { id: "failplug", api: "^1", kind: "failplug", label: "FailPlug", login: "key" };
export async function handle(ctx, call) {
  const h = {};
`
			if !tc.noKError {
				src += fmt.Sprintf("  h[\"x-agentfacade-upstream-status\"] = %s;\n", strconv.Quote(strconv.Itoa(tc.kerrStatus)))
				src += fmt.Sprintf("  h[\"x-agentfacade-upstream-code\"] = %s;\n", strconv.Quote(tc.code))
				src += fmt.Sprintf("  h[\"x-agentfacade-upstream-message\"] = %s;\n", strconv.Quote(tc.text))
				if tc.code == "queued" {
					src += "  h[\"x-agentfacade-queued\"] = \"1\";\n"
				}
			}
			src += fmt.Sprintf("  return new Response(null, { status: %d, headers: h });\n}\n", tc.retStatus)
			if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(src), 0o644); err != nil {
				t.Fatal(err)
			}
			host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{AllowInternal: true})
			if err := host.Scan(context.Background()); err != nil {
				t.Fatalf("scan plugin: %v", err)
			}
			if !host.HasHook("failplug", "handle") {
				t.Fatal("failplug must export handle")
			}
			catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
				"seed-model": {{
					PluginID: "failplug", AccountRef: "acct", PlatformID: "fplat",
					PlatformKind: "api", BaseURL: "https://fplat.example",
					Dialect: dialect.DialectChat, Weight: 10,
				}},
			}}
			usage := &captureUsage{}
			s := &Server{
				Pipe:     &pipeline.Pipe{Host: host},
				Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
				Routing:  catalog,
				Usage:    usage,
			}
			gw := httptest.NewServer(s.Handler())
			defer gw.Close()

			const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
			if status == http.StatusOK || status != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body: %s)", status, tc.wantStatus, body)
			}
			if !strings.Contains(string(body), tc.wantBody) {
				t.Fatalf("body = %s, want to contain %q", body, tc.wantBody)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			row := usage.rows[0]
			if row.Ok || row.Status != tc.wantStatus || row.UpstreamStatus != tc.wantUpstream || row.Error == "" {
				t.Fatalf("usage row = %+v, want ok=false status=%d upstream_status=%d error set", row, tc.wantStatus, tc.wantUpstream)
			}
			if row.Client != "API 开放平台" {
				t.Fatalf("usage client = %q, want openai kind label", row.Client)
			}
		})
	}
}
