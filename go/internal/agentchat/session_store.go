package agentchat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const chatSessionVersion = 1

// chatSessionRecord is the JSON document stored under <dataDir>/chats/<id>.json.
// Messages use the same wire shape the panel sends, so a saved transcript can
// be replayed or inspected without a second serialization format.
type chatSessionRecord struct {
	Version   int           `json:"version"`
	ID        string        `json:"id"`
	Model     string        `json:"model"`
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

// saveChatSession writes one session document atomically with owner-only
// permissions. Persistence failures are logged but never fail the chat turn.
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
	path := filepath.Join(dir, id+".json")
	if raw, err := os.ReadFile(path); err == nil {
		var prior chatSessionRecord
		if json.Unmarshal(raw, &prior) == nil && prior.CreatedAt > 0 {
			rec.CreatedAt = prior.CreatedAt
		}
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		s.runLogger().Warn("agentchat session encode failed", "sessionId", id, "error", err.Error())
		return
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".chat-*.tmp")
	if err != nil {
		s.runLogger().Warn("agentchat session temp failed", "sessionId", id, "error", err.Error())
		return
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
		s.runLogger().Warn("agentchat session chmod failed", "sessionId", id, "error", err.Error())
		return
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		s.runLogger().Warn("agentchat session write failed", "sessionId", id, "error", err.Error())
		return
	}
	if err := tmp.Close(); err != nil {
		s.runLogger().Warn("agentchat session close failed", "sessionId", id, "error", err.Error())
		return
	}
	if err := os.Rename(tmpName, path); err != nil {
		s.runLogger().Warn("agentchat session rename failed", "sessionId", id, "error", err.Error())
		return
	}
	cleanup = false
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
