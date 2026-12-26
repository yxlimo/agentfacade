package agentchat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

const (
	// defaultReserveTokens is the response headroom kept out of the window:
	// a conversation is only "over threshold" once it would leave this much
	// room for the next reply
	defaultReserveTokens = 16384
	// defaultKeepRecentTokens is the tail budget the compactor keeps verbatim
	defaultKeepRecentTokens = 20000
	// defaultContextWindow is used when the published model carries no window
	// trait; 128k is the smallest common window across the catalog
	defaultContextWindow = 128000
	// minKeepRecentTokens keeps a small trait window from collapsing the tail
	// into nothing (the suffix still has to be usable by the model)
	minKeepRecentTokens = 1000
	// charsPerToken is the coarse ratio used for character estimates
	charsPerToken = 4
	// imageChars is the flat per-image estimate; the chat wire shape has no
	// image part yet, so this stays the documented reserve for when it does
	imageChars = 4800
	// toolResultSummaryLimit caps every tool result before it enters the
	// summary prompt - long outputs would drown the summary instructions
	toolResultSummaryLimit = 2000
	// truncatedSuffix marks a result the summary prompt cut short
	truncatedSuffix = "\n[...truncated]"
)

// messageTokens is the character estimate for one wire message: every part
// counts, because all of them occupy the model's context
func messageTokens(msg ChatMessage) int {
	chars := 0
	for _, part := range msg.Content {
		switch part.Type {
		case "text", "reasoning":
			chars += len(part.Text)
		case "tool-call":
			chars += len(part.ToolName) + len(compactArgs(part.Args))
			if hasResult(part.Result) {
				chars += len(rawResultText(part.Result))
			}
		case "tool-result":
			chars += len(part.ToolName) + len(part.Text)
			if hasResult(part.Result) {
				chars += len(rawResultText(part.Result))
			}
		}
	}
	return estimateFromChars(chars)
}

// estimateFromChars rounds up: a partial token still costs a token
func estimateFromChars(chars int) int {
	if chars <= 0 {
		return 0
	}
	return (chars + charsPerToken - 1) / charsPerToken
}

// estimateConversationTokens is the usage-first estimate. A provider-reported
// prompt token count for the prefix is authoritative, so only the messages
// after that report are estimated from characters; without a usable report the
// whole conversation falls back to the character estimate.
//
// The chat wire shape carries no per-message usage today, which is why the
// HTTP path anchors on 0. The shape is kept because the anchor is the only
// honest way to size a tail once the client can report usage.
func estimateConversationTokens(msgs []ChatMessage, base int) int {
	if base < 0 {
		base = 0
	}
	total := base
	for _, msg := range msgs {
		total += messageTokens(msg)
	}
	return total
}

// usageAnchor is one assistant turn's reported usage plus how the turn ended.
type usageAnchor struct {
	InputTokens int
	StopReason  string
}

// usable reports whether the report can anchor an estimate: aborted and error
// turns report nothing trustworthy, and an all-zero report means "unknown"
func (u usageAnchor) usable() bool {
	if u.InputTokens <= 0 {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(u.StopReason)) {
	case "aborted", "error":
		return false
	}
	return true
}

// latestValidUsage picks the newest usable report and how many reports it
// skips; the tail messages after that report are what still needs estimating
func latestValidUsage(reports []usageAnchor) (usageAnchor, int, bool) {
	for skipped := 0; skipped < len(reports); skipped++ {
		anchor := reports[len(reports)-1-skipped]
		if anchor.usable() {
			return anchor, skipped, true
		}
	}
	return usageAnchor{}, len(reports), false
}

// shouldCompact is the threshold gate: the estimate must leave the reserve
// headroom inside the model's window
func shouldCompact(estimatedTokens, contextWindow, reserveTokens int) bool {
	if contextWindow <= 0 {
		contextWindow = defaultContextWindow
	}
	if reserveTokens <= 0 {
		reserveTokens = defaultReserveTokens
	}
	return estimatedTokens > contextWindow-reserveTokens
}

// effectiveKeepRecentTokens sizes the verbatim tail: the default budget, but
// never more than the window minus the reserve, so a small-window model still
// leaves room for its own reply
func effectiveKeepRecentTokens(contextWindow int) int {
	if contextWindow <= 0 {
		contextWindow = defaultContextWindow
	}
	budget := defaultKeepRecentTokens
	if room := contextWindow - defaultReserveTokens; room < budget {
		budget = room
	}
	if budget < minKeepRecentTokens {
		budget = minKeepRecentTokens
	}
	return budget
}

// compactCut describes where a conversation split into "summarize" and "keep".
type compactCut struct {
	firstKept int // index of the first message kept verbatim
	turnStart int // >= 0 when the cut lands inside a turn; that turn's opening index
}

// isSplitTurn reports whether the summary has to cover a partial turn
func (c compactCut) isSplitTurn() bool { return c.turnStart >= 0 }

// findCutPoint walks the conversation backwards until the tail budget is met,
// then moves the boundary onto a position that can be cut safely. The tail is
// what the next request replays verbatim, so a boundary that would orphan an
// assistant tool call from its result is never allowed.
func findCutPoint(msgs []ChatMessage, keepRecentTokens int) compactCut {
	if len(msgs) == 0 {
		return compactCut{firstKept: 0, turnStart: -1}
	}
	if keepRecentTokens <= 0 {
		keepRecentTokens = defaultKeepRecentTokens
	}
	firstKept := len(msgs)
	accumulated := 0
	for i := len(msgs) - 1; i >= 0; i-- {
		accumulated += messageTokens(msgs[i])
		firstKept = i
		if accumulated >= keepRecentTokens {
			break
		}
	}
	// A tool result only means something next to the assistant that issued the
	// call. A boundary landing on tool output walks back to that assistant and
	// then out to the turn it belongs to, so the pair is never split apart
	if strings.TrimSpace(msgs[firstKept].Role) == "tool" {
		for firstKept > 0 && strings.TrimSpace(msgs[firstKept].Role) == "tool" {
			firstKept--
		}
		if start := turnStartBefore(msgs, firstKept); start >= 0 {
			return compactCut{firstKept: start, turnStart: -1}
		}
		return compactCut{firstKept: firstKept, turnStart: -1}
	}
	cut := compactCut{firstKept: firstKept, turnStart: -1}
	if firstKept >= len(msgs) {
		cut.firstKept = len(msgs)
		return cut
	}
	if strings.TrimSpace(msgs[firstKept].Role) == "user" {
		// Clean turn boundary: the whole retained tail starts a fresh turn
		return cut
	}
	if start := turnStartBefore(msgs, firstKept); start >= 0 {
		cut.turnStart = start
	}
	return cut
}

// turnStartBefore finds the user message that opened the turn containing
// index, or -1 when the conversation does not open with a user turn
func turnStartBefore(msgs []ChatMessage, index int) int {
	for i := index; i >= 0; i-- {
		if i >= len(msgs) {
			continue
		}
		if strings.TrimSpace(msgs[i].Role) == "user" {
			return i
		}
	}
	return -1
}

// compactSummaryMarker opens the text of a compaction summary; a thread whose
// first message carries it has already been compacted once, so the next
// summary updates it instead of starting over
const compactSummaryMarker = "## Goal"

// previousSummaryOf returns the carried-forward summary text when the thread
// already starts with a compaction summary, plus the history behind it
func previousSummaryOf(msgs []ChatMessage) (string, []ChatMessage, bool) {
	if len(msgs) == 0 {
		return "", msgs, false
	}
	first := msgs[0]
	if strings.TrimSpace(first.Role) != "user" {
		return "", msgs, false
	}
	if len(first.Content) != 1 || first.Content[0].Type != "text" {
		return "", msgs, false
	}
	text := strings.TrimSpace(first.Content[0].Text)
	if !strings.HasPrefix(text, compactSummaryMarker) {
		return "", msgs, false
	}
	// One section header alone is not a summary; the structured format always
	// carries several
	if strings.Count(text, "\n## ") < 2 {
		return "", msgs, false
	}
	return text, msgs[1:], true
}

// serializeMessages renders a conversation as summary input. Reasoning parts
// are dropped: the summary records what happened, not the model's private
// chain of thought, and replaying it would burn the summary window
func serializeMessages(msgs []ChatMessage) string {
	var b strings.Builder
	for _, msg := range msgs {
		role := strings.TrimSpace(msg.Role)
		if role == "" {
			continue
		}
		b.WriteString("<" + role + ">\n")
		for _, part := range msg.Content {
			switch part.Type {
			case "text":
				if text := strings.TrimSpace(part.Text); text != "" {
					b.WriteString(text)
					b.WriteString("\n")
				}
			case "reasoning":
				continue
			case "tool-call":
				b.WriteString("[tool call] " + strings.TrimSpace(part.ToolName) + " " + compactArgs(part.Args) + "\n")
				if hasResult(part.Result) {
					b.WriteString("[tool result] " + strings.TrimSpace(part.ToolName) + "\n")
					b.WriteString(truncateForSummary(rawResultText(part.Result)))
					b.WriteString("\n")
				}
			case "tool-result":
				result := part.Text
				if hasResult(part.Result) {
					result = rawResultText(part.Result)
				}
				b.WriteString("[tool result] " + strings.TrimSpace(part.ToolName) + "\n")
				b.WriteString(truncateForSummary(result))
				b.WriteString("\n")
			}
		}
		b.WriteString("</" + role + ">\n\n")
	}
	return strings.TrimSpace(b.String())
}

// truncateForSummary caps a tool result at the summary budget without cutting
// a multi-byte character in half
func truncateForSummary(text string) string {
	if len(text) <= toolResultSummaryLimit {
		return text
	}
	return headValidUTF8(text, toolResultSummaryLimit) + truncatedSuffix
}

// compactArgs renders tool arguments on one line so the summary input stays
// readable; malformed arguments stay verbatim rather than vanishing
func compactArgs(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "{}"
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, trimmed); err != nil {
		return string(trimmed)
	}
	return buf.String()
}

var readToolNames = map[string]bool{
	"read":              true,
	"read_file":         true,
	"read_output_file":  true,
	"read_mcp_resource": true,
	"plugin_fs_read":    true,
	"plugin_fs_list":    true,
}

var writeToolNames = map[string]bool{
	"write":           true,
	"write_file":      true,
	"edit":            true,
	"edit_file":       true,
	"apply_patch":     true,
	"create_file":     true,
	"plugin_fs_write": true,
	"plugin_fs_edit":  true,
}

var fileArgKeys = []string{"path", "filePath", "file_path", "filename", "file", "target_file", "outputPath", "output_path"}

// collectFileOps gathers the files the summarized messages read or modified.
// The tail keeps its own tool calls, so only the summarized prefix contributes:
// the next turn needs to know what already happened, and pi replays the same
// read/modified file lists after its summary
func collectFileOps(msgs []ChatMessage) (readFiles []string, modifiedFiles []string) {
	read := map[string]bool{}
	modified := map[string]bool{}
	for _, msg := range msgs {
		for _, part := range msg.Content {
			if part.Type != "tool-call" && part.Type != "tool-result" {
				continue
			}
			name := strings.TrimSpace(part.ToolName)
			path := filePathFromArgs(part.Args)
			switch {
			case readToolNames[name] && path != "":
				read[path] = true
			case writeToolNames[name] && path != "":
				modified[path] = true
			}
		}
	}
	return sortedKeys(read), sortedKeys(modified)
}

// filePathFromArgs reads a file tool's argument object for a path field
func filePathFromArgs(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var args map[string]any
	if err := json.Unmarshal(trimmed, &args); err != nil {
		return ""
	}
	for _, key := range fileArgKeys {
		if v, ok := args[key].(string); ok {
			if path := strings.TrimSpace(v); path != "" {
				return path
			}
		}
	}
	return ""
}

func sortedKeys(set map[string]bool) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// appendFileOps adds the pi-style read/modified file blocks after a summary so
// the next turn immediately sees which files are already in context
func appendFileOps(summary string, readFiles, modifiedFiles []string) string {
	if len(readFiles) == 0 && len(modifiedFiles) == 0 {
		return summary
	}
	var b strings.Builder
	b.WriteString(summary)
	if len(readFiles) > 0 {
		b.WriteString("\n\n<read-files>\n")
		for _, path := range readFiles {
			b.WriteString(path)
			b.WriteString("\n")
		}
		b.WriteString("</read-files>")
	}
	if len(modifiedFiles) > 0 {
		b.WriteString("\n\n<modified-files>\n")
		for _, path := range modifiedFiles {
			b.WriteString(path)
			b.WriteString("\n")
		}
		b.WriteString("</modified-files>")
	}
	return b.String()
}

// summaryMessage wraps the summary text as the replacement thread head: the
// next model turn reads it as the user's own context, exactly like pi's
// compaction entry
func summaryMessage(summary string) ChatMessage {
	return ChatMessage{Role: "user", Content: []ChatPart{{Type: "text", Text: summary}}}
}

// describeCut renders a cut for log lines without leaking message content
func describeCut(cut compactCut, total int) string {
	return fmt.Sprintf("firstKept=%d turnStart=%d total=%d", cut.firstKept, cut.turnStart, total)
}
