package store

import (
	"context"
	"testing"
	"time"
)

// platform_rename_test.go — RenamePlatform 的真实库验收：
//   ① 平台行改 id 并带上本次提交的字段，kind/region/models/created_at/plugin_ids 不动；
//   ② provider / platform_policy / platform_model_override / session_map /
//      platform_pin / aggregate_target / aggregate_usage 全部迁到新 id；
//   ③ usage_event 是历史，仍指旧 id；
//   ④ 任一级联失败整体回滚（前面已改的表也回到旧值）。

func seedRenamePlatform(t *testing.T, s *Store, id string) time.Time {
	t.Helper()
	ctx := context.Background()
	created := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	if err := s.InsertPlatform(ctx, PlatformRow{
		RouteAddress: id, Label: "旧名字", BaseURL: "https://old.example/v1",
		Models:           `{"items":["m-old"],"traits":{},"fetchedAt":0}`,
		TraitsFromCommon: true, Kind: "openai",
		Headers: `[{"name":"X-A","value":"1"}]`, CreatedAt: created, UpdatedAt: created,
		PluginIDs: []string{"plug-a"}, ModelsURL: "https://old.example/list",
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := s.UpsertProvider(ctx, ProviderRow{
		ID: "acct-" + id, Platform: id, Alias: "A", Enabled: true, Weight: 100,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if err := s.SetPlatformPolicy(ctx, id, "fallback"); err != nil {
		t.Fatalf("SetPlatformPolicy: %v", err)
	}
	if err := s.UpsertOverrides(ctx, id, []OverrideRow{
		{ModelID: "m-1", Data: `{"contextWindow":1}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO session_map (upstream, client_session_id, session_id, created_at)
		 VALUES (?, ?, ?, ?)`, id, "cs-1", "ss-1", created.UnixMilli()); err != nil {
		t.Fatalf("seed session_map: %v", err)
	}
	if err := s.SetPin(ctx, id, "acct-"+id); err != nil {
		t.Fatalf("SetPin: %v", err)
	}
	if err := s.UpsertResponseSession(ctx, ResponseSessionRow{
		ResponseID: "resp-" + id, PreviousResponseID: "resp-prev",
		PlatformID: id, AccountID: "acct-" + id, Dialect: "responses",
	}); err != nil {
		t.Fatalf("UpsertResponseSession: %v", err)
	}
	if err := s.SaveAggregateModel(ctx, AggregateModelRow{
		ID: "agg-1", DisplayName: "Agg", Enabled: true, Strategy: "single",
		Targets: []AggregateTargetRow{
			{Group: id, UpstreamModel: "u-1", Weight: 1, Position: 1, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("SaveAggregateModel: %v", err)
	}
	if err := s.RecordAggregateUsage(ctx, AggregateUsageEntry{
		ModelID: "agg-1", Group: id, UpstreamModel: "u-1", Ok: true,
	}); err != nil {
		t.Fatalf("RecordAggregateUsage: %v", err)
	}
	if err := s.RecordUsage(ctx, UsageRow{
		ProviderID: id, Model: "m-old", Input: 3, Output: 4, At: created,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	return created
}

func TestRenamePlatformCascades(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	created := seedRenamePlatform(t, s, "plat-old")
	updated := time.Now().UTC().Truncate(time.Millisecond)

	seeded, found, err := s.GetPlatformFull(ctx, "plat-old")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}
	want := PlatformRow{
		RouteAddress: "plat-new", Label: "新名字", BaseURL: "https://new.example/v2",
		TraitsFromCommon: false, Headers: `[{"name":"X-B","value":"2"}]`,
		ModelsURL: "https://new.example/list", UpdatedAt: updated,
	}
	if err := s.RenamePlatform(ctx, seeded.ID, want); err != nil {
		t.Fatalf("RenamePlatform: %v", err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "plat-old"); err != nil || found {
		t.Fatalf("旧 id 应不存在: found=%v err=%v", found, err)
	}
	got, found, err := s.GetPlatformFull(ctx, "plat-new")
	if err != nil || !found {
		t.Fatalf("新 id 应存在: found=%v err=%v", found, err)
	}
	if got.Label != want.Label || got.BaseURL != want.BaseURL ||
		got.RouteAddress != "plat-new" || got.ID != seeded.ID {
		t.Fatalf("改名后主键必须不变且字段更新: got=%+v seeded=%+v", got, seeded)
	}
	if got.Label != want.Label || got.BaseURL != want.BaseURL ||
		got.TraitsFromCommon != want.TraitsFromCommon ||
		got.Headers != want.Headers || got.ModelsURL != want.ModelsURL ||
		!got.UpdatedAt.Equal(updated) {
		t.Fatalf("平台行未按提交字段更新: %+v", got)
	}
	if got.Models != `{"items":["m-old"],"traits":{},"fetchedAt":0}` ||
		got.Kind != "api" || got.DefaultProtocol != "chat" || got.Bases["chat"] != "https://old.example/v1" || !got.CreatedAt.Equal(created) ||
		len(got.PluginIDs) != 1 || got.PluginIDs[0] != "plug-a" {
		t.Fatalf("不该动的列被改了: %+v", got)
	}

	providers, err := s.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != "plat-new" {
		t.Fatalf("provider.platform 应迁到新 id: %+v err=%v", providers, err)
	}
	policies, err := s.ListPlatformPolicies(ctx)
	if err != nil {
		t.Fatalf("ListPlatformPolicies: %v", err)
	}
	if _, old := policies["plat-old"]; old {
		t.Fatalf("platform_policy 旧行还在: %v", policies)
	}
	if policies["plat-new"] != "fallback" {
		t.Fatalf("platform_policy 未迁到新 id: %v", policies)
	}
	if rows, err := s.ListOverrides(ctx, "plat-old"); err != nil || len(rows) != 0 {
		t.Fatalf("override 旧行应清空: %+v err=%v", rows, err)
	}
	if rows, err := s.ListOverrides(ctx, "plat-new"); err != nil || len(rows) != 1 || rows[0].ModelID != "m-1" {
		t.Fatalf("override 未迁到新 id: %+v err=%v", rows, err)
	}
	sessions, err := s.ListSessionMap(ctx)
	if err != nil || len(sessions) != 1 || sessions[0].Upstream != "plat-new" {
		t.Fatalf("session_map.upstream 应迁到新 id: %+v err=%v", sessions, err)
	}
	pins, err := s.ListPins(ctx)
	if err != nil {
		t.Fatalf("ListPins: %v", err)
	}
	if _, old := pins["plat-old"]; old {
		t.Fatalf("platform_pin 旧行还在: %v", pins)
	}
	if pins["plat-new"] != "acct-plat-old" {
		t.Fatalf("platform_pin 未迁到新 id: %v", pins)
	}
	sessionRow, foundSession, err := s.GetResponseSession(ctx, "resp-plat-old")
	if err != nil || !foundSession || sessionRow.PlatformID != "plat-new" {
		t.Fatalf("response_session.platform_id 应迁到新 id: row=%+v found=%v err=%v", sessionRow, foundSession, err)
	}
	aggregates, err := s.ListAggregateModels(ctx)
	if err != nil || len(aggregates) != 1 || len(aggregates[0].Targets) != 1 ||
		aggregates[0].Targets[0].Group != "plat-new" {
		t.Fatalf("aggregate_target.group_name 应迁到新 id: %+v err=%v", aggregates, err)
	}
	aggregateUsage, err := s.ListAggregateUsage(ctx)
	if err != nil || len(aggregateUsage) != 1 || aggregateUsage[0].Group != "plat-new" {
		t.Fatalf("aggregate_usage.group_name 应迁到新 id: %+v err=%v", aggregateUsage, err)
	}
	if events, err := s.ListUsageEvents(ctx, "plat-old", "", 0, 0, 0); err != nil || len(events) != 1 {
		t.Fatalf("usage_event 历史应保留旧 id: %+v err=%v", events, err)
	}
	if events, err := s.ListUsageEvents(ctx, "plat-new", "", 0, 0, 0); err != nil || len(events) != 0 {
		t.Fatalf("usage_event 不应跟着改名: %+v err=%v", events, err)
	}
}

func TestRenamePlatformRollsBack(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	seedRenamePlatform(t, s, "plat-old")
	// 新 group 已经有一行同 (model_id, upstream_model) 的 target：
	// 级联 UPDATE aggregate_target 会撞主键，整笔改名必须回滚。
	if err := s.SaveAggregateModel(ctx, AggregateModelRow{
		ID: "agg-1", DisplayName: "Agg", Enabled: true, Strategy: "single",
		Targets: []AggregateTargetRow{
			{Group: "plat-old", UpstreamModel: "u-1", Weight: 1, Position: 1, Enabled: true},
			{Group: "plat-new", UpstreamModel: "u-1", Weight: 1, Position: 2, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("SaveAggregateModel: %v", err)
	}
	seededRow, found, err := s.GetPlatformFull(ctx, "plat-old")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}
	err = s.RenamePlatform(ctx, seededRow.ID, PlatformRow{
		RouteAddress: "plat-new", Label: "新名字", BaseURL: "https://new.example/v2", UpdatedAt: time.Now(),
	})
	if err == nil {
		t.Fatalf("级联撞主键应报错")
	}
	if row, found, gerr := s.GetPlatformFull(ctx, "plat-old"); gerr != nil || !found || row.Label != "旧名字" {
		t.Fatalf("回滚后旧平台行应原样: found=%v row=%+v err=%v", found, row, gerr)
	}
	if _, found, gerr := s.GetPlatformFull(ctx, "plat-new"); gerr != nil || found {
		t.Fatalf("回滚后不应留下新平台行: found=%v err=%v", found, gerr)
	}
	providers, err := s.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != "plat-old" {
		t.Fatalf("回滚后 provider 应仍指旧 id: %+v err=%v", providers, err)
	}
	if policies, err := s.ListPlatformPolicies(ctx); err != nil || policies["plat-old"] != "fallback" {
		t.Fatalf("回滚后 policy 应仍指旧 id: %v err=%v", policies, err)
	}
}
