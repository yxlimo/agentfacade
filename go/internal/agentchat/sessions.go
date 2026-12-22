package agentchat

// sessions.go serves the saved chat transcripts under ChatDir so the panel
// can list past conversations and reopen one. The files on disk are the
// source of truth: listing scans them fresh on every request, and reading
// one returns the stored record in its original shape.

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// chatSessionSummary is one entry of the GET /admin/chat/sessions list.
type chatSessionSummary struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Model        string `json:"model"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
	MessageCount int    `json:"messageCount"`
}

const chatSessionTitleMaxRunes = 80

// SessionsHandler returns the JSON (non-streaming) handler for
// GET /admin/chat/sessions, GET /admin/chat/sessions/{id}, and
// POST /admin/chat/sessions/{id}/close. The panel mounts it behind the same
// admin bearer gate as the chat stream.
func (s *Service) SessionsHandler() http.Handler {
	return http.HandlerFunc(s.ServeSessions)
}

// ServeSessions handles the session list, single-session read, and close.
// The id is taken from the final path segment so the handler works under any
// mount prefix the router chooses.
func (s *Service) ServeSessions(w http.ResponseWriter, r *http.Request) {
	if id, ok := chatSessionCloseIDFromPath(r.URL.Path); ok {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "POST is required")
			return
		}
		s.serveSessionClose(w, r, id)
		return
	}
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "GET is required")
		return
	}
	id, isRead := chatSessionIDFromPath(r.URL.Path)
	if isRead {
		s.serveSessionRead(w, r, id)
		return
	}
	s.serveSessionList(w, r)
}

// chatSessionCloseIDFromPath reports the session id for the explicit close
// route POST /admin/chat/sessions/{id}/close.
func chatSessionCloseIDFromPath(path string) (string, bool) {
	trimmed := strings.Trim(path, "/")
	const prefix = "admin/chat/sessions/"
	if !strings.HasPrefix(trimmed, prefix) || !strings.HasSuffix(trimmed, "/close") {
		return "", false
	}
	id := strings.TrimSuffix(strings.TrimPrefix(trimmed, prefix), "/close")
	return id, true
}

// chatSessionIDFromPath reports the trailing session id when the path
// addresses one session; the list path itself reports no id. A remainder
// containing further segments is returned as-is so the reader rejects it
// as an invalid id instead of silently serving a different session
func chatSessionIDFromPath(path string) (string, bool) {
	trimmed := strings.Trim(path, "/")
	const prefix = "admin/chat/sessions"
	switch {
	case trimmed == prefix:
		return "", false
	case strings.HasPrefix(trimmed, prefix+"/"):
		return strings.TrimPrefix(trimmed, prefix+"/"), true
	case !strings.Contains(trimmed, "/"):
		// Mounted directly at the root in tests: the whole path is the id
		return trimmed, trimmed != ""
	default:
		return "", false
	}
}

func (s *Service) serveSessionList(w http.ResponseWriter, _ *http.Request) {
	sessions := make([]chatSessionSummary, 0)
	dir := strings.TrimSpace(s.ChatDir)
	if dir != "" {
		entries, err := os.ReadDir(dir)
		if err != nil && !os.IsNotExist(err) {
			s.runLogger().Warn("agentchat session list failed", "error", err.Error())
			writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot list chat sessions")
			return
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if !strings.HasPrefix(name, "chat-") || !strings.HasSuffix(name, ".json") {
				continue
			}
			stem := strings.TrimSuffix(name, ".json")
			if !validChatSessionID(stem) {
				continue
			}
			rec, err := readChatSessionFile(filepath.Join(dir, name))
			if err != nil {
				// One corrupt transcript must not hide every other session
				continue
			}
			id := rec.ID
			if id == "" {
				id = stem
			}
			if !validChatSessionID(id) {
				continue
			}
			sessions = append(sessions, chatSessionSummary{
				ID:           id,
				Title:        chatSessionTitle(rec, id),
				Model:        rec.Model,
				CreatedAt:    rec.CreatedAt,
				UpdatedAt:    rec.UpdatedAt,
				MessageCount: len(rec.Messages),
			})
		}
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		if sessions[i].UpdatedAt != sessions[j].UpdatedAt {
			return sessions[i].UpdatedAt > sessions[j].UpdatedAt
		}
		return sessions[i].ID < sessions[j].ID
	})
	writeJSONResponse(w, http.StatusOK, map[string]any{"sessions": sessions})
}

func (s *Service) serveSessionRead(w http.ResponseWriter, _ *http.Request, id string) {
	if !validChatSessionID(id) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" {
		writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
		return
	}
	path := filepath.Join(dir, id+".json")
	// Defense in depth: the validated id is a single file name, but the
	// resolved path must still land directly inside ChatDir
	if filepath.Dir(path) != filepath.Clean(dir) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
			return
		}
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot read chat session")
		return
	}
	rec, err := readChatSessionFile(path)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot read chat session")
		return
	}
	if rec.ID == "" {
		rec.ID = id
	}
	if rec.Messages == nil {
		rec.Messages = []ChatMessage{}
	}
	writeJSONResponse(w, http.StatusOK, rec)
}

// serveSessionClose moves one transcript out of the active list into the
// archive directory. Closing never deletes the record: it stays available on
// disk under ChatDir/archive, and can no longer be listed or read through the
// active session endpoints.
func (s *Service) serveSessionClose(w http.ResponseWriter, _ *http.Request, id string) {
	if !validChatSessionID(id) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" {
		writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
		return
	}
	srcDir := filepath.Clean(dir)
	archiveDir := filepath.Join(srcDir, "archive")
	src := filepath.Join(srcDir, id+".json")
	dst := filepath.Join(archiveDir, id+".json")
	if filepath.Dir(src) != srcDir || filepath.Dir(dst) != archiveDir {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	if _, err := os.Stat(src); err != nil {
		if os.IsNotExist(err) {
			writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
			return
		}
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot close chat session")
		return
	}
	if err := os.MkdirAll(archiveDir, 0o700); err != nil {
		s.runLogger().Warn("agentchat session archive mkdir failed", "sessionId", id, "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot close chat session")
		return
	}
	if err := os.Rename(src, dst); err != nil {
		s.runLogger().Warn("agentchat session archive failed", "sessionId", id, "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot close chat session")
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}
func readChatSessionFile(path string) (chatSessionRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return chatSessionRecord{}, err
	}
	var rec chatSessionRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return chatSessionRecord{}, err
	}
	return rec, nil
}

// chatSessionTitle derives the list title from the first user text message
// so the panel tab shows what the conversation was about; a session without
// user text falls back to its id
func chatSessionTitle(rec chatSessionRecord, fallbackID string) string {
	for _, msg := range rec.Messages {
		if msg.Role != "user" {
			continue
		}
		for _, part := range msg.Content {
			if part.Type != "" && part.Type != "text" {
				continue
			}
			text := strings.TrimSpace(part.Text)
			if text == "" {
				continue
			}
			runes := []rune(text)
			if len(runes) > chatSessionTitleMaxRunes {
				text = string(runes[:chatSessionTitleMaxRunes])
			}
			return text
		}
	}
	return fallbackID
}
