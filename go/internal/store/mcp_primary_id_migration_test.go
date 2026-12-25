package store

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// TestMcpServerFreshShapeAndIdempotentMigration pins the final table shape:
// id is the autoincrement row key, route_address is a unique routing address,
// and repeated Migrate calls keep existing primary keys intact.
func TestMcpServerFreshShapeAndIdempotentMigration(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	var pk int
	var dflt sql.NullString
	if err := s.db.QueryRowContext(ctx,
		"SELECT pk, dflt_value FROM pragma_table_info('mcp_server') WHERE name = 'id'").
		Scan(&pk, &dflt); err != nil {
		t.Fatalf("read id column: %v", err)
	}
	if pk != 1 || dflt.Valid {
		t.Fatalf("mcp_server.id must be the lone autoincrement PK: pk=%d dflt=%v", pk, dflt)
	}
	var routePK int
	if err := s.db.QueryRowContext(ctx,
		"SELECT pk FROM pragma_table_info('mcp_server') WHERE name = 'route_address'").Scan(&routePK); err != nil {
		t.Fatalf("read route_address column: %v", err)
	}
	if routePK != 0 {
		t.Fatalf("route_address must not be the primary key: pk=%d", routePK)
	}
	var unique int
	if err := s.db.QueryRowContext(ctx,
		`SELECT count(*) FROM pragma_index_list('mcp_server') WHERE origin = 'u' AND "unique" = 1`).Scan(&unique); err != nil {
		t.Fatalf("read unique constraint: %v", err)
	}
	if unique != 1 {
		t.Fatalf("mcp_server must have exactly one UNIQUE index (route_address), got %d", unique)
	}
	cols, err := s.tableColumns(ctx, "mcp_server")
	if err != nil {
		t.Fatalf("tableColumns: %v", err)
	}
	if cols["platform_id"] {
		t.Fatal("mcp_server must not carry legacy platform_id")
	}

	now := time.Now().UTC().Truncate(time.Millisecond)
	rows := []McpServerRow{
		{ID: "alpha", Label: "Alpha", URL: "https://alpha.example/mcp", AuthMode: "oauth", TimeoutMs: 12000, MaxResponseBytes: 4096, Enabled: true, Headers: `[{"name":"X-Test","value":"v"}]`, PluginIDs: []string{"p1"}, OAuthClientProfile: "opencode", CreatedAt: now, UpdatedAt: now},
		{ID: "beta", Label: "Beta", URL: "https://beta.example/mcp", AuthMode: "api_key", TimeoutMs: 30000, MaxResponseBytes: 10485760, Enabled: false, Builtin: true, Headers: "[]", PluginIDs: []string{"p2", "p3"}, OAuthClientProfile: "claude-code", CreatedAt: now.Add(time.Second), UpdatedAt: now.Add(time.Second)},
	}
	for _, r := range rows {
		if err := s.InsertMcpServer(ctx, r); err != nil {
			t.Fatalf("InsertMcpServer(%s): %v", r.ID, err)
		}
	}
	ids := map[string]int64{}
	for _, r := range rows {
		got, found, err := s.GetMcpServer(ctx, r.ID)
		if err != nil || !found || got.PrimaryID <= 0 {
			t.Fatalf("GetMcpServer(%s): row=%+v found=%v err=%v", r.ID, got, found, err)
		}
		byID, foundByID, err := s.GetMcpServerByID(ctx, got.PrimaryID)
		if err != nil || !foundByID || byID.ID != r.ID {
			t.Fatalf("GetMcpServerByID(%d): row=%+v found=%v err=%v", got.PrimaryID, byID, foundByID, err)
		}
		ids[r.ID] = got.PrimaryID
	}
	if ids["alpha"] == ids["beta"] {
		t.Fatalf("distinct rows share primary id %d", ids["alpha"])
	}
	for i := 1; i <= 3; i++ {
		if err := s.Migrate(ctx); err != nil {
			t.Fatalf("repeat Migrate %d: %v", i, err)
		}
		for id, want := range ids {
			got, found, err := s.GetMcpServer(ctx, id)
			if err != nil || !found || got.PrimaryID != want {
				t.Fatalf("repeat Migrate changed %s primary id: got=%+v want=%d err=%v", id, got, want, err)
			}
		}
	}
	if _, err := s.db.ExecContext(ctx,
		"INSERT INTO mcp_server (route_address, created_at, updated_at) VALUES ('alpha', 1, 1)"); err == nil {
		t.Fatal("duplicate route_address must be rejected by UNIQUE")
	}
}

// TestMigrateMcpServerRouteAddressPKPreservesRows migrates a deployed database
// whose mcp_server table used route_address as its only primary key. Every row
// and field must survive with a fresh autoincrement id, and a repeated Migrate
// must never renumber those ids.
func TestMigrateMcpServerRouteAddressPKPreservesRows(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()
	ctx := context.Background()

	if _, err := s.db.ExecContext(ctx, `CREATE TABLE mcp_server (
		route_address      TEXT PRIMARY KEY,
		label              TEXT NOT NULL DEFAULT '',
		url                TEXT NOT NULL DEFAULT '',
		auth_mode          TEXT NOT NULL DEFAULT 'api_key' CHECK (auth_mode IN ('api_key', 'oauth')),
		timeout_ms         INTEGER NOT NULL DEFAULT 30000,
		max_response_bytes INTEGER NOT NULL DEFAULT 10485760,
		enabled            INTEGER NOT NULL DEFAULT 1,
		builtin            INTEGER NOT NULL DEFAULT 0,
		headers            TEXT NOT NULL DEFAULT '[]',
		plugin_ids         TEXT NOT NULL DEFAULT '[]',
		oauth_client_profile TEXT NOT NULL DEFAULT 'default',
		created_at         INTEGER NOT NULL,
		updated_at         INTEGER NOT NULL
	)`); err != nil {
		t.Fatalf("create legacy mcp_server: %v", err)
	}
	want := map[string]McpServerRow{
		"zeta": {ID: "zeta", Label: "Zeta", URL: "https://zeta.example/mcp", AuthMode: "oauth", TimeoutMs: 15000, MaxResponseBytes: 8192, Enabled: true, Builtin: false, Headers: `[{"name":"X-A","value":"1"}]`, PluginIDs: []string{"a"}, OAuthClientProfile: "opencode", CreatedAt: time.UnixMilli(1000).UTC(), UpdatedAt: time.UnixMilli(2000).UTC()},
		"beta": {ID: "beta", Label: "Beta", URL: "https://beta.example/mcp", AuthMode: "api_key", TimeoutMs: 30000, MaxResponseBytes: 10485760, Enabled: false, Builtin: true, Headers: "[]", PluginIDs: []string{"b", "c"}, OAuthClientProfile: "default", CreatedAt: time.UnixMilli(3000).UTC(), UpdatedAt: time.UnixMilli(4000).UTC()},
	}
	for _, r := range want {
		if _, err := s.db.ExecContext(ctx,
			`INSERT INTO mcp_server (route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			r.ID, r.Label, r.URL, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin),
			r.Headers, `["`+r.PluginIDs[0]+`"]`, r.OAuthClientProfile, r.CreatedAt.UnixMilli(), r.UpdatedAt.UnixMilli()); err != nil {
			t.Fatalf("insert legacy row %s: %v", r.ID, err)
		}
	}
	// Fix beta's plugin_ids to the two-element fixture.
	if _, err := s.db.ExecContext(ctx, "UPDATE mcp_server SET plugin_ids = ? WHERE route_address = ?", `["b","c"]`, "beta"); err != nil {
		t.Fatalf("set beta plugin_ids: %v", err)
	}

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate legacy: %v", err)
	}
	ids := map[string]int64{}
	for id, expected := range want {
		got, found, err := s.GetMcpServer(ctx, id)
		if err != nil || !found {
			t.Fatalf("missing migrated row %s: found=%v err=%v", id, found, err)
		}
		if got.PrimaryID <= 0 {
			t.Fatalf("migrated row %s has no positive primary id: %+v", id, got)
		}
		byID, foundByID, err := s.GetMcpServerByID(ctx, got.PrimaryID)
		if err != nil || !foundByID || byID.ID != id {
			t.Fatalf("GetMcpServerByID(%d): row=%+v found=%v err=%v", got.PrimaryID, byID, foundByID, err)
		}
		primaryID := got.PrimaryID
		got.PrimaryID = 0
		if got.ID != expected.ID || got.Label != expected.Label || got.URL != expected.URL ||
			got.AuthMode != expected.AuthMode || got.TimeoutMs != expected.TimeoutMs ||
			got.MaxResponseBytes != expected.MaxResponseBytes || got.Enabled != expected.Enabled ||
			got.Builtin != expected.Builtin || got.Headers != expected.Headers ||
			len(got.PluginIDs) != len(expected.PluginIDs) || got.OAuthClientProfile != expected.OAuthClientProfile ||
			!got.CreatedAt.Equal(expected.CreatedAt) || !got.UpdatedAt.Equal(expected.UpdatedAt) {
			t.Fatalf("migrated row %s lost data: got=%+v want=%+v", id, got, expected)
		}
		for i := range got.PluginIDs {
			if got.PluginIDs[i] != expected.PluginIDs[i] {
				t.Fatalf("migrated row %s pluginIds = %v, want %v", id, got.PluginIDs, expected.PluginIDs)
			}
		}
		ids[id] = primaryID
	}
	if ids["zeta"] == ids["beta"] {
		t.Fatalf("migrated rows share primary id %d", ids["zeta"])
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("repeat Migrate: %v", err)
	}
	for id, primaryID := range ids {
		got, found, err := s.GetMcpServerByID(ctx, primaryID)
		if err != nil || !found || got.ID != id {
			t.Fatalf("primary id drifted after repeat Migrate: %d -> %+v found=%v err=%v", primaryID, got, found, err)
		}
	}
}
