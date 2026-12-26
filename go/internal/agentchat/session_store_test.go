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
	rec, err := readChatSessionFile(filepath.Join(chatsDir, id+chatSessionFileExt))
	if err != nil {
		t.Fatalf("read session file: %v", err)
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
	info, err := os.Stat(filepath.Join(chatsDir, sessionID+chatSessionFileExt))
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

// TestChatSessionJSONLPiAgentMessageShape pins the on-disk pi AgentMessage
// shape line by line (user string content, assistant thinking/toolCall with
// usage, tool results as separate toolResult entries) and that reading the
// file back merges each toolResult into its tool-call part again
func TestChatSessionJSONLPiAgentMessageShape(t *testing.T) {
	rec := chatSessionRecord{
		Version: 1, ID: "chat-pi-shape", Title: "Pi Shape", Model: "m-pi", Cwd: "/tmp/work",
		CreatedAt: 1700000000000, UpdatedAt: 1700000001000,
		Messages: []ChatMessage{
			userTextMessage("hello pi"),
			{Role: "assistant", Content: []ChatPart{
				{Type: "reasoning", Text: "thinking hard"},
				{Type: "tool-call", ToolCallID: "call_1", ToolName: "web_search", Args: json.RawMessage(`{"query":"alpha"}`), Result: json.RawMessage(`"search-result"`)},
				{Type: "tool-call", ToolCallID: "call_2", ToolName: "read", Args: json.RawMessage(`{"path":"x"}`), Result: json.RawMessage(`{"ok":true}`), IsError: true},
				{Type: "tool-call", ToolCallID: "call_3", ToolName: "pending", Args: json.RawMessage(`{}`)},
				{Type: "text", Text: "answer"},
			}},
			{Role: "tool", Content: []ChatPart{{Type: "tool-result", ToolCallID: "call_9", ToolName: "orphan", Text: "orphan result", IsError: true}}},
		},
	}
	raw, err := marshalChatSessionJSONL(rec)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	// header + model_change + session_info + user + assistant + 2 toolResults + orphan toolResult
	if len(lines) != 8 {
		t.Fatalf("jsonl lines = %d, want 8:\n%s", len(lines), raw)
	}
	decode := func(line string) map[string]any {
		t.Helper()
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("line %q: %v", line, err)
		}
		return m
	}
	messageOf := func(line string) map[string]any {
		m := decode(line)
		if m["type"] != "message" {
			t.Fatalf("entry type = %v, want message in %s", m["type"], line)
		}
		msg, ok := m["message"].(map[string]any)
		if !ok {
			t.Fatalf("entry has no message object: %s", line)
		}
		return msg
	}

	header := decode(lines[0])
	if header["type"] != "session" || header["version"] != float64(3) || header["id"] != "chat-pi-shape" || header["cwd"] != "/tmp/work" {
		t.Fatalf("header = %v, want pi session v3", header)
	}
	modelChange := decode(lines[1])
	if modelChange["type"] != "model_change" || modelChange["provider"] != "agentfacade" || modelChange["modelId"] != "m-pi" {
		t.Fatalf("model_change = %v, want provider agentfacade modelId m-pi", modelChange)
	}
	sessionInfo := decode(lines[2])
	if sessionInfo["type"] != "session_info" || sessionInfo["name"] != "Pi Shape" {
		t.Fatalf("session_info = %v, want name Pi Shape", sessionInfo)
	}

	user := messageOf(lines[3])
	if user["role"] != "user" || user["content"] != "hello pi" {
		t.Fatalf("user message = %v, want role user with bare string content", user)
	}
	if user["timestamp"] != float64(1700000001000) {
		t.Fatalf("user timestamp = %v, want numeric epoch millis 1700000001000", user["timestamp"])
	}

	assistant := messageOf(lines[4])
	if assistant["role"] != "assistant" || assistant["stopReason"] != "stop" {
		t.Fatalf("assistant header = %v, want stopReason stop", assistant)
	}
	if assistant["api"] == nil || assistant["api"] == "" || assistant["provider"] != "agentfacade" || assistant["model"] != "m-pi" {
		t.Fatalf("assistant api/provider/model = %v/%v/%v, want non-empty api, agentfacade, m-pi", assistant["api"], assistant["provider"], assistant["model"])
	}
	usage, ok := assistant["usage"].(map[string]any)
	if !ok {
		t.Fatalf("assistant usage missing: %v", assistant)
	}
	for _, key := range []string{"input", "output", "cacheRead", "cacheWrite", "totalTokens"} {
		if _, present := usage[key]; !present {
			t.Fatalf("usage = %v, want key %s", usage, key)
		}
	}
	cost, _ := usage["cost"].(map[string]any)
	for _, key := range []string{"input", "output", "cacheRead", "cacheWrite", "total"} {
		if _, present := cost[key]; !present {
			t.Fatalf("usage.cost = %v, want key %s", cost, key)
		}
	}
	if assistant["timestamp"] != float64(1700000001000) {
		t.Fatalf("assistant timestamp = %v, want numeric 1700000001000", assistant["timestamp"])
	}
	content, ok := assistant["content"].([]any)
	if !ok || len(content) != 5 {
		t.Fatalf("assistant content = %v, want 5 pi parts", assistant["content"])
	}
	part0 := content[0].(map[string]any)
	if part0["type"] != "thinking" || part0["thinking"] != "thinking hard" {
		t.Fatalf("reasoning part = %v, want pi thinking part", part0)
	}
	for idx, tc := range content[1:4] {
		call := tc.(map[string]any)
		if call["type"] != "toolCall" || call["id"] == nil || call["name"] == nil {
			t.Fatalf("tool part %d = %v, want pi toolCall with id/name", idx, call)
		}
		if _, isObj := call["arguments"].(map[string]any); !isObj {
			t.Fatalf("tool part %d arguments = %v, want JSON object", idx, call["arguments"])
		}
		if _, nested := call["result"]; nested {
			t.Fatalf("tool part %d carries a nested result, pi stores it as its own entry: %v", idx, call)
		}
	}
	firstCall := content[1].(map[string]any)
	if firstCall["id"] != "call_1" || firstCall["name"] != "web_search" || firstCall["arguments"].(map[string]any)["query"] != "alpha" {
		t.Fatalf("first toolCall = %v, want call_1/web_search/alpha", firstCall)
	}
	if strings.Contains(lines[4], `"tool-call"`) || strings.Contains(lines[4], `"reasoning"`) || strings.Contains(lines[4], `"toolCallId"`) {
		t.Fatalf("assistant line still uses wire part names:\n%s", lines[4])
	}

	result1 := messageOf(lines[5])
	if result1["role"] != "toolResult" || result1["toolCallId"] != "call_1" || result1["toolName"] != "web_search" || result1["isError"] != false {
		t.Fatalf("toolResult 1 = %v, want call_1/web_search/not error", result1)
	}
	rc1 := result1["content"].([]any)
	if len(rc1) != 1 || rc1[0].(map[string]any)["type"] != "text" || rc1[0].(map[string]any)["text"] != "search-result" {
		t.Fatalf("toolResult 1 content = %v, want one text part search-result", result1["content"])
	}
	result2 := messageOf(lines[6])
	if result2["role"] != "toolResult" || result2["toolCallId"] != "call_2" || result2["isError"] != true {
		t.Fatalf("toolResult 2 = %v, want call_2 with isError true", result2)
	}
	rc2 := result2["content"].([]any)
	if !strings.Contains(rc2[0].(map[string]any)["text"].(string), `"ok":true`) {
		t.Fatalf("toolResult 2 text = %v, want the object result as text", result2["content"])
	}
	if strings.Contains(string(raw), "call_3") && messageOf(lines[7])["toolCallId"] == "call_3" {
		t.Fatalf("pending call_3 without a result must not grow a toolResult entry:\n%s", raw)
	}
	orphan := messageOf(lines[7])
	if orphan["role"] != "toolResult" || orphan["toolCallId"] != "call_9" {
		t.Fatalf("orphan entry = %v, want toolResult for call_9", orphan)
	}

	// Reading back merges results into their calls and keeps the orphan standalone
	back, _, _, err := parseChatSessionJSONL(raw)
	if err != nil {
		t.Fatalf("parse back: %v", err)
	}
	if back.Title != "Pi Shape" || back.Model != "m-pi" || back.Cwd != "/tmp/work" {
		t.Fatalf("round-trip header = %+v", back)
	}
	if len(back.Messages) != 3 {
		t.Fatalf("round-trip messages = %d, want user+assistant+orphan tool:\n%#v", len(back.Messages), back.Messages)
	}
	if back.Messages[0].Role != "user" || len(back.Messages[0].Content) != 1 || back.Messages[0].Content[0].Text != "hello pi" {
		t.Fatalf("round-trip user = %+v", back.Messages[0])
	}
	got := back.Messages[1]
	if got.Role != "assistant" || len(got.Content) != 5 {
		t.Fatalf("round-trip assistant = %+v, want 5 parts", got)
	}
	if got.Content[0].Type != "reasoning" || got.Content[0].Text != "thinking hard" {
		t.Fatalf("round-trip reasoning = %+v, want wire reasoning part", got.Content[0])
	}
	if got.Content[1].Type != "tool-call" || got.Content[1].ToolCallID != "call_1" || !strings.Contains(string(got.Content[1].Result), "search-result") || got.Content[1].IsError {
		t.Fatalf("round-trip call_1 = %+v, want merged result search-result", got.Content[1])
	}
	if got.Content[2].ToolCallID != "call_2" || !got.Content[2].IsError || !strings.Contains(string(got.Content[2].Result), `"ok":true`) {
		t.Fatalf("round-trip call_2 = %+v, want merged error result", got.Content[2])
	}
	if got.Content[3].ToolCallID != "call_3" || hasResult(got.Content[3].Result) {
		t.Fatalf("round-trip call_3 = %+v, want still without result", got.Content[3])
	}
	if got.Content[4].Type != "text" || got.Content[4].Text != "answer" {
		t.Fatalf("round-trip text = %+v", got.Content[4])
	}
	orphanBack := back.Messages[2]
	if orphanBack.Role != "tool" || len(orphanBack.Content) != 1 || orphanBack.Content[0].Type != "tool-result" || orphanBack.Content[0].ToolCallID != "call_9" || orphanBack.Content[0].Text != "orphan result" || !orphanBack.Content[0].IsError {
		t.Fatalf("round-trip orphan = %+v, want standalone tool-result part", orphanBack)
	}
}

// TestParsePiStyleJSONLFixture pins reading a hand-written pi transcript (no
// gateway entries beyond pi shapes): array user content with an image part,
// thinking/toolCall parts, a separate toolResult entry, and usage on the
// assistant message all come back as the wire ChatMessage shape and the
// image part (which the wire shape cannot carry) is dropped on read
func TestParsePiStyleJSONLFixture(t *testing.T) {
	fixture := strings.Join([]string{
		`{"type":"session","version":3,"id":"chat-pi-fixture","timestamp":"2023-11-14T22:13:20.000Z","cwd":"/work"}`,
		`{"type":"model_change","id":"e1","parentId":null,"timestamp":"2023-11-14T22:13:20.000Z","provider":"openai","modelId":"gpt-fixture"}`,
		`{"type":"message","id":"e2","parentId":"e1","timestamp":"2023-11-14T22:13:20.000Z","message":{"role":"user","content":[{"type":"text","text":"look at this"},{"type":"image","data":"QUJD","mimeType":"image/png"}],"timestamp":1700000000000}}`,
		`{"type":"message","id":"e3","parentId":"e2","timestamp":"2023-11-14T22:13:21.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"figuring"},{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"x"}}],"api":"openai-completions","provider":"openai","model":"gpt-fixture","usage":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"toolUse","timestamp":1700000001000}}`,
		`{"type":"message","id":"e4","parentId":"e3","timestamp":"2023-11-14T22:13:22.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"file-body"}],"isError":false,"timestamp":1700000002000}}`,
		`{"type":"message","id":"e5","parentId":"e4","timestamp":"2023-11-14T22:13:23.000Z","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"api":"openai-completions","provider":"openai","model":"gpt-fixture","usage":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1700000003000}}`,
		`{"type":"session_info","id":"e6","parentId":"e5","timestamp":"2023-11-14T22:13:23.000Z","name":"Fixture Title"}`,
	}, "\n") + "\n"

	rec, leaf, count, err := parseChatSessionJSONL([]byte(fixture))
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if leaf != "e6" || count != 6 {
		t.Fatalf("leaf/count = %q/%d, want e6/6", leaf, count)
	}
	if rec.ID != "chat-pi-fixture" || rec.Model != "gpt-fixture" || rec.Title != "Fixture Title" || rec.Cwd != "/work" {
		t.Fatalf("fixture header = %+v, want gpt-fixture/Fixture Title", rec)
	}
	if rec.CreatedAt != 1700000000000 || rec.UpdatedAt != 1700000003000 {
		t.Fatalf("fixture times = %d/%d, want message timestamps honored", rec.CreatedAt, rec.UpdatedAt)
	}
	if len(rec.Messages) != 3 {
		t.Fatalf("fixture messages = %d, want user+assistant+assistant (toolResult merged): %#v", len(rec.Messages), rec.Messages)
	}
	user := rec.Messages[0]
	if user.Role != "user" || len(user.Content) != 1 || user.Content[0].Type != "text" || user.Content[0].Text != "look at this" {
		t.Fatalf("fixture user = %+v, want leading text part", user)
	}
	// the wire shape has no image field, so the pi image part is dropped on
	// read instead of leaking a part replay validation would reject
	assistant := rec.Messages[1]
	if len(assistant.Content) != 2 || assistant.Content[0].Type != "reasoning" || assistant.Content[0].Text != "figuring" {
		t.Fatalf("fixture assistant thinking = %+v, want reasoning part from pi thinking", assistant)
	}
	call := assistant.Content[1]
	if call.Type != "tool-call" || call.ToolCallID != "c1" || call.ToolName != "read" || !strings.Contains(string(call.Args), `"path":"x"`) {
		t.Fatalf("fixture toolCall = %+v, want wire tool-call with arguments", call)
	}
	if !strings.Contains(string(call.Result), "file-body") || call.IsError {
		t.Fatalf("fixture merged result = %+v, want file-body merged onto the call", call)
	}
	if rec.Messages[2].Role != "assistant" || rec.Messages[2].Content[0].Text != "done" {
		t.Fatalf("fixture final assistant = %+v", rec.Messages[2])
	}

	// Re-writing the parsed record keeps the merge stable
	rewritten, err := marshalChatSessionJSONL(rec)
	if err != nil {
		t.Fatalf("rewrite fixture record: %v", err)
	}
	if strings.Contains(string(rewritten), "QUJD") {
		t.Fatalf("rewritten jsonl kept the unrepresentable image part:\n%s", rewritten)
	}
	again, _, _, err := parseChatSessionJSONL(rewritten)
	if err != nil {
		t.Fatalf("reparse rewritten: %v", err)
	}
	if len(again.Messages) != 3 || !strings.Contains(string(again.Messages[1].Content[1].Result), "file-body") {
		t.Fatalf("rewritten round-trip = %#v, want merge stable", again.Messages)
	}
	if len(again.Messages[0].Content) != 1 || again.Messages[0].Content[0].Text != "look at this" {
		t.Fatalf("rewritten user = %+v, want only the text part", again.Messages[0])
	}
}
