package agentchat

import (
	"encoding/json"
	"strings"
	"testing"
)

func ckText(role, text string) ChatMessage {
	return ChatMessage{Role: role, Content: []ChatPart{{Type: "text", Text: text}}}
}

// ckFiller builds a message whose text costs exactly chars/4 tokens, so the
// cut-point tests can size the tail budget precisely
func ckFiller(role string, chars int) ChatMessage {
	return ckText(role, strings.Repeat("x", chars))
}

func ckToolCall(id, name string, args string) ChatPart {
	return ChatPart{Type: "tool-call", ToolCallID: id, ToolName: name, Args: json.RawMessage(args)}
}

// TestCompactTokenEstimate pins the usage-first estimate: a provider-reported
// prompt count anchors the prefix and only later messages are estimated from
// characters; aborted, error and all-zero reports are skipped
func TestCompactTokenEstimate(t *testing.T) {
	if got := estimateFromChars(0); got != 0 {
		t.Fatalf("estimateFromChars(0) = %d, want 0", got)
	}
	if got := estimateFromChars(9); got != 3 {
		t.Fatalf("estimateFromChars(9) = %d, want 3 (round up)", got)
	}

	msgs := []ChatMessage{ckFiller("user", 400), ckFiller("assistant", 40)} // 100 + 10
	if got, want := estimateConversationTokens(msgs, 0), 110; got != want {
		t.Fatalf("char estimate = %d, want %d", got, want)
	}
	// usage-first: the reported 900 is authoritative, the character estimate of
	// the same messages is not added on top of it
	if got, want := estimateConversationTokens(msgs, 900), 1010; got != want {
		t.Fatalf("usage-first estimate = %d, want %d", got, want)
	}

	cases := []struct {
		name   string
		anchor usageAnchor
		usable bool
	}{
		{"reported stop", usageAnchor{InputTokens: 500, StopReason: "stop"}, true},
		{"all zero", usageAnchor{StopReason: "stop"}, false},
		{"aborted", usageAnchor{InputTokens: 500, StopReason: "aborted"}, false},
		{"error", usageAnchor{InputTokens: 500, StopReason: "error"}, false},
		{"length is still a real report", usageAnchor{InputTokens: 500, StopReason: "length"}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.anchor.usable() != tc.usable {
				t.Fatalf("usable() = %v, want %v", tc.anchor.usable(), tc.usable)
			}
		})
	}

	reports := []usageAnchor{{InputTokens: 500, StopReason: "stop"}, {StopReason: "aborted"}, {InputTokens: 0}}
	anchor, skipped, ok := latestValidUsage(reports)
	// the last two reports are unusable (all-zero and aborted), so the newest
	// usable one is two reports back
	if !ok || anchor.InputTokens != 500 || skipped != 2 {
		t.Fatalf("latestValidUsage = %+v skipped=%d ok=%v, want the newest usable report two skips back", anchor, skipped, ok)
	}
	reports = []usageAnchor{{InputTokens: 500, StopReason: "stop"}, {InputTokens: 700, StopReason: "error"}}
	anchor, skipped, ok = latestValidUsage(reports)
	if !ok || anchor.InputTokens != 500 || skipped != 1 {
		t.Fatalf("latestValidUsage = %+v skipped=%d ok=%v, want the older usable report and one skip", anchor, skipped, ok)
	}
	if _, _, ok := latestValidUsage([]usageAnchor{{StopReason: "aborted"}}); ok {
		t.Fatalf("latestValidUsage reported usable for an aborted all-zero report")
	}
}

// TestCompactThresholdAndTailBudget pins the gate and the tail sizing: the
// estimate has to leave the reserve headroom inside the window, and a small
// window shrinks the tail instead of eating its own reply room
func TestCompactThresholdAndTailBudget(t *testing.T) {
	window := 128000
	if shouldCompact(window-defaultReserveTokens, window, defaultReserveTokens) {
		t.Fatalf("shouldCompact at exactly window-reserve = true, want false")
	}
	if !shouldCompact(window-defaultReserveTokens+1, window, defaultReserveTokens) {
		t.Fatalf("shouldCompact one token over the line = false, want true")
	}
	if !shouldCompact(defaultContextWindow-defaultReserveTokens+1, 0, 0) {
		t.Fatalf("shouldCompact with missing window did not fall back to the default window")
	}

	cases := []struct {
		window int
		want   int
	}{
		{0, defaultKeepRecentTokens},
		{128000, defaultKeepRecentTokens},
		{20000, 20000 - defaultReserveTokens},
		{4096, minKeepRecentTokens},
	}
	for _, tc := range cases {
		if got := effectiveKeepRecentTokens(tc.window); got != tc.want {
			t.Fatalf("effectiveKeepRecentTokens(%d) = %d, want %d", tc.window, got, tc.want)
		}
	}
}

// TestFindCutPointCleanTurnBoundary: when the budget lands on a user turn
// opening the tail is a whole turn and no summary split is needed
func TestFindCutPointCleanTurnBoundary(t *testing.T) {
	msgs := []ChatMessage{
		ckFiller("user", 2000), ckFiller("assistant", 2000),
		ckFiller("user", 2000), ckFiller("assistant", 2000),
		ckFiller("user", 2000), ckFiller("assistant", 2000),
	}
	cut := findCutPoint(msgs, 1000)
	if cut.firstKept != 4 || cut.isSplitTurn() {
		t.Fatalf("cut = %+v, want firstKept=4 with no split turn", cut)
	}
	if msgs[cut.firstKept].Role != "user" {
		t.Fatalf("tail starts with role %q, want user", msgs[cut.firstKept].Role)
	}
}

// TestFindCutPointNeverStartsOnToolResult pins the pairing rule: a boundary
// that would land on a tool result walks back to the turn that produced it,
// so the assistant tool call and its result always stay together
func TestFindCutPointNeverStartsOnToolResult(t *testing.T) {
	msgs := []ChatMessage{
		ckFiller("user", 2000), ckFiller("assistant", 2000),
		ckFiller("user", 2000),
		{Role: "assistant", Content: []ChatPart{ckToolCall("call_1", "read", `{"path":"a.go"}`)}},
		{Role: "tool", Content: []ChatPart{{Type: "tool-result", ToolCallID: "call_1", ToolName: "read", Text: strings.Repeat("r", 4000)}}},
	}
	cut := findCutPoint(msgs, 1000)
	if msgs[cut.firstKept].Role == "tool" {
		t.Fatalf("cut starts on the tool result (firstKept=%d), pairing would be broken by %+v", cut.firstKept, cut)
	}
	if cut.firstKept != 2 || cut.isSplitTurn() {
		t.Fatalf("cut = %+v, want the whole tool turn kept from its opening", cut)
	}
	kept := msgs[cut.firstKept:]
	if kept[1].Content[0].ToolCallID != kept[2].Content[0].ToolCallID {
		t.Fatalf("kept tail splits call %q from result %q", kept[1].Content[0].ToolCallID, kept[2].Content[0].ToolCallID)
	}
}

// TestFindCutPointSplitsTurnAndRecordsTurnStart: a budget that lands inside a
// turn keeps that turn's suffix verbatim and marks its opening so the prefix
// can be summarized on its own
func TestFindCutPointSplitsTurnAndRecordsTurnStart(t *testing.T) {
	msgs := []ChatMessage{
		ckFiller("user", 4000), ckFiller("assistant", 4000),
		ckFiller("user", 40), ckFiller("assistant", 4000),
	}
	cut := findCutPoint(msgs, 1000)
	if !cut.isSplitTurn() {
		t.Fatalf("cut = %+v, want a split turn", cut)
	}
	if cut.firstKept != 3 || cut.turnStart != 2 {
		t.Fatalf("cut = %+v, want firstKept=3 turnStart=2", cut)
	}
}

// TestPreviousSummaryDetection: a thread whose head is already a compaction
// summary is updated in place instead of summarized from scratch
func TestPreviousSummaryDetection(t *testing.T) {
	summary := "## Goal\nship the compactor\n\n## Progress\n### Done\n- [x] handler\n\n## Next Steps\n1. verify"
	msgs := []ChatMessage{ckText("user", summary), ckFiller("user", 40)}
	previous, history, ok := previousSummaryOf(msgs)
	if !ok || previous != summary || len(history) != 1 {
		t.Fatalf("previousSummaryOf = %q history=%d ok=%v, want the summary carried forward", previous, len(history), ok)
	}
	plain := []ChatMessage{ckText("user", "please fix the login page")}
	if _, _, ok := previousSummaryOf(plain); ok {
		t.Fatalf("previousSummaryOf treated a plain user turn as a summary")
	}
	singleSection := []ChatMessage{ckText("user", "## Goal\nonly one heading")}
	if _, _, ok := previousSummaryOf(singleSection); ok {
		t.Fatalf("previousSummaryOf accepted a single-heading message as a summary")
	}
}

// TestSerializeOmitsReasoningAndTruncatesResults pins the summary input shape:
// reasoning never reaches the summarizer, tool results are capped at the
// summary budget, and the markers make the tool traffic readable
func TestSerializeOmitsReasoningAndTruncatesResults(t *testing.T) {
	msgs := []ChatMessage{{
		Role: "assistant",
		Content: []ChatPart{
			{Type: "reasoning", Text: "secret chain of thought"},
			{Type: "text", Text: "here is the answer"},
			ckToolCall("call_1", "read", `{"path": "go/a.go"}`),
			{Type: "tool-call", ToolCallID: "call_1", ToolName: "read", Result: json.RawMessage(`"` + strings.Repeat("r", 3000) + `"`)},
		},
	}}
	out := serializeMessages(msgs)
	if strings.Contains(out, "secret chain of thought") {
		t.Fatalf("serialized summary input kept reasoning:\n%s", out)
	}
	if !strings.Contains(out, "here is the answer") {
		t.Fatalf("serialized summary input dropped the text part:\n%s", out)
	}
	if !strings.Contains(out, `[tool call] read {"path":"go/a.go"}`) {
		t.Fatalf("serialized summary input lost the compacted tool call:\n%s", out)
	}
	if !strings.Contains(out, truncatedSuffix) {
		t.Fatalf("serialized summary input did not mark the truncated result:\n%s", out)
	}
	// the capped body survives one character past the limit, so the cap is
	// pinned by exact length rather than by a loose count
	if !strings.Contains(out, strings.Repeat("r", toolResultSummaryLimit)) {
		t.Fatalf("serialized summary input lost the first %d result characters", toolResultSummaryLimit)
	}
	if strings.Contains(out, strings.Repeat("r", toolResultSummaryLimit+1)) {
		t.Fatalf("serialized summary input kept more than %d result characters", toolResultSummaryLimit)
	}
}

// TestCollectFileOpsAndAppendFormat pins the read/modified file blocks that
// follow a summary
func TestCollectFileOpsAndAppendFormat(t *testing.T) {
	msgs := []ChatMessage{
		{Role: "assistant", Content: []ChatPart{
			ckToolCall("c1", "read", `{"path":"go/b.go"}`),
			ckToolCall("c2", "read", `{"filePath":"go/a.go"}`),
			ckToolCall("c3", "read", `{"path":"go/a.go"}`), // duplicate collapses
			ckToolCall("c4", "write", `{"path":"go/c.go"}`),
			ckToolCall("c5", "web_search", `{"path":"not-a-file.go"}`),
		}},
	}
	readFiles, modifiedFiles := collectFileOps(msgs)
	if len(readFiles) != 2 || readFiles[0] != "go/a.go" || readFiles[1] != "go/b.go" {
		t.Fatalf("read files = %v, want the two sorted paths", readFiles)
	}
	if len(modifiedFiles) != 1 || modifiedFiles[0] != "go/c.go" {
		t.Fatalf("modified files = %v, want go/c.go only", modifiedFiles)
	}

	out := appendFileOps("## Goal\ndone", readFiles, modifiedFiles)
	for _, want := range []string{"<read-files>\ngo/a.go\ngo/b.go\n</read-files>", "<modified-files>\ngo/c.go\n</modified-files>"} {
		if !strings.Contains(out, want) {
			t.Fatalf("summary file ops missing %q:\n%s", want, out)
		}
	}
	// The plugin file tools touch real files under the plugins directory, so
	// their paths belong in the file blocks like the builtin read/write tools
	pluginMsgs := []ChatMessage{
		{Role: "assistant", Content: []ChatPart{
			ckToolCall("p1", "plugin_fs_read", `{"plugin_id":"demo","path":"index.js"}`),
			ckToolCall("p2", "plugin_fs_write", `{"plugin_id":"demo","path":"hooks.js","content":"x"}`),
		}},
	}
	pluginRead, pluginModified := collectFileOps(pluginMsgs)
	if len(pluginRead) != 1 || !strings.HasSuffix(pluginRead[0], "index.js") {
		t.Fatalf("plugin read files = %v, want the plugin source path", pluginRead)
	}
	if len(pluginModified) != 1 || !strings.HasSuffix(pluginModified[0], "hooks.js") {
		t.Fatalf("plugin modified files = %v, want the plugin source path", pluginModified)
	}
	if got := appendFileOps("## Goal\ndone", nil, nil); got != "## Goal\ndone" {
		t.Fatalf("appendFileOps with no files changed the summary: %q", got)
	}
}

// TestSummaryPrompts pin the initial/update prompt shapes: both carry the
// structured sections, only the update variant carries <previous-summary>
func TestSummaryPrompts(t *testing.T) {
	initial := initialSummaryPrompt("<user>\nhello\n</user>")
	for _, section := range []string{"## Goal", "## Constraints & Preferences", "## Progress", "## Key Decisions", "## Next Steps", "## Critical Context"} {
		if !strings.Contains(initial, section) {
			t.Fatalf("initial prompt missing section %q", section)
		}
	}
	if strings.Contains(initial, "<previous-summary>") {
		t.Fatalf("initial prompt carries <previous-summary>:\n%s", initial)
	}
	if !strings.Contains(initial, "<conversation>\n<user>\nhello\n</user>\n</conversation>") {
		t.Fatalf("initial prompt did not wrap the conversation:\n%s", initial)
	}

	update := updateSummaryPrompt("## Goal\nalready done", "<user>\nnext\n</user>")
	if !strings.Contains(update, "<previous-summary>\n## Goal\nalready done\n</previous-summary>") {
		t.Fatalf("update prompt did not carry the previous summary:\n%s", update)
	}
	if !strings.Contains(update, "## Progress") {
		t.Fatalf("update prompt missing the structured sections:\n%s", update)
	}

	turn := turnPrefixPrompt("<assistant>\npartial\n</assistant>")
	if !strings.Contains(turn, "PREFIX") || !strings.Contains(turn, "## Progress") {
		t.Fatalf("turn prefix prompt is missing its role or the sections:\n%s", turn)
	}

	if got := mergeSplitSummaries("## Goal\nhistory", "## Goal\nturn"); !strings.Contains(got, "## Goal\nhistory") || !strings.Contains(got, "Turn Context") || !strings.Contains(got, "## Goal\nturn") {
		t.Fatalf("mergeSplitSummaries lost a half: %q", got)
	}
	if got := mergeSplitSummaries("", "## Goal\nturn"); got != "## Goal\nturn" {
		t.Fatalf("mergeSplitSummaries with empty history = %q", got)
	}
}
