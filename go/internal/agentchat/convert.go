package agentchat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"agentfacade/internal/ir"
)

type convertedRequest struct {
	system   string
	messages []ir.Message
}

// convertMessages turns the chat panel wire shape into normalized IR history.
// Replayed tool-call parts carry optional result/isError and become a tool
// turn immediately after their assistant turn.
func convertMessages(in []ChatMessage) (convertedRequest, error) {
	var out convertedRequest
	var systemParts []string
	for i, msg := range in {
		role := strings.TrimSpace(msg.Role)
		if role == "" {
			return out, fmt.Errorf("messages[%d].role is required", i)
		}
		if len(msg.Content) == 0 {
			return out, fmt.Errorf("messages[%d].content must be a non-empty array", i)
		}
		switch role {
		case "system":
			for j, part := range msg.Content {
				if part.Type != "text" {
					return out, fmt.Errorf("messages[%d].content[%d]: system parts must be text", i, j)
				}
				if part.Text != "" {
					systemParts = append(systemParts, part.Text)
				}
			}
		case "user":
			parts := make([]ir.Part, 0, len(msg.Content))
			for j, part := range msg.Content {
				if part.Type != "text" {
					return out, fmt.Errorf("messages[%d].content[%d]: user parts must be text", i, j)
				}
				if part.Text != "" {
					parts = append(parts, ir.Part{Kind: ir.Text, Text: part.Text})
				}
			}
			if len(parts) > 0 {
				out.messages = append(out.messages, ir.Message{Role: "user", Parts: parts})
			}
		case "assistant":
			parts := make([]ir.Part, 0, len(msg.Content))
			var toolResults []ir.Message
			for j, part := range msg.Content {
				switch part.Type {
				case "text":
					if part.Text != "" {
						parts = append(parts, ir.Part{Kind: ir.Text, Text: part.Text})
					}
				case "reasoning":
					if part.Text != "" {
						parts = append(parts, ir.Part{Kind: ir.Thinking, Text: part.Text})
					}
				case "tool-call":
					callID := strings.TrimSpace(part.ToolCallID)
					name := strings.TrimSpace(part.ToolName)
					if callID == "" || name == "" {
						return out, fmt.Errorf("messages[%d].content[%d]: tool-call requires toolCallId and toolName", i, j)
					}
					args, err := normalizeArgs(part.Args)
					if err != nil {
						return out, fmt.Errorf("messages[%d].content[%d]: %v", i, j, err)
					}
					parts = append(parts, ir.Part{Kind: ir.ToolCall, ID: callID, Name: name, Args: args})
					if hasResult(part.Result) {
						toolResults = append(toolResults, ir.Message{
							Role: "tool",
							Parts: []ir.Part{{
								Kind:    ir.ToolResult,
								CallID:  callID,
								Name:    name,
								Text:    rawResultText(part.Result),
								IsError: part.IsError,
							}},
						})
					}
				default:
					return out, fmt.Errorf("messages[%d].content[%d]: unsupported assistant part type %q", i, j, part.Type)
				}
			}
			if len(parts) > 0 {
				out.messages = append(out.messages, ir.Message{Role: "assistant", Parts: parts})
			}
			out.messages = append(out.messages, toolResults...)
		case "tool":
			parts := make([]ir.Part, 0, len(msg.Content))
			for j, part := range msg.Content {
				if part.Type != "tool-result" && part.Type != "text" {
					return out, fmt.Errorf("messages[%d].content[%d]: tool parts must be tool-result", i, j)
				}
				callID := strings.TrimSpace(part.ToolCallID)
				if callID == "" {
					return out, fmt.Errorf("messages[%d].content[%d]: tool-result requires toolCallId", i, j)
				}
				text := part.Text
				if part.Type == "tool-result" {
					if hasResult(part.Result) {
						text = rawResultText(part.Result)
					}
				}
				parts = append(parts, ir.Part{
					Kind:    ir.ToolResult,
					CallID:  callID,
					Name:    part.ToolName,
					Text:    text,
					IsError: part.IsError,
				})
			}
			out.messages = append(out.messages, ir.Message{Role: "tool", Parts: parts})
		default:
			return out, fmt.Errorf("messages[%d]: unsupported role %q", i, role)
		}
	}
	// Upstreams reject the whole request when a tool call has no result or a
	// result belongs to no call, which is exactly what a cancelled turn leaves
	// behind, so the converted history is repaired before it is sent
	out.messages = normalizeToolPairing(out.messages)
	out.system = strings.Join(systemParts, "\n\n")
	return out, nil
}

func hasResult(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte(`""`))
}

func rawResultText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return s
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, trimmed); err == nil {
		return buf.String()
	}
	return string(trimmed)
}

func normalizeArgs(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage(`{}`), nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, fmt.Errorf("args must be a JSON object")
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, trimmed); err != nil {
		return nil, fmt.Errorf("args must be a JSON object")
	}
	return json.RawMessage(buf.Bytes()), nil
}
