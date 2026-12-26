package store

// 一次性迁移自验（派单第 2 条）：旧库 platform.plugin_id 单值行——
// 非空旧值包成单元素数组、空值落 '[]'，旧列删除。测试直接构造旧形状
// 库文件（agentfacade.db 同名），再走 Open+Migrate。

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"testing"

	_ "modernc.org/sqlite"
)

func TestMigrateLegacyPluginIDToArray(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	legacy := filepath.Join(dir, "agentfacade.db")
	db, err := sql.Open("sqlite", legacy)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	legacyStmts := []string{
		`CREATE TABLE platform (id TEXT PRIMARY KEY, label TEXT NOT NULL, base_url TEXT NOT NULL,
		  models TEXT NOT NULL DEFAULT '[]', models_auto INTEGER NOT NULL DEFAULT 1,
		  traits_from_common INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL DEFAULT 'openai',
		  region TEXT NOT NULL DEFAULT '', headers TEXT NOT NULL DEFAULT '[]',
		  plugin_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
		"INSERT INTO platform (id,label,base_url,plugin_id,created_at,updated_at) VALUES ('synth-legacy','Legacy Plugin','','synth-legacy',1,1)",
		"INSERT INTO platform (id,label,base_url,plugin_id,created_at,updated_at) VALUES ('mine','Mine','https://example.com/v1','',1,1)",
	}
	for _, s := range legacyStmts {
		if _, err := db.ExecContext(ctx, s); err != nil {
			t.Fatalf("legacy stmt: %v", err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close legacy: %v", err)
	}

	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	// 幂等：再跑一次不重复迁移、不报错。
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate(2nd): %v", err)
	}

	mm, found, err := st.GetPlatformFull(ctx, "synth-legacy")
	if err != nil || !found {
		t.Fatalf("synth-legacy 行应存在: found=%v err=%v", found, err)
	}
	if !slices.Equal(mm.PluginIDs, []string{"synth-legacy"}) {
		t.Fatalf("旧值 synth-legacy 应包成单元素数组，实 %v", mm.PluginIDs)
	}
	mine, found, err := st.GetPlatformFull(ctx, "mine")
	if err != nil || !found {
		t.Fatalf("mine 行应存在: found=%v err=%v", found, err)
	}
	if len(mine.PluginIDs) != 0 {
		t.Fatalf("旧空值应落空数组，实 %v", mine.PluginIDs)
	}
	// 旧列已删、新列在。
	cols, err := st.platformColumns(ctx)
	if err != nil {
		t.Fatalf("platformColumns: %v", err)
	}
	if !cols["plugin_id"] {
		t.Fatal("新列 plugin_id（解耦后归属列）应存在")
	}
	if cols["region"] {
		t.Fatal("region 列应已删除")
	}
	if mm.Kind != "api" || mm.PluginID != "" {
		t.Fatalf("legacy openai 行应归一为 api 且 plugin_id 为空，实 kind=%q plugin_id=%q", mm.Kind, mm.PluginID)
	}
	if !cols["plugin_ids"] {
		t.Fatal("新列 plugin_ids 应存在")
	}
}
