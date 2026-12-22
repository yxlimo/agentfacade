package agentchat

// session_store_review_test.go pins the be-review findings on chat session
// storage: rename/save interleaving must not lose a title, tool results must
// merge losslessly (Result wins over stale Text, empty-id results must not
// split a message, a duplicate result must not overwrite the first), and
// lossy read-back (unsupported parts, legacy .json transcripts) must be
// visible in the logs instead of silent.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// renameViaSessionsHandler drives the real rename route without t.Fatal so it
// is safe to call from a goroutine in the race test
func renameViaSessionsHandler(svc *Service, id, title string) int {
	body, _ := json.Marshal(map[string]string{"title": title})
	req := httptest.NewRequest(http.MethodPost, "/admin/chat/sessions/"+id+"/rename", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	svc.ServeSessions(rec, req)
	return rec.Code
}

// TestSaveRenameRaceKeepsTitle interleaves a save rewrite with a rename append
// on the same session many times: whichever lands second, the renamed title
// must survive on disk. Before the per-session lock existed, a save that read
// the prior file before the rename appended could overwrite the title.
func TestSaveRenameRaceKeepsTitle(t *testing.T) {
	dir := t.TempDir()
	svc := &Service{ChatDir: dir}
	bigHistory := make([]ChatMessage, 0, 900)
	for i := 0; i < 900; i++ {
		bigHistory = append(bigHistory, userTextMessage(fmt.Sprintf("filler turn %d %s", i, strings.Repeat("x", 120))))
	}
	losses := 0
	for round := 0; round < 25; round++ {
		id := fmt.Sprintf("chat-race-%d", round)
		writeSessionFile(t, dir, chatSessionRecord{
			Version: 1, ID: id, Model: "m-race", CreatedAt: 100, UpdatedAt: 200,
			Messages: []ChatMessage{userTextMessage("race topic")},
		})
		start := make(chan struct{})
		var wg sync.WaitGroup
		codes := make([]int, 2)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			codes[0] = renameViaSessionsHandler(svc, id, "Race Title")
		}()
		go func() {
			defer wg.Done()
			<-start
			svc.saveChatSession(id, "m-race", bigHistory)
			codes[1] = http.StatusOK
		}()
		close(start)
		wg.Wait()
		if codes[0] != http.StatusOK {
			t.Fatalf("round %d rename status = %d, want 200", round, codes[0])
		}
		rec := readSessionFile(t, dir, id)
		if rec.Title != "Race Title" {
			losses++
			t.Errorf("round %d title = %q, want Race Title (rename lost to concurrent save)", round, rec.Title)
		}
	}
	if losses > 0 {
		t.Fatalf("%d/25 rounds lost the renamed title to a concurrent save", losses)
	}
}

// TestToolCallResultWinsOverStaleText pins S2a: when a tool-call part carries
// both Text and a structured Result, the Result is what lands on disk as the
// tool result, and reading back keeps the real result instead of the stale
// display text
func TestToolCallResultWinsOverStaleText(t *testing.T) {
	rec := chatSessionRecord{
		Version: 1, ID: "chat-result-wins", Model: "m", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{
			userTextMessage("hi"),
			{Role: "assistant", Content: []ChatPart{
				{Type: "tool-call", ToolCallID: "call_1", ToolName: "web_search", Args: json.RawMessage(`{"q":"a"}`), Text: "stale-display", Result: json.RawMessage(`"real-result"`)},
			}},
			{Role: "tool", Content: []ChatPart{
				{Type: "tool-result", ToolCallID: "call_9", ToolName: "orphan", Text: "stale-orphan", Result: json.RawMessage(`"real-orphan"`)},
			}},
		},
	}
	raw, err := marshalChatSessionJSONL(rec)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(raw), "stale-display") || strings.Contains(string(raw), "stale-orphan") {
		t.Fatalf("on-disk tool results kept the stale Text over the real Result:\n%s", raw)
	}
	back, _, _, err := parseChatSessionJSONL(raw)
	if err != nil {
		t.Fatalf("parse back: %v", err)
	}
	if len(back.Messages) != 3 {
		t.Fatalf("round-trip messages = %d, want user+assistant+orphan tool: %#v", len(back.Messages), back.Messages)
	}
	call := back.Messages[1].Content[0]
	if !strings.Contains(string(call.Result), "real-result") {
		t.Fatalf("tool-call result = %s, want the structured Result to win over Text", call.Result)
	}
	orphan := back.Messages[2].Content[0]
	if !strings.Contains(string(orphan.Result), "real-orphan") || strings.Contains(orphan.Text, "stale-orphan") {
		t.Fatalf("orphan tool result = %+v, want Result real-orphan and no stale Text", orphan)
	}
}

// TestEmptyToolCallIDResultRoundTripKeepsStructure pins S2b: a tool-call with
// an empty id that carries a result must read back as the same assistant
// message with the result attached, not split into an extra standalone tool
// message
func TestEmptyToolCallIDResultRoundTripKeepsStructure(t *testing.T) {
	rec := chatSessionRecord{
		Version: 1, ID: "chat-empty-id", Model: "m", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{
			userTextMessage("hi"),
			{Role: "assistant", Content: []ChatPart{
				{Type: "tool-call", ToolName: "mystery", Args: json.RawMessage(`{}`), Result: json.RawMessage(`"empty-id-result"`), IsError: true},
				{Type: "text", Text: "after"},
			}},
		},
	}
	raw, err := marshalChatSessionJSONL(rec)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	back, _, _, err := parseChatSessionJSONL(raw)
	if err != nil {
		t.Fatalf("parse back: %v", err)
	}
	if len(back.Messages) != 2 {
		t.Fatalf("round-trip messages = %d, want 2 (empty-id result must not split): %#v", len(back.Messages), back.Messages)
	}
	call := back.Messages[1].Content[0]
	if call.Type != "tool-call" || !strings.Contains(string(call.Result), "empty-id-result") || !call.IsError {
		t.Fatalf("empty-id call = %+v, want tool-call carrying its result and isError", call)
	}
	if len(back.Messages[1].Content) != 2 || back.Messages[1].Content[1].Text != "after" {
		t.Fatalf("assistant parts = %+v, want call plus following text", back.Messages[1].Content)
	}
	// A second round-trip stays stable
	raw2, err := marshalChatSessionJSONL(back)
	if err != nil {
		t.Fatalf("re-marshal: %v", err)
	}
	again, _, _, err := parseChatSessionJSONL(raw2)
	if err != nil {
		t.Fatalf("reparse: %v", err)
	}
	if len(again.Messages) != 2 || !strings.Contains(string(again.Messages[1].Content[0].Result), "empty-id-result") {
		t.Fatalf("second round-trip = %#v, want same 2 messages with the result attached", again.Messages)
	}

	// An empty-id tool-result part inside an assistant turn keeps its place
	// in that turn instead of becoming a separate message
	direct := chatSessionRecord{
		Version: 1, ID: "chat-empty-id-direct", Model: "m", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{
			userTextMessage("hi"),
			{Role: "assistant", Content: []ChatPart{
				{Type: "tool-result", ToolName: "mystery", Text: "display", Result: json.RawMessage(`"direct-result"`)},
			}},
		},
	}
	raw3, err := marshalChatSessionJSONL(direct)
	if err != nil {
		t.Fatalf("marshal direct: %v", err)
	}
	back3, _, _, err := parseChatSessionJSONL(raw3)
	if err != nil {
		t.Fatalf("parse direct back: %v", err)
	}
	if len(back3.Messages) != 2 {
		t.Fatalf("direct round-trip messages = %d, want 2: %#v", len(back3.Messages), back3.Messages)
	}
	part := back3.Messages[1].Content[0]
	if part.Type != "tool-result" || !strings.Contains(string(part.Result), "direct-result") {
		t.Fatalf("direct empty-id part = %+v, want tool-result part in the assistant turn carrying its result", part)
	}
}

// TestDuplicateToolResultKeepsFirst pins S2c: when a pi transcript carries two
// toolResult entries for the same call id, the first result stays attached to
// the call and the duplicate is dropped instead of overwriting it
func TestDuplicateToolResultKeepsFirst(t *testing.T) {
	fixture := strings.Join([]string{
		`{"type":"session","version":3,"id":"chat-dup","timestamp":"2023-11-14T22:13:20.000Z","cwd":"/work"}`,
		`{"type":"message","id":"e1","parentId":null,"timestamp":"2023-11-14T22:13:21.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"x"}}],"api":"openai-completions","provider":"openai","model":"m","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"toolUse","timestamp":1700000001000}}`,
		`{"type":"message","id":"e2","parentId":"e1","timestamp":"2023-11-14T22:13:22.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"first-result"}],"isError":false,"timestamp":1700000002000}}`,
		`{"type":"message","id":"e3","parentId":"e2","timestamp":"2023-11-14T22:13:23.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"second-result"}],"isError":true,"timestamp":1700000003000}}`,
	}, "\n") + "\n"
	rec, _, _, err := parseChatSessionJSONL([]byte(fixture))
	if err != nil {
		t.Fatalf("parse duplicate fixture: %v", err)
	}
	if len(rec.Messages) != 1 {
		t.Fatalf("messages = %d, want 1 assistant turn (duplicate must not become a standalone message): %#v", len(rec.Messages), rec.Messages)
	}
	call := rec.Messages[0].Content[0]
	if !strings.Contains(string(call.Result), "first-result") || strings.Contains(string(call.Result), "second-result") {
		t.Fatalf("merged result = %s, want the first result kept and the duplicate dropped", call.Result)
	}
	if call.IsError {
		t.Fatalf("call isError = true, want the first result's not-error state kept")
	}
	// The dropped duplicate is also visible in the logs when the caller
	// passes a parse log, as the panel-facing read paths do
	logger, buf := newTestLogger()
	svc := &Service{Logger: logger}
	if _, _, _, err := parseChatSessionJSONLWithLog([]byte(fixture), svc.sessionParseLog()); err != nil {
		t.Fatalf("parse with log: %v", err)
	}
	if logged := buf.String(); !strings.Contains(logged, "duplicate") || !strings.Contains(logged, "toolCallId=c1") {
		t.Fatalf("duplicate warning log = %q, want one warning naming the dropped duplicate for c1", logged)
	}
}

// TestReadWarnsOnUnsupportedParts pins S3: parts the wire shape cannot carry
// (image, audio) are still dropped on read, but the read now logs one warning
// per unsupported part type instead of discarding them silently
func TestReadWarnsOnUnsupportedParts(t *testing.T) {
	dir := t.TempDir()
	fixture := strings.Join([]string{
		`{"type":"session","version":3,"id":"chat-media","timestamp":"2023-11-14T22:13:20.000Z","cwd":"/work"}`,
		`{"type":"message","id":"e1","parentId":null,"timestamp":"2023-11-14T22:13:21.000Z","message":{"role":"user","content":[{"type":"text","text":"look"},{"type":"image","data":"QUJD","mimeType":"image/png"},{"type":"image","data":"REVG","mimeType":"image/png"},{"type":"audio","data":"R0hJ"}],"timestamp":1700000001000}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(dir, "chat-media.jsonl"), []byte(fixture), 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	logger, buf := newTestLogger()
	svc := &Service{ChatDir: dir, Logger: logger}
	code, payload := getSessions(t, svc, "/admin/chat/sessions/chat-media")
	if code != http.StatusOK {
		t.Fatalf("read status = %d, want 200 (payload %v)", code, payload)
	}
	messages, _ := payload["messages"].([]any)
	if len(messages) != 1 {
		t.Fatalf("messages = %v, want the single user turn", payload["messages"])
	}
	content, _ := messages[0].(map[string]any)["content"].([]any)
	if len(content) != 1 {
		t.Fatalf("content = %v, want only the text part served (unsupported parts stay dropped)", content)
	}
	logged := buf.String()
	if !strings.Contains(logged, "partType=image") {
		t.Fatalf("read log = %q, want one warning naming the dropped image part type", logged)
	}
	if !strings.Contains(logged, "partType=audio") {
		t.Fatalf("read log = %q, want one warning naming the dropped audio part type", logged)
	}
	if n := strings.Count(logged, "partType=image"); n != 1 {
		t.Fatalf("image warnings = %d, want exactly 1 per part type per read (log %q)", n, logged)
	}
}

// TestListWarnsOnceAboutLegacyJSONFiles pins S4: legacy chat-*.json files are
// never listed, migrated or deleted, but discovering them logs one warning
// carrying their count, and only once per service even though the panel (and
// the cache-keep scheduler) list repeatedly
func TestListWarnsOnceAboutLegacyJSONFiles(t *testing.T) {
	dir := t.TempDir()
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: "chat-live", Model: "m", CreatedAt: 100, UpdatedAt: 200,
		Messages: []ChatMessage{userTextMessage("live")},
	})
	legacy := []string{"chat-old-one.json", "chat-old-two.json"}
	for _, name := range legacy {
		body := `{"version":1,"id":"` + strings.TrimSuffix(name, ".json") + `","model":"m","createdAt":1,"updatedAt":300,"messages":[]}`
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatalf("write legacy %s: %v", name, err)
		}
	}
	logger, buf := newTestLogger()
	svc := &Service{ChatDir: dir, Logger: logger}
	for call := 0; call < 2; call++ {
		sessions, err := svc.listActiveChatSessions()
		if err != nil {
			t.Fatalf("list call %d: %v", call, err)
		}
		if len(sessions) != 1 || sessions[0].ID != "chat-live" {
			t.Fatalf("list call %d sessions = %+v, want only chat-live (legacy files stay unlisted)", call, sessions)
		}
	}
	for _, name := range legacy {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("legacy file %s was touched: %v", name, err)
		}
	}
	logged := buf.String()
	if n := strings.Count(logged, "legacy"); n != 1 {
		t.Fatalf("legacy warnings across 2 lists = %d, want exactly 1 (log %q)", n, logged)
	}
	if !strings.Contains(logged, "count=2") {
		t.Fatalf("legacy warning = %q, want it to carry count=2", logged)
	}
}

// TestSessionMutationsSerializeOnHeldLock pins S1 deterministically for all
// three mutators: while the per-session lock is held, rename and close (over
// HTTP) and save must block; once released they complete and take effect
func TestSessionMutationsSerializeOnHeldLock(t *testing.T) {
	t.Run("rename", func(t *testing.T) {
		dir := t.TempDir()
		svc := &Service{ChatDir: dir}
		writeSessionFile(t, dir, chatSessionRecord{
			Version: 1, ID: "chat-lock-rename", Model: "m", CreatedAt: 100, UpdatedAt: 200,
			Messages: []ChatMessage{userTextMessage("topic")},
		})
		unlock := svc.lockChatSession("chat-lock-rename")
		done := make(chan int, 1)
		go func() { done <- renameViaSessionsHandler(svc, "chat-lock-rename", "Held Title") }()
		select {
		case code := <-done:
			unlock()
			t.Fatalf("rename completed with %d while the session lock was held", code)
		case <-time.After(200 * time.Millisecond):
		}
		unlock()
		if code := <-done; code != http.StatusOK {
			t.Fatalf("rename after unlock status = %d, want 200", code)
		}
		if rec := readSessionFile(t, dir, "chat-lock-rename"); rec.Title != "Held Title" {
			t.Fatalf("title after serialized rename = %q, want Held Title", rec.Title)
		}
	})
	t.Run("save", func(t *testing.T) {
		dir := t.TempDir()
		svc := &Service{ChatDir: dir}
		unlock := svc.lockChatSession("chat-lock-save")
		done := make(chan struct{})
		go func() {
			defer close(done)
			svc.saveChatSession("chat-lock-save", "m", []ChatMessage{userTextMessage("saved after lock")})
		}()
		select {
		case <-done:
			unlock()
			t.Fatalf("save completed while the session lock was held")
		case <-time.After(200 * time.Millisecond):
		}
		unlock()
		<-done
		rec := readSessionFile(t, dir, "chat-lock-save")
		if len(rec.Messages) != 1 || rec.Messages[0].Content[0].Text != "saved after lock" {
			t.Fatalf("saved record = %+v, want the save that waited on the lock to land", rec)
		}
	})
	t.Run("close", func(t *testing.T) {
		dir := t.TempDir()
		svc := &Service{ChatDir: dir}
		writeSessionFile(t, dir, chatSessionRecord{
			Version: 1, ID: "chat-lock-close", Model: "m", CreatedAt: 100, UpdatedAt: 200,
			Messages: []ChatMessage{userTextMessage("close me")},
		})
		unlock := svc.lockChatSession("chat-lock-close")
		done := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, "/admin/chat/sessions/chat-lock-close/close", nil)
			rec := httptest.NewRecorder()
			svc.ServeSessions(rec, req)
			done <- rec.Code
		}()
		select {
		case code := <-done:
			unlock()
			t.Fatalf("close completed with %d while the session lock was held", code)
		case <-time.After(200 * time.Millisecond):
		}
		unlock()
		if code := <-done; code != http.StatusOK {
			t.Fatalf("close after unlock status = %d, want 200", code)
		}
		if _, err := os.Stat(filepath.Join(dir, "chat-lock-close.jsonl")); !os.IsNotExist(err) {
			t.Fatalf("active file still present after serialized close: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, "archive", "chat-lock-close.jsonl")); err != nil {
			t.Fatalf("archived file missing after serialized close: %v", err)
		}
	})
}
