package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

type compactHTTPResult struct {
	status int
	body   []byte
}

func (r compactHTTPResult) decode(t *testing.T) CompactResponse {
	t.Helper()
	var out CompactResponse
	if err := json.Unmarshal(r.body, &out); err != nil {
		t.Fatalf("response is not a CompactResponse: %v (%s)", err, r.body)
	}
	return out
}

func (r compactHTTPResult) errorBody(t *testing.T) (string, string) {
	t.Helper()
	var out struct {
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(r.body, &out); err != nil {
		t.Fatalf("error body is not the local JSON shape: %v (%s)", err, r.body)
	}
	return out.Error.Type, out.Error.Message
}

func postCompact(t *testing.T, svc *Service, payload any) compactHTTPResult {
	t.Helper()
	srv := httptest.NewServer(svc.CompactHandler())
	t.Cleanup(srv.Close)
	var body []byte
	switch v := payload.(type) {
	case []byte:
		body = v
	case string:
		body = []byte(v)
	default:
		body = jsonBody(t, payload)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/admin/chat/compact", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post compact: %v", err)
	}
	defer resp.Body.Close()
	read, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return compactHTTPResult{status: resp.StatusCode, body: read}
}

func compactService(t *testing.T, model ModelStreamer, admin Admin) *Service {
	t.Helper()
	logger, _ := newTestLogger()
	return &Service{
		Models:    model,
		Admin:     admin,
		OutputDir: t.TempDir(),
		Logger:    logger,
	}
}

// summaryTextSink answers one summary call with text and a usage report.
func summaryTextSink(text string, usage ir.Usage) func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
	return func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if err := sink(ir.Event{Kind: ir.KText, Text: text}); err != nil {
			return err
		}
		if (usage != ir.Usage{}) {
			if err := sink(ir.Event{Kind: ir.KUsage, Usage: usage}); err != nil {
				return err
			}
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
}

// TestCompactHTTPContract pins the shared JSON contract: messages[0] is a user
// turn carrying the summary text, the tail is the kept suffix verbatim, and the
// usage block uses the stream field names
func TestCompactHTTPContract(t *testing.T) {
	filler := func(role string, chars int) ChatMessage { return ckFiller(role, chars) }
	msgs := []ChatMessage{
		filler("user", 4000), filler("assistant", 4000),
		filler("user", 2000),
		{Role: "assistant", Content: []ChatPart{
			{Type: "text", Text: strings.Repeat("y", 2000)},
			ckToolCall("call_1", "read", `{"path":"go/a.go"}`),
			{Type: "tool-call", ToolCallID: "call_1", ToolName: "read", Result: json.RawMessage(`"line"`)},
		}},
	}
	model := &fakeModel{fn: summaryTextSink("## Goal\nfinish the compactor", ir.Usage{Input: 120, Output: 30})}
	admin := &fakeAdmin{windows: map[string]int{"m": 4096}}
	svc := compactService(t, model, admin)

	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	out := res.decode(t)
	if out.Summary != "## Goal\nfinish the compactor" {
		t.Fatalf("summary = %q", out.Summary)
	}
	if len(out.Messages) == 0 || out.Messages[0].Role != "user" {
		t.Fatalf("messages[0] = %+v, want a user turn", out.Messages)
	}
	if len(out.Messages[0].Content) != 1 || out.Messages[0].Content[0].Type != "text" || out.Messages[0].Content[0].Text != out.Summary {
		t.Fatalf("messages[0] content = %+v, want the summary text", out.Messages[0].Content)
	}
	// The tail is the request suffix from the cut, unchanged: the assistant turn
	// with its inline tool result must arrive intact
	if len(out.Messages) != 3 {
		t.Fatalf("kept %d messages, want the summary head plus 2 kept messages: %+v", len(out.Messages), out.Messages)
	}
	tail := out.Messages[1:]
	for i, want := range msgs[2:] {
		if got := jsonBody(t, tail[i]); !bytes.Equal(got, mustMarshal(t, want)) {
			t.Fatalf("kept message %d = %s, want %s", i, got, mustMarshal(t, want))
		}
	}
	if out.Messages[2].Content[2].ToolCallID != "call_1" || string(out.Messages[2].Content[2].Result) != `"line"` {
		t.Fatalf("kept assistant tool call lost its result: %+v", out.Messages[2].Content)
	}
	if out.Usage.InputTokens != 120 || out.Usage.OutputTokens != 30 {
		t.Fatalf("usage = %+v, want the summary call usage", out.Usage)
	}
	if model.callCount() != 1 {
		t.Fatalf("model calls = %d, want the single summary call", model.callCount())
	}
	prompt := summaryPromptOf(t, model.callBodies()[0])
	if !strings.Contains(prompt, "<conversation>") || !strings.Contains(prompt, "## Progress") {
		t.Fatalf("summary request lost the prompt shape:\n%s", prompt)
	}
	// The kept tail stays verbatim, so its own turn must not appear in the
	// summary input: exactly one user block, and none of the tail text
	if strings.Count(prompt, "<user>") != 1 {
		t.Fatalf("summary input carried %d user blocks, want only the summarized prefix:\n%s", strings.Count(prompt, "<user>"), prompt)
	}
	if strings.Count(prompt, "yyy") != 0 {
		t.Fatalf("summary input included the kept assistant text:\n%s", prompt)
	}
}

func mustMarshal(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return raw
}

// summaryPromptOf reads the prompt text out of the encoded summary request;
// asserting on the raw body would trip over JSON escaping of < and >
func summaryPromptOf(t *testing.T, body []byte) string {
	t.Helper()
	var sent struct {
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &sent); err != nil {
		t.Fatalf("summary request is not a chat-dialect body: %v", err)
	}
	for i := len(sent.Messages) - 1; i >= 0; i-- {
		if sent.Messages[i].Role == "user" {
			return sent.Messages[i].Content
		}
	}
	t.Fatalf("summary request has no user prompt: %s", body)
	return ""
}

// TestCompactUsesSummaryModel routes the summary through the chosen model and
// keeps the gateway path (the streamer receives the encoded chat request)
func TestCompactUsesSummaryModel(t *testing.T) {
	msgs := []ChatMessage{ckFiller("user", 4000), ckFiller("assistant", 4000), ckFiller("user", 2000), ckFiller("assistant", 2000)}
	model := &fakeModel{fn: summaryTextSink("## Goal\ncheap", ir.Usage{Input: 7, Output: 3})}
	admin := &fakeAdmin{windows: map[string]int{"m": 4096}}
	svc := compactService(t, model, admin)

	res := postCompact(t, svc, CompactRequest{Model: "m", SummaryModel: "cheap-model", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	calls := model.callBodies()
	if len(calls) != 1 {
		t.Fatalf("model calls = %d, want 1", len(calls))
	}
	var sent struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(calls[0], &sent); err != nil {
		t.Fatalf("summary request is not a chat-dialect body: %v", err)
	}
	if sent.Model != "cheap-model" {
		t.Fatalf("summary request model = %q, want cheap-model (body %s)", sent.Model, calls[0])
	}
}

// TestCompactUpdatePromptCarriesPreviousSummary: a thread already headed by a
// compaction summary is updated, not re-summarized from scratch
func TestCompactUpdatePromptCarriesPreviousSummary(t *testing.T) {
	previous := "## Goal\nold goal\n\n## Progress\n### Done\n- [x] first slice\n\n## Next Steps\n1. next"
	msgs := []ChatMessage{
		ckText("user", previous),
		ckFiller("user", 4000), ckFiller("assistant", 4000),
		ckFiller("user", 2000), ckFiller("assistant", 2000),
	}
	model := &fakeModel{fn: summaryTextSink("## Goal\nnew goal", ir.Usage{Input: 9, Output: 4})}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})

	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	prompt := summaryPromptOf(t, model.callBodies()[0])
	if !strings.Contains(prompt, "<previous-summary>") || !strings.Contains(prompt, "old goal") {
		t.Fatalf("update prompt did not carry the previous summary:\n%s", prompt)
	}
	if strings.Contains(prompt, "<user>\n## Goal\nold goal") {
		t.Fatalf("the previous summary was also fed in as conversation:\n%s", prompt)
	}
}

// TestCompactSplitTurnSummarizesPrefixAndKeepsTail pins the split-turn path: the
// turn's opening is summarized on its own, its suffix is kept, and both calls
// land in the usage block
func TestCompactSplitTurnSummarizesPrefixAndKeepsTail(t *testing.T) {
	msgs := []ChatMessage{
		ckFiller("user", 4000), ckFiller("assistant", 4000),
		ckFiller("user", 40), ckFiller("assistant", 4000),
	}
	model := &fakeModel{fn: func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		text := "## Goal\nhistory half"
		if call > 1 {
			text = "## Goal\nturn half"
		}
		return summaryTextSink(text, ir.Usage{Input: 10, Output: 5})(nil, call, nil, nil, sink)
	}}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})

	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	out := res.decode(t)
	if !strings.Contains(out.Summary, "history half") || !strings.Contains(out.Summary, "Turn Context") || !strings.Contains(out.Summary, "turn half") {
		t.Fatalf("summary = %q, want the merged history and turn prefix halves", out.Summary)
	}
	if len(out.Messages) != 2 {
		t.Fatalf("kept %d messages, want the summary head plus the turn suffix", len(out.Messages))
	}
	if len(model.callBodies()) != 2 {
		t.Fatalf("model calls = %d, want the history summary and the turn prefix summary", len(model.callBodies()))
	}
	if !strings.Contains(string(model.callBodies()[1]), "PREFIX") {
		t.Fatalf("second call did not use the turn prefix prompt:\n%s", model.callBodies()[1])
	}
	if out.Usage.InputTokens != 20 || out.Usage.OutputTokens != 10 {
		t.Fatalf("usage = %+v, want both summary calls summed", out.Usage)
	}
}

// TestCompactKeepsToolPairingAcrossBoundary: a cut that would land on a tool
// result keeps the whole turn, so the assistant call and its result never drift
// apart in the returned thread
func TestCompactKeepsToolPairingAcrossBoundary(t *testing.T) {
	msgs := []ChatMessage{
		ckFiller("user", 2000), ckFiller("assistant", 2000),
		ckFiller("user", 2000),
		{Role: "assistant", Content: []ChatPart{ckToolCall("call_1", "read", `{"path":"go/a.go"}`)}},
		{Role: "tool", Content: []ChatPart{{Type: "tool-result", ToolCallID: "call_1", ToolName: "read", Text: strings.Repeat("r", 4000)}}},
	}
	model := &fakeModel{fn: summaryTextSink("## Goal\nsummary", ir.Usage{})}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})

	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	out := res.decode(t)
	if len(out.Messages) != 4 {
		t.Fatalf("kept %d messages, want the summary head plus the tool turn: %+v", len(out.Messages), out.Messages)
	}
	call := out.Messages[2]
	result := out.Messages[3]
	if call.Content[0].ToolCallID != result.Content[0].ToolCallID {
		t.Fatalf("kept tail split call %q from result %q", call.Content[0].ToolCallID, result.Content[0].ToolCallID)
	}
	body := string(model.callBodies()[0])
	if strings.Contains(body, strings.Repeat("r", 200)) {
		t.Fatalf("summary request summarized the kept tool result:\n%s", body)
	}
}

// TestCompactAppendsFileOps pins the pi-style file lists on a real request
func TestCompactAppendsFileOps(t *testing.T) {
	msgs := []ChatMessage{
		{Role: "user", Content: []ChatPart{{Type: "text", Text: strings.Repeat("x", 4000)}}},
		{Role: "assistant", Content: []ChatPart{
			{Type: "text", Text: strings.Repeat("y", 3900)},
			ckToolCall("c1", "read", `{"path":"go/read.go"}`),
			ckToolCall("c2", "write", `{"path":"go/written.go"}`),
		}},
		ckFiller("user", 2000), ckFiller("assistant", 2000),
	}
	model := &fakeModel{fn: summaryTextSink("## Goal\nsummary", ir.Usage{})}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})

	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	out := res.decode(t)
	if !strings.Contains(out.Summary, "<read-files>\ngo/read.go\n</read-files>") {
		t.Fatalf("summary missing read-files block: %q", out.Summary)
	}
	if !strings.Contains(out.Summary, "<modified-files>\ngo/written.go\n</modified-files>") {
		t.Fatalf("summary missing modified-files block: %q", out.Summary)
	}
	if !strings.Contains(out.Messages[0].Content[0].Text, "<read-files>") {
		t.Fatalf("messages[0] does not carry the file blocks the summary shows")
	}
}

// TestCompactHTTPValidation pins the JSON error answers: request shape 400,
// unpublished model 404, tool-incapable model 400, unpublished summary model 404
func TestCompactHTTPValidation(t *testing.T) {
	valid := []ChatMessage{ckFiller("user", 100)}
	cases := []struct {
		name       string
		payload    any
		wantStatus int
		wantWord   string
	}{
		{"no model", CompactRequest{Messages: valid}, http.StatusBadRequest, "model is required"},
		{"no messages", CompactRequest{Model: "m"}, http.StatusBadRequest, "non-empty"},
		{"malformed json", "{\"model\":", http.StatusBadRequest, "invalid JSON body"},
		{"unpublished model", CompactRequest{Model: "missing-model", Messages: valid}, http.StatusNotFound, "model not found"},
		{"model without tools", CompactRequest{Model: "no-tools-model", Messages: valid}, http.StatusBadRequest, "does not support tool calling"},
		{"unpublished summary model", CompactRequest{Model: "m", SummaryModel: "missing-model", Messages: valid}, http.StatusNotFound, "summary model not found"},
		{"assistant tool call without id", []byte(`{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool-call","toolName":"read","args":{}}]}]}`), http.StatusBadRequest, "toolCallId"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			model := &fakeModel{fn: summaryTextSink("## Goal\nsummary", ir.Usage{})}
			svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
			res := postCompact(t, svc, tc.payload)
			if res.status != tc.wantStatus {
				t.Fatalf("status = %d, want %d (%s)", res.status, tc.wantStatus, res.body)
			}
			typ, msg := res.errorBody(t)
			if typ == "" || !strings.Contains(msg, tc.wantWord) {
				t.Fatalf("error = %q/%q, want a %q mention", typ, msg, tc.wantWord)
			}
			if model.callCount() != 0 {
				t.Fatalf("model calls = %d, want none before validation passes", model.callCount())
			}
		})
	}
}

// TestCompactFailsOnTruncatedOrToolCallingSummary: a half summary would silently
// drop the conversation, so both cases answer a JSON error and never a summary
func TestCompactFailsOnTruncatedOrToolCallingSummary(t *testing.T) {
	msgs := []ChatMessage{ckFiller("user", 4000), ckFiller("assistant", 4000), ckFiller("user", 2000), ckFiller("assistant", 2000)}
	cases := []struct {
		name   string
		fn     func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error
		wantIn string
	}{
		{
			name: "length stop",
			fn: func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
				if err := sink(ir.Event{Kind: ir.KText, Text: "half a summary"}); err != nil {
					return err
				}
				return sink(ir.Event{Kind: ir.KStop, Stop: "length"})
			},
			wantIn: "length",
		},
		{
			name: "tool call",
			fn: func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
				for _, ev := range toolCallEvent("call_1", "read", `{"path":"a.go"}`) {
					if err := sink(ev); err != nil {
						return err
					}
				}
				return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
			},
			wantIn: "tool calls",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			model := &fakeModel{fn: tc.fn}
			svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
			res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
			if res.status != http.StatusBadGateway {
				t.Fatalf("status = %d, want 502 (%s)", res.status, res.body)
			}
			typ, msg := res.errorBody(t)
			if typ != "upstream_error" || !strings.Contains(msg, tc.wantIn) {
				t.Fatalf("error = %q/%q, want upstream_error mentioning %q", typ, msg, tc.wantIn)
			}
			var raw map[string]any
			if err := json.Unmarshal(res.body, &raw); err != nil {
				t.Fatalf("error body not JSON: %v", err)
			}
			if _, ok := raw["summary"]; ok {
				t.Fatalf("failure returned a partial summary: %s", res.body)
			}
			if model.callCount() != 1 {
				t.Fatalf("model calls = %d, want no retry for a hard summary failure", model.callCount())
			}
		})
	}
}

// TestCompactRetriesTransientFailureOnce: a failed stream is retried once, and a
// second failure is reported instead of looping
func TestCompactRetriesTransientFailureOnce(t *testing.T) {
	msgs := []ChatMessage{ckFiller("user", 4000), ckFiller("assistant", 4000), ckFiller("user", 2000), ckFiller("assistant", 2000)}
	t.Run("second attempt succeeds", func(t *testing.T) {
		model := &fakeModel{fn: func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
			if call == 1 {
				return errors.New("upstream reset")
			}
			return summaryTextSink("## Goal\nrecovered", ir.Usage{})(nil, call, nil, nil, sink)
		}}
		svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
		res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
		if res.status != http.StatusOK {
			t.Fatalf("status = %d, want 200 after one retry (%s)", res.status, res.body)
		}
		out := res.decode(t)
		if out.Summary != "## Goal\nrecovered" {
			t.Fatalf("summary = %q", out.Summary)
		}
		if model.callCount() != 2 {
			t.Fatalf("model calls = %d, want exactly one retry", model.callCount())
		}
	})
	t.Run("persistent failure stops after the retry", func(t *testing.T) {
		model := &fakeModel{fn: func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
			return errors.New("upstream reset")
		}}
		svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
		res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
		if res.status != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502 (%s)", res.status, res.body)
		}
		if model.callCount() != compactAttempts {
			t.Fatalf("model calls = %d, want %d attempts", model.callCount(), compactAttempts)
		}
		if typ, msg := res.errorBody(t); typ != "upstream_error" || !strings.Contains(msg, "upstream reset") {
			t.Fatalf("error = %q/%q, want the upstream failure surfaced", typ, msg)
		}
	})
}

// TestCompactCancelledAnswersClientClosed: a cancelled request neither retries
// nor reports an upstream failure
func TestCompactCancelledAnswersClientClosed(t *testing.T) {
	model := &fakeModel{fn: summaryTextSink("## Goal\nnever used", ir.Usage{})}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var usage runUsage
	_, cerr := svc.summarize(ctx, "m", nil, initialSummaryPrompt("<user>\nx\n</user>"), &usage, func(s string) string { return s })
	if cerr == nil {
		t.Fatalf("summarize on a cancelled context succeeded")
	}
	if cerr.status != statusClientClosed || cerr.typ != "cancelled" {
		t.Fatalf("failure = %d/%q, want %d/cancelled", cerr.status, cerr.typ, statusClientClosed)
	}
	if model.callCount() != 1 {
		t.Fatalf("model calls = %d, want no retry for a cancelled request", model.callCount())
	}
}

// TestCompactShortConversationSummarizesAll: manual compaction is a user
// command, so a thread that still fits the recent-window budget is summarized
// whole and the old turns are replaced by the checkpoint alone
func TestCompactShortConversationSummarizesAll(t *testing.T) {
	var prompt string
	model := &fakeModel{fn: func(_ context.Context, _ int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		prompt = string(body)
		return summaryTextSink("## Goal\nsummarize the short thread\n## Progress\n- one step", ir.Usage{Input: 10, Output: 5})(nil, 1, body, nil, sink)
	}}
	// A window far larger than the thread: nothing would be cut by the budget
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 128000}})
	msgs := []ChatMessage{
		{Role: "user", Content: []ChatPart{{Type: "text", Text: "remember the answer is 41"}}},
		{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "the old answer is 42"}}},
	}
	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	if model.callCount() != 1 {
		t.Fatalf("summary model calls = %d, want 1 for a manual compaction", model.callCount())
	}
	if !strings.Contains(prompt, "remember the answer is 41") || !strings.Contains(prompt, "the old answer is 42") {
		t.Fatalf("summary prompt does not carry the whole short thread: %s", prompt)
	}
	out := res.decode(t)
	if !strings.Contains(out.Summary, "summarize the short thread") {
		t.Fatalf("summary = %q", out.Summary)
	}
	// The old turns are gone: the checkpoint is the only message left
	if len(out.Messages) != 1 || out.Messages[0].Role != "user" ||
		!strings.Contains(out.Messages[0].Content[0].Text, "summarize the short thread") {
		t.Fatalf("messages after short compaction = %+v", out.Messages)
	}
	for _, m := range out.Messages {
		for _, part := range m.Content {
			if strings.Contains(part.Text, "the old answer is 42") {
				t.Fatalf("old answer survived compaction: %+v", out.Messages)
			}
		}
	}
}

// TestCompactShortTailUpdatesPreviousSummary: a checkpoint plus a short tail is
// folded with the update prompt, so the earlier summary is carried forward
func TestCompactShortTailUpdatesPreviousSummary(t *testing.T) {
	var prompt string
	model := &fakeModel{fn: func(_ context.Context, _ int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		prompt = string(body)
		return summaryTextSink("## Goal\nold goal\n## Progress\n- new step", ir.Usage{})(nil, 1, body, nil, sink)
	}}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 128000}})
	previous := "## Goal\nold goal\n## Progress\n- first step\n## Next\n- finish"
	msgs := []ChatMessage{
		{Role: "user", Content: []ChatPart{{Type: "text", Text: previous}}},
		{Role: "user", Content: []ChatPart{{Type: "text", Text: "now also do the second thing"}}},
		{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "second thing done"}}},
	}
	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	if model.callCount() != 1 {
		t.Fatalf("summary model calls = %d, want 1", model.callCount())
	}
	// The prompt JSON-escapes newlines, so the check looks for the markers and
	// the carried text rather than the raw block
	if !strings.Contains(prompt, "previous-summary") || !strings.Contains(prompt, "first step") {
		t.Fatalf("update prompt dropped the previous summary: %s", prompt)
	}
	if !strings.Contains(prompt, "now also do the second thing") {
		t.Fatalf("update prompt dropped the new tail: %s", prompt)
	}
	out := res.decode(t)
	if len(out.Messages) != 1 || !strings.Contains(out.Messages[0].Content[0].Text, "new step") {
		t.Fatalf("messages after update = %+v", out.Messages)
	}
}

// TestCompactOnlyPreviousSummaryIsReturned: with no new turns there is nothing
// to fold in, so the stored checkpoint comes back unchanged and no model runs
func TestCompactOnlyPreviousSummaryIsReturned(t *testing.T) {
	model := &fakeModel{fn: summaryTextSink("## Goal\nshould not be called", ir.Usage{})}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 128000}})
	previous := "## Goal\nkept\n## Progress\n- done\n## Next\n- none"
	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: []ChatMessage{
		{Role: "user", Content: []ChatPart{{Type: "text", Text: previous}}},
	}})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
	}
	if model.callCount() != 0 {
		t.Fatalf("summary model calls = %d, want none when only a checkpoint is left", model.callCount())
	}
	out := res.decode(t)
	if out.Summary != previous || len(out.Messages) != 1 || out.Messages[0].Content[0].Text != previous {
		t.Fatalf("checkpoint not returned unchanged: summary=%q messages=%+v", out.Summary, out.Messages)
	}
}

// TestCompactErrorTextIsScrubbed: an upstream failure quoting a credential must
// not echo it back to the panel
func TestCompactErrorTextIsScrubbed(t *testing.T) {
	secret := "sk-TESTONLY-compact-secret" // privacy:allow — 编造的样例
	msgs := []ChatMessage{ckFiller("user", 4000), ckFiller("assistant", 4000), ckFiller("user", 2000), ckFiller("assistant", 2000)}
	model := &fakeModel{fn: func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
		return errors.New("upstream rejected key " + secret)
	}}
	svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 4096}})
	svc.CredentialValues = func(context.Context) []string { return []string{secret} }
	res := postCompact(t, svc, CompactRequest{Model: "m", Messages: msgs})
	if res.status != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (%s)", res.status, res.body)
	}
	if bytes.Contains(res.body, []byte(secret)) {
		t.Fatalf("error body leaked the credential: %s", res.body)
	}
	if _, msg := res.errorBody(t); !strings.Contains(msg, "[redacted]") {
		t.Fatalf("error message = %q, want the credential redacted", msg)
	}
}
