package agentchat

// sessions.go serves the saved chat transcripts under ChatDir so the panel
// can list past conversations and reopen one. The files on disk are the
// source of truth: listing scans them fresh on every request, and reading
// one returns the stored record in its original shape.

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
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
	if id, ok := chatSessionRenameIDFromPath(r.URL.Path); ok {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "POST is required")
			return
		}
		s.serveSessionRename(w, r, id)
		return
	}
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

// chatSessionRenameIDFromPath reports the session id for the explicit rename
// route POST /admin/chat/sessions/{id}/rename.
func chatSessionRenameIDFromPath(path string) (string, bool) {
	trimmed := strings.Trim(path, "/")
	const prefix = "admin/chat/sessions/"
	if !strings.HasPrefix(trimmed, prefix) || !strings.HasSuffix(trimmed, "/rename") {
		return "", false
	}
	id := strings.TrimSuffix(strings.TrimPrefix(trimmed, prefix), "/rename")
	return id, true
}

// serveSessionRename persists a panel-chosen title as a pi session_info
// entry appended to the JSONL file. The title wins over the derived
// first-user-text title in list and read until the next save rewrites it
// back in the same position.
func (s *Service) serveSessionRename(w http.ResponseWriter, r *http.Request, id string) {
	if !validChatSessionID(id) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" {
		writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
		return
	}
	var payload struct {
		Title string `json:"title"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	if err := decoder.Decode(&payload); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid rename body")
		return
	}
	title := strings.TrimSpace(payload.Title)
	if title == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "title is required")
		return
	}
	if len([]rune(title)) > chatSessionTitleMaxRunes {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "title is too long")
		return
	}
	srcDir := filepath.Clean(dir)
	path := filepath.Join(srcDir, id+chatSessionFileExt)
	if filepath.Dir(path) != srcDir {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	// Serialize against save and close on this session so the leaf read
	// and the session_info append stay atomic as a unit
	unlock := s.lockChatSession(id)
	defer unlock()
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			writeJSONError(w, http.StatusNotFound, "invalid_request_error", "chat session not found")
			return
		}
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	_, leaf, _, err := parseChatSessionJSONL(raw)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	entry := piSessionEntry{
		Type:      "session_info",
		ID:        randomHex(4),
		Timestamp: piTimestamp(time.Now().UnixMilli()),
		Name:      title,
	}
	if leaf != "" {
		parent := leaf
		entry.ParentID = &parent
	}
	line, err := json.Marshal(entry)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		s.runLogger().Warn("agentchat session rename append failed", "sessionId", id, "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	if !strings.HasSuffix(string(raw), "\n") {
		if _, err := f.WriteString("\n"); err != nil {
			_ = f.Close()
			writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
			return
		}
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		_ = f.Close()
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	if err := f.Close(); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot rename chat session")
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true, "id": id, "title": title})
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
	sessions, err := s.listActiveChatSessions()
	if err != nil {
		s.runLogger().Warn("agentchat session list failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot list chat sessions")
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{"sessions": sessions})
}

// listActiveChatSessions scans ChatDir for active (unarchived) transcripts,
// newest first. A missing directory reads as an empty list and one corrupt
// transcript never hides the others, matching the sessions endpoint.
func (s *Service) listActiveChatSessions() ([]chatSessionSummary, error) {
	sessions := make([]chatSessionSummary, 0)
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" {
		return sessions, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return sessions, nil
		}
		return nil, err
	}
	legacyJSON := 0
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		// Legacy pre-jsonl transcripts are counted for the one-time
		// warning after the loop but never listed, migrated or deleted,
		// because not migrating them is the settled product decision
		if strings.HasPrefix(name, "chat-") && strings.HasSuffix(name, ".json") {
			legacyJSON++
			continue
		}
		if !strings.HasPrefix(name, "chat-") || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		stem := strings.TrimSuffix(name, ".jsonl")
		if !validChatSessionID(stem) {
			continue
		}
		rec, err := readChatSessionFileWithLog(filepath.Join(dir, name), s.sessionParseLog())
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
	if legacyJSON > 0 {
		// Warn once per service because the panel and the cache-keep
		// scheduler list repeatedly; the count still tells the operator
		// how many legacy transcripts exist without migrating them
		s.legacyJSONWarnOnce.Do(func() {
			s.runLogger().Warn("agentchat legacy chat session files ignored (not migrated)", "count", legacyJSON)
		})
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		if sessions[i].UpdatedAt != sessions[j].UpdatedAt {
			return sessions[i].UpdatedAt > sessions[j].UpdatedAt
		}
		return sessions[i].ID < sessions[j].ID
	})
	return sessions, nil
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
	path := filepath.Join(dir, id+chatSessionFileExt)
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
	rec, err := readChatSessionFileWithLog(path, s.sessionParseLog())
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
func (s *Service) serveSessionClose(w http.ResponseWriter, r *http.Request, id string) {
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
	src := filepath.Join(srcDir, id+chatSessionFileExt)
	dst := filepath.Join(archiveDir, id+chatSessionFileExt)
	if filepath.Dir(src) != srcDir || filepath.Dir(dst) != archiveDir {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid session id")
		return
	}
	// Serialize against save and rename on this session so the archive
	// move cannot interleave a rewrite or an append of the active file
	unlock := s.lockChatSession(id)
	defer unlock()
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
	// Archiving ends cache keep at once: the kept row must not outlive the
	// active transcript it warms. A failure here is logged, not fatal to the
	// close, because the scheduler also drops rows whose file has vanished.
	if s.CacheKeep != nil {
		if err := s.CacheKeep.DeleteChatCacheKeep(r.Context(), id); err != nil {
			s.runLogger().Warn("agentchat cache keep cleanup on close failed", "sessionId", id, "error", err.Error())
		}
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}
func readChatSessionFile(path string) (chatSessionRecord, error) {
	return readChatSessionFileWithLog(path, nil)
}

func readChatSessionFileWithLog(path string, log *piParseLog) (chatSessionRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return chatSessionRecord{}, err
	}
	rec, _, _, err := parseChatSessionJSONLWithLog(data, log)
	if err != nil {
		return chatSessionRecord{}, err
	}
	return rec, nil
}

// chatSessionTitle prefers the persisted session_info title; without one it
// derives the list title from the first user text message so the panel tab
// shows what the conversation was about, falling back to the id
func chatSessionTitle(rec chatSessionRecord, fallbackID string) string {
	if title := strings.TrimSpace(rec.Title); title != "" {
		runes := []rune(title)
		if len(runes) > chatSessionTitleMaxRunes {
			title = string(runes[:chatSessionTitleMaxRunes])
		}
		return title
	}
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
