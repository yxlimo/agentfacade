package agentchat

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
type piSessionEntry struct {
	Type      string       `json:"type"`
	ID        string       `json:"id,omitempty"`
	ParentID  *string      `json:"parentId"`
	Timestamp string       `json:"timestamp,omitempty"`
	Message   *ChatMessage `json:"message,omitempty"`
	Name      string       `json:"name,omitempty"`
	ModelID   string       `json:"modelId,omitempty"`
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
		if err := writeEntry(piSessionEntry{Type: "model_change", Timestamp: piTimestamp(updated), ModelID: rec.Model}); err != nil {
			return nil, err
		}
	}
	if title := strings.TrimSpace(rec.Title); title != "" {
		if err := writeEntry(piSessionEntry{Type: "session_info", Timestamp: piTimestamp(updated), Name: title}); err != nil {
			return nil, err
		}
	}
	for _, msg := range rec.Messages {
		m := msg
		if err := writeEntry(piSessionEntry{Type: "message", Timestamp: piTimestamp(updated), Message: &m}); err != nil {
			return nil, err
		}
	}
	return []byte(b.String()), nil
}

// parseChatSessionJSONL reads one pi-style JSONL document. Corrupt lines
// after the header are skipped; a missing or invalid header is an error so
// list/read can treat the whole file as damaged. It also returns the leaf
// entry id and the entry count so rename can append a chained session_info
func parseChatSessionJSONL(data []byte) (chatSessionRecord, string, int, error) {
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
				rec.Messages = append(rec.Messages, *entry.Message)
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

// saveChatSession writes one session JSONL document atomically with
// owner-only permissions. Persistence failures are logged but never fail
// the chat turn. A prior title and creation time survive the rewrite
// because title lives in session_info entries inside the same file
func (s *Service) saveChatSession(id, model string, messages []ChatMessage) {
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" || !validChatSessionID(id) {
		return
	}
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
