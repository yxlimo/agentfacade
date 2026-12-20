package agentchat

import (
	"fmt"
	"strings"

	"agentfacade/internal/ir"
)

// missingToolResultText answers a call that never produced a result. The text
// must say the work did not happen: an empty result would read as "the tool ran
// and printed nothing"
const missingToolResultText = "Tool call did not return a result: the run was cancelled or the result was lost"

// duplicateToolCallText answers a call whose id repeated an earlier one. Both
// calls cannot share one exchange upstream, so the repeat is answered apart
const duplicateToolCallText = "Tool call was not executed separately: its id duplicated an earlier call in the conversation"

// normalizeToolPairing makes a converted history a legal tool exchange: every
// assistant tool call gets exactly one result, and no result refers to a call
// that does not exist. A cancelled turn leaves a call without a result behind,
// and upstreams reject the whole request over it.
//
// Rules, in order:
//  1. a repeated call id is retagged as <id>#n, so both calls stay addressable
//  2. a result whose call does not exist is dropped: the text is still visible
//     in the panel, and an orphan result would be rejected upstream
//  3. a second result for one call id is dropped; the first one wins
//  4. a call without a result is answered with an isError result placed right
//     after the assistant turn that issued it
func normalizeToolPairing(msgs []ir.Message) []ir.Message {
	calls := map[string]bool{}
	callNames := map[string]string{}
	answered := map[string]bool{}
	for i := range msgs {
		if strings.TrimSpace(msgs[i].Role) != "assistant" {
			continue
		}
		for j := range msgs[i].Parts {
			part := &msgs[i].Parts[j]
			if part.Kind != ir.ToolCall {
				continue
			}
			id := strings.TrimSpace(part.ID)
			if id == "" {
				continue
			}
			for calls[id] {
				id = nextCallID(id, calls)
			}
			part.ID = id
			calls[id] = true
			callNames[id] = part.Name
		}
	}

	out := make([]ir.Message, 0, len(msgs))
	for _, msg := range msgs {
		role := strings.TrimSpace(msg.Role)
		parts := make([]ir.Part, 0, len(msg.Parts))
		for _, part := range msg.Parts {
			switch part.Kind {
			case ir.ToolResult:
				callID := strings.TrimSpace(part.CallID)
				if !calls[callID] || answered[callID] {
					continue
				}
				// Only the first result of a call is part of the exchanged
				// history; a duplicate would be a second answer upstream
				answered[callID] = true
			}
			parts = append(parts, part)
		}
		if len(parts) == 0 && role == "tool" {
			continue
		}
		out = append(out, ir.Message{Role: msg.Role, Parts: parts})

	}

	// Second pass: any call that still has no result anywhere gets a synthetic
	// one. It is appended right after the assistant turn instead of interleaved
	// into the existing tool group, so message order stays untouched
	repaired := make([]ir.Message, 0, len(out)+2)
	for _, msg := range out {
		repaired = append(repaired, msg)
		if strings.TrimSpace(msg.Role) != "assistant" {
			continue
		}
		group := make([]ir.Message, 0, 2)
		for _, part := range msg.Parts {
			if part.Kind != ir.ToolCall || answered[part.ID] {
				continue
			}
			answered[part.ID] = true
			text := missingToolResultText
			if strings.Contains(part.ID, "#") {
				text = duplicateToolCallText
			}
			group = append(group, ir.Message{Role: "tool", Parts: []ir.Part{{
				Kind:    ir.ToolResult,
				CallID:  part.ID,
				Name:    callNames[part.ID],
				Text:    text,
				IsError: true,
			}}})
		}
		repaired = append(repaired, group...)
	}
	return repaired
}

func nextCallID(id string, taken map[string]bool) string {
	for n := 2; ; n++ {
		candidate := fmt.Sprintf("%s#%d", id, n)
		if !taken[candidate] {
			return candidate
		}
	}
}
