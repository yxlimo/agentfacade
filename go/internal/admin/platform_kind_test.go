package admin

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// platform_kind_test.go — UpdatePlatform 的 kind 方言面：
//   ① 非插件平台带合法 kind：写入行、响应与 GetPlatformFull 回读一致，其它字段不动；
//   ② 没带 kind：保持原 kind；
//   ③ 非法 / 空 kind：拒绝且数据库一字不动；
//   ④ 插件注册平台带 kind：PLATFORM_KIND_FIXED 拒绝且数据库一字不动；
//   ⑤ 改名分支同时改 kind：新 id 行带上新 kind，其它字段保留。

func primaryIDOf(t *testing.T, st *store.Store, route string) int64 {
	t.Helper()
	row, found, err := st.GetPlatformFull(context.Background(), route)
	if err != nil || !found {
		t.Fatalf("primaryIDOf(%s): found=%v err=%v", route, found, err)
	}
	return row.ID
}

func seedDialectKindPlatform(t *testing.T, st *store.Store, id, kind string) store.PlatformRow {
	t.Helper()
	now := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	row := store.PlatformRow{
		RouteAddress: id, Label: "Old " + id, BaseURL: "https://example.com/v1",
		Models:           `{"items":["m-1"],"traits":{},"fetchedAt":0}`,
		TraitsFromCommon: true, Kind: kind, Region: "cn",
		Headers:   `[{"name":"X-Old","value":"1"}]`,
		CreatedAt: now, UpdatedAt: now,
		ModelsURL: "https://example.com/list",
	}
	if err := st.InsertPlatform(context.Background(), row); err != nil {
		t.Fatalf("InsertPlatform(%s): %v", id, err)
	}
	return row
}

func TestUpdatePlatformKindPersists(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seed := seedDialectKindPlatform(t, st, "plat-kind", "openai")

	kind := "anthropic"
	resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-kind"),
		Id:        "plat-kind", Kind: &kind, Label: "Kind Changed",
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(改 kind): %v", err)
	}
	if got := resp.Msg.GetPlatform().GetKind(); got != kind {
		t.Fatalf("响应 kind = %q，想要 %q", got, kind)
	}
	if got := resp.Msg.GetPlatform().GetLabel(); got != "Kind Changed" {
		t.Fatalf("响应 label = %q，想要 Kind Changed", got)
	}

	row, found, err := st.GetPlatformFull(ctx, "plat-kind")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	if row.Kind != kind {
		t.Fatalf("落盘 kind = %q，想要 %q", row.Kind, kind)
	}
	if row.Label != "Kind Changed" {
		t.Fatalf("落盘 label = %q，想要 Kind Changed", row.Label)
	}
	if row.BaseURL != seed.BaseURL || row.ModelsURL != seed.ModelsURL ||
		row.Headers != seed.Headers || row.Models != seed.Models ||
		row.Region != seed.Region || !row.CreatedAt.Equal(seed.CreatedAt) ||
		row.TraitsFromCommon != seed.TraitsFromCommon {
		t.Fatalf("改 kind 不应破坏其它字段: got=%+v seed=%+v", row, seed)
	}
}

func TestUpdatePlatformWithoutKindKeepsExisting(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedDialectKindPlatform(t, st, "plat-keep", "openai")

	resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-keep"),
		Id:        "plat-keep", Label: "Only Label",
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(不带 kind): %v", err)
	}
	if got := resp.Msg.GetPlatform().GetKind(); got != "openai" {
		t.Fatalf("响应 kind 应保持 openai，实 %q", got)
	}
	row, found, err := st.GetPlatformFull(ctx, "plat-keep")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	if row.Kind != "openai" {
		t.Fatalf("没带 kind 应保持 openai，实 %q", row.Kind)
	}
	if row.Label != "Only Label" {
		t.Fatalf("label 应更新，实 %q", row.Label)
	}
}

func TestUpdatePlatformKindRejectsInvalid(t *testing.T) {
	cases := []struct{ name, value string }{
		{"empty", ""},
		{"blank", "   "},
		{"plugin-kind", "qoder"},
		{"uppercase", "OpenAI"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			svc, st := seedModelsURLService(t)
			ctx := context.Background()
			seed := seedDialectKindPlatform(t, st, "plat-bad", "openai")

			want := c.value
			_, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
				PrimaryId: primaryIDOf(t, st, "plat-bad"),
				Id:        "plat-bad", Kind: &want, Label: "Should Not Save",
			}))
			if err == nil {
				t.Fatalf("非法 kind %q 应被拒", c.value)
			}
			if got := connect.CodeOf(err); got != connect.CodeInvalidArgument {
				t.Fatalf("kind %q 错误码 = %v，想要 InvalidArgument（%v）", c.value, got, err)
			}
			row, found, gerr := st.GetPlatformFull(ctx, "plat-bad")
			if gerr != nil || !found {
				t.Fatalf("GetPlatformFull: found=%v err=%v", found, gerr)
			}
			if row.Kind != seed.Kind || row.Label != seed.Label {
				t.Fatalf("拒绝后不得改数据: kind=%q label=%q", row.Kind, row.Label)
			}
		})
	}
}

func TestUpdatePlatformKindRejectedForPluginPlatform(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "synth-fwd", Label: "Synth", Kind: "synthfwd",
	})); err != nil {
		t.Fatalf("AddPlatform(plugin preset): %v", err)
	}
	before, found, err := st.GetPlatformFull(ctx, "synth-fwd")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(before): found=%v err=%v", found, err)
	}

	kind := "openai"
	_, err = svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "synth-fwd"),
		Id:        "synth-fwd", Kind: &kind, Label: "Should Not Save",
	}))
	if err == nil {
		t.Fatalf("插件注册平台改 kind 应被拒")
	}
	if got := connect.CodeOf(err); got != connect.CodeFailedPrecondition {
		t.Fatalf("错误码 = %v，想要 FailedPrecondition（%v）", got, err)
	}
	if !strings.Contains(err.Error(), "固定") || !strings.Contains(err.Error(), "插件") {
		t.Fatalf("错误消息应说明插件类型固定，实 %q", err.Error())
	}
	after, found, err := st.GetPlatformFull(ctx, "synth-fwd")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(after): found=%v err=%v", found, err)
	}
	if after.Kind != before.Kind || after.Label != before.Label {
		t.Fatalf("拒绝后不得改数据: before=%+v after=%+v", before, after)
	}
}

func TestUpdatePlatformKindWithRename(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seed := seedDialectKindPlatform(t, st, "plat-rename-kind", "openai")

	newID := "plat-renamed-kind"
	kind := "responses"
	resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-rename-kind"),
		Id:        "plat-rename-kind", RouteAddress: &newID, Label: "Renamed", Kind: &kind,
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(改名+改 kind): %v", err)
	}
	if resp.Msg.GetPlatform().GetId() != newID || resp.Msg.GetPlatform().GetKind() != kind {
		t.Fatalf("响应 = id %q kind %q，想要 %q / %q",
			resp.Msg.GetPlatform().GetId(), resp.Msg.GetPlatform().GetKind(), newID, kind)
	}
	if _, found, err := st.GetPlatformFull(ctx, "plat-rename-kind"); err != nil || found {
		t.Fatalf("旧 id 应不存在: found=%v err=%v", found, err)
	}
	row, found, err := st.GetPlatformFull(ctx, newID)
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(新 id): found=%v err=%v", found, err)
	}
	if row.Kind != kind || row.Label != "Renamed" {
		t.Fatalf("新行应带新 kind 与 label: %+v", row)
	}
	if row.BaseURL != seed.BaseURL || row.ModelsURL != seed.ModelsURL ||
		row.Headers != seed.Headers || row.Models != seed.Models ||
		row.Region != seed.Region || !row.CreatedAt.Equal(seed.CreatedAt) {
		t.Fatalf("改名+改 kind 不应破坏其它字段: got=%+v seed=%+v", row, seed)
	}
}
