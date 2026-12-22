package agentchat

// sessions_test.go pins the saved-transcript readback the panel session
// tabs rely on: listing order and titles, single-session round-trip, and
// rejection of ids that would escape ChatDir

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeSessionFile(t *testing.T, dir string, rec chatSessionRecord) {
	t.Helper()
	raw, err := json.Marshal(rec)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, rec.ID+".json"), raw, 0o600); err != nil {
		t.Fatalf("write session: %v", err)
	}
}

func userTextMessage(text string) ChatMessage {
	return ChatMessage{Role: "user", Content: []ChatPart{{Type: "text", Text: text}}}
}

func getSessions(t *testing.T, svc *Service, path string) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(svc.SessionsHandler())
	t.Cleanup(srv.Close)
	resp, err := http.Get(srv.URL + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}
	return resp.StatusCode, payload
}

func TestServeSessionsListSortsTitlesAndSkipsBadFiles(t *testing.T) {
	dir := t.TempDir()
	longTitle := strings.Repeat("界", 100)
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-old", Model: "m-old", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{userTextMessage("first conversation")},
	})
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-new", Model: "m-new", CreatedAt: 300, UpdatedAt: 900,
		Messages: []ChatMessage{
			{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "hi"}}},
			userTextMessage(longTitle),
		},
	})
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-notitle", Model: "m", CreatedAt: 400, UpdatedAt: 500,
		Messages: []ChatMessage{{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "only assistant"}}}},
	})
	if err := os.WriteFile(filepath.Join(dir, "chat-broken.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write broken: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.json"), []byte(`{"id":"notes"}`), 0o600); err != nil {
		t.Fatalf("write notes: %v", err)
	}

	svc := &Service{ChatDir: dir}
	code, payload := getSessions(t, svc, "/admin/chat/sessions")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	raw, _ := json.Marshal(payload)
	var list struct {
		Sessions []struct {
			ID           string `json:"id"`
			Title        string `json:"title"`
			Model        string `json:"model"`
			CreatedAt    int64  `json:"createdAt"`
			UpdatedAt    int64  `json:"updatedAt"`
			MessageCount int    `json:"messageCount"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(list.Sessions) != 3 {
		t.Fatalf("sessions = %+v, want 3 valid chat-* records (broken and non-chat skipped)", list.Sessions)
	}
	if list.Sessions[0].ID != "chat-new" || list.Sessions[1].ID != "chat-notitle" || list.Sessions[2].ID != "chat-old" {
		t.Fatalf("order = %q/%q/%q, want updatedAt descending chat-new/chat-notitle/chat-old",
			list.Sessions[0].ID, list.Sessions[1].ID, list.Sessions[2].ID)
	}
	if want := string([]rune(longTitle)[:80]); list.Sessions[0].Title != want {
		t.Fatalf("long title = %q, want first user text truncated to 80 runes %q", list.Sessions[0].Title, want)
	}
	if list.Sessions[0].MessageCount != 2 || list.Sessions[0].Model != "m-new" {
		t.Fatalf("newest summary = %+v, want messageCount 2 model m-new", list.Sessions[0])
	}
	if list.Sessions[1].Title != "chat-notitle" {
		t.Fatalf("title without user text = %q, want the session id fallback", list.Sessions[1].Title)
	}
	if list.Sessions[2].Title != "first conversation" {
		t.Fatalf("oldest title = %q, want first user text", list.Sessions[2].Title)
	}
}

func TestServeSessionsEmptyAndMissingDir(t *testing.T) {
	for _, dir := range []string{t.TempDir(), filepath.Join(t.TempDir(), "does-not-exist"), ""} {
		svc := &Service{ChatDir: dir}
		code, payload := getSessions(t, svc, "/admin/chat/sessions")
		if code != http.StatusOK {
			t.Fatalf("dir %q status = %d, want 200", dir, code)
		}
		sessions, ok := payload["sessions"].([]any)
		if !ok || len(sessions) != 0 {
			t.Fatalf("dir %q sessions = %v, want an empty array (never null)", dir, payload["sessions"])
		}
	}
}

func TestServeSessionReadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	rec := chatSessionRecord{
		Version: 1, ID: "chat-round", Model: "m1", CreatedAt: 111, UpdatedAt: 222,
		Messages: []ChatMessage{
			userTextMessage("hello"),
			{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "world"}}},
		},
	}
	writeSessionFile(t, dir, rec)
	svc := &Service{ChatDir: dir}
	code, payload := getSessions(t, svc, "/admin/chat/sessions/chat-round")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	if payload["version"] != float64(1) || payload["id"] != "chat-round" || payload["model"] != "m1" ||
		payload["createdAt"] != float64(111) || payload["updatedAt"] != float64(222) {
		t.Fatalf("record header = %v, want the stored shape", payload)
	}
	messages, ok := payload["messages"].([]any)
	if !ok || len(messages) != 2 {
		t.Fatalf("messages = %v, want the 2 stored messages", payload["messages"])
	}
}

func TestServeSessionReadRejectsTraversalAndMissing(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "chats")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatalf("mkdir chats: %v", err)
	}
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-real", Model: "m", CreatedAt: 1, UpdatedAt: 2,
		Messages: []ChatMessage{userTextMessage("x")},
	})
	// A transcript-shaped file one level above ChatDir must stay
	// unreachable: traversal ids are refused before they touch the disk
	if err := os.WriteFile(filepath.Join(root, "secret.json"), []byte(`{"version":1,"id":"secret","model":"s","createdAt":1,"updatedAt":2,"messages":[]}`), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	svc := &Service{ChatDir: dir}

	code, _ := getSessions(t, svc, "/admin/chat/sessions/chat-missing")
	if code != http.StatusNotFound {
		t.Fatalf("missing session status = %d, want 404", code)
	}
	for _, path := range []string{
		"/admin/chat/sessions/..%2Fsecret",
		"/admin/chat/sessions/%2E%2E%2Fsecret",
		"/admin/chat/sessions/chat-real/extra",
		"/admin/chat/sessions/-bad-start",
	} {
		code, payload := getSessions(t, svc, path)
		if code != http.StatusBadRequest {
			t.Fatalf("GET %s status = %d, want 400 (payload %v)", path, code, payload)
		}
	}
}
