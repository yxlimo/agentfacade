package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

// ExternalSessionSnapshotRow is the last replayable request of one external
// harness session, kept so the cache-keep heartbeat can re-send its prefix
// through the model path. Body is the raw client request bytes in Dialect
// and Headers carries only safe session-routing headers (never credentials).
type ExternalSessionSnapshotRow struct {
	SessionID string
	Model     string
	Dialect   string
	Title     string
	Body      []byte
	Headers   map[string][]string
	UpdatedAt int64
}

const externalSessionCols = `session_id, model, dialect, title, body, headers, updated_at`

func scanExternalSession(sc interface{ Scan(...any) error }) (ExternalSessionSnapshotRow, error) {
	var r ExternalSessionSnapshotRow
	var body, headersJSON string
	err := sc.Scan(&r.SessionID, &r.Model, &r.Dialect, &r.Title, &body, &headersJSON, &r.UpdatedAt)
	if err != nil {
		return r, err
	}
	r.Body = []byte(body)
	r.Headers = map[string][]string{}
	if strings.TrimSpace(headersJSON) != "" {
		_ = json.Unmarshal([]byte(headersJSON), &r.Headers)
	}
	if r.Headers == nil {
		r.Headers = map[string][]string{}
	}
	return r, nil
}

// UpsertExternalSessionSnapshot stores the latest request snapshot for one
// external session, replacing any earlier snapshot for the same session.
func (s *Store) UpsertExternalSessionSnapshot(ctx context.Context, r ExternalSessionSnapshotRow) error {
	if strings.TrimSpace(r.SessionID) == "" {
		return fmt.Errorf("store: external session snapshot needs a session id")
	}
	headersJSON := "{}"
	if len(r.Headers) > 0 {
		raw, err := json.Marshal(r.Headers)
		if err != nil {
			return fmt.Errorf("store: marshal external session headers: %w", err)
		}
		headersJSON = string(raw)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO external_session_snapshot (session_id, model, dialect, title, body, headers, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
			model = excluded.model,
			dialect = excluded.dialect,
			title = excluded.title,
			body = excluded.body,
			headers = excluded.headers,
			updated_at = excluded.updated_at`,
		r.SessionID, r.Model, r.Dialect, r.Title, string(r.Body), headersJSON, r.UpdatedAt)
	if err != nil {
		return fmt.Errorf("store: upsert external session snapshot %q: %w", r.SessionID, err)
	}
	return nil
}

// GetExternalSessionSnapshot returns one snapshot; false when absent.
func (s *Store) GetExternalSessionSnapshot(ctx context.Context, sessionID string) (ExternalSessionSnapshotRow, bool, error) {
	row := s.db.QueryRowContext(ctx,
		"SELECT "+externalSessionCols+" FROM external_session_snapshot WHERE session_id = ?", sessionID)
	r, err := scanExternalSession(row)
	if err == sql.ErrNoRows {
		return ExternalSessionSnapshotRow{}, false, nil
	}
	if err != nil {
		return ExternalSessionSnapshotRow{}, false, fmt.Errorf("store: get external session snapshot %q: %w", sessionID, err)
	}
	return r, true, nil
}

// ListExternalSessionSnapshots returns snapshots newest first. A positive
// limit caps the result; zero or negative returns every snapshot.
func (s *Store) ListExternalSessionSnapshots(ctx context.Context, limit int) ([]ExternalSessionSnapshotRow, error) {
	query := "SELECT " + externalSessionCols + " FROM external_session_snapshot ORDER BY updated_at DESC, session_id ASC"
	var args []any
	if limit > 0 {
		query += " LIMIT ?"
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list external session snapshots: %w", err)
	}
	defer rows.Close()
	out := []ExternalSessionSnapshotRow{}
	for rows.Next() {
		r, err := scanExternalSession(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan external session snapshot: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list external session snapshots: %w", err)
	}
	return out, nil
}
