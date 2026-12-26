package admin

// quota_refresh_test.go — 额度快照数据面的验收（收尾单「快照顺序」）：
// ① quotaProbe 探测结果落 cache quota:<accountId> 且能被 quotaProbeOf /
// quotaMessageOf 读出数字；② 无 cookie 的 missing 探测落快照后 GetBalance
// 回 missing 结论行；③ force=false 时 5s 内不重探、force=true 立即重探；
// ④ 插件 throw → unknown 快照；⑤ 对不上 quotaProbe 插件的账号不写。

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// testQuotaPluginJS is a minimal quota plugin (real pluginrt compile):
// quotaProbe answers ok with a credits view, missing for "missingme",
// throws for "throwme"; callCount exposes how many probes ran.
const testQuotaPluginJS = `export const manifest = {
  id: "testquota",
  api: "^1",
  version: "1.0.0",
  label: "测试额度插件",
  quota: {
    id: "testquota",
    baseUrls: ["https://testquota.example/v1"],
    label: "测试额度",
    fields: [],
  },
};

let calls = 0;
let lastBaseUrl = "";

export async function quotaProbe(ctx) {
  calls += 1;
  lastBaseUrl = String(ctx.platform?.baseUrl ?? "");
  const accountId = String(ctx.account?.id ?? "");
  if (accountId === "acct-throw") {
    throw new Error("boom");
  }
  if (accountId === "acct-missing") {
    return { state: "missing", message: "账号上没有门户 cookie，无法查询资源包", views: [], recoverAt: null };
  }
  return {
    state: "ok",
    message: "资源包：1 项",
    message: "资源包：1 项 base=" + lastBaseUrl,
    recoverAt: null,
    views: [
      {
        upstreamId: String(ctx.platform?.platformId ?? ""),
        accountId,
        balance: {
          available: 70, total: 100, used: 30,
          unit: "credits",
          lots: [{ id: "l1", sourceLabel: "测试包", remaining: 70, expiresAt: 4102444800000, status: "active" }],
          note: "资源包：1 项",
        },
      },
    ],
  };
}

export function callCount() { return calls; }
export function lastBaseUrlValue() { return lastBaseUrl; }
`

func setupQuotaRefresh(t *testing.T) (*service, *pluginrt.Host, *store.Store) {
	t.Helper()
	ctx := context.Background()

	pluginDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(pluginDir, "index.js"), []byte(testQuotaPluginJS), 0o644); err != nil {
		t.Fatalf("write test plugin: %v", err)
	}

	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	host := pluginrt.NewHost([]string{pluginDir}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{"testquota": pluginrt.StateActive},
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("Scan: %v", err)
	}

	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "testquota", Label: "测试平台", BaseURL: "https://testquota.example/v1",
		Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	// 对不上任何插件的地址（没有额度接口的对照账号）。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "noplatform", Label: "没插件的站", BaseURL: "https://no-plugin.example/v1",
		Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	for _, id := range []string{"acct-ok", "acct-missing", "acct-throw", "acct-noplugin"} {
		platform := "testquota"
		if id == "acct-noplugin" {
			platform = "noplatform"
		}
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: id, Platform: platform, Alias: id, Enabled: true,
			Weight: 1, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("upsert provider %s: %v", id, err)
		}
	}

	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	return svc, host, st
}

func probeCalls(t *testing.T, host *pluginrt.Host) int {
	t.Helper()
	raw, err := host.CallHook(context.Background(), "testquota", "", "callCount", nil)
	if err != nil {
		t.Fatalf("callCount: %v", err)
	}
	n, err := strconv.Atoi(string(raw))
	if err != nil {
		t.Fatalf("callCount parse %q: %v", string(raw), err)
	}
	return n
}

func quotaRowOf(t *testing.T, quotas []*adminv1.UpstreamQuota, accountID string) *adminv1.UpstreamQuota {
	t.Helper()
	for _, q := range quotas {
		if q.GetAccountId() == accountID {
			return q
		}
	}
	t.Fatalf("quotas 里没有账号 %s：%v", accountID, quotas)
	return nil
}

func TestQuotaRefreshWritesSnapshot(t *testing.T) {
	svc, _, st := setupQuotaRefresh(t)
	ctx := context.Background()

	svc.RefreshAllQuotas(ctx)

	// ① 探测结果落 cache quota:<accountId>，且能被 quotaProbeOf /
	// quotaMessageOf 读出数字。
	probe := quotaProbeOf(ctx, st, "acct-ok")
	if probe == nil {
		t.Fatal("acct-ok 的 quota:<accountId> 快照没写")
	}
	if probe.Balance == nil || probe.Balance.Available != 70 {
		t.Fatalf("balance 没读出来：%+v", probe.Balance)
	}
	row := store.ProviderRow{ID: "acct-ok", Platform: "testquota", Alias: "acct-ok"}
	qm := quotaMessageOf(row, probe, nil, time.Now().UnixMilli())
	if qm.Balance == nil || qm.Balance.Available != 70 {
		t.Fatalf("quotaMessageOf 读不出数字：%+v", qm.Balance)
	}
	if qm.QuotaState != "ok" {
		t.Fatalf("state 应为 ok，实 %q", qm.QuotaState)
	}

	// ⑤ 对不上 quotaProbe 插件的账号不写（没人去问）。
	if probe := quotaProbeOf(ctx, st, "acct-noplugin"); probe != nil {
		t.Fatalf("对不上插件的账号不该有快照：%+v", probe)
	}
	// The probe reply carries the baseUrl the plugin was handed: module
	// state no longer crosses pooled runtimes (platform-bucketed pools),
	// so the reply is the only reliable witness.
	if !strings.Contains(probe.Message, "base=https://testquota.example/v1") {
		t.Fatalf("quotaProbe ctx.platform.baseUrl not in reply message: %q", probe.Message)
	}
}

func TestQuotaRefreshMissingConclusion(t *testing.T) {
	svc, _, st := setupQuotaRefresh(t)
	ctx := context.Background()

	resp, err := svc.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{
		UpstreamId: "acct-missing",
	}))
	if err != nil {
		t.Fatalf("GetBalance: %v", err)
	}
	q := quotaRowOf(t, resp.Msg.GetQuotas(), "acct-missing")
	if q.GetQuotaState() != "missing" {
		t.Fatalf("无 cookie 的探测应落 missing 结论，实 %q（quota=%v）", q.GetQuotaState(), q)
	}
	if !strings.Contains(q.GetMessage(), "门户 cookie") {
		t.Fatalf("missing 结论应带插件那句话，实 %q", q.GetMessage())
	}
	// 探测确实落进了快照（不是靠「没凭据」那条兜底拼出来的）。
	probe := quotaProbeOf(ctx, st, "acct-missing")
	if probe == nil || probe.State != "missing" {
		t.Fatalf("快照里应有一条 missing 探测：%+v", probe)
	}
}

// fakeQuotaPlugins is the deterministic equivalent of the real Host for
// the force gate: one matched quota plugin, a caller that counts probes.
// The real compile is covered by the other tests.
type fakeQuotaPlugins struct {
	calls        int
	lastArgs     map[string]any
	lastPluginID string
}

func (f *fakeQuotaPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{
			ID:    "fakequota",
			Quota: &pluginrt.QuotaManifest{ID: "fakequota-plan", BaseURLs: []string{"https://testquota.example/v1"}},
		},
		State: pluginrt.StateActive,
	}}
}
func (f *fakeQuotaPlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	return []pluginrt.Capability{pluginrt.CapQuota}
}
func (f *fakeQuotaPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}
func (f *fakeQuotaPlugins) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return nil
}
func (f *fakeQuotaPlugins) HasHook(pluginID, hook string) bool { return true }

func (f *fakeQuotaPlugins) CallHook(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	f.calls++
	f.lastPluginID = pluginID
	if cc, ok := pluginrt.CallContextFromContext(ctx); ok && cc.Platform != nil {
		f.lastArgs = map[string]any{"baseUrl": cc.Platform.BaseURL}
	} else if m, ok := args.(map[string]any); ok {
		f.lastArgs = m
	}
	return json.RawMessage(`{"state":"ok","message":"ok","views":[],"recoverAt":null}`), nil
}

func TestTestQuotaCredentialPassesBaseURL(t *testing.T) {
	fake := &fakeQuotaPlugins{}
	svc := &service{deps: Server{Plugins: fake}}
	target := credentialTarget{row: store.ProviderRow{
		ID: "acct-q", Platform: "testquota", BaseURL: "https://testquota.example/v1",
	}}
	ok, msg := svc.testQuotaCredential(context.Background(), target, &credentialView{}, nil)
	if !ok {
		t.Fatalf("testQuotaCredential = %v (%s), want ok", ok, msg)
	}
	if fake.lastPluginID != "fakequota" {
		t.Fatalf("quotaProbe plugin id = %q, want plugin manifest id", fake.lastPluginID)
	}
	if got := fake.lastArgs["baseUrl"]; got != "https://testquota.example/v1" {
		t.Fatalf("quotaProbe baseUrl = %#v, want platform base_url", got)
	}
}

func TestQuotaRefreshForceGate(t *testing.T) {
	_, _, st := setupQuotaRefresh(t)
	// The counting fake stands in for the real Host: same platform row,
	// one matched quota plugin.
	fake := &fakeQuotaPlugins{}
	svc2 := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}
	ctx := context.Background()

	// 预热一轮（全量）。
	if _, err := svc2.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{})); err != nil {
		t.Fatalf("GetBalance: %v", err)
	}
	before := fake.calls

	// ③ force=false：回拨 lastFull 1 秒（仍在 5s 窗口内）→ 不重探。
	q := svc2.quotaRefreshOf()
	q.lastFull = time.Now().Add(-1 * time.Second)
	if _, err := svc2.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{})); err != nil {
		t.Fatalf("GetBalance: %v", err)
	}
	if after := fake.calls; after != before {
		t.Fatalf("回拨 1s（<5s）force=false 不该重探：before=%d after=%d", before, after)
	}

	// 再回拨 6 秒（>5s）→ force=false 也重探，确认窗口是 5s 而非 5ms。
	q.lastFull = time.Now().Add(-6 * time.Second)
	if _, err := svc2.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{})); err != nil {
		t.Fatalf("GetBalance: %v", err)
	}
	if after := fake.calls; after <= before {
		t.Fatalf("回拨 6s（>5s）force=false 应重探：before=%d after=%d", before, after)
	}
	// force=true：立即重探。
	if _, err := svc2.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{Force: true})); err != nil {
		t.Fatalf("GetBalance force: %v", err)
	}
	if after := fake.calls; after <= before {
		t.Fatalf("force=true 应立即重探：before=%d after=%d", before, after)
	}
}

func TestQuotaRefreshPluginThrow(t *testing.T) {
	svc, _, st := setupQuotaRefresh(t)
	ctx := context.Background()

	if _, err := svc.GetBalance(ctx, connect.NewRequest(&adminv1.GetBalanceRequest{
		UpstreamId: "acct-throw",
		Force:      true,
	})); err != nil {
		t.Fatalf("GetBalance: %v", err)
	}

	// ④ 插件 throw → unknown 快照，不向上抛。
	probe := quotaProbeOf(ctx, st, "acct-throw")
	if probe == nil {
		t.Fatal("acct-throw 的快照没写（throw 应落 unknown 兜底）")
	}
	if probe.State != "unknown" {
		t.Fatalf("throw 应落 unknown，实 %q", probe.State)
	}
	if !strings.Contains(probe.Message, "额度插件执行时抛出异常") {
		t.Fatalf("unknown 兜底应带那句，实 %q", probe.Message)
	}
}
