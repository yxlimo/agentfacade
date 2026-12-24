package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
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

// healthFixAdapter mirrors cmd/server's production healthAdminAdapter: it
// calls the admin service's real /health read face, keeps credential detail
// on a failed read, and exposes HealthPlatformModels so /health's model count
// takes the production adapter path (kind catalog + overrides + declared).
type healthFixAdapter struct {
	svc interface {
		HealthBenefitsStatus(ctx context.Context) admin.HealthBenefitsStatus
		HealthCredentialOf(ctx context.Context, row store.ProviderRow) (admin.HealthCredential, bool)
		HealthOutOfCredits(ctx context.Context, accountID string) bool
		HealthSnapshotMeta(ctx context.Context) (atMs int64, refreshing bool)
		HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error)
	}
}

func (a healthFixAdapter) HealthBenefits(ctx context.Context) (HealthBenefits, bool) {
	b := a.svc.HealthBenefitsStatus(ctx)
	out := HealthBenefits{Enabled: b.Enabled, IntervalMs: b.IntervalMs, LastRunAt: b.LastRunAt, Running: b.Running}
	if b.LastOutcome != nil {
		out.LastOutcome = []HealthBenefitOutcome{}
		for _, o := range b.LastOutcome {
			out.LastOutcome = append(out.LastOutcome, HealthBenefitOutcome{
				Upstream: o.Upstream, Ok: o.Ok, Credits: o.Credits, SignedIn: o.SignedIn,
				NoDailyCheckin: o.NoDailyCheckin, StatusUnavailable: o.StatusUnavailable,
				Report: o.Report, At: o.At,
			})
		}
	}
	return out, true
}

func (a healthFixAdapter) HealthCredential(ctx context.Context, row store.ProviderRow) (HealthCredential, bool) {
	c, ok := a.svc.HealthCredentialOf(ctx, row)
	return HealthCredential{Kind: c.Kind, Status: c.Status, Fingerprint: c.Fingerprint,
		ExpiresAt: c.ExpiresAtMs, RemainingSec: c.RemainingSec, Warning: c.Warning,
		Detail: c.Detail, Generation: c.Generation}, ok
}

func (a healthFixAdapter) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	return a.svc.HealthOutOfCredits(ctx, accountID)
}

func (a healthFixAdapter) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	return a.svc.HealthSnapshotMeta(ctx)
}

func (a healthFixAdapter) HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error) {
	return a.svc.HealthPlatformModels(ctx, platforms, providers, declared)
}

func healthFixAdmin(st *store.Store) HealthAdmin {
	return healthFixAdapter{svc: admin.NewService(admin.Server{Providers: st})}
}

func healthFixAdminWithPlugins(st *store.Store, plugins admin.PluginLister) HealthAdmin {
	return healthFixAdapter{svc: admin.NewService(admin.Server{Providers: st, Plugins: plugins})}
}

func healthFixServer(st *store.Store, adm HealthAdmin) *Server {
	return &Server{
		Upstream:            pipeline.Upstream{Base: "https://upstream.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               adm,
		HealthCacheMaxAgeMs: 300000,
	}
}

func healthFixGet(t *testing.T, s *Server) (int, map[string]any, string) {
	t.Helper()
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	status, _, body := doReq(t, http.MethodGet, gw.URL+"/health", "", nil)
	var m map[string]any
	_ = json.Unmarshal(body, &m)
	return status, m, string(body)
}

func healthFixUpstream(t *testing.T, m map[string]any, platID string) map[string]any {
	t.Helper()
	ups, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams missing/malformed: %v", m)
	}
	up, ok := ups[platID].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.%s missing: %v", platID, m)
	}
	return up
}

func healthFixAccount(t *testing.T, up map[string]any) map[string]any {
	t.Helper()
	accounts, ok := up["accounts"].([]any)
	if !ok || len(accounts) == 0 {
		t.Fatalf("accounts missing: %v", up)
	}
	acc, ok := accounts[0].(map[string]any)
	if !ok {
		t.Fatalf("account malformed: %v", accounts)
	}
	return acc
}

type healthFixFailingStore struct{ *store.Store }

func (f healthFixFailingStore) GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error) {
	return store.SecretRow{}, false, errors.New("secret read boom")
}

func TestHealthStateBranches(t *testing.T) {
	const apiKeyJSON = `{"apiKey":"sk-test-health-not-real-0123456789"}` // privacy:allow — 编造的样例
	const sessionSecret = "tok-test-session-not-real-0123456789"

	t.Run("accounts_off", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", false, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "accounts_off" {
			t.Fatalf("state = %v, want accounts_off", up["state"])
		}
		if !strings.Contains(fmt.Sprint(up["reason"]), "都关着") {
			t.Fatalf("reason = %v, want the accounts-off sentence", up["reason"])
		}
	})

	t.Run("no_credential", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "no_credential" {
			t.Fatalf("state = %v, want no_credential", up["state"])
		}
		cred, ok := healthFixAccount(t, up)["credential"].(map[string]any)
		if !ok || cred["status"] != float64(2) {
			t.Fatalf("credential = %v, want status 2 (MISSING)", cred)
		}
	})

	t.Run("credential_expired", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "minimax", "minimax", "m1", true, "")
		past := time.Now().Add(-time.Hour).UnixMilli()
		if err := st.SetSecret(ctx, "session:provider:m1", "session",
			fmt.Sprintf(`{"accessToken":%q,"expiresAtMs":%d}`, sessionSecret, past)); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		plugins := inferWithFakePlugins{manifests: []pluginrt.Manifest{{
			ID:        "minimax",
			Platforms: []pluginrt.PlatformEntry{{Kind: "minimax", InferWith: "session"}},
		}}}
		_, m, body := healthFixGet(t, healthFixServer(st, healthFixAdminWithPlugins(st, plugins)))
		up := healthFixUpstream(t, m, "minimax")
		if up["state"] != "credential_expired" {
			t.Fatalf("state = %v, want credential_expired", up["state"])
		}
		acc := healthFixAccount(t, up)
		cred, ok := acc["credential"].(map[string]any)
		if !ok || cred["status"] != float64(3) {
			t.Fatalf("credential = %v, want status 3 (EXPIRED)", cred)
		}
		if strings.Contains(body, sessionSecret) {
			t.Fatal("raw session token leaked into /health body")
		}
	})

	t.Run("credential_unknown", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_DATA_DIR", dir)
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		svc := admin.NewService(admin.Server{Providers: healthFixFailingStore{st}})
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdapter{svc: svc}))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "credential_unknown" {
			t.Fatalf("state = %v, want credential_unknown", up["state"])
		}
		if up["enabled"] != true {
			t.Fatalf("enabled = %v, want true (unknown credential still serving)", up["enabled"])
		}
		acc := healthFixAccount(t, up)
		cred, ok := acc["credential"].(map[string]any)
		if !ok {
			t.Fatalf("credential = %v, want detail-carrying credential on unknown read", acc["credential"])
		}
		if cred["status"] != float64(2) || !strings.Contains(fmt.Sprint(cred["detail"]), "secret read boom") {
			t.Fatalf("credential = %v, want status 2 with read error detail kept", cred)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "auth.log"))
		if err != nil {
			t.Fatalf("auth.log missing: %v", err)
		}
		if !strings.Contains(string(raw), "读 1 的凭据失败") || !strings.Contains(string(raw), "secret read boom") {
			t.Fatalf("auth.log missing credential read failure: %s", raw)
		}
	})

	t.Run("out_of_credits", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		if err := st.SetCache(ctx, "quota:1", `{"state":"blocked"}`); err != nil {
			t.Fatalf("set quota cache: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "out_of_credits" {
			t.Fatalf("state = %v, want out_of_credits", up["state"])
		}
		if healthFixAccount(t, up)["outOfCredits"] != true {
			t.Fatalf("outOfCredits = %v, want true", healthFixAccount(t, up)["outOfCredits"])
		}
	})

	t.Run("cooling", func(t *testing.T) {
		st, ctx := newHealthFixStore(t)
		seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
		if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", apiKeyJSON); err != nil {
			t.Fatalf("set secret: %v", err)
		}
		if err := st.SetCooldown(ctx, store.CooldownRow{
			ProviderID: "1", UntilMs: time.Now().Add(10 * time.Minute).UnixMilli(),
			Reason: "rate", UpdatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("set cooldown: %v", err)
		}
		_, m, _ := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
		up := healthFixUpstream(t, m, "acme")
		if up["state"] != "cooling" {
			t.Fatalf("state = %v, want cooling", up["state"])
		}
		cd, ok := healthFixAccount(t, up)["cooldown"].(map[string]any)
		if !ok || cd["reason"] != "rate" {
			t.Fatalf("cooldown = %v, want untilMs+reason", healthFixAccount(t, up)["cooldown"])
		}
	})
}

func TestHealthModelsCountAndNoWarnPollution(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, `{"items":["m1","m2"]}`)
	const tok = "sk-test-health-models-not-real-0123456789" // privacy:allow — 编造的样例
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", fmt.Sprintf(`{"apiKey":%q}`, tok)); err != nil {
		t.Fatalf("set secret: %v", err)
	}
	now := time.Now()
	if err := st.SaveAggregateModel(ctx, store.AggregateModelRow{
		ID: "pub", DisplayName: "pub", Enabled: true, Strategy: "single",
		CreatedAt: now, UpdatedAt: now,
		Targets: []store.AggregateTargetRow{
			{Group: "acme", UpstreamModel: "m3", Weight: 1, Position: 0, Enabled: true},
			{Group: "acme", UpstreamModel: "m4-disabled", Weight: 1, Position: 1, Enabled: false},
		},
	}); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
	if err := st.UpsertOverrides(ctx, "acme", []store.OverrideRow{
		{PlatformID: "acme", ModelID: "ov-only", Data: `{"displayName":"Override Only"}`},
	}); err != nil {
		t.Fatalf("upsert override: %v", err)
	}
	seedHealthFix(t, st, ctx, "gem", "gemini", "g1", true, `{"items":["g1","g2"]}`)
	var logBuf bytes.Buffer
	s := healthFixServer(st, healthFixAdmin(st))
	s.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))
	status, m, body := healthFixGet(t, s)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	up := healthFixUpstream(t, m, "acme")
	if up["models"] != float64(4) {
		t.Fatalf("models = %v, want 4 (2 platform models + enabled declared target + override-only)", up["models"])
	}
	gem := healthFixUpstream(t, m, "gem")
	if gem["models"] != float64(2) {
		t.Fatalf("gemini models = %v, want 2 via production adapter", gem["models"])
	}
	logs := logBuf.String()
	if strings.Contains(logs, "WARN") || strings.Contains(logs, "upstream_model") {
		t.Fatalf("health logged WARN/phantom-table noise: %s", logs)
	}
	if strings.Contains(body, tok) {
		t.Fatal("raw token leaked into /health body")
	}
}

// TestHealthModelsFallbackKinds exercises the httpapi fallback counter (Admin
// without HealthPlatformModels): gemini and simulated kinds are recognized
// and counted from the stored platform models JSON (object or legacy array).
func TestHealthModelsFallbackKinds(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "gem", "gemini", "g1", true, `{"items":["g1","g2"]}`)
	seedHealthFix(t, st, ctx, "mm", "minimax", "m1", true, `{"items":["mm1","mm2"]}`)
	seedHealthFix(t, st, ctx, "legacy", "responses", "r1", true, `["r1","r2","r3"]`)
	_, m, body := healthFixGet(t, healthFixServer(st, nil))
	if status, ok := m["status"]; !ok || status != "ok" {
		t.Fatalf("health body malformed: %s", body)
	}
	if got := healthFixUpstream(t, m, "gem")["models"]; got != float64(2) {
		t.Fatalf("gemini fallback models = %v, want 2", got)
	}
	if got := healthFixUpstream(t, m, "mm")["models"]; got != float64(2) {
		t.Fatalf("simulated minimax fallback models = %v, want 2", got)
	}
	if got := healthFixUpstream(t, m, "legacy")["models"]; got != float64(3) {
		t.Fatalf("legacy array responses fallback models = %v, want 3", got)
	}
}

func TestHealthSnapshotHonestNull(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key", `{"apiKey":"sk-test-snapshot-not-real-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set secret: %v", err)
	}
	// A quota probe row is a different shape from the vendor health snapshot:
	// it must never be substituted into the account's snapshot cell.
	if err := st.SetCache(ctx, "quota:1", `{"state":"blocked","message":"probe-row"}`); err != nil {
		t.Fatalf("set quota cache: %v", err)
	}
	_, m, body := healthFixGet(t, healthFixServer(st, healthFixAdmin(st)))
	acc := healthFixAccount(t, healthFixUpstream(t, m, "acme"))
	if acc["snapshot"] != nil {
		t.Fatalf("snapshot = %v, want null (no vendor health snapshot writer in Go yet)", acc["snapshot"])
	}
	snap, ok := m["snapshot"].(map[string]any)
	if !ok {
		t.Fatalf("top-level snapshot missing: %s", body)
	}
	if snap["at"] != nil || snap["refreshing"] != false || snap["stale"] != true {
		t.Fatalf("snapshot meta = %v, want at=null refreshing=false stale=true before any round", snap)
	}
}

func healthFixBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func TestHealthAuthResolvedPerRequest(t *testing.T) {
	st, ctx := newHealthFixStore(t)
	seedHealthFix(t, st, ctx, "acme", "openai", "1", true, "")
	s := healthFixServer(st, healthFixAdmin(st))
	s.RequireAPIKeyOf = func(ctx context.Context) bool {
		rows, err := st.ListConfigRows(ctx)
		if err != nil {
			return false
		}
		for _, r := range rows {
			if r.Key == "REQUIRE_API_KEY" {
				return healthFixBool(r.Value)
			}
		}
		return false
	}
	_, m1, _ := healthFixGet(t, s)
	if m1["auth"] != "public" {
		t.Fatalf("auth = %v, want public", m1["auth"])
	}
	if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", "true"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	_, m2, _ := healthFixGet(t, s)
	if m2["auth"] != "api-key" {
		t.Fatalf("auth after DB config set = %v, want api-key", m2["auth"])
	}
	if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", "YES"); err != nil {
		t.Fatalf("set config yes: %v", err)
	}
	_, mYes, _ := healthFixGet(t, s)
	if mYes["auth"] != "api-key" {
		t.Fatalf("auth after DB config YES = %v, want api-key", mYes["auth"])
	}
	if err := st.DeleteConfigValue(ctx, "REQUIRE_API_KEY"); err != nil {
		t.Fatalf("delete config: %v", err)
	}
	_, m3, _ := healthFixGet(t, s)
	if m3["auth"] != "public" {
		t.Fatalf("auth after DB config cleared = %v, want public", m3["auth"])
	}
}
