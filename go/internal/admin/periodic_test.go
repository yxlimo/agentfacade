package admin

// periodic_test.go — periodic 五步定时面验收（补齐单）：
// ① 签到步：假 benefits 插件计数 → 手动触发一跳后计数 ≥1、间隔内二跳不重复跑；
// ② 钉号：两账号余额到期序不同 → 扫描步后 pinned 指向最先到期者；选路读面命中
//    （pinned 第一名排在 expiry key 最小者之前）；
// ③ 冷却清扫：种过期行 → 一步后行被删、未过期行留；
// ④ 令牌主动刷新步：临期会话触发 refreshSession 钩子、未临期不触发；
// ⑤ 领取步：zcode 假插件 jobs.run 计数 → 一跳后 ≥1、间隔内二跳不重复（接口面）。
//
// 节奏面用小间隔（秒级）+ 手动 tick，真实生产间隔由 StartPeriodic 的默认常量
// 给出（60s tick / 签到 1h / 领取 30min / 扫描冷却 5min），测试只验 due/done 结构。

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// fakePeriodicPlugins is a deterministic plugin face for the periodic
// steps: it counts hook calls per hook name and answers the shapes the
// steps parse. Manifest.Kind is what runOneBenefit / refresh dispatch
// match on (kindWordOfRow), so each fake plugin carries its kind.
type fakePeriodicPlugins struct {
	kind   string
	counts map[string]int
	// sessionExpiresAtMs, when non-zero, is what the fake builds into
	// refreshSession's answer (the session shape the plugin returns).
	refreshAnswer string
}

func newFakePeriodicPlugins(kind string) *fakePeriodicPlugins {
	return &fakePeriodicPlugins{kind: kind, counts: map[string]int{}}
}

func (f *fakePeriodicPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{ID: f.kind, Platforms: []pluginrt.PlatformEntry{{Kind: f.kind}}},
		State:    pluginrt.StateActive,
	}}
}
func (f *fakePeriodicPlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	if id == "minimax" || id == "qoder" || id == "workbuddy" {
		return []pluginrt.Capability{pluginrt.CapBenefits}
	}
	return nil
}
func (f *fakePeriodicPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}
func (f *fakePeriodicPlugins) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return nil
}
func (f *fakePeriodicPlugins) HasHook(pluginID, hook string) bool { return true }

func (f *fakePeriodicPlugins) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	f.counts[hook]++
	switch hook {
	case "benefits":
		return json.RawMessage(fmt.Sprintf(
			`{"upstream":%q,"ok":true,"credits":3,"report":["签到成功 +3"],"at":%q,"signedIn":true}`,
			accountID, time.Now().UTC().Format(time.RFC3339))), nil
	case "refreshSession":
		if f.refreshAnswer != "" {
			return json.RawMessage(f.refreshAnswer), nil
		}
		return json.RawMessage(`{"accessToken":"new-access","refreshToken":"new-refresh","expiresAtMs":9999999999999,"generation":2}`), nil
	case "jobs.run":
		return json.RawMessage(`null`), nil
	}
	return json.RawMessage(`{}`), nil
}

func (f *fakePeriodicPlugins) count(hook string) int { return f.counts[hook] }

// setupPeriodicService builds a service over a temp store with the fake
// plugin face. It returns the store too: tests seed providers, cache
// quota rows, secrets, and cooldown rows through the real store API.
func setupPeriodicService(t *testing.T, fake *fakePeriodicPlugins) (*service, *store.Store) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}
	return svc, st
}

func addProvider(t *testing.T, st *store.Store, id, platform, kind string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: id, Platform: platform, Kind: kind, Alias: id, Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
}

// setQuotaSnapshot writes one account's quota:<accountId> cache row the
// way the quota sweeper does (balance with one expiring lot).
func setQuotaSnapshot(t *testing.T, st *store.Store, accountID string, earliestExpiry int64) {
	t.Helper()
	row := quotaProbeRow{
		State: "ok",
		Balance: &balanceSummaryJSON{
			Available: 10, Total: 100, Unit: "credits",
			Lots: []balanceLotJSON{{ID: "l1", Remaining: 10, ExpiresAt: earliestExpiry}},
		},
	}
	data, err := json.Marshal(row)
	if err != nil {
		t.Fatalf("marshal quota row: %v", err)
	}
	if err := st.SetCache(context.Background(), "quota:"+accountID, string(data)); err != nil {
		t.Fatalf("set cache: %v", err)
	}
}

func setSessionSecret(t *testing.T, st *store.Store, accountID string, expiresAtMs int64) {
	t.Helper()
	data := fmt.Sprintf(
		`{"accessToken":"old-access","refreshToken":"old-refresh","expiresAtMs":%d}`,
		expiresAtMs)
	if err := st.SetSecret(context.Background(), sessionSecretID(accountID), "session", data); err != nil {
		t.Fatalf("set session secret: %v", err)
	}
}

func TestPeriodicBenefitsStepRunsOncePerInterval(t *testing.T) {
	fake := newFakePeriodicPlugins("minimax")
	svc, st := setupPeriodicService(t, fake)
	// minimax is a benefits-bearing kind (benefitKinds).
	addProvider(t, st, "acct-b1", "minimax", "minimax")

	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	ctx := context.Background()

	// 第一跳：签到步该跑（假插件计数 ≥1）。
	p.tick(ctx)
	if got := fake.count("benefits"); got < 1 {
		t.Fatalf("第一跳后 benefits 钩子没被调用（count=%d）", got)
	}
	afterFirst := fake.count("benefits")

	// 间隔内第二跳：不重复跑。
	p.tick(ctx)
	if got := fake.count("benefits"); got != afterFirst {
		t.Fatalf("间隔内第二跳不该重复签到：first=%d second=%d", afterFirst, got)
	}

	// lastRun 落面：GetBenefitStatus 应报出第一跳的签到结果（svc 的
	// benefits runOnce 等价面被定时步调用过）。
	resp, err := svc.GetBenefitStatus(ctx, connect.NewRequest(&adminv1.GetBenefitStatusRequest{}))
	if err != nil {
		t.Fatalf("GetBenefitStatus: %v", err)
	}
	if len(resp.Msg.GetBenefits()) == 0 {
		t.Fatal("签到步跑完后 GetBenefitStatus 空——runOnce 等价面没落 lastRun")
	}
}

// TestPeriodicRefreshStepCallsHookOnlyNearExpiry covers step 1: a
// session inside its kind's refresh buffer triggers the plugin's
// refreshSession hook; a session far from expiry does not.
func TestPeriodicRefreshStepCallsHookOnlyNearExpiry(t *testing.T) {
	fake := newFakePeriodicPlugins("qoder")
	svc, st := setupPeriodicService(t, fake)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	// 临期：expiresAtMs 在 1 小时后（qoder buffer 默认 24h —— 临期）。
	addProvider(t, st, "acct-near", "qoder", "qoder")
	setSessionSecret(t, st, "acct-near", now+int64(time.Hour/time.Millisecond))
	// 未临期：expiresAtMs 在 100 天后（远超 24h buffer）。
	addProvider(t, st, "acct-far", "qoder", "qoder")
	setSessionSecret(t, st, "acct-far", now+int64(100*24*time.Hour/time.Millisecond))

	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	before := fake.count("refreshSession")
	p.tick(ctx)
	called := fake.count("refreshSession") - before
	if called != 1 {
		t.Fatalf("一跳应只对临期账号触发 refreshSession（临期 1 个、远期 0 个），实触发 %d 次", called)
	}
	// Which account was refreshed: the counting fake records per hook
	// only; the near-expiry gate is proven by the far account's secret
	// still being the one we seeded (untouched), while the near one was
	// replaced by the hook's answer.
	near, found, err := st.GetSecret(ctx, sessionSecretID("acct-near"))
	if err != nil || !found {
		t.Fatalf("near 会话读不到：found=%v err=%v", found, err)
	}
	if !strings.Contains(near.Data, "new-access") {
		t.Fatalf("临期账号的会话应被 refreshSession 钩子的答复替换，实 %q", near.Data)
	}
	far, found, err := st.GetSecret(ctx, sessionSecretID("acct-far"))
	if err != nil || !found {
		t.Fatalf("far 会话读不到：found=%v err=%v", found, err)
	}
	if strings.Contains(far.Data, "new-access") {
		t.Fatalf("未临期账号的会话不该被换，实 %q", far.Data)
	}
}

// TestPeriodicRefreshStepCoversMultiPlatformKinds pins that plugin
// kinds introduced by multi-platform manifests (qoder-cn, workbuddy-ai)
// inherit their plugin family's refresh buffer and refreshSession hook.
func TestPeriodicRefreshStepCoversMultiPlatformKinds(t *testing.T) {
	for _, kind := range []string{"qoder-cn", "workbuddy-ai"} {
		t.Run(kind, func(t *testing.T) {
			fake := newFakePeriodicPlugins(kind)
			svc, st := setupPeriodicService(t, fake)
			ctx := context.Background()
			now := time.Now().UnixMilli()
			addProvider(t, st, "acct-"+kind, kind, kind)
			setSessionSecret(t, st, "acct-"+kind, now+int64(time.Hour/time.Millisecond))
			p := newPeriodicRunner(svc, periodicOptions{
				benefitsInterval: time.Hour,
				claimInterval:    time.Hour,
				scanInterval:     time.Hour,
				cooldownInterval: time.Hour,
			})
			p.tick(ctx)
			if got := fake.count("refreshSession"); got != 1 {
				t.Fatalf("%s 临期账号应触发 refreshSession 一次，实 %d 次", kind, got)
			}
			sec, found, err := st.GetSecret(ctx, sessionSecretID("acct-"+kind))
			if err != nil || !found || !strings.Contains(sec.Data, "new-access") {
				t.Fatalf("%s 会话应被刷新答复替换，found=%v err=%v data=%q", kind, found, err, sec.Data)
			}
		})
	}
}

func TestPeriodicRefreshBufferEnvInheritedByMultiPlatformKinds(t *testing.T) {
	cases := []struct {
		kind, env string
	}{
		{kind: "qoder-cn", env: "QODER_REFRESH_BUFFER_MS"},
		{kind: "workbuddy-ai", env: "WORKBUDDY_REFRESH_BUFFER_MS"},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			t.Setenv(tc.env, "7200000") // 2h
			fake := newFakePeriodicPlugins(tc.kind)
			svc, st := setupPeriodicService(t, fake)
			ctx := context.Background()
			now := time.Now().UnixMilli()
			addProvider(t, st, "acct-"+tc.kind, tc.kind, tc.kind)
			// 3h left: outside the 2h family buffer, inside the 24h default.
			setSessionSecret(t, st, "acct-"+tc.kind, now+int64(3*time.Hour/time.Millisecond))
			p := newPeriodicRunner(svc, periodicOptions{
				benefitsInterval: time.Hour,
				claimInterval:    time.Hour,
				scanInterval:     time.Hour,
				cooldownInterval: time.Hour,
			})
			p.tick(ctx)
			if got := fake.count("refreshSession"); got != 0 {
				t.Fatalf("%s 应继承 %s=2h，3h 未临期不应刷新，实刷新 %d 次", tc.kind, tc.env, got)
			}
		})
	}
}

type multiKindJobPlugins struct {
	calls map[string]int
}

func (f *multiKindJobPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{
			ID: "multijob",
			Platforms: []pluginrt.PlatformEntry{
				{Kind: "multijob-a"},
				{Kind: "multijob-b"},
			},
		},
		State: pluginrt.StateActive,
	}}
}
func (f *multiKindJobPlugins) CapabilitiesOf(string) []pluginrt.Capability { return nil }
func (f *multiKindJobPlugins) PluginStateOf(string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}
func (f *multiKindJobPlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }
func (f *multiKindJobPlugins) HasHook(pluginID, hook string) bool {
	return pluginID == "multijob" && hook == "jobs"
}
func (f *multiKindJobPlugins) CallForAccount(_ context.Context, pluginID, accountID, hook string, _ any) (json.RawMessage, error) {
	if pluginID == "multijob" && hook == "jobs.run" {
		f.calls[accountID]++
	}
	return json.RawMessage(`null`), nil
}

func TestPeriodicClaimStepCoversEveryPlatformOfMultiPlatformPlugin(t *testing.T) {
	fake := &multiKindJobPlugins{calls: map[string]int{}}
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "multijob-a", Label: "A", Kind: "multijob-a", PluginID: "multijob",
		PluginIDs: []string{"multijob"}, Enabled: true, Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform a: %v", err)
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "multijob-b", Label: "B", Kind: "multijob-b", PluginID: "multijob",
		PluginIDs: []string{"multijob"}, Enabled: true, Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform b: %v", err)
	}
	addProvider(t, st, "acct-a", "multijob-a", "multijob-a")
	addProvider(t, st, "acct-b", "multijob-b", "multijob-b")
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}
	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	p.tick(ctx)
	if fake.calls["acct-a"] != 1 || fake.calls["acct-b"] != 1 {
		t.Fatalf("多平台插件两个平台行的账号都应跑 jobs.run，实 %v", fake.calls)
	}
}

// TestPeriodicPinStepPinsEarliestExpiring covers step 4's pin half:
// two accounts with different balance expiries; after a scan tick the
// pin points at the earliest-expiring one, and the routing read face
// (balanceOrderOf) puts the pinned account first even when its expiry
// key is larger than another candidate's.
func TestPeriodicPinStepPinsEarliestExpiring(t *testing.T) {
	fake := newFakePeriodicPlugins("tokenrhythm")
	svc, st := setupPeriodicService(t, fake)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	addProvider(t, st, "acct-late", "tokenrhythm", "tokenrhythm")
	addProvider(t, st, "acct-early", "tokenrhythm", "tokenrhythm")
	if err := st.SetPlatformPolicy(ctx, "tokenrhythm", "expiry_first"); err != nil {
		t.Fatalf("set policy: %v", err)
	}
	setQuotaSnapshot(t, st, "acct-late", now+int64(30*24*time.Hour/time.Millisecond))
	setQuotaSnapshot(t, st, "acct-early", now+int64(24*time.Hour/time.Millisecond))

	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	p.tick(ctx)

	got := p.pinnedAccountOf(ctx, "tokenrhythm")
	if got != "acct-early" {
		t.Fatalf("扫描步后 pinned 应指向最先到期者 acct-early，实 %q", got)
	}

	// 选路读面命中：balanceOrderOf 以 pinned 在名单里时排第一——把两
	// 账号的快照对调（late 现在先到期），pinned 仍是 early 时，次序
	// 应是 [early, late]（钉住优先于到期序，TS orderByBalance 第 1 条）。
	setQuotaSnapshot(t, st, "acct-late", now+int64(time.Hour/time.Millisecond))
	setQuotaSnapshot(t, st, "acct-early", now+int64(90*24*time.Hour/time.Millisecond))
	ordered := p.balanceOrderOf(ctx, "tokenrhythm", []string{"acct-late", "acct-early"})
	if len(ordered) != 2 || ordered[0] != "acct-early" {
		t.Fatalf("选路读面应把 pinned 的 acct-early 排第一，实 %v", ordered)
	}
}

// TestPeriodicCooldownSweepDeletesExpiredRows covers step 5's sweep:
// seed one expired cooldown row and one live row through the store,
// run one tick (cooldown due), the expired row is gone and the live
// row stays.
func TestPeriodicCooldownSweepDeletesExpiredRows(t *testing.T) {
	fake := newFakePeriodicPlugins("minimax")
	svc, st := setupPeriodicService(t, fake)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	addProvider(t, st, "acct-cool-expired", "minimax", "minimax")
	addProvider(t, st, "acct-cool-live", "minimax", "minimax")
	if err := st.SetCooldown(ctx, store.CooldownRow{
		ProviderID: "acct-cool-expired", UntilMs: now - 1000, Reason: "expired", UpdatedAt: time.UnixMilli(now),
	}); err != nil {
		t.Fatalf("set expired cooldown: %v", err)
	}
	if err := st.SetCooldown(ctx, store.CooldownRow{
		ProviderID: "acct-cool-live", UntilMs: now + int64(time.Hour/time.Millisecond), Reason: "live", UpdatedAt: time.UnixMilli(now),
	}); err != nil {
		t.Fatalf("set live cooldown: %v", err)
	}

	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	p.tick(ctx)

	cooldowns, err := st.Cooldowns(ctx)
	if err != nil {
		t.Fatalf("list cooldowns: %v", err)
	}
	if _, ok := cooldowns["acct-cool-expired"]; ok {
		t.Fatal("过期冷却行一步后应被删")
	}
	if _, ok := cooldowns["acct-cool-live"]; !ok {
		t.Fatal("未过期冷却行一步后应留着")
	}
}

// TestPeriodicClaimStepRunsPluginJobOncePerInterval covers step 3's
// interface face: the zcode plugin declares jobs on its module; the
// periodic runner calls jobs.run through the host face and the
// interval gate keeps a second in-interval tick from re-running.
func TestPeriodicClaimStepRunsPluginJobOncePerInterval(t *testing.T) {
	fake := newFakePeriodicPlugins("zcode")
	svc, st := setupPeriodicService(t, fake)
	addProvider(t, st, "acct-z1", "zcode", "zcode")

	p := newPeriodicRunner(svc, periodicOptions{
		benefitsInterval: time.Hour,
		claimInterval:    time.Hour,
		scanInterval:     time.Hour,
		cooldownInterval: time.Hour,
	})
	ctx := context.Background()

	p.tick(ctx)
	if got := fake.count("jobs.run"); got < 1 {
		t.Fatalf("第一跳后领取 jobs.run 没被调用（count=%d）", got)
	}
	afterFirst := fake.count("jobs.run")
	p.tick(ctx)
	if got := fake.count("jobs.run"); got != afterFirst {
		t.Fatalf("间隔内第二跳不该重复跑领取：first=%d second=%d", afterFirst, got)
	}
}
