package store

import (
	"context"
	"fmt"
	"time"
)

// WebToolProviderRow is one search provider's panel state. SortOrder is
// 1..N over enabled rows in dispatch order and 0 for disabled rows.
type WebToolProviderRow struct {
	ID        string
	Enabled   bool
	Aggregate bool
	SortOrder int
	UpdatedAt time.Time
}

// WebToolProviderSeed is the desired first-sync state for one provider id.
// A seed only lands when the id has no row yet, so user choices made after
// the first sync are never overwritten by a later catalogue sync.
type WebToolProviderSeed struct {
	ID        string
	Enabled   bool
	Aggregate bool
	SortOrder int
}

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

// ListWebToolProviders returns every stored provider state in dispatch
// order first (enabled rows by sort_order), then disabled rows by id.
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

// SyncWebToolProviders inserts seed rows for ids that have no row yet and
// deletes the legacy config keys in the same transaction, so the migration
// from the old config-key state lands atomically: either the table rows and
// the cleanup both happen, or neither does.
func (s *Store) SyncWebToolProviders(ctx context.Context, seeds []WebToolProviderSeed, legacyConfigKeys []string) ([]WebToolProviderRow, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("store: sync web tool providers begin: %w", err)
	}
	defer tx.Rollback()
	now := time.Now().UTC().UnixMilli()
	for _, seed := range seeds {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(id) DO NOTHING`,
			seed.ID, boolToInt(seed.Enabled), boolToInt(seed.Aggregate), seed.SortOrder, now); err != nil {
			return nil, fmt.Errorf("store: sync web tool provider %q: %w", seed.ID, err)
		}
	}
	for _, key := range legacyConfigKeys {
		if _, err := tx.ExecContext(ctx, "DELETE FROM config WHERE key = ?", key); err != nil {
			return nil, fmt.Errorf("store: sync web tool providers delete legacy config %q: %w", key, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("store: sync web tool providers commit: %w", err)
	}
	return s.ListWebToolProviders(ctx)
}

// SetWebToolProviderStates upserts every row in one transaction so a panel
// state change (enable, disable, aggregate, reorder) is never half-written.
func (s *Store) SetWebToolProviderStates(ctx context.Context, rows []WebToolProviderRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: set web tool providers begin: %w", err)
	}
	defer tx.Rollback()
	now := time.Now().UTC().UnixMilli()
	for _, r := range rows {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled,
				aggregate = excluded.aggregate,
				sort_order = excluded.sort_order,
				updated_at = excluded.updated_at`,
			r.ID, boolToInt(r.Enabled), boolToInt(r.Aggregate), r.SortOrder, now); err != nil {
			return fmt.Errorf("store: set web tool provider %q: %w", r.ID, err)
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
