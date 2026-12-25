package admin

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func openHealthTestStore(t *testing.T) (*store.Store, context.Context) {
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

// sessionInferWithPlugins adds explicit inferWith declarations for the
// session-form kinds used by /health credential tests.
type sessionInferWithPlugins struct {
	*pluginrt.Host
	extra []pluginrt.Plugin
}

func (f sessionInferWithPlugins) List() []pluginrt.Plugin {
	return append(f.Host.List(), f.extra...)
}

func (f sessionInferWithPlugins) Manifests() []pluginrt.Manifest {
	out := f.Host.Manifests()
	for _, p := range f.extra {
		out = append(out, p.Manifest)
	}
	return out
}

func testSessionInferWithPlugins(t *testing.T) sessionInferWithPlugins {
	t.Helper()
	shapeOf := map[string]string{"minimax": "minimax", "qoder": "qoder", "qoder-cn": "qoder", "workbuddy-ai": "workbuddy", "zcode": "zcode"}
	kinds := []string{"minimax", "qoder", "qoder-cn", "workbuddy-ai", "zcode"}
	extra := make([]pluginrt.Plugin, 0, len(kinds))
	for _, k := range kinds {
		extra = append(extra, pluginrt.Plugin{
			Manifest: pluginrt.Manifest{
				ID:          "session-" + k,
				HealthShape: shapeOf[k],
				Platforms:   []pluginrt.PlatformEntry{{Kind: k, InferWith: "session"}},
			},
			State: pluginrt.StateActive,
		})
	}
	return sessionInferWithPlugins{Host: syntheticPluginLister(t), extra: extra}
}

func seedHealthPlatform(t *testing.T, st *store.Store, ctx context.Context, platID, kind, providerID string, enabled bool, models string) {
	t.Helper()
	now := time.Now()
	if models == "" {
		models = "[]"
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: "https://" + platID + ".example",
		Kind: kind, Models: models, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: providerID, Platform: platID, Alias: providerID, Enabled: enabled, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", providerID, err)
	}
}

func TestHealthBenefitsStatusShapeAndDBConfig(t *testing.T) {
	t.Cleanup(func() { setBenefitOutcomes(nil) })
	setBenefitOutcomes([]benefitOutcome{{Upstream: "q1", Ok: true, At: "2026-01-02T03:04:05Z"}})

	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "synth-benefits", "benefitkind", "q1", true, "")
	if err := st.SetConfigValue(ctx, "BENEFITS_INTERVAL_MS", "1234"); err != nil {
		t.Fatalf("set config: %v", err)
	}
	svc := NewService(Server{Providers: st, Plugins: syntheticPluginLister(t)})
	got := svc.HealthBenefitsStatus(ctx)
	if got.IntervalMs != 1234 {
		t.Fatalf("intervalMs = %d, want 1234 from DB config", got.IntervalMs)
	}
	if got.LastRunAt != "2026-01-02T03:04:05.000Z" {
		t.Fatalf("lastRunAt = %q, want ISO string 2026-01-02T03:04:05.000Z", got.LastRunAt)
	}
	if !got.Enabled {
		t.Fatal("synthetic benefits plugin should make benefits enabled")
	}

	// A second synthetic benefits plugin (manifest kind benefitkind2) also answers enabled.
	st2, ctx2 := openHealthTestStore(t)
	seedHealthPlatform(t, st2, ctx2, "synth-benefits2", "benefitkind2", "w1", true, "")
	svc2 := NewService(Server{Providers: st2, Plugins: syntheticPluginLister(t)})
	if !svc2.HealthBenefitsStatus(ctx2).Enabled {
		t.Fatal("second synthetic benefits plugin should make benefits enabled")
	}

	// BENEFITS_DISABLED from the DB config row disables; env wins over DB.
	if err := st.SetConfigValue(ctx, "BENEFITS_DISABLED", "true"); err != nil {
		t.Fatalf("set disabled config: %v", err)
	}
	if svc.HealthBenefitsStatus(ctx).Enabled {
		t.Fatal("BENEFITS_DISABLED=true from DB should answer enabled=false")
	}
	t.Setenv("BENEFITS_DISABLED", "false")
	if !svc.HealthBenefitsStatus(ctx).Enabled {
		t.Fatal("env BENEFITS_DISABLED=false should override the DB row")
	}
}

func TestHealthPlatformModelsCountsCatalogOverridesAndDeclared(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "acme", "openai", "a1", true, `{"items":["m1","m2"]}`)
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
	// platform_model_override-only model: TS applyModelOverrides adds it to
	// the platform catalogue, so /health's availability.ids.length counts it.
	if err := st.UpsertOverrides(ctx, "acme", []store.OverrideRow{
		{PlatformID: "acme", ModelID: "ov-only", Data: `{"displayName":"Override Only"}`},
	}); err != nil {
		t.Fatalf("upsert override: %v", err)
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "empty", Label: "empty", Kind: "openai", Models: `{"items":["x"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert empty platform: %v", err)
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("list platforms: %v", err)
	}
	provs, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("list providers: %v", err)
	}
	declared := map[string][]string{"acme": {"m3"}}
	svc := NewService(Server{Providers: st, Plugins: syntheticPluginLister(t)})
	got, err := svc.HealthPlatformModels(ctx, plats, provs, declared)
	if err != nil {
		t.Fatalf("HealthPlatformModels: %v", err)
	}
	if got["acme"] != 4 {
		t.Fatalf("acme models = %d, want 4 (2 platform models + 1 enabled declared target + 1 override-only)", got["acme"])
	}
	if _, ok := got["empty"]; ok {
		t.Fatalf("platform without accounts must not count models (got %d)", got["empty"])
	}
}

type failingSecretStore struct{ *store.Store }

func (f failingSecretStore) GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error) {
	return store.SecretRow{}, false, errors.New("secret read boom")
}

func TestHealthCredentialOfAuthLogWarningAndExpiry(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FACADE_DATA_DIR", dir)

	st, ctx := openHealthTestStore(t)
	seedHealthPlatform(t, st, ctx, "acme", "openai", "a1", true, "")
	svc := NewService(Server{Providers: failingSecretStore{st}, Plugins: testSessionInferWithPlugins(t)})
	cFail, ok := svc.HealthCredentialOf(ctx, store.ProviderRow{ID: "a1", Platform: "acme", Kind: "api"})
	if ok {
		t.Fatal("failed credential read must be ok=false (TS credentialVerdictOf unknown)")
	}
	if !strings.Contains(cFail.Detail, "secret read boom") {
		t.Fatalf("failed read detail = %q, want the read error kept", cFail.Detail)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "auth.log"))
	if err != nil {
		t.Fatalf("auth.log not written on credential read failure: %v", err)
	}
	if !strings.Contains(string(raw), "读 a1 的凭据失败") || !strings.Contains(string(raw), "secret read boom") {
		t.Fatalf("auth.log missing failure trace: %s", raw)
	}

	// Session credential: TS raw status is authenticated (enum 1), warning
	// only inside the minimax window (MINIMAX_AUTH_WARN_MS default 10 min).
	st2, ctx2 := openHealthTestStore(t)
	seedHealthPlatform(t, st2, ctx2, "minimax", "minimax", "m1", true, "")
	exp := time.Now().Add(48 * time.Hour).UnixMilli()
	// privacy:allow — 编造的样例令牌
	secretJSON := fmt.Sprintf(`{"accessToken":"tok-test-not-real-0123456789abcdef","expiresAtMs":%d}`, exp)
	if err := st2.SetSecret(ctx2, "session:provider:m1", "session", secretJSON); err != nil {
		t.Fatalf("set session secret: %v", err)
	}
	svc2 := NewService(Server{Providers: st2, Plugins: testSessionInferWithPlugins(t)})
	c, ok := svc2.HealthCredentialOf(ctx2, store.ProviderRow{ID: "m1", Platform: "minimax", Kind: "minimax"})
	if !ok {
		t.Fatal("wanted a readable credential")
	}
	if c.Status != 1 {
		t.Fatalf("credential status = %d, want 1 (AUTHENTICATED for session kinds)", c.Status)
	}
	if c.Warning || c.Detail != "" {
		t.Fatalf("48h minimax session warning/detail = %v/%q, want false/empty (TS MINIMAX_AUTH_WARN_MS default 10m)", c.Warning, c.Detail)
	}
	if c.Fingerprint == "" || strings.Contains(c.Fingerprint, "tok-test-not-real") {
		t.Fatalf("fingerprint must be masked, never the raw token: %q", c.Fingerprint)
	}

	// MINIMAX_AUTH_WARN_MS is configurable (env > DB): widen the window to
	// 3 days and the same 48h token warns.
	t.Setenv("MINIMAX_AUTH_WARN_MS", "259200000")
	if c2, _ := svc2.HealthCredentialOf(ctx2, store.ProviderRow{ID: "m1", Platform: "minimax", Kind: "minimax"}); !c2.Warning || c2.Detail != "凭据即将到期" {
		t.Fatalf("with MINIMAX_AUTH_WARN_MS=3d: warning/detail = %v/%q, want true/凭据即将到期", c2.Warning, c2.Detail)
	}
	// Narrow it back to 10 minutes: 48h is normal again, 5 minutes warns.
	t.Setenv("MINIMAX_AUTH_WARN_MS", "600000")
	if c3, _ := svc2.HealthCredentialOf(ctx2, store.ProviderRow{ID: "m1", Platform: "minimax", Kind: "minimax"}); c3.Warning {
		t.Fatalf("with MINIMAX_AUTH_WARN_MS=10m: 48h token warning = %v, want false", c3.Warning)
	}
	soon := time.Now().Add(5 * time.Minute).UnixMilli()
	if err := st2.SetSecret(ctx2, "session:provider:m1", "session",
		fmt.Sprintf(`{"accessToken":"tok-test-not-real-0123456789abcdef","expiresAtMs":%d}`, soon)); err != nil {
		t.Fatalf("update session secret: %v", err)
	}
	if c4, _ := svc2.HealthCredentialOf(ctx2, store.ProviderRow{ID: "m1", Platform: "minimax", Kind: "minimax"}); !c4.Warning || c4.Detail != "凭据即将到期" || c4.Status != 1 {
		t.Fatalf("5m expiry: warning/detail/status = %v/%q/%d, want true/凭据即将到期/1", c4.Warning, c4.Detail, c4.Status)
	}

	// qoder: warning only when expired (remainingMs <= 0).
	stQ, ctxQ := openHealthTestStore(t)
	seedHealthPlatform(t, stQ, ctxQ, "qoder", "qoder", "q1", true, "")
	past := time.Now().Add(-time.Hour).UnixMilli()
	if err := stQ.SetSecret(ctxQ, "session:provider:q1", "session",
		fmt.Sprintf(`{"accessToken":"tok-test-not-real-qoder-0123456789","expiresAtMs":%d}`, past)); err != nil {
		t.Fatalf("set qoder session: %v", err)
	}
	cQ, _ := NewService(Server{Providers: stQ, Plugins: testSessionInferWithPlugins(t)}).HealthCredentialOf(ctxQ, store.ProviderRow{ID: "q1", Platform: "qoder", Kind: "qoder"})
	if cQ.Status != 3 || !cQ.Warning {
		t.Fatalf("qoder expired: status/warning = %d/%v, want 3/true", cQ.Status, cQ.Warning)
	}

	// Multi-platform plugin kinds inherit the vendor family's warning rule.
	for _, tc := range []struct {
		kind, id string
		near     bool
	}{
		{kind: "qoder-cn", id: "qcn1"},
		{kind: "workbuddy-ai", id: "wba1", near: true},
	} {
		stM, ctxM := openHealthTestStore(t)
		seedHealthPlatform(t, stM, ctxM, tc.kind, tc.kind, tc.id, true, "")
		expM := past
		if tc.near {
			expM = time.Now().Add(time.Hour).UnixMilli()
		}
		if err := stM.SetSecret(ctxM, "session:provider:"+tc.id, "session",
			fmt.Sprintf(`{"accessToken":"tok-test-not-real-multi-0123456789","expiresAtMs":%d}`, expM)); err != nil {
			t.Fatalf("set %s session: %v", tc.kind, err)
		}
		cM, _ := NewService(Server{Providers: stM, Plugins: testSessionInferWithPlugins(t)}).HealthCredentialOf(ctxM, store.ProviderRow{ID: tc.id, Platform: tc.kind, Kind: tc.kind})
		if tc.near {
			if cM.Status != 1 || cM.Warning {
				t.Fatalf("%s near expiry: status/warning = %d/%v, want 1/false", tc.kind, cM.Status, cM.Warning)
			}
			continue
		}
		if cM.Status != 3 || !cM.Warning {
			t.Fatalf("%s expired: status/warning = %d/%v, want 3/true", tc.kind, cM.Status, cM.Warning)
		}
	}

	// qoder with no session row: anonymous → MISSING(2), error detail "no session".
	stQ2, ctxQ2 := openHealthTestStore(t)
	seedHealthPlatform(t, stQ2, ctxQ2, "qoder", "qoder", "q2", true, "")
	cQ2, okQ2 := NewService(Server{Providers: stQ2, Plugins: testSessionInferWithPlugins(t)}).HealthCredentialOf(ctxQ2, store.ProviderRow{ID: "q2", Platform: "qoder", Kind: "qoder"})
	if !okQ2 || cQ2.Status != 2 || cQ2.Detail != "no session" {
		t.Fatalf("qoder anonymous: ok/status/detail = %v/%d/%q, want true/2/no session", okQ2, cQ2.Status, cQ2.Detail)
	}

	// zcode never warns, and a session with no expiry is authenticated.
	stZ, ctxZ := openHealthTestStore(t)
	seedHealthPlatform(t, stZ, ctxZ, "zcode", "zcode", "z1", true, "")
	if err := stZ.SetSecret(ctxZ, "session:provider:z1", "session",
		`{"accessToken":"tok-test-not-real-zcode-0123456789"}`); err != nil {
		t.Fatalf("set zcode session: %v", err)
	}
	cZ, _ := NewService(Server{Providers: stZ, Plugins: testSessionInferWithPlugins(t)}).HealthCredentialOf(ctxZ, store.ProviderRow{ID: "z1", Platform: "zcode", Kind: "zcode"})
	if cZ.Status != 1 || cZ.Warning {
		t.Fatalf("zcode: status/warning = %d/%v, want 1/false", cZ.Status, cZ.Warning)
	}

	// Open-platform api_key: raw status usable → USABLE(5), no warning.
	stA, ctxA := openHealthTestStore(t)
	seedHealthPlatform(t, stA, ctxA, "open", "openai", "o1", true, "")
	if err := stA.SetSecret(ctxA, "key:provider:o1:key", "api_key", `{"apiKey":"sk-test-not-real-open-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set api key: %v", err)
	}
	cA, _ := NewService(Server{Providers: stA, Plugins: testSessionInferWithPlugins(t)}).HealthCredentialOf(ctxA, store.ProviderRow{ID: "o1", Platform: "open", Kind: "api"})
	if cA.Status != 5 || cA.Warning {
		t.Fatalf("api_key: status/warning = %d/%v, want 5/false", cA.Status, cA.Warning)
	}
}
