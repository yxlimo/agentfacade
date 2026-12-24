package admin

// modelsurl_test.go — 平台可选「模型接口 URL」验收：
//   ① 不填走默认行为（base + /models），现行不回归；
//   ② 填了走完整 URL 整段替换、不拼 /models（目录刷新面 + 凭据测试面共用 helper）；
//   ③ UpdatePlatform 改/清后 ListUpstreams 回读一致（含清空回默认）；
//   ④ 非法 models_url 拒绝；模拟端预置行忽略该格。
// 变异（helper 恒拼 base+/models 令 ② 变红）见交付报告，未在此落代码。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// modelUpstream 记录打到的路径并回一份 OpenAI 形状的模型目录。
type modelUpstream struct {
	paths []string
	model string
}

func (m *modelUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.paths = append(m.paths, r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"data":[{"id":%q}]}`, m.model)
	})
}

func (m *modelUpstream) joined() string { return strings.Join(m.paths, ",") }

// seedModelsURLService 装配：开库迁移 + service（无插件宿主，平台面只需 store）。
func seedModelsURLService(t *testing.T) (*service, *store.Store) {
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
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: syntheticPluginLister(t)}}
	return svc, st
}

// seedPlatformWithKey 直写一行开放平台 + 一个账号 + 推理 key 秘密行，
// 让 RefreshPlatformModels 能真走「取首个启用账号 key → 打上游」全链。
func seedPlatformWithKey(t *testing.T, st *store.Store, id, baseURL, modelsURL string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: baseURL, Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: "openai", Headers: "[]",
		CreatedAt: now, UpdatedAt: now, ModelsURL: modelsURL,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-" + id, Platform: id, Alias: id, Enabled: true, Weight: 100,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	raw, _ := json.Marshal(map[string]string{"apiKey": "sk-test"})
	if err := st.UpsertSecret(ctx, keySecretID("acct-"+id, "key"), "key", string(raw)); err != nil {
		t.Fatalf("UpsertSecret: %v", err)
	}
}

func refreshModels(t *testing.T, svc *service, id string) *adminv1.RefreshPlatformModelsResponse {
	t.Helper()
	resp, err := svc.RefreshPlatformModels(context.Background(), connect.NewRequest(
		&adminv1.RefreshPlatformModelsRequest{PlatformId: id}))
	if err != nil {
		t.Fatalf("RefreshPlatformModels(%s): %v", id, err)
	}
	return resp.Msg
}

// ① 默认行为：无 models_url 时目录刷新打 <base>/models。
func TestRefreshModelsDefaultPath(t *testing.T) {
	up := &modelUpstream{model: "m-default"}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	svc, st := seedModelsURLService(t)
	seedPlatformWithKey(t, st, "plat-default", srv.URL+"/v1", "")

	resp := refreshModels(t, svc, "plat-default")
	if !resp.GetOk() {
		t.Fatalf("默认刷新应成功，message=%q", resp.GetMessage())
	}
	if got := up.joined(); got != "/v1/models" {
		t.Fatalf("默认应打 /v1/models，实打 %q", got)
	}
	if len(resp.GetModels()) != 1 || resp.GetModels()[0] != "m-default" {
		t.Fatalf("应回读上游目录 [m-default]，实 %v", resp.GetModels())
	}
}

// ② 有 models_url：刷新打该完整 URL，且不拼 /models。
func TestRefreshModelsCustomURL(t *testing.T) {
	up := &modelUpstream{model: "m-custom"}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	svc, st := seedModelsURLService(t)
	seedPlatformWithKey(t, st, "plat-custom", srv.URL+"/v1", srv.URL+"/custom/list")

	resp := refreshModels(t, svc, "plat-custom")
	if !resp.GetOk() {
		t.Fatalf("自定义 URL 刷新应成功，message=%q", resp.GetMessage())
	}
	if got := up.joined(); got != "/custom/list" {
		t.Fatalf("应打完整 URL /custom/list（不拼 /models），实打 %q", got)
	}
}

// ②b 凭据测试面（accounts fetchModelList）同走 helper：有 models_url 时打完整 URL。
func TestFetchModelListCustomURL(t *testing.T) {
	up := &modelUpstream{model: "m-key"}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	ids, err := fetchModelList(context.Background(), modelsURL(srv.URL+"/k/list", srv.URL+"/v1"), "sk-test")
	if err != nil {
		t.Fatalf("fetchModelList: %v", err)
	}
	if got := up.joined(); got != "/k/list" {
		t.Fatalf("凭据面应打 /k/list，实打 %q", got)
	}
	if len(ids) != 1 || ids[0] != "m-key" {
		t.Fatalf("应回 [m-key]，实 %v", ids)
	}
}

// helper 纯逻辑：优先 models_url、空回默认、base 尾斜杠修剪。
func TestModelsURLHelper(t *testing.T) {
	cases := []struct{ murl, base, want string }{
		{"", "https://x/v1", "https://x/v1/models"},
		{"", "https://x/v1/", "https://x/v1/models"},
		{"https://y/list", "https://x/v1", "https://y/list"},
		{"  https://y/list  ", "https://x/v1", "https://y/list"},
		{"   ", "https://x/v1/", "https://x/v1/models"},
	}
	for _, c := range cases {
		if got := modelsURL(c.murl, c.base); got != c.want {
			t.Fatalf("modelsURL(%q,%q) = %q, want %q", c.murl, c.base, got, c.want)
		}
	}
}

// ③ UpdatePlatform 改/清 models_url 后 ListUpstreams 回读一致（含清空回默认）。
func TestUpdateModelsURLRoundTrip(t *testing.T) {
	up := &modelUpstream{model: "m-rt"}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "plat-rt", srv.URL+"/v1", "")

	upstreamModelsURL := func() string {
		resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
		if err != nil {
			t.Fatalf("ListUpstreams: %v", err)
		}
		for _, u := range resp.Msg.GetUpstreams() {
			if u.GetId() == "plat-rt" {
				return u.GetModelsUrl()
			}
		}
		t.Fatalf("ListUpstreams 没回 plat-rt")
		return ""
	}
	if got := upstreamModelsURL(); got != "" {
		t.Fatalf("初始应为空（走默认），实 %q", got)
	}

	custom := srv.URL + "/custom/list"
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-rt"),
		Id:        "plat-rt", Label: "plat-rt", ModelsUrl: &custom,
	})); err != nil {
		t.Fatalf("UpdatePlatform(设 models_url): %v", err)
	}
	if got := upstreamModelsURL(); got != custom {
		t.Fatalf("设后 ListUpstreams 应回 %q，实 %q", custom, got)
	}

	// 清空（给了空串）→ 回默认：ListUpstreams 空 + 刷新打 /v1/models。
	empty := ""
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-rt"),
		Id:        "plat-rt", Label: "plat-rt", ModelsUrl: &empty,
	})); err != nil {
		t.Fatalf("UpdatePlatform(清 models_url): %v", err)
	}
	if got := upstreamModelsURL(); got != "" {
		t.Fatalf("清空后 ListUpstreams 应回空，实 %q", got)
	}
	up.paths = nil
	resp := refreshModels(t, svc, "plat-rt")
	if !resp.GetOk() {
		t.Fatalf("清空后刷新应成功，message=%q", resp.GetMessage())
	}
	if got := up.joined(); got != "/v1/models" {
		t.Fatalf("清空后应回默认 /v1/models，实打 %q", got)
	}

	// 没给（nil）= 别动：先设回自定义，再不带 models_url 更新 label，应保留。
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-rt"),
		Id:        "plat-rt", Label: "plat-rt", ModelsUrl: &custom,
	})); err != nil {
		t.Fatalf("UpdatePlatform(再设): %v", err)
	}
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-rt"),
		Id:        "plat-rt", Label: "renamed",
	})); err != nil {
		t.Fatalf("UpdatePlatform(不带 models_url): %v", err)
	}
	if got := upstreamModelsURL(); got != custom {
		t.Fatalf("没给应别动，ListUpstreams 应仍回 %q，实 %q", custom, got)
	}
}

// ④ 非法 models_url 拒绝（Add 与 Update 两面）；空串不校验。
func TestModelsURLValidation(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "plat-val", "https://example.com/v1", "")

	for _, bad := range []string{"ftp://x/list", "/relative/path", "https://", "not a url"} {
		v := bad
		if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
			PrimaryId: primaryIDOf(t, st, "plat-val"),
			Id:        "plat-val", Label: "plat-val", ModelsUrl: &v,
		})); err == nil {
			t.Fatalf("非法 models_url %q 应被拒", bad)
		}
	}
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-bad", Label: "Bad", Kind: "api", Bases: map[string]string{"chat": "https://example.com/v1"}, DefaultProtocol: "chat",
		ModelsUrl: "ftp://x/list",
	})); err == nil {
		t.Fatalf("AddPlatform 非法 models_url 应被拒")
	}
	// 合法整段 URL 建行成功且回读一致。
	resp, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-good", Label: "Good", Kind: "api", Bases: map[string]string{"chat": "https://example.com/v1"}, DefaultProtocol: "chat",
		ModelsUrl: "https://example.com/catalog",
	}))
	if err != nil {
		t.Fatalf("AddPlatform 合法 models_url: %v", err)
	}
	_ = resp
	row, found, err := st.GetPlatformFull(ctx, "plat-good")
	if err != nil || !found {
		t.Fatalf("plat-good 行应存在: found=%v err=%v", found, err)
	}
	if row.ModelsURL != "https://example.com/catalog" {
		t.Fatalf("落盘应存整段 URL，实 %q", row.ModelsURL)
	}
}

// ④b 模拟端预置行忽略 models_url（同 base_url 口径：恒空落盘）。
func TestSimulatedIgnoresModelsURL(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	// synth-fwd is a synthetic preset plugin kind; preset id = synth-fwd.
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "synth-fwd", Label: "Synth Forward", Kind: "synthfwd",
		ModelsUrl: "https://example.com/catalog",
	})); err != nil {
		t.Fatalf("AddPlatform(simulated): %v", err)
	}
	row, found, err := st.GetPlatformFull(ctx, "synth-fwd")
	if err != nil || !found {
		t.Fatalf("synth-fwd 预置行应存在: found=%v err=%v", found, err)
	}
	if row.ModelsURL != "" {
		t.Fatalf("模拟端应忽略 models_url（恒空），实 %q", row.ModelsURL)
	}
	// base_url defaults from the matched entry (overridable per row).
	if row.BaseURL != "https://synth-fwd.example/v1" {
		t.Fatalf("plugin row base_url 应默认取条目 defaultBaseUrl，实 %q", row.BaseURL)
	}
}
