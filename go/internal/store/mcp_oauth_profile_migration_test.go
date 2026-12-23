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

// rawStoredOAuthProfile reads the persisted column directly so a dirty
// stored value cannot be masked by reader-side normalization in GetMcpServer
func rawStoredOAuthProfile(t *testing.T, s *Store, id string) string {
	t.Helper()
	var got string
	if err := s.db.QueryRowContext(context.Background(),
		"SELECT oauth_client_profile FROM mcp_server WHERE route_address = ?", id).Scan(&got); err != nil {
		t.Fatalf("raw profile for %s: %v", id, err)
	}
	return got
}

func assertRawOAuthProfiles(t *testing.T, s *Store, round string, want map[string]string) {
	t.Helper()
	for id, profile := range want {
		if got := rawStoredOAuthProfile(t, s, id); got != profile {
			t.Fatalf("%s: %s raw oauth_client_profile = %q, want %q", round, id, got, profile)
		}
	}
}

func assertOAuthProfileColumnDefault(t *testing.T, s *Store) {
	t.Helper()
	var dflt string
	if err := s.db.QueryRowContext(context.Background(),
		"SELECT dflt_value FROM pragma_table_info('mcp_server') WHERE name = 'oauth_client_profile'").Scan(&dflt); err != nil {
		t.Fatalf("read column default: %v", err)
	}
	if dflt != "'default'" {
		t.Fatalf("oauth_client_profile default = %q, want 'default'", dflt)
	}
}

// TestMigrateOAuthClientProfileDualColumns pins the both-columns-present
// branch: a built-in value in the new column wins over the legacy column,
// while an empty or unknown new value falls back to the legacy mapping
func TestMigrateOAuthClientProfileDualColumns(t *testing.T) {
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
  oauth_client_name  TEXT NOT NULL DEFAULT 'AgentFacade',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
)`); err != nil {
		t.Fatalf("create dual-column mcp_server: %v", err)
	}
	type dualRow struct{ profile, legacy string }
	rows := map[string]dualRow{
		"keep-opencode":           {"opencode", "Claude Code"},
		"keep-default":            {"default", "opencode"},
		"keep-claude":             {"claude-code", "AgentFacade"},
		"spaced-opencode":         {"  opencode  ", "AgentFacade"},
		"empty-fallback-opencode": {"", "opencode"},
		"blank-fallback-claude":   {"   ", "claude-code"},
		"bogus-fallback-claude":   {"bogus", "Claude Code"},
		"bogus-fallback-default":  {"some-custom", "some-custom-client"},
	}
	for id, r := range rows {
		if _, err := s.db.ExecContext(ctx,
			"INSERT INTO mcp_server (route_address, label, url, oauth_client_profile, oauth_client_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)",
			id, id, "https://mcp.example.com/mcp", r.profile, r.legacy); err != nil {
			t.Fatalf("insert dual row %s: %v", id, err)
		}
	}

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	want := map[string]string{
		"keep-opencode":           "opencode",
		"keep-default":            "default",
		"keep-claude":             "claude-code",
		"spaced-opencode":         "opencode",
		"empty-fallback-opencode": "opencode",
		"blank-fallback-claude":   "claude-code",
		"bogus-fallback-claude":   "claude-code",
		"bogus-fallback-default":  "default",
	}
	assertRawOAuthProfiles(t, s, "first migrate", want)

	cols, err := s.tableColumns(ctx, "mcp_server")
	if err != nil {
		t.Fatalf("tableColumns: %v", err)
	}
	if cols["oauth_client_name"] || !cols["oauth_client_profile"] {
		t.Fatalf("mcp_server must carry oauth_client_profile and no oauth_client_name: %v", cols)
	}
	assertOAuthProfileColumnDefault(t, s)

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	assertRawOAuthProfiles(t, s, "second migrate", want)
}

// TestMigrateOAuthClientProfileWrongColumnDefaultRebuilds pins the rebuild
// branch for a new-shape table whose profile column default is not
// 'default': the rebuild must reset the column default to 'default' while
// preserving or mapping each stored value through the profile expression
func TestMigrateOAuthClientProfileWrongColumnDefaultRebuilds(t *testing.T) {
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
  oauth_client_profile TEXT NOT NULL DEFAULT 'opencode',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
)`); err != nil {
		t.Fatalf("create wrong-default mcp_server: %v", err)
	}
	stored := map[string]string{
		"was-opencode":    "opencode",
		"was-claude":      "claude-code",
		"was-default":     "default",
		"was-legacy-name": "Claude Code",
		"was-bogus":       "bogus",
		"was-empty":       "",
	}
	for id, profile := range stored {
		if _, err := s.db.ExecContext(ctx,
			"INSERT INTO mcp_server (route_address, label, url, oauth_client_profile, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
			id, id, "https://mcp.example.com/mcp", profile); err != nil {
			t.Fatalf("insert wrong-default row %s: %v", id, err)
		}
	}

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	want := map[string]string{
		"was-opencode":    "opencode",
		"was-claude":      "claude-code",
		"was-default":     "default",
		"was-legacy-name": "claude-code",
		"was-bogus":       "default",
		"was-empty":       "default",
	}
	assertRawOAuthProfiles(t, s, "first migrate", want)
	assertOAuthProfileColumnDefault(t, s)

	// A row inserted after the rebuild without naming the column must read
	// the reset default rather than the pre-rebuild 'opencode' default
	if _, err := s.db.ExecContext(ctx,
		"INSERT INTO mcp_server (route_address, label, url, created_at, updated_at) VALUES ('fresh-row', 'Fresh', 'https://fresh.example.com/mcp', 1, 1)"); err != nil {
		t.Fatalf("insert fresh row: %v", err)
	}
	if got := rawStoredOAuthProfile(t, s, "fresh-row"); got != "default" {
		t.Fatalf("fresh row raw profile = %q, want default", got)
	}
	want["fresh-row"] = "default"

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	assertRawOAuthProfiles(t, s, "second migrate", want)
	assertOAuthProfileColumnDefault(t, s)
}

// TestMigrateOAuthClientProfileNewShapeDirtyValuesNormalized pins the
// already-new-shape branch: dirty stored values are rewritten in place by
// normalizeStoredOAuthClientProfiles and a second Migrate stays idempotent
// raw column values are asserted because GetMcpServer normalizes on read
// and would mask a missed normalization pass
func TestMigrateOAuthClientProfileNewShapeDirtyValuesNormalized(t *testing.T) {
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
		t.Fatalf("create new-shape mcp_server: %v", err)
	}
	stored := map[string]string{
		"clean-default":      "default",
		"clean-opencode":     "opencode",
		"clean-claude":       "claude-code",
		"spaced-opencode":    "  opencode  ",
		"legacy-claude-name": "Claude Code",
		"legacy-agentfacade": "AgentFacade",
		"bogus":              "bogus",
		"empty":              "",
		"custom-client":      "some-custom-client",
	}
	for id, profile := range stored {
		if _, err := s.db.ExecContext(ctx,
			"INSERT INTO mcp_server (route_address, label, url, oauth_client_profile, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
			id, id, "https://mcp.example.com/mcp", profile); err != nil {
			t.Fatalf("insert dirty row %s: %v", id, err)
		}
	}

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	want := map[string]string{
		"clean-default":      "default",
		"clean-opencode":     "opencode",
		"clean-claude":       "claude-code",
		"spaced-opencode":    "opencode",
		"legacy-claude-name": "claude-code",
		"legacy-agentfacade": "default",
		"bogus":              "default",
		"empty":              "default",
		"custom-client":      "default",
	}
	assertRawOAuthProfiles(t, s, "first migrate", want)
	assertOAuthProfileColumnDefault(t, s)

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	assertRawOAuthProfiles(t, s, "second migrate", want)
}
