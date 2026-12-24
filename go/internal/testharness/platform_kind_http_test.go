package testharness_test

// platform_kind_http_test.go — 平台 kind/protocol 的真实二进制 HTTP e2e：
// 面板调用 AddPlatform 建 api 平台（bases chat+messages，默认 chat），
// UpdatePlatform 改 default_protocol 为 messages，响应与随后
// ListUpstreams 读回都必须是 messages；kind 恒为 api（协议不再是 kind）。
// 不带 default_protocol 的更新必须保留原默认协议。走真实
// AdminService connect 线（adminClient）。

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
		Id: "plat-dialect", Label: "Dialect", Kind: "api",
		Bases:           map[string]string{"chat": "https://example.com/v1", "messages": "https://example.com/anthropic"},
		DefaultProtocol: "chat",
	}))
	if err != nil {
		t.Fatalf("AddPlatform: %v", err)
	}
	primaryID := addResp.Msg.GetPlatform().GetPrimaryId()
	if primaryID == 0 {
		t.Fatalf("AddPlatform 应回 primary_id")
	}
	if got := addResp.Msg.GetPlatform().GetKind(); got != "api" {
		t.Fatalf("AddPlatform kind = %q, want api", got)
	}

	newProto := "messages"
	resp, err := client.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryID, Id: "plat-dialect", Label: "Dialect", DefaultProtocol: &newProto,
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(改 default_protocol): %v", err)
	}
	if got := resp.Msg.GetPlatform().GetDefaultProtocol(); got != newProto {
		t.Fatalf("UpdatePlatform 响应 default_protocol = %q，想要 %q", got, newProto)
	}
	if got := resp.Msg.GetPlatform().GetKind(); got != "api" {
		t.Fatalf("UpdatePlatform 响应 kind = %q，恒为 api", got)
	}

	readProto := func() string {
		t.Helper()
		list, err := client.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
		if err != nil {
			t.Fatalf("ListUpstreams: %v", err)
		}
		for _, u := range list.Msg.GetUpstreams() {
			if u.GetId() == "plat-dialect" {
				if u.GetKind() != "api" {
					t.Fatalf("ListUpstreams kind = %q, want api", u.GetKind())
				}
				return u.GetDefaultProtocol()
			}
		}
		t.Fatal("ListUpstreams 没回 plat-dialect")
		return ""
	}
	if got := readProto(); got != newProto {
		t.Fatalf("ListUpstreams 读回 default_protocol = %q，想要 %q", got, newProto)
	}

	// 不带 default_protocol 的更新：保持 messages。
	if _, err := client.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryID, Id: "plat-dialect", Label: "Dialect Renamed",
	})); err != nil {
		t.Fatalf("UpdatePlatform(不带 default_protocol): %v", err)
	}
	if got := readProto(); got != newProto {
		t.Fatalf("不带 default_protocol 更新后读回 = %q，想要保持 %q", got, newProto)
	}
}
