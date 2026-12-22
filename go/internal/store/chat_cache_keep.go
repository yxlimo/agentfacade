package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// ChatCacheKeepRow is one selected chat session whose upstream prompt prefix
// the gateway keeps warm with periodic heartbeats (task #28). Times are epoch
// millis; a zero heartbeat time means none has run yet.
type ChatCacheKeepRow struct {
	SessionID       string
	CreatedAt       int64
	UpdatedAt       int64
	LastHeartbeatAt int64
	NextHeartbeatAt int64
	LastError       string
}

const chatCacheKeepCols = `session_id, created_at, updated_at, last_heartbeat_at, next_heartbeat_at, last_error`

func scanChatCacheKeepRow(sc interface{ Scan(...any) error }) (ChatCacheKeepRow, error) {
	var r ChatCacheKeepRow
	err := sc.Scan(&r.SessionID, &r.CreatedAt, &r.UpdatedAt, &r.LastHeartbeatAt, &r.NextHeartbeatAt, &r.LastError)
	return r, err
}

// ListChatCacheKeep returns every kept session ordered by session id.
func (s *Store) ListChatCacheKeep(ctx context.Context) ([]ChatCacheKeepRow, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT "+chatCacheKeepCols+" FROM chat_cache_keep ORDER BY session_id")
	if err != nil {
		return nil, fmt.Errorf("store: list chat cache keep: %w", err)
	}
	defer rows.Close()
	out := []ChatCacheKeepRow{}
	for rows.Next() {
		r, err := scanChatCacheKeepRow(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan chat cache keep: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list chat cache keep: %w", err)
	}
	return out, nil
}

// ReplaceChatCacheKeep atomically swaps the kept set to ids: selected rows are
// inserted when missing, unselected rows are deleted, and rows that stay
// selected keep their heartbeat state untouched so a re-save never resets the
// schedule. New rows start with nextHeartbeatAt = nextMs (the caller owns the
// interval policy) and zero heartbeat/error fields.
func (s *Store) ReplaceChatCacheKeep(ctx context.Context, ids []string, nowMs, nextMs int64) error {
	want := map[string]bool{}
	ordered := []string{}
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || want[id] {
			continue
		}
		want[id] = true
		ordered = append(ordered, id)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: replace chat cache keep begin: %w", err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM chat_cache_keep WHERE session_id NOT IN ("+cacheKeepPlaceholders(len(ordered))+")", cacheKeepIDArgs(ordered)...); err != nil {
		return fmt.Errorf("store: replace chat cache keep delete: %w", err)
	}
	for _, id := range ordered {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO chat_cache_keep (session_id, created_at, updated_at, last_heartbeat_at, next_heartbeat_at, last_error)
			VALUES (?, ?, ?, 0, ?, '')
			ON CONFLICT(session_id) DO NOTHING`,
			id, nowMs, nowMs, nextMs)
		if err != nil {
			return fmt.Errorf("store: replace chat cache keep insert %q: %w", id, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: replace chat cache keep commit: %w", err)
	}
	return nil
}

func cacheKeepPlaceholders(n int) string {
	if n == 0 {
		return "''"
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func cacheKeepIDArgs(ids []string) []any {
	out := make([]any, len(ids))
	for i, id := range ids {
		out[i] = id
	}
	return out
}

// UpdateChatCacheKeepHeartbeat records one heartbeat outcome: on success the
// caller passes the new last/next times and an empty error; on failure it
// passes the previous last time, the backed-off next time, and the scrubbed
// error summary. A missing row updates nothing (the session was unkept or
// archived while the heartbeat ran).
func (s *Store) UpdateChatCacheKeepHeartbeat(ctx context.Context, sessionID string, lastMs, nextMs int64, lastError string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE chat_cache_keep
		SET last_heartbeat_at = ?, next_heartbeat_at = ?, last_error = ?, updated_at = ?
		WHERE session_id = ?`,
		lastMs, nextMs, lastError, lastMs, sessionID)
	if err != nil {
		return fmt.Errorf("store: update chat cache keep heartbeat %q: %w", sessionID, err)
	}
	return nil
}

// SetChatCacheKeepNext moves only the next-hearbeat time, used when fresh
// session content re-anchors the schedule without a heartbeat having run.
func (s *Store) SetChatCacheKeepNext(ctx context.Context, sessionID string, nextMs int64) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE chat_cache_keep SET next_heartbeat_at = ? WHERE session_id = ?", nextMs, sessionID)
	if err != nil {
		return fmt.Errorf("store: set chat cache keep next %q: %w", sessionID, err)
	}
	return nil
}

// DeleteChatCacheKeep removes one kept row (session archived); a missing row
// is not an error.
func (s *Store) DeleteChatCacheKeep(ctx context.Context, sessionID string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM chat_cache_keep WHERE session_id = ?", sessionID)
	if err != nil {
		return fmt.Errorf("store: delete chat cache keep %q: %w", sessionID, err)
	}
	return nil
}

// GetChatCacheKeep returns one row; false when the session is not kept.
func (s *Store) GetChatCacheKeep(ctx context.Context, sessionID string) (ChatCacheKeepRow, bool, error) {
	row := s.db.QueryRowContext(ctx,
		"SELECT "+chatCacheKeepCols+" FROM chat_cache_keep WHERE session_id = ?", sessionID)
	r, err := scanChatCacheKeepRow(row)
	if err == sql.ErrNoRows {
		return ChatCacheKeepRow{}, false, nil
	}
	if err != nil {
		return ChatCacheKeepRow{}, false, fmt.Errorf("store: get chat cache keep %q: %w", sessionID, err)
	}
	return r, true, nil
}
