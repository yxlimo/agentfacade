package agentchat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const chatSessionVersion = 1

// piSessionVersion is the on-disk header version copied from pi's
// session-manager (SessionHeader version 3); the API record keeps
// chatSessionVersion so existing readers see the same shape
const piSessionVersion = 3

const chatSessionFileExt = ".jsonl"

// chatSessionRecord is the API shape served from <dataDir>/chats/<id>.jsonl.
// On disk the file is pi-style JSONL (see marshalChatSessionJSONL): a session
// header line followed by one entry per line, so the transcript can be
// replayed or inspected without a second serialization format.
type chatSessionRecord struct {
	Version   int           `json:"version"`
	ID        string        `json:"id"`
	Title     string        `json:"title,omitempty"`
	Model     string        `json:"model"`
	Cwd       string        `json:"cwd,omitempty"`
	CreatedAt int64         `json:"createdAt"`
	UpdatedAt int64         `json:"updatedAt"`
	Messages  []ChatMessage `json:"messages"`
}

// newChatSessionID returns a gateway-generated id used both as the agentfacade
// chat session header and as the transcript file name.
func newChatSessionID() string {
	return "chat-" + randomHex(16)
}

// validChatSessionID keeps a client-provided id safe as a single file name.
func validChatSessionID(id string) bool {
	if id == "" || len(id) > 128 || id == "." || id == ".." {
		return false
	}
	for i, r := range id {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.'
		if !ok {
			return false
		}
		if i == 0 && (r == '.' || r == '-') {
			return false
		}
	}
	return true
}

func copyChatMessages(in []ChatMessage) []ChatMessage {
	out := make([]ChatMessage, len(in))
	for i, msg := range in {
		out[i] = ChatMessage{Role: msg.Role, Content: make([]ChatPart, len(msg.Content))}
		for j, part := range msg.Content {
			cp := part
			cp.Args = append(json.RawMessage(nil), part.Args...)
			cp.Result = append(json.RawMessage(nil), part.Result...)
			out[i].Content[j] = cp
		}
	}
	return out
}

// piSessionHeader is the first JSONL line, copied from pi's session-manager
// (type "session", version 3, id, ISO timestamp, cwd)
type piSessionHeader struct {
	Type      string `json:"type"`
	Version   int    `json:"version"`
	ID        string `json:"id"`
	Timestamp string `json:"timestamp"`
	Cwd       string `json:"cwd"`
}

// piSessionEntry is one JSONL line after the header. Only the fields this
// gateway reads or writes are modeled; unknown entry types are skipped on
// read so a pi-written extra line never breaks listing
// piProvider is the provider name written into model_change and assistant
// pi messages because this gateway is the provider from pi's point of view
const piProvider = "agentfacade"

// piSessionEntry is one JSONL line after the header. Only the fields this
// gateway reads or writes are modeled; unknown entry types are skipped on
// read so a pi-written extra line never breaks listing
type piSessionEntry struct {
	Type      string     `json:"type"`
	ID        string     `json:"id,omitempty"`
	ParentID  *string    `json:"parentId"`
	Timestamp string     `json:"timestamp,omitempty"`
	Message   *piMessage `json:"message,omitempty"`
	Name      string     `json:"name,omitempty"`
	Provider  string     `json:"provider,omitempty"`
	ModelID   string     `json:"modelId,omitempty"`
}

// piUsage mirrors pi's AssistantMessage usage block; this gateway does not
// record per-message usage on the chat wire shape so the counters stay zero
// instead of inventing numbers pi would read back as real billing data
type piUsage struct {
	Input       int64  `json:"input"`
	Output      int64  `json:"output"`
	CacheRead   int64  `json:"cacheRead"`
	CacheWrite  int64  `json:"cacheWrite"`
	TotalTokens int64  `json:"totalTokens"`
	Cost        piCost `json:"cost"`
}

type piCost struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cacheRead"`
	CacheWrite float64 `json:"cacheWrite"`
	Total      float64 `json:"total"`
}

// piMessage is pi's AgentMessage union flattened into one struct because Go
// has no union types; only the fields of the role in Role are populated
// user: content is a string or a part array, assistant: content is a part
// array plus api/provider/model/usage/stopReason, toolResult: toolCallId,
// toolName, content parts and isError, timestamp is epoch millis as a number
type piMessage struct {
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	Timestamp  json.RawMessage `json:"timestamp"`
	API        string          `json:"api,omitempty"`
	Provider   string          `json:"provider,omitempty"`
	Model      string          `json:"model,omitempty"`
	Usage      *piUsage        `json:"usage,omitempty"`
	StopReason string          `json:"stopReason,omitempty"`
	ToolCallID string          `json:"toolCallId,omitempty"`
	ToolName   string          `json:"toolName,omitempty"`
	IsError    bool            `json:"isError"`
}

// piPart is one content element of a pi message; the fields cover the pi
// part shapes plus the legacy wire part shapes so pre-pi jsonl lines still
// parse, and any other type is dropped by the converter on purpose
type piPart struct {
	Type       string          `json:"type"`
	Text       string          `json:"text,omitempty"`
	Thinking   string          `json:"thinking,omitempty"`
	ID         string          `json:"id,omitempty"`
	Name       string          `json:"name,omitempty"`
	Arguments  json.RawMessage `json:"arguments,omitempty"`
	ToolCallID string          `json:"toolCallId,omitempty"`
	ToolName   string          `json:"toolName,omitempty"`
	Args       json.RawMessage `json:"args,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	IsError    bool            `json:"isError,omitempty"`
}

func piMessageTimestamp(ms int64) json.RawMessage {
	if ms <= 0 {
		ms = time.Now().UnixMilli()
	}
	return json.RawMessage(strconv.FormatInt(ms, 10))
}

func piAssistantStopReason(parts []ChatPart) string {
	if n := len(parts); n > 0 && parts[n-1].Type == "tool-call" {
		return "toolUse"
	}
	return "stop"
}

// piToolResultText renders one stored tool result the way pi writes it
// inside a ToolResultMessage content part: plain text, never the JSON
// encoding of the value, because pi consumers read the text field directly
func piToolResultText(part ChatPart) string {
	// Result is authoritative because it carries the structured value the
	// replay path reads; Text is only a display copy that can go stale, so
	// preferring Text would silently replace the real result on disk
	if hasResult(part.Result) {
		return rawResultText(part.Result)
	}
	return part.Text
}

// piToolResultRaw rebuilds the stored result from pi tool-result text so
// the wire ChatPart keeps carrying the value in its Result field; a text
// that is itself a JSON object or array keeps that shape instead of being
// quoted into a string, which is how object results round-trip through pi
func piToolResultRaw(text string) json.RawMessage {
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		if json.Valid([]byte(trimmed)) {
			return json.RawMessage(trimmed)
		}
	}
	raw, err := json.Marshal(text)
	if err != nil {
		return json.RawMessage(`""`)
	}
	return raw
}

// chatMessageToPiMessages converts one wire message into the pi message(s)
// it occupies on disk: an assistant turn splits into the assistant message
// plus one toolResult message per tool-call part that already carries a
// result, because pi stores results as their own messages chained after
// the call instead of nesting them inside the call part
func chatMessageToPiMessages(msg ChatMessage, model string, ts int64) []piMessage {
	switch msg.Role {
	case "tool", "toolResult":
		var out []piMessage
		for _, part := range msg.Content {
			if part.Type != "tool-result" && part.Type != "tool-call" && part.Type != "text" && part.Type != "" {
				continue
			}
			out = append(out, piToolResultMessage(part, ts))
		}
		if len(out) == 0 {
			out = append(out, piToolResultMessage(ChatPart{Type: "tool-result"}, ts))
		}
		return out
	case "assistant":
		content := make([]json.RawMessage, 0, len(msg.Content))
		var results []piMessage
		for _, part := range msg.Content {
			switch part.Type {
			case "text", "":
				raw, _ := json.Marshal(map[string]string{"type": "text", "text": part.Text})
				content = append(content, raw)
			case "reasoning":
				raw, _ := json.Marshal(map[string]string{"type": "thinking", "thinking": part.Text})
				content = append(content, raw)
			case "tool-call":
				args, err := normalizeArgs(part.Args)
				if err != nil {
					args = json.RawMessage(`{}`)
				}
				// An empty call id can never be matched by a separate
				// toolResult entry on read-back, so splitting the result
				// out would turn this turn into an assistant message plus
				// a stray tool message; carry the result inline on the
				// call instead, which the reader reattaches to this part
				var inlineResult json.RawMessage
				if part.ToolCallID == "" {
					switch {
					case hasResult(part.Result):
						inlineResult = part.Result
					case part.Text != "":
						inlineResult = piToolResultRaw(part.Text)
					}
				}
				raw, _ := json.Marshal(struct {
					Type      string          `json:"type"`
					ID        string          `json:"id"`
					Name      string          `json:"name"`
					Arguments json.RawMessage `json:"arguments"`
					Result    json.RawMessage `json:"result,omitempty"`
					IsError   bool            `json:"isError,omitempty"`
				}{Type: "toolCall", ID: part.ToolCallID, Name: part.ToolName, Arguments: args, Result: inlineResult, IsError: part.IsError && inlineResult != nil})
				content = append(content, raw)
				if inlineResult == nil && (hasResult(part.Result) || part.Text != "") {
					resultPart := part
					resultPart.Type = "tool-result"
					results = append(results, piToolResultMessage(resultPart, ts))
				}
			case "tool-result":
				if part.ToolCallID == "" {
					// Same empty-id reasoning as calls above: keep the
					// part inside this turn instead of splitting it into
					// a standalone tool message on read-back
					content = append(content, piInlineToolResultPart(part))
				} else {
					results = append(results, piToolResultMessage(part, ts))
				}
			default:
				content = append(content, piPreservedPart(part))
			}
		}
		assistant := piMessage{
			Role:       "assistant",
			Timestamp:  piMessageTimestamp(ts),
			API:        piProvider,
			Provider:   piProvider,
			Model:      model,
			Usage:      &piUsage{},
			StopReason: piAssistantStopReason(msg.Content),
		}
		assistant.Content, _ = json.Marshal(content)
		return append([]piMessage{assistant}, results...)
	default:
		// user, system and any preserved role share the pi user content
		// shape because pi has no other text-bearing inbound message
		return []piMessage{{
			Role:      msg.Role,
			Content:   piUserContent(msg.Content),
			Timestamp: piMessageTimestamp(ts),
		}}
	}
}

func piToolResultMessage(part ChatPart, ts int64) piMessage {
	content, _ := json.Marshal([]map[string]string{{"type": "text", "text": piToolResultText(part)}})
	return piMessage{
		Role:       "toolResult",
		Content:    content,
		Timestamp:  piMessageTimestamp(ts),
		ToolCallID: part.ToolCallID,
		ToolName:   part.ToolName,
		IsError:    part.IsError,
	}
}

// piUserContent renders user parts as pi writes them: one text part becomes
// a bare string so a pi reader sees the common case without part ceremony,
// anything else stays an array to keep part boundaries and non-text parts
func piUserContent(parts []ChatPart) json.RawMessage {
	if len(parts) == 0 {
		return json.RawMessage(`""`)
	}
	if len(parts) == 1 && (parts[0].Type == "text" || parts[0].Type == "") {
		raw, _ := json.Marshal(parts[0].Text)
		return raw
	}
	out := make([]json.RawMessage, 0, len(parts))
	for _, part := range parts {
		switch part.Type {
		case "text", "":
			raw, _ := json.Marshal(map[string]string{"type": "text", "text": part.Text})
			out = append(out, raw)
		default:
			out = append(out, piPreservedPart(part))
		}
	}
	raw, _ := json.Marshal(out)
	return raw
}

// piInlineToolResultPart renders an empty-id tool-result part inside an
// assistant turn without splitting it into a separate toolResult entry,
// because read-back could never match the empty id to a call; the part
// keeps its text, result and error flag so the turn round-trips intact
func piInlineToolResultPart(part ChatPart) json.RawMessage {
	var result json.RawMessage
	if hasResult(part.Result) {
		result = part.Result
	}
	raw, _ := json.Marshal(struct {
		Type     string          `json:"type"`
		ToolName string          `json:"toolName,omitempty"`
		Text     string          `json:"text"`
		Result   json.RawMessage `json:"result,omitempty"`
		IsError  bool            `json:"isError,omitempty"`
	}{Type: "toolResult", ToolName: part.ToolName, Text: piToolResultText(part), Result: result, IsError: part.IsError})
	return raw
}

// piPreservedPart re-emits a non-text part from the raw JSON a caller kept
// in Result when its type matches, so a part this gateway does not model
// natively is written back as itself instead of an empty text part
func piPreservedPart(part ChatPart) json.RawMessage {
	if len(bytes.TrimSpace(part.Result)) > 0 {
		var probe struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(part.Result, &probe); err == nil && probe.Type == part.Type {
			return part.Result
		}
	}
	raw, _ := json.Marshal(map[string]string{"type": part.Type, "text": part.Text})
	return raw
}

// piParseLog carries optional diagnostics for lossy read-back conversions
// so dropping a part or a duplicate result is visible in the logs instead
// of silent. A nil log (or nil warn func) stays silent, which is how the
// internal preservation reads in save and cache-keep avoid warning on
// every turn for a conversion they immediately discard anyway
type piParseLog struct {
	warn    func(msg string, args ...any)
	dropped map[string]struct{}
}

func (l *piParseLog) droppedPart(partType string) {
	if l == nil || l.warn == nil {
		return
	}
	if l.dropped == nil {
		l.dropped = make(map[string]struct{})
	}
	if _, seen := l.dropped[partType]; seen {
		return
	}
	l.dropped[partType] = struct{}{}
	l.warn("agentchat chat session dropped unsupported part on read", "partType", partType)
}

func (l *piParseLog) duplicateToolResult(toolCallID string) {
	if l == nil || l.warn == nil {
		return
	}
	l.warn("agentchat chat session dropped duplicate tool result on read", "toolCallId", toolCallID)
}

// sessionParseLog builds the per-read piParseLog for panel-facing reads so
// each read warns once per unsupported part type it actually dropped
func (s *Service) sessionParseLog() *piParseLog {
	return &piParseLog{warn: s.runLogger().Warn}
}

// piContentParts converts pi content (bare string or part array) back into
// wire parts; assistant thinking becomes the wire reasoning part and
// toolCall becomes the wire tool-call part, while part types the wire
// shape cannot carry (image) are dropped here because keeping them would
// make the read-back session fail replay validation on the next chat turn;
// the drop warns once per part type through piParseLog when the caller
// passes one, so a transcript losing parts on read is visible in the logs

func piContentPartsWithLog(raw json.RawMessage, log *piParseLog) []ChatPart {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil
		}
		if text == "" {
			return nil
		}
		return []ChatPart{{Type: "text", Text: text}}
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(trimmed, &elems); err != nil {
		return nil
	}
	parts := make([]ChatPart, 0, len(elems))
	for _, elem := range elems {
		var p piPart
		if err := json.Unmarshal(elem, &p); err != nil {
			continue
		}
		switch p.Type {
		case "text":
			parts = append(parts, ChatPart{Type: "text", Text: p.Text})
		case "thinking", "reasoning":
			text := p.Thinking
			if text == "" {
				text = p.Text
			}
			parts = append(parts, ChatPart{Type: "reasoning", Text: text})
		case "toolCall", "tool-call":
			args := p.Arguments
			if len(bytes.TrimSpace(args)) == 0 {
				args = p.Args
			}
			if len(bytes.TrimSpace(args)) == 0 {
				args = json.RawMessage(`{}`)
			}
			id := p.ID
			if id == "" {
				id = p.ToolCallID
			}
			name := p.Name
			if name == "" {
				name = p.ToolName
			}
			part := ChatPart{Type: "tool-call", ToolCallID: id, ToolName: name, Args: append(json.RawMessage(nil), args...)}
			// a legacy inline result (pre-pi jsonl) stays on the part so
			// those files still read back with their result attached
			if hasResult(p.Result) {
				part.Result = append(json.RawMessage(nil), p.Result...)
				part.IsError = p.IsError
			}
			parts = append(parts, part)
		case "toolResult", "tool-result":
			part := ChatPart{Type: "tool-result", ToolCallID: p.ToolCallID, ToolName: p.ToolName, Text: p.Text, IsError: p.IsError}
			if hasResult(p.Result) {
				part.Result = append(json.RawMessage(nil), p.Result...)
			}
			parts = append(parts, part)
		default:
			// no wire field exists for this part type, so it cannot be
			// represented without breaking replay of the whole session;
			// the drop still warns once per type because write-back keeps
			// such parts on disk and silence here hides the loss
			log.droppedPart(p.Type)
			continue
		}
	}
	return parts
}

// piToolResultText extracts the text of a pi toolResult message content
// (string or text parts joined in order, because pi writers may split a
// result into several text parts)
func piToolResultPartsText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var text string
		_ = json.Unmarshal(trimmed, &text)
		return text
	}
	var elems []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &elems); err != nil {
		return ""
	}
	var b strings.Builder
	for _, elem := range elems {
		if elem.Type == "text" || elem.Type == "" {
			b.WriteString(elem.Text)
		}
	}
	return b.String()
}

// mergePiToolResult folds one pi toolResult message back into the wire
// shape: when an earlier assistant turn carries the matching tool-call it
// gains the result there, otherwise the result becomes a standalone tool
// message with a tool-result part so no result is ever dropped on read
// it finds the newest still-unmatched call because a cancelled turn can
// leave a call without a result and a later retry may reuse the same id

func mergePiToolResultWithLog(messages *[]ChatMessage, m piMessage, log *piParseLog) {
	text := piToolResultPartsText(m.Content)
	resultRaw := piToolResultRaw(text)
	// an empty id can never be matched to a call, so it stays standalone
	// instead of merging into an unrelated call that also lacks an id
	for i := len(*messages) - 1; i >= 0; i-- {
		msg := &(*messages)[i]
		if msg.Role != "assistant" {
			continue
		}
		for j := len(msg.Content) - 1; j >= 0; j-- {
			part := &msg.Content[j]
			if part.Type == "tool-call" && m.ToolCallID != "" && part.ToolCallID == m.ToolCallID && !hasResult(part.Result) {
				part.Result = resultRaw
				part.IsError = m.IsError
				return
			}
		}
	}
	// every matching call already carries a result, so this entry is a
	// duplicate of one already merged: keep the first result and drop
	// this one instead of overwriting, because a re-emitted result must
	// not rewrite the result the call originally completed with
	for i := len(*messages) - 1; i >= 0; i-- {
		msg := &(*messages)[i]
		if msg.Role != "assistant" {
			continue
		}
		for j := len(msg.Content) - 1; j >= 0; j-- {
			part := &msg.Content[j]
			if part.Type == "tool-call" && m.ToolCallID != "" && part.ToolCallID == m.ToolCallID {
				log.duplicateToolResult(m.ToolCallID)
				return
			}
		}
	}
	*messages = append(*messages, ChatMessage{
		Role: "tool",
		Content: []ChatPart{{
			Type:       "tool-result",
			ToolCallID: m.ToolCallID,
			ToolName:   m.ToolName,
			Text:       text,
			Result:     resultRaw,
			IsError:    m.IsError,
		}},
	})
}

// piTimestamp renders epoch millis the way pi writes entry timestamps
func piTimestamp(ms int64) string {
	if ms <= 0 {
		ms = time.Now().UnixMilli()
	}
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

// parsePiTimestamp accepts pi's ISO string timestamps and plain epoch millis
// so hand-written fixtures in either shape read back the same instants
func parsePiTimestamp(raw json.RawMessage) int64 {
	text := strings.TrimSpace(string(raw))
	if text == "" || text == "null" {
		return 0
	}
	if strings.HasPrefix(text, `"`) {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return 0
		}
		if ms, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return ms.UnixMilli()
		}
		return 0
	}
	if n, err := strconv.ParseInt(text, 10, 64); err == nil {
		return n
	}
	if f, err := strconv.ParseFloat(text, 64); err == nil {
		return int64(f)
	}
	return 0
}

func piEntryID(counter int) string {
	return fmt.Sprintf("%08x", counter)
}

// marshalChatSessionJSONL renders the record as pi-style JSONL: header,
// optional model_change and session_info, then one message entry chained by
// parentId. Entry ids are positional so a rewrite of an unchanged prefix
// keeps the same ids
func marshalChatSessionJSONL(rec chatSessionRecord) ([]byte, error) {
	cwd := rec.Cwd
	if cwd == "" {
		if wd, err := os.Getwd(); err == nil {
			cwd = wd
		}
	}
	created := rec.CreatedAt
	if created <= 0 {
		created = rec.UpdatedAt
	}
	updated := rec.UpdatedAt
	if updated < created {
		updated = created
	}
	var b strings.Builder
	header, err := json.Marshal(piSessionHeader{
		Type:      "session",
		Version:   piSessionVersion,
		ID:        rec.ID,
		Timestamp: piTimestamp(created),
		Cwd:       cwd,
	})
	if err != nil {
		return nil, err
	}
	b.Write(header)
	b.WriteByte('\n')
	counter := 0
	parent := ""
	writeEntry := func(entry piSessionEntry) error {
		counter++
		entry.ID = piEntryID(counter)
		if parent != "" {
			p := parent
			entry.ParentID = &p
		}
		raw, err := json.Marshal(entry)
		if err != nil {
			return err
		}
		parent = entry.ID
		b.Write(raw)
		b.WriteByte('\n')
		return nil
	}
	if rec.Model != "" {
		if err := writeEntry(piSessionEntry{Type: "model_change", Timestamp: piTimestamp(updated), Provider: piProvider, ModelID: rec.Model}); err != nil {
			return nil, err
		}
	}
	if title := strings.TrimSpace(rec.Title); title != "" {
		if err := writeEntry(piSessionEntry{Type: "session_info", Timestamp: piTimestamp(updated), Name: title}); err != nil {
			return nil, err
		}
	}
	for _, msg := range rec.Messages {
		// one wire message can occupy several pi entries because pi stores
		// each tool result as its own message behind the assistant turn
		for _, piMsg := range chatMessageToPiMessages(msg, rec.Model, updated) {
			m := piMsg
			if err := writeEntry(piSessionEntry{Type: "message", Timestamp: piTimestamp(updated), Message: &m}); err != nil {
				return nil, err
			}
		}
	}
	return []byte(b.String()), nil
}

// parseChatSessionJSONL reads one pi-style JSONL document. Corrupt lines
// after the header are skipped; a missing or invalid header is an error so
// list/read can treat the whole file as damaged. It also returns the leaf
// entry id and the entry count so rename can append a chained session_info
func parseChatSessionJSONL(data []byte) (chatSessionRecord, string, int, error) {
	return parseChatSessionJSONLWithLog(data, nil)
}

func parseChatSessionJSONLWithLog(data []byte, log *piParseLog) (chatSessionRecord, string, int, error) {
	lines := strings.Split(string(data), "\n")
	rec := chatSessionRecord{Version: chatSessionVersion, Messages: []ChatMessage{}}
	headerSeen := false
	leaf := ""
	entryCount := 0
	updated := int64(0)
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if !headerSeen {
			var header piSessionHeader
			if err := json.Unmarshal([]byte(line), &header); err != nil || header.Type != "session" || header.ID == "" {
				return chatSessionRecord{}, "", 0, fmt.Errorf("invalid chat session header")
			}
			rec.ID = header.ID
			rec.Cwd = header.Cwd
			rec.CreatedAt = parsePiTimestamp(json.RawMessage(strconv.Quote(header.Timestamp)))
			updated = rec.CreatedAt
			headerSeen = true
			continue
		}
		var entry piSessionEntry
		var rawEntry struct {
			Timestamp json.RawMessage `json:"timestamp"`
		}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			continue
		}
		if err := json.Unmarshal([]byte(line), &rawEntry); err == nil {
			if ts := parsePiTimestamp(rawEntry.Timestamp); ts > updated {
				updated = ts
			}
		}
		if entry.ID != "" {
			leaf = entry.ID
			entryCount++
		}
		switch entry.Type {
		case "message":
			if entry.Message != nil {
				if ts := parsePiTimestamp(entry.Message.Timestamp); ts > updated {
					updated = ts
				}
				if entry.Message.Role == "toolResult" {
					mergePiToolResultWithLog(&rec.Messages, *entry.Message, log)
				} else if entry.Message.Role != "" {
					parts := piContentPartsWithLog(entry.Message.Content, log)
					if parts == nil {
						parts = []ChatPart{}
					}
					rec.Messages = append(rec.Messages, ChatMessage{Role: entry.Message.Role, Content: parts})
					// a pi-written file may carry no model_change entry, so
					// the assistant model fills the record model only while
					// none was declared yet
					if rec.Model == "" && entry.Message.Model != "" {
						rec.Model = entry.Message.Model
					}
				}
			}
		case "session_info":
			if name := strings.TrimSpace(entry.Name); name != "" {
				rec.Title = name
			}
		case "model_change":
			if entry.ModelID != "" {
				rec.Model = entry.ModelID
			}
		}
	}
	if !headerSeen {
		return chatSessionRecord{}, "", 0, fmt.Errorf("invalid chat session header")
	}
	rec.UpdatedAt = updated
	if rec.UpdatedAt < rec.CreatedAt {
		rec.UpdatedAt = rec.CreatedAt
	}
	if rec.Messages == nil {
		rec.Messages = []ChatMessage{}
	}
	return rec, leaf, entryCount, nil
}

// lockChatSession serializes every mutation of one session transcript
// (save rewrite, rename append, archive move) because rename appends a
// session_info line to the file it read while save rewrites the whole
// file from its own prior read: without the lock, a rename landing
// between a save's prior read and its atomic replace is silently lost.
// Locks are never evicted because dropping one races its waiters, and
// the map grows by one small mutex per session id ever mutated
func (s *Service) lockChatSession(id string) func() {
	s.sessionLocksMu.Lock()
	if s.sessionLocks == nil {
		s.sessionLocks = make(map[string]*sync.Mutex)
	}
	lock, ok := s.sessionLocks[id]
	if !ok {
		lock = &sync.Mutex{}
		s.sessionLocks[id] = lock
	}
	s.sessionLocksMu.Unlock()
	lock.Lock()
	return lock.Unlock
}

// saveChatSession writes one session JSONL document atomically with
// owner-only permissions. Persistence failures are logged but never fail
// the chat turn. A prior title and creation time survive the rewrite
// because title lives in session_info entries inside the same file
func (s *Service) saveChatSession(id, model string, messages []ChatMessage) {
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" || !validChatSessionID(id) {
		return
	}
	// Serialize against rename and close on this session so the prior
	// read below and the atomic replace stay atomic as a unit
	unlock := s.lockChatSession(id)
	defer unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.runLogger().Warn("agentchat session mkdir failed", "sessionId", id, "error", err.Error())
		return
	}
	now := time.Now().UnixMilli()
	rec := chatSessionRecord{
		Version:   chatSessionVersion,
		ID:        id,
		Model:     model,
		CreatedAt: now,
		UpdatedAt: now,
		Messages:  copyChatMessages(messages),
	}
	path := filepath.Join(dir, id+chatSessionFileExt)
	if prior, err := readChatSessionFile(path); err == nil {
		if prior.CreatedAt > 0 {
			rec.CreatedAt = prior.CreatedAt
		}
		rec.Title = prior.Title
		rec.Cwd = prior.Cwd
	}
	data, err := marshalChatSessionJSONL(rec)
	if err != nil {
		s.runLogger().Warn("agentchat session encode failed", "sessionId", id, "error", err.Error())
		return
	}
	if err := writeChatSessionFileAtomic(dir, path, data); err != nil {
		s.runLogger().Warn("agentchat session write failed", "sessionId", id, "error", err.Error())
		return
	}
}

// writeChatSessionFileAtomic replaces path through a same-directory temp
// file so a crash mid-write never leaves a torn transcript
func writeChatSessionFileAtomic(dir, path string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".chat-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// chatSessionRecorder mirrors the panel adapter: stream frames become one
// assistant wire message appended to the request history. Its snapshot is what
// gets persisted after the SSE turn ends (including cancel/error partials).
type chatSessionRecorder struct {
	messages []ChatMessage
	parts    []ChatPart
}

func newChatSessionRecorder(initial []ChatMessage) *chatSessionRecorder {
	return &chatSessionRecorder{messages: copyChatMessages(initial)}
}

func (r *chatSessionRecorder) record(event string, payload any) {
	switch event {
	case "text_delta":
		if p, ok := payload.(deltaPayload); ok {
			r.appendTextPart("text", p.Delta)
		}
	case "reasoning_delta":
		if p, ok := payload.(deltaPayload); ok {
			r.appendTextPart("reasoning", p.Delta)
		}
	case "tool_call":
		if p, ok := payload.(toolCallPayload); ok {
			r.parts = append(r.parts, ChatPart{
				Type:       "tool-call",
				ToolCallID: p.ToolCallID,
				ToolName:   p.ToolName,
				Args:       append(json.RawMessage(nil), p.Args...),
			})
		}
	case "tool_result":
		if p, ok := payload.(toolResultPayload); ok {
			for i := len(r.parts) - 1; i >= 0; i-- {
				if r.parts[i].Type == "tool-call" && r.parts[i].ToolCallID == p.ToolCallID {
					raw, _ := json.Marshal(p.Result)
					r.parts[i].Result = raw
					r.parts[i].IsError = p.IsError
					break
				}
			}
		}
	}
}

func (r *chatSessionRecorder) appendTextPart(typ, delta string) {
	if delta == "" {
		return
	}
	if n := len(r.parts); n > 0 && r.parts[n-1].Type == typ {
		r.parts[n-1].Text += delta
		return
	}
	r.parts = append(r.parts, ChatPart{Type: typ, Text: delta})
}

func (r *chatSessionRecorder) snapshot() []ChatMessage {
	out := copyChatMessages(r.messages)
	if len(r.parts) > 0 {
		out = append(out, ChatMessage{Role: "assistant", Content: copyChatParts(r.parts)})
	}
	return out
}

func copyChatParts(in []ChatPart) []ChatPart {
	out := make([]ChatPart, len(in))
	for i, part := range in {
		cp := part
		cp.Args = append(json.RawMessage(nil), part.Args...)
		cp.Result = append(json.RawMessage(nil), part.Result...)
		out[i] = cp
	}
	return out
}
