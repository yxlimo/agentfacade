package store

import (
	"context"
	"testing"
)

// TestMigrateOAuthClientProfileFromLegacyColumn pins the one-time move
// from the free-form oauth_client_name column to oauth_client_profile:
// known client names keep their behaviour, everything else becomes the
// default profile, and a second Migrate never re-transforms the result.
func TestMigrateOAuthClientProfileFromLegacyColumn(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()
	ctx := context.Background()

	// The pre-profile shape exactly as deployed databases carry it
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
  oauth_client_name  TEXT NOT NULL DEFAULT 'AgentFacade',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
)`); err != nil {
		t.Fatalf("create legacy mcp_server: %v", err)
	}
	legacy := map[string]string{
		"was-agentfacade": "AgentFacade",
		"was-empty":       "",
		"was-opencode":    "opencode",
		"was-claude-name": "Claude Code",
		"was-claude-id":   "claude-code",
		"was-other":       "some-custom-client",
	}
	for id, name := range legacy {
		if _, err := s.db.ExecContext(ctx,
			"INSERT INTO mcp_server (route_address, label, url, oauth_client_name, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
			id, id, "https://mcp.example.com/mcp", name); err != nil {
			t.Fatalf("insert legacy row %s: %v", id, err)
		}
	}

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	want := map[string]string{
		"was-agentfacade": "default",
		"was-empty":       "default",
		"was-opencode":    "opencode",
		"was-claude-name": "claude-code",
		"was-claude-id":   "claude-code",
		"was-other":       "default",
	}
	assertProfiles := func(round string) {
		t.Helper()
		for id, profile := range want {
			row, found, err := s.GetMcpServer(ctx, id)
			if err != nil || !found {
				t.Fatalf("%s: GetMcpServer(%s) found=%v err=%v", round, id, found, err)
			}
			if row.OAuthClientProfile != profile {
				t.Fatalf("%s: %s oauth_client_profile = %q, want %q", round, id, row.OAuthClientProfile, profile)
			}
		}
	}
	assertProfiles("first migrate")

	cols, err := s.tableColumns(ctx, "mcp_server")
	if err != nil {
		t.Fatalf("tableColumns: %v", err)
	}
	if cols["oauth_client_name"] || !cols["oauth_client_profile"] {
		t.Fatalf("mcp_server must carry oauth_client_profile and no oauth_client_name: %v", cols)
	}
	var dflt string
	if err := s.db.QueryRowContext(ctx,
		"SELECT dflt_value FROM pragma_table_info('mcp_server') WHERE name = 'oauth_client_profile'").Scan(&dflt); err != nil {
		t.Fatalf("read column default: %v", err)
	}
	if dflt != "'default'" {
		t.Fatalf("oauth_client_profile default = %q, want 'default'", dflt)
	}

	// A row inserted after migration without naming the column reads the default
	if _, err := s.db.ExecContext(ctx,
		"INSERT INTO mcp_server (route_address, label, url, created_at, updated_at) VALUES ('fresh-row', 'Fresh', 'https://fresh.example.com/mcp', 1, 1)"); err != nil {
		t.Fatalf("insert fresh row: %v", err)
	}
	fresh, found, err := s.GetMcpServer(ctx, "fresh-row")
	if err != nil || !found || fresh.OAuthClientProfile != "default" {
		t.Fatalf("fresh row profile = %+v found=%v err=%v, want default", fresh, found, err)
	}

	// Second migrate is a no-op: migrated values are not transformed again
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	assertProfiles("second migrate")
}
