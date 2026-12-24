package admin

// listupstreams_test.go — ListUpstreams 平台行三格回读（2026-12-15 回归）：
// 面板「新建平台后重开编辑弹窗，名字与注入头没了」的根因是 ListUpstreams
// 组装只填了 Id/Kind/BaseUrl/PluginIds，Label/Headers 未带（ProviderRow 的
// LEFT JOIN 也没 SELECT 这两列）。本用例钉组装面：label/headers/traitsFromCommon
// 原样回（label 空回退 id——TS platformMessage 的口径）；模拟客户端那一族
// headers 照空（TS openRows 的过滤口径）。变异自查（把组装的 Label/Headers
// 改回空应让本用例红）见交付报告，未在此落代码。

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestListUpstreamsCarriesPlatformLabelAndHeaders(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	now := time.Now()

	headersJSON, err := json.Marshal([]headerTemplate{
		{Name: "x-first", Value: "one"},
		{Name: "x-second", Value: "{session-id}"},
	})
	if err != nil {
		t.Fatalf("marshal headers: %v", err)
	}
	// 开放平台行：label + 两条注入头 + traits 开。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "my-gateway", Label: "我的中转站", BaseURL: "https://api.example.com/v1",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "openai",
		Headers: string(headersJSON), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建平台行: %v", err)
	}
	// 模拟客户端行：同款 headers 落盘，但 List 不应报出来。
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "sim-one", Label: "模拟平台", BaseURL: "",
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "synthfwd", PluginID: "synth-fwd",
		Headers: string(headersJSON), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建模拟行: %v", err)
	}
	for _, p := range []struct{ id, platform string }{
		{"acc-gw", "my-gateway"},
		{"acc-sim", "sim-one"},
	} {
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: p.id, Platform: p.platform, Alias: p.id, Enabled: true,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("建账号行 %s: %v", p.id, err)
		}
	}

	setPluginActive(t, svc, "synth-fwd")
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range resp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}

	gw := byID["my-gateway"]
	if gw == nil {
		t.Fatal("ListUpstreams 应包含 my-gateway")
	}
	if gw.GetLabel() != "我的中转站" {
		t.Fatalf("label 应原样回平台行的值，实 %q", gw.GetLabel())
	}
	if !gw.GetTraitsFromCommon() {
		t.Fatal("traitsFromCommon 应原样回平台行的 true")
	}
	if len(gw.GetHeaders()) != 2 {
		t.Fatalf("headers 应回两条，实 %v", gw.GetHeaders())
	}
	if gw.GetHeaders()[0].GetName() != "x-first" || gw.GetHeaders()[0].GetValue() != "one" {
		t.Fatalf("第 1 条头不对: %v", gw.GetHeaders()[0])
	}
	if gw.GetHeaders()[1].GetName() != "x-second" || gw.GetHeaders()[1].GetValue() != "{session-id}" {
		t.Fatalf("第 2 条头不对: %v", gw.GetHeaders()[1])
	}

	sim := byID["sim-one"]
	if sim == nil {
		t.Fatal("ListUpstreams 应包含 sim-one")
	}
	if sim.GetLabel() != "模拟平台" {
		t.Fatalf("模拟行的 label 仍应回平台行值，实 %q", sim.GetLabel())
	}
	if gw.GetPluginRegistered() {
		t.Fatal("my-gateway 不应标记为插件注册平台")
	}
	if !sim.GetPluginRegistered() {
		t.Fatal("sim-one 应标记为插件注册平台")
	}
	if len(sim.GetHeaders()) != 0 {
		t.Fatalf("插件注册平台 headers 应为空，实 %v", sim.GetHeaders())
	}
}

// TestListUpstreamsCarriesPlatformModels 钉 ListUpstreams 把平台行 models
// JSON 的两格（models / modelsFetchedAtMs）原样带回：刷新落库是对的，
// 组装面此前漏填这两格 → 面板 facts 行永远「没拉过」。变异自查（把组装的
// Models/ModelsFetchedAtMs 改回空应让本用例红）见交付报告。
func TestListUpstreamsCarriesPlatformModels(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	now := time.Now()

	models := platformModelsJSON{
		Items:     []string{"gpt-4o", "claude-sonnet-4"},
		Traits:    map[string]modelTraits{},
		FetchedAt: now.UnixMilli(),
	}
	raw, err := json.Marshal(models)
	if err != nil {
		t.Fatalf("marshal models: %v", err)
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "models-gw", Label: "模型平台", BaseURL: "https://api.example.com/v1",
		Models: string(raw), TraitsFromCommon: true, Kind: "openai",
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建平台行: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acc-models", Platform: "models-gw", Alias: "acc-models", Enabled: true,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("建账号行: %v", err)
	}

	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range resp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}
	gw := byID["models-gw"]
	if gw == nil {
		t.Fatal("ListUpstreams 应包含 models-gw")
	}
	if got := gw.GetModels(); len(got) != 2 || got[0] != "gpt-4o" || got[1] != "claude-sonnet-4" {
		t.Fatalf("models 应原样回平台行的值，实 %v", got)
	}
	if gw.GetModelsFetchedAtMs() != models.FetchedAt {
		t.Fatalf("modelsFetchedAtMs 应原样回平台行的值，实 %d", gw.GetModelsFetchedAtMs())
	}
}

// TestListUpstreamsModelCountAndListModelsIncludeOverrides pins custom
// model overrides on a platform whose fetched catalog is empty: ListModels
// must publish them and ListUpstreams.modelCount must count them (the
// panel's GroupPicker reads modelCount).
func TestListUpstreamsModelCountAndListModelsIncludeOverrides(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "ov-platform", Label: "Override 平台", BaseURL: "https://api.example.com/v1",
		Models: emptyModelsJSON(), Kind: "openai", Headers: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "ov-acct", Platform: "ov-platform", Alias: "ov-acct", Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.UpsertOverrides(ctx, "ov-platform", []store.OverrideRow{
		{PlatformID: "ov-platform", ModelID: "custom-a", Data: `{"displayName":"Custom A"}`},
		{PlatformID: "ov-platform", ModelID: "custom-b", Data: `{"displayName":"Custom B"}`},
	}); err != nil {
		t.Fatalf("upsert overrides: %v", err)
	}

	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	var gotCount int32 = -1
	for _, up := range upResp.Msg.GetUpstreams() {
		if up.GetId() == "ov-platform" {
			gotCount = up.GetModelCount()
		}
	}
	if gotCount != 2 {
		t.Fatalf("modelCount = %d, want 2 (override-only models counted)", gotCount)
	}

	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "ov-platform"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	got := map[string]string{}
	for _, m := range modelsResp.Msg.GetModels() {
		got[m.GetId()] = m.GetDisplayName()
	}
	if len(got) != 2 || got["custom-a"] != "Custom A" || got["custom-b"] != "Custom B" {
		t.Fatalf("ListModels = %v, want custom-a/custom-b overrides", got)
	}
}

// TestSetProviderKeysKeepsBlankSlotsAndWritesQuotaFields pins the
// non-destructive credential write: leaving the inference key blank while
// filling quota-plugin fields must keep the existing inference key and
// write the plugin fields (the panel cannot echo secrets back).
func TestSetProviderKeysKeepsBlankSlotsAndWritesQuotaFields(t *testing.T) {
	svc, _, st := seedPluginTable(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "qv-platform", Label: "Quota 平台",
		BaseURL: "https://synth-quota.example/v1", Models: emptyModelsJSON(),
		Kind: "openai", Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "qv-acct", Platform: "qv-platform", Alias: "qv-acct", Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, keySecretID("qv-acct", "key"), "key", `{"apiKey":"sk-old"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("upsert key: %v", err)
	}

	resp, err := svc.SetProviderKeys(ctx, connect.NewRequest(&adminv1.SetProviderKeysRequest{
		UpstreamId: "qv-acct",
		Keys:       []string{"", "cookie-new"}, // privacy:allow — 编造的样例
	}))
	if err != nil {
		t.Fatalf("SetProviderKeys: %v", err)
	}
	if resp.Msg.GetCount() != 1 {
		t.Fatalf("count = %d, want 1 (only the cookie slot written)", resp.Msg.GetCount())
	}
	keyRec, found, err := st.GetSecret(ctx, keySecretID("qv-acct", "key"))
	if err != nil || !found || !strings.Contains(keyRec.Data, "sk-old") { // privacy:allow — 编造的样例
		t.Fatalf("existing inference key was cleared: found=%v data=%q err=%v", found, keyRec.Data, err)
	}
	cookieRec, found, err := st.GetSecret(ctx, keySecretID("qv-acct", "cookie"))
	if err != nil || !found || !strings.Contains(cookieRec.Data, "cookie-new") { // privacy:allow — 编造的样例
		t.Fatalf("quota field not written: found=%v data=%q err=%v", found, cookieRec.Data, err)
	}
}
