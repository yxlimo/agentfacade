// Package store is the Go data layer over the single SQLite file
// (agentfacade.db). Schema is a direct translation of the TS tables:
// 旧 TS 版/lib/store/schema.ts, lib/store/usage.ts, lib/catalog/aggregate.ts
// (see schema.sql for per-table source lines). Historical migrations are
// not carried over; new databases only ever get the final shape.
package store

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"agentfacade/internal/config"
	"agentfacade/internal/secretcrypto"
)

//go:embed schema.sql
var schemaSQL string

// SchemaVersion is recorded in PRAGMA user_version by Migrate, mirroring
// TS's schemaVersion/setSchemaVersion idiom (migrate-platforms.ts): the
// version only ever moves up, and a second Migrate is a no-op for tables
// (IF NOT EXISTS) and never rewrites an already-set version downwards.
const SchemaVersion = 6

// Store wraps the single SQLite connection.
type Store struct {
	db *sql.DB
	// keyring seals and opens every secrets row, because transparent
	// encryption at the store boundary keeps plaintext out of the database
	// file without every caller having to know the envelope format
	keyring *secretcrypto.Keyring
	// dataDir anchors the database file path so post-migration cleanup can
	// prove the rewritten file no longer carries plaintext pages
	dataDir string
}

// Open creates dataDir (0700) and agentfacade.db (0600) if missing, and
// opens it in WAL mode with busy_timeout, mirroring TS connection.ts:
// journal_mode=WAL, busy_timeout=5000, foreign_keys=ON. The DSN carries
// the pragmas because database/sql pools connections; MaxOpenConns(1)
// keeps the single-writer file coherent (TS has exactly one connection).
func Open(dataDir string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("store: create data dir: %w", err)
	}
	keyring, err := config.LoadSecretKeyring(dataDir)
	if err != nil {
		return nil, fmt.Errorf("store: load secret master key: %w", err)
	}
	return OpenWithKeyring(dataDir, keyring)
}

// OpenWithKeyring is Open with an explicit keyring, so tests and rotation
// tooling can open the same database under a chosen pair of key versions
// instead of depending on the process environment
func OpenWithKeyring(dataDir string, keyring *secretcrypto.Keyring) (*Store, error) {
	if keyring == nil {
		return nil, fmt.Errorf("store: nil secret keyring")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("store: create data dir: %w", err)
	}
	file := filepath.Join(dataDir, "agentfacade.db")
	if _, err := os.Stat(file); os.IsNotExist(err) {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return nil, fmt.Errorf("store: create db file: %w", err)
		}
		if err := f.Close(); err != nil {
			return nil, fmt.Errorf("store: create db file: %w", err)
		}
	}
	// secure_delete makes deleted content zero-filled on this connection so
	// plaintext pages retired by the secrets migration cannot linger in
	// free pages after the rows themselves are rewritten as ciphertext
	dsn := "file:" + file + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=secure_delete(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: ping: %w", err)
	}
	if abs, err := filepath.Abs(dataDir); err == nil {
		dataDir = abs
	}
	return &Store{db: db, keyring: keyring, dataDir: dataDir}, nil
}

// LoadKeyring resolves the master keyring for a data directory from the
// environment or the master.key file, so the server can fail closed on a
// malformed master key before it serves anything
func LoadKeyring(dataDir string) (*secretcrypto.Keyring, error) {
	return config.LoadSecretKeyring(dataDir)
}

// Migrate creates every table/index idempotently and records the schema
// version row (PRAGMA user_version) if it is behind.
func (s *Store) Migrate(ctx context.Context) error {
	// The cache -> cache_entry rename must land before schemaSQL runs:
	// schemaSQL would otherwise create an empty cache_entry that then
	// blocks the rename of the old cache table holding quota rows
	if err := s.migrateCacheRename(ctx); err != nil {
		return fmt.Errorf("store: migrate cache_entry rename: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, schemaSQL); err != nil {
		return fmt.Errorf("store: migrate schema: %w", err)
	}
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return fmt.Errorf("store: read schema version: %w", err)
	}
	// The version stamp lands after the v2 web-tool-provider migration at the
	// end of this function, so a crash mid-migration re-runs it idempotently.
	if err := s.migratePlatformPluginIDs(ctx); err != nil {
		return fmt.Errorf("store: migrate platform plugin_ids column: %w", err)
	}
	if err := s.ensureColumn(ctx, "platform", "models_url TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("store: migrate platform models_url column: %w", err)
	}
	if err := s.ensureColumn(ctx, "mcp_server", "builtin INTEGER NOT NULL DEFAULT 0"); err != nil {
		return fmt.Errorf("store: migrate mcp_server builtin column: %w", err)
	}
	// Shape rebuild must run after the column backfills above (plugin_ids /
	// models_url / builtin) so the copy selects final columns on old rows
	if err := s.migratePlatformSplit(ctx); err != nil {
		return fmt.Errorf("store: migrate platform/mcp split: %w", err)
	}
	if err := s.migratePlatformKindProtocol(ctx); err != nil {
		return fmt.Errorf("store: migrate platform kind/protocol columns: %w", err)
	}
	if err := s.migrateOAuthClientProfile(ctx); err != nil {
		return fmt.Errorf("store: migrate mcp_server oauth_client_profile column: %w", err)
	}
	if err := s.migrateMcpServerPrimaryID(ctx); err != nil {
		return fmt.Errorf("store: migrate mcp_server primary id: %w", err)
	}
	if err := s.ensureColumn(ctx, "aggregate_model", "schedule_config TEXT"); err != nil {
		return fmt.Errorf("store: migrate aggregate_model schedule_config column: %w", err)
	}
	if err := s.ensureColumn(ctx, "aggregate_target", "target_model TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("store: migrate aggregate_target target_model column: %w", err)
	}
	if v < 2 {
		if err := s.migrateWebToolProviderRows(ctx, v == 0); err != nil {
			return fmt.Errorf("store: migrate web_tool_provider added-rows v2: %w", err)
		}
	}
	// Secrets encryption columns (schema v6) must exist before the
	// plaintext migration scans rows, because an older database carries
	// the four-column shape and the migration rewrites rows in place
	for _, decl := range []string{
		"enc_version INTEGER NOT NULL DEFAULT 0",
		"key_version INTEGER NOT NULL DEFAULT 1",
		"nonce BLOB",
		"wrapped_dek BLOB",
		"dek_nonce BLOB",
	} {
		if err := s.ensureColumn(ctx, "secrets", decl); err != nil {
			return fmt.Errorf("store: migrate secrets encryption column: %w", err)
		}
	}
	if err := s.migrateSecretsEncryption(ctx); err != nil {
		return fmt.Errorf("store: migrate secrets encryption: %w", err)
	}
	if err := s.backfillSessionNames(ctx); err != nil {
		return fmt.Errorf("store: migrate session_name backfill: %w", err)
	}
	if v < SchemaVersion {
		if _, err := s.db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", SchemaVersion)); err != nil {
			return fmt.Errorf("store: write schema version: %w", err)
		}
	}
	return nil
}

// tableExists reports whether a table is present in sqlite_master
func (s *Store) tableExists(ctx context.Context, name string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name = ?", name).Scan(&n)
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// migrateCacheRename renames the legacy cache table to cache_entry exactly
// once: an old database has cache and no cache_entry, a migrated (or new)
// database already has cache_entry, so a second Migrate is a no-op. The
// plugin_store table itself is created by schemaSQL (IF NOT EXISTS)
func (s *Store) migrateCacheRename(ctx context.Context) error {
	hasCache, err := s.tableExists(ctx, "cache")
	if err != nil {
		return fmt.Errorf("store: check cache table: %w", err)
	}
	if !hasCache {
		return nil
	}
	hasEntry, err := s.tableExists(ctx, "cache_entry")
	if err != nil {
		return fmt.Errorf("store: check cache_entry table: %w", err)
	}
	if hasEntry {
		// Both tables present means one of them was created outside the
		// rename (a partial earlier migration or a hand-made database):
		// silently keeping one would drop the other's rows, so migration
		// fails closed and a human merges or drops a table explicitly
		return fmt.Errorf("both cache and cache_entry tables exist; refusing to silently drop either table's rows")
	}
	if _, err := s.db.ExecContext(ctx, "ALTER TABLE cache RENAME TO cache_entry"); err != nil {
		return fmt.Errorf("store: rename cache to cache_entry: %w", err)
	}
	return nil
}

// ensureColumn adds a column when missing (SQLite has no ADD COLUMN IF
// NOT EXISTS): existing rows read the column DEFAULT below.
// platformColumns returns the platform table's column names (PRAGMA
// table_info) as a set.
func (s *Store) platformColumns(ctx context.Context) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, "PRAGMA table_info(platform)")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return cols, nil
}

// tableColumns returns one table's column names (PRAGMA table_info) as a set
func (s *Store) tableColumns(ctx context.Context, table string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, "PRAGMA table_info("+table+")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return cols, nil
}

const platformNewTableSQL = `CREATE TABLE platform_new (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  route_address      TEXT NOT NULL UNIQUE,
  label              TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  models             TEXT NOT NULL DEFAULT '[]',
  models_auto        INTEGER NOT NULL DEFAULT 1,
  traits_from_common INTEGER NOT NULL DEFAULT 1,
  kind               TEXT NOT NULL DEFAULT '',
  plugin_id          TEXT NOT NULL DEFAULT '',
  enabled            INTEGER NOT NULL DEFAULT 1,
  bases              TEXT NOT NULL DEFAULT '{}',
  default_protocol   TEXT NOT NULL DEFAULT '',
  headers            TEXT NOT NULL DEFAULT '[]',
  plugin_ids         TEXT NOT NULL DEFAULT '[]',
  models_url         TEXT NOT NULL DEFAULT '',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
)`

const mcpServerNewTableSQL = `CREATE TABLE mcp_server_new (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  route_address        TEXT NOT NULL UNIQUE,
  label                TEXT NOT NULL DEFAULT '',
  url                  TEXT NOT NULL DEFAULT '',
  auth_mode            TEXT NOT NULL DEFAULT 'api_key' CHECK (auth_mode IN ('api_key', 'oauth')),
  timeout_ms           INTEGER NOT NULL DEFAULT 30000 CHECK (timeout_ms > 0),
  max_response_bytes   INTEGER NOT NULL DEFAULT 10485760 CHECK (max_response_bytes > 0),
  enabled              INTEGER NOT NULL DEFAULT 1,
  builtin              INTEGER NOT NULL DEFAULT 0,
  headers              TEXT NOT NULL DEFAULT '[]',
  plugin_ids           TEXT NOT NULL DEFAULT '[]',
  oauth_client_profile TEXT NOT NULL DEFAULT 'default',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
)`

// migratePlatformSplit rebuilds old-shape platform/mcp_server tables in one
// transaction: model platform rows move their text id into route_address
// under a fresh autoincrement id, and every row the old mcp_server side
// table claimed moves into the independent mcp_server table (joined with
// the old platform row for label/url/headers/plugin_ids/timestamps).
// Membership in the old side table decides MCP-ness, never target_kind,
// because old rows may carry a mislabelled target_kind. Shape detection
// makes a second run a no-op
func (s *Store) migratePlatformSplit(ctx context.Context) error {
	platCols, err := s.tableColumns(ctx, "platform")
	if err != nil {
		return err
	}
	mcpCols, err := s.tableColumns(ctx, "mcp_server")
	if err != nil {
		return err
	}
	platOld := !platCols["route_address"]
	mcpOld := !mcpCols["route_address"] && mcpCols["platform_id"]
	if !platOld && !mcpOld {
		return nil
	}
	platKey := "id"
	if !platOld {
		platKey = "route_address"
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, platformNewTableSQL); err != nil {
		return err
	}
	memColumn := platKey
	memSub := ""
	if mcpOld {
		memSub = " AND " + memColumn + " NOT IN (SELECT platform_id FROM mcp_server)"
	} else if len(mcpCols) > 0 {
		memSub = " AND " + memColumn + " NOT IN (SELECT route_address FROM mcp_server)"
	}
	if platOld {
		if _, err := tx.ExecContext(ctx, `INSERT INTO platform_new (route_address, label, base_url, models, models_auto, traits_from_common, kind, plugin_id, enabled, bases, default_protocol, headers, plugin_ids, models_url, created_at, updated_at)
			SELECT id, label, base_url, models, models_auto, traits_from_common, kind, '', 1, '{}', '', headers, plugin_ids, models_url, created_at, updated_at FROM platform WHERE 1=1`+memSub); err != nil {
			return err
		}
	}
	if mcpOld {
		if _, err := tx.ExecContext(ctx, mcpServerNewTableSQL); err != nil {
			return err
		}
		joinKey := "id"
		if !platOld {
			joinKey = "route_address"
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO mcp_server_new (route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at)
			SELECT p.`+joinKey+`, p.label, p.base_url, m.auth_mode, m.timeout_ms, m.max_response_bytes, m.enabled, COALESCE(m.builtin, 0), p.headers, p.plugin_ids, 'default', m.created_at, m.updated_at
			FROM mcp_server m JOIN platform p ON p.`+joinKey+` = m.platform_id`); err != nil {
			return err
		}
	}
	// Drop the child side table before its old parent so the foreign key
	// cascade can never erase rows already copied into the new tables
	if mcpOld {
		if _, err := tx.ExecContext(ctx, "DROP TABLE mcp_server"); err != nil {
			return err
		}
	}
	if platOld {
		if _, err := tx.ExecContext(ctx, "DROP TABLE platform"); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "ALTER TABLE platform_new RENAME TO platform"); err != nil {
			return err
		}
	} else {
		if _, err := tx.ExecContext(ctx, "DROP TABLE platform_new"); err != nil {
			return err
		}
	}
	if mcpOld {
		if _, err := tx.ExecContext(ctx, "ALTER TABLE mcp_server_new RENAME TO mcp_server"); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// oauthClientProfileExpr maps a stored legacy client name (or an
// already-migrated profile id) onto the built-in profile id with the
// same behaviour, in SQL so the rebuild below stays one statement.
func oauthClientProfileExpr(column string) string {
	return "CASE WHEN trim(" + column + ") = 'opencode' THEN 'opencode' " +
		"WHEN trim(" + column + ") IN ('Claude Code', 'claude-code') THEN 'claude-code' " +
		"WHEN trim(" + column + ") = 'default' THEN 'default' ELSE 'default' END"
}

// migrateOAuthClientProfile moves mcp_server from the free-form
// oauth_client_name column to the built-in oauth_client_profile column:
// AgentFacade and blank become default, opencode stays opencode, Claude
// Code becomes claude-code and every other legacy name becomes default.
// A database already in the new shape (profile column present with the
// 'default' column default and only built-in values) is left alone apart
// from normalizing any stray value, so a second run never re-transforms.
func (s *Store) migrateOAuthClientProfile(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, "PRAGMA table_info(mcp_server)")
	if err != nil {
		return err
	}
	defaults := map[string]string{}
	present := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			rows.Close()
			return err
		}
		present[name] = true
		if dflt.Valid {
			defaults[name] = strings.TrimSpace(dflt.String)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	_, hasProfile := present["oauth_client_profile"]
	// Re-read names only when a column carried no default at all.
	if !present["oauth_client_profile"] && !present["oauth_client_name"] {
		// Either the table is absent (schemaSQL creates it, so this is a
		// defensive no-op) or both columns lack defaults; fall through to
		// the name-only check below.
		names, nerr := s.tableColumns(ctx, "mcp_server")
		if nerr != nil {
			return nerr
		}
		if !names["oauth_client_profile"] && !names["oauth_client_name"] {
			return nil
		}
		present = names
		_, hasProfile = names["oauth_client_profile"]
	}
	_, hasLegacy := present["oauth_client_name"]
	profileDefaultOK := defaults["oauth_client_profile"] == "'default'"
	if hasProfile && !hasLegacy && profileDefaultOK {
		return s.normalizeStoredOAuthClientProfiles(ctx)
	}
	source := "oauth_client_profile"
	if hasLegacy && !hasProfile {
		source = "oauth_client_name"
	}
	expr := oauthClientProfileExpr(source)
	if hasProfile && hasLegacy {
		expr = "CASE WHEN trim(oauth_client_profile) IN ('default', 'opencode', 'claude-code') " +
			"THEN trim(oauth_client_profile) ELSE " + oauthClientProfileExpr("oauth_client_name") + " END"
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DROP TABLE IF EXISTS mcp_server_new"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, mcpServerNewTableSQL); err != nil {
		return err
	}
	idCols, idVals := "", ""
	if present["id"] {
		idCols, idVals = "id, ", "id, "
	}
	insert := `INSERT INTO mcp_server_new (` + idCols + `route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at)
		SELECT ` + idVals + `route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, ` + expr + `, created_at, updated_at FROM mcp_server`
	if _, err := tx.ExecContext(ctx, insert); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DROP TABLE mcp_server"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "ALTER TABLE mcp_server_new RENAME TO mcp_server"); err != nil {
		return err
	}
	return tx.Commit()
}

// normalizeStoredOAuthClientProfiles rewrites any non-built-in stored
// profile (written by a direct store caller before validation existed)
// onto the profile that behaves like it.
func (s *Store) normalizeStoredOAuthClientProfiles(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, "SELECT route_address, oauth_client_profile FROM mcp_server")
	if err != nil {
		return err
	}
	type stored struct{ id, value string }
	var stale []stored
	for rows.Next() {
		var r stored
		if err := rows.Scan(&r.id, &r.value); err != nil {
			rows.Close()
			return err
		}
		normalized := normalizeOAuthClientProfile(r.value)
		if normalized != r.value {
			stale = append(stale, stored{id: r.id, value: normalized})
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, r := range stale {
		if _, err := s.db.ExecContext(ctx, "UPDATE mcp_server SET oauth_client_profile = ? WHERE route_address = ?", r.value, r.id); err != nil {
			return err
		}
	}
	return nil
}

// migrateMcpServerPrimaryID rebuilds the independent mcp_server table from
// route_address-as-PK to an autoincrement id PK plus a UNIQUE route_address.
// Every stored row and field survives; shape detection keeps a second run a
// no-op and preserves already-assigned primary keys.
func (s *Store) migrateMcpServerPrimaryID(ctx context.Context) error {
	cols, err := s.tableColumns(ctx, "mcp_server")
	if err != nil {
		return err
	}
	if cols["id"] {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DROP TABLE IF EXISTS mcp_server_new"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, mcpServerNewTableSQL); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO mcp_server_new (route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at)
		SELECT route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at
		FROM mcp_server ORDER BY route_address`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DROP TABLE mcp_server"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "ALTER TABLE mcp_server_new RENAME TO mcp_server"); err != nil {
		return err
	}
	return tx.Commit()
}

// migratePlatformPluginIDs folds the one-off single-value column into the
// array column (plugin-enable decisions §2.1/§4.1, storage (a) JSON array):
// old databases carry platform.plugin_id TEXT (” = 用户自建行); new ones
// carry platform.plugin_ids TEXT JSON array (default '[]'). The one-time
// migration copies each non-empty old value into a one-element JSON array
// and drops the old column; fresh databases already have the final shape
// from schema.sql and skip everything. Idempotent: a database that already
// has plugin_ids never re-runs the copy.
func (s *Store) migratePlatformPluginIDs(ctx context.Context) error {
	cols, err := s.platformColumns(ctx)
	if err != nil {
		return err
	}
	if cols["plugin_ids"] {
		// Already on the array shape: a plugin_id column here is the
		// decoupled single-owner column, not the legacy single-value one
		// this migration folds away, so both stay untouched.
		return nil
	}
	if _, err := s.db.ExecContext(ctx,
		"ALTER TABLE platform ADD COLUMN plugin_ids TEXT NOT NULL DEFAULT '[]'"); err != nil {
		return err
	}
	cols["plugin_ids"] = true
	if !cols["plugin_id"] {
		return nil
	}
	// 一次性迁移：旧单值行 —— 非空旧值包成单元素数组、空值落 '[]'。
	rows, err := s.db.QueryContext(ctx, "SELECT id, plugin_id FROM platform")
	if err != nil {
		return err
	}
	type legacyRow struct{ id, old string }
	var legacy []legacyRow
	for rows.Next() {
		var r legacyRow
		if err := rows.Scan(&r.id, &r.old); err != nil {
			rows.Close()
			return err
		}
		legacy = append(legacy, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, r := range legacy {
		ids := []string{}
		if r.old != "" {
			ids = []string{r.old}
		}
		raw, merr := json.Marshal(ids)
		if merr != nil {
			return merr
		}
		if _, err := s.db.ExecContext(ctx,
			"UPDATE platform SET plugin_ids = ? WHERE id = ?", string(raw), r.id); err != nil {
			return err
		}
	}
	_, err = s.db.ExecContext(ctx, "ALTER TABLE platform DROP COLUMN plugin_id")
	return err
}

// legacyDialectProtocol maps a pre-decoupling dialect kind word onto the
// protocol its rows spoke: before kind and protocol were decoupled the
// kind WAS the protocol, so an openai row spoke the chat surface, an
// anthropic row spoke messages and a responses row spoke responses.
func legacyDialectProtocol(kind string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "openai":
		return "chat", true
	case "anthropic":
		return "messages", true
	case "responses":
		return "responses", true
	case "gemini":
		return "gemini", true
	}
	return "", false
}

// dialectKeyOf reports whether word names a wire dialect key (a bases
// key or a manifest platform dialect), normalized to lowercase with the
// "messages" spelling folded onto its protocol word. Plugin platforms
// without bases address dialects by these keys directly.
func dialectKeyOf(word string) (string, bool) {
	switch w := strings.ToLower(strings.TrimSpace(word)); w {
	case "chat", "responses", "anthropic", "gemini":
		return w, true
	case "messages":
		return "messages", true
	}
	return "", false
}

// ProtocolDialect maps a protocol key (a bases key) onto the wire dialect
// word the pipeline speaks. Unknown keys ride the chat surface, which is
// the historical default for every unrecognized kind word.
func ProtocolDialect(protocol string) string {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "responses":
		return "responses"
	case "messages", "anthropic":
		return "anthropic"
	case "gemini":
		return "gemini"
	default:
		return "chat"
	}
}

// marshalBases encodes the bases map for storage; nil reads '{}'.
func marshalBases(bases map[string]string) (string, error) {
	if bases == nil {
		bases = map[string]string{}
	}
	raw, err := json.Marshal(bases)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// parseBases decodes the stored bases JSON; corrupt data reads empty so a
// damaged row surfaces as "no bases" instead of a fabricated address.
func parseBases(raw string) map[string]string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "null" {
		return map[string]string{}
	}
	out := map[string]string{}
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return map[string]string{}
	}
	return out
}

// OverrideProtocolOf reads the protocol field out of one stored override
// row's JSON data; absent or broken data reads as no override.
func OverrideProtocolOf(data string) string {
	var m map[string]any
	if err := json.Unmarshal([]byte(data), &m); err != nil {
		return ""
	}
	v, _ := m["protocol"].(string)
	return strings.TrimSpace(v)
}

// ResolvedProtocol is one platform row's answer for a model: which
// protocol serves it, at which base URL, in which wire dialect.
type ResolvedProtocol struct {
	Protocol string
	BaseURL  string
	Dialect  string
}

// ResolvePlatformProtocol is the single protocol-resolution entry point:
// a model override protocol that exists in bases wins, a stale override
// falls back to the platform default, and rows without bases keep their
// legacy base_url + kind dialect so pre-decoupling rows keep serving.
// Plugin rows (PluginID set) without bases are the exception: a known
// dialect key in the override or the default resolves directly at the
// row base, because manifest platforms declare dialects, not bases.
func ResolvePlatformProtocol(p PlatformRow, overrideProtocol string) (ResolvedProtocol, error) {
	bases := p.Bases
	if want := strings.TrimSpace(overrideProtocol); want != "" {
		if url, ok := bases[want]; ok {
			return ResolvedProtocol{Protocol: want, BaseURL: url, Dialect: ProtocolDialect(want)}, nil
		}
		// A plugin platform without bases addresses dialects by key: a
		// known dialect key override resolves at the row base instead
		// of falling through to the platform default.
		if len(bases) == 0 && p.PluginID != "" {
			if key, known := dialectKeyOf(want); known {
				return ResolvedProtocol{Protocol: key, BaseURL: p.BaseURL, Dialect: ProtocolDialect(key)}, nil
			}
		}
	}
	if def := strings.TrimSpace(p.DefaultProtocol); def != "" {
		if url, ok := bases[def]; ok {
			return ResolvedProtocol{Protocol: def, BaseURL: url, Dialect: ProtocolDialect(def)}, nil
		}
		// Same dialect-key path for the platform default: a plugin row
		// stamped with its manifest dialect (no bases) resolves by key
		// instead of erroring as not-in-bases.
		if len(bases) == 0 && p.PluginID != "" {
			if key, known := dialectKeyOf(def); known {
				return ResolvedProtocol{Protocol: key, BaseURL: p.BaseURL, Dialect: ProtocolDialect(key)}, nil
			}
		}
		return ResolvedProtocol{}, fmt.Errorf("store: platform %q default_protocol %q is not in bases", p.RouteAddress, def)
	}
	if len(bases) == 1 {
		for proto, url := range bases {
			return ResolvedProtocol{Protocol: proto, BaseURL: url, Dialect: ProtocolDialect(proto)}, nil
		}
	}
	if len(bases) > 0 {
		return ResolvedProtocol{}, fmt.Errorf("store: platform %q has bases but no default_protocol", p.RouteAddress)
	}
	proto, legacy := legacyDialectProtocol(p.Kind)
	if !legacy {
		proto = "chat"
	}
	return ResolvedProtocol{Protocol: proto, BaseURL: p.BaseURL, Dialect: ProtocolDialect(proto)}, nil
}

// ResolvePlatformProtocolForModel resolves one model's protocol for a
// platform, reading the model's platform_model_override protocol when the
// override rows carry one.
func ResolvePlatformProtocolForModel(p PlatformRow, overrides []OverrideRow, modelID string) (ResolvedProtocol, error) {
	protocol := ""
	for _, o := range overrides {
		if o.ModelID == modelID {
			protocol = OverrideProtocolOf(o.Data)
			break
		}
	}
	return ResolvePlatformProtocol(p, protocol)
}

// migratePlatformKindProtocol brings pre-decoupling platform rows onto
// the kind/protocol shape: legacy dialect kinds become the api kind with
// their base_url recorded as the matching protocol base, plugin rows
// gain plugin_id from their first attached plugin, and the region
// column is dropped because no reader remains. Idempotent: rows already
// carrying bases or a non-legacy kind are left alone.
func (s *Store) migratePlatformKindProtocol(ctx context.Context) error {
	for _, decl := range []string{
		"plugin_id TEXT NOT NULL DEFAULT ''",
		"enabled INTEGER NOT NULL DEFAULT 1",
		"bases TEXT NOT NULL DEFAULT '{}'",
		"default_protocol TEXT NOT NULL DEFAULT ''",
	} {
		if err := s.ensureColumn(ctx, "platform", decl); err != nil {
			return err
		}
	}
	cols, err := s.platformColumns(ctx)
	if err != nil {
		return err
	}
	rows, err := s.db.QueryContext(ctx, "SELECT id, kind, base_url, plugin_ids, plugin_id, bases, default_protocol FROM platform ORDER BY id")
	if err != nil {
		return err
	}
	type legacyRow struct {
		id                        int64
		kind, baseURL, pluginIDs  string
		pluginID, bases, defProto string
	}
	var legacy []legacyRow
	for rows.Next() {
		var r legacyRow
		if err := rows.Scan(&r.id, &r.kind, &r.baseURL, &r.pluginIDs, &r.pluginID, &r.bases, &r.defProto); err != nil {
			rows.Close()
			return err
		}
		legacy = append(legacy, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, r := range legacy {
		kind := strings.TrimSpace(r.kind)
		bases := parseBases(r.bases)
		defProto := strings.TrimSpace(r.defProto)
		pluginID := strings.TrimSpace(r.pluginID)
		changed := false
		if proto, isLegacy := legacyDialectProtocol(kind); isLegacy {
			kind = "api"
			changed = true
			if len(bases) == 0 && strings.TrimSpace(r.baseURL) != "" {
				bases = map[string]string{proto: r.baseURL}
			}
			if defProto == "" {
				if _, ok := bases[proto]; ok {
					defProto = proto
				}
			}
		} else if kind == "api" && len(bases) == 0 && strings.TrimSpace(r.baseURL) != "" {
			bases = map[string]string{"chat": r.baseURL}
			if defProto == "" {
				defProto = "chat"
			}
			changed = true
		}
		if pluginID == "" && kind != "api" {
			if ids := parsePluginIDs(r.pluginIDs); len(ids) > 0 {
				pluginID = ids[0]
				changed = true
			}
		}
		if !changed && kind == strings.TrimSpace(r.kind) && pluginID == strings.TrimSpace(r.pluginID) {
			continue
		}
		encoded, merr := marshalBases(bases)
		if merr != nil {
			return merr
		}
		if _, err := s.db.ExecContext(ctx,
			"UPDATE platform SET kind = ?, plugin_id = ?, bases = ?, default_protocol = ? WHERE id = ?",
			kind, pluginID, encoded, defProto, r.id); err != nil {
			return err
		}
	}
	if cols["region"] {
		if _, err := s.db.ExecContext(ctx, "ALTER TABLE platform DROP COLUMN region"); err != nil {
			return err
		}
	}
	return nil
}

// parsePluginIDs decodes the stored JSON array. Corrupt or legacy scalar
// values read as an empty list (never a fabricated match): the column is
// written only by this package's marshaling, so anything else is damage
// the caller should see as "no plugins", not guess at.
func parsePluginIDs(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "null" {
		return []string{}
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return []string{}
	}
	if ids == nil {
		return []string{}
	}
	return ids
}

// marshalPluginIDs encodes the array for storage; nil reads '[]'.
func marshalPluginIDs(ids []string) (string, error) {
	if ids == nil {
		ids = []string{}
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
func (s *Store) ensureColumn(ctx context.Context, table, decl string) error {
	rows, err := s.db.QueryContext(ctx, "PRAGMA table_info("+table+")")
	if err != nil {
		return err
	}
	defer rows.Close()
	name := strings.Fields(decl)[0]
	for rows.Next() {
		var cid int
		var colName, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
			return err
		}
		if colName == name {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, "ALTER TABLE "+table+" ADD COLUMN "+decl)
	return err
}

// Close closes the database.
func (s *Store) Close() error {
	if s.db == nil {
		return nil
	}
	return s.db.Close()
}

// ProviderRow mirrors the TS `provider` table (schema.ts:43-53): one row
// per account. Kind and BaseURL do NOT live on this table in TS — they are
// platform attributes (platform.kind / platform.base_url, joined in TS by
// providers.ts toRow via the platform templates/table). They are carried
// here per the dispatch contract and resolved from the `platform` table
// when present (empty otherwise); UpsertProvider never writes them to
// `provider`. Alias/CreatedAt/UpdatedAt likewise are TS columns carried
// for fidelity. See report for the full deviation table.
type ProviderRow struct {
	ID       string
	Platform string
	Kind     string
	BaseURL  string
	// Label/Headers/TraitsFromCommon 是所属 platform 行的同名格（LEFT JOIN
	// 随行读出）：ListUpstreams 组装 Upstream 时报的就是这几格（TS
	// platformMessage 的 label/headers/traitsFromCommon）。平台行不存在时
	// Label/Headers 为空——组装侧回退到 platform id。
	Label            string
	Headers          string
	TraitsFromCommon bool
	Alias            string
	Enabled          bool
	Weight           int
	CreatedAt        time.Time
	UpdatedAt        time.Time
	// PluginIDs 是该账号所属平台行挂着的插件（platform.plugin_ids 随行读出）：
	PluginIDs []string
	// ModelsURL 是该账号所属平台行的模型接口完整 URL（platform.models_url 随行读出）：空 = 走默认 base+/models。
	ModelsURL string
	// PluginID/Bases/DefaultProtocol/PlatformEnabled ride the same
	// platform join: protocol resolution and the row-level switch read
	// them without a second query.
	PluginID        string
	Bases           map[string]string
	DefaultProtocol string
	PlatformEnabled bool
	// IsMcp marks an account whose platform text names an mcp_server row
	// instead of a model platform row; Kind reads 'mcp' for these rows
	IsMcp bool
}

// PlatformEnabledOrDefault reports the owning platform row's switch. A
// hand-built row carrying none of the decoupled fields reads enabled,
// matching the stored column default its builder never saw.
func (r ProviderRow) PlatformEnabledOrDefault() bool {
	if r.PluginID == "" && len(r.Bases) == 0 && r.DefaultProtocol == "" {
		return true
	}
	return r.PlatformEnabled
}

// PlatformRow rebuilds the owning platform row's protocol fields from
// this account row's join, for protocol resolution at admin call sites.
func (r ProviderRow) PlatformRow() PlatformRow {
	return PlatformRow{
		RouteAddress:    r.Platform,
		Kind:            r.Kind,
		PluginID:        r.PluginID,
		BaseURL:         r.BaseURL,
		Bases:           r.Bases,
		DefaultProtocol: r.DefaultProtocol,
		Enabled:         r.PlatformEnabledOrDefault(),
	}
}

// providerJoinCols is the shared provider SELECT list: model platforms join
// platform(route_address), MCP accounts join mcp_server(route_address) and
// surface kind='mcp' with the server label/url/headers/plugin_ids
const providerJoinCols = `p.id, p.platform, p.alias, p.enabled, p.weight, p.created_at, p.updated_at,
		       CASE WHEN m.route_address IS NOT NULL THEN 'mcp' ELSE COALESCE(pl.kind, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN m.url ELSE COALESCE(pl.base_url, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN m.plugin_ids ELSE COALESCE(pl.plugin_ids, '[]') END,
		       CASE WHEN m.route_address IS NOT NULL THEN '' ELSE COALESCE(pl.models_url, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN m.label ELSE COALESCE(pl.label, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN m.headers ELSE COALESCE(pl.headers, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN 0 ELSE COALESCE(pl.traits_from_common, 0) END,
		       CASE WHEN m.route_address IS NOT NULL THEN 1 ELSE 0 END,
		       CASE WHEN m.route_address IS NOT NULL THEN '' ELSE COALESCE(pl.plugin_id, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN '{}' ELSE COALESCE(pl.bases, '{}') END,
		       CASE WHEN m.route_address IS NOT NULL THEN '' ELSE COALESCE(pl.default_protocol, '') END,
		       CASE WHEN m.route_address IS NOT NULL THEN 1 ELSE COALESCE(pl.enabled, 1) END`

const providerJoinFrom = `FROM provider p LEFT JOIN platform pl ON pl.route_address = p.platform LEFT JOIN mcp_server m ON m.route_address = p.platform`

// ListProviders returns every account ordered exactly as TS
// listProviders() does (lib/platform/providers.ts:81-85):
// ORDER BY platform, weight DESC, created_at, id.
func (s *Store) ListProviders(ctx context.Context) ([]ProviderRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+providerJoinCols+`
		`+providerJoinFrom+`
		ORDER BY p.platform, p.weight DESC, p.created_at, p.id`)
	if err != nil {
		return nil, fmt.Errorf("store: list providers: %w", err)
	}
	defer rows.Close()
	out := []ProviderRow{}
	for rows.Next() {
		var r ProviderRow
		var enabled int64
		var createdAt, updatedAt int64
		var pluginIDsRaw string
		var traits int64
		var isMcp int64
		var basesRaw string
		var platEnabled int64
		if err := rows.Scan(&r.ID, &r.Platform, &r.Alias, &enabled, &r.Weight, &createdAt, &updatedAt, &r.Kind, &r.BaseURL, &pluginIDsRaw, &r.ModelsURL, &r.Label, &r.Headers, &traits, &isMcp, &r.PluginID, &basesRaw, &r.DefaultProtocol, &platEnabled); err != nil {
			return nil, fmt.Errorf("store: scan provider: %w", err)
		}
		r.Enabled = enabled != 0
		r.IsMcp = isMcp != 0
		r.Bases = parseBases(basesRaw)
		r.PlatformEnabled = platEnabled != 0
		r.CreatedAt = time.UnixMilli(createdAt).UTC()
		r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
		r.PluginIDs = parsePluginIDs(pluginIDsRaw)
		r.TraitsFromCommon = traits != 0
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list providers: %w", err)
	}
	return out, nil
}

// UpsertProvider inserts or updates one account row. Weight follows the
// TS clamp in updateProvider (providers.ts:173): [-10000, 10000]. A zero
// CreatedAt/UpdatedAt falls back to now (TS addAccount sets both to now;
// updateProvider bumps updated_at). Kind/BaseURL are platform attributes
// and are not persisted by this call (documented deviation).
func (s *Store) UpsertProvider(ctx context.Context, r ProviderRow) error {
	if r.Weight < -10000 {
		r.Weight = -10000
	}
	if r.Weight > 10000 {
		r.Weight = 10000
	}
	now := time.Now()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	updated := r.UpdatedAt
	if updated.IsZero() {
		updated = now
	}
	enabled := int64(0)
	if r.Enabled {
		enabled = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO provider (id, platform, alias, enabled, weight, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			platform = excluded.platform,
			alias = excluded.alias,
			enabled = excluded.enabled,
			weight = excluded.weight,
			updated_at = excluded.updated_at`,
		r.ID, r.Platform, r.Alias, enabled, r.Weight,
		r.CreatedAt.UnixMilli(), updated.UnixMilli())
	if err != nil {
		return fmt.Errorf("store: upsert provider: %w", err)
	}
	return nil
}

// UsageRow is the slim token-usage shape from the dispatch contract. It
// maps onto usage_event (usage.ts:92-113): ProviderID→upstream_id,
// Model→upstream_model, Output→completion_tokens, At→ts (Unix ms; day/hour
// derived in local time exactly as TS localDay/localHour). Input is the
// TOTAL input: per TS usageTotals (usage.ts:438-450), Anthropic-shaped
// reports split input into uncached + cache_read + cache_write, so the
// caller folds CacheRead/CacheWrite into Input before recording — those
// two fields have no usage_event columns (TS never stores them separately)
// and are carried here only so callers can pass the split through
// TokenTotals-style shapes. The remaining NOT NULL columns TS carries
// (agent_model/agent/client/ok/status/…) default to empty/0/1 here — see
// report deviation table.
type UsageRow struct {
	ProviderID string
	Model      string
	Input      int
	Output     int
	CacheRead  int
	CacheWrite int
	At         time.Time

	// Full usage_event face (TS UsageEvent / UsageEventInput, lib/store/usage.ts).
	AgentModel      string
	Agent           string
	SessionID       string
	ParentSessionID string
	SessionName     string
	AgentName       string
	Client          string
	Ok              bool
	Status          int
	ReasoningTokens int
	LatencyMs       int64
	Error           string
	UpstreamStatus  int
	UpstreamMessage string
}

// RecordUsage appends one usage_event row.
func (s *Store) RecordUsage(ctx context.Context, u UsageRow) error {
	at := u.At
	if at.IsZero() {
		at = time.Now()
	}
	ts := at.UnixMilli()
	day := at.Format("2006-01-02")
	hour := at.Hour()
	// Legacy callers construct UsageRow with only ProviderID/Model/Input/
	// Output/At (no Ok/Status/Error): those rows record a completed success
	// (TS ok = 1). Failure rows always carry a non-zero status or an error.
	ok := u.Ok
	if !ok && u.Status == 0 && u.Error == "" {
		ok = true
	}
	okInt := 0
	if ok {
		okInt = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO usage_event (ts, day, hour, upstream_id, upstream_model, agent_model,
			agent, session_id, parent_session_id, session_name, agent_name, client, ok, status,
			prompt_tokens, completion_tokens, reasoning_tokens, latency_ms, error,
			upstream_status, upstream_message)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		ts, day, hour, u.ProviderID, u.Model, u.AgentModel,
		u.Agent, u.SessionID, u.ParentSessionID, u.SessionName, u.AgentName, u.Client, okInt, u.Status,
		u.Input, u.Output, u.ReasoningTokens, u.LatencyMs, u.Error,
		u.UpstreamStatus, u.UpstreamMessage)
	if err != nil {
		return fmt.Errorf("store: record usage: %w", err)
	}
	return nil
}

// ── 账号行与凭据行（admin 账号写面） ────────────────────────────────────────
//
// 形状对齐 TS lib/platform/providers.ts（provider() / nextAccountId() /
// deleteProviderCredentials() / deleteProviderRow()）、lib/store/secrets.ts
// （setSecret/getSecret/listSecrets/deleteSecret）与 lib/route/cooldown.ts 的
// clearCooldown 落点（cooldown 表）。usage_event 不在这里碰：注销/删账号按 TS
// 只留请求日志与用量统计的痕迹。

// getProviderQuery 与 ListProviders 同列序（含 platform 表的 kind/base_url join）。
const getProviderQuery = `
		SELECT ` + providerJoinCols + `
		` + providerJoinFrom + `
		WHERE p.id = ?`

// GetProvider returns one account row by id (TS provider(id)); the bool is
// false when no such row exists.
func (s *Store) GetProvider(ctx context.Context, id string) (ProviderRow, bool, error) {
	var r ProviderRow
	var enabled, createdAt, updatedAt, traits, isMcp, platEnabled int64
	var basesRaw string
	var pluginIDsRaw string
	err := s.db.QueryRowContext(ctx, getProviderQuery, id).Scan(
		&r.ID, &r.Platform, &r.Alias, &enabled, &r.Weight, &createdAt, &updatedAt, &r.Kind, &r.BaseURL, &pluginIDsRaw, &r.ModelsURL, &r.Label, &r.Headers, &traits, &isMcp, &r.PluginID, &basesRaw, &r.DefaultProtocol, &platEnabled)
	if err == sql.ErrNoRows {
		return ProviderRow{}, false, nil
	}
	if err != nil {
		return ProviderRow{}, false, fmt.Errorf("store: get provider %q: %w", id, err)
	}
	r.Enabled = enabled != 0
	r.IsMcp = isMcp != 0
	r.CreatedAt = time.UnixMilli(createdAt).UTC()
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	r.PluginIDs = parsePluginIDs(pluginIDsRaw)
	r.TraitsFromCommon = traits != 0
	r.Bases = parseBases(basesRaw)
	r.PlatformEnabled = platEnabled != 0
	return r, true, nil
}

// NextAccountID returns the next unused account id (TS nextAccountId,
// providers.ts:204-221): one past the largest numeric id ever issued, never
// refilling a hole — a deleted id stays retired so a recycled id cannot
// inherit the old account's cooldown/log residue.
func (s *Store) NextAccountID(ctx context.Context) (string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT id FROM provider ORDER BY id")
	if err != nil {
		return "", fmt.Errorf("store: list provider ids: %w", err)
	}
	defer rows.Close()
	next := 1
	taken := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return "", fmt.Errorf("store: scan provider id: %w", err)
		}
		taken[id] = true
		if n, ok := parseDecimalID(id); ok && n+1 > next {
			next = n + 1
		}
	}
	if err := rows.Err(); err != nil {
		return "", fmt.Errorf("store: list provider ids: %w", err)
	}
	for taken[strconv.Itoa(next)] {
		next++
	}
	return strconv.Itoa(next), nil
}

// parseDecimalID reports whether id is a plain unsigned decimal (TS /^\d+$/).
func parseDecimalID(id string) (int, bool) {
	if id == "" {
		return 0, false
	}
	for _, c := range id {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(id)
	if err != nil {
		return 0, false
	}
	return n, true
}

// DeleteProviderRow deletes one account row only (TS deleteProviderRow);
// credentials are the caller's job (admin forgetAccountRecords). The bool
// reports whether a row was actually deleted.
func (s *Store) DeleteProviderRow(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM provider WHERE id = ?", id)
	if err != nil {
		return false, fmt.Errorf("store: delete provider %q: %w", id, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: delete provider %q: %w", id, err)
	}
	return n > 0, nil
}

// DeleteCooldown clears one account's cooldown row (TS clearCooldown). A
// missing row is not an error.
func (s *Store) DeleteCooldown(ctx context.Context, providerID string) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM cooldown WHERE provider_id = ?", providerID); err != nil {
		return fmt.Errorf("store: delete cooldown %q: %w", providerID, err)
	}
	return nil
}

// PlatformRowLite is the slice of a platform-table row the account write
// face needs (existence + label for the default alias). TS reads the full
// row via openPlatformOf(); kind/base_url ride along for the same join
// ListProviders already does.
type PlatformRowLite struct {
	ID              int64
	RouteAddress    string
	Label           string
	Kind            string
	BaseURL         string
	PluginIDs       []string
	ModelsURL       string
	PluginID        string
	Enabled         bool
	Bases           map[string]string
	DefaultProtocol string
}

// GetPlatform returns one open-platform row by route address (the text
// platform identifier providers carry); false when no such row exists.
// MCP servers live in their own table and never match here
func (s *Store) GetPlatform(ctx context.Context, id string) (PlatformRowLite, bool, error) {
	var r PlatformRowLite
	var pluginIDsRaw string
	var liteEnabled int64
	var basesRaw string
	err := s.db.QueryRowContext(ctx,
		"SELECT id, route_address, label, kind, base_url, plugin_ids, models_url, plugin_id, enabled, bases, default_protocol FROM platform WHERE route_address = ?", id).Scan(
		&r.ID, &r.RouteAddress, &r.Label, &r.Kind, &r.BaseURL, &pluginIDsRaw, &r.ModelsURL, &r.PluginID, &liteEnabled, &basesRaw, &r.DefaultProtocol)
	if err == sql.ErrNoRows {
		return PlatformRowLite{}, false, nil
	}
	if err != nil {
		return PlatformRowLite{}, false, fmt.Errorf("store: get platform %q: %w", id, err)
	}
	r.PluginIDs = parsePluginIDs(pluginIDsRaw)
	r.Enabled = liteEnabled != 0
	r.Bases = parseBases(basesRaw)
	return r, true, nil
}

// ListPlatformIDs returns every model platform route address, ordered
// by the autoincrement primary key (the "known:" tail of
// TS's ACCOUNT_PLATFORM_NOT_FOUND message)
func (s *Store) ListPlatformIDs(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT route_address FROM platform ORDER BY id")
	if err != nil {
		return nil, fmt.Errorf("store: list platforms: %w", err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("store: scan platform id: %w", err)
		}
		out = append(out, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list platforms: %w", err)
	}
	return out, nil
}

// SecretRow mirrors one secrets-table row (TS SecretRow, secrets.ts): Data
// is the decrypted JSON text; decoding it is the caller's job (TS getSecret
// parses and narrows; a broken row reads as no secret). EncVersion and
// KeyVersion report the stored envelope state after any lazy migration the
// read triggered, so callers can tell encrypted rows from legacy plaintext
type SecretRow struct {
	ID        string
	Kind      string
	Data      string
	UpdatedAt time.Time
	// EncVersion is 1 for envelope-encrypted rows and 0 for legacy
	// plaintext or gateway_key HMAC rows
	EncVersion int
	// KeyVersion is the master key version the row was sealed under
	KeyVersion int
}

// UpsertSecret writes one secret row whole (TS setSecret): id + kind +
// JSON-text data, updated_at = now. The plaintext is sealed under the
// current keyring before it reaches the database file.
func (s *Store) UpsertSecret(ctx context.Context, id, kind, data string) error {
	if err := s.writeSecret(ctx, id, kind, data, time.Now().UTC().UnixMilli()); err != nil {
		return fmt.Errorf("store: upsert secret %q: %w", id, err)
	}
	return nil
}

// GetSecret reads one secret row by id and decrypts it transparently; false
// when absent. A row whose plaintext Data is empty reads as absent, matching
// TS getSecret's `!row?.data`. A legacy plaintext row is migrated to an
// encrypted row on read so unmigrated databases heal without a restart.
func (s *Store) GetSecret(ctx context.Context, id string) (SecretRow, bool, error) {
	raw, found, err := s.readRawSecret(ctx, id)
	if err != nil || !found {
		return SecretRow{}, false, err
	}
	plain, err := s.openSecretRow(raw)
	if err != nil {
		return SecretRow{}, false, fmt.Errorf("store: get secret %q: %w", id, err)
	}
	if plain == "" {
		return SecretRow{}, false, nil
	}
	encVersion := raw.EncVersion
	keyVersion := raw.KeyVersion
	if raw.EncVersion == 0 && raw.Kind != gatewayKeyKind && raw.ID != gatewayKeysSecretID {
		if merr := s.writeSecretRows(ctx, []rawSecretRow{raw}); merr == nil {
			encVersion = secretEncVersion
			if s.keyring != nil {
				keyVersion = s.keyring.CurrentVersion()
			}
		} else {
			slog.Warn("store: lazy secret migration failed", "secret_id", raw.ID, "error", merr.Error())
		}
	}
	return SecretRow{
		ID:         raw.ID,
		Kind:       raw.Kind,
		Data:       plain,
		UpdatedAt:  time.UnixMilli(raw.UpdatedAt).UTC(),
		EncVersion: encVersion,
		KeyVersion: keyVersion,
	}, true, nil
}

// ListSecrets returns every secret whose id starts with prefix, ordered by
// id (TS listSecrets), each row transparently decrypted. The prefix match
// is a substr comparison, not LIKE, so a '%' or '_' inside an account id
// cannot widen the match.
func (s *Store) ListSecrets(ctx context.Context, prefix string) ([]SecretRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, kind, data, updated_at, enc_version, key_version, nonce, wrapped_dek, dek_nonce FROM secrets
		WHERE substr(id, 1, ?) = ? ORDER BY id`, len(prefix), prefix)
	if err != nil {
		return nil, fmt.Errorf("store: list secrets %q: %w", prefix, err)
	}
	defer rows.Close()
	rawRows := []rawSecretRow{}
	for rows.Next() {
		raw, err := scanRawSecret(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan secret: %w", err)
		}
		rawRows = append(rawRows, raw)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list secrets %q: %w", prefix, err)
	}
	out := []SecretRow{}
	for _, raw := range rawRows {
		plain, err := s.openSecretRow(raw)
		if err != nil {
			return nil, fmt.Errorf("store: list secrets %q: %w", raw.ID, err)
		}
		out = append(out, SecretRow{
			ID:         raw.ID,
			Kind:       raw.Kind,
			Data:       plain,
			UpdatedAt:  time.UnixMilli(raw.UpdatedAt).UTC(),
			EncVersion: raw.EncVersion,
			KeyVersion: raw.KeyVersion,
		})
	}
	return out, nil
}

// DeleteSecret deletes one secret row by exact id; returns rows removed.
func (s *Store) DeleteSecret(ctx context.Context, id string) (int, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM secrets WHERE id = ?", id)
	if err != nil {
		return 0, fmt.Errorf("store: delete secret %q: %w", id, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete secret %q: %w", id, err)
	}
	return int(n), nil
}

// SetSecret writes one secret row whole (TS setSecret), sealing the data
// before it reaches disk. An empty data reads back as absent (GetSecret),
// matching TS's `!row?.data` check.
func (s *Store) SetSecret(ctx context.Context, id, kind, data string) error {
	if err := s.writeSecret(ctx, id, kind, data, time.Now().UTC().UnixMilli()); err != nil {
		return fmt.Errorf("store: set secret %q: %w", id, err)
	}
	return nil
}

// DeleteProviderCredentials deletes every secret belonging to one account
// (TS deleteProviderCredentials, providers.ts:239-257): the session row
// (session:provider:<id>), every key row below it
// (key:provider:<id>:<suffix>), and the legacy account rows
// (account:<id>…), each matched exactly or followed by a ':' boundary —
// a provider named `minimax` owns key:provider:minimax:plan but not
// session:provider:minimax-code-m-plan. Returns rows removed.
func (s *Store) DeleteProviderCredentials(ctx context.Context, id string) (int, error) {
	prefixes := []string{
		"session:provider:" + id,
		"key:provider:" + id,
		"account:" + id,
	}
	removed := 0
	for _, prefix := range prefixes {
		res, err := s.db.ExecContext(ctx,
			"DELETE FROM secrets WHERE id = ? OR substr(id, 1, ?) = ?",
			prefix, len(prefix)+1, prefix+":")
		if err != nil {
			return removed, fmt.Errorf("store: delete credentials %q: %w", id, err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return removed, fmt.Errorf("store: delete credentials %q: %w", id, err)
		}
		removed += int(n)
	}
	return removed, nil
}

// ── 平台面（admin 收尾：open-platforms + platform_policy + session_map） ──

// PlatformRow is one platform-table row (TS OpenPlatformRow,
// open-platforms.ts). Models is the stored JSON verbatim
// ({items,traits,fetchedAt}); Headers the stored JSON verbatim.
type PlatformRow struct {
	// ID is the autoincrement primary key (row identity for updates)
	ID int64
	// RouteAddress is the routing identifier providers carry (the former text id)
	RouteAddress     string
	Label            string
	BaseURL          string
	Models           string
	TraitsFromCommon bool
	Kind             string
	// PluginID is the owning plugin for a plugin-registered row; empty
	// means a user-built api row. plugin_registered reads exactly this.
	PluginID        string
	Enabled         bool
	Bases           map[string]string
	DefaultProtocol string
	Headers         string
	CreatedAt       time.Time
	UpdatedAt       time.Time
	// PluginIDs 是这行挂着的插件（JSON 数组落盘）：空 = 没有插件认领这行；
	// 非空可多枚（dialect 与 quota 两面可同挂一行，设计 §2.1）。
	PluginIDs []string
	// ModelsURL 是模型接口的完整 URL（整段替换）：空 = 走默认 base_url + /models。
	ModelsURL string
}

// platformCols is the shared SELECT column list (TS listOpenPlatforms).
const platformCols = `id, route_address, label, base_url, models, traits_from_common, kind, plugin_id, enabled, bases, default_protocol, headers, created_at, updated_at, plugin_ids, models_url`

func scanPlatformRow(sc interface{ Scan(...any) error }) (PlatformRow, error) {
	var r PlatformRow
	var traits int64
	var createdAt, updatedAt int64
	var pluginIDsRaw string
	var enabled int64
	var basesRaw string
	if err := sc.Scan(&r.ID, &r.RouteAddress, &r.Label, &r.BaseURL, &r.Models, &traits, &r.Kind, &r.PluginID, &enabled, &basesRaw, &r.DefaultProtocol, &r.Headers, &createdAt, &updatedAt, &pluginIDsRaw, &r.ModelsURL); err != nil {
		return PlatformRow{}, err
	}
	r.TraitsFromCommon = traits != 0
	r.Enabled = enabled != 0
	r.Bases = parseBases(basesRaw)
	r.CreatedAt = time.UnixMilli(createdAt).UTC()
	r.PluginIDs = parsePluginIDs(pluginIDsRaw)
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	return r, nil
}

// ListPlatforms returns every open-platform row ordered by id
// (TS listOpenPlatforms).
func (s *Store) ListPlatforms(ctx context.Context) ([]PlatformRow, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+platformCols+" FROM platform ORDER BY id")
	if err != nil {
		return nil, fmt.Errorf("store: list platforms: %w", err)
	}
	defer rows.Close()
	out := []PlatformRow{}
	for rows.Next() {
		r, err := scanPlatformRow(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan platform: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list platforms: %w", err)
	}
	return out, nil
}

// GetPlatformFull returns one platform row whole; false when absent.
func (s *Store) GetPlatformFull(ctx context.Context, id string) (PlatformRow, bool, error) {
	row := s.db.QueryRowContext(ctx, "SELECT "+platformCols+" FROM platform WHERE route_address = ?", id)
	r, err := scanPlatformRow(row)
	if err == sql.ErrNoRows {
		return PlatformRow{}, false, nil
	}
	if err != nil {
		return PlatformRow{}, false, fmt.Errorf("store: get platform %q: %w", id, err)
	}
	return r, true, nil
}

// GetPlatformByID returns one platform row by autoincrement primary key;
// false when absent. Update flows locate rows by this key so a route
// rename can never miss its row
func (s *Store) GetPlatformByID(ctx context.Context, id int64) (PlatformRow, bool, error) {
	row := s.db.QueryRowContext(ctx, "SELECT "+platformCols+" FROM platform WHERE id = ?", id)
	r, err := scanPlatformRow(row)
	if err == sql.ErrNoRows {
		return PlatformRow{}, false, nil
	}
	if err != nil {
		return PlatformRow{}, false, fmt.Errorf("store: get platform by id %d: %w", id, err)
	}
	return r, true, nil
}

// InsertPlatform inserts one platform row (TS createOpenPlatform INSERT).
// A UNIQUE-violation error surfaces verbatim (callers map it to
// PLATFORM_ALREADY_EXISTS, TS open-platforms.ts INSERT catch).
func (s *Store) InsertPlatform(ctx context.Context, r PlatformRow) error {
	pluginIDs, merr := marshalPluginIDs(r.PluginIDs)
	if merr != nil {
		return merr
	}
	r = normalizePlatformRow(r)
	basesRaw, merr := marshalBases(r.Bases)
	if merr != nil {
		return merr
	}
	traits := int64(0)
	if r.TraitsFromCommon {
		traits = 1
	}
	enabled := int64(0)
	if r.Enabled {
		enabled = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO platform (route_address, label, base_url, models, traits_from_common, kind, plugin_id, enabled, bases, default_protocol, headers, created_at, updated_at, plugin_ids, models_url)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.RouteAddress, r.Label, r.BaseURL, r.Models, traits, r.Kind, r.PluginID, enabled, basesRaw, r.DefaultProtocol, r.Headers,
		r.CreatedAt.UnixMilli(), r.UpdatedAt.UnixMilli(), pluginIDs, r.ModelsURL)
	if err != nil {
		return fmt.Errorf("store: insert platform %q: %w", r.RouteAddress, err)
	}
	return nil
}

// normalizePlatformRow folds a caller-built row onto the decoupled
// shape: legacy dialect kind words become the api kind with their
// base_url recorded as the matching protocol base, and a plugin row
// without plugin_id inherits its first attached plugin. A row built in
// the old zero-value shape (no plugin_id, no bases, no default) reads
// as enabled, matching the column default its builders never saw; a
// row stating any new field must state enabled itself.
func normalizePlatformRow(r PlatformRow) PlatformRow {
	legacyShape := r.PluginID == "" && len(r.Bases) == 0 && r.DefaultProtocol == ""
	kind := strings.TrimSpace(r.Kind)
	if proto, isLegacy := legacyDialectProtocol(kind); isLegacy {
		r.Kind = "api"
		if len(r.Bases) == 0 && strings.TrimSpace(r.BaseURL) != "" {
			r.Bases = map[string]string{proto: r.BaseURL}
		}
		if r.DefaultProtocol == "" {
			if _, ok := r.Bases[proto]; ok {
				r.DefaultProtocol = proto
			}
		}
	} else if kind == "api" {
		r.Kind = "api"
		if len(r.Bases) == 0 && strings.TrimSpace(r.BaseURL) != "" {
			r.Bases = map[string]string{"chat": r.BaseURL}
			if r.DefaultProtocol == "" {
				r.DefaultProtocol = "chat"
			}
		}
		if r.DefaultProtocol == "" && len(r.Bases) == 1 {
			for proto := range r.Bases {
				r.DefaultProtocol = proto
			}
		}
	} else {
		r.Kind = kind
		if r.PluginID == "" && len(r.PluginIDs) > 0 {
			r.PluginID = r.PluginIDs[0]
		}
	}
	if legacyShape && !r.Enabled {
		r.Enabled = true
	}
	return r
}

// fillStoredPlatformFields preserves the stored decoupled fields when a
// legacy-shaped update carries none of them, so old callers that only
// patch label/base_url/kind cannot silently wipe bases or plugin_id.
func fillStoredPlatformFields(r *PlatformRow, curPluginID string, curEnabled bool, curBases map[string]string, curDefault string) {
	if r.PluginID == "" && len(r.Bases) == 0 && r.DefaultProtocol == "" {
		r.PluginID = curPluginID
		r.Enabled = curEnabled
		r.Bases = curBases
		r.DefaultProtocol = curDefault
	}
}

// ClaimPlatformPlugin 认领一行：把 pluginID 追加进 platform.plugin_ids
// 数组（已在数组里不重复加——设计 §2.1/§4.1）。插件播种/倒挂与建行
// 自动匹配都走这一处。行不存在时无事可做。
func (s *Store) ClaimPlatformPlugin(ctx context.Context, platformID, pluginID string) error {
	pluginID = strings.TrimSpace(pluginID)
	if pluginID == "" {
		return nil
	}
	var raw string
	err := s.db.QueryRowContext(ctx,
		"SELECT plugin_ids FROM platform WHERE route_address = ?", platformID).Scan(&raw)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return fmt.Errorf("store: claim platform %q for plugin %q: %w", platformID, pluginID, err)
	}
	ids := parsePluginIDs(raw)
	for _, id := range ids {
		if id == pluginID {
			return nil
		}
	}
	ids = append(ids, pluginID)
	encoded, merr := marshalPluginIDs(ids)
	if merr != nil {
		return fmt.Errorf("store: claim platform %q for plugin %q: %w", platformID, pluginID, merr)
	}
	_, err = s.db.ExecContext(ctx,
		"UPDATE platform SET plugin_ids = ?, updated_at = ? WHERE route_address = ?",
		encoded, time.Now().UTC().UnixMilli(), platformID)
	if err != nil {
		return fmt.Errorf("store: claim platform %q for plugin %q: %w", platformID, pluginID, err)
	}
	return nil
}

// SetPlatformPluginIDs 整体替换一行平台的 plugin_ids 数组。预置行由
// 插件播种/倒挂按插件 id 精确重算，旧插件拆区后清掉失效链接。
func (s *Store) SetPlatformPluginIDs(ctx context.Context, platformID string, pluginIDs []string) error {
	encoded, err := marshalPluginIDs(pluginIDs)
	if err != nil {
		return fmt.Errorf("store: set platform %q plugin ids: %w", platformID, err)
	}
	_, err = s.db.ExecContext(ctx,
		"UPDATE platform SET plugin_ids = ?, updated_at = ? WHERE route_address = ?",
		encoded, time.Now().UTC().UnixMilli(), platformID)
	if err != nil {
		return fmt.Errorf("store: set platform %q plugin ids: %w", platformID, err)
	}
	return nil
}

// DeletePluginRow 删掉插件表的一行（拆区后旧插件 id 的登记行迁移用）。
func (s *Store) DeletePluginRow(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM plugin WHERE id = ?", id)
	if err != nil {
		return fmt.Errorf("store: delete plugin %q: %w", id, err)
	}
	return nil
}

// ── 插件面（设计 §2.2：plugin 表，state 一列是启停唯一真相）──

// PluginRow 是一行 plugin 表。State 是枚举同词字符串（off/active），与
// pluginrt.State 一一对应；Manifest 是清单原文 JSON。
type PluginRow struct {
	ID        string
	Source    string
	State     string
	Manifest  string
	UpdatedAt time.Time
}

const pluginCols = `id, source, state, manifest, updated_at`

func scanPluginRow(sc interface{ Scan(...any) error }) (PluginRow, error) {
	var r PluginRow
	var updatedAt int64
	if err := sc.Scan(&r.ID, &r.Source, &r.State, &r.Manifest, &updatedAt); err != nil {
		return PluginRow{}, err
	}
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	return r, nil
}

// ListPlugins 返回 plugin 表全行，按 id 排（ListPlugins 接口面全量回）。
func (s *Store) ListPlugins(ctx context.Context) ([]PluginRow, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+pluginCols+" FROM plugin ORDER BY id")
	if err != nil {
		return nil, fmt.Errorf("store: list plugins: %w", err)
	}
	defer rows.Close()
	out := []PluginRow{}
	for rows.Next() {
		r, err := scanPluginRow(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan plugin: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list plugins: %w", err)
	}
	return out, nil
}

// GetPluginRow 返回一行；不存在时 false。
func (s *Store) GetPluginRow(ctx context.Context, id string) (PluginRow, bool, error) {
	row := s.db.QueryRowContext(ctx, "SELECT "+pluginCols+" FROM plugin WHERE id = ?", id)
	r, err := scanPluginRow(row)
	if err == sql.ErrNoRows {
		return PluginRow{}, false, nil
	}
	if err != nil {
		return PluginRow{}, false, fmt.Errorf("store: get plugin %q: %w", id, err)
	}
	return r, true, nil
}

// UpsertPluginRow 写一行登记：不存在插入（state 照给，扫描登记时给 off）；
// 已存在只更新 source/manifest/updated_at，不覆盖 state（启动扫描不得把用户
// 开着的插件打回 off，设计 §2.3 顺序①）。
func (s *Store) UpsertPluginRow(ctx context.Context, r PluginRow) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO plugin (id, source, state, manifest, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET source = excluded.source,
			manifest = excluded.manifest, updated_at = excluded.updated_at`,
		r.ID, r.Source, r.State, r.Manifest, r.UpdatedAt.UnixMilli())
	if err != nil {
		return fmt.Errorf("store: upsert plugin %q: %w", r.ID, err)
	}
	return nil
}

// SetPluginRowState 只改 state 列（开关面：SetPluginState 写库走这里）。
func (s *Store) SetPluginRowState(ctx context.Context, id, state string) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE plugin SET state = ?, updated_at = ? WHERE id = ?",
		state, time.Now().UTC().UnixMilli(), id)
	if err != nil {
		return fmt.Errorf("store: set plugin %q state %q: %w", id, state, err)
	}
	return nil
}

// UpdatePlatformRow updates label/base_url/traits/kind/headers/models_url/
// updated_at on the row located by autoincrement primary key (r.ID).
// route_address deliberately stays put here: a route change goes through
// RenamePlatform so every text reference cascades in the same transaction
func (s *Store) UpdatePlatformRow(ctx context.Context, r PlatformRow) error {
	basesRaw, merr := marshalBases(r.Bases)
	if merr != nil {
		return merr
	}
	if r.PluginID == "" && len(r.Bases) == 0 && r.DefaultProtocol == "" {
		var curPluginID, curBases, curDefault string
		var curEnabled int64
		err := s.db.QueryRowContext(ctx,
			"SELECT plugin_id, enabled, bases, default_protocol FROM platform WHERE id = ?", r.ID).
			Scan(&curPluginID, &curEnabled, &curBases, &curDefault)
		if err != nil {
			return fmt.Errorf("store: update platform %d: %w", r.ID, err)
		}
		fillStoredPlatformFields(&r, curPluginID, curEnabled != 0, parseBases(curBases), curDefault)
		basesRaw, merr = marshalBases(r.Bases)
		if merr != nil {
			return merr
		}
	}
	traits := int64(0)
	if r.TraitsFromCommon {
		traits = 1
	}
	enabled := int64(0)
	if r.Enabled {
		enabled = 1
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE platform SET label = ?, base_url = ?, traits_from_common = ?,
			kind = COALESCE(NULLIF(?, ''), kind), plugin_id = COALESCE(NULLIF(?, ''), plugin_id),
			enabled = ?, bases = ?, default_protocol = ?,
			headers = ?, models_url = ?, updated_at = ? WHERE id = ?`,
		r.Label, r.BaseURL, traits, r.Kind, r.PluginID, enabled, basesRaw, r.DefaultProtocol, r.Headers, r.ModelsURL, r.UpdatedAt.UnixMilli(), r.ID)
	if err != nil {
		return fmt.Errorf("store: update platform %d: %w", r.ID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: update platform %d: %w", r.ID, err)
	}
	if n == 0 {
		return fmt.Errorf("store: update platform %d: %w", r.ID, sql.ErrNoRows)
	}
	return nil
}

// RenamePlatform changes one platform's route_address and carries every
// structured reference along in a single transaction. The row is located
// by autoincrement primary key (primaryID); r.RouteAddress is the new
// route and the remaining fields apply the submitted
// label/base_url/traits/kind/headers/models_url/updated_at (empty Kind
// stays as stored). The primary key never changes. usage_event is
// history and is deliberately left pointing at the old route. Any failed
// statement rolls the whole rename back
func (s *Store) RenamePlatform(ctx context.Context, primaryID int64, r PlatformRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, err)
	}
	defer tx.Rollback()
	var oldRoute string
	var curPluginID, curBases, curDefault string
	var curEnabled int64
	if err := tx.QueryRowContext(ctx, "SELECT route_address, plugin_id, enabled, bases, default_protocol FROM platform WHERE id = ?", primaryID).Scan(&oldRoute, &curPluginID, &curEnabled, &curBases, &curDefault); err != nil {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, err)
	}
	fillStoredPlatformFields(&r, curPluginID, curEnabled != 0, parseBases(curBases), curDefault)
	basesRaw, merr := marshalBases(r.Bases)
	if merr != nil {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, merr)
	}
	traits := int64(0)
	if r.TraitsFromCommon {
		traits = 1
	}
	enabled := int64(0)
	if r.Enabled {
		enabled = 1
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE platform SET route_address = ?, label = ?, base_url = ?, traits_from_common = ?,
			kind = COALESCE(NULLIF(?, ''), kind), plugin_id = COALESCE(NULLIF(?, ''), plugin_id),
			enabled = ?, bases = ?, default_protocol = ?,
			headers = ?, models_url = ?, updated_at = ? WHERE id = ?`,
		r.RouteAddress, r.Label, r.BaseURL, traits, r.Kind, r.PluginID, enabled, basesRaw, r.DefaultProtocol, r.Headers, r.ModelsURL, r.UpdatedAt.UnixMilli(), primaryID)
	if err != nil {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, err)
	}
	if n == 0 {
		return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, sql.ErrNoRows)
	}
	if oldRoute != r.RouteAddress {
		cascades := []string{
			"UPDATE provider SET platform = ? WHERE platform = ?",
			"UPDATE platform_policy SET platform = ? WHERE platform = ?",
			"UPDATE platform_model_override SET platform_id = ? WHERE platform_id = ?",
			"UPDATE session_map SET upstream = ? WHERE upstream = ?",
			"UPDATE platform_pin SET platform = ? WHERE platform = ?",
			"UPDATE response_session SET platform_id = ? WHERE platform_id = ?",
			"UPDATE aggregate_target SET group_name = ? WHERE group_name = ?",
			"UPDATE aggregate_usage SET group_name = ? WHERE group_name = ?",
		}
		for _, q := range cascades {
			if _, err := tx.ExecContext(ctx, q, r.RouteAddress, oldRoute); err != nil {
				return fmt.Errorf("store: rename platform %d -> %q: %w", primaryID, r.RouteAddress, err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: rename platform %d -> %q commit: %w", primaryID, r.RouteAddress, err)
	}
	return nil
}

// UpdatePlatformModels replaces the stored catalog JSON (TS
// syncPlatformModels UPDATE; updated_at moves only when content changes —
// the caller passes the already-decided updated_at).
func (s *Store) UpdatePlatformModels(ctx context.Context, id, models string, updatedAt time.Time) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE platform SET models = ?, updated_at = ? WHERE route_address = ?",
		models, updatedAt.UnixMilli(), id)
	if err != nil {
		return fmt.Errorf("store: sync platform models %q: %w", id, err)
	}
	return nil
}

// DeletePlatformRow deletes one platform row inside BEGIN IMMEDIATE with
// the existence re-read (TS deleteOpenPlatform). Missing → (false, nil).
func (s *Store) DeletePlatformRow(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: delete platform begin: %w", err)
	}
	defer tx.Rollback()
	var one int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM platform WHERE route_address = ?", id).Scan(&one)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: delete platform %q: %w", id, err)
	}
	res, err := tx.ExecContext(ctx, "DELETE FROM platform WHERE route_address = ?", id)
	if err != nil {
		return false, fmt.Errorf("store: delete platform %q: %w", id, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: delete platform %q: %w", id, err)
	}
	if n == 0 {
		return false, nil
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("store: delete platform commit: %w", err)
	}
	return true, nil
}

// SetPlatformPolicy writes one platform_policy row (TS setPlatformPolicy).
func (s *Store) SetPlatformPolicy(ctx context.Context, platform, policy string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO platform_policy (platform, policy, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(platform) DO UPDATE SET policy = excluded.policy,
			updated_at = excluded.updated_at`,
		platform, policy, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: set platform policy %q: %w", platform, err)
	}
	return nil
}

// GetPlatformPolicy reads one platform's policy word; "" when no row.
func (s *Store) GetPlatformPolicy(ctx context.Context, platform string) (string, error) {
	var p string
	err := s.db.QueryRowContext(ctx,
		"SELECT policy FROM platform_policy WHERE platform = ?", platform).Scan(&p)
	if err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("store: get platform policy %q: %w", platform, err)
	}
	return p, nil
}

// ListPlatformPolicies returns every platform_policy row (TS platformsOf).
func (s *Store) ListPlatformPolicies(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT platform, policy FROM platform_policy")
	if err != nil {
		return nil, fmt.Errorf("store: list platform policies: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var platform, policy string
		if err := rows.Scan(&platform, &policy); err != nil {
			return nil, fmt.Errorf("store: scan platform policy: %w", err)
		}
		out[platform] = policy
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list platform policies: %w", err)
	}
	return out, nil
}

// DeletePlatformPolicy removes one platform_policy row (TS forgetPlatformPolicy).
func (s *Store) DeletePlatformPolicy(ctx context.Context, platform string) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM platform_policy WHERE platform = ?", platform); err != nil {
		return fmt.Errorf("store: delete platform policy %q: %w", platform, err)
	}
	return nil
}

// DeleteSessionMapByUpstream deletes every session_map row of one
// upstream (TS forgetUpstreamSessions); returns rows removed.
func (s *Store) DeleteSessionMapByUpstream(ctx context.Context, upstream string) (int, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM session_map WHERE upstream = ?", upstream)
	if err != nil {
		return 0, fmt.Errorf("store: delete session map %q: %w", upstream, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete session map %q: %w", upstream, err)
	}
	return int(n), nil
}

// ListCooldowns returns every cooldown row (TS cooldowns()). Expired rows may
// be present; callers decide whether to surface them.
func (s *Store) ListCooldowns(ctx context.Context) ([]CooldownRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT provider_id, until_ms, reason, updated_at FROM cooldown`)
	if err != nil {
		return nil, fmt.Errorf("store: list cooldowns: %w", err)
	}
	defer rows.Close()
	out := []CooldownRow{}
	for rows.Next() {
		var r CooldownRow
		var until, updated int64
		if err := rows.Scan(&r.ProviderID, &until, &r.Reason, &updated); err != nil {
			return nil, fmt.Errorf("store: scan cooldown: %w", err)
		}
		r.UntilMs = until
		r.UpdatedAt = time.UnixMilli(updated)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list cooldowns: %w", err)
	}
	return out, nil
}

// ListSessionMap returns every session_map row (provider-session views /
// blockers); ordered by upstream, client_session_id.
type SessionMapRow struct {
	Upstream        string
	ClientSessionID string
	SessionID       string
	CreatedAt       time.Time
}

func (s *Store) ListSessionMap(ctx context.Context) ([]SessionMapRow, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT upstream, client_session_id, session_id, created_at FROM session_map ORDER BY upstream, client_session_id")
	if err != nil {
		return nil, fmt.Errorf("store: list session map: %w", err)
	}
	defer rows.Close()
	out := []SessionMapRow{}
	for rows.Next() {
		var r SessionMapRow
		var createdAt int64
		if err := rows.Scan(&r.Upstream, &r.ClientSessionID, &r.SessionID, &createdAt); err != nil {
			return nil, fmt.Errorf("store: scan session map: %w", err)
		}
		r.CreatedAt = time.UnixMilli(createdAt).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list session map: %w", err)
	}
	return out, nil
}

// ── 发布模型（aggregate_* 三表，TS catalog/aggregate.ts） ──

// AggregateModelRow mirrors one aggregate_model row plus its targets
// (TS AggregateModel). Nullable columns ride as pointers: nil = inherit.
type AggregateModelRow struct {
	ID              string
	DisplayName     string
	Enabled         bool
	Strategy        string
	ContextWindow   *int64
	MaxOutputTokens *int64
	Reasoning       *bool
	ToolCall        *bool
	EffortOptions   []string // nil = inherit (NULL or [])
	Targets         []AggregateTargetRow
	// ScheduleRules and ScheduleFallback carry the schedule strategy's
	// time rotation. They live in the schedule_config JSON column so an
	// old row simply has none, and a non-schedule strategy ignores them.
	ScheduleRules    []AggregateScheduleRuleRow
	ScheduleFallback *AggregateTargetRow
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// AggregateTargetRow mirrors one aggregate_target row
// (TS AggregateTarget with DB position kept).
type AggregateTargetRow struct {
	Group         string
	UpstreamModel string
	Weight        int64
	Position      int64
	Enabled       bool
	// TargetModel names a nested published model when non-empty: the
	// target resolves through that model instead of a platform group.
	// Storage encoding keeps the legacy primary key usable: a nested row
	// stores group_name='' and upstream_model=<target model id> alongside
	// this column, so distinct nested targets never collide on the key.
	TargetModel string
}

// AggregateScheduleRuleRow mirrors one schedule rule: a local-time window
// (weekdays empty = every day, start inclusive, end exclusive, start > end
// crosses midnight) selecting Target.
type AggregateScheduleRuleRow struct {
	Weekdays []int
	Start    string
	End      string
	Target   AggregateTargetRow
}

// AggregateUsageRow mirrors one aggregate_usage row (TS AggregateUsage).
type AggregateUsageRow struct {
	ModelID          string
	Group            string
	UpstreamModel    string
	Requests         int64
	Succeeded        int64
	Failed           int64
	PromptTokens     int64
	CompletionTokens int64
	LastUsedAt       time.Time
}

// ListAggregateModels returns every published model ordered by id with
// targets ordered by weight DESC, upstream_model (TS listAggregateModels).
func (s *Store) ListAggregateModels(ctx context.Context) ([]AggregateModelRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, display_name, enabled, strategy, context_window, max_output_tokens,
			reasoning, tool_call, effort_options, schedule_config, created_at, updated_at
		FROM aggregate_model ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("store: list aggregate models: %w", err)
	}
	defer rows.Close()
	out := []AggregateModelRow{}
	for rows.Next() {
		var r AggregateModelRow
		var enabled int64
		var cw, mo, rs, tc sql.NullInt64
		var effort sql.NullString
		var scheduleCfg sql.NullString
		var createdAt, updatedAt int64
		if err := rows.Scan(&r.ID, &r.DisplayName, &enabled, &r.Strategy, &cw, &mo, &rs, &tc, &effort, &scheduleCfg, &createdAt, &updatedAt); err != nil {
			return nil, fmt.Errorf("store: scan aggregate model: %w", err)
		}
		r.Enabled = enabled != 0
		if cw.Valid {
			v := cw.Int64
			r.ContextWindow = &v
		}
		if mo.Valid {
			v := mo.Int64
			r.MaxOutputTokens = &v
		}
		if rs.Valid {
			v := rs.Int64 != 0
			r.Reasoning = &v
		}
		if tc.Valid {
			v := tc.Int64 != 0
			r.ToolCall = &v
		}
		r.EffortOptions = parseEffortOptionsCol(effort)
		r.ScheduleRules, r.ScheduleFallback = parseScheduleConfig(scheduleCfg)
		r.CreatedAt = time.UnixMilli(createdAt).UTC()
		r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list aggregate models: %w", err)
	}
	targets, err := s.listAggregateTargets(ctx)
	if err != nil {
		return nil, err
	}
	for i := range out {
		if ts, ok := targets[out[i].ID]; ok {
			out[i].Targets = ts
		} else {
			out[i].Targets = []AggregateTargetRow{}
		}
	}
	return out, nil
}

func (s *Store) listAggregateTargets(ctx context.Context) (map[string][]AggregateTargetRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT model_id, group_name, upstream_model, weight, position, enabled, COALESCE(target_model, '')
		FROM aggregate_target ORDER BY model_id, weight DESC, upstream_model`)
	if err != nil {
		return nil, fmt.Errorf("store: list aggregate targets: %w", err)
	}
	defer rows.Close()
	out := map[string][]AggregateTargetRow{}
	for rows.Next() {
		var modelID string
		var t AggregateTargetRow
		var enabled int64
		if err := rows.Scan(&modelID, &t.Group, &t.UpstreamModel, &t.Weight, &t.Position, &enabled, &t.TargetModel); err != nil {
			return nil, fmt.Errorf("store: scan aggregate target: %w", err)
		}
		if t.TargetModel != "" {
			// Nested rows encode the child id in upstream_model for the
			// legacy key (see AggregateTargetRow): surface only TargetModel.
			t.Group = ""
			t.UpstreamModel = ""
		}
		t.Enabled = enabled != 0
		out[modelID] = append(out[modelID], t)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list aggregate targets: %w", err)
	}
	return out, nil
}

// GetAggregateModel returns one published model with targets, or false.
func (s *Store) GetAggregateModel(ctx context.Context, id string) (AggregateModelRow, bool, error) {
	all, err := s.ListAggregateModels(ctx)
	if err != nil {
		return AggregateModelRow{}, false, err
	}
	for _, m := range all {
		if m.ID == id {
			return m, true, nil
		}
	}
	return AggregateModelRow{}, false, nil
}

// scheduleConfigJSON is the stored shape of the schedule_config column:
// rules keep their order because the first match wins at resolve time.
type scheduleConfigJSON struct {
	Rules    []scheduleRuleJSON  `json:"rules"`
	Fallback *scheduleTargetJSON `json:"fallback"`
}

type scheduleRuleJSON struct {
	Weekdays []int              `json:"weekdays,omitempty"`
	Start    string             `json:"start"`
	End      string             `json:"end"`
	Target   scheduleTargetJSON `json:"target"`
}

type scheduleTargetJSON struct {
	Group         string `json:"group"`
	UpstreamModel string `json:"upstream_model"`
	TargetModel   string `json:"target_model,omitempty"`
	Weight        int64  `json:"weight"`
	Enabled       bool   `json:"enabled"`
}

func targetToScheduleJSON(t AggregateTargetRow) scheduleTargetJSON {
	return scheduleTargetJSON{Group: t.Group, UpstreamModel: t.UpstreamModel, TargetModel: t.TargetModel, Weight: t.Weight, Enabled: t.Enabled}
}

func targetFromScheduleJSON(j scheduleTargetJSON) AggregateTargetRow {
	return AggregateTargetRow{Group: j.Group, UpstreamModel: j.UpstreamModel, TargetModel: j.TargetModel, Weight: j.Weight, Enabled: j.Enabled}
}

// marshalScheduleConfig encodes the schedule column; empty stays NULL so
// historical rows and non-schedule models read back with no rules.
func marshalScheduleConfig(rules []AggregateScheduleRuleRow, fallback *AggregateTargetRow) string {
	if len(rules) == 0 && fallback == nil {
		return ""
	}
	cfg := scheduleConfigJSON{}
	for _, r := range rules {
		cfg.Rules = append(cfg.Rules, scheduleRuleJSON{Weekdays: r.Weekdays, Start: r.Start, End: r.End, Target: targetToScheduleJSON(r.Target)})
	}
	if fallback != nil {
		f := targetToScheduleJSON(*fallback)
		cfg.Fallback = &f
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return ""
	}
	return string(raw)
}

func parseScheduleConfig(col sql.NullString) ([]AggregateScheduleRuleRow, *AggregateTargetRow) {
	if !col.Valid || strings.TrimSpace(col.String) == "" {
		return nil, nil
	}
	var cfg scheduleConfigJSON
	if err := json.Unmarshal([]byte(col.String), &cfg); err != nil {
		// Keep the nil semantics for corrupt rows, but never swallow the
		// parse failure silently because the schedule would vanish quietly
		slog.Warn("store: corrupt schedule_config ignored", "error", err.Error())
		return nil, nil
	}
	var rules []AggregateScheduleRuleRow
	for _, r := range cfg.Rules {
		rules = append(rules, AggregateScheduleRuleRow{Weekdays: r.Weekdays, Start: r.Start, End: r.End, Target: targetFromScheduleJSON(r.Target)})
	}
	var fallback *AggregateTargetRow
	if cfg.Fallback != nil {
		t := targetFromScheduleJSON(*cfg.Fallback)
		fallback = &t
	}
	return rules, fallback
}

// SaveAggregateModel upserts one model plus replaces its targets in one
// transaction (TS saveAggregateModel; created_at preserved on update).
func (s *Store) SaveAggregateModel(ctx context.Context, m AggregateModelRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: save aggregate model: %w", err)
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	var createdAt int64
	err = tx.QueryRowContext(ctx, "SELECT created_at FROM aggregate_model WHERE id = ?", m.ID).Scan(&createdAt)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("store: save aggregate model %q: %w", m.ID, err)
	}
	if err == sql.ErrNoRows {
		createdAt = now.UnixMilli()
	}
	enabled := int64(0)
	if m.Enabled {
		enabled = 1
	}
	var cw, mo, rs, tc any
	if m.ContextWindow != nil {
		cw = *m.ContextWindow
	}
	if m.MaxOutputTokens != nil {
		mo = *m.MaxOutputTokens
	}
	if m.Reasoning != nil {
		if *m.Reasoning {
			rs = int64(1)
		} else {
			rs = int64(0)
		}
	}
	if m.ToolCall != nil {
		if *m.ToolCall {
			tc = int64(1)
		} else {
			tc = int64(0)
		}
	}
	var effort any
	if effortsJSON(m.EffortOptions) != "" {
		effort = effortsJSON(m.EffortOptions)
	}
	var scheduleCfg any
	if raw := marshalScheduleConfig(m.ScheduleRules, m.ScheduleFallback); raw != "" {
		scheduleCfg = raw
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO aggregate_model (id, display_name, enabled, strategy, context_window, max_output_tokens,
			reasoning, tool_call, effort_options, schedule_config, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name,
			enabled = excluded.enabled, strategy = excluded.strategy,
			context_window = excluded.context_window, max_output_tokens = excluded.max_output_tokens,
			reasoning = excluded.reasoning, tool_call = excluded.tool_call,
			effort_options = excluded.effort_options, schedule_config = excluded.schedule_config, updated_at = excluded.updated_at`,
		m.ID, m.DisplayName, enabled, m.Strategy, cw, mo, rs, tc, effort, scheduleCfg, createdAt, now.UnixMilli()); err != nil {
		return fmt.Errorf("store: save aggregate model %q: %w", m.ID, err)
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM aggregate_target WHERE model_id = ?", m.ID); err != nil {
		return fmt.Errorf("store: save aggregate model %q: %w", m.ID, err)
	}
	for i, t := range m.Targets {
		tenabled := int64(0)
		if t.Enabled {
			tenabled = 1
		}
		pos := t.Position
		if i > 0 && t.Position == 0 {
			pos = int64(i)
		}
		groupName, upstreamModel := t.Group, t.UpstreamModel
		if t.TargetModel != "" {
			// Encode the child in upstream_model so the legacy primary
			// key stays unique across distinct nested targets.
			groupName, upstreamModel = "", t.TargetModel
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO aggregate_target (model_id, group_name, upstream_model, weight, position, enabled, target_model)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			m.ID, groupName, upstreamModel, t.Weight, pos, tenabled, t.TargetModel); err != nil {
			return fmt.Errorf("store: save aggregate target %q: %w", m.ID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: save aggregate model commit: %w", err)
	}
	return nil
}

// DeleteAggregateModel removes a model and its targets (TS
// deleteAggregateModel; usage rows stay — TS leaves them too).
func (s *Store) DeleteAggregateModel(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: delete aggregate model %q: %w", id, err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM aggregate_target WHERE model_id = ?", id); err != nil {
		return fmt.Errorf("store: delete aggregate model %q: %w", id, err)
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM aggregate_model WHERE id = ?", id); err != nil {
		return fmt.Errorf("store: delete aggregate model %q: %w", id, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: delete aggregate model commit: %w", err)
	}
	return nil
}

// ListAggregateUsage returns every traffic counter, requests DESC
// (TS listAggregateUsage).
func (s *Store) ListAggregateUsage(ctx context.Context) ([]AggregateUsageRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT model_id, group_name, upstream_model, requests, succeeded, failed,
			prompt_tokens, completion_tokens, last_used_at
		FROM aggregate_usage ORDER BY requests DESC`)
	if err != nil {
		return nil, fmt.Errorf("store: list aggregate usage: %w", err)
	}
	defer rows.Close()
	out := []AggregateUsageRow{}
	for rows.Next() {
		var r AggregateUsageRow
		var lastUsed int64
		if err := rows.Scan(&r.ModelID, &r.Group, &r.UpstreamModel, &r.Requests, &r.Succeeded, &r.Failed, &r.PromptTokens, &r.CompletionTokens, &lastUsed); err != nil {
			return nil, fmt.Errorf("store: scan aggregate usage: %w", err)
		}
		r.LastUsedAt = time.UnixMilli(lastUsed).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list aggregate usage: %w", err)
	}
	return out, nil
}

// AggregateUsageEntry is one aggregate target traffic note (TS
// recordAggregateUsage entry): one upsert adds request count, ok/failed and
// tokens against (modelId, group, upstreamModel).
type AggregateUsageEntry struct {
	ModelID          string
	Group            string
	UpstreamModel    string
	Ok               bool
	PromptTokens     int64
	CompletionTokens int64
}

// RecordAggregateUsage upserts one aggregate_usage counter row with the TS
// aggregate.ts INSERT ... ON CONFLICT semantics.
func (s *Store) RecordAggregateUsage(ctx context.Context, e AggregateUsageEntry) error {
	succeeded, failed := 0, 1
	if e.Ok {
		succeeded, failed = 1, 0
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO aggregate_usage (model_id, group_name, upstream_model, requests,
			succeeded, failed, prompt_tokens, completion_tokens, last_used_at)
		VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
		ON CONFLICT(model_id, group_name, upstream_model) DO UPDATE SET
			requests = requests + 1,
			succeeded = succeeded + excluded.succeeded,
			failed = failed + excluded.failed,
			prompt_tokens = prompt_tokens + excluded.prompt_tokens,
			completion_tokens = completion_tokens + excluded.completion_tokens,
			last_used_at = excluded.last_used_at`,
		e.ModelID, e.Group, e.UpstreamModel, succeeded, failed,
		e.PromptTokens, e.CompletionTokens, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: record aggregate usage: %w", err)
	}
	return nil
}

// ── 人工模型元数据（platform_model_override，TS catalog/model-overrides.ts） ──

// OverrideRow mirrors one platform_model_override row: Data is the
// stored JSON verbatim (only written fields; id lives in the column).
type OverrideRow struct {
	PlatformID string
	ModelID    string
	Data       string
}

// ListOverrides returns one platform's override rows ordered by
// model_id (TS listModelOverrides); broken rows read as absent in the
// caller (TS readRow skips them — the admin face keeps the JSON and
// lets the proto mapper decide).
func (s *Store) ListOverrides(ctx context.Context, platformID string) ([]OverrideRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT platform_id, model_id, data FROM platform_model_override
		WHERE platform_id = ? ORDER BY model_id`, platformID)
	if err != nil {
		return nil, fmt.Errorf("store: list overrides %q: %w", platformID, err)
	}
	defer rows.Close()
	out := []OverrideRow{}
	for rows.Next() {
		var r OverrideRow
		if err := rows.Scan(&r.PlatformID, &r.ModelID, &r.Data); err != nil {
			return nil, fmt.Errorf("store: scan override: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list overrides %q: %w", platformID, err)
	}
	return out, nil
}

// UpsertOverrides writes a batch of override rows in one transaction
// (TS upsertModelOverrides: INSERT ON CONFLICT per row).
func (s *Store) UpsertOverrides(ctx context.Context, platformID string, rows []OverrideRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: upsert overrides %q: %w", platformID, err)
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO platform_model_override (platform_id, model_id, data) VALUES (?, ?, ?)
		ON CONFLICT(platform_id, model_id) DO UPDATE SET data = excluded.data`)
	if err != nil {
		return fmt.Errorf("store: upsert overrides %q: %w", platformID, err)
	}
	defer stmt.Close()
	for _, r := range rows {
		if _, err := stmt.ExecContext(ctx, platformID, r.ModelID, r.Data); err != nil {
			return fmt.Errorf("store: upsert override %q/%q: %w", platformID, r.ModelID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: upsert overrides commit: %w", err)
	}
	return nil
}

// DeleteOverride removes one override row; returns rows removed
// (TS deleteModelOverride).
func (s *Store) DeleteOverride(ctx context.Context, platformID, modelID string) (int, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM platform_model_override WHERE platform_id = ? AND model_id = ?", platformID, modelID)
	if err != nil {
		return 0, fmt.Errorf("store: delete override %q/%q: %w", platformID, modelID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete override %q/%q: %w", platformID, modelID, err)
	}
	return int(n), nil
}

// DeleteOverridesByPlatform removes every override of one platform
// (TS forgetPlatformModelOverrides); returns rows removed.
func (s *Store) DeleteOverridesByPlatform(ctx context.Context, platformID string) (int, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM platform_model_override WHERE platform_id = ?", platformID)
	if err != nil {
		return 0, fmt.Errorf("store: delete overrides of %q: %w", platformID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete overrides of %q: %w", platformID, err)
	}
	return int(n), nil
}

// ── Responses 续写会话（response_session，previous_response_id 第一阶段） ──

// ResponseSessionRow mirrors one response_session row: one upstream Responses
// response id, the previous_response_id it continues, the target that produced
// it (platform/account/dialect) and the reserved history column (empty this
// phase; later phases store Responses item JSON). Times are persisted as Unix
// milliseconds.
type ResponseSessionRow struct {
	ResponseID         string
	PreviousResponseID string
	PlatformID         string
	AccountID          string
	Dialect            string
	History            string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// UpsertResponseSession inserts or updates one response_session row. A zero
// CreatedAt/UpdatedAt falls back to now; on conflict the original created_at
// stays and updated_at moves with the write.
func (s *Store) UpsertResponseSession(ctx context.Context, r ResponseSessionRow) error {
	now := time.Now()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	updated := r.UpdatedAt
	if updated.IsZero() {
		updated = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO response_session (
			response_id, previous_response_id, platform_id, account_id,
			dialect, history, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(response_id) DO UPDATE SET
			previous_response_id = excluded.previous_response_id,
			platform_id = excluded.platform_id,
			account_id = excluded.account_id,
			dialect = excluded.dialect,
			history = excluded.history,
			updated_at = excluded.updated_at`,
		r.ResponseID, r.PreviousResponseID, r.PlatformID, r.AccountID,
		r.Dialect, r.History, r.CreatedAt.UnixMilli(), updated.UnixMilli())
	if err != nil {
		return fmt.Errorf("store: upsert response_session %q: %w", r.ResponseID, err)
	}
	return nil
}

// GetResponseSession reads one response_session row by response id; missing
// yields (zero, false, nil).
func (s *Store) GetResponseSession(ctx context.Context, id string) (ResponseSessionRow, bool, error) {
	var r ResponseSessionRow
	var created, updated int64
	err := s.db.QueryRowContext(ctx, `
		SELECT response_id, previous_response_id, platform_id, account_id,
		       dialect, history, created_at, updated_at
		FROM response_session WHERE response_id = ?`, id).Scan(
		&r.ResponseID, &r.PreviousResponseID, &r.PlatformID, &r.AccountID,
		&r.Dialect, &r.History, &created, &updated)
	if err == sql.ErrNoRows {
		return ResponseSessionRow{}, false, nil
	}
	if err != nil {
		return ResponseSessionRow{}, false, fmt.Errorf("store: get response_session %q: %w", id, err)
	}
	r.CreatedAt = time.UnixMilli(created).UTC()
	r.UpdatedAt = time.UnixMilli(updated).UTC()
	return r, true, nil
}

// DeleteResponseSessionsByAccount removes every response_session row produced
// by one account; returns rows removed.
func (s *Store) DeleteResponseSessionsByAccount(ctx context.Context, accountID string) (int, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM response_session WHERE account_id = ?", accountID)
	if err != nil {
		return 0, fmt.Errorf("store: delete response_session of account %q: %w", accountID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete response_session of account %q: %w", accountID, err)
	}
	return int(n), nil
}

// DeleteResponseSessionsByPlatform removes every response_session row produced
// by one platform; returns rows removed.
func (s *Store) DeleteResponseSessionsByPlatform(ctx context.Context, platformID string) (int, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM response_session WHERE platform_id = ?", platformID)
	if err != nil {
		return 0, fmt.Errorf("store: delete response_session of platform %q: %w", platformID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete response_session of platform %q: %w", platformID, err)
	}
	return int(n), nil
}

// ── 用量明细（usage_event，TS store/usage.ts + admin/usage.ts） ──

// UsageEventRow mirrors one usage_event row (TS UsageEvent).
type UsageEventRow struct {
	ID               int64
	Ts               int64
	Day              string
	Hour             int64
	UpstreamID       string
	UpstreamModel    string
	AgentModel       string
	Agent            string
	SessionID        string
	ParentSessionID  string
	SessionName      string
	AgentName        string
	Client           string
	Ok               bool
	Status           int64
	PromptTokens     int64
	CompletionTokens int64
	ReasoningTokens  int64
	LatencyMs        int64
	Error            string
	UpstreamStatus   int64
	UpstreamMessage  string
}

const usageEventCols = `id, ts, day, hour, upstream_id, upstream_model, agent_model, agent,
	session_id, parent_session_id, session_name, agent_name, client, ok, status,
	prompt_tokens, completion_tokens, reasoning_tokens, latency_ms, error,
	upstream_status, upstream_message`

func scanUsageEvent(sc interface{ Scan(...any) error }) (UsageEventRow, error) {
	var r UsageEventRow
	var ok int64
	if err := sc.Scan(&r.ID, &r.Ts, &r.Day, &r.Hour, &r.UpstreamID, &r.UpstreamModel, &r.AgentModel,
		&r.Agent, &r.SessionID, &r.ParentSessionID, &r.SessionName, &r.AgentName, &r.Client, &ok,
		&r.Status, &r.PromptTokens, &r.CompletionTokens, &r.ReasoningTokens, &r.LatencyMs, &r.Error,
		&r.UpstreamStatus, &r.UpstreamMessage); err != nil {
		return UsageEventRow{}, err
	}
	r.Ok = ok != 0
	return r, nil
}

// ListUsageEvents returns matching events newest-first (TS listUsage:
// ORDER BY id DESC; limit applied in SQL here, TS slices after the
// read — same rows). model matches upstream_model OR agent_model
// (TS listUsage filter).
func (s *Store) ListUsageEvents(ctx context.Context, upstreamID, model string, limit int64, beforeID int64, sinceMs int64) ([]UsageEventRow, error) {
	q := "SELECT " + usageEventCols + " FROM usage_event WHERE 1 = 1"
	args := []any{}
	if upstreamID != "" {
		q += " AND upstream_id = ?"
		args = append(args, upstreamID)
	}
	if model != "" {
		q += " AND (upstream_model = ? OR agent_model = ?)"
		args = append(args, model, model)
	}
	if sinceMs > 0 {
		q += " AND ts >= ?"
		args = append(args, sinceMs)
	}
	if beforeID > 0 {
		q += " AND id < ?"
		args = append(args, beforeID)
	}
	q += " ORDER BY id DESC"
	if limit > 0 {
		q += " LIMIT ?"
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list usage events: %w", err)
	}
	defer rows.Close()
	out := []UsageEventRow{}
	for rows.Next() {
		r, err := scanUsageEvent(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan usage event: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list usage events: %w", err)
	}
	return out, nil
}

// UpstreamErrorGroupRow is one aggregated upstream-refusal group.
// Message is already normalized (volatile JSON ids stripped) before grouping;
// kind classification was removed — callers classify by UpstreamStatus.
type UpstreamErrorGroupRow struct {
	UpstreamID     string
	Model          string
	UpstreamStatus int64
	Message        string
	Count          int64
	FirstTs        int64
	LastTs         int64
}

// upstreamErrorVolatileKeys maps a folded JSON key (lowercase alphanumerics
// only) to "this is a per-request id". Such ids must not split otherwise
// identical error bodies into separate groups.
var upstreamErrorVolatileKeys = map[string]struct{}{
	"requestid":          {},
	"reqid":              {},
	"traceid":            {},
	"tracedid":           {},
	"logid":              {},
	"spanid":             {},
	"xrequestid":         {},
	"xtraceid":           {},
	"xlogid":             {},
	"correlationid":      {},
	"xcorrelationid":     {},
	"traceparent":        {},
	"tracestate":         {},
	"xcloudtracecontext": {},
	"xamznrequestid":     {},
	"xamzcfid":           {},
	"xgoogrequestid":     {},
}

func foldUpstreamErrorKey(key string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(key) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func isVolatileUpstreamErrorKey(key string) bool {
	_, ok := upstreamErrorVolatileKeys[foldUpstreamErrorKey(key)]
	return ok
}

// Volatile-id normalization is deliberately platform-agnostic: upstreams wrap
// per-request ids into free text (the new-api refusal is a JSON body whose
// message reads "... (distributor) (request id: 20261217142814...)"), so
// reading only known JSON id fields cannot merge those bodies. Every string in
// the body instead has id-shaped tokens replaced with volatileIDPlaceholder:
//
//   - a UUID anywhere in the text (hyphenated form);
//   - a maximal ASCII alphanumeric run of at least volatileIDMinRun bytes that
//     carries both letters and digits (long hashes / mixed request ids). The
//     scan breaks at hyphens, dots and other punctuation, so hyphenated model
//     names such as "iceman-contributor-free" or
//     "deepseek-v4.1-flash-1214" stay visible;
//   - the value following an id-ish label ("request id: r1", "trace_id=ab12")
//     even when it is too short to look like a hash, because a labelled id is
//     per-request by definition.
//
// The explicit JSON key list below stays as a complement for short ids that a
// keyed body spells out (request_id: "r1"); the generic token replacement is
// what catches ids nested in message text and unknown field names.
const (
	volatileIDPlaceholder = "<id>"
	volatileIDMinRun      = 16
)

var (
	volatileUUIDRe = regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`)
	// Label + separator + value: "request id: abc", "trace_id=abc",
	// "x-request-id: \"abc\"". Only the value is replaced.
	volatileIDLabelRe = regexp.MustCompile(`(?i)\b((?:request|req|trace|traced|span|log|correlation)[ _-]?id)(\s*[:=]\s*["']?)([A-Za-z0-9][A-Za-z0-9._:+-]*)`)
)

func isASCIIAlnum(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// longVolatileIDRun reports whether a maximal alphanumeric run is a hash-like
// per-request id: long enough and mixing letters with digits. Hyphenated model
// names never form such a run (the hyphen splits the scan).
func longVolatileIDRun(run string) bool {
	if len(run) < volatileIDMinRun {
		return false
	}
	letter, digit := false, false
	for i := 0; i < len(run); i++ {
		switch c := run[i]; {
		case c >= '0' && c <= '9':
			digit = true
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'):
			letter = true
		}
	}
	return letter && digit
}

// replaceVolatileIDRuns replaces every long mixed alphanumeric run.
func replaceVolatileIDRuns(s string) string {
	if s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	start := -1
	flush := func(end int) {
		if start < 0 {
			return
		}
		if longVolatileIDRun(s[start:end]) {
			b.WriteString(volatileIDPlaceholder)
		} else {
			b.WriteString(s[start:end])
		}
		start = -1
	}
	for i := 0; i < len(s); i++ {
		if isASCIIAlnum(s[i]) {
			if start < 0 {
				start = i
			}
			continue
		}
		flush(i)
		b.WriteByte(s[i])
	}
	flush(len(s))
	return b.String()
}

// replaceVolatileIDText is the string-level half of the normalization.
func replaceVolatileIDText(s string) string {
	if s == "" {
		return ""
	}
	s = volatileIDLabelRe.ReplaceAllString(s, "$1$2"+volatileIDPlaceholder)
	s = volatileUUIDRe.ReplaceAllString(s, volatileIDPlaceholder)
	return replaceVolatileIDRuns(s)
}

func normalizeVolatileErrorFields(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, child := range v {
			if isVolatileUpstreamErrorKey(key) {
				continue
			}
			out[key] = normalizeVolatileErrorFields(child)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, child := range v {
			out[i] = normalizeVolatileErrorFields(child)
		}
		return out
	case string:
		return replaceVolatileIDText(v)
	default:
		return value
	}
}

// NormalizeUpstreamErrorMessage turns an upstream error body into a stable
// grouping key: id-shaped tokens are replaced with a placeholder (see above),
// known per-request JSON fields are removed recursively, and object keys are
// re-serialized in sorted order (encoding/json sorts map keys). Non-JSON
// bodies get the same token replacement after trimming, so genuinely different
// errors stay apart while request ids do not split a group.
func NormalizeUpstreamErrorMessage(message string) string {
	trimmed := strings.TrimSpace(message)
	if trimmed == "" {
		return ""
	}
	if !json.Valid([]byte(trimmed)) {
		return replaceVolatileIDText(trimmed)
	}
	dec := json.NewDecoder(strings.NewReader(trimmed))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return replaceVolatileIDText(trimmed)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(normalizeVolatileErrorFields(value)); err != nil {
		return replaceVolatileIDText(trimmed)
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

type upstreamErrorGroupKey struct {
	upstreamID     string
	model          string
	upstreamStatus int64
	message        string
}

// ListUpstreamErrorGroups aggregates failures (ok = 0, upstream_status
// non-zero) by upstream/model/status/normalized-message inside the window.
// Normalization has to happen before grouping, so the SQL rows (already
// grouped by raw message) are merged again in Go. Groups sort by most recent
// occurrence (last_ts) descending; ties by count descending, then
// status/upstream/model/message. A positive
func (s *Store) ListUpstreamErrorGroups(ctx context.Context, sinceMs int64, limit int64) ([]UpstreamErrorGroupRow, error) {
	q := `SELECT upstream_id, upstream_model, upstream_status, upstream_message,
		COUNT(*), MIN(ts), MAX(ts) FROM usage_event
		WHERE ok = 0 AND upstream_status <> 0`
	args := []any{}
	if sinceMs > 0 {
		q += " AND ts >= ?"
		args = append(args, sinceMs)
	}
	q += " GROUP BY upstream_id, upstream_model, upstream_status, upstream_message"
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list upstream error groups: %w", err)
	}
	defer rows.Close()
	merged := map[upstreamErrorGroupKey]*UpstreamErrorGroupRow{}
	for rows.Next() {
		var r UpstreamErrorGroupRow
		if err := rows.Scan(&r.UpstreamID, &r.Model, &r.UpstreamStatus, &r.Message, &r.Count, &r.FirstTs, &r.LastTs); err != nil {
			return nil, fmt.Errorf("store: scan upstream error group: %w", err)
		}
		r.Message = NormalizeUpstreamErrorMessage(r.Message)
		key := upstreamErrorGroupKey{
			upstreamID: r.UpstreamID, model: r.Model,
			upstreamStatus: r.UpstreamStatus, message: r.Message,
		}
		if existing, ok := merged[key]; ok {
			existing.Count += r.Count
			if r.FirstTs < existing.FirstTs {
				existing.FirstTs = r.FirstTs
			}
			if r.LastTs > existing.LastTs {
				existing.LastTs = r.LastTs
			}
			continue
		}
		copied := r
		merged[key] = &copied
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list upstream error groups: %w", err)
	}
	out := make([]UpstreamErrorGroupRow, 0, len(merged))
	for _, r := range merged {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.LastTs != b.LastTs {
			return a.LastTs > b.LastTs
		}
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		if a.UpstreamStatus != b.UpstreamStatus {
			return a.UpstreamStatus < b.UpstreamStatus
		}
		if a.UpstreamID != b.UpstreamID {
			return a.UpstreamID < b.UpstreamID
		}
		if a.Model != b.Model {
			return a.Model < b.Model
		}
		return a.Message < b.Message
	})
	if limit > 0 && int64(len(out)) > limit {
		out = out[:limit]
	}
	return out, nil
}

// PruneUsageOlderThan deletes events older than the given instant
// (TS pruneUsage: ts < now - days).
func (s *Store) PruneUsageOlderThan(ctx context.Context, beforeMs int64) (int, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM usage_event WHERE ts < ?", beforeMs)
	if err != nil {
		return 0, fmt.Errorf("store: prune usage: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: prune usage: %w", err)
	}
	return int(n), nil
}

// ── 配置覆盖与缓存（config / cache 表，TS store/index.ts + system/config.ts） ──

// ConfigRow is one config-table row (TS listConfig rows).
type ConfigRow struct {
	Key       string
	Value     string
	UpdatedAt time.Time
}

// ListConfigRows returns every config override ordered by key
// (TS listConfig).
func (s *Store) ListConfigRows(ctx context.Context) ([]ConfigRow, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT key, value, updated_at FROM config ORDER BY key")
	if err != nil {
		return nil, fmt.Errorf("store: list config: %w", err)
	}
	defer rows.Close()
	out := []ConfigRow{}
	for rows.Next() {
		var r ConfigRow
		var updatedAt int64
		if err := rows.Scan(&r.Key, &r.Value, &updatedAt); err != nil {
			return nil, fmt.Errorf("store: scan config: %w", err)
		}
		r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list config: %w", err)
	}
	return out, nil
}

// GetConfigValue reads one config override row by key (TS getConfig):
// found=false when the key has no database row.
func (s *Store) GetConfigValue(ctx context.Context, key string) (string, bool, error) {
	var value string
	err := s.db.QueryRowContext(ctx, "SELECT value FROM config WHERE key = ?", key).Scan(&value)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("store: get config %q: %w", key, err)
	}
	return value, true, nil
}

// SetConfigValue writes one config override (TS configOverride).
func (s *Store) SetConfigValue(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value,
			updated_at = excluded.updated_at`,
		key, value, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: set config %q: %w", key, err)
	}
	return nil
}

// DeleteConfigValue removes one config override (TS configClear).
func (s *Store) DeleteConfigValue(ctx context.Context, key string) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM config WHERE key = ?", key); err != nil {
		return fmt.Errorf("store: clear config %q: %w", key, err)
	}
	return nil
}

// CacheRow is one cache-table row (TS cache rows: id/data/at).
type CacheRow struct {
	ID   string
	Data string
	At   time.Time
}

// GetCache reads one cache row by id; false when absent.
func (s *Store) GetCache(ctx context.Context, id string) (CacheRow, bool, error) {
	var r CacheRow
	var at int64
	err := s.db.QueryRowContext(ctx, "SELECT id, data, at FROM cache_entry WHERE id = ?", id).Scan(&r.ID, &r.Data, &at)
	if err == sql.ErrNoRows {
		return CacheRow{}, false, nil
	}
	if err != nil {
		return CacheRow{}, false, fmt.Errorf("store: get cache %q: %w", id, err)
	}
	r.At = time.UnixMilli(at).UTC()
	return r, true, nil
}

// ListCacheByPrefix returns every cache row whose id starts with prefix
// (TS listCached prefix scan).
func (s *Store) ListCacheByPrefix(ctx context.Context, prefix string) ([]CacheRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, data, at FROM cache_entry
		WHERE substr(id, 1, ?) = ? ORDER BY id`, len(prefix), prefix)
	if err != nil {
		return nil, fmt.Errorf("store: list cache %q: %w", prefix, err)
	}
	defer rows.Close()
	out := []CacheRow{}
	for rows.Next() {
		var r CacheRow
		var at int64
		if err := rows.Scan(&r.ID, &r.Data, &at); err != nil {
			return nil, fmt.Errorf("store: scan cache: %w", err)
		}
		r.At = time.UnixMilli(at).UTC()
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list cache %q: %w", prefix, err)
	}
	return out, nil
}

// SetCache writes one cache row whole (TS setCached).
func (s *Store) SetCache(ctx context.Context, id, data string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cache_entry (id, data, at) VALUES (?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET data = excluded.data, at = excluded.at`,
		id, data, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: set cache %q: %w", id, err)
	}
	return nil
}

// DeleteCache removes one cache row (TS deleteCached).
func (s *Store) DeleteCache(ctx context.Context, id string) (int, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM cache_entry WHERE id = ?", id)
	if err != nil {
		return 0, fmt.Errorf("store: delete cache %q: %w", id, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete cache %q: %w", id, err)
	}
	return int(n), nil
}

// ── plugin_store（任务 02：插件经 host.store.account/plugin 读写） ──

// pluginStoreAccount normalizes an empty account id to the plugin-level
// sentinel '0' so plugin-scoped rows share one account slot
func pluginStoreAccount(accountID string) string {
	if accountID == "" {
		return "0"
	}
	return accountID
}

// GetPluginStore reads one plugin_store value; found=false when absent
// (a missing key is not an error, matching cache reads)
func (s *Store) GetPluginStore(ctx context.Context, pluginID, accountID, key string) (string, bool, error) {
	var value string
	err := s.db.QueryRowContext(ctx,
		"SELECT value FROM plugin_store WHERE plugin_id = ? AND account_id = ? AND key = ?",
		pluginID, pluginStoreAccount(accountID), key).Scan(&value)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("store: get plugin store %q/%q/%q: %w", pluginID, accountID, key, err)
	}
	return value, true, nil
}

// SetPluginStore writes one plugin_store value in a single write
// transaction. With updater == nil it stores v whole. With an updater it
// reads the current value inside the same BEGIN IMMEDIATE transaction
// (missing reads as JSON null), lets the updater compute the next value,
// and writes that back; any failure rolls the transaction back so a
// failed read-modify-write never partially lands. No lock or version
// column is added: the single-writer file plus IMMEDIATE serializes
// concurrent updaters, so two updaters on one collection key both land
func (s *Store) SetPluginStore(ctx context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	accountID = pluginStoreAccount(accountID)
	// A dedicated pooled connection owned for the whole write: BEGIN
	// IMMEDIATE takes the reserved write lock before the read, so a
	// concurrent updater cannot slip between this read and write (a
	// deferred BeginTx would only upgrade on the write itself), and the
	// one reserved connection keeps every statement on that transaction
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: set plugin store %q/%q/%q: conn: %w", pluginID, accountID, key, err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return nil, fmt.Errorf("store: set plugin store %q/%q/%q: begin immediate: %w", pluginID, accountID, key, err)
	}
	committed := false
	defer func() {
		if !committed {
			// Best-effort rollback on a background context: the call ctx
			// may already be canceled, which is exactly when rollback
			// still has to land
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		}
	}()
	next := v
	if updater != nil {
		var current string
		err := conn.QueryRowContext(ctx,
			"SELECT value FROM plugin_store WHERE plugin_id = ? AND account_id = ? AND key = ?",
			pluginID, accountID, key).Scan(&current)
		var curRaw json.RawMessage
		switch {
		case err == sql.ErrNoRows:
			curRaw = json.RawMessage("null")
		case err != nil:
			return nil, fmt.Errorf("store: set plugin store %q/%q/%q: read current: %w", pluginID, accountID, key, err)
		default:
			curRaw = json.RawMessage(current)
		}
		computed, uerr := updater(curRaw)
		if uerr != nil {
			return nil, fmt.Errorf("store: set plugin store %q/%q/%q: updater: %w", pluginID, accountID, key, uerr)
		}
		next = computed
	}
	if len(next) == 0 {
		next = json.RawMessage("null")
	}
	if _, err := conn.ExecContext(ctx, `
		INSERT INTO plugin_store (plugin_id, account_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(plugin_id, account_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		pluginID, accountID, key, string(next), time.Now().UTC().UnixMilli()); err != nil {
		return nil, fmt.Errorf("store: set plugin store %q/%q/%q: %w", pluginID, accountID, key, err)
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return nil, fmt.Errorf("store: set plugin store %q/%q/%q: commit: %w", pluginID, accountID, key, err)
	}
	committed = true
	return next, nil
}

// ListPluginStore returns the keys under plugin_id+account_id starting
// with prefix, ascending; the prefix match is a substr comparison scoped
// to the one plugin and account, never LIKE
func (s *Store) ListPluginStore(ctx context.Context, pluginID, accountID, prefix string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT key FROM plugin_store
		WHERE plugin_id = ? AND account_id = ? AND substr(key, 1, ?) = ?
		ORDER BY key ASC`, pluginID, pluginStoreAccount(accountID), len(prefix), prefix)
	if err != nil {
		return nil, fmt.Errorf("store: list plugin store %q/%q/%q: %w", pluginID, accountID, prefix, err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, fmt.Errorf("store: scan plugin store: %w", err)
		}
		out = append(out, key)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list plugin store %q/%q/%q: %w", pluginID, accountID, prefix, err)
	}
	return out, nil
}

// DeletePluginStore removes one plugin_store row; the bool reports
// whether a row was actually removed (RowsAffected)
func (s *Store) DeletePluginStore(ctx context.Context, pluginID, accountID, key string) (bool, error) {
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM plugin_store WHERE plugin_id = ? AND account_id = ? AND key = ?",
		pluginID, pluginStoreAccount(accountID), key)
	if err != nil {
		return false, fmt.Errorf("store: delete plugin store %q/%q/%q: %w", pluginID, accountID, key, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: delete plugin store %q/%q/%q: %w", pluginID, accountID, key, err)
	}
	return n > 0, nil
}

// DeletePluginStoreByAccount removes every plugin_store row scoped to one
// account, across all plugins, and reports how many rows went. Plugin-level
// rows (account '0') and other accounts' rows are untouched: account ids are
// never reissued, but a plugin-level row must outlive any single account
// logout, and the literal match keeps an empty or '0' argument from ever
// widening into the plugin-level slot by accident
func (s *Store) DeletePluginStoreByAccount(ctx context.Context, accountID string) (int64, error) {
	if accountID == "" || accountID == "0" {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx,
		"DELETE FROM plugin_store WHERE account_id = ?", accountID)
	if err != nil {
		return 0, fmt.Errorf("store: delete plugin store by account %q: %w", accountID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: delete plugin store by account %q: %w", accountID, err)
	}
	return n, nil
}

func parseEffortOptionsCol(v sql.NullString) []string {
	if !v.Valid || v.String == "" {
		return nil
	}
	var arr []string
	if err := json.Unmarshal([]byte(v.String), &arr); err != nil || len(arr) == 0 {
		return nil
	}
	return arr
}

func effortsJSON(efforts []string) string {
	if len(efforts) == 0 {
		return ""
	}
	b, err := json.Marshal(efforts)
	if err != nil {
		return ""
	}
	return string(b)
}

// CooldownRow mirrors one cooldown-table row (TS cooldowns).
type CooldownRow struct {
	ProviderID string
	UntilMs    int64
	Reason     string
	UpdatedAt  time.Time
}

// Cooldowns returns every cooling account keyed by provider id
// (TS coolingAccounts / cooldown detail reads).
func (s *Store) Cooldowns(ctx context.Context) (map[string]CooldownRow, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT provider_id, until_ms, reason, updated_at FROM cooldown")
	if err != nil {
		return nil, fmt.Errorf("store: list cooldowns: %w", err)
	}
	defer rows.Close()
	out := map[string]CooldownRow{}
	for rows.Next() {
		var r CooldownRow
		var updatedAt int64
		if err := rows.Scan(&r.ProviderID, &r.UntilMs, &r.Reason, &updatedAt); err != nil {
			return nil, fmt.Errorf("store: scan cooldown: %w", err)
		}
		r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
		out[r.ProviderID] = r
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list cooldowns: %w", err)
	}
	return out, nil
}

// SetCooldown writes one cooldown row whole (TS setCooldown): a row
// for the same account overwrites. UpdatedAt rides the row when set.
func (s *Store) SetCooldown(ctx context.Context, row CooldownRow) error {
	updated := row.UpdatedAt
	if updated.IsZero() {
		updated = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cooldown (provider_id, until_ms, reason, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(provider_id) DO UPDATE SET until_ms = excluded.until_ms, reason = excluded.reason, updated_at = excluded.updated_at`,
		row.ProviderID, row.UntilMs, row.Reason, updated.UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: set cooldown %q: %w", row.ProviderID, err)
	}
	return nil
}

// SweepExpiredCooldowns deletes every cooldown row whose until_ms has
// passed (TS sweepExpiredCooldowns: DELETE ... WHERE until_ms <= now)
// and returns how many rows went. Cooldown judgement itself is lazy
// (the periodic sweep only keeps the table from growing hair).
func (s *Store) SweepExpiredCooldowns(ctx context.Context, nowMs int64) (int, error) {
	res, err := s.db.ExecContext(ctx, "DELETE FROM cooldown WHERE until_ms <= ?", nowMs)
	if err != nil {
		return 0, fmt.Errorf("store: sweep expired cooldowns: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: sweep expired cooldowns: %w", err)
	}
	return int(n), nil
}

// PinRow mirrors one platform-pins-table row: the account a platform
// currently leads with (TS pins.ts pinned map, persisted here — see
// schema.sql's platform_pin note). UpdatedAt is when the pin was set.
type PinRow struct {
	Platform  string
	AccountID string
	UpdatedAt time.Time
}

// SetPin pins one account for a platform (TS pinNextAccount's set:
// upsert the platform's single row).
func (s *Store) SetPin(ctx context.Context, platform, accountID string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO platform_pin (platform, account_id, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(platform) DO UPDATE SET account_id = excluded.account_id, updated_at = excluded.updated_at`,
		platform, accountID, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: set pin %q: %w", platform, err)
	}
	return nil
}

// GetPin reads one platform's pinned account; "" when none is pinned
// (TS pinnedAccountOf null).
func (s *Store) GetPin(ctx context.Context, platform string) (string, bool, error) {
	var accountID string
	err := s.db.QueryRowContext(ctx,
		"SELECT account_id FROM platform_pin WHERE platform = ?", platform).Scan(&accountID)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("store: get pin %q: %w", platform, err)
	}
	return accountID, true, nil
}

// ListPins returns every platform's pinned account (TS has no batch
// read; the routing seam asks once per candidate instead).
func (s *Store) ListPins(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT platform, account_id FROM platform_pin")
	if err != nil {
		return nil, fmt.Errorf("store: list pins: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var platform, accountID string
		if err := rows.Scan(&platform, &accountID); err != nil {
			return nil, fmt.Errorf("store: scan pin: %w", err)
		}
		out[platform] = accountID
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list pins: %w", err)
	}
	return out, nil
}

// DeletePin forgets one platform's pin (TS forgetPinnedAccount /
// pinNextAccount's null branch).
func (s *Store) DeletePin(ctx context.Context, platform string) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM platform_pin WHERE platform = ?", platform); err != nil {
		return fmt.Errorf("store: delete pin %q: %w", platform, err)
	}
	return nil
}
