package testharness_test

// models_url_http_test.go — models_url 的 HTTP 级端到端（面板真实链路形态）：
// 真二进制网关 + 假上游（只回自定义路径，默认 /models 回 404）时，
// 面板 AddPlatform 单带 models_url → 刷新目录必须打该自定义路径。
// 断 wire 层（gen/handler 解码）与落行-刷新链；service 层单测在 admin 包。

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	v1connect "agentfacade/gen/agentfacade/admin/v1/v1connect"
	"agentfacade/internal/testharness"
)

// bearerTransport 回每个请求都带面板那枚管理令牌，其余照常转发。
type bearerTransport struct{ token string }

func (b bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	req.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(req)
}

func adminClient(t *testing.T, gw *testharness.Gateway) v1connect.AdminServiceClient {
	t.Helper()
	return v1connect.NewAdminServiceClient(&http.Client{Transport: bearerTransport{token: gw.AdminToken}}, gw.Base)
}

// customOnlyUpstream 只认 /custom/list（回 OpenAI 形状目录），其余全 404——
// 默认路径拉不到目录正是用户报的形状。
func customOnlyUpstream(t *testing.T) (base string, hitPath *string) {
	var path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		if r.URL.Path != "/custom/list" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"data":[{"id":"m-custom"}]}`)
	}))
	t.Cleanup(srv.Close)
	return srv.URL, &path
}

// TestHTTPModelsURLRefreshHitsCustomPath 钉「面板建平台单里的 models_url
// 经 HTTP wire 落到行、刷新打自定义路径」：默认 /models 404 时若 wire
// 丢字段，刷新回 ok=false（打的是默认路径），本条红。
func TestHTTPModelsURLRefreshHitsCustomPath(t *testing.T) {
	upBase, hitPath := customOnlyUpstream(t)

	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    upBase,
		"FACADE_UPSTREAM_DIALECT": "chat",
	})
	client := adminClient(t, gw)

	// 面板建平台：models_url 与 base_url 一起进单（api.ts useAddPlatform 形态）。
	if _, err := client.AddPlatform(t.Context(), connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-http", Label: "HTTPModelsURL", Kind: "api", Bases: map[string]string{"chat": upBase + "/v1"}, DefaultProtocol: "chat",
		ModelsUrl: upBase + "/custom/list",
	})); err != nil {
		t.Fatalf("AddPlatform(带 models_url): %v", err)
	}

	// 一步到位（api.ts 同款三连）：建账号并写入推理 key，刷新才有 key 可用。
	if _, err := client.AddAccount(t.Context(), connect.NewRequest(&adminv1.AddAccountRequest{
		Platform: "plat-http", Alias: "",
	})); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	account := ""
	// 取刚建账号 id：ListAccounts 拿第一个（建完即查）。
	if resp, err := client.ListAccounts(t.Context(), connect.NewRequest(&adminv1.ListAccountsRequest{})); err != nil {
		t.Fatalf("ListAccounts: %v", err)
	} else {
		account = resp.Msg.GetAccounts()[0].GetId()
	}
	if account == "" {
		t.Fatal("ListAccounts 没回账号")
	}
	if _, err := client.SetProviderKeys(t.Context(), connect.NewRequest(&adminv1.SetProviderKeysRequest{
		UpstreamId: account, Keys: []string{"sk-http"},
	})); err != nil {
		t.Fatalf("SetProviderKeys: %v", err)
	}

	resp, err := client.RefreshPlatformModels(t.Context(), connect.NewRequest(
		&adminv1.RefreshPlatformModelsRequest{PlatformId: "plat-http"}))
	if err != nil {
		t.Fatalf("RefreshPlatformModels: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("自定义 URL 刷新应成功，message=%q（默认 404 时这条红 = wire 丢字段）", resp.Msg.GetMessage())
	}
	if got := *hitPath; got != "/custom/list" {
		t.Fatalf("刷新应打 /custom/list，实打 %q", got)
	}
	if len(resp.Msg.GetModels()) != 1 || resp.Msg.GetModels()[0] != "m-custom" {
		t.Fatalf("应回读目录 [m-custom]，实 %v", resp.Msg.GetModels())
	}
}
