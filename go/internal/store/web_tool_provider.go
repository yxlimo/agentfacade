package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// WebToolProviderRow is one added search provider's panel state. The table
// holds only added rows: a template-catalogue provider with no row is not
// added yet, so the table never materialises the whole catalogue. SortOrder
// is 1..N over enabled rows in dispatch order and 0 for disabled rows.
type WebToolProviderRow struct {
	ID        string
	Enabled   bool
	Aggregate bool
	SortOrder int
	UpdatedAt time.Time
}

// defaultAddedWebToolProviders mirrors webaccess.DefaultEnabledSearchProviders:
// the zero-credential providers a fresh database starts with as added rows.
// The store cannot import webaccess without inverting the layering, so the
// list lives in both places and must change together.
var defaultAddedWebToolProviders = []string{"exa", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"}

// Legacy config keys that carried provider state before the table existed.
// The v2 migration reads and deletes them exactly once.
const (
	legacySearchProvidersKey = "WEB_TOOLS_SEARCH_PROVIDERS"
	legacyAggregateKeyPrefix = "WEB_TOOLS_"
	legacyAggregateKeySuffix = "_AGGREGATE"
)

const webToolProviderCols = `id, enabled, aggregate, sort_order, updated_at`

func scanWebToolProviderRow(sc interface{ Scan(...any) error }) (WebToolProviderRow, error) {
	var r WebToolProviderRow
	var enabled, aggregate, updatedAt int64
	var sortOrder int64
	if err := sc.Scan(&r.ID, &enabled, &aggregate, &sortOrder, &updatedAt); err != nil {
		return WebToolProviderRow{}, err
	}
	r.Enabled = enabled != 0
	r.Aggregate = aggregate != 0
	r.SortOrder = int(sortOrder)
	r.UpdatedAt = time.UnixMilli(updatedAt).UTC()
	return r, nil
}

// ListWebToolProviders returns every added provider row in dispatch order
// first (enabled rows by sort_order), then disabled rows by id.
func (s *Store) ListWebToolProviders(ctx context.Context) ([]WebToolProviderRow, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+webToolProviderCols+` FROM web_tool_provider
		ORDER BY enabled DESC, sort_order ASC, id ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: list web tool providers: %w", err)
	}
	defer rows.Close()
	out := []WebToolProviderRow{}
	for rows.Next() {
		r, err := scanWebToolProviderRow(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan web tool provider: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list web tool providers: %w", err)
	}
	return out, nil
}

// migrateWebToolProviderRows is the one-time schema-v2 migration for the
// added-rows model, guarded by PRAGMA user_version so it runs exactly once.
//
// Three jobs land in one transaction so no crash can leave a half-migrated
// table behind:
//
//   - Delete the old implementation's auto-materialised template
//     placeholders (enabled=0, aggregate=1, sort_order=0). Enabled rows and
//     user-disabled rows survive, because disabling through the panel clears
//     aggregate to 0 and therefore never matches the placeholder shape.
//   - When legacy config keys still exist, turn the legacy enabled list into
//     added rows (enabled, legacy-or-default aggregate, legacy order) and
//     delete the legacy keys. The generic key scan needs no catalogue, so a
//     plugin provider named only by a legacy key migrates by its id too.
//   - On a fresh database (user_version was 0) with no legacy state, seed
//     the six zero-credential defaults as added rows. An upgrade never
//     re-seeds them, so a default the user removed stays removed.
func (s *Store) migrateWebToolProviderRows(ctx context.Context, fresh bool) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: migrate web tool providers begin: %w", err)
	}
	defer tx.Rollback()
	now := time.Now().UTC().UnixMilli()
	// enabled=0 AND aggregate=1 AND sort_order=0 is the placeholder shape:
	// old syncs seeded every non-default catalogue id exactly that way,
	// while a panel disable clears aggregate, so user choices never match.
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM web_tool_provider
		WHERE enabled = 0 AND aggregate = 1 AND sort_order = 0`); err != nil {
		return fmt.Errorf("store: delete web tool provider placeholders: %w", err)
	}
	legacyEnabled, legacyEnabledSet, legacyAggregate, legacyKeys, err := readLegacyWebToolProviderConfig(ctx, tx)
	if err != nil {
		return err
	}
	if legacyEnabledSet || len(legacyKeys) > 0 {
		for i, id := range legacyEnabled {
			aggregate := true
			if legacy, present := legacyAggregate[id]; present {
				aggregate = legacy
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
				VALUES (?, 1, ?, ?, ?)
				ON CONFLICT(id) DO NOTHING`,
				id, boolToInt(aggregate), i+1, now); err != nil {
				return fmt.Errorf("store: migrate legacy web tool provider %q: %w", id, err)
			}
		}
		for _, key := range legacyKeys {
			if _, err := tx.ExecContext(ctx, "DELETE FROM config WHERE key = ?", key); err != nil {
				return fmt.Errorf("store: delete legacy web tool config %q: %w", key, err)
			}
		}
	} else if fresh {
		for i, id := range defaultAddedWebToolProviders {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
				VALUES (?, 1, 1, ?, ?)
				ON CONFLICT(id) DO NOTHING`,
				id, i+1, now); err != nil {
				return fmt.Errorf("store: seed default web tool provider %q: %w", id, err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: migrate web tool providers commit: %w", err)
	}
	return nil
}

// readLegacyWebToolProviderConfig scans the config table inside tx for the
// removed legacy provider-state keys. Aggregate keys are matched by their
// WEB_TOOLS_<ID>_AGGREGATE shape and the id is recovered by reversing the
// key encoding (uppercased, hyphens as underscores), which needs no
// provider catalogue.
func readLegacyWebToolProviderConfig(ctx context.Context, tx *sql.Tx) ([]string, bool, map[string]bool, []string, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT key, value FROM config
		WHERE key = ? OR (substr(key, 1, ?) = ? AND substr(key, length(key) - ? + 1) = ?)`,
		legacySearchProvidersKey,
		len(legacyAggregateKeyPrefix), legacyAggregateKeyPrefix,
		len(legacyAggregateKeySuffix), legacyAggregateKeySuffix)
	if err != nil {
		return nil, false, nil, nil, fmt.Errorf("store: scan legacy web tool config: %w", err)
	}
	defer rows.Close()
	var enabled []string
	enabledSet := false
	aggregate := map[string]bool{}
	keys := []string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, false, nil, nil, fmt.Errorf("store: scan legacy web tool config row: %w", err)
		}
		keys = append(keys, key)
		if key == legacySearchProvidersKey {
			enabledSet = true
			enabled = parseLegacyWebToolProviderList(value)
			continue
		}
		encoded := strings.TrimSuffix(strings.TrimPrefix(key, legacyAggregateKeyPrefix), legacyAggregateKeySuffix)
		id := strings.ReplaceAll(strings.ToLower(encoded), "_", "-")
		// An unparsable legacy flag meant "participates" under the old
		// reading, so the migration keeps that meaning.
		parsed, ok := parseLegacyBoolValue(value)
		if !ok {
			parsed = true
		}
		aggregate[id] = parsed
	}
	if err := rows.Err(); err != nil {
		return nil, false, nil, nil, fmt.Errorf("store: scan legacy web tool config: %w", err)
	}
	return enabled, enabledSet, aggregate, keys, nil
}

// parseLegacyWebToolProviderList parses a legacy comma-separated provider
// list the way the old dispatch did: trimmed, lowercased, duplicates dropped.
func parseLegacyWebToolProviderList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make([]string, 0)
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		name := strings.ToLower(strings.TrimSpace(part))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

func parseLegacyBoolValue(value string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true, true
	case "0", "false", "no", "off":
		return false, true
	}
	return false, false
}

// InsertWebToolProvider adds one provider row enabled, aggregating and last
// in dispatch order, in a single transaction. The bool reports that a row
// already existed, in which case nothing is written.
func (s *Store) InsertWebToolProvider(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: insert web tool provider begin: %w", err)
	}
	defer tx.Rollback()
	var existing string
	err = tx.QueryRowContext(ctx, "SELECT id FROM web_tool_provider WHERE id = ?", id).Scan(&existing)
	if err == nil {
		return true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return false, fmt.Errorf("store: lookup web tool provider %q: %w", id, err)
	}
	var maxOrder int64
	if err := tx.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(sort_order), 0) FROM web_tool_provider WHERE enabled = 1`).Scan(&maxOrder); err != nil {
		return false, fmt.Errorf("store: max web tool provider order: %w", err)
	}
	now := time.Now().UTC().UnixMilli()
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
		VALUES (?, 1, 1, ?, ?)`,
		id, maxOrder+1, now); err != nil {
		return false, fmt.Errorf("store: insert web tool provider %q: %w", id, err)
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("store: insert web tool provider %q commit: %w", id, err)
	}
	return false, nil
}

// RemoveWebToolProvider deletes one added row and renumbers the remaining
// enabled rows 1..N in their existing order, in a single transaction, so the
// enabled ordering never carries a gap. Disabled rows keep their row and
// their zero order. The bool reports whether a row was actually deleted.
func (s *Store) RemoveWebToolProvider(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: remove web tool provider begin: %w", err)
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, "DELETE FROM web_tool_provider WHERE id = ?", id)
	if err != nil {
		return false, fmt.Errorf("store: remove web tool provider %q: %w", id, err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: remove web tool provider %q: %w", id, err)
	}
	if affected == 0 {
		return false, nil
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT id FROM web_tool_provider WHERE enabled = 1
		ORDER BY sort_order ASC, id ASC`)
	if err != nil {
		return false, fmt.Errorf("store: list enabled web tool providers after remove: %w", err)
	}
	enabledIDs := []string{}
	for rows.Next() {
		var enabledID string
		if err := rows.Scan(&enabledID); err != nil {
			rows.Close()
			return false, fmt.Errorf("store: scan enabled web tool provider after remove: %w", err)
		}
		enabledIDs = append(enabledIDs, enabledID)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return false, fmt.Errorf("store: list enabled web tool providers after remove: %w", err)
	}
	rows.Close()
	now := time.Now().UTC().UnixMilli()
	for i, enabledID := range enabledIDs {
		if _, err := tx.ExecContext(ctx, `
			UPDATE web_tool_provider SET sort_order = ?, updated_at = ? WHERE id = ?`,
			i+1, now, enabledID); err != nil {
			return false, fmt.Errorf("store: renumber web tool provider %q after remove: %w", enabledID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("store: remove web tool provider %q commit: %w", id, err)
	}
	return true, nil
}

// SetWebToolProviderStates rewrites the given rows in one transaction so a
// panel state change is never half-written. It only UPDATEs: a row that is
// not in the table is an error and rolls the whole batch back, so a state
// write can never resurrect a template or a removed provider as a row.
func (s *Store) SetWebToolProviderStates(ctx context.Context, rows []WebToolProviderRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: set web tool providers begin: %w", err)
	}
	defer tx.Rollback()
	now := time.Now().UTC().UnixMilli()
	for _, r := range rows {
		res, err := tx.ExecContext(ctx, `
			UPDATE web_tool_provider
			SET enabled = ?, aggregate = ?, sort_order = ?, updated_at = ?
			WHERE id = ?`,
			boolToInt(r.Enabled), boolToInt(r.Aggregate), r.SortOrder, now, r.ID)
		if err != nil {
			return fmt.Errorf("store: set web tool provider %q: %w", r.ID, err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("store: set web tool provider %q: %w", r.ID, err)
		}
		if affected != 1 {
			return fmt.Errorf("store: set web tool provider %q: row not added", r.ID)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: set web tool providers commit: %w", err)
	}
	return nil
}

func boolToInt(v bool) int64 {
	if v {
		return 1
	}
	return 0
}
