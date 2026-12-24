package admin

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// platform_rename_test.go — UpdatePlatform 的 new_id 面：
//   ① 正常改名：响应是新 id，其它字段照常更新，结构化引用全部迁走；
//   ② new_id 缺省 / 空串 / 全空白 / 等于旧 id：不改 id，其余字段照常更新；
//   ③ 非法 / 保留 / 被账号占用 / 已有平台：报错且数据库一字不动；
//   ④ 插件注册的平台：拒绝改名且数据库一字不动。
// 级联表与 usage_event 历史的逐表断言在 store 的 platform_rename_test.go。

func strPtr(v string) *string { return &v }

type platformState struct {
	Platforms      []store.PlatformRow
	Providers      []store.ProviderRow
	Policies       map[string]string
	Pins           map[string]string
	Sessions       []store.SessionMapRow
	Aggregates     []store.AggregateModelRow
	AggregateUsage []store.AggregateUsageRow
	Overrides      map[string][]store.OverrideRow
	Usage          []store.UsageEventRow
}

func snapshotPlatformState(t *testing.T, st *store.Store) platformState {
	t.Helper()
	ctx := context.Background()
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	policies, err := st.ListPlatformPolicies(ctx)
	if err != nil {
		t.Fatalf("ListPlatformPolicies: %v", err)
	}
	pins, err := st.ListPins(ctx)
	if err != nil {
		t.Fatalf("ListPins: %v", err)
	}
	sessions, err := st.ListSessionMap(ctx)
	if err != nil {
		t.Fatalf("ListSessionMap: %v", err)
	}
	aggregates, err := st.ListAggregateModels(ctx)
	if err != nil {
		t.Fatalf("ListAggregateModels: %v", err)
	}
	aggregateUsage, err := st.ListAggregateUsage(ctx)
	if err != nil {
		t.Fatalf("ListAggregateUsage: %v", err)
	}
	overrides := map[string][]store.OverrideRow{}
	for _, p := range platforms {
		rows, err := st.ListOverrides(ctx, p.RouteAddress)
		if err != nil {
			t.Fatalf("ListOverrides(%s): %v", p.RouteAddress, err)
		}
		overrides[p.RouteAddress] = rows
	}
	usage, err := st.ListUsageEvents(ctx, "", "", 0, 0, 0)
	if err != nil {
		t.Fatalf("ListUsageEvents: %v", err)
	}
	return platformState{
		Platforms: platforms, Providers: providers, Policies: policies, Pins: pins,
		Sessions: sessions, Aggregates: aggregates, AggregateUsage: aggregateUsage,
		Overrides: overrides, Usage: usage,
	}
}

func seedRenameRefs(t *testing.T, st *store.Store, platformID string) {
	t.Helper()
	ctx := context.Background()
	if err := st.SetPlatformPolicy(ctx, platformID, "fallback"); err != nil {
		t.Fatalf("SetPlatformPolicy: %v", err)
	}
	if err := st.UpsertOverrides(ctx, platformID, []store.OverrideRow{
		{ModelID: "m-1", Data: `{"contextWindow":1}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	if err := st.SetPin(ctx, platformID, "acct-"+platformID); err != nil {
		t.Fatalf("SetPin: %v", err)
	}
	if err := st.SaveAggregateModel(ctx, store.AggregateModelRow{
		ID: "agg-1", DisplayName: "Agg", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: platformID, UpstreamModel: "u-1", Weight: 1, Position: 1, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("SaveAggregateModel: %v", err)
	}
	if err := st.RecordAggregateUsage(ctx, store.AggregateUsageEntry{
		ModelID: "agg-1", Group: platformID, UpstreamModel: "u-1", Ok: true,
	}); err != nil {
		t.Fatalf("RecordAggregateUsage: %v", err)
	}
}

func TestUpdatePlatformRename(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "plat-old", "https://example.com/v1", "https://example.com/list")
	seedRenameRefs(t, st, "plat-old")

	newID := "plat-new"
	resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "plat-old"),
		Id:        "plat-old", RouteAddress: &newID, Label: "新名字",
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(改名): %v", err)
	}
	if got := resp.Msg.GetPlatform().GetId(); got != newID {
		t.Fatalf("响应 id 应为新 id %q，实 %q", newID, got)
	}
	if got := resp.Msg.GetPlatform().GetLabel(); got != "新名字" {
		t.Fatalf("响应 label 应为新名字，实 %q", got)
	}
	if _, found, err := st.GetPlatformFull(ctx, "plat-old"); err != nil || found {
		t.Fatalf("旧 id 应不存在: found=%v err=%v", found, err)
	}
	row, found, err := st.GetPlatformFull(ctx, newID)
	if err != nil || !found {
		t.Fatalf("新 id 应存在: found=%v err=%v", found, err)
	}
	if row.ModelsURL != "https://example.com/list" {
		t.Fatalf("改名不该丢 models_url，实 %q", row.ModelsURL)
	}
	providers, err := st.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != newID {
		t.Fatalf("provider.platform 应迁到新 id: %+v err=%v", providers, err)
	}
	if policies, err := st.ListPlatformPolicies(ctx); err != nil || len(policies) != 1 || policies[newID] != "fallback" {
		t.Fatalf("platform_policy 应只剩新 id: %v err=%v", policies, err)
	}
	if rows, err := st.ListOverrides(ctx, newID); err != nil || len(rows) != 1 {
		t.Fatalf("platform_model_override 应迁到新 id: %+v err=%v", rows, err)
	}
	if pins, err := st.ListPins(ctx); err != nil || len(pins) != 1 || pins[newID] != "acct-plat-old" {
		t.Fatalf("platform_pin 应迁到新 id: %v err=%v", pins, err)
	}
	aggregates, err := st.ListAggregateModels(ctx)
	if err != nil || len(aggregates) != 1 || len(aggregates[0].Targets) != 1 ||
		aggregates[0].Targets[0].Group != newID {
		t.Fatalf("aggregate_target.group_name 应迁到新 id: %+v err=%v", aggregates, err)
	}
	if aggregateUsage, err := st.ListAggregateUsage(ctx); err != nil || len(aggregateUsage) != 1 || aggregateUsage[0].Group != newID {
		t.Fatalf("aggregate_usage.group_name 应迁到新 id: %+v err=%v", aggregateUsage, err)
	}
}

func TestUpdatePlatformWithoutNewID(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "plat-same", "https://example.com/v1", "")

	cases := []struct {
		name         string
		routeAddress *string
	}{
		{"nil", nil},
		{"same", strPtr("plat-same")},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			label := "label-" + c.name
			resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
				PrimaryId: primaryIDOf(t, st, "plat-same"),
				Id:        "plat-same", RouteAddress: c.routeAddress, Label: label,
			}))
			if err != nil {
				t.Fatalf("UpdatePlatform: %v", err)
			}
			if got := resp.Msg.GetPlatform().GetId(); got != "plat-same" {
				t.Fatalf("id 不应变，实 %q", got)
			}
			if got := resp.Msg.GetPlatform().GetLabel(); got != label {
				t.Fatalf("label 应更新为 %q，实 %q", label, got)
			}
			if row, found, err := st.GetPlatformFull(ctx, "plat-same"); err != nil || !found || row.Label != label {
				t.Fatalf("平台行应仍在旧 id 且 label 已更新: found=%v row=%+v err=%v", found, row, err)
			}
		})
	}
}

func TestUpdatePlatformRenameValidation(t *testing.T) {
	cases := []struct {
		name  string
		newID string
		want  connect.Code
		seed  func(t *testing.T, st *store.Store)
	}{
		{name: "empty", newID: "", want: connect.CodeInvalidArgument},
		{name: "invalid", newID: "Bad_ID", want: connect.CodeInvalidArgument},
		{name: "reserved", newID: "admin", want: connect.CodeInvalidArgument},
		{
			name: "account-id", newID: "acct-taken", want: connect.CodeAlreadyExists,
			seed: func(t *testing.T, st *store.Store) {
				t.Helper()
				now := time.Now()
				if err := st.UpsertProvider(context.Background(), store.ProviderRow{
					ID: "acct-taken", Platform: "plat-keep", Alias: "A", Enabled: true,
					Weight: 100, CreatedAt: now, UpdatedAt: now,
				}); err != nil {
					t.Fatalf("UpsertProvider: %v", err)
				}
			},
		},
		{
			name: "platform-exists", newID: "plat-taken", want: connect.CodeAlreadyExists,
			seed: func(t *testing.T, st *store.Store) {
				t.Helper()
				now := time.Now()
				if err := st.InsertPlatform(context.Background(), store.PlatformRow{
					RouteAddress: "plat-taken", Label: "Taken", BaseURL: "https://taken.example/v1",
					Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: "openai",
					Headers: "[]", CreatedAt: now, UpdatedAt: now,
				}); err != nil {
					t.Fatalf("InsertPlatform: %v", err)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			svc, st := seedModelsURLService(t)
			ctx := context.Background()
			seedPlatformWithKey(t, st, "plat-keep", "https://example.com/v1", "")
			seedRenameRefs(t, st, "plat-keep")
			if c.seed != nil {
				c.seed(t, st)
			}
			before := snapshotPlatformState(t, st)
			newID := c.newID
			_, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
				PrimaryId: primaryIDOf(t, st, "plat-keep"),
				Id:        "plat-keep", RouteAddress: &newID, Label: "改名",
			}))
			if err == nil {
				t.Fatalf("new_id %q 应被拒", c.newID)
			}
			if got := connect.CodeOf(err); got != c.want {
				t.Fatalf("new_id %q 错误码 = %v，想要 %v（%v）", c.newID, got, c.want, err)
			}
			after := snapshotPlatformState(t, st)
			if !reflect.DeepEqual(before, after) {
				t.Fatalf("校验失败不得改数据:\nbefore=%#v\nafter=%#v", before, after)
			}
		})
	}
}

func TestUpdatePlatformRenameRejectedForPlugin(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "synth-fwd", Label: "Synth", Kind: "synthfwd",
	})); err != nil {
		t.Fatalf("AddPlatform(plugin preset): %v", err)
	}
	before := snapshotPlatformState(t, st)
	newID := "synth-other"
	_, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "synth-fwd"),
		Id:        "synth-fwd", RouteAddress: &newID, Label: "改名",
	}))
	if err == nil {
		t.Fatalf("插件注册的平台改名应被拒")
	}
	if got := connect.CodeOf(err); got != connect.CodeInvalidArgument {
		t.Fatalf("错误码 = %v，想要 InvalidArgument（%v）", got, err)
	}
	if !strings.Contains(err.Error(), "固定") {
		t.Fatalf("错误消息应说明 id 固定，实 %q", err.Error())
	}
	after := snapshotPlatformState(t, st)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("拒绝改名不得改数据:\nbefore=%#v\nafter=%#v", before, after)
	}
}

func TestUpdatePlatformRenameRejectedForOrphanPluginRow(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "synth-gone", Label: "Gone", BaseURL: "", Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: "synthfwd", Headers: "[]",
		CreatedAt: now, UpdatedAt: now,
		PluginIDs: []string{"synth-gone"},
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	before := snapshotPlatformState(t, st)
	newID := "synth-renamed"
	_, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryIDOf(t, st, "synth-gone"),
		Id:        "synth-gone", RouteAddress: &newID, Label: "改名",
	}))
	if err == nil {
		t.Fatalf("插件不在当前列表但行仍挂着插件 id 时，改名应被拒")
	}
	if got := connect.CodeOf(err); got != connect.CodeInvalidArgument {
		t.Fatalf("错误码 = %v，想要 InvalidArgument（%v）", got, err)
	}
	after := snapshotPlatformState(t, st)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("拒绝改名不得改数据:\nbefore=%#v\nafter=%#v", before, after)
	}
}
