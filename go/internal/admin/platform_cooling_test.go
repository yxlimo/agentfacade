package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// platformCoolingTestStore opens a migrated store and seeds one openai-kind
// platform with enabled accounts carrying usable inference keys.
func platformCoolingTestStore(t *testing.T, platformID string, accountIDs ...string) (*service, *store.Store, context.Context) {
	t.Helper()
	st, ctx := openHealthTestStore(t)
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platformID, Label: platformID, BaseURL: "https://example.test/v1",
		Models: emptyModelsJSON(), Kind: "openai", Headers: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platformID, err)
	}
	for _, id := range accountIDs {
		platformCoolingAddAccount(t, st, ctx, platformID, id, true)
	}
	svc := NewService(Server{Providers: st})
	return svc, st, ctx
}

func platformCoolingAddAccount(t *testing.T, st *store.Store, ctx context.Context, platformID, accountID string, enabled bool) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platformID, Alias: accountID, Enabled: enabled,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
	if err := st.UpsertSecret(ctx, keySecretID(accountID, "key"), "key", `{"apiKey":"test-key"}`); err != nil {
		t.Fatalf("upsert key %s: %v", accountID, err)
	}
}

func listUpstreamByID(t *testing.T, svc *service, ctx context.Context, id string) *adminv1.Upstream {
	t.Helper()
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	for _, up := range resp.Msg.GetUpstreams() {
		if up.GetId() == id {
			return up
		}
	}
	t.Fatalf("ListUpstreams missing upstream %s", id)
	return nil
}

func TestListUpstreamsPlatformCoolingWindowOnlyExhaustion(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-window", "cool-window-a1")
	now := time.Now()
	reset5h := now.Add(5 * time.Hour).UnixMilli()
	writeQuotaSnapshotOf(t, st, "cool-window-a1", &quotaProbeRow{
		State: "ok",
		TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
			{Label: "5 小时", Kind: "interval", RemainingPercent: 0, ResetsAt: reset5h},
			{Label: "本周", Kind: "weekly", RemainingPercent: 80, ResetsAt: now.Add(7 * 24 * time.Hour).UnixMilli()},
			{Label: "本月", Kind: "monthly", RemainingPercent: 90, ResetsAt: now.Add(30 * 24 * time.Hour).UnixMilli()},
		}},
	})

	up := listUpstreamByID(t, svc, ctx, "cool-window")
	if up.GetState() != adminv1.UpstreamState_UPSTREAM_STATE_OUT_OF_CREDITS {
		t.Fatalf("state = %v, want OUT_OF_CREDITS", up.GetState())
	}
	if got := up.GetCreditsRecoverAtMs(); got != reset5h {
		t.Fatalf("creditsRecoverAtMs = %d, want 5h window resetsAt %d", got, reset5h)
	}
	if got := up.GetRecoversAtMs(); got != reset5h {
		t.Fatalf("recoversAtMs = %d, want %d", got, reset5h)
	}
	if up.GetEnabledAccounts() != 1 || up.GetExhaustedAccounts() != 1 || up.GetCoolingAccounts() != 0 {
		t.Fatalf("counts enabled/exhausted/cooling = %d/%d/%d, want 1/1/0",
			up.GetEnabledAccounts(), up.GetExhaustedAccounts(), up.GetCoolingAccounts())
	}
	if up.GetCooldownUntilMs() != 0 || up.GetCooldownReason() != "" {
		t.Fatalf("cooldown = %d/%q, want 0/empty", up.GetCooldownUntilMs(), up.GetCooldownReason())
	}
}

func TestListUpstreamsPlatformCoolingPositiveBalanceNotExhausted(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-balance", "cool-balance-a1")
	now := time.Now()
	writeQuotaSnapshotOf(t, st, "cool-balance-a1", &quotaProbeRow{
		State:   "ok",
		Balance: &balanceSummaryJSON{Available: 5, Unit: "CNY"},
		TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
			{Label: "5 小时", Kind: "interval", RemainingPercent: 0, ResetsAt: now.Add(5 * time.Hour).UnixMilli()},
		}},
	})

	up := listUpstreamByID(t, svc, ctx, "cool-balance")
	if up.GetState() != adminv1.UpstreamState_UPSTREAM_STATE_READY {
		t.Fatalf("state = %v, want READY (positive balance means not exhausted)", up.GetState())
	}
	if up.GetExhaustedAccounts() != 0 {
		t.Fatalf("exhaustedAccounts = %d, want 0", up.GetExhaustedAccounts())
	}
	if up.GetCreditsRecoverAtMs() != 0 || up.GetRecoversAtMs() != 0 {
		t.Fatalf("creditsRecoverAtMs/recoversAtMs = %d/%d, want 0/0",
			up.GetCreditsRecoverAtMs(), up.GetRecoversAtMs())
	}
}

func TestListUpstreamsPlatformCoolingCountsAndCooldown(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-mix", "cool-mix-a1", "cool-mix-a2", "cool-mix-a3")
	now := time.Now()
	exhaustedReset := now.Add(5 * time.Hour).UnixMilli()
	coolSoon := now.Add(10 * time.Minute).UnixMilli()
	disabledCool := now.Add(2 * time.Minute).UnixMilli()

	writeQuotaSnapshotOf(t, st, "cool-mix-a1", &quotaProbeRow{
		State: "ok",
		TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
			{Label: "5 小时", Kind: "interval", RemainingPercent: 0, ResetsAt: exhaustedReset},
		}},
	})
	writeQuotaSnapshotOf(t, st, "cool-mix-a2", &quotaProbeRow{
		State: "ok", Balance: &balanceSummaryJSON{Available: 9, Unit: "CNY"},
	})
	writeQuotaSnapshotOf(t, st, "cool-mix-a3", &quotaProbeRow{
		State: "ok", Balance: &balanceSummaryJSON{Available: 9, Unit: "CNY"},
	})
	// a3 is disabled: its cooldown still participates in cooldownUntilMs
	// (all accounts) but not in coolingAccounts (enabled only).
	platformCoolingSetEnabled(t, st, ctx, "cool-mix", "cool-mix-a3", false)
	for _, cd := range []store.CooldownRow{
		{ProviderID: "cool-mix-a2", UntilMs: coolSoon, Reason: "rate-limit"},
		{ProviderID: "cool-mix-a3", UntilMs: disabledCool, Reason: "quota"},
	} {
		if err := st.SetCooldown(ctx, cd); err != nil {
			t.Fatalf("set cooldown %s: %v", cd.ProviderID, err)
		}
	}

	up := listUpstreamByID(t, svc, ctx, "cool-mix")
	if up.GetEnabledAccounts() != 2 || up.GetExhaustedAccounts() != 1 || up.GetCoolingAccounts() != 1 {
		t.Fatalf("counts enabled/exhausted/cooling = %d/%d/%d, want 2/1/1",
			up.GetEnabledAccounts(), up.GetExhaustedAccounts(), up.GetCoolingAccounts())
	}
	if up.GetCooldownUntilMs() != disabledCool || up.GetCooldownReason() != "quota" {
		t.Fatalf("cooldown = %d/%q, want earliest across all accounts %d/quota",
			up.GetCooldownUntilMs(), up.GetCooldownReason(), disabledCool)
	}
	if up.GetCreditsRecoverAtMs() != exhaustedReset {
		t.Fatalf("creditsRecoverAtMs = %d, want %d", up.GetCreditsRecoverAtMs(), exhaustedReset)
	}
	// Enabled unusable accounts recover at min(enabled cooldown 10m, credits 5h).
	if got := up.GetRecoversAtMs(); got != coolSoon {
		t.Fatalf("recoversAtMs = %d, want earliest enabled recovery %d", got, coolSoon)
	}
}

func platformCoolingSetEnabled(t *testing.T, st *store.Store, ctx context.Context, platformID, accountID string, enabled bool) {
	t.Helper()
	row, found, err := st.GetProvider(ctx, accountID)
	if err != nil || !found {
		t.Fatalf("GetProvider(%s): found=%v err=%v", accountID, found, err)
	}
	row.Enabled = enabled
	if err := st.UpsertProvider(ctx, row); err != nil {
		t.Fatalf("UpsertProvider(%s): %v", accountID, err)
	}
}

func TestListUpstreamsPlatformCoolingExpiredCooldownIgnored(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-expired", "cool-expired-a1")
	writeQuotaSnapshotOf(t, st, "cool-expired-a1", &quotaProbeRow{
		State: "ok", Balance: &balanceSummaryJSON{Available: 9, Unit: "CNY"},
	})
	if err := st.SetCooldown(ctx, store.CooldownRow{
		ProviderID: "cool-expired-a1", UntilMs: time.Now().Add(-time.Minute).UnixMilli(), Reason: "rate-limit",
	}); err != nil {
		t.Fatalf("set cooldown: %v", err)
	}

	up := listUpstreamByID(t, svc, ctx, "cool-expired")
	if up.GetCoolingAccounts() != 0 {
		t.Fatalf("coolingAccounts = %d, want 0 for expired cooldown", up.GetCoolingAccounts())
	}
	if up.GetCooldownUntilMs() != 0 || up.GetCooldownReason() != "" {
		t.Fatalf("cooldown = %d/%q, want 0/empty for expired cooldown",
			up.GetCooldownUntilMs(), up.GetCooldownReason())
	}
	if up.GetRecoversAtMs() != 0 {
		t.Fatalf("recoversAtMs = %d, want 0 (account can serve now)", up.GetRecoversAtMs())
	}
	if up.GetState() != adminv1.UpstreamState_UPSTREAM_STATE_READY {
		t.Fatalf("state = %v, want READY for expired cooldown", up.GetState())
	}
}

func TestListUpstreamsPlatformCoolingUnknownRecoveryStaysZero(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-unknown", "cool-unknown-a1")
	writeQuotaSnapshotOf(t, st, "cool-unknown-a1", &quotaProbeRow{
		State: "no_quota", Message: "套餐额度已用完",
	})

	up := listUpstreamByID(t, svc, ctx, "cool-unknown")
	if up.GetState() != adminv1.UpstreamState_UPSTREAM_STATE_OUT_OF_CREDITS {
		t.Fatalf("state = %v, want OUT_OF_CREDITS", up.GetState())
	}
	if up.GetExhaustedAccounts() != 1 {
		t.Fatalf("exhaustedAccounts = %d, want 1", up.GetExhaustedAccounts())
	}
	if up.GetCreditsRecoverAtMs() != 0 || up.GetRecoversAtMs() != 0 {
		t.Fatalf("creditsRecoverAtMs/recoversAtMs = %d/%d, want 0/0 when unknown",
			up.GetCreditsRecoverAtMs(), up.GetRecoversAtMs())
	}
}

func TestListUpstreamsPlatformCoolingProbeRecoverWinsAndWindowUsesLatest(t *testing.T) {
	svc, st, ctx := platformCoolingTestStore(t, "cool-priority", "cool-priority-a1", "cool-priority-a2")
	now := time.Now()
	t1 := now.Add(1 * time.Hour).UnixMilli()
	t2 := now.Add(2 * time.Hour).UnixMilli()
	t3 := now.Add(3 * time.Hour).UnixMilli()

	// a1: two spent windows; the latest resetsAt is the recovery moment.
	writeQuotaSnapshotOf(t, st, "cool-priority-a1", &quotaProbeRow{
		State: "ok",
		TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
			{Kind: "interval", RemainingPercent: 0, ResetsAt: t1},
			{Kind: "weekly", RemainingPercent: 0, ResetsAt: t3},
		}},
	})
	// a2: plugin recoverAt wins over its own later window.
	writeQuotaSnapshotOf(t, st, "cool-priority-a2", &quotaProbeRow{
		State: "ok", RecoverAtMs: t2,
		TokenPlan: &tokenPlanJSON{Windows: []tokenPlanWindowJSON{
			{Kind: "interval", RemainingPercent: 0, ResetsAt: t3 + 1000},
		}},
	})

	up := listUpstreamByID(t, svc, ctx, "cool-priority")
	if up.GetExhaustedAccounts() != 2 {
		t.Fatalf("exhaustedAccounts = %d, want 2", up.GetExhaustedAccounts())
	}
	if got := up.GetCreditsRecoverAtMs(); got != t2 {
		t.Fatalf("creditsRecoverAtMs = %d, want earliest exhausted recovery %d", got, t2)
	}
	if got := up.GetRecoversAtMs(); got != t2 {
		t.Fatalf("recoversAtMs = %d, want %d", got, t2)
	}
}
