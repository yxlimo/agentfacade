package admin

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// setupModelsStore opens a migrated store with one plat-1 platform and one
// enabled account carrying a live session secret (HasCred true through the
// real credential face).
func setupModelsStore(t *testing.T) *store.Store {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "plat-1", Label: "Platform", Kind: "openai",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-1", Platform: "plat-1", Alias: "acct-1", Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:acct-1:key", "key", `{"apiKey":"t"}`); err != nil {
		t.Fatalf("upsert session secret: %v", err)
	}
	return st
}

// writeQuotaSnapshotOf writes one account's probe conclusion straight into
// the cache row (the sweeper's write path is covered by quota_refresh tests).
func writeQuotaSnapshotOf(t *testing.T, st *store.Store, accountID string, probe *quotaProbeRow) {
	t.Helper()
	data, err := json.Marshal(probe)
	if err != nil {
		t.Fatalf("marshal probe: %v", err)
	}
	if err := st.SetCache(context.Background(), "quota:"+accountID, string(data)); err != nil {
		t.Fatalf("set cache: %v", err)
	}
}

// TestAvailabilityOutOfCreditsFromSnapshot is design §3.3's Go landing: an
// account whose quota snapshot says no_quota makes its platform not usable
// (targetBlocker 不为 usable) without unpublishing the model.
func TestAvailabilityOutOfCreditsFromSnapshot(t *testing.T) {
	st := setupModelsStore(t)
	ctx := context.Background()
	svc := &service{deps: Server{Token: "test", Providers: st}}

	writeQuotaSnapshotOf(t, st, "acct-1", &quotaProbeRow{State: "no_quota", Message: "套餐额度已用完"})

	availOf, err := svc.availabilityResolver(ctx, st)
	if err != nil {
		t.Fatalf("availabilityResolver: %v", err)
	}
	g := availOf("plat-1")
	if !g.Exists || !g.HasEnabled || !g.HasCred {
		t.Fatalf("平台面应齐（存在/启用/有凭据）：%+v", g)
	}
	if !g.OutOfCredits {
		t.Fatal("快照 state=no_quota 应把平台判成额度用尽（OutOfCredits）")
	}
	if g.usable() {
		t.Fatal("额度用尽的平台不该 usable")
	}
	row := store.AggregateTargetRow{Group: "plat-1", UpstreamModel: "glm-5.3", Enabled: true}
	if b := targetBlockerOf(row, g); b != adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED {
		t.Fatalf("额度用尽不摘模型（TS targetBlocker 语义），应 UNSPECIFIED，实 %v", b)
	}
}

// TestAvailabilityHealthySnapshotStaysUsable: a healthy snapshot keeps the
// platform usable (the judgement must not fire on ok probes).
func TestAvailabilityHealthySnapshotStaysUsable(t *testing.T) {
	st := setupModelsStore(t)
	ctx := context.Background()
	svc := &service{deps: Server{Token: "test", Providers: st}}

	writeQuotaSnapshotOf(t, st, "acct-1", &quotaProbeRow{
		State:   "ok",
		Balance: &balanceSummaryJSON{Available: 100, Unit: "credits"},
	})

	availOf, err := svc.availabilityResolver(ctx, st)
	if err != nil {
		t.Fatalf("availabilityResolver: %v", err)
	}
	g := availOf("plat-1")
	if g.OutOfCredits {
		t.Fatal("ok 快照不该判用尽")
	}
	if !g.usable() {
		t.Fatal("ok 快照的平台应 usable")
	}
}

// TestPublishedTargetBlockerOutOfCredits: the published target of an
// out-of-credits platform is blocked with the OUT_OF_CREDITS blocker (the
// TargetBlocker enum slot), while the model itself stays published.
func TestPublishedTargetBlockerOutOfCredits(t *testing.T) {
	svc := &service{}
	availOf := func(string) groupAvailability {
		return groupAvailability{
			Exists: true, HasEnabled: true, HasCred: true, OutOfCredits: true,
			Rows: []store.ProviderRow{{ID: "acct-1", Enabled: true}},
		}
	}
	m := store.AggregateModelRow{
		ID: "m1", DisplayName: "m1", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{{Group: "plat-1", UpstreamModel: "glm-5.3", Enabled: true}},
	}
	out := svc.publishedToProto(context.Background(), nil, m, nil, nil, availOf, nil)
	if !out.Published {
		t.Fatal("额度用尽不摘模型：模型仍应公布")
	}
	pt := out.Targets[0]
	if !pt.Blocked {
		t.Fatal("额度用尽的平台的每个目标应 blocked")
	}
	if pt.Blocker != adminv1.TargetBlocker_TARGET_BLOCKER_OUT_OF_CREDITS {
		t.Fatalf("blocker 应为 OUT_OF_CREDITS，实 %v", pt.Blocker)
	}
}

// TestQuotaExhaustedJudgement is design §3.3's judgement table, one row per
// branch: state conclusions, tokenPlan-bottomed-without-balance, empty
// balance, and the don't-know states.
func TestQuotaExhaustedJudgement(t *testing.T) {
	now := time.Now().UnixMilli()
	future := now + 3600_000
	cases := []struct {
		name  string
		probe *quotaProbeRow
		want  bool
	}{
		{"nil probe", nil, false},
		{"unknown 不判用尽", &quotaProbeRow{State: "unknown"}, false},
		{"missing 不判用尽", &quotaProbeRow{State: "missing"}, false},
		{"ok 不判用尽", &quotaProbeRow{State: "ok"}, false},
		{"no_quota 判用尽", &quotaProbeRow{State: "no_quota"}, true},
		{"blocked 判用尽", &quotaProbeRow{State: "blocked"}, true},
		{"空桶 balance 判用尽", &quotaProbeRow{
			State: "ok", Balance: &balanceSummaryJSON{Available: 0, Unit: "token"},
		}, true},
		{"tokenPlan 全窗 0 且无 balance 判用尽", &quotaProbeRow{
			State: "ok",
			TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Label: "5h", Kind: "interval", RemainingPercent: 0, ResetsAt: future},
				{Label: "周", Kind: "weekly", RemainingPercent: 0, ResetsAt: future},
			}},
		}, true},
		{"tokenPlan 任一窗见底且无 balance 判用尽", &quotaProbeRow{
			State: "ok",
			TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Label: "5 小时", Kind: "interval", RemainingPercent: 0, ResetsAt: future},
				{Label: "本周", Kind: "weekly", RemainingPercent: 80, ResetsAt: future},
				{Label: "本月", Kind: "monthly", RemainingPercent: 90, ResetsAt: future},
			}},
		}, true},
		{"tokenPlan 有窗剩额度不判用尽", &quotaProbeRow{
			State: "ok",
			TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Label: "5h", Kind: "interval", RemainingPercent: 40, ResetsAt: future},
			}},
		}, false},
		{"tokenPlan 见底但 balance 正数不判用尽", &quotaProbeRow{
			State:   "ok",
			Balance: &balanceSummaryJSON{Available: 5, Unit: "CNY"},
			TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Label: "5h", Kind: "interval", RemainingPercent: 0, ResetsAt: future},
			}},
		}, false},
	}
	for _, c := range cases {
		if got := quotaExhausted(c.probe); got != c.want {
			t.Errorf("%s: quotaExhausted=%v want %v", c.name, got, c.want)
		}
	}
}

// TestAccountRecoveryAtMsThreeLevels is design §3.3's recovery moment:
// plugin moment first, then exhausted-window estimate, then cooldown, else 0.
func TestAccountRecoveryAtMsThreeLevels(t *testing.T) {
	now := time.Now().UnixMilli()
	future := now + 7200_000
	later := now + 10800_000
	cases := []struct {
		name      string
		probe     *quotaProbeRow
		cooldowns map[string]store.CooldownRow
		want      int64
	}{
		{
			"插件给的三态时刻优先",
			&quotaProbeRow{RecoverAtMs: future},
			nil,
			future,
		},
		{
			"插件时刻已过时不采用",
			&quotaProbeRow{RecoverAtMs: now - 1000},
			map[string]store.CooldownRow{"acct-1": {UntilMs: later}},
			later,
		},
		{
			"见底窗 resetsAt 取最晚",
			&quotaProbeRow{TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Kind: "interval", RemainingPercent: 0, ResetsAt: future},
				{Kind: "weekly", RemainingPercent: 0, ResetsAt: later},
			}}},
			nil,
			later,
		},
		{
			"还有额度的窗不是恢复时刻",
			&quotaProbeRow{TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
				{Kind: "interval", RemainingPercent: 50, ResetsAt: future},
			}}},
			nil,
			0,
		},
		{
			"冷却表兜底",
			&quotaProbeRow{State: "ok"},
			map[string]store.CooldownRow{"acct-1": {UntilMs: later}},
			later,
		},
		{
			"冷却已过时不采用",
			&quotaProbeRow{State: "ok"},
			map[string]store.CooldownRow{"acct-1": {UntilMs: now - 1000}},
			0,
		},
		{
			"三级都没有 → 0",
			&quotaProbeRow{State: "ok"},
			nil,
			0,
		},
	}
	for _, c := range cases {
		if got := accountRecoveryAtMs("acct-1", c.probe, c.cooldowns, now); got != c.want {
			t.Errorf("%s: accountRecoveryAtMs=%d want %d", c.name, got, c.want)
		}
	}
}

// TestPluginCatalogModelsBillingWiring is design §3.4: the plugin models()
// hook's billing/credits cells reach the catalog (plugin output wins over
// traits; traits fallback stays for open platforms).
func TestPluginCatalogModelsBillingWiring(t *testing.T) {
	svc := &service{deps: Server{Token: "test"}}
	raw := json.RawMessage(`[
		{"id":"m1","displayName":"M1","billing":{"mode":"token","currency":"CNY","inputPerMillion":1.5,"cacheRetentionPerMillion":0.75,"credits":0.5,"multipliers":[0.5]},"credits":0.5},
		{"id":"m2","displayName":"M2"}
	]`)
	// The catalog face calls the plugin hook through deps.Plugins; a nil
	// caller means no hook — exercise the unmarshal shape through the
	// reply the hook returns by standing in for the caller.
	caller := &fakeModelsPlugins{reply: raw}
	svc.deps.Plugins = caller
	row := store.ProviderRow{ID: "acct-1", Platform: "plat-1", Kind: "plat-1"}
	models := svc.pluginCatalogModels(context.Background(), "plat-1", row)
	if len(models) != 2 {
		t.Fatalf("应解析出两个模型：%+v", models)
	}
	m1 := models[0]
	if m1.Billing == nil || m1.Billing.Mode != "token" || m1.Billing.Currency != "CNY" {
		t.Fatalf("billing 格没接上：%+v", m1.Billing)
	}
	if m1.Billing.InputPerMillion == nil || *m1.Billing.InputPerMillion != 1.5 {
		t.Fatalf("inputPerMillion 没接上：%+v", m1.Billing.InputPerMillion)
	}
	if m1.Billing.CacheRetentionPerMillion == nil || *m1.Billing.CacheRetentionPerMillion != 0.75 {
		t.Fatalf("cacheRetentionPerMillion 没接上：%+v", m1.Billing.CacheRetentionPerMillion)
	}
	if m1.Billing.Credits == nil || *m1.Billing.Credits != 0.5 {
		t.Fatalf("billing.credits 倍率没接上：%+v", m1.Billing.Credits)
	}
	if len(m1.Billing.Multipliers) != 1 || m1.Billing.Multipliers[0] != 0.5 {
		t.Fatalf("multipliers 没接上：%+v", m1.Billing.Multipliers)
	}
	if m1.Credits == nil || *m1.Credits != 0.5 {
		t.Fatalf("credits 倍率格没接上：%+v", m1.Credits)
	}
	if models[1].Billing != nil || models[1].Credits != nil {
		t.Fatalf("没给的模型不该有 billing/credits：%+v", models[1])
	}
}

// fakeModelsPlugins stands in for the plugin host on the models hook.
type fakeModelsPlugins struct {
	reply json.RawMessage
}

func (f *fakeModelsPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{ID: "plat-1", Platforms: []pluginrt.PlatformEntry{{Kind: "plat-1"}}},
		State:    pluginrt.StateActive,
	}}
}

func (f *fakeModelsPlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	return []pluginrt.Capability{pluginrt.CapModels}
}

func (f *fakeModelsPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}

func (f *fakeModelsPlugins) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return nil
}

func (f *fakeModelsPlugins) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	return f.reply, nil
}
