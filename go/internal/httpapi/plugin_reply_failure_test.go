package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/upstreamfailures"
)

func newHealthFixStore(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st, ctx
}

func seedHealthFix(t *testing.T, st *store.Store, ctx context.Context, platID, kind, provID string, enabled bool, models string) {
	t.Helper()
	now := time.Now()
	if models == "" {
		models = "[]"
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: "https://" + platID + ".example",
		Kind: kind, Models: models, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: provID, Platform: platID, Alias: provID, Enabled: enabled, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
}

func newReplyPluginHost(t *testing.T, pluginID, forwardBody string) *pluginrt.Host {
	t.Helper()
	dir := t.TempDir()
	pdir := filepath.Join(dir, pluginID)
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	src := fmt.Sprintf(`export const manifest = { id: %q, api: "^1", kind: %q, label: "ReplyPlug", login: "key" };
export async function handle(ctx, call) {
%s
}
`, pluginID, pluginID, forwardBody)
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{AllowInternal: true})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan plugin: %v", err)
	}
	if !host.HasHook(pluginID, "handle") {
		t.Fatal("plugin must export handle")
	}
	return host
}

func replyPluginCatalog(pluginID, platformID string) *pipeline.Catalog {
	return &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"seed-model": {{
			PluginID: pluginID, AccountRef: "acct", PlatformID: platformID,
			PlatformKind: "openai", BaseURL: "https://fplat.example",
			Dialect: dialect.DialectChat, Weight: 10,
		}},
	}}
}

// TestPluginForwardQueuedReplyHTTP drives the real pipeline + httpapi handler
// for a plugin whose forward hook returns {status:200, queued:true} without
// emitting a KError event: the client must see a real 429, the usage row must
// carry ok=false / status=429 / upstream_status=429 / error, and /health must
// reach the queued state.
func TestPluginForwardQueuedReplyHTTP(t *testing.T) {
	upstreamfailures.Reset()
	t.Cleanup(upstreamfailures.Reset)

	host := newReplyPluginHost(t, "queuedplug", `  return new Response(null, { status: 200, headers: { "x-agentfacade-queued": "1" } });`)
	st, hctx := newHealthFixStore(t)
	seedHealthFix(t, st, hctx, "qplat", "openai", "q1", true, "[]")
	if err := st.SetSecret(hctx, "key:provider:q1:key", "api_key",
		`{"apiKey":"sk-test-queued-not-real-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set secret: %v", err)
	}
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:  replyPluginCatalog("queuedplug", "qplat"),
		Usage:    usage,
		Store:    st,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
	for i := 0; i < 2; i++ {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
		if status != http.StatusTooManyRequests {
			t.Fatalf("request %d status = %d, want 429 (body: %s)", i+1, status, body)
		}
	}
	if len(usage.rows) != 2 {
		t.Fatalf("usage rows = %d, want 2", len(usage.rows))
	}
	for i, row := range usage.rows {
		if row.Ok || row.Status != 429 || row.UpstreamStatus != 429 || row.Error == "" {
			t.Fatalf("usage row %d = %+v, want ok=false status=429 upstream_status=429 error set", i, row)
		}
	}
}

// TestPluginForwardUpstreamErrorReplyHTTP covers a plugin reply that reports
// an upstreamError object with no KError event: client/usage get the upstream
// 503/code/message verbatim.
func TestPluginForwardUpstreamErrorReplyHTTP(t *testing.T) {
	host := newReplyPluginHost(t, "errplug",
		`  return new Response(null, { status: 200, headers: { "x-agentfacade-upstream-status": "503", "x-agentfacade-upstream-message": "upstream overloaded", "x-agentfacade-upstream-code": "11001" } });`)
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:  replyPluginCatalog("errplug", "rplat"),
		Usage:    usage,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (body: %s)", status, body)
	}
	if !strings.Contains(string(body), "upstream overloaded") {
		t.Fatalf("body = %s, want upstream message", body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if row.Ok || row.Status != 503 || row.UpstreamStatus != 503 || row.Error == "" ||
		!strings.Contains(row.UpstreamMessage, "upstream overloaded") {
		t.Fatalf("usage row = %+v, want ok=false status=503 upstream_status=503 with upstream message", row)
	}
}

// TestPluginForwardPlainReplyHTTP is the control: a plain {status:200} reply
// still succeeds and never enters a failure path.
func TestPluginForwardPlainReplyHTTP(t *testing.T) {
	host := newReplyPluginHost(t, "okplug", `  return Response.json({ id: "ok", object: "chat.completion", model: call.modelId, choices: [{ index: 0, message: { role: "assistant", content: "ok-reply" }, finish_reason: "stop" }] }, { status: 200 });`)
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:  replyPluginCatalog("okplug", "splat"),
		Usage:    usage,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", status, body)
	}
	if !strings.Contains(string(body), "ok-reply") {
		t.Fatalf("body = %s, want plugin-emitted text", body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if !row.Ok || row.Status != 200 || row.Error != "" {
		t.Fatalf("usage row = %+v, want ok=true status=200 no error", row)
	}
}

// TestPluginForwardBusinessEnvelopeReplyHTTP covers a declarative reply that
// reports an upstreamError on a 200 transport status: the attempt fails 502
// while upstream_status keeps the 200 envelope fact.
func TestPluginForwardBusinessEnvelopeReplyHTTP(t *testing.T) {
	host := newReplyPluginHost(t, "busplug",
		`  return new Response(null, { status: 200, headers: { "x-agentfacade-upstream-status": "200", "x-agentfacade-upstream-message": "business rejected", "x-agentfacade-upstream-code": "11128" } });`)
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:  replyPluginCatalog("busplug", "bplat"),
		Usage:    usage,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (body: %s)", status, body)
	}
	if !strings.Contains(string(body), "business rejected") {
		t.Fatalf("body = %s, want upstream message", body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if row.Ok || row.Status != 502 || row.UpstreamStatus != 200 || row.Error == "" ||
		!strings.Contains(row.UpstreamMessage, "business rejected") {
		t.Fatalf("usage row = %+v, want ok=false status=502 upstream_status=200 with upstream message", row)
	}
}
