package admin

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// Synthetic plugin fixtures for host-side admin contract tests. Every test
// plugin is a minimal index.js written into t.TempDir(); no test loads a real
// plugin directory.

type synthPluginSpec struct {
	ID             string
	Kind           string
	Label          string
	Login          string
	InferWith      string
	DefaultBaseURL string
	Regions        []string
	Policies       []string
	AllowedHosts   []string
	Quota          *pluginrt.QuotaManifest
	// Platforms, when set, replaces the flat Kind-derived single entry
	// (one plugin backing several platform rows, WorkBuddy-style).
	Platforms []pluginrt.PlatformEntry
	// Actions declares manifest.actions for InvokePluginAction fixtures.
	Actions      []pluginrt.ActionManifest
	ConfigGroups []map[string]string
	ConfigFields []pluginrt.ConfigFieldManifest
	Body         string
}

func (s synthPluginSpec) source() string {
	m := map[string]any{"id": s.ID, "api": "^1"}
	if s.Label != "" {
		m["label"] = s.Label
	}
	if s.Kind != "" {
		// The spec's flat kind/login fields land on the single platform
		// entry; regions left the taxonomy and are not emitted.
		entry := map[string]any{"kind": s.Kind}
		if s.Login != "" {
			entry["login"] = s.Login
		}
		if s.InferWith != "" {
			entry["inferWith"] = s.InferWith
		}
		if s.DefaultBaseURL != "" {
			entry["defaultBaseUrl"] = s.DefaultBaseURL
		}
		if len(s.Policies) > 0 {
			entry["policies"] = s.Policies
		}
		if len(s.AllowedHosts) > 0 {
			entry["allowedHosts"] = s.AllowedHosts
		}
		m["platforms"] = []any{entry}
	}
	if len(s.Platforms) > 0 {
		m["platforms"] = s.Platforms
	}
	if s.Quota != nil {
		m["quota"] = s.Quota
	}
	if len(s.ConfigGroups) > 0 {
		m["configGroups"] = s.ConfigGroups
	}
	if len(s.ConfigFields) > 0 {
		m["configFields"] = s.ConfigFields
	}
	if len(s.Actions) > 0 {
		m["actions"] = s.Actions
	}
	raw, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return "export const manifest = " + string(raw) + ";\n" + s.Body
}

func writeSynthPlugin(t *testing.T, root, id, src string) string {
	t.Helper()
	dir := filepath.Join(root, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir synthetic plugin %s: %v", id, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatalf("write synthetic plugin %s: %v", id, err)
	}
	return dir
}

func synthPluginsRoot(t *testing.T, specs []synthPluginSpec) string {
	t.Helper()
	root := t.TempDir()
	for _, spec := range specs {
		writeSynthPlugin(t, root, spec.ID, spec.source())
	}
	return root
}

func newSynthHostFromRoot(t *testing.T, root string, opts pluginrt.HostOptions) *pluginrt.Host {
	t.Helper()
	host := pluginrt.NewHost([]string{root}, opts)
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan synthetic plugins: %v", err)
	}
	for _, p := range host.List() {
		if p.State == pluginrt.StateFailed {
			t.Fatalf("synthetic plugin %s failed to load: %v", p.Manifest.ID, p.Err)
		}
	}
	return host
}

func newSynthHost(t *testing.T, specs []synthPluginSpec, opts pluginrt.HostOptions) *pluginrt.Host {
	t.Helper()
	return newSynthHostFromRoot(t, synthPluginsRoot(t, specs), opts)
}

func synthRootOfHost(t *testing.T, host *pluginrt.Host) string {
	t.Helper()
	list := host.List()
	if len(list) == 0 {
		t.Fatal("host has no synthetic plugins")
	}
	return filepath.Dir(list[0].Path)
}

const synthForwardBody = `export async function forward(req, emit) {
  emit({ Kind: 1, Text: "synth-fwd" });
  return { status: 200 };
}
`

const synthQuotaBody = `
export async function quotaProbe(accountRef) {
  return { state: "ok", message: "ok", views: [], recoverAt: null };
}

export const loginFlow = {
  method: "device",
  async begin() {
    return { method: "device", expiresAtMs: host.now() + 60000, state: { ticket: "synth-ticket" } };
  },
  async poll() {
    return { state: "pending" };
  },
  async commit(hostArg, ctx) {
    return "session:provider:" + ((ctx && ctx.accountId) || "acct");
  },
};
`

func synthForwardSpec() synthPluginSpec {
	return synthPluginSpec{
		ID:             "synth-fwd",
		Kind:           "synthfwd",
		Label:          "Synth Forward",
		Login:          "key",
		DefaultBaseURL: "https://synth-fwd.example/v1",
		Body:           synthForwardBody,
	}
}

func synthQuotaSpec() synthPluginSpec {
	return synthPluginSpec{
		ID:             "synth-quota",
		Kind:           "synthquota",
		Label:          "Synth Quota",
		Login:          "device",
		DefaultBaseURL: "https://synth-quota.example/v1",
		Quota: &pluginrt.QuotaManifest{
			ID:       "synth-quota-console",
			BaseURLs: []string{"https://synth-quota.example/v1"},
			Label:    "Synth Quota",
			Fields:   []json.RawMessage{json.RawMessage(`{"name":"cookie","label":"门户 Cookie","secret":true}`)},
		},
		Body: synthQuotaBody,
	}
}

func synthRegionalSpecs() []synthPluginSpec {
	// One plugin backs several platform rows (WorkBuddy-style): each
	// entry kind is globally unique, regions are gone from the taxonomy.
	mk := func(id, label string, entries []pluginrt.PlatformEntry) synthPluginSpec {
		return synthPluginSpec{ID: id, Label: label, Platforms: entries, Body: synthForwardBody}
	}
	entry := func(kind, base string) pluginrt.PlatformEntry {
		return pluginrt.PlatformEntry{
			Kind: kind, DefaultBaseURL: base,
			Policies: []string{"single", "fallback"},
		}
	}
	return []synthPluginSpec{
		mk("synth-region", "Synth Region", []pluginrt.PlatformEntry{
			entry("synthregion-global", "https://global.synth-region.example/v1"),
			entry("synthregion-cn", "https://cn.synth-region.example/v1"),
		}),
		mk("synth-alt", "Synth Alt", []pluginrt.PlatformEntry{
			entry("synthalt-global", "https://global.synth-alt.example/v1"),
			entry("synthalt-cn", "https://cn.synth-alt.example/v1"),
		}),
	}
}

func seedPluginSpecs() []synthPluginSpec {
	specs := []synthPluginSpec{synthForwardSpec(), synthQuotaSpec()}
	return append(specs, synthRegionalSpecs()...)
}

const synthBenefitsBody = `export async function benefits(args) {
  return { upstream: (args && args.accountId) || "", ok: true, credits: 0, report: [], at: "2026-01-02T03:04:05Z" };
}
`

func synthBenefitsSpecs() []synthPluginSpec {
	return []synthPluginSpec{
		{ID: "synth-benefits", Kind: "benefitkind", Label: "Synth Benefits", Login: "key", Body: synthBenefitsBody},
		{ID: "synth-benefits2", Kind: "benefitkind2", Label: "Synth Benefits 2", Login: "key", Body: synthBenefitsBody},
	}
}

// syntheticPluginLister returns a real Host over synthetic plugins for admin
// faces that only need manifest/capability truth (benefits, kinds, presets).
func syntheticPluginLister(t *testing.T) *pluginrt.Host {
	t.Helper()
	specs := []synthPluginSpec{synthForwardSpec(), synthQuotaSpec()}
	specs = append(specs, synthBenefitsSpecs()...)
	return newSynthHost(t, specs, pluginrt.HostOptions{})
}

// seedPluginTable 装配步骤①②③的本地复刻：开库、Host 扫合成插件、登记行、
// 按表态分登记态（表空 → 全 off）。返回 service 面与 Host。
func seedPluginTable(t *testing.T) (*service, *pluginrt.Host, *store.Store) {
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
	root := synthPluginsRoot(t, seedPluginSpecs())
	host := newSynthHostFromRoot(t, root, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	now := time.Now()
	for _, pl := range host.List() {
		mb, _ := json.Marshal(pl.Manifest)
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: pl.Manifest.ID, Source: "dir:" + pl.Manifest.ID,
			State: "off", Manifest: string(mb), UpdatedAt: now,
		}); err != nil {
			t.Fatalf("登记插件 %s: %v", pl.Manifest.ID, err)
		}
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	return svc, host, st
}

func listPlugins(t *testing.T, svc *service) []*adminv1.Plugin {
	t.Helper()
	resp, err := svc.ListPlugins(context.Background(), connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	return resp.Msg.GetPlugins()
}

func pluginByID(plugins []*adminv1.Plugin, id string) *adminv1.Plugin {
	for _, p := range plugins {
		if p.GetId() == id {
			return p
		}
	}
	return nil
}

func hasCap(p *adminv1.Plugin, cap adminv1.PluginCapability) bool {
	for _, c := range p.GetCapabilities() {
		if c == cap {
			return true
		}
	}
	return false
}

func TestListPluginsColdStartAllOff(t *testing.T) {
	svc, host, _ := seedPluginTable(t)
	plugins := listPlugins(t, svc)
	// 回的集合恰为扫描到的插件目录全集（host.List()）——数量不写死。
	wantIDs := []string{}
	for _, pl := range host.List() {
		wantIDs = append(wantIDs, pl.Manifest.ID)
	}
	gotIDs := []string{}
	for _, p := range plugins {
		gotIDs = append(gotIDs, p.GetId())
	}
	slices.Sort(wantIDs)
	slices.Sort(gotIDs)
	if !slices.Equal(wantIDs, gotIDs) {
		t.Fatalf("冷启动 ListPlugins 应回扫描全集 %v，实 %v", wantIDs, gotIDs)
	}
	for _, p := range plugins {
		if p.GetState() != adminv1.PluginState_PLUGIN_STATE_OFF {
			t.Fatalf("插件 %s 冷启动应为 OFF，实 %v", p.GetId(), p.GetState())
		}
	}
	// 识别即编：off 插件能力枚举可读。
	fwd := pluginByID(plugins, "synth-fwd")
	if fwd == nil {
		t.Fatal("缺 synth-fwd")
	}
	if !hasCap(fwd, adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD) {
		t.Fatal("synth-fwd 应含 FORWARD（导出 forward）")
	}
	// 合成额度插件导出 quotaProbe + loginFlow：QUOTA+LOGIN，无 FORWARD。
	q := pluginByID(plugins, "synth-quota")
	if q == nil {
		t.Fatal("缺 synth-quota")
	}
	if !hasCap(q, adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA) {
		t.Fatal("synth-quota 应含 QUOTA")
	}
	if !hasCap(q, adminv1.PluginCapability_PLUGIN_CAPABILITY_LOGIN) {
		t.Fatal("synth-quota 应含 LOGIN（loginFlow 导出）")
	}
	if hasCap(q, adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD) {
		t.Fatal("synth-quota 不应含 FORWARD（未导出 forward/forwardStream）")
	}
	if st, ok := host.PluginStateOf("synth-fwd"); !ok || st != pluginrt.StateOff {
		t.Fatalf("Host 登记态应为 off，实 %q", st)
	}
	if !host.HasHook("synth-fwd", "forward") {
		t.Fatal("off 插件的导出面仍可读（能力面）——HasHook 应为真")
	}
	// 选路拒绝：off 的 forward 插件不走插件路。
	tgt := pipeline.Target{PluginID: "synth-fwd"}
	if tgt.UsePlugin(host) {
		t.Fatal("StateOff 插件不应被 UsePlugin 选中")
	}
}

// TestSetPluginStateActiveDoesNotSeedAndSurvivesRestart: ACTIVE 不再播种
// platform 行（行只由用户经 AddPlatform 建），重启后登记态从表恢复为 active。
func TestSetPluginStateActiveDoesNotSeedAndSurvivesRestart(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synth-fwd", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("SetPluginState ACTIVE: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("启用 synth-fwd 应 ok，message=%q", resp.Msg.GetMessage())
	}
	// No seeding: enabling writes no platform row.
	if _, found, err := st.GetPlatformFull(ctx, "synth-fwd"); err != nil || found {
		t.Fatalf("启用不应播种平台行: found=%v err=%v", found, err)
	}
	// The user-created row lands with plugin_id + attachment.
	addPluginRowViaAPI(t, svc, ctx, "synth-fwd", "synthfwd")
	row, found, err := st.GetPlatformFull(ctx, "synth-fwd")
	if err != nil || !found {
		t.Fatalf("synth-fwd 平台行应已建: found=%v err=%v", found, err)
	}
	if row.PluginID != "synth-fwd" || !slices.Contains(row.PluginIDs, "synth-fwd") {
		t.Fatalf("建行 plugin_id/plugin_ids = %q/%v，应含 synth-fwd", row.PluginID, row.PluginIDs)
	}
	// 登记态同步：Host 已转 active，选路放行。
	if state, _ := host.PluginStateOf("synth-fwd"); state != pluginrt.StateActive {
		t.Fatalf("启用后登记态应为 active，实 %q", state)
	}
	if !(pipeline.Target{PluginID: "synth-fwd"}).UsePlugin(host) {
		t.Fatal("active 的 synth-fwd 应被 UsePlugin 选中")
	}

	// 重启保持：新 Host 按表 state 装配，synth-fwd 仍 active。
	states := map[string]pluginrt.State{}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		t.Fatalf("ListPlugins(store): %v", err)
	}
	for _, r := range rows {
		states[r.ID] = pluginrt.State(r.State)
	}
	if states["synth-fwd"] != pluginrt.StateActive {
		t.Fatalf("表 state 应为 active，实 %q", states["synth-fwd"])
	}
	root := synthRootOfHost(t, host)
	host2 := newSynthHostFromRoot(t, root, pluginrt.HostOptions{PluginStates: states})
	if state, _ := host2.PluginStateOf("synth-fwd"); state != pluginrt.StateActive {
		t.Fatalf("重启后 synth-fwd 登记态应保持 active，实 %q", state)
	}
	if state, _ := host2.PluginStateOf("synth-quota"); state != pluginrt.StateOff {
		t.Fatalf("重启后未启用的 synth-quota 应为 off，实 %q", state)
	}

	// OFF：写库 + 摘登记，平台行保留，选路拒绝。
	resp, err = svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synth-fwd", State: adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("停用 synth-fwd 应 ok: msg=%q err=%v", resp.Msg.GetMessage(), err)
	}
	if state, _ := host.PluginStateOf("synth-fwd"); state != pluginrt.StateOff {
		t.Fatalf("停用后登记态应为 off，实 %q", state)
	}
	if (pipeline.Target{PluginID: "synth-fwd"}).UsePlugin(host) {
		t.Fatal("OFF 后 synth-fwd 不应被 UsePlugin 选中")
	}
	if _, found, _ := st.GetPlatformFull(ctx, "synth-fwd"); !found {
		t.Fatal("停用不删平台行：synth-fwd 行应仍在库里")
	}
	// OFF 插件名下平台行留在库里，ListUpstreams 也仍返回该行；plugin_registered
	// 为 true，面板据插件态把它从额度/平台列表隐藏。
	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundOff := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "synth-fwd" {
			foundOff = true
			if !up.GetPluginRegistered() {
				t.Fatal("OFF 插件的平台行应标为 plugin_registered=true，面板据此隐藏")
			}
		}
	}
	if !foundOff {
		t.Fatal("停用不删平台行：ListUpstreams 仍应返回 synth-fwd 行")
	}
}

// TestQuotaPluginFieldsMatchManifest: 启用后的 fields 与 manifest Quota.Fields
// 解出一致（manifest 是唯一真值）。
func TestQuotaPluginFieldsMatchManifest(t *testing.T) {
	svc, _, _ := seedPluginTable(t)
	ctx := context.Background()
	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synth-quota", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("启用 synth-quota 应 ok，err=%v msg=%q", err, resp.Msg.GetMessage())
	}
	p := pluginByID(listPlugins(t, svc), "synth-quota")
	if p == nil {
		t.Fatal("缺 synth-quota")
	}
	if !hasCap(p, adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA) {
		t.Fatal("synth-quota 应含 QUOTA（导出 quotaProbe）")
	}
	wantFields := synthQuotaSpec().Quota.Fields
	if len(p.GetFields()) != len(wantFields) {
		t.Fatalf("synth-quota fields 应与 manifest 一致（%d 格），实 %d 格", len(wantFields), len(p.GetFields()))
	}
	if len(p.GetFields()) == 1 {
		f := p.GetFields()[0]
		if f.GetName() != "cookie" || f.GetLabel() != "门户 Cookie" || !f.GetSecret() {
			t.Fatalf("synth-quota field = %+v, want cookie/门户 Cookie/secret", f)
		}
	}
}

// TestSetPluginStateUnknownPlugin: 未登记 id 回 ok=false，不写库。
func TestSetPluginStateUnknownPlugin(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "nosuch", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatal("未登记插件应回 ok=false")
	}
	if _, found, _ := st.GetPluginRow(context.Background(), "nosuch"); found {
		t.Fatal("不应凭空造一行")
	}
}
