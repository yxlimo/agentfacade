package agentchat

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

func readSessionFile(t *testing.T, chatsDir, id string) chatSessionRecord {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(chatsDir, id+".json"))
	if err != nil {
		t.Fatalf("read session file: %v", err)
	}
	var rec chatSessionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("decode session file: %v", err)
	}
	return rec
}

func replySink(text string) func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
	return func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if err := sink(ir.Event{Kind: ir.KText, Text: text}); err != nil {
			return err
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
}
func TestChatSessionPersistsTranscriptAndUsesSessionHeader(t *testing.T) {
	chatsDir := filepath.Join(t.TempDir(), "chats")
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range append(toolCallEvent("call_1", "web_search", `{"query":"alpha"}`), ir.Event{Kind: ir.KStop, Stop: "tool_calls"}) {
				if err := sink(ev); err != nil {
					return err
				}
			}
			return nil
		}
		if err := sink(ir.Event{Kind: ir.KText, Text: "回答"}); err != nil {
			return err
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{},
		WebAccess: &fakeWeb{searchAvailable: true},
		ChatDir:   chatsDir,
	}
	const sessionID = "chat-persist-test"
	res := postChat(t, svc, map[string]any{
		"sessionId": sessionID,
		"model":     "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "查一下"}}},
		},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, body=%s", res.status, res.body)
	}
	if got := res.events[0].Data["sessionId"]; got != sessionID {
		t.Fatalf("start sessionId = %v, want %q", got, sessionID)
	}
	if got := model.headersOfCall(0).Get("agentfacade-session-id"); got != sessionID {
		t.Fatalf("agentfacade-session-id = %q, want %q", got, sessionID)
	}

	rec := readSessionFile(t, chatsDir, sessionID)
	if rec.ID != sessionID || rec.Model != "m" || rec.Version != chatSessionVersion {
		t.Fatalf("record header = %+v", rec)
	}
	if len(rec.Messages) != 2 {
		t.Fatalf("messages = %#v, want user + assistant", rec.Messages)
	}
	if rec.Messages[0].Role != "user" || rec.Messages[0].Content[0].Text != "查一下" {
		t.Fatalf("user turn = %+v", rec.Messages[0])
	}
	assistant := rec.Messages[1]
	if assistant.Role != "assistant" || len(assistant.Content) != 2 {
		t.Fatalf("assistant turn = %+v", assistant)
	}
	if assistant.Content[0].Type != "tool-call" || assistant.Content[0].ToolCallID != "call_1" ||
		!strings.Contains(string(assistant.Content[0].Result), "search-result") {
		t.Fatalf("tool card = %+v", assistant.Content[0])
	}
	if assistant.Content[1].Type != "text" || assistant.Content[1].Text != "回答" {
		t.Fatalf("text part = %+v", assistant.Content[1])
	}
	info, err := os.Stat(filepath.Join(chatsDir, sessionID+".json"))
	if err != nil {
		t.Fatalf("stat session file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("session file mode = %o, want 600", perm)
	}
	createdAt := rec.CreatedAt

	// A second turn in the same session rewrites the same file and keeps the
	// original creation timestamp.
	model.fn = replySink("ok")
	res = postChat(t, svc, map[string]any{
		"sessionId": sessionID,
		"model":     "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "查一下"}}},
			map[string]any{"role": "assistant", "content": []any{
				map[string]any{"type": "tool-call", "toolCallId": "call_1", "toolName": "web_search", "args": map[string]any{"query": "alpha"}, "result": "result:alpha"},
				map[string]any{"type": "text", "text": "回答"},
			}},
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "继续"}}},
		},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("second status = %d, body=%s", res.status, res.body)
	}
	rec = readSessionFile(t, chatsDir, sessionID)
	if len(rec.Messages) != 4 || rec.Messages[3].Content[0].Text != "ok" {
		t.Fatalf("updated messages = %#v", rec.Messages)
	}
	if rec.CreatedAt != createdAt {
		t.Fatalf("createdAt = %d, want preserved %d", rec.CreatedAt, createdAt)
	}
}

func TestChatSessionGeneratedIDAndHeader(t *testing.T) {
	chatsDir := filepath.Join(t.TempDir(), "chats")
	model := &fakeModel{fn: replySink("ok")}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: &fakeWeb{}, ChatDir: chatsDir}
	res := postChat(t, svc, map[string]any{
		"model": "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}},
		},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, body=%s", res.status, res.body)
	}
	id, _ := res.events[0].Data["sessionId"].(string)
	if !strings.HasPrefix(id, "chat-") || !validChatSessionID(id) {
		t.Fatalf("generated sessionId = %q", id)
	}
	if got := model.headersOfCall(0).Get("agentfacade-session-id"); got != id {
		t.Fatalf("header = %q, want %q", got, id)
	}
	rec := readSessionFile(t, chatsDir, id)
	if len(rec.Messages) != 2 {
		t.Fatalf("messages = %#v", rec.Messages)
	}
}

func TestChatSessionRejectsPathLikeID(t *testing.T) {
	chatsDir := filepath.Join(t.TempDir(), "chats")
	svc := &Service{Models: &fakeModel{fn: replySink("ok")}, Admin: &fakeAdmin{}, WebAccess: &fakeWeb{}, ChatDir: chatsDir}
	res := postChat(t, svc, map[string]any{
		"sessionId": "../escape",
		"model":     "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}},
		},
	}, nil)
	if res.status != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", res.status)
	}
	if _, err := os.Stat(chatsDir); !os.IsNotExist(err) {
		t.Fatalf("chats dir should not be created for invalid id: %v", err)
	}
}

func TestCompactPersistsReplacementThread(t *testing.T) {
	chatsDir := filepath.Join(t.TempDir(), "chats")
	msgs := []ChatMessage{
		ckFiller("user", 4000), ckFiller("assistant", 4000),
		ckFiller("user", 2000), ckFiller("assistant", 2000),
	}
	model := &fakeModel{fn: summaryTextSink("## Goal\nfinish", ir.Usage{Input: 10, Output: 2})}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{windows: map[string]int{"m": 4096}},
		OutputDir: t.TempDir(),
		ChatDir:   chatsDir,
	}
	const sessionID = "chat-compact-test"
	res := postCompact(t, svc, CompactRequest{SessionID: sessionID, Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d (%s)", res.status, res.body)
	}
	out := res.decode(t)
	if out.SessionID != sessionID {
		t.Fatalf("response sessionId = %q, want %q", out.SessionID, sessionID)
	}
	if got := model.headersOfCall(0).Get("agentfacade-session-id"); got != sessionID {
		t.Fatalf("summary call header = %q, want %q", got, sessionID)
	}
	rec := readSessionFile(t, chatsDir, sessionID)
	if len(rec.Messages) != len(out.Messages) {
		t.Fatalf("saved messages = %d, want %d", len(rec.Messages), len(out.Messages))
	}
	if rec.Messages[0].Content[0].Text != "## Goal\nfinish" {
		t.Fatalf("saved summary = %+v", rec.Messages[0])
	}
}
