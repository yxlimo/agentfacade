package store

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"strings"
	"unicode"
)

// SessionNameMaxRunes caps a stored session name: long enough for a real
// harness title (Chinese titles included), short enough that one row can
// never bloat the usage surfaces that repeat it.
const SessionNameMaxRunes = 128

// CleanSessionName normalizes a session name that already travelled as
// text (a JSON body): control runes are removed, surrounding space is
// trimmed, and the result is clipped to SessionNameMaxRunes runes. It
// deliberately does not percent-decode, because a JSON string that happens
// to contain "%E4%B8%AD" is a literal name, not an encoding.
func CleanSessionName(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	b.Grow(len(s))
	runes := 0
	for _, r := range s {
		if unicode.IsControl(r) {
			continue
		}
		if runes == SessionNameMaxRunes {
			break
		}
		b.WriteRune(r)
		runes++
	}
	return strings.TrimSpace(b.String())
}

// SanitizeSessionNameHeader normalizes a session-name header value. Harness
// extensions percent-encode UTF-8 titles into headers, so the value is
// percent-decoded first (an invalid escape sequence stays verbatim rather
// than dropping the whole name) and then cleaned like CleanSessionName.
func SanitizeSessionNameHeader(s string) string {
	if decoded, err := url.PathUnescape(s); err == nil {
		s = decoded
	}
	return CleanSessionName(s)
}

// UpsertSessionName stores the current name of one session, replacing any
// earlier one. Both values are cleaned defensively so no caller can store
// an overlong or control-laden name; an empty id or name is an error
// because the caller is expected to skip such entries before counting them.
func (s *Store) UpsertSessionName(ctx context.Context, sessionID, name string, updatedAtMs int64) error {
	id := CleanSessionName(sessionID)
	cleaned := CleanSessionName(name)
	if id == "" {
		return fmt.Errorf("store: session name needs a session id")
	}
	if cleaned == "" {
		return fmt.Errorf("store: session name needs a name")
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO session_name (session_id, name, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
			name = excluded.name,
			updated_at = excluded.updated_at`,
		id, cleaned, updatedAtMs)
	if err != nil {
		return fmt.Errorf("store: upsert session name %q: %w", id, err)
	}
	return nil
}

// GetSessionName returns the current name of one session; false when the
// session never got one.
func (s *Store) GetSessionName(ctx context.Context, sessionID string) (string, bool, error) {
	var name string
	err := s.db.QueryRowContext(ctx,
		"SELECT name FROM session_name WHERE session_id = ?", sessionID).Scan(&name)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("store: get session name %q: %w", sessionID, err)
	}
	return name, true, nil
}

// ListSessionNames returns every current session name by session id.
func (s *Store) ListSessionNames(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT session_id, name FROM session_name")
	if err != nil {
		return nil, fmt.Errorf("store: list session names: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, fmt.Errorf("store: scan session name: %w", err)
		}
		out[id] = name
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list session names: %w", err)
	}
	return out, nil
}

// SetExternalSessionSnapshotTitle overwrites the title of an existing
// external session snapshot, reporting whether a row matched. The
// cache-keep list displays this title, so a freshly posted session name
// must land here as well as in session_name. A missing snapshot is not an
// error: the session simply has no replayable request yet.
func (s *Store) SetExternalSessionSnapshotTitle(ctx context.Context, sessionID, title string) (bool, error) {
	res, err := s.db.ExecContext(ctx,
		"UPDATE external_session_snapshot SET title = ? WHERE session_id = ?", title, sessionID)
	if err != nil {
		return false, fmt.Errorf("store: set snapshot title %q: %w", sessionID, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: set snapshot title %q: %w", sessionID, err)
	}
	return n > 0, nil
}

// backfillSessionNames seeds session_name from history exactly once per
// session: both INSERTs use ON CONFLICT DO NOTHING, so a name posted live
// always wins over history and re-running Migrate never rewrites it.
// Usage events contribute their latest non-empty session_name per session;
// snapshot titles fill the rest, except titles that merely echo the
// session id or one of the session's own agent names (the snapshot writer
// used those as placeholder titles, so they carry no title information).
func (s *Store) backfillSessionNames(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO session_name (session_id, name, updated_at)
		SELECT session_id, session_name, ts FROM usage_event
		WHERE session_id <> '' AND session_name <> ''
		AND id = (
			SELECT u2.id FROM usage_event u2
			WHERE u2.session_id = usage_event.session_id AND u2.session_name <> ''
			ORDER BY ts DESC, id DESC LIMIT 1
		)
		ON CONFLICT(session_id) DO NOTHING`); err != nil {
		return fmt.Errorf("store: backfill session names from usage_event: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO session_name (session_id, name, updated_at)
		SELECT session_id, title, updated_at FROM external_session_snapshot s
		WHERE s.title <> '' AND s.title <> s.session_id
		AND NOT EXISTS (
			SELECT 1 FROM usage_event u
			WHERE u.session_id = s.session_id AND u.agent_name <> '' AND u.agent_name = s.title
		)
		ON CONFLICT(session_id) DO NOTHING`); err != nil {
		return fmt.Errorf("store: backfill session names from snapshots: %w", err)
	}
	return nil
}
