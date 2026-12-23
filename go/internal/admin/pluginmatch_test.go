package admin

// pluginmatch_test.go — 双向匹配验收（派单 2026-12-15）：
// ① 冷启动全 off 时 plugin_ids 全空数组；
// ② 启用合成 quota 插件后 base_url 命中的开放行 plugin_ids 含该插件；
// ③ 同一行可同时挂 dialect 插件与 quota 插件；
// ④ AddPlatform 后 plugin_ids 自动填（不经任何前端选插件动作）。
// ⑤ 变异（删地址命中条件）见交付报告，未在此落代码。

import (
	"context"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

const (
	synthQuotaBase   = "https://synth-quota.example/v1"
	synthFwdBase     = "https://synth-fwd.example/v1"
	synthDialectBase = "https://dialect.example/v1"
)

// insertOpenRow 建一行开放平台行（kind=openai）直写 store，绕开
// AddPlatform 的匹配自动填——倒挂用例要的就是「行先存在、插件后启用」。
func insertOpenRow(t *testing.T, st *store.Store, id, baseURL string) store.PlatformRow {
	t.Helper()
	now := time.Now()
	row := store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: baseURL, Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: "openai", Region: "",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.InsertPlatform(context.Background(), row); err != nil {
		t.Fatalf("建行 %s: %v", id, err)
	}
	return row
}

func setPluginActive(t *testing.T, svc *service, id string) {
	t.Helper()
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: id, State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("启用 %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("启用 %s 应 ok，message=%q", id, resp.Msg.GetMessage())
	}
}

// ① 冷启动全 off：未启用任何一家，倒挂扫写后 plugin_ids 仍全空。
func TestColdStartPluginIDsEmpty(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "quota-open", synthQuotaBase)
	// 启动装配同款扫写（main.go 的 BackfillPlatformPluginIDs）。
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("倒挂扫写: %v", err)
	}
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("应只有一行，实 %d 行", len(rows))
	}
	for _, r := range rows {
		if len(r.PluginIDs) != 0 {
			t.Fatalf("冷启动全 off 时 plugin_ids 应全为空数组，行 %s 实 %v", r.RouteAddress, r.PluginIDs)
		}
	}
	_ = svc
}

// ② 启用合成 quota 插件后，base_url 命中其声明地址的行 plugin_ids 含该插件；
// 同库另一行（地址不命中）不含；kind=responses / anthropic 的行地址同 →
// 一样挂：额度面不看推理方言（kind），只认地址；地址不命中才是唯一拦截。
func TestEnableSynthQuotaBackfillsOpenRow(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "quota-open", synthQuotaBase)
	insertOpenRow(t, st, "other-near", "https://api.other.example/v1")
	// kind=anthropic + 地址命中：QUOTA 面只认地址，kind 不参与——
	// 额度与推理方言无关（2026-12-15 拍板），这类行一样挂 quota 插件。
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "quota-anthropic", Label: "quota-anthropic", BaseURL: synthQuotaBase,
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "anthropic",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 anthropic 行: %v", err)
	}
	// kind=responses + 地址命中：直接现场。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "quota-responses", Label: "quota-responses", BaseURL: synthQuotaBase,
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "responses",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 responses 行: %v", err)
	}
	// kind=responses + 地址不命中：不认——地址是 QUOTA 面唯一的门。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "resp-miss", Label: "resp-miss", BaseURL: "https://example.com/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "responses",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建 responses 未命中行: %v", err)
	}

	setPluginActive(t, svc, "synth-quota")

	row, found, err := st.GetPlatformFull(ctx, "quota-open")
	if err != nil || !found {
		t.Fatalf("quota-open 行应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(row.PluginIDs, "synth-quota") {
		t.Fatalf("启用 synth-quota 后 quota-open.plugin_ids 应含 synth-quota，实 %v", row.PluginIDs)
	}
	near, _, _ := st.GetPlatformFull(ctx, "other-near")
	if slices.Contains(near.PluginIDs, "synth-quota") {
		t.Fatalf("地址不命中的 other-near 不应挂 synth-quota，实 %v", near.PluginIDs)
	}
	anth, _, _ := st.GetPlatformFull(ctx, "quota-anthropic")
	if !slices.Contains(anth.PluginIDs, "synth-quota") {
		t.Fatalf("kind=anthropic + 地址命中应挂 quota 插件（额度不看方言），实 %v", anth.PluginIDs)
	}
	resp, _, _ := st.GetPlatformFull(ctx, "quota-responses")
	if !slices.Contains(resp.PluginIDs, "synth-quota") {
		t.Fatalf("kind=responses + 地址命中应挂 quota 插件（额度不看方言），实 %v", resp.PluginIDs)
	}
	respMiss, _, _ := st.GetPlatformFull(ctx, "resp-miss")
	if slices.Contains(respMiss.PluginIDs, "synth-quota") {
		t.Fatalf("kind=responses + 地址不命中不应挂 quota 插件，实 %v", respMiss.PluginIDs)
	}
	// ListUpstreams 按账号分组：补一行该平台的账号，断言回的
	// plugin_ids 数组（派单第 5 条）。
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acc-quota", Platform: "quota-open", Alias: "acc-quota", Enabled: true, Weight: 0,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建账号行: %v", err)
	}
	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundUp := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "quota-open" {
			foundUp = true
			if !slices.Contains(up.GetPluginIds(), "synth-quota") {
				t.Fatalf("ListUpstreams 的 quota-open.plugin_ids 应含 synth-quota，实 %v", up.GetPluginIds())
			}
		}
	}
	if !foundUp {
		t.Fatal("ListUpstreams 应能看到 quota-open（需有账号行）")
	}
	// ListPlugins 的 platforms 条目按 plugin_ids 现算（派单第 5 条）。
	p := pluginByID(listPlugins(t, svc), "synth-quota")
	if p == nil {
		t.Fatal("缺 synth-quota")
	}
	hit := false
	for _, pf := range p.GetPlatforms() {
		if pf.GetPlatformId() == "quota-open" {
			hit = true
		}
	}
	if !hit {
		t.Fatal("ListPlugins 的 synth-quota.platforms 应含 quota-open（按 plugin_ids 现算）")
	}
}

// ③ 同一行可同时挂 dialect 插件与 quota 插件：预置行（dialect 面）播种后，
// quota 插件倒挂认领手工行；数组追加语义（Claim 不覆写）保证两枚并存。
func TestPlatformRowCanHoldDialectAndQuotaPlugins(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "dual-row", synthQuotaBase)

	setPluginActive(t, svc, "synth-fwd")   // dialect 面：播种预置行 synth-fwd
	setPluginActive(t, svc, "synth-quota") // quota 面：倒挂命中 dual-row

	dual, found, err := st.GetPlatformFull(ctx, "dual-row")
	if err != nil || !found {
		t.Fatalf("dual-row 应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(dual.PluginIDs, "synth-quota") {
		t.Fatalf("dual-row 应挂 synth-quota（quota 面），实 %v", dual.PluginIDs)
	}
	// synth-fwd 面对 dual-row 不认领（kind=openai ≠ synthfwd）——两面互不串扰。
	if slices.Contains(dual.PluginIDs, "synth-fwd") {
		t.Fatalf("dual-row 不应挂 synth-fwd（dialect 面 kind 不对），实 %v", dual.PluginIDs)
	}
	// 数组追加语义：把 dialect 插件（synth-fwd）以 Claim 追加进同一行，
	// 旧值不覆写，数组两枚并存（设计 §2.1 的典型双挂形状）。
	if err := st.ClaimPlatformPlugin(ctx, "dual-row", "synth-fwd"); err != nil {
		t.Fatalf("Claim synth-fwd: %v", err)
	}
	dual, _, _ = st.GetPlatformFull(ctx, "dual-row")
	if len(dual.PluginIDs) != 2 || !slices.Contains(dual.PluginIDs, "synth-quota") || !slices.Contains(dual.PluginIDs, "synth-fwd") {
		t.Fatalf("双挂后 plugin_ids 应两枚并存，实 %v", dual.PluginIDs)
	}
	// 已在数组里不重复加。
	if err := st.ClaimPlatformPlugin(ctx, "dual-row", "synth-quota"); err != nil {
		t.Fatalf("重复 Claim: %v", err)
	}
	dual, _, _ = st.GetPlatformFull(ctx, "dual-row")
	if len(dual.PluginIDs) != 2 {
		t.Fatalf("重复 Claim 不应增枚，实 %v", dual.PluginIDs)
	}
	// 预置行（dialect 面）不受 quota 面污染：synth-fwd 行只挂 synth-fwd。
	mrow, found, err := st.GetPlatformFull(ctx, "synth-fwd")
	if err != nil || !found {
		t.Fatalf("synth-fwd 预置行应存在: found=%v err=%v", found, err)
	}
	if slices.Contains(mrow.PluginIDs, "synth-quota") {
		t.Fatalf("synth-fwd 预置行不应挂 synth-quota，实 %v", mrow.PluginIDs)
	}
}

// ④ AddPlatform 后 plugin_ids 自动填：不经任何前端选插件动作，请求里
// 没有插件格子；落行后服务端反查命中即填。插件未启用时不填（①的同义）。
func TestAddPlatformAutoFillsPluginIDs(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	// 插件全 off 时建行：不填。
	resp, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "quota-cold", Label: "Quota Cold", BaseUrl: synthQuotaBase, Kind: "openai",
	}))
	if err != nil {
		t.Fatalf("AddPlatform(quota-cold): %v", err)
	}
	_ = resp
	cold, found, err := st.GetPlatformFull(ctx, "quota-cold")
	if err != nil || !found {
		t.Fatalf("quota-cold 应存在: found=%v err=%v", found, err)
	}
	if len(cold.PluginIDs) != 0 {
		t.Fatalf("插件未启用时建行不应自动填，实 %v（启用后倒挂才补）", cold.PluginIDs)
	}

	setPluginActive(t, svc, "synth-quota")

	// 启用后建行：服务端自动填。
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "quota-hot", Label: "Quota Hot", BaseUrl: synthQuotaBase, Kind: "openai",
	})); err != nil {
		t.Fatalf("AddPlatform(quota-hot): %v", err)
	}
	hot, found, err := st.GetPlatformFull(ctx, "quota-hot")
	if err != nil || !found {
		t.Fatalf("quota-hot 应存在: found=%v err=%v", found, err)
	}
	if !slices.Contains(hot.PluginIDs, "synth-quota") {
		t.Fatalf("AddPlatform 落行后 plugin_ids 应自动含 synth-quota，实 %v", hot.PluginIDs)
	}
	// 地址不命中的行建行不填（地址腿钉子）。
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "other-open", Label: "Other", BaseUrl: "https://example.com/v1", Kind: "openai",
	})); err != nil {
		t.Fatalf("AddPlatform(other-open): %v", err)
	}
	other, _, _ := st.GetPlatformFull(ctx, "other-open")
	if len(other.PluginIDs) != 0 {
		t.Fatalf("地址不命中行建行不应填 plugin_ids，实 %v", other.PluginIDs)
	}
	_ = host
}

// matchPlatformPlugins 直测：两面判据各一条（不经 Host 扫盘，构造
// PluginLister 桩）——dialect 面 kind 命中 + defaultBaseUrl 地址命中。
type stubLister struct {
	plugins []pluginrt.Plugin
	caps    map[string][]pluginrt.Capability
	active  map[string]bool
}

func (s stubLister) List() []pluginrt.Plugin { return s.plugins }
func (s stubLister) CapabilitiesOf(id string) []pluginrt.Capability {
	return s.caps[id]
}
func (s stubLister) PluginStateOf(id string) (pluginrt.State, bool) {
	if s.active[id] {
		return pluginrt.StateActive, true
	}
	return pluginrt.StateOff, true
}
func (s stubLister) SetPluginEnabled(_ context.Context, _ string, _ bool) error { return nil }

func TestMatchPlatformPluginsBothFaces(t *testing.T) {
	lister := stubLister{
		plugins: []pluginrt.Plugin{
			{Manifest: pluginrt.Manifest{
				ID: "synth-quota", DefaultBaseURL: synthQuotaBase,
				Quota: &pluginrt.QuotaManifest{ID: "synth-quota-console", BaseURLs: []string{synthQuotaBase}},
			}},
			{Manifest: pluginrt.Manifest{
				ID: "synth-dialect", Kind: "synthdialect", DefaultBaseURL: synthDialectBase,
			}},
		},
		caps: map[string][]pluginrt.Capability{
			"synth-quota":   {pluginrt.CapQuota},
			"synth-dialect": {pluginrt.CapForward},
		},
		active: map[string]bool{"synth-quota": true, "synth-dialect": true},
	}
	quotaRow := store.PlatformRow{RouteAddress: "x", Kind: "openai", BaseURL: synthQuotaBase}
	if got := matchPlatformPlugins(lister, quotaRow); !slices.Contains(got, "synth-quota") {
		t.Fatalf("quota 腿应命中 synth-quota，实 %v", got)
	}
	dialectRow := store.PlatformRow{RouteAddress: "y", Kind: "synthdialect", BaseURL: synthDialectBase}
	if got := matchPlatformPlugins(lister, dialectRow); !slices.Contains(got, "synth-dialect") {
		t.Fatalf("dialect 腿应命中 synth-dialect，实 %v", got)
	}
	// 地址不命中（kind 腿对、地址错）：两面都不认。
	miss := store.PlatformRow{RouteAddress: "z", Kind: "synthdialect", BaseURL: "https://elsewhere.example/v1"}
	if got := matchPlatformPlugins(lister, miss); len(got) != 0 {
		t.Fatalf("地址不命中不应认领，实 %v", got)
	}
}
