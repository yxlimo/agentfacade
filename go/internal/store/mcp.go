package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// McpServerRow is one MCP upstream target (design §5.1). Public fields
// live on the platform row (id/label/url/headers/plugin_ids); MCP-only
// protocol settings live on the mcp_server side table.
type McpServerRow struct {
	ID               string
	Label            string
	URL              string
	AuthMode         string
	TimeoutMs        int64
	MaxResponseBytes int64
	Enabled          bool
	Builtin          bool
	Headers          string
	PluginIDs        []string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

const mcpServerSelect = `
	SELECT p.id, p.label, p.base_url, m.auth_mode, m.timeout_ms, m.max_response_bytes,
	       m.enabled, m.builtin, p.headers, p.plugin_ids, p.created_at, p.updated_at
	FROM mcp_server m JOIN platform p ON p.id = m.platform_id
	WHERE p.target_kind = 'mcp'`

func scanMcpServerRow(sc interface{ Scan(...any) error }) (McpServerRow, error) {
	var r McpServerRow
	var enabled, builtin int64
	var pluginIDsRaw string
	var createdAt, updatedAt int64
	if err := sc.Scan(&r.ID, &r.Label, &r.URL, &r.AuthMode, &r.TimeoutMs, &r.MaxResponseBytes,
		&enabled, &builtin, &r.Headers, &pluginIDsRaw, &createdAt, &updatedAt); err != nil {
		return McpServerRow{}, err
	}
	r.Enabled = enabled != 0
	r.Builtin = builtin != 0
	r.PluginIDs = parsePluginIDs(pluginIDsRaw)
	r.CreatedAt = time.UnixMilli(createdAt).UTC()
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	return r, nil
}

// ListMcpServers returns every MCP target ordered by id.
func (s *Store) ListMcpServers(ctx context.Context) ([]McpServerRow, error) {
	rows, err := s.db.QueryContext(ctx, mcpServerSelect+" ORDER BY p.id")
	if err != nil {
		return nil, fmt.Errorf("store: list mcp servers: %w", err)
	}
	defer rows.Close()
	out := []McpServerRow{}
	for rows.Next() {
		r, err := scanMcpServerRow(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan mcp server: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list mcp servers: %w", err)
	}
	return out, nil
}

// GetMcpServer returns one MCP target; false when absent.
func (s *Store) GetMcpServer(ctx context.Context, id string) (McpServerRow, bool, error) {
	row := s.db.QueryRowContext(ctx, mcpServerSelect+" AND p.id = ?", id)
	r, err := scanMcpServerRow(row)
	if err == sql.ErrNoRows {
		return McpServerRow{}, false, nil
	}
	if err != nil {
		return McpServerRow{}, false, fmt.Errorf("store: get mcp server %q: %w", id, err)
	}
	return r, true, nil
}

func mcpRowDefaults(r McpServerRow) (McpServerRow, error) {
	now := time.Now().UTC()
	if r.AuthMode == "" {
		r.AuthMode = "api_key"
	}
	if r.TimeoutMs <= 0 {
		r.TimeoutMs = 30000
	}
	if r.MaxResponseBytes <= 0 {
		r.MaxResponseBytes = 10485760
	}
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	if r.UpdatedAt.IsZero() {
		r.UpdatedAt = now
	}
	if r.Headers == "" {
		r.Headers = "[]"
	}
	return r, nil
}

func boolInt(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

// InsertMcpServer creates the shared platform row and its mcp_server side
// row atomically. A taken platform id surfaces the UNIQUE error verbatim
// so the admin layer can map it to MCP_SERVER_ALREADY_EXISTS.
func (s *Store) InsertMcpServer(ctx context.Context, r McpServerRow) error {
	r, err := mcpRowDefaults(r)
	if err != nil {
		return err
	}
	pluginIDs, err := marshalPluginIDs(r.PluginIDs)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: insert mcp server %q: %w", r.ID, err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO platform (id, label, base_url, models, traits_from_common, kind, region, headers, created_at, updated_at, plugin_ids, models_url, target_kind)
		VALUES (?, ?, ?, '[]', 1, 'mcp', '', ?, ?, ?, ?, '', 'mcp')`,
		r.ID, r.Label, r.URL, r.Headers, r.CreatedAt.UnixMilli(), r.UpdatedAt.UnixMilli(), pluginIDs); err != nil {
		return fmt.Errorf("store: insert mcp platform %q: %w", r.ID, err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO mcp_server (platform_id, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin),
		r.CreatedAt.UnixMilli(), r.UpdatedAt.UnixMilli()); err != nil {
		return fmt.Errorf("store: insert mcp server %q: %w", r.ID, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: insert mcp server %q commit: %w", r.ID, err)
	}
	return nil
}

// UpdateMcpServer replaces one MCP target's editable fields. The id is
// immutable. Missing row returns sql.ErrNoRows.
func (s *Store) UpdateMcpServer(ctx context.Context, r McpServerRow) error {
	r, err := mcpRowDefaults(r)
	if err != nil {
		return err
	}
	pluginIDs, err := marshalPluginIDs(r.PluginIDs)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: update mcp server %q: %w", r.ID, err)
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `
		UPDATE mcp_server SET auth_mode = ?, timeout_ms = ?, max_response_bytes = ?, enabled = ?, builtin = ?, updated_at = ?
		WHERE platform_id = ?`,
		r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin), r.UpdatedAt.UnixMilli(), r.ID)
	if err != nil {
		return fmt.Errorf("store: update mcp server %q: %w", r.ID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: update mcp server %q: %w", r.ID, err)
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	res, err = tx.ExecContext(ctx, `
		UPDATE platform SET label = ?, base_url = ?, headers = ?, plugin_ids = ?, updated_at = ?
		WHERE id = ? AND target_kind = 'mcp'`,
		r.Label, r.URL, r.Headers, pluginIDs, r.UpdatedAt.UnixMilli(), r.ID)
	if err != nil {
		return fmt.Errorf("store: update mcp platform %q: %w", r.ID, err)
	}
	n, err = res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: update mcp platform %q: %w", r.ID, err)
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: update mcp server %q commit: %w", r.ID, err)
	}
	return nil
}

// RenameMcpServer changes one MCP target's id and carries every structured
// reference along in one transaction. r carries the new id and editable
// fields; the platform row keeps its models/kind/plugin ownership only via
// r.PluginIDs, so callers pass the full row. usage_event stays history.
func (s *Store) RenameMcpServer(ctx context.Context, oldID string, r McpServerRow) error {
	r, err := mcpRowDefaults(r)
	if err != nil {
		return err
	}
	pluginIDs, err := marshalPluginIDs(r.PluginIDs)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: rename mcp server %q -> %q: %w", oldID, r.ID, err)
	}
	defer tx.Rollback()
	// platform.id is referenced by mcp_server without ON UPDATE CASCADE;
	// deferring lets the parent and child rows move together inside the tx.
	if _, err := tx.ExecContext(ctx, "PRAGMA defer_foreign_keys = ON"); err != nil {
		return fmt.Errorf("store: rename mcp server %q -> %q: %w", oldID, r.ID, err)
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE platform SET id = ?, label = ?, base_url = ?, headers = ?, plugin_ids = ?, updated_at = ?
		WHERE id = ? AND target_kind = 'mcp'`,
		r.ID, r.Label, r.URL, r.Headers, pluginIDs, r.UpdatedAt.UnixMilli(), oldID)
	if err != nil {
		return fmt.Errorf("store: rename mcp platform %q -> %q: %w", oldID, r.ID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: rename mcp platform %q -> %q: %w", oldID, r.ID, err)
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	res, err = tx.ExecContext(ctx, `
		UPDATE mcp_server SET platform_id = ?, auth_mode = ?, timeout_ms = ?, max_response_bytes = ?, enabled = ?, builtin = ?, updated_at = ?
		WHERE platform_id = ?`,
		r.ID, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin), r.UpdatedAt.UnixMilli(), oldID)
	if err != nil {
		return fmt.Errorf("store: rename mcp server row %q -> %q: %w", oldID, r.ID, err)
	}
	n, err = res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: rename mcp server row %q -> %q: %w", oldID, r.ID, err)
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	for _, q := range []string{
		"UPDATE provider SET platform = ? WHERE platform = ?",
		"UPDATE platform_policy SET platform = ? WHERE platform = ?",
		"UPDATE platform_model_override SET platform_id = ? WHERE platform_id = ?",
		"UPDATE session_map SET upstream = ? WHERE upstream = ?",
		"UPDATE platform_pin SET platform = ? WHERE platform = ?",
		"UPDATE response_session SET platform_id = ? WHERE platform_id = ?",
		"UPDATE aggregate_target SET group_name = ? WHERE group_name = ?",
		"UPDATE aggregate_usage SET group_name = ? WHERE group_name = ?",
	} {
		if _, err := tx.ExecContext(ctx, q, r.ID, oldID); err != nil {
			return fmt.Errorf("store: rename mcp server %q -> %q: %w", oldID, r.ID, err)
		}
	}
	type cacheRename struct {
		oldID   string
		newID   string
		newData string
	}
	rows, err := tx.QueryContext(ctx, "SELECT id, data FROM cache")
	if err != nil {
		return fmt.Errorf("store: rename mcp server %q -> %q cache: %w", oldID, r.ID, err)
	}
	var renames []cacheRename
	for rows.Next() {
		var row cacheCleanupRow
		if err := rows.Scan(&row.id, &row.data); err != nil {
			rows.Close()
			return fmt.Errorf("store: rename mcp server %q -> %q cache: %w", oldID, r.ID, err)
		}
		newID := row.id
		newData := row.data
		switch row.id {
		case "catalog:" + oldID:
			newID = "catalog:" + r.ID
		case oldID:
			newID = r.ID
		}
		if strings.HasPrefix(row.id, "login:") {
			var entry map[string]json.RawMessage
			if json.Unmarshal([]byte(row.data), &entry) == nil {
				var upstream string
				if raw, ok := entry["upstreamId"]; ok && json.Unmarshal(raw, &upstream) == nil && upstream == oldID {
					encoded, merr := json.Marshal(r.ID)
					if merr == nil {
						entry["upstreamId"] = encoded
						if data, merr := json.Marshal(entry); merr == nil {
							newData = string(data)
						}
					}
				}
			}
		}
		if newID != row.id || newData != row.data {
			renames = append(renames, cacheRename{oldID: row.id, newID: newID, newData: newData})
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return fmt.Errorf("store: rename mcp server %q -> %q cache: %w", oldID, r.ID, err)
	}
	rows.Close()
	for _, rn := range renames {
		if _, err := tx.ExecContext(ctx, "UPDATE cache SET id = ?, data = ? WHERE id = ?", rn.newID, rn.newData, rn.oldID); err != nil {
			return fmt.Errorf("store: rename mcp server %q -> %q cache: %w", oldID, r.ID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: rename mcp server %q -> %q commit: %w", oldID, r.ID, err)
	}
	return nil
}

type cacheCleanupRow struct {
	id   string
	data string
}

// DeleteMcpServer removes one MCP target and every trace tied to it:
// mcp_server, platform, providers, all credential prefixes, cooldown,
// session_map, platform_policy, platform_model_override, response_session,
// cache rows and platform_pin. usage_event is history and stays.
func (s *Store) DeleteMcpServer(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: delete mcp server %q: %w", id, err)
	}
	defer tx.Rollback()

	var targetKind string
	err = tx.QueryRowContext(ctx, "SELECT target_kind FROM platform WHERE id = ?", id).Scan(&targetKind)
	if err == sql.ErrNoRows || (err == nil && targetKind != "mcp") {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: delete mcp server %q: %w", id, err)
	}

	rows, err := tx.QueryContext(ctx, "SELECT id FROM provider WHERE platform = ?", id)
	if err != nil {
		return false, fmt.Errorf("store: delete mcp server %q providers: %w", id, err)
	}
	providerIDs := []string{}
	for rows.Next() {
		var pid string
		if err := rows.Scan(&pid); err != nil {
			rows.Close()
			return false, fmt.Errorf("store: delete mcp server %q providers: %w", id, err)
		}
		providerIDs = append(providerIDs, pid)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return false, fmt.Errorf("store: delete mcp server %q providers: %w", id, err)
	}
	rows.Close()

	providerSet := make(map[string]bool, len(providerIDs))
	for _, pid := range providerIDs {
		providerSet[pid] = true
		for _, prefix := range []string{"session:provider:" + pid, "key:provider:" + pid, "account:" + pid} {
			if _, err := tx.ExecContext(ctx,
				"DELETE FROM secrets WHERE id = ? OR substr(id, 1, ?) = ?",
				prefix, len(prefix)+1, prefix+":"); err != nil {
				return false, fmt.Errorf("store: delete mcp server %q credentials: %w", id, err)
			}
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM cooldown WHERE provider_id = ?", pid); err != nil {
			return false, fmt.Errorf("store: delete mcp server %q cooldown: %w", id, err)
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM response_session WHERE account_id = ?", pid); err != nil {
			return false, fmt.Errorf("store: delete mcp server %q response sessions: %w", id, err)
		}
	}

	// Cache cleanup covers quota snapshots, account-scoped plugin caches,
	// platform catalogue rows and login sessions naming this target/account.
	cacheRows, err := tx.QueryContext(ctx, "SELECT id, data FROM cache")
	if err != nil {
		return false, fmt.Errorf("store: delete mcp server %q cache: %w", id, err)
	}
	var cacheIDs []string
	for cacheRows.Next() {
		var row cacheCleanupRow
		if err := cacheRows.Scan(&row.id, &row.data); err != nil {
			cacheRows.Close()
			return false, fmt.Errorf("store: delete mcp server %q cache: %w", id, err)
		}
		if cacheRowBelongsToMcpServer(row, id, providerSet) {
			cacheIDs = append(cacheIDs, row.id)
		}
	}
	if err := cacheRows.Err(); err != nil {
		cacheRows.Close()
		return false, fmt.Errorf("store: delete mcp server %q cache: %w", id, err)
	}
	cacheRows.Close()
	for _, cacheID := range cacheIDs {
		if _, err := tx.ExecContext(ctx, "DELETE FROM cache WHERE id = ?", cacheID); err != nil {
			return false, fmt.Errorf("store: delete mcp server %q cache: %w", id, err)
		}
	}

	for _, stmt := range []string{
		"DELETE FROM response_session WHERE platform_id = ?",
		"DELETE FROM session_map WHERE upstream = ?",
		"DELETE FROM platform_policy WHERE platform = ?",
		"DELETE FROM platform_model_override WHERE platform_id = ?",
		"DELETE FROM platform_pin WHERE platform = ?",
		"DELETE FROM provider WHERE platform = ?",
		"DELETE FROM mcp_server WHERE platform_id = ?",
		"DELETE FROM platform WHERE id = ? AND target_kind = 'mcp'",
	} {
		if _, err := tx.ExecContext(ctx, stmt, id); err != nil {
			return false, fmt.Errorf("store: delete mcp server %q: %w", id, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("store: delete mcp server %q commit: %w", id, err)
	}
	return true, nil
}

func cacheRowBelongsToMcpServer(row cacheCleanupRow, platformID string, providers map[string]bool) bool {
	if row.id == "catalog:"+platformID || row.id == platformID {
		return true
	}
	for pid := range providers {
		if row.id == "quota:"+pid || strings.HasPrefix(row.id, pid+":") {
			return true
		}
	}
	if strings.HasPrefix(row.id, "login:") {
		var login struct {
			AccountID  string `json:"accountId"`
			UpstreamID string `json:"upstreamId"`
		}
		if err := json.Unmarshal([]byte(row.data), &login); err == nil {
			return providers[login.AccountID] || login.UpstreamID == platformID
		}
	}
	return false
}
