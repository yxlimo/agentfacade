package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/mcpoauth/profile"
)

// McpServerRow is one MCP upstream target. The row is self-contained in
// the independent mcp_server table (id is the autoincrement row key and
// route_address is the /mcp/{id} routing address); it never shares a platform
// row with model platforms
type McpServerRow struct {
	PrimaryID          int64
	ID                 string
	Label              string
	URL                string
	AuthMode           string
	TimeoutMs          int64
	MaxResponseBytes   int64
	Enabled            bool
	Builtin            bool
	Headers            string
	PluginIDs          []string
	OAuthClientProfile string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

const mcpServerSelect = `
	SELECT id, route_address, label, url, auth_mode, timeout_ms, max_response_bytes,
	       enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at
	FROM mcp_server`

func scanMcpServerRow(sc interface{ Scan(...any) error }) (McpServerRow, error) {
	var r McpServerRow
	var enabled, builtin int64
	var pluginIDsRaw string
	var createdAt, updatedAt int64
	if err := sc.Scan(&r.PrimaryID, &r.ID, &r.Label, &r.URL, &r.AuthMode, &r.TimeoutMs, &r.MaxResponseBytes,
		&enabled, &builtin, &r.Headers, &pluginIDsRaw, &r.OAuthClientProfile, &createdAt, &updatedAt); err != nil {
		return McpServerRow{}, err
	}
	r.Enabled = enabled != 0
	r.Builtin = builtin != 0
	r.PluginIDs = parsePluginIDs(pluginIDsRaw)
	r.CreatedAt = time.UnixMilli(createdAt).UTC()
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	return r, nil
}

// ListMcpServers returns every MCP target ordered by route_address.
func (s *Store) ListMcpServers(ctx context.Context) ([]McpServerRow, error) {
	rows, err := s.db.QueryContext(ctx, mcpServerSelect+" ORDER BY route_address")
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

// GetMcpServer returns one MCP target by route_address; false when absent.
func (s *Store) GetMcpServer(ctx context.Context, id string) (McpServerRow, bool, error) {
	row := s.db.QueryRowContext(ctx, mcpServerSelect+" WHERE route_address = ?", id)
	r, err := scanMcpServerRow(row)
	if err == sql.ErrNoRows {
		return McpServerRow{}, false, nil
	}
	if err != nil {
		return McpServerRow{}, false, fmt.Errorf("store: get mcp server %q: %w", id, err)
	}
	return r, true, nil
}

// GetMcpServerByID returns one MCP target by its autoincrement primary key;
// false when absent. Updates locate rows by this key so a route_address
// rename can never miss its row.
func (s *Store) GetMcpServerByID(ctx context.Context, primaryID int64) (McpServerRow, bool, error) {
	row := s.db.QueryRowContext(ctx, mcpServerSelect+" WHERE id = ?", primaryID)
	r, err := scanMcpServerRow(row)
	if err == sql.ErrNoRows {
		return McpServerRow{}, false, nil
	}
	if err != nil {
		return McpServerRow{}, false, fmt.Errorf("store: get mcp server by id %d: %w", primaryID, err)
	}
	return r, true, nil
}

// DefaultOAuthClientProfile is the persisted profile when a server configured none; the column never stores an empty id so readers need no fallback
const DefaultOAuthClientProfile = profile.Default

// normalizeOAuthClientProfile maps a caller-supplied value onto a persisted profile id, defensively falling back to the default for blank or unknown values written by direct store callers; the admin layer rejects unknown values before they reach the store
func normalizeOAuthClientProfile(value string) string {
	if normalized, err := profile.Normalize(value); err == nil {
		return normalized
	}
	return profile.FromLegacyClientName(value)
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
	r.OAuthClientProfile = normalizeOAuthClientProfile(r.OAuthClientProfile)
	return r, nil
}

func boolInt(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

// InsertMcpServer creates one independent mcp_server row. A taken
// route_address surfaces the UNIQUE error verbatim so the admin layer
// can map it to MCP_SERVER_ALREADY_EXISTS
func (s *Store) InsertMcpServer(ctx context.Context, r McpServerRow) error {
	r, err := mcpRowDefaults(r)
	if err != nil {
		return err
	}
	pluginIDs, err := marshalPluginIDs(r.PluginIDs)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO mcp_server (route_address, label, url, auth_mode, timeout_ms, max_response_bytes, enabled, builtin, headers, plugin_ids, oauth_client_profile, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.Label, r.URL, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin),
		r.Headers, pluginIDs, r.OAuthClientProfile, r.CreatedAt.UnixMilli(), r.UpdatedAt.UnixMilli())
	if err != nil {
		return fmt.Errorf("store: insert mcp server %q: %w", r.ID, err)
	}
	if _, err := res.LastInsertId(); err != nil {
		return fmt.Errorf("store: read inserted mcp server %q primary id: %w", r.ID, err)
	}
	return nil
}

// UpdateMcpServer replaces one MCP target's editable fields. The row is
// located by its autoincrement primary key (r.PrimaryID), so a route_address
// rename cannot miss its row; route_address itself is changed only through
// RenameMcpServer. Missing row returns sql.ErrNoRows.
func (s *Store) UpdateMcpServer(ctx context.Context, r McpServerRow) error {
	r, err := mcpRowDefaults(r)
	if err != nil {
		return err
	}
	pluginIDs, err := marshalPluginIDs(r.PluginIDs)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE mcp_server SET label = ?, url = ?, auth_mode = ?, timeout_ms = ?, max_response_bytes = ?, enabled = ?, builtin = ?, headers = ?, plugin_ids = ?, oauth_client_profile = ?, updated_at = ?
		WHERE id = ?`,
		r.Label, r.URL, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin),
		r.Headers, pluginIDs, r.OAuthClientProfile, r.UpdatedAt.UnixMilli(), r.PrimaryID)
	if err != nil {
		return fmt.Errorf("store: update mcp server %d: %w", r.PrimaryID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: update mcp server %d: %w", r.PrimaryID, err)
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// RenameMcpServer changes one MCP target's route_address and carries
// every structured text reference along in one transaction. usage_event
// stays history. The row is located by its autoincrement primary key
// (primaryID); r.ID is the new route and the remaining fields apply the
// submitted label/url/auth/limits/headers/plugin_ids/updated_at. The
// primary key never changes. Any failed statement rolls the whole rename back.
func (s *Store) RenameMcpServer(ctx context.Context, primaryID int64, r McpServerRow) error {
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
		return fmt.Errorf("store: rename mcp server %d -> %q: %w", primaryID, r.ID, err)
	}
	defer tx.Rollback()
	var oldID string
	if err := tx.QueryRowContext(ctx, "SELECT route_address FROM mcp_server WHERE id = ?", primaryID).Scan(&oldID); err != nil {
		return fmt.Errorf("store: rename mcp server %d -> %q: %w", primaryID, r.ID, err)
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE mcp_server SET route_address = ?, label = ?, url = ?, auth_mode = ?, timeout_ms = ?, max_response_bytes = ?, enabled = ?, builtin = ?, headers = ?, plugin_ids = ?, oauth_client_profile = ?, updated_at = ?
		WHERE id = ?`,
		r.ID, r.Label, r.URL, r.AuthMode, r.TimeoutMs, r.MaxResponseBytes, boolInt(r.Enabled), boolInt(r.Builtin),
		r.Headers, pluginIDs, r.OAuthClientProfile, r.UpdatedAt.UnixMilli(), primaryID)
	if err != nil {
		return fmt.Errorf("store: rename mcp server %d -> %q: %w", primaryID, r.ID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: rename mcp server %d -> %q: %w", primaryID, r.ID, err)
	}
	if n == 0 {
		return fmt.Errorf("store: rename mcp server %d -> %q: %w", primaryID, r.ID, sql.ErrNoRows)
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
	rows, err := tx.QueryContext(ctx, "SELECT id, data FROM cache_entry")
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
		if _, err := tx.ExecContext(ctx, "UPDATE cache_entry SET id = ?, data = ? WHERE id = ?", rn.newID, rn.newData, rn.oldID); err != nil {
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
// the mcp_server row, its providers, all credential prefixes, cooldown,
// session_map, platform_policy, platform_model_override,
// response_session, cache rows and platform_pin. It never touches a
// model platform row, even one sharing the same route text in a legacy
// database, because existence is judged by the mcp_server table alone.
// usage_event is history and stays.
func (s *Store) DeleteMcpServer(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: delete mcp server %q: %w", id, err)
	}
	defer tx.Rollback()

	var one int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM mcp_server WHERE route_address = ?", id).Scan(&one)
	if err == sql.ErrNoRows {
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

	cacheRows, err := tx.QueryContext(ctx, "SELECT id, data FROM cache_entry")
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
		if _, err := tx.ExecContext(ctx, "DELETE FROM cache_entry WHERE id = ?", cacheID); err != nil {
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
		"DELETE FROM mcp_server WHERE route_address = ?",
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
