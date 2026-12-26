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
	raw, err := marshalChatSessionJSONL(rec)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, rec.ID+chatSessionFileExt), raw, 0o600); err != nil {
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
	if err := os.WriteFile(filepath.Join(dir, "chat-broken.jsonl"), []byte("{not json"), 0o600); err != nil {
		t.Fatalf("write broken: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.jsonl"), []byte(`{"id":"notes"}`), 0o600); err != nil {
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
	if err := os.WriteFile(filepath.Join(root, "secret.jsonl"), []byte(`{"version":1,"id":"secret","model":"s","createdAt":1,"updatedAt":2,"messages":[]}`), 0o600); err != nil {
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

func postSessionsJSON(t *testing.T, svc *Service, method, path, body string) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(svc.SessionsHandler())
	t.Cleanup(srv.Close)
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, path, err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode %s %s: %v", method, path, err)
	}
	return resp.StatusCode, payload
}

// TestServeSessionRenamePersistsTitleOverDerived pins: a rename is stored as
// a session_info entry, wins over the derived first-user-text title in list
// and read, survives the next save rewrite, and bad input never changes it
func TestServeSessionRenamePersistsTitleOverDerived(t *testing.T) {
	dir := t.TempDir()
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-rename-me", Model: "m1", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{userTextMessage("original topic")},
	})
	svc := &Service{ChatDir: dir}

	code, payload := postSessionsJSON(t, svc, http.MethodPost, "/admin/chat/sessions/chat-rename-me/rename", `{"title":"  My Title  "}`)
	if code != http.StatusOK {
		t.Fatalf("rename status = %d, want 200 (payload %v)", code, payload)
	}
	if payload["ok"] != true || payload["id"] != "chat-rename-me" || payload["title"] != "My Title" {
		t.Fatalf("rename payload = %v, want ok/id/trimmed title", payload)
	}

	// On disk the rename is a pi session_info entry, header stays pi v3
	raw, err := os.ReadFile(filepath.Join(dir, "chat-rename-me.jsonl"))
	if err != nil {
		t.Fatalf("read renamed file: %v", err)
	}
	if !strings.Contains(string(raw), `"type":"session"`) || !strings.Contains(string(raw), `"version":3`) {
		t.Fatalf("file header is not pi session v3:\n%s", raw)
	}
	if !strings.Contains(string(raw), `"type":"session_info"`) || !strings.Contains(string(raw), `"name":"My Title"`) {
		t.Fatalf("file has no session_info name entry:\n%s", raw)
	}

	// List and read prefer the persisted title over the first user text
	code, listPayload := getSessions(t, svc, "/admin/chat/sessions")
	if code != http.StatusOK {
		t.Fatalf("list status = %d", code)
	}
	listRaw, _ := json.Marshal(listPayload)
	if !strings.Contains(string(listRaw), `"title":"My Title"`) || strings.Contains(string(listRaw), "original topic") {
		t.Fatalf("list = %s, want persisted title My Title only", listRaw)
	}
	code, readPayload := getSessions(t, svc, "/admin/chat/sessions/chat-rename-me")
	if code != http.StatusOK || readPayload["title"] != "My Title" {
		t.Fatalf("read status = %d payload = %v, want title My Title", code, readPayload)
	}

	// A later chat save rewrites the file but must keep the persisted title
	svc.saveChatSession("chat-rename-me", "m1", []ChatMessage{userTextMessage("original topic"), userTextMessage("more")})
	code, readPayload = getSessions(t, svc, "/admin/chat/sessions/chat-rename-me")
	if code != http.StatusOK || readPayload["title"] != "My Title" {
		t.Fatalf("read after resave status = %d payload = %v, want title preserved", code, readPayload)
	}

	// Rejections: empty/whitespace/too-long titles, wrong method, missing, traversal
	for _, tc := range []struct {
		method, path, body string
		want               int
	}{
		{http.MethodPost, "/admin/chat/sessions/chat-rename-me/rename", `{"title":"   "}`, http.StatusBadRequest},
		{http.MethodPost, "/admin/chat/sessions/chat-rename-me/rename", `{"title":""}`, http.StatusBadRequest},
		{http.MethodPost, "/admin/chat/sessions/chat-rename-me/rename", `{"title":"` + strings.Repeat("x", 81) + `"}`, http.StatusBadRequest},
		{http.MethodPost, "/admin/chat/sessions/chat-rename-me/rename", `not json`, http.StatusBadRequest},
		{http.MethodGet, "/admin/chat/sessions/chat-rename-me/rename", ``, http.StatusMethodNotAllowed},
		{http.MethodPost, "/admin/chat/sessions/chat-absent/rename", `{"title":"x"}`, http.StatusNotFound},
		{http.MethodPost, "/admin/chat/sessions/..%2Fsecret/rename", `{"title":"x"}`, http.StatusBadRequest},
	} {
		code, payload = postSessionsJSON(t, svc, tc.method, tc.path, tc.body)
		if code != tc.want {
			t.Fatalf("%s %s status = %d, want %d (payload %v)", tc.method, tc.path, code, tc.want, payload)
		}
	}
	code, readPayload = getSessions(t, svc, "/admin/chat/sessions/chat-rename-me")
	if code != http.StatusOK || readPayload["title"] != "My Title" {
		t.Fatalf("title changed by rejected renames: status = %d payload = %v", code, readPayload)
	}
}

// TestChatSessionJSONLFormatAndCorruptLineSkip pins the pi file shape
// (header, model_change, chained message entries), that list skips a
// corrupt line and ignores legacy .json files entirely
func TestChatSessionJSONLFormatAndCorruptLineSkip(t *testing.T) {
	dir := t.TempDir()
	svc := &Service{ChatDir: dir}
	svc.saveChatSession("chat-fmt", "m-fmt", []ChatMessage{
		userTextMessage("hello pi"),
		{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "hi"}}},
	})
	raw, err := os.ReadFile(filepath.Join(dir, "chat-fmt.jsonl"))
	if err != nil {
		t.Fatalf("read jsonl: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 4 {
		t.Fatalf("jsonl lines = %d, want header+model_change+2 messages:\n%s", len(lines), raw)
	}
	var header piSessionHeader
	if err := json.Unmarshal([]byte(lines[0]), &header); err != nil {
		t.Fatalf("header decode: %v", err)
	}
	if header.Type != "session" || header.Version != 3 || header.ID != "chat-fmt" || header.Timestamp == "" || header.Cwd == "" {
		t.Fatalf("header = %+v, want pi session v3 with id/timestamp/cwd", header)
	}
	entries := make([]piSessionEntry, 0, 3)
	for _, line := range lines[1:] {
		var e piSessionEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatalf("entry decode %q: %v", line, err)
		}
		entries = append(entries, e)
	}
	if entries[0].Type != "model_change" || entries[0].ModelID != "m-fmt" || entries[0].ParentID != nil {
		t.Fatalf("model_change entry = %+v", entries[0])
	}
	if entries[1].Type != "message" || entries[1].ParentID == nil || *entries[1].ParentID != entries[0].ID {
		t.Fatalf("first message parent chain = %+v after %+v", entries[1], entries[0])
	}
	if entries[2].Type != "message" || entries[2].ParentID == nil || *entries[2].ParentID != entries[1].ID {
		t.Fatalf("second message parent chain = %+v after %+v", entries[2], entries[1])
	}
	if _, err := os.Stat(filepath.Join(dir, "chat-fmt.json")); !os.IsNotExist(err) {
		t.Fatalf("legacy .json file exists alongside jsonl (stat err = %v)", err)
	}

	// A corrupt line between valid entries is skipped, the session still lists
	corrupted := lines[0] + "\n{broken line\n" + strings.Join(lines[1:], "\n") + "\n"
	if err := os.WriteFile(filepath.Join(dir, "chat-fmt.jsonl"), []byte(corrupted), 0o600); err != nil {
		t.Fatalf("rewrite corrupted: %v", err)
	}
	// A legacy .json transcript is not history: never listed
	if err := os.WriteFile(filepath.Join(dir, "chat-legacy.json"), []byte(`{"version":1,"id":"chat-legacy","model":"m","createdAt":1,"updatedAt":999999,"messages":[]}`), 0o600); err != nil {
		t.Fatalf("write legacy: %v", err)
	}
	code, payload := getSessions(t, svc, "/admin/chat/sessions")
	if code != http.StatusOK {
		t.Fatalf("list status = %d", code)
	}
	rawList, _ := json.Marshal(payload)
	if !strings.Contains(string(rawList), "chat-fmt") || strings.Contains(string(rawList), "chat-legacy") {
		t.Fatalf("list = %s, want chat-fmt listed and legacy .json ignored", rawList)
	}
	code, readPayload := getSessions(t, svc, "/admin/chat/sessions/chat-fmt")
	if code != http.StatusOK {
		t.Fatalf("read corrupted-line session status = %d", code)
	}
	if code, _ := getSessions(t, svc, "/admin/chat/sessions/chat-legacy"); code != http.StatusNotFound {
		t.Fatalf("legacy .json read status = %d, want 404", code)
	}
	msgs, _ := readPayload["messages"].([]any)
	if len(msgs) != 2 || readPayload["model"] != "m-fmt" {
		t.Fatalf("read payload = %v, want 2 messages model m-fmt", readPayload)
	}
}
