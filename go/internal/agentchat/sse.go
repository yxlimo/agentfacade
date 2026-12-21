package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"agentfacade/internal/ir"
)

// sseWriter emits named SSE events with one JSON payload per event.
type sseWriter struct {
	w       http.ResponseWriter
	flusher http.Flusher
	mu      sync.Mutex
	closed  bool
	onEvent func(event string, payload any)
}

func newSSE(w http.ResponseWriter) *sseWriter {
	flusher, _ := w.(http.Flusher)
	return &sseWriter{w: w, flusher: flusher}
}

func (s *sseWriter) write(event string, payload any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	if s.onEvent != nil {
		s.onEvent(event, payload)
	}
	data, err := json.Marshal(payload)
	if err != nil {
		data = []byte(`{}`)
	}
	var buf bytes.Buffer
	buf.WriteString("event: ")
	buf.WriteString(event)
	buf.WriteString("\ndata: ")
	buf.Write(data)
	buf.WriteString("\n\n")
	if _, werr := s.w.Write(buf.Bytes()); werr != nil {
		// The client went away; stop trying to write and let ctx cancel the run.
		s.closed = true
		return
	}
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

type startPayload struct {
	SessionID string `json:"sessionId,omitempty"`
	RunID     string `json:"runId"`
	Model     string `json:"model"`
	Text      string `json:"text,omitempty"`
}

type deltaPayload struct {
	Delta string `json:"delta"`
}

type toolCallPayload struct {
	ToolCallID string          `json:"toolCallId"`
	ToolName   string          `json:"toolName"`
	Args       json.RawMessage `json:"args"`
}

type toolResultPayload struct {
	ToolCallID string `json:"toolCallId"`
	ToolName   string `json:"toolName"`
	Result     string `json:"result"`
	IsError    bool   `json:"isError"`
}

type stepPayload struct {
	Index int `json:"index"`
}

type usagePayload struct {
	InputTokens      int `json:"inputTokens"`
	OutputTokens     int `json:"outputTokens"`
	ReasoningTokens  int `json:"reasoningTokens"`
	CacheReadTokens  int `json:"cacheReadTokens"`
	CacheWriteTokens int `json:"cacheWriteTokens"`
}

type finishPayload struct {
	Reason string       `json:"reason"`
	Usage  usagePayload `json:"usage"`
}

type errorPayload struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

// runUsage merges event usage without double-counting partial reports.
type runUsage struct {
	input      int
	output     int
	reasoning  int
	cacheRead  int
	cacheWrite int
}

func (u *runUsage) mergeStep(step ir.Usage) {
	maxInt := func(a, b int) int {
		if b > a {
			return b
		}
		return a
	}
	u.input += maxInt(0, step.Input)
	u.output += maxInt(0, step.Output)
	u.reasoning += maxInt(0, step.Reasoning)
	u.cacheRead += maxInt(0, step.CacheRead)
	u.cacheWrite += maxInt(0, step.CacheWrite+step.CacheWrite1h)
}

func (u runUsage) payload() usagePayload {
	return usagePayload{
		InputTokens:      u.input,
		OutputTokens:     u.output,
		ReasoningTokens:  u.reasoning,
		CacheReadTokens:  u.cacheRead,
		CacheWriteTokens: u.cacheWrite,
	}
}

// newRunID makes an opaque per-run identifier; no request or client data.
func newRunID() string {
	return "run-" + strconv.FormatInt(time.Now().UnixNano(), 36) + "-" + randomHex(8)
}

func contextErr(ctx context.Context) error {
	if ctx == nil {
		return nil
	}
	return ctx.Err()
}

var _ = fmt.Sprintf
