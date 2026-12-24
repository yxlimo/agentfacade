package admin

// plugin_checkin_test.go — 插件签到开关的验收面（problem.md：签到移到插件页、
// 有签到功能的插件要有是否开启签到的选项）：
// ① ListPlugins 的 checkin_enabled 缺省 true；
// ② SetPluginCheckinEnabled(false) 持久化到 config 表 PLUGIN_CHECKIN:<id>，
//    ListPlugins 变 false，换一个 service（同一份库，模拟重启）仍 false；
// ③ 未知插件 / 无 BENEFITS 能力的插件被拒且不写库；
// ④ runBenefitsRound 跳过被关签到的插件名下账号，另一个 benefits 插件照跑。

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func openCheckinTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return st
}

// seedBenefitsPluginTable 开库 + 合成 Host（含两个 BENEFITS 插件）+ 三个插件
// 登记行（两个 benefits、一个只导出 forward）。插件开关只认已登记插件。
func seedBenefitsPluginTable(t *testing.T) (*service, *pluginrt.Host, *store.Store) {
	t.Helper()
	st := openCheckinTestStore(t)
	host := syntheticPluginLister(t)
	ctx := context.Background()
	now := time.Now()
	for _, id := range []string{"synth-benefits", "synth-benefits2", "synth-fwd"} {
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: id, Source: "dir:" + id, State: "off", Manifest: "{}", UpdatedAt: now,
		}); err != nil {
			t.Fatalf("upsert plugin %s: %v", id, err)
		}
	}
	return NewService(Server{Token: "test", Providers: st, Plugins: host}), host, st
}

// TestPluginCheckinDefaultsTrueAndPersists covers ①②: 缺省为 true；关掉之后
// ListPlugins 读到 false，重新组装的 service（同一份库）仍读到 false；
// 再打开又回到 true。
func TestPluginCheckinDefaultsTrueAndPersists(t *testing.T) {
	svc, host, st := seedBenefitsPluginTable(t)
	ctx := context.Background()

	for _, p := range listPlugins(t, svc) {
		if !p.GetCheckinEnabled() {
			t.Fatalf("插件 %s 冷启动 checkin_enabled 应缺省为 true", p.GetId())
		}
	}

	off, err := svc.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{
		PluginId: "synth-benefits", Enabled: false,
	}))
	if err != nil {
		t.Fatalf("SetPluginCheckinEnabled(false): %v", err)
	}
	if !off.Msg.GetOk() {
		t.Fatalf("关签到应 ok，message=%q", off.Msg.GetMessage())
	}
	if off.Msg.GetPlugin() == nil || off.Msg.GetPlugin().GetCheckinEnabled() {
		t.Fatalf("答复里的 plugin 应已带 checkin_enabled=false，实 %+v", off.Msg.GetPlugin())
	}

	// 持久值以明确键落在 config 表（PLUGIN_CHECKIN:<pluginID>）。
	raw, found, err := st.GetConfigValue(ctx, "PLUGIN_CHECKIN:synth-benefits")
	if err != nil || !found || raw != "false" {
		t.Fatalf("config 行 PLUGIN_CHECKIN:synth-benefits 应为 false，实 found=%v raw=%q err=%v", found, raw, err)
	}

	got := pluginByID(listPlugins(t, svc), "synth-benefits")
	if got == nil || got.GetCheckinEnabled() {
		t.Fatalf("关掉后 ListPlugins 的 synth-benefits 应为 false，实 %+v", got)
	}
	// 别的插件不受影响。
	if other := pluginByID(listPlugins(t, svc), "synth-fwd"); other == nil || !other.GetCheckinEnabled() {
		t.Fatalf("synth-fwd 的签到开关不该被改，实 %+v", other)
	}

	// 重启等价面：新 service 只拿到同一份库与同一个 Host。
	svc2 := NewService(Server{Token: "test", Providers: st, Plugins: host})
	restarted := pluginByID(listPlugins(t, svc2), "synth-benefits")
	if restarted == nil || restarted.GetCheckinEnabled() {
		t.Fatalf("重启后 synth-benefits 的签到开关应仍为 false，实 %+v", restarted)
	}

	on, err := svc2.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{
		PluginId: "synth-benefits", Enabled: true,
	}))
	if err != nil || !on.Msg.GetOk() {
		t.Fatalf("重新打开签到应 ok: err=%v msg=%q", err, on.Msg.GetMessage())
	}
	if raw, _, _ := st.GetConfigValue(ctx, "PLUGIN_CHECKIN:synth-benefits"); raw != "true" {
		t.Fatalf("重新打开后 config 行应为 true，实 %q", raw)
	}
	if p := pluginByID(listPlugins(t, svc), "synth-benefits"); p == nil || !p.GetCheckinEnabled() {
		t.Fatalf("重新打开后 ListPlugins 应为 true，实 %+v", p)
	}
}

// TestPluginCheckinRejectsUnknownAndNonBenefits covers ③: 未知 plugin_id 与
// 无 BENEFITS 能力的插件都 ok=false，且不写 config 行。
func TestPluginCheckinRejectsUnknownAndNonBenefits(t *testing.T) {
	svc, _, st := seedBenefitsPluginTable(t)
	ctx := context.Background()

	resp, err := svc.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{
		PluginId: "no-such-plugin", Enabled: false,
	}))
	if err != nil {
		t.Fatalf("未知插件不该返回错误，应是 ok=false: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatalf("未知插件应 ok=false，实 %+v", resp.Msg)
	}
	if _, found, err := st.GetConfigValue(ctx, "PLUGIN_CHECKIN:no-such-plugin"); err != nil || found {
		t.Fatalf("未知插件不该写库：found=%v err=%v", found, err)
	}

	// synth-fwd 只有 FORWARD 能力（导出 forward），签到开关不适用。
	resp, err = svc.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{
		PluginId: "synth-fwd", Enabled: false,
	}))
	if err != nil {
		t.Fatalf("无 BENEFITS 插件不该返回错误，应是 ok=false: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatalf("无 BENEFITS 能力的插件应 ok=false，实 %+v", resp.Msg)
	}
	if _, found, err := st.GetConfigValue(ctx, "PLUGIN_CHECKIN:synth-fwd"); err != nil || found {
		t.Fatalf("无 BENEFITS 插件不该写库：found=%v err=%v", found, err)
	}

	// 空 id 同样拒绝。
	resp, err = svc.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{}))
	if err != nil || resp.Msg.GetOk() {
		t.Fatalf("空 plugin_id 应 ok=false: err=%v msg=%+v", err, resp.Msg)
	}
}

// checkinFakePlugins 是两个 benefits 插件的最小面：按插件 id 计数 benefits
// 钩子调用，清单 id 与 kind 同名（platformHasBenefits 走 resolvePluginID）。
type checkinFakePlugins struct {
	calls map[string]int
}

func newCheckinFakePlugins() *checkinFakePlugins {
	return &checkinFakePlugins{calls: map[string]int{}}
}

func (f *checkinFakePlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{
		{Manifest: pluginrt.Manifest{ID: "plugin-a", Platforms: []pluginrt.PlatformEntry{{Kind: "plugin-a"}}}, State: pluginrt.StateActive},
		{Manifest: pluginrt.Manifest{ID: "plugin-b", Platforms: []pluginrt.PlatformEntry{{Kind: "plugin-b"}}}, State: pluginrt.StateActive},
	}
}

func (f *checkinFakePlugins) CapabilitiesOf(string) []pluginrt.Capability {
	return []pluginrt.Capability{pluginrt.CapBenefits}
}

func (f *checkinFakePlugins) PluginStateOf(string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}

func (f *checkinFakePlugins) SetPluginEnabled(context.Context, string, bool) error {
	return nil
}

func (f *checkinFakePlugins) CallForAccount(
	_ context.Context, pluginID, accountID, hook string, _ any,
) (json.RawMessage, error) {
	if hook == "benefits" {
		f.calls[pluginID]++
		return json.RawMessage(fmt.Sprintf(
			`{"upstream":%q,"ok":true,"credits":1,"report":["签到成功 +1"],"at":%q,"signedIn":true}`,
			accountID, time.Now().UTC().Format(time.RFC3339))), nil
	}
	return json.RawMessage(`{}`), nil
}

// TestBenefitsRoundSkipsCheckinDisabledPlugin covers ④: 关掉 plugin-a 的签到
// 后，runBenefitsRound 只调 plugin-b 的 benefits 钩子；plugin-a 名下账号仍
// 保留在库里（GetBenefitStatus 照旧可读，只是这轮没跑它）。全局
// BENEFITS_DISABLED 语义不变（另一条断言：关掉后整轮清空）。
func TestBenefitsRoundSkipsCheckinDisabledPlugin(t *testing.T) {
	st := openCheckinTestStore(t)
	ctx := context.Background()
	now := time.Now()
	// SetPluginCheckinEnabled 只认已登记插件：把两个插件行种进 plugin 表。
	for _, id := range []string{"plugin-a", "plugin-b"} {
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: id, Source: "dir:" + id, State: "active", Manifest: "{}", UpdatedAt: now,
		}); err != nil {
			t.Fatalf("upsert plugin %s: %v", id, err)
		}
	}
	for _, row := range []store.ProviderRow{
		{ID: "acct-a", Platform: "plugin-a", Kind: "plugin-a", Alias: "acct-a", Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now},
		{ID: "acct-b", Platform: "plugin-b", Kind: "plugin-b", Alias: "acct-b", Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now},
	} {
		if err := st.UpsertProvider(ctx, row); err != nil {
			t.Fatalf("upsert provider %s: %v", row.ID, err)
		}
	}
	fake := newCheckinFakePlugins()
	svc := NewService(Server{Token: "test", Providers: st, Plugins: fake})

	// 基线：两个插件的钩子都跑。
	if err := svc.runBenefitsRound(ctx); err != nil {
		t.Fatalf("runBenefitsRound baseline: %v", err)
	}
	if fake.calls["plugin-a"] != 1 || fake.calls["plugin-b"] != 1 {
		t.Fatalf("基线一轮两个插件各跑一次，实 a=%d b=%d", fake.calls["plugin-a"], fake.calls["plugin-b"])
	}

	// 只关 plugin-a 的签到。
	resp, err := svc.SetPluginCheckinEnabled(ctx, connect.NewRequest(&adminv1.SetPluginCheckinEnabledRequest{
		PluginId: "plugin-a", Enabled: false,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("关 plugin-a 签到应 ok: err=%v msg=%q", err, resp.Msg.GetMessage())
	}
	if err := svc.runBenefitsRound(ctx); err != nil {
		t.Fatalf("runBenefitsRound after disable: %v", err)
	}
	if fake.calls["plugin-a"] != 1 {
		t.Fatalf("关掉后 plugin-a 不该再跑 benefits 钩子，实累计 %d 次", fake.calls["plugin-a"])
	}
	if fake.calls["plugin-b"] != 2 {
		t.Fatalf("另一个 benefits 插件应继续跑，实 plugin-b 累计 %d 次", fake.calls["plugin-b"])
	}

	// 手动「立即签到」走同一份 round：只有 plugin-b 出现在结果里。
	run, err := svc.RunBenefitNow(ctx, connect.NewRequest(&adminv1.RunBenefitNowRequest{}))
	if err != nil {
		t.Fatalf("RunBenefitNow: %v", err)
	}
	if fake.calls["plugin-a"] != 1 || fake.calls["plugin-b"] != 3 {
		t.Fatalf("RunBenefitNow 应只跑 plugin-b，实 a=%d b=%d", fake.calls["plugin-a"], fake.calls["plugin-b"])
	}
	if len(run.Msg.GetLines()) != 1 {
		t.Fatalf("RunBenefitNow 该只有 plugin-b 一行，实 %v", run.Msg.GetLines())
	}
	// GetBenefitStatus 仍可读两家的状态：关签到只是这轮不跑钩子，不改账号
	// 与已落的状态读面。acct-a 无本轮结果 → UNKNOWN，acct-b → SIGNED。
	stResp, err := svc.GetBenefitStatus(ctx, connect.NewRequest(&adminv1.GetBenefitStatusRequest{}))
	if err != nil {
		t.Fatalf("GetBenefitStatus: %v", err)
	}
	if got := len(stResp.Msg.GetBenefits()); got != 2 {
		t.Fatalf("关掉 plugin-a 签到后仍应报两个账号的状态，实 %d 条", got)
	}
	for _, b := range stResp.Msg.GetBenefits() {
		switch b.GetAccountId() {
		case "acct-a":
			if b.GetCheckinState() != adminv1.CheckinState_CHECKIN_STATE_UNKNOWN {
				t.Fatalf("acct-a 这轮没跑，状态应为 UNKNOWN，实 %v", b.GetCheckinState())
			}
		case "acct-b":
			if b.GetCheckinState() != adminv1.CheckinState_CHECKIN_STATE_SIGNED {
				t.Fatalf("acct-b 应已签到，实 %v", b.GetCheckinState())
			}
		}
	}

	// 全局 BENEFITS_DISABLED 仍是整轮短路（语义不变）。
	if err := st.SetConfigValue(ctx, "BENEFITS_DISABLED", "true"); err != nil {
		t.Fatalf("set BENEFITS_DISABLED: %v", err)
	}
	before := fake.calls["plugin-b"]
	if err := svc.runBenefitsRound(ctx); err != nil {
		t.Fatalf("runBenefitsRound with BENEFITS_DISABLED: %v", err)
	}
	if fake.calls["plugin-b"] != before {
		t.Fatalf("BENEFITS_DISABLED 时整轮应短路，plugin-b 却又跑了：%d -> %d", before, fake.calls["plugin-b"])
	}
}
