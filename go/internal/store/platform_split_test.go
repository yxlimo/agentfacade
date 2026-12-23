package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// platform_split_test.go — old-shape migration regression: a production
// database shaped with the shared platform table (text id, target_kind,
// side-table mcp_server) must rebuild into autoincrement platform rows
// plus an independent mcp_server table in one idempotent migrate. The
// MCP platform row here is deliberately mislabelled target_kind='model':
// membership in the old side table, not target_kind, decides MCP-ness

func TestMigrateOldSharedPlatformShapeSplitsMcp(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	legacy := filepath.Join(dir, "agentfacade.db")
	db, err := sql.Open("sqlite", legacy)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	stmts := []string{
		`CREATE TABLE platform (id TEXT PRIMARY KEY, label TEXT NOT NULL, base_url TEXT NOT NULL,
		  models TEXT NOT NULL DEFAULT '[]', models_auto INTEGER NOT NULL DEFAULT 1,
		  traits_from_common INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL DEFAULT 'openai',
		  region TEXT NOT NULL DEFAULT '', headers TEXT NOT NULL DEFAULT '[]',
		  plugin_ids TEXT NOT NULL DEFAULT '[]', models_url TEXT NOT NULL DEFAULT '',
		  target_kind TEXT NOT NULL DEFAULT 'model',
		  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
		`CREATE TABLE mcp_server (platform_id TEXT PRIMARY KEY,
		  auth_mode TEXT NOT NULL DEFAULT 'api_key', timeout_ms INTEGER NOT NULL DEFAULT 30000,
		  max_response_bytes INTEGER NOT NULL DEFAULT 10485760,
		  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
		  FOREIGN KEY (platform_id) REFERENCES platform(id) ON DELETE CASCADE)`,
		`CREATE TABLE provider (id TEXT PRIMARY KEY, platform TEXT NOT NULL,
		  alias TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
		  weight INTEGER NOT NULL DEFAULT 100, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
		`INSERT INTO platform (id,label,base_url,models,kind,headers,plugin_ids,target_kind,created_at,updated_at)
		 VALUES ('model-a','Model A','https://model-a.example/v1','[]','openai','[]','[]','model',1000,2000)`,
		`INSERT INTO platform (id,label,base_url,models,kind,headers,plugin_ids,target_kind,created_at,updated_at)
		 VALUES ('mcp-a','MCP A','https://mcp-a.example/mcp','[]','mcp','[{"name":"Authorization","value":"Bearer {api-key}"}]','["plug-mcp"]','model',3000,4000)`,
		`INSERT INTO mcp_server (platform_id,auth_mode,timeout_ms,max_response_bytes,enabled,created_at,updated_at)
		 VALUES ('mcp-a','oauth',7777,8888,1,5000,6000)`,
		`INSERT INTO platform (id,label,base_url,models,kind,headers,plugin_ids,target_kind,created_at,updated_at)
		 VALUES ('mcp-b','MCP B','https://mcp-b.example/mcp','[]','mcp','[]','[]','model',3000,4000)`,
		`INSERT INTO mcp_server (platform_id,auth_mode,timeout_ms,max_response_bytes,enabled,created_at,updated_at)
		 VALUES ('mcp-b','oauth',7777,8888,1,5000,6000)`,
		`INSERT INTO provider (id,platform,alias,enabled,weight,created_at,updated_at)
		 VALUES ('2','mcp-a','mcp acct',1,90,1000,1000)`,
		`INSERT INTO provider (id,platform,alias,enabled,weight,created_at,updated_at)
		 VALUES ('1','model-a','model acct',1,100,1000,1000)`,
	}
	for _, stmt := range stmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("legacy stmt %q: %v", stmt, err)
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
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate(2nd, must be idempotent): %v", err)
	}

	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	if len(plats) != 1 || plats[0].RouteAddress != "model-a" {
		t.Fatalf("ListPlatforms must list only the model platform, got %+v", plats)
	}
	if plats[0].ID <= 0 {
		t.Fatalf("platform primary key must be autoincrement, got %d", plats[0].ID)
	}
	byID, found, err := st.GetPlatformByID(ctx, plats[0].ID)
	if err != nil || !found || byID.RouteAddress != "model-a" {
		t.Fatalf("GetPlatformByID: row=%+v found=%v err=%v", byID, found, err)
	}
	if _, found, err := st.GetPlatformFull(ctx, "mcp-a"); err != nil || found {
		t.Fatalf("mislabelled MCP row must not survive as a platform: found=%v err=%v", found, err)
	}

	servers, err := st.ListMcpServers(ctx)
	if err != nil {
		t.Fatalf("ListMcpServers: %v", err)
	}
	if len(servers) != 2 || servers[0].ID != "mcp-a" || servers[1].ID != "mcp-b" {
		t.Fatalf("ListMcpServers = %+v, want the preserved mcp-a and mcp-b rows", servers)
	}
	srv := servers[0]
	if srv.Label != "MCP A" || srv.URL != "https://mcp-a.example/mcp" ||
		srv.AuthMode != "oauth" || srv.TimeoutMs != 7777 || srv.MaxResponseBytes != 8888 ||
		!srv.Enabled || srv.Headers != `[{"name":"Authorization","value":"Bearer {api-key}"}]` ||
		len(srv.PluginIDs) != 1 || srv.PluginIDs[0] != "plug-mcp" ||
		srv.CreatedAt.UnixMilli() != 5000 || srv.UpdatedAt.UnixMilli() != 6000 {
		t.Fatalf("preserved mcp server fields mismatch: %+v", srv)
	}
	if srv.OAuthClientProfile != "default" {
		t.Fatalf("split MCP rows must receive the persisted default oauth_client_profile, got %q", srv.OAuthClientProfile)
	}
	if servers[1].OAuthClientProfile != "default" {
		t.Fatalf("every split MCP row must receive the persisted default oauth_client_profile, got %q", servers[1].OAuthClientProfile)
	}

	providers, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	joinedMcp := false
	for _, pr := range providers {
		if pr.Platform == "mcp-a" {
			joinedMcp = true
			if !pr.IsMcp || pr.Kind != "mcp" || pr.BaseURL != "https://mcp-a.example/mcp" || pr.Label != "MCP A" {
				t.Fatalf("MCP account must join mcp_server as kind=mcp: %+v", pr)
			}
		}
	}
	if !joinedMcp {
		t.Fatalf("MCP provider row lost in migration: %+v", providers)
	}

	platCols, err := st.tableColumns(ctx, "platform")
	if err != nil {
		t.Fatalf("platform columns: %v", err)
	}
	if platCols["target_kind"] || !platCols["route_address"] {
		t.Fatalf("platform must end with route_address and no target_kind: %v", platCols)
	}
	mcpCols, err := st.tableColumns(ctx, "mcp_server")
	if err != nil {
		t.Fatalf("mcp_server columns: %v", err)
	}
	if !mcpCols["oauth_client_profile"] || mcpCols["oauth_client_name"] {
		t.Fatalf("mcp_server must carry oauth_client_profile after migration: %v", mcpCols)
	}
	if mcpCols["platform_id"] || !mcpCols["route_address"] {
		t.Fatalf("mcp_server must be independent (route_address PK, no platform_id): %v", mcpCols)
	}

	// Autoincrement keeps moving after the rebuild (no reused key)
	now := time.Now()
	if err := st.InsertPlatform(ctx, PlatformRow{
		RouteAddress: "model-b", Label: "B", BaseURL: "https://b.example/v1",
		Models: "[]", Kind: "openai", Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform after migration: %v", err)
	}
	bRow, found, err := st.GetPlatformFull(ctx, "model-b")
	if err != nil || !found || bRow.ID <= plats[0].ID {
		t.Fatalf("new platform id must autoincrement past migrated rows: row=%+v found=%v err=%v", bRow, found, err)
	}
}

// DeleteMcpServer on a route that only exists as a model platform must
// be a no-op (false), and deleting a real MCP server must never remove
// a model platform row that happens to share the route text
func TestDeleteMcpServerNeverDeletesModelPlatform(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if err := s.InsertPlatform(ctx, PlatformRow{
		RouteAddress: "shared", Label: "Model", BaseURL: "https://shared.example/v1",
		Models: "[]", Kind: "openai", Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	deleted, err := s.DeleteMcpServer(ctx, "shared")
	if err != nil || deleted {
		t.Fatalf("DeleteMcpServer(model-only route) = %v err=%v, want false/nil", deleted, err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "shared"); err != nil || !found {
		t.Fatalf("model platform must survive: found=%v err=%v", found, err)
	}

	if err := s.InsertMcpServer(ctx, McpServerRow{
		ID: "shared", Label: "MCP", URL: "https://shared.example/mcp",
		AuthMode: "api_key", Enabled: true, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertMcpServer: %v", err)
	}
	deleted, err = s.DeleteMcpServer(ctx, "shared")
	if err != nil || !deleted {
		t.Fatalf("DeleteMcpServer = %v err=%v, want true/nil", deleted, err)
	}
	if _, found, err := s.GetMcpServer(ctx, "shared"); err != nil || found {
		t.Fatalf("mcp row must be gone: found=%v err=%v", found, err)
	}
	if row, found, err := s.GetPlatformFull(ctx, "shared"); err != nil || !found || row.Label != "Model" {
		t.Fatalf("same-text model platform must survive MCP delete: row=%+v found=%v err=%v", row, found, err)
	}
}
