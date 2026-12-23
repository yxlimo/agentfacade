package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func openOrderTestStore(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return st, ctx
}

func seedOrderPlatform(t *testing.T, st *store.Store, ctx context.Context, platID, models string, traitsFromCommon bool) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: "https://" + platID + ".example/v1",
		Models: models, Kind: "openai", TraitsFromCommon: traitsFromCommon,
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform %s: %v", platID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: platID + "-acct", Platform: platID, Alias: platID, Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider %s: %v", platID, err)
	}
}

func catalogByID(models []catalogModel) map[string]catalogModel {
	out := map[string]catalogModel{}
	for _, m := range models {
		out[m.ID] = m
	}
	return out
}

// TestEffectivePlatformCatalogOverridePrecedence pins the fixed layer order:
//
//	1 人工元数据 override > 2 平台行 traits > 3 代码表 > 4 共性表（开关打开） > 最小形状
//
// User override wins on fields it writes, row traits keep fields the override
// did not write, and the common table only fills still-missing fields (never
// an explicit false/0/[] from earlier layers).
func TestEffectivePlatformCatalogOverridePrecedence(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedOrderPlatform(t, st, ctx, "order-plat",
		`{"items":["deepseek-v4.1-flash","row-only"],"traits":{"deepseek-v4.1-flash":{"contextWindow":123,"toolCall":false}}}`,
		true)
	if err := st.UpsertOverrides(ctx, "order-plat", []store.OverrideRow{
		{PlatformID: "order-plat", ModelID: "deepseek-v4.1-flash", Data: `{"displayName":"OV Override","contextWindow":777}`},
		{PlatformID: "order-plat", ModelID: "custom-y", Data: `{"displayName":"Custom Y"}`},
		{PlatformID: "order-plat", ModelID: "custom-z", Data: `{"displayName":"Custom Z"}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	svc := &service{deps: Server{Token: "test", Providers: st}}
	plat, found, err := st.GetPlatformFull(ctx, "order-plat")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	accounts, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	models, err := svc.effectivePlatformCatalog(ctx, st, plat, accounts)
	if err != nil {
		t.Fatalf("effectivePlatformCatalog: %v", err)
	}
	if len(models) != 4 {
		t.Fatalf("computed models = %+v, want 4 (2 base + 2 override-only)", models)
	}
	if models[0].ID != "deepseek-v4.1-flash" || models[1].ID != "row-only" ||
		models[2].ID != "custom-y" || models[3].ID != "custom-z" {
		t.Fatalf("model order = %v, want base order then override-only id order", catalogModelIDs(models))
	}
	byID := catalogByID(models)
	base := byID["deepseek-v4.1-flash"]
	if base.DisplayName != "OV Override" {
		t.Fatalf("displayName = %q, want override wins over base", base.DisplayName)
	}
	if base.ContextWindow == nil || *base.ContextWindow != 777 {
		t.Fatalf("contextWindow = %v, want 777 (override > row 123 > common 1000000)", base.ContextWindow)
	}
	// Row explicitly said toolCall=false; common table says true but must not win.
	if base.ToolCall == nil || *base.ToolCall != false {
		t.Fatalf("toolCall = %v, want explicit row false preserved over common table", base.ToolCall)
	}
	// Fields absent from row and override come from the common table.
	if base.MaxOutputTokens == nil || *base.MaxOutputTokens != 384000 {
		t.Fatalf("maxOutputTokens = %v, want common 384000", base.MaxOutputTokens)
	}
	if base.Reasoning == nil || *base.Reasoning != true {
		t.Fatalf("reasoning = %v, want common true", base.Reasoning)
	}
	if len(base.EffortOptions) != 3 || base.EffortOptions[0] != "low" || base.EffortOptions[2] != "max" {
		t.Fatalf("effortOptions = %v, want common [low high max]", base.EffortOptions)
	}
	rowOnly := byID["row-only"]
	if rowOnly.ContextWindow != nil || rowOnly.Reasoning != nil {
		t.Fatalf("unknown model must stay minimal shape, got %+v", rowOnly)
	}

	// traitsFromCommon=false: the common table is not consulted.
	st2, ctx2 := openOrderTestStore(t)
	seedOrderPlatform(t, st2, ctx2, "no-common", `{"items":["deepseek-v4.1-flash"]}`, false)
	svc2 := &service{deps: Server{Token: "test", Providers: st2}}
	plat2, _, _ := st2.GetPlatformFull(ctx2, "no-common")
	accounts2, _ := st2.ListProviders(ctx2)
	models2, err := svc2.effectivePlatformCatalog(ctx2, st2, plat2, accounts2)
	if err != nil {
		t.Fatalf("effectivePlatformCatalog no-common: %v", err)
	}
	if len(models2) != 1 || models2[0].ContextWindow != nil {
		t.Fatalf("traitsFromCommon=false must not fill common traits, got %+v", models2)
	}
}

// TestListUpstreamsAndListModelsReturnComputedCatalog pins that backend
// responses are the computed result (override-only models included), not the
// raw platform row JSON.
func TestListUpstreamsAndListModelsReturnComputedCatalog(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedOrderPlatform(t, st, ctx, "ov-response",
		`{"items":["deepseek-v4.1-flash"]}`,
		true)
	if err := st.UpsertOverrides(ctx, "ov-response", []store.OverrideRow{
		{PlatformID: "ov-response", ModelID: "custom-a", Data: `{"displayName":"Custom A","contextWindow":4096}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	svc := NewService(Server{Token: "test", Providers: st})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	var up *adminv1.Upstream
	for _, u := range resp.Msg.GetUpstreams() {
		if u.GetId() == "ov-response" {
			up = u
		}
	}
	if up == nil {
		t.Fatal("ListUpstreams missing ov-response")
	}
	gotModels := up.GetModels()
	if len(gotModels) != 2 || gotModels[0] != "deepseek-v4.1-flash" || gotModels[1] != "custom-a" {
		t.Fatalf("ListUpstreams.models = %v, want computed [deepseek-v4.1-flash custom-a]", gotModels)
	}
	if up.GetModelCount() != 2 {
		t.Fatalf("ListUpstreams.modelCount = %d, want computed 2", up.GetModelCount())
	}

	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "ov-response"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(modelsResp.Msg.GetModels()) != 2 {
		t.Fatalf("ListModels = %+v, want 2 computed models", modelsResp.Msg.GetModels())
	}
	found := false
	for _, m := range modelsResp.Msg.GetModels() {
		if m.GetId() == "custom-a" {
			found = true
			if m.GetDisplayName() != "Custom A" || m.GetContextWindow() != 4096 {
				t.Fatalf("custom-a = %+v, want override metadata", m)
			}
		}
	}
	if !found {
		t.Fatal("ListModels missing override-only custom-a")
	}
}

// TestSeedAndSeededModelsIncludeOverrides pins the seeded Published map and
// ListSeededModels use the computed catalog (override-only models included).
func TestSeedAndSeededModelsIncludeOverrides(t *testing.T) {
	svc, st, catalog := seedCatalogService(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "seed-ov", Label: "Seed Override", BaseURL: "https://seed-ov.example/v1",
		Kind: "openai", Models: `{"items":["seed-row"]}`,
		TraitsFromCommon: true, Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "seed-ov-acct", Platform: "seed-ov", Alias: "seed-ov", Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:seed-ov-acct:key", "api_key", `{"apiKey":"sk-seed"}`); err != nil {
		t.Fatalf("UpsertSecret: %v", err)
	}
	if err := st.UpsertOverrides(ctx, "seed-ov", []store.OverrideRow{
		{PlatformID: "seed-ov", ModelID: "seed-override", Data: `{"displayName":"Seed Override Model"}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	svc.SeedCatalogAtStartup(ctx)
	seeded := catalog.SeededPublished()
	if _, ok := seeded["seed-override"]; !ok {
		t.Fatalf("SeededPublished missing override-only model, keys=%v", mapKeys(seeded))
	}
	infos := svc.ListSeededModels(ctx)
	seen := map[string]bool{}
	for _, in := range infos {
		seen[in.ID] = true
	}
	if !seen["seed-override"] || !seen["seed-row"] {
		t.Fatalf("ListSeededModels = %+v, want seed-row and seed-override", infos)
	}
}

func mapKeys(m map[string][]pipeline.Target) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// TestCommonTraitsLookupMatchesTS pins the embedded common table lookup
// (normalization/approximation) used as layer 4.
func TestCommonTraitsLookupMatchesTS(t *testing.T) {
	got, ok := commonTraitsOf("deepseek-v4.1-flash")
	if !ok || !got.hasContextWindow || got.contextWindow != 1000000 || got.maxOutputTokens != 384000 {
		t.Fatalf("deepseek-v4.1-flash = %+v ok=%v, want 1000000/384000", got, ok)
	}
	if _, ok := commonTraitsOf("no-such-model-xyz"); ok {
		t.Fatal("unknown id must not resolve")
	}
	approx, ok := commonTraitsOf("xopdeepseekv4flash0731")
	ref, refOK := commonTraitsOf("deepseek-v4-flash")
	if !ok || !refOK || approx.contextWindow != ref.contextWindow {
		t.Fatalf("approximation xopdeepseekv4flash0731 = %+v (ok=%v), want %+v", approx, ok, ref)
	}
}

// TestCommonTraitsLookupRecognizesDatedModelID pins the TS date/version-tail
// normalization: deepseek-v4.1-flash-1214 normalizes to deepseek-v4.1-flash's
// table key and resolves to the same traits, while v4 and v4.1 stay distinct.
func TestCommonTraitsLookupRecognizesDatedModelID(t *testing.T) {
	if got := normalizeCommonModelID("deepseek-v4.1-flash-1214"); got != "deepseek-v4-1-flash" {
		t.Fatalf("normalize(deepseek-v4.1-flash-1214) = %q, want deepseek-v4-1-flash", got)
	}
	base, ok := commonTraitsOf("deepseek-v4.1-flash")
	if !ok || !base.hasContextWindow || base.contextWindow != 1000000 || base.maxOutputTokens != 384000 {
		t.Fatalf("base deepseek-v4.1-flash = %+v ok=%v, want 1000000/384000", base, ok)
	}
	for _, id := range []string{
		"deepseek-v4.1-flash-1214",
		"nvidia/deepseek-v4.1-flash-1017",
		"DeepSeek-V4.1-Flash-1214",
	} {
		got, ok := commonTraitsOf(id)
		if !ok || got.contextWindow != base.contextWindow || got.maxOutputTokens != base.maxOutputTokens ||
			got.reasoning != base.reasoning || got.toolCall != base.toolCall || len(got.efforts) != len(base.efforts) {
			t.Fatalf("%s = %+v ok=%v, want same traits as base %+v", id, got, ok, base)
		}
	}
	v4, ok := commonTraitsOf("deepseek-v4-flash")
	if !ok || v4.contextWindow != 1048576 {
		t.Fatalf("deepseek-v4-flash = %+v ok=%v, want its own 1048576 window", v4, ok)
	}
	if _, ok := commonTraitsOf("deepseek-v4"); ok {
		t.Fatal("a shorter prefix of a real key must not match")
	}
}

// TestListUpstreamsAndListModelsFillCommonTraitsForDatedModel walks the real
// computed-catalog chain: a platform row listing deepseek-v4.1-flash-1214 with
// traitsFromCommon on must publish the common table's capabilities (layer 4),
// and the model id itself stays as the row spells it.
func TestListUpstreamsAndListModelsFillCommonTraitsForDatedModel(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedOrderPlatform(t, st, ctx, "dated-common", `{"items":["deepseek-v4.1-flash-1214"]}`, true)
	svc := NewService(Server{Token: "test", Providers: st})

	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	var up *adminv1.Upstream
	for _, u := range resp.Msg.GetUpstreams() {
		if u.GetId() == "dated-common" {
			up = u
		}
	}
	if up == nil {
		t.Fatal("ListUpstreams missing dated-common")
	}
	if got := up.GetModels(); len(got) != 1 || got[0] != "deepseek-v4.1-flash-1214" {
		t.Fatalf("ListUpstreams.models = %v, want the row's model id", got)
	}

	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "dated-common"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(modelsResp.Msg.GetModels()) != 1 {
		t.Fatalf("ListModels = %+v, want 1 model", modelsResp.Msg.GetModels())
	}
	m := modelsResp.Msg.GetModels()[0]
	if m.GetId() != "deepseek-v4.1-flash-1214" {
		t.Fatalf("model id = %q, want row id", m.GetId())
	}
	if m.GetContextWindow() != 1000000 || m.GetMaxOutputTokens() != 384000 || !m.GetReasoning() || !m.GetToolCall() {
		t.Fatalf("model traits = %+v, want common table values (1000000/384000/true/true)", m)
	}
	if efforts := m.GetEffortOptions(); len(efforts) != 3 || efforts[0] != "low" || efforts[2] != "max" {
		t.Fatalf("effortOptions = %v, want [low high max]", efforts)
	}

	// The seeded directory (catalog refresh face) reads the same computed
	// catalog, so it reports the common traits too.
	seeded := svc.ListSeededModels(ctx)
	var found bool
	for _, info := range seeded {
		if info.ID != "deepseek-v4.1-flash-1214" {
			continue
		}
		found = true
		if !info.HasTraits {
			t.Fatalf("seeded %s has no traits", info.ID)
		}
		if got, _ := info.Traits["contextWindow"].(float64); got != 1000000 {
			t.Fatalf("seeded contextWindow = %v, want 1000000", info.Traits["contextWindow"])
		}
		return
	}
	if !found {
		t.Fatalf("ListSeededModels missing deepseek-v4.1-flash-1214: %+v", seeded)
	}
}
