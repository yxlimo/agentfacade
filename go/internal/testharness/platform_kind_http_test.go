package testharness_test

// platform_kind_http_test.go — 平台方言 kind 的真实二进制 HTTP e2e：
// 面板 / HTTP 调用 AddPlatform 建 openai 平台，UpdatePlatform 带 kind 改成
// anthropic，响应与随后 ListUpstreams 读回都必须是 anthropic；不带 kind 的
// 更新必须保留原 kind。走真实 AdminService connect 线（adminClient）。

import (
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

func TestHTTPUpdatePlatformKindRoundTrip(t *testing.T) {
	gw := startGW(t, map[string]string{})
	client := adminClient(t, gw)
	ctx := t.Context()

	addResp, err := client.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "plat-dialect", Label: "Dialect", BaseUrl: "https://example.com/v1", Kind: "openai",
	}))
	if err != nil {
		t.Fatalf("AddPlatform: %v", err)
	}
	primaryID := addResp.Msg.GetPlatform().GetPrimaryId()
	if primaryID == 0 {
		t.Fatalf("AddPlatform 应回 primary_id")
	}

	newKind := "anthropic"
	resp, err := client.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryID, Id: "plat-dialect", Label: "Dialect", Kind: &newKind,
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(改 kind): %v", err)
	}
	if got := resp.Msg.GetPlatform().GetKind(); got != newKind {
		t.Fatalf("UpdatePlatform 响应 kind = %q，想要 %q", got, newKind)
	}

	readKind := func() string {
		t.Helper()
		list, err := client.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
		if err != nil {
			t.Fatalf("ListUpstreams: %v", err)
		}
		for _, u := range list.Msg.GetUpstreams() {
			if u.GetId() == "plat-dialect" {
				return u.GetKind()
			}
		}
		t.Fatal("ListUpstreams 没回 plat-dialect")
		return ""
	}
	if got := readKind(); got != newKind {
		t.Fatalf("ListUpstreams 读回 kind = %q，想要 %q", got, newKind)
	}

	// 不带 kind 的更新：保持 anthropic。
	if _, err := client.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryID, Id: "plat-dialect", Label: "Dialect Renamed",
	})); err != nil {
		t.Fatalf("UpdatePlatform(不带 kind): %v", err)
	}
	if got := readKind(); got != newKind {
		t.Fatalf("不带 kind 更新后读回 kind = %q，想要保持 %q", got, newKind)
	}
}
