package agentchat

// sessions_close_test.go pins the close/archive semantics added for
// POST /admin/chat/sessions/{id}/close: closing moves the transcript into
// <ChatDir>/archive without deleting it, hides it from the active list and
// single read, refuses a second close with 404, rejects traversal ids with
// 400 and non-POST methods with 405, and a later save under the same id
// starts a fresh active record that a second close archives over the old copy

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// doSessionsRequest drives the real SessionsHandler over HTTP so routing,
// method handling and path decoding are the production shapes, not a direct
// call into serveSessionClose
func doSessionsRequest(t *testing.T, svc *Service, method, path string) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(svc.SessionsHandler())
	t.Cleanup(srv.Close)
	req, err := http.NewRequest(method, srv.URL+path, nil)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, path, err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body %s %s: %v", method, path, err)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("decode %s %s body %q: %v", method, path, raw, err)
	}
	return resp.StatusCode, payload
}

func listedSessionIDs(t *testing.T, svc *Service) []string {
	t.Helper()
	code, payload := doSessionsRequest(t, svc, http.MethodGet, "/admin/chat/sessions")
	if code != http.StatusOK {
		t.Fatalf("list status = %d, want 200 (payload %v)", code, payload)
	}
	sessions, ok := payload["sessions"].([]any)
	if !ok {
		t.Fatalf("list sessions = %v, want an array", payload["sessions"])
	}
	ids := make([]string, 0, len(sessions))
	for _, item := range sessions {
		entry, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("list entry = %v, want an object", item)
		}
		id, _ := entry["id"].(string)
		ids = append(ids, id)
	}
	return ids
}

func readRecordFile(t *testing.T, path string) chatSessionRecord {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var rec chatSessionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}
	return rec
}

func TestServeSessionCloseArchivesWithoutDeleting(t *testing.T) {
	dir := t.TempDir()
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-close-me", Model: "m-close", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{userTextMessage("archive me")},
	})
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-stays", Model: "m-stay", CreatedAt: 50, UpdatedAt: 60,
		Messages: []ChatMessage{userTextMessage("keep me active")},
	})
	activePath := filepath.Join(dir, "chat-close-me.json")
	archivedPath := filepath.Join(dir, "archive", "chat-close-me.json")
	before, err := os.ReadFile(activePath)
	if err != nil {
		t.Fatalf("read active session before close: %v", err)
	}

	svc := &Service{ChatDir: dir}
	code, payload := doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-close-me/close")
	if code != http.StatusOK {
		t.Fatalf("close status = %d, want 200 (payload %v)", code, payload)
	}
	if payload["ok"] != true || payload["id"] != "chat-close-me" {
		t.Fatalf("close payload = %v, want ok:true naming chat-close-me", payload)
	}
	if _, err := os.Stat(activePath); !os.IsNotExist(err) {
		t.Fatalf("active file after close: stat err = %v, want not-exist", err)
	}
	after, err := os.ReadFile(archivedPath)
	if err != nil {
		t.Fatalf("archived file after close: %v", err)
	}
	if string(after) != string(before) {
		t.Fatalf("archived bytes changed across close:\nbefore %s\nafter  %s", before, after)
	}

	// The closed session disappears from the active surface but the
	// surviving session stays listed
	ids := listedSessionIDs(t, svc)
	if len(ids) != 1 || ids[0] != "chat-stays" {
		t.Fatalf("listed ids after close = %v, want only [chat-stays]", ids)
	}
	code, _ = doSessionsRequest(t, svc, http.MethodGet, "/admin/chat/sessions/chat-close-me")
	if code != http.StatusNotFound {
		t.Fatalf("read closed session status = %d, want 404", code)
	}

	// A second close finds no active source and must not touch the archive
	code, _ = doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-close-me/close")
	if code != http.StatusNotFound {
		t.Fatalf("second close status = %d, want 404", code)
	}
	again, err := os.ReadFile(archivedPath)
	if err != nil {
		t.Fatalf("archived file after second close: %v", err)
	}
	if string(again) != string(before) {
		t.Fatalf("archive changed on second close:\nbefore %s\nafter  %s", before, again)
	}
}

func TestServeSessionCloseRejectsBadIDsMethodsAndMissing(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "chats")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatalf("mkdir chats: %v", err)
	}
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-real", Model: "m", CreatedAt: 1, UpdatedAt: 2,
		Messages: []ChatMessage{userTextMessage("x")},
	})
	// A transcript-shaped file one level above ChatDir must stay untouched
	// by every rejected close attempt
	secretPath := filepath.Join(root, "secret.json")
	if err := os.WriteFile(secretPath, []byte(`{"version":1,"id":"secret","model":"s","createdAt":1,"updatedAt":2,"messages":[]}`), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	svc := &Service{ChatDir: dir}

	for _, path := range []string{
		"/admin/chat/sessions/..%2Fsecret/close",
		"/admin/chat/sessions/%2E%2E%2Fsecret/close",
		"/admin/chat/sessions/chat-real/extra/close",
		"/admin/chat/sessions/-bad-start/close",
	} {
		code, payload := doSessionsRequest(t, svc, http.MethodPost, path)
		if code != http.StatusBadRequest {
			t.Fatalf("POST %s status = %d, want 400 (payload %v)", path, code, payload)
		}
	}
	if _, err := os.ReadFile(secretPath); err != nil {
		t.Fatalf("secret outside ChatDir vanished or moved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "chat-real.json")); err != nil {
		t.Fatalf("chat-real left the active dir during rejected closes: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "archive")); !os.IsNotExist(err) {
		t.Fatalf("rejected closes created an archive dir (stat err = %v)", err)
	}

	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete, http.MethodPatch} {
		code, payload := doSessionsRequest(t, svc, method, "/admin/chat/sessions/chat-real/close")
		if code != http.StatusMethodNotAllowed {
			t.Fatalf("%s close status = %d, want 405 (payload %v)", method, code, payload)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "chat-real.json")); err != nil {
		t.Fatalf("chat-real left the active dir after wrong-method closes: %v", err)
	}

	code, _ := doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-absent/close")
	if code != http.StatusNotFound {
		t.Fatalf("close missing session status = %d, want 404", code)
	}

	emptySvc := &Service{ChatDir: ""}
	code, _ = doSessionsRequest(t, emptySvc, http.MethodPost, "/admin/chat/sessions/chat-real/close")
	if code != http.StatusNotFound {
		t.Fatalf("close with empty ChatDir status = %d, want 404", code)
	}
}

func TestServeSessionCloseThenResaveSameIDStartsFreshActiveRecord(t *testing.T) {
	dir := t.TempDir()
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-reborn", Model: "m-old", CreatedAt: 111, UpdatedAt: 222,
		Messages: []ChatMessage{userTextMessage("first life")},
	})
	activePath := filepath.Join(dir, "chat-reborn.json")
	archivedPath := filepath.Join(dir, "archive", "chat-reborn.json")

	svc := &Service{ChatDir: dir}
	code, payload := doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-reborn/close")
	if code != http.StatusOK {
		t.Fatalf("close status = %d, want 200 (payload %v)", code, payload)
	}
	archivedBefore, err := os.ReadFile(archivedPath)
	if err != nil {
		t.Fatalf("read archived session: %v", err)
	}

	// Current semantics: saving the same id again (the chat turn persist
	// path) recreates the active record from scratch, because the prior
	// lookup only reads the active dir, and leaves the archive untouched
	svc.saveChatSession("chat-reborn", "m-new", []ChatMessage{userTextMessage("second life")})
	archivedAfter, err := os.ReadFile(archivedPath)
	if err != nil {
		t.Fatalf("read archived session after resave: %v", err)
	}
	if string(archivedAfter) != string(archivedBefore) {
		t.Fatalf("resave rewrote the archived copy:\nbefore %s\nafter  %s", archivedBefore, archivedAfter)
	}
	active := readRecordFile(t, activePath)
	if active.ID != "chat-reborn" || active.Model != "m-new" {
		t.Fatalf("resaved active record = %+v, want id chat-reborn model m-new", active)
	}
	if active.CreatedAt == 111 {
		t.Fatalf("resaved active record kept the archived CreatedAt 111; a fresh active record must not resurrect it")
	}
	if len(active.Messages) != 1 || active.Messages[0].Content[0].Text != "second life" {
		t.Fatalf("resaved active messages = %+v, want only the new turn", active.Messages)
	}

	ids := listedSessionIDs(t, svc)
	if len(ids) != 1 || ids[0] != "chat-reborn" {
		t.Fatalf("listed ids after resave = %v, want [chat-reborn]", ids)
	}
	code, payload = doSessionsRequest(t, svc, http.MethodGet, "/admin/chat/sessions/chat-reborn")
	if code != http.StatusOK || payload["model"] != "m-new" {
		t.Fatalf("read resaved session status = %d payload = %v, want 200 m-new", code, payload)
	}

	// Closing the resaved record replaces the archived copy by rename;
	// that overwrite is the current behavior and this pins it so a silent
	// change to keep-first-wins fails loudly here instead of in production
	code, payload = doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-reborn/close")
	if code != http.StatusOK {
		t.Fatalf("second-life close status = %d, want 200 (payload %v)", code, payload)
	}
	if _, err := os.Stat(activePath); !os.IsNotExist(err) {
		t.Fatalf("active file after second close: stat err = %v, want not-exist", err)
	}
	archived := readRecordFile(t, archivedPath)
	if archived.Model != "m-new" || len(archived.Messages) != 1 ||
		archived.Messages[0].Content[0].Text != "second life" {
		t.Fatalf("archived record after second close = %+v, want the resaved second-life record", archived)
	}
	if strings.Contains(string(archivedBefore), "first life") && archived.Messages[0].Content[0].Text == "first life" {
		t.Fatalf("archived record still holds the first life after second close")
	}
	code, _ = doSessionsRequest(t, svc, http.MethodGet, "/admin/chat/sessions/chat-reborn")
	if code != http.StatusNotFound {
		t.Fatalf("read after second close status = %d, want 404", code)
	}
}
