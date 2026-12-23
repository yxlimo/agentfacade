package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func TestHealthAdminAdapterProductionWiring(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "acme", Label: "Acme", BaseURL: "https://acme.example",
		Kind: "openai", Models: `{"items":["m1","m2"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "1", Platform: "acme", Alias: "一号", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	const tok = "sk-test-adapter-not-real-0123456789abcdef" // privacy:allow — 编造的样例
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", fmt.Sprintf(`{"apiKey":%q}`, tok)); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	// override-only model + enabled declared target: production adapter counts
	// both through dialectCatalogModels + applyCatalogOverrides + declared.
	if err := st.UpsertOverrides(ctx, "acme", []store.OverrideRow{
		{PlatformID: "acme", ModelID: "ov-only", Data: `{"displayName":"Override Only"}`},
	}); err != nil {
		t.Fatalf("upsert override: %v", err)
	}
	if err := st.SaveAggregateModel(ctx, store.AggregateModelRow{
		ID: "pub", DisplayName: "pub", Enabled: true, Strategy: "single",
		CreatedAt: now, UpdatedAt: now,
		Targets: []store.AggregateTargetRow{
			{Group: "acme", UpstreamModel: "m-declared", Weight: 1, Position: 0, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
	// A synthetic benefits plugin (manifest kind benefitkind) makes the
	// manifest-driven benefits check true when the platform is enabled.
	pluginRoot := t.TempDir()
	pluginDir := filepath.Join(pluginRoot, "synth-benefits")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatalf("mkdir synthetic plugin: %v", err)
	}
	const benefitsPluginJS = `
export const manifest = { id: "synth-benefits", api: "^1", kind: "benefitkind", label: "Synth Benefits" };
export async function benefits() { return { upstream: "", ok: true, credits: 0, report: [], at: "2026-01-02T03:04:05Z" }; }
`
	if err := os.WriteFile(filepath.Join(pluginDir, "index.js"), []byte(benefitsPluginJS), 0o644); err != nil {
		t.Fatalf("write synthetic plugin: %v", err)
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "synth-benefits", Label: "Synth Benefits", Kind: "benefitkind", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert benefits platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "q1", Platform: "synth-benefits", Alias: "benefit-acct", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert benefits provider: %v", err)
	}

	host := pluginrt.NewHost([]string{pluginRoot}, pluginrt.HostOptions{})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan synthetic plugins: %v", err)
	}
	svc := admin.NewService(admin.Server{Providers: st, Plugins: host})
	srv := &httpapi.Server{
		Upstream:            pipeline.Upstream{Base: "https://upstream.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               healthAdminOf(svc),
		RequireAPIKeyOf:     func(context.Context) bool { return requireAPIKeyOf(st) },
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	get := func() (int, map[string]any, string) {
		resp, err := http.Get(gw.URL + "/health")
		if err != nil {
			t.Fatalf("GET /health: %v", err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal(body, &m); err != nil {
			t.Fatalf("health body not JSON: %v (%s)", err, body)
		}
		return resp.StatusCode, m, string(body)
	}

	status, m, body := get()
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if strings.Contains(body, tok) {
		t.Fatalf("raw token leaked into /health body: %s", body)
	}
	ups, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams missing: %s", body)
	}
	acme, ok := ups["acme"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.acme missing: %s", body)
	}
	if acme["models"] != float64(4) {
		t.Fatalf("acme models = %v, want 4 via production healthAdminAdapter (2 platform + declared + override-only)", acme["models"])
	}
	accounts, ok := acme["accounts"].([]any)
	if !ok || len(accounts) != 1 {
		t.Fatalf("acme accounts = %v", acme["accounts"])
	}
	acc := accounts[0].(map[string]any)
	cred, ok := acc["credential"].(map[string]any)
	if !ok || cred["status"] != float64(5) {
		t.Fatalf("credential = %v, want status 5 (USABLE for api_key)", acc["credential"])
	}
	if acc["snapshot"] != nil {
		t.Fatalf("snapshot = %v, want null (no health snapshot writer yet)", acc["snapshot"])
	}
	benefits, ok := m["benefits"].(map[string]any)
	if !ok || benefits["enabled"] != true {
		t.Fatalf("benefits = %v, want enabled true (synthetic benefits manifest)", m["benefits"])
	}
	if m["auth"] != "public" {
		t.Fatalf("auth = %v, want public", m["auth"])
	}

	// Runtime DB config change shows up without restarting the server.
	if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", "TRUE"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	_, m2, _ := get()
	if m2["auth"] != "api-key" {
		t.Fatalf("auth after DB config TRUE = %v, want api-key", m2["auth"])
	}
	// TS parseBool words: yes/on are true, no/off are false; env wins over DB.
	for _, raw := range []string{"yes", "ON", "1"} {
		t.Setenv("REQUIRE_API_KEY", raw)
		if _, mEnv, _ := get(); mEnv["auth"] != "api-key" {
			t.Fatalf("auth with env REQUIRE_API_KEY=%q = %v, want api-key", raw, mEnv["auth"])
		}
	}
	t.Setenv("REQUIRE_API_KEY", "0")
	_, m3, _ := get()
	if m3["auth"] != "public" {
		t.Fatalf("auth with env REQUIRE_API_KEY=0 = %v, want public", m3["auth"])
	}
	t.Setenv("REQUIRE_API_KEY", "OFF")
	if _, mOff, _ := get(); mOff["auth"] != "public" {
		t.Fatalf("auth with env REQUIRE_API_KEY=OFF = %v, want public", mOff["auth"])
	}
}

func TestRequireAPIKeyDBSwitchAndReadFailureWarn(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	// env unset → DB row controls; TRUE/yes/on true, OFF/false/no false.
	for _, raw := range []string{"TRUE", "yes", "on"} {
		if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", raw); err != nil {
			t.Fatalf("set config: %v", err)
		}
		if !requireAPIKeyOf(st) {
			t.Fatalf("DB REQUIRE_API_KEY=%q should resolve true", raw)
		}
	}
	for _, raw := range []string{"OFF", "false", "no"} {
		if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", raw); err != nil {
			t.Fatalf("set config: %v", err)
		}
		if requireAPIKeyOf(st) {
			t.Fatalf("DB REQUIRE_API_KEY=%q should resolve false", raw)
		}
	}
	if err := st.DeleteConfigValue(ctx, "REQUIRE_API_KEY"); err != nil {
		t.Fatalf("delete config: %v", err)
	}
	if requireAPIKeyOf(st) {
		t.Fatal("missing REQUIRE_API_KEY should resolve false")
	}

	// DB read failure is logged as WARN (not silently swallowed) and answers false.
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	closed, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("second store open: %v", err)
	}
	if err := closed.Migrate(ctx); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	_ = closed.Close()
	if requireAPIKeyOf(closed) {
		t.Fatal("DB read failure should resolve false")
	}
	if !strings.Contains(buf.String(), "WARN") || !strings.Contains(buf.String(), "REQUIRE_API_KEY") && !strings.Contains(buf.String(), "config rows") {
		t.Fatalf("DB read failure did not log a WARN: %s", buf.String())
	}
}
