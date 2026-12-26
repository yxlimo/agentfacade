package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/store"
)

// sessionMeta.go — POST /v1/session-meta: the sync face extensions use to
// publish the current title of a session. It sits behind the same gateway
// API key gate as a model request (never the admin token), because the
// caller is the harness extension holding the gateway key, not the panel.
// Names land in the session_name table (and on the external snapshot title
// the cache-keep list displays), so every usage surface resolves the new
// name at read time without rewriting historical usage_event rows.

// SessionMetaStore is the persisted session-name face; *store.Store
// satisfies it. Nil disables the endpoint with a 503 instead of panicking.
type SessionMetaStore interface {
	UpsertSessionName(ctx context.Context, sessionID, name string, updatedAtMs int64) error
	GetSessionName(ctx context.Context, sessionID string) (string, bool, error)
	SetExternalSessionSnapshotTitle(ctx context.Context, sessionID, title string) (bool, error)
}

func (s *Server) sessionMetaStore() SessionMetaStore {
	if s.SessionNames != nil {
		return s.SessionNames
	}
	if rec, ok := s.Store.(SessionMetaStore); ok {
		return rec
	}
	return nil
}

const sessionMetaMaxBody = 1 << 20

type sessionMetaEntry struct {
	SessionID      string `json:"sessionId"`
	SessionIDSnake string `json:"session_id"`
	Name           string `json:"name"`
}

func (e sessionMetaEntry) id() string {
	if strings.TrimSpace(e.SessionID) != "" {
		return e.SessionID
	}
	return e.SessionIDSnake
}

// handleSessionMeta accepts a batch {"sessions":[{sessionId,name}...]} or a
// single {sessionId,name}, cleans every entry the same way header names are
// cleaned, and upserts the survivors. Empty or invalid entries are skipped
// and simply do not count: a harness syncing fifty sessions must not lose
// the forty-nine good ones to one blank title. The reply is the count of
// entries actually stored.
func (s *Server) handleSessionMeta(w http.ResponseWriter, r *http.Request) {
	st := s.sessionMetaStore()
	if st == nil {
		writeErr(w, http.StatusServiceUnavailable, "api_error", "session meta store is not configured")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, sessionMetaMaxBody))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid session-meta body")
		return
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"updated": 0})
		return
	}
	var batch struct {
		Sessions *[]sessionMetaEntry `json:"sessions"`
	}
	if err := json.Unmarshal(body, &batch); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid session-meta body")
		return
	}
	entries := []sessionMetaEntry{}
	if batch.Sessions != nil {
		entries = *batch.Sessions
	} else {
		var single sessionMetaEntry
		if err := json.Unmarshal(body, &single); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid session-meta body")
			return
		}
		entries = []sessionMetaEntry{single}
	}
	nowMs := time.Now().UnixMilli()
	updated := 0
	for _, e := range entries {
		id := store.CleanSessionName(e.id())
		name := store.CleanSessionName(e.Name)
		if id == "" || name == "" {
			continue
		}
		if err := st.UpsertSessionName(r.Context(), id, name, nowMs); err != nil {
			s.logger().Warn("session-meta upsert failed", "session", id, "error", err.Error())
			continue
		}
		// The cache-keep list reads the snapshot title, so a rename must
		// land there too; a session without a snapshot yet has nothing to
		// update and the next snapshot write consults this table.
		if _, err := st.SetExternalSessionSnapshotTitle(r.Context(), id, name); err != nil {
			s.logger().Warn("session-meta snapshot title sync failed", "session", id, "error", err.Error())
		}
		updated++
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": updated})
}
