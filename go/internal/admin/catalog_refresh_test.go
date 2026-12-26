package admin

// catalog_refresh_test.go — 模型目录自动拉整条链用例（派单四件）：
//   ① 启动轮询拉满种：假上游回带 traits 的目录 → RefreshStaleCatalogs
//      → 平台行 models 落库含 traits；播种后 Catalog.Published 含平台
//      id 与完整模型名；ListSeededModels 回这些模型。
//   ② 退避：假上游首轮 500 → 5 分钟内第二轮自动拉不发请求（计数断言），
//      手动 RefreshPlatformModels(force) 仍发。
//   ③ anthropic 族头：kind=anthropic 行拉取时上游收到 x-api-key
//      （不是 Bearer）且带 anthropic-version。

import (
	"connectrpc.com/connect"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// seedCatalogService 装配：svc 带真实 pipeline.Catalog（播种落点）。
func seedCatalogService(t *testing.T) (*service, *store.Store, *pipeline.Catalog) {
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
	catalog := &pipeline.Catalog{Keys: st}
	svc := &service{deps: Server{Token: "test", Providers: st, Catalog: catalog}}
	return svc, st, catalog
}

// TestCatalogStartupPullSeedsAndLists 钉①：启动轮询一轮拉满种。
func TestCatalogStartupPullSeedsAndLists(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"m-alpha","context_length":200000,"max_output_tokens":8192},{"id":"m-beta","context_length":64000}]}`))
	}))
	defer up.Close()

	svc, st, catalog := seedCatalogService(t)
	seedPlatformWithKey(t, st, "plat-auto", up.URL+"/v1", "")

	svc.RefreshStaleCatalogs(context.Background())

	// 平台行 models 落库含 traits。
	row, found, err := st.GetPlatformFull(context.Background(), "plat-auto")
	if err != nil || !found {
		t.Fatalf("plat-auto 行应存在: found=%v err=%v", found, err)
	}
	parsed := parsePlatformModels(row.Models)
	if len(parsed.Items) != 2 || parsed.Items[0] != "m-alpha" {
		t.Fatalf("落库 models 应是 [m-alpha m-beta]，实 %v", parsed.Items)
	}
	if v, ok := parsed.Traits["m-alpha"]["contextWindow"]; !ok {
		t.Fatalf("m-alpha traits 应含 contextWindow，实 %v", parsed.Traits["m-alpha"])
	} else if f, _ := v.(float64); f != 200000 {
		t.Fatalf("m-alpha contextWindow 应 200000，实 %v", v)
	}
	if parsed.FetchedAt <= 0 {
		t.Fatalf("fetchedAt 应已写，实 %d", parsed.FetchedAt)
	}

	// 播种：平台 id 与完整模型名都在 Published 里，Target 的 APIKey
	// 是账号真实推理 key（与 Candidates providers 路径同一套读面）。
	seeded := catalog.SeededPublished()
	for _, key := range []string{"plat-auto", "m-alpha", "m-beta"} {
		ts, ok := seeded[key]
		if !ok || len(ts) == 0 {
			t.Fatalf("播种应含 %q，实 keys=%v", key, keysOf(seeded))
		}
		if ts[0].AccountRef != "acct-plat-auto" {
			t.Fatalf("%q 的 Target.AccountRef 应为 acct-plat-auto，实 %q", key, ts[0].AccountRef)
		}
		if ts[0].APIKey != "sk-test" {
			t.Fatalf("%q 的 Target.APIKey 应为 sk-test，实 %q", key, ts[0].APIKey)
		}
	}

	// /v1/models 数据面：ListSeededModels 回两条，带 traits facts。
	infos := svc.ListSeededModels(context.Background())
	if len(infos) != 2 {
		t.Fatalf("/v1/models 应回 2 个模型，实 %v", infos)
	}
	if infos[0].ID != "m-alpha" || infos[0].OwnedBy != "plat-auto" || !infos[0].HasTraits {
		t.Fatalf("首条应是 m-alpha（owned_by=plat-auto、带 traits），实 %+v", infos[0])
	}
}

// TestCatalogFailureBackoff 钉②：首轮 500 后 5 分钟内自动拉不重问，
// 手动 force 仍发。
func TestCatalogFailureBackoff(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer up.Close()

	svc, st, _ := seedCatalogService(t)
	seedPlatformWithKey(t, st, "plat-backoff", up.URL+"/v1", "")

	svc.RefreshStaleCatalogs(context.Background())
	if got := hits.Load(); got != 1 {
		t.Fatalf("首轮应打 1 次上游，实 %d", got)
	}

	// 退避窗内第二轮：不发请求（目录仍过期，但刚失败过）。
	svc.RefreshStaleCatalogs(context.Background())
	if got := hits.Load(); got != 1 {
		t.Fatalf("退避窗内自动拉不应重打上游，实共 %d 次", got)
	}

	// 手动 force 跳过退避，仍发。
	resp := refreshModels(t, svc, "plat-backoff")
	if resp.GetOk() {
		t.Fatalf("500 后手动刷新仍应失败，实 ok=true message=%q", resp.GetMessage())
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("手动 force 应再打 1 次上游（共 2 次），实 %d", got)
	}
}

// TestCatalogAnthropicAuthHeaders 钉③：kind=anthropic 拉取带
// x-api-key + anthropic-version，不是 Bearer。
func TestCatalogAnthropicAuthHeaders(t *testing.T) {
	var gotAuth, gotKey, gotVersion atomic.Value
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth.Store(r.Header.Get("Authorization"))
		gotKey.Store(r.Header.Get("X-Api-Key"))
		gotVersion.Store(r.Header.Get("Anthropic-Version"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"m-claude"}]}`))
	}))
	defer up.Close()

	svc, st, _ := seedCatalogService(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "plat-anth", Label: "plat-anth", BaseURL: up.URL + "/v1", Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: "anthropic", Headers: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-plat-anth", Platform: "plat-anth", Alias: "plat-anth", Enabled: true, Weight: 100,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	raw, _ := json.Marshal(map[string]string{"apiKey": "sk-ant-test"})
	if err := st.UpsertSecret(ctx, keySecretID("acct-plat-anth", "key"), "key", string(raw)); err != nil {
		t.Fatalf("UpsertSecret: %v", err)
	}

	svc.RefreshStaleCatalogs(ctx)

	if auth, _ := gotAuth.Load().(string); auth != "" {
		t.Fatalf("anthropic 族拉目录不应发 Bearer，实 Authorization=%q", auth)
	}
	if key, _ := gotKey.Load().(string); key != "sk-ant-test" {
		t.Fatalf("应收到 x-api-key=sk-ant-test，实 %q", key)
	}
	if v, _ := gotVersion.Load().(string); v != "2023-06-01" {
		t.Fatalf("应收到 anthropic-version=2023-06-01，实 %q", v)
	}
}

// 刷新后的同轮 ListModels 必须保留上游报的档位：内存里的 traits 是 []string，
// 不能直接喂给只认 JSON 解码形状（[]any）的 dialectCatalogModels。
func TestCatalogRefreshPreservesEffortOptions(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"m-effort","supports_reasoning":true,"supported_efforts":["low","medium","high"]}]}`))
	}))
	defer up.Close()

	svc, st, _ := seedCatalogService(t)
	seedPlatformWithKey(t, st, "plat-efforts", up.URL+"/v1", "")
	resp := refreshModels(t, svc, "plat-efforts")
	if !resp.GetOk() {
		t.Fatalf("刷新应成功，message=%q", resp.GetMessage())
	}
	modelsResp, err := svc.ListModels(context.Background(), connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "plat-efforts"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(modelsResp.Msg.GetModels()) != 1 {
		t.Fatalf("ListModels = %+v, want 1 model", modelsResp.Msg.GetModels())
	}
	efforts := modelsResp.Msg.GetModels()[0].GetEffortOptions()
	if len(efforts) != 3 || efforts[0] != "low" || efforts[1] != "medium" || efforts[2] != "high" {
		t.Fatalf("effortOptions = %v, want [low medium high]", efforts)
	}
}

func keysOf(m map[string][]pipeline.Target) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// 保持 strings 引用（断言文案用不上时 vet 不挂——实际用到的在上面）。
var _ = strings.Contains
