package httpapi

// health_seed_test.go — /health 验收：seed 平台+账号后 /health 的完整形状
// （providers/upstreams/accounts 字段、无账号平台 state=no_account、
// credential 只出掩码不出原值）。走真实 store + 真实 admin 读面
// （admin.NewService 只装配 store，插件位空 → quotaFieldsOf 为 nil）。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

const healthSeedToken = "sk-test-secret-token-0123456789abcdefghij" // privacy:allow — 编造的样例

// healthTestAdapter copies admin's /health read face onto
// httpapi.HealthAdmin field-for-field (the same shape cmd/server's adapter
// uses) against a real admin service built on the store alone.
type healthTestAdapter struct {
	svc interface {
		HealthBenefitsStatus(ctx context.Context) admin.HealthBenefitsStatus
		HealthCredentialOf(ctx context.Context, row store.ProviderRow) (admin.HealthCredential, bool)
		HealthOutOfCredits(ctx context.Context, accountID string) bool
		HealthSnapshotMeta(ctx context.Context) (atMs int64, refreshing bool)
	}
}

func (a healthTestAdapter) HealthBenefits(ctx context.Context) (HealthBenefits, bool) {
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

func (a healthTestAdapter) HealthCredential(ctx context.Context, row store.ProviderRow) (HealthCredential, bool) {
	c, ok := a.svc.HealthCredentialOf(ctx, row)
	if !ok {
		return HealthCredential{}, false
	}
	return HealthCredential{Kind: c.Kind, Status: c.Status, Fingerprint: c.Fingerprint,
		ExpiresAt: c.ExpiresAtMs, RemainingSec: c.RemainingSec, Warning: c.Warning,
		Detail: c.Detail, Generation: c.Generation}, true
}

func (a healthTestAdapter) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	return a.svc.HealthOutOfCredits(ctx, accountID)
}

func (a healthTestAdapter) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	return a.svc.HealthSnapshotMeta(ctx)
}

func TestHealthSeededPlatformAndAccount(t *testing.T) {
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
		RouteAddress: "acme", Label: "Acme 开放平台", BaseURL: "https://acme.example",
		Kind: "openai", Region: "cn", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "1", Platform: "acme", Alias: "一号", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	if err := st.SetSecret(ctx, "key:provider:1:key", "api_key",
		fmt.Sprintf(`{"apiKey":%q}`, healthSeedToken)); err != nil {
		t.Fatalf("seed credential: %v", err)
	}
	// 无账号的平台：state=no_account 的那条用例。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "empty", Label: "无账号平台", Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed empty platform: %v", err)
	}

	svc := admin.NewService(admin.Server{Providers: st})
	s := &Server{
		Upstream:            pipeline.Upstream{Base: "https://upstream.example", Dialect: dialect.DialectChat},
		Store:               st,
		Admin:               healthTestAdapter{svc: svc},
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)

	status, _, body := doReq(t, http.MethodGet, gw.URL+"/health", "", nil)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if strings.Contains(string(body), healthSeedToken) {
		t.Fatalf("raw token leaked into /health body: %s", body)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	upstreams, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams missing/malformed: %s", body)
	}
	acme, ok := upstreams["acme"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.acme missing: %s", body)
	}
	for _, k := range []string{"id", "label", "kind", "region", "enabled", "state", "reason", "policy", "policies", "base", "models", "accounts"} {
		if _, ok := acme[k]; !ok {
			t.Fatalf("upstreams.acme missing %q: %s", k, body)
		}
	}
	if acme["state"] != "ready" || acme["enabled"] != true {
		t.Fatalf("acme state/enabled = %v/%v, want ready/true (body %s)", acme["state"], acme["enabled"], body)
	}
	if acme["policy"] != "single" {
		t.Fatalf("acme policy = %v, want single (no platform_policy row defaults to single)", acme["policy"])
	}
	if acme["base"] != "https://acme.example" {
		t.Fatalf("acme base = %v, want the platform row's base_url", acme["base"])
	}
	policies, ok := acme["policies"].([]any)
	if !ok || len(policies) != 3 || policies[0] != "single" || policies[1] != "fallback" || policies[2] != "expiry_first" {
		t.Fatalf("acme policies = %v, want [single fallback expiry_first] (TS PROVIDER_POLICIES)", acme["policies"])
	}
	accounts, ok := acme["accounts"].([]any)
	if !ok || len(accounts) != 1 {
		t.Fatalf("acme accounts = %v, want exactly the seeded one", acme["accounts"])
	}
	acc, ok := accounts[0].(map[string]any)
	if !ok {
		t.Fatalf("acme account malformed: %s", body)
	}
	for _, k := range []string{"id", "alias", "enabled", "credential", "outOfCredits", "cooldown", "snapshot"} {
		if _, ok := acc[k]; !ok {
			t.Fatalf("account missing %q: %s", k, body)
		}
	}
	if acc["id"] != "1" || acc["alias"] != "一号" || acc["enabled"] != true {
		t.Fatalf("account facts = %v/%v/%v, want 1/一号/true", acc["id"], acc["alias"], acc["enabled"])
	}
	cred, ok := acc["credential"].(map[string]any)
	if !ok {
		t.Fatalf("credential missing/malformed: %s", body)
	}
	if cred["kind"] != "api_key" {
		t.Fatalf("credential kind = %v, want api_key (inferWith of openai)", cred["kind"])
	}
	if cred["status"] != float64(5) { // CREDENTIAL_STATE_USABLE
		t.Fatalf("credential status = %v, want 5 (USABLE)", cred["status"])
	}
	wantFP := healthSeedToken[:10] + fmt.Sprintf("…(%d)", len(healthSeedToken))
	if cred["fingerprint"] != wantFP {
		t.Fatalf("credential fingerprint = %q, want %q (TS tokenFingerprint mask)", cred["fingerprint"], wantFP)
	}
	for _, k := range []string{"expiresAt", "remainingSec", "warning", "detail", "generation"} {
		if _, ok := cred[k]; !ok {
			t.Fatalf("credential missing %q: %s", k, body)
		}
	}
	if acc["outOfCredits"] != false || acc["cooldown"] != nil || acc["snapshot"] != nil {
		t.Fatalf("account outOfCredits/cooldown/snapshot = %v/%v/%v, want false/nil/nil (nothing seeded)", acc["outOfCredits"], acc["cooldown"], acc["snapshot"])
	}
	// 无账号平台：state=no_account、enabled=false、accounts=0。
	empty, ok := upstreams["empty"].(map[string]any)
	if !ok {
		t.Fatalf("upstreams.empty missing: %s", body)
	}
	if empty["state"] != "no_account" || empty["enabled"] != false {
		t.Fatalf("empty platform state/enabled = %v/%v, want no_account/false", empty["state"], empty["enabled"])
	}
	providers, ok := m["providers"].([]any)
	if !ok || len(providers) != 2 {
		t.Fatalf("providers = %v, want both platforms listed", m["providers"])
	}
	p0, _ := providers[0].(map[string]any)
	p1, _ := providers[1].(map[string]any)
	for _, k := range []string{"id", "name", "kind", "enabled", "state", "accounts"} {
		if _, ok := p0[k]; !ok {
			t.Fatalf("providers[0] missing %q: %s", k, body)
		}
	}
	if p0["id"] != "acme" || p0["accounts"] != float64(1) || p0["enabled"] != true || p0["state"] != "ready" {
		t.Fatalf("providers[acme] = %v, want accounts 1 / enabled true / state ready", p0)
	}
	if p1["id"] != "empty" || p1["accounts"] != float64(0) || p1["enabled"] != false || p1["state"] != "no_account" {
		t.Fatalf("providers[empty] = %v, want accounts 0 / enabled false / state no_account", p1)
	}
}
