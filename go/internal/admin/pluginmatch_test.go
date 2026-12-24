package admin

// pluginmatch_test.go — 双向匹配验收（派单 2026-12-15）：
// ① 冷启动全 off 时 plugin_ids 全空数组；
// ② 启用合成 quota 插件后 base_url 命中的开放行 plugin_ids 含该插件；
// ③ 同一行可同时挂 dialect 插件与 quota 插件；
// ④ AddPlatform 后 plugin_ids 自动填（不经任何前端选插件动作）。
// ⑤ 变异（删地址命中条件）见交付报告，未在此落代码。

import (
	"context"
	"encoding/json"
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
		TraitsFromCommon: true, Kind: "openai",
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
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()
	insertOpenRow(t, st, "dual-row", synthQuotaBase)

	setPluginActive(t, svc, "synth-fwd")   // dialect 面插件启用（不再播种行）
	setPluginActive(t, svc, "synth-quota") // quota 面：启用后倒挂认领 dual-row
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}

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
	// A plugin row created through the API carries only its owner.
	addPluginRowViaAPI(t, svc, ctx, "fwd-row", "synthfwd")
	mrow, found, err := st.GetPlatformFull(ctx, "fwd-row")
	if err != nil || !found {
		t.Fatalf("fwd-row 应存在: found=%v err=%v", found, err)
	}
	if mrow.PluginID != "synth-fwd" || slices.Contains(mrow.PluginIDs, "synth-quota") {
		t.Fatalf("fwd-row 不应挂 synth-quota，实 plugin_id=%q plugin_ids=%v", mrow.PluginID, mrow.PluginIDs)
	}
}

// ④ AddPlatform 后 plugin_ids 自动填：不经任何前端选插件动作，请求里
// 没有插件格子；落行后服务端反查命中即填。插件未启用时不填（①的同义）。
func TestAddPlatformAutoFillsPluginIDs(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	addAPI := func(id, base string) {
		t.Helper()
		if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
			Id: id, Label: id, Kind: "api",
			Bases: map[string]string{"chat": base}, DefaultProtocol: "chat",
		})); err != nil {
			t.Fatalf("AddPlatform(%s): %v", id, err)
		}
	}

	// 插件全 off 时建行：api 行不存插件归属。
	addAPI("quota-cold", synthQuotaBase)
	cold, found, err := st.GetPlatformFull(ctx, "quota-cold")
	if err != nil || !found {
		t.Fatalf("quota-cold 应存在: found=%v err=%v", found, err)
	}
	if cold.PluginID != "" || len(cold.PluginIDs) != 0 {
		t.Fatalf("api 行不应存插件归属，实 plugin_id=%q plugin_ids=%v", cold.PluginID, cold.PluginIDs)
	}
	if got := matchPlatformPlugins(host, cold); len(got) != 0 {
		t.Fatalf("插件未启用时不应匹配，实 %v", got)
	}

	setPluginActive(t, svc, "synth-quota")

	// 启用后建行：仍不存归属，但用时匹配（matchPlatformPlugins）与
	// ListUpstreams 读面现算都应命中地址腿。
	addAPI("quota-hot", synthQuotaBase)
	hot, found, err := st.GetPlatformFull(ctx, "quota-hot")
	if err != nil || !found {
		t.Fatalf("quota-hot 应存在: found=%v err=%v", found, err)
	}
	if hot.PluginID != "" {
		t.Fatalf("api 行 plugin_id 应为空，实 %q", hot.PluginID)
	}
	if got := matchPlatformPlugins(host, hot); !slices.Contains(got, "synth-quota") {
		t.Fatalf("启用后 matchPlatformPlugins 应命中 synth-quota，实 %v", got)
	}
	// ListUpstreams 面需要账号行才可见。
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "hot-acct", Platform: "quota-hot", Alias: "hot-acct", Enabled: true,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("建账号行: %v", err)
	}
	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundUp := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "quota-hot" {
			foundUp = true
			if !slices.Contains(up.GetPluginIds(), "synth-quota") {
				t.Fatalf("ListUpstreams quota-hot.plugin_ids 应含 synth-quota，实 %v", up.GetPluginIds())
			}
		}
	}
	if !foundUp {
		t.Fatal("ListUpstreams 应能看到 quota-hot")
	}
	// 地址不命中的行不匹配（地址腿钉子）。
	addAPI("other-open", "https://example.com/v1")
	other, _, _ := st.GetPlatformFull(ctx, "other-open")
	if got := matchPlatformPlugins(host, other); len(got) != 0 {
		t.Fatalf("地址不命中行不应匹配插件，实 %v", got)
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
				ID:    "synth-quota",
				Quota: &pluginrt.QuotaManifest{ID: "synth-quota-console", BaseURLs: []string{synthQuotaBase}},
			}},
			{Manifest: pluginrt.Manifest{
				ID: "synth-dialect", Platforms: []pluginrt.PlatformEntry{{Kind: "synthdialect", DefaultBaseURL: synthDialectBase}},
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

// seedNoForwardPluginTable mirrors seedPluginTable for a plugin that
// declares a platforms[] entry but exports neither forward nor quota
// hooks (benefits only), mirroring a probe-style plugin registration
func seedNoForwardPluginTable(t *testing.T) (*service, *pluginrt.Host, *store.Store) {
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
	spec := synthPluginSpec{
		ID: "synth-probe", Kind: "synthprobe", Label: "Synth Probe", Login: "key",
		Body: synthBenefitsBody,
	}
	host := newSynthHost(t, []synthPluginSpec{spec}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	now := time.Now()
	for _, pl := range host.List() {
		mb, _ := json.Marshal(pl.Manifest)
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: pl.Manifest.ID, Source: "dir:" + pl.Manifest.ID,
			State: "off", Manifest: string(mb), UpdatedAt: now,
		}); err != nil {
			t.Fatalf("register plugin %s: %v", pl.Manifest.ID, err)
		}
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	return svc, host, st
}

// An active plugin with neither forward nor quota capability still owns
// rows created from its platforms[] kinds: AddPlatform must stamp the
// owner into plugin_ids and ListUpstreams must report it, otherwise a
// manifest-only platform row looks like a user-created open row
func TestNoForwardPluginRowCarriesOwnerInPluginIDs(t *testing.T) {
	svc, host, st := seedNoForwardPluginTable(t)
	ctx := context.Background()

	// Pin the fixture shape: no forward and no quota leg may match
	for _, c := range host.CapabilitiesOf("synth-probe") {
		if c == pluginrt.CapForward || c == pluginrt.CapQuota {
			t.Fatalf("synth-probe fixture must export neither forward nor quota, caps=%v", host.CapabilitiesOf("synth-probe"))
		}
	}

	setPluginActive(t, svc, "synth-probe")

	resp, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "probe-row", Kind: "synthprobe",
	}))
	if err != nil {
		t.Fatalf("AddPlatform(probe-row): %v", err)
	}
	plat := resp.Msg.GetPlatform()
	if plat.GetId() != "probe-row" || plat.GetKind() != "synthprobe" {
		t.Fatalf("AddPlatformResponse platform = %q/%q, want probe-row/synthprobe", plat.GetId(), plat.GetKind())
	}
	// OpenPlatform carries no plugin_ids field, so the stored row below
	// (the same row the response was built from) is the AddPlatform-side
	// owner evidence alongside ListUpstreams

	row, found, err := st.GetPlatformFull(ctx, "probe-row")
	if err != nil || !found {
		t.Fatalf("probe-row should exist: found=%v err=%v", found, err)
	}
	if row.PluginID != "synth-probe" || !slices.Contains(row.PluginIDs, "synth-probe") {
		t.Fatalf("stored probe-row plugin_id/plugin_ids = %q/%v, want synth-probe/[synth-probe]", row.PluginID, row.PluginIDs)
	}
	if got := matchPlatformPlugins(host, row); !slices.Contains(got, "synth-probe") {
		t.Fatalf("matchPlatformPlugins should hit owner synth-probe without forward/quota caps, got %v", got)
	}

	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundUp := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "probe-row" {
			foundUp = true
			if !slices.Contains(up.GetPluginIds(), "synth-probe") {
				t.Fatalf("ListUpstreams probe-row plugin_ids = %v, want synth-probe", up.GetPluginIds())
			}
		}
	}
	if !foundUp {
		t.Fatal("ListUpstreams should include probe-row")
	}
}
