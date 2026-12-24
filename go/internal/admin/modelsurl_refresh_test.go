package admin

// modelsurl_refresh_test.go — models_url 端到端（面板真实链路形态）：
// AddPlatform RPC 带 models_url 落行 → RefreshPlatformModels 应打该完整 URL。
// 与 modelsurl_test.go 同包同风格；直写 store 的单测覆盖不到 RPC 入参→落行这一段。

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// TestRefreshModelsAfterAddWithCustomURL 钉「建平台单里带的 models_url 真的落行并生效」：
// 走 AddPlatform RPC（面板真实形态）带 models_url，再刷新，目录必须打自定义路径。
func TestRefreshModelsAfterAddWithCustomURL(t *testing.T) {
	up := &modelUpstream{model: "m-addcustom"}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	// 面板建平台：models_url 与 base_url 一起进单。
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-addcustom", Label: "AddCustom", Kind: "api", Bases: map[string]string{"chat": srv.URL + "/v1"}, DefaultProtocol: "chat",
		ModelsUrl: srv.URL + "/custom/list",
	})); err != nil {
		t.Fatalf("AddPlatform(带 models_url): %v", err)
	}

	// 账号 + 推理 key（刷新取「首个启用账号」的 key）。
	// 账号 + 推理 key（刷新取「首个启用账号」的 key）；平台已由 AddPlatform 建行。
	seedAccountWithKey(t, st, "plat-addcustom")
	resp := refreshModels(t, svc, "plat-addcustom")
	if !resp.GetOk() {
		t.Fatalf("自定义 URL 刷新应成功，message=%q", resp.GetMessage())
	}
	if got := up.joined(); got != "/custom/list" {
		t.Fatalf("AddPlatform 带的 models_url 应让刷新打 /custom/list，实打 %q", got)
	}
	if len(resp.GetModels()) != 1 || resp.GetModels()[0] != "m-addcustom" {
		t.Fatalf("应回读上游目录 [m-addcustom]，实 %v", resp.GetModels())
	}
}

// seedAccountWithKey 只补「账号 + 推理 key」：平台行已由 AddPlatform 建好，
// 这里不再插平台，只让 RefreshPlatformModels 有 key 可用。
func seedAccountWithKey(t *testing.T, st *store.Store, platformID string) {
	t.Helper()
	ctx := context.Background()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-" + platformID, Platform: platformID, Alias: platformID, Enabled: true, Weight: 100,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	raw, _ := json.Marshal(map[string]string{"apiKey": "sk-test"})
	if err := st.UpsertSecret(ctx, keySecretID("acct-"+platformID, "key"), "key", string(raw)); err != nil {
		t.Fatalf("UpsertSecret: %v", err)
	}
}

// TestRefreshModelsErrorShowsStatusAndURL 钉「刷新失败时 message 带状态码与自定义 URL，且脱敏」：
// 假上游只认 /custom/list 但回 401，刷新应失败，message 含 401 与自定义 URL 子串，
// 且不含假 key 字面（scrubCredentialText 脱敏）。
func TestRefreshModelsErrorShowsStatusAndURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/custom/list" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-errmsg", Label: "ErrMsg", Kind: "api", Bases: map[string]string{"chat": srv.URL + "/v1"}, DefaultProtocol: "chat",
		ModelsUrl: srv.URL + "/custom/list",
	})); err != nil {
		t.Fatalf("AddPlatform(带 models_url): %v", err)
	}
	seedAccountWithKey(t, st, "plat-errmsg")

	resp := refreshModels(t, svc, "plat-errmsg")
	if resp.GetOk() {
		t.Fatalf("401 应刷新失败，message=%q", resp.GetMessage())
	}
	msg := resp.GetMessage()
	if !strings.Contains(msg, "401") {
		t.Fatalf("message 应含状态码 401，实 %q", msg)
	}
	if !strings.Contains(msg, "/custom/list") {
		t.Fatalf("message 应含自定义 URL 子串 /custom/list，实 %q", msg)
	}
	if strings.Contains(msg, "sk-test") {
		t.Fatalf("message 不应含假 key 字面 sk-test，实 %q", msg)
	}
}
