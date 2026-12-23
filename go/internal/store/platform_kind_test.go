package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"
)

// platform_kind_test.go — UpdatePlatformRow / RenamePlatform 的 kind 列回归：
//   - 更新行写新 kind，label/base_url/traits/headers/models_url/updated_at 生效，
//     models/region/created_at/plugin_ids 不被破坏；
//   - 没给 kind（空串）时保留原 kind；
//   - 改名同时写新 kind，其它列保持原样；改名不带 kind 保留原 kind。

func seedKindStorePlatform(t *testing.T, s *Store, id string, created time.Time) {
	t.Helper()
	if err := s.InsertPlatform(context.Background(), PlatformRow{
		RouteAddress: id, Label: "旧名字", BaseURL: "https://old.example/v1",
		Models:           `{"items":["m-old"],"traits":{},"fetchedAt":0}`,
		TraitsFromCommon: true, Kind: "openai", Region: "cn",
		Headers: `[{"name":"X-A","value":"1"}]`, CreatedAt: created, UpdatedAt: created,
		PluginIDs: []string{"plug-a"}, ModelsURL: "https://old.example/list",
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
}

func TestUpdatePlatformRowWritesKind(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	created := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	seedKindStorePlatform(t, s, "plat-kind", created)
	updated := time.Now().UTC().Truncate(time.Millisecond)

	want := PlatformRow{
		RouteAddress: "plat-kind", Label: "新名字", BaseURL: "https://new.example/v2",
		TraitsFromCommon: false, Kind: "anthropic",
		Headers:   `[{"name":"X-B","value":"2"}]`,
		ModelsURL: "https://new.example/list", UpdatedAt: updated,
	}
	seeded, found, err := s.GetPlatformFull(ctx, "plat-kind")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}
	want.ID = seeded.ID
	if err := s.UpdatePlatformRow(ctx, want); err != nil {
		t.Fatalf("UpdatePlatformRow: %v", err)
	}
	got, found, err := s.GetPlatformFull(ctx, "plat-kind")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	if got.Kind != "anthropic" {
		t.Fatalf("kind = %q，想要 anthropic", got.Kind)
	}
	if diff := cmp.Diff(want.Label, got.Label); diff != "" {
		t.Errorf("label mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.BaseURL, got.BaseURL); diff != "" {
		t.Errorf("base_url mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.TraitsFromCommon, got.TraitsFromCommon); diff != "" {
		t.Errorf("traits_from_common mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.Headers, got.Headers); diff != "" {
		t.Errorf("headers mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.ModelsURL, got.ModelsURL); diff != "" {
		t.Errorf("models_url mismatch (-want +got):\n%s", diff)
	}
	if !got.UpdatedAt.Equal(updated) {
		t.Errorf("updated_at = %v，想要 %v", got.UpdatedAt, updated)
	}
	if got.Models != `{"items":["m-old"],"traits":{},"fetchedAt":0}` ||
		got.Region != "cn" || !got.CreatedAt.Equal(created) ||
		len(got.PluginIDs) != 1 || got.PluginIDs[0] != "plug-a" {
		t.Fatalf("不该动的列被改了: %+v", got)
	}

	// 空 kind = 本次没改 kind，保留上一条写入的 anthropic。
	want.Kind = ""
	want.Label = "只改名字"
	if err := s.UpdatePlatformRow(ctx, want); err != nil {
		t.Fatalf("UpdatePlatformRow(空 kind): %v", err)
	}
	got, found, err = s.GetPlatformFull(ctx, "plat-kind")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(after empty kind): found=%v err=%v", found, err)
	}
	if got.Kind != "anthropic" {
		t.Fatalf("空 kind 应保留 anthropic，实 %q", got.Kind)
	}
	if got.Label != "只改名字" {
		t.Fatalf("label = %q，想要 只改名字", got.Label)
	}
}

func TestRenamePlatformWritesKind(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	created := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	seedKindStorePlatform(t, s, "plat-kind-old", created)
	updated := time.Now().UTC().Truncate(time.Millisecond)

	want := PlatformRow{
		RouteAddress: "plat-kind-new", Label: "改名后", BaseURL: "https://renamed.example/v3",
		TraitsFromCommon: false, Kind: "responses",
		Headers:   `[{"name":"X-C","value":"3"}]`,
		ModelsURL: "https://renamed.example/list", UpdatedAt: updated,
	}
	seeded, found, err := s.GetPlatformFull(ctx, "plat-kind-old")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}
	if err := s.RenamePlatform(ctx, seeded.ID, want); err != nil {
		t.Fatalf("RenamePlatform: %v", err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "plat-kind-old"); err != nil || found {
		t.Fatalf("旧 id 应不存在: found=%v err=%v", found, err)
	}
	got, found, err := s.GetPlatformFull(ctx, "plat-kind-new")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(新 id): found=%v err=%v", found, err)
	}
	if got.Kind != "responses" {
		t.Fatalf("改名后 kind = %q，想要 responses", got.Kind)
	}
	if diff := cmp.Diff(want.Label, got.Label); diff != "" {
		t.Errorf("label mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.BaseURL, got.BaseURL); diff != "" {
		t.Errorf("base_url mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.Headers, got.Headers); diff != "" {
		t.Errorf("headers mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff(want.ModelsURL, got.ModelsURL); diff != "" {
		t.Errorf("models_url mismatch (-want +got):\n%s", diff)
	}
	if got.Models != `{"items":["m-old"],"traits":{},"fetchedAt":0}` ||
		got.Region != "cn" || !got.CreatedAt.Equal(created) ||
		len(got.PluginIDs) != 1 || got.PluginIDs[0] != "plug-a" {
		t.Fatalf("改名不该破坏其它列: %+v", got)
	}

	// 只改名、不带 kind（空串）：保留已有 responses。
	renameOnly := PlatformRow{
		RouteAddress: "plat-kind-final", Label: "再改名", BaseURL: want.BaseURL,
		TraitsFromCommon: false, Headers: want.Headers,
		ModelsURL: want.ModelsURL, UpdatedAt: updated,
	}
	if err := s.RenamePlatform(ctx, seeded.ID, renameOnly); err != nil {
		t.Fatalf("RenamePlatform(不带 kind): %v", err)
	}
	got, found, err = s.GetPlatformFull(ctx, "plat-kind-final")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull(final): found=%v err=%v", found, err)
	}
	if got.Kind != "responses" {
		t.Fatalf("改名不带 kind 应保留 responses，实 %q", got.Kind)
	}
}
