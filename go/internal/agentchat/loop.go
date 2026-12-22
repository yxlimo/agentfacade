package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
)

const maxChatRequestBytes = 8 * 1024 * 1024

func writeJSONError(w http.ResponseWriter, status int, typ, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]string{"type": typ, "message": msg},
	})
}

func (s *Service) defaultScrubber(values []string) func(string) string {
	return func(text string) string {
		if s.ScrubCredential != nil {
			return s.ScrubCredential(text, values)
		}
		out := text
		for _, v := range values {
			if v != "" {
				out = strings.ReplaceAll(out, v, "[redacted]")
			}
		}
		return out
	}
}

func (s *Service) runLogger() logger {
	if s.Logger != nil {
		return s.Logger
	}
	return nopLogger{}
}

type nopLogger struct{}

func (nopLogger) Info(string, ...any)  {}
func (nopLogger) Warn(string, ...any)  {}
func (nopLogger) Error(string, ...any) {}

// ServeHTTP handles POST /admin/chat/stream: validate before SSE, then stream
// the bounded agent loop events.
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "POST is required")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxChatRequestBytes+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "cannot read request body")
		return
	}
	if len(body) > maxChatRequestBytes {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "request body is too large")
		return
	}
	var req ChatRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid JSON body: "+err.Error())
		return
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "model is required")
		return
	}
	sessionID := strings.TrimSpace(req.SessionID)
	if sessionID == "" {
		sessionID = newChatSessionID()
	}
	if !validChatSessionID(sessionID) {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid sessionId")
		return
	}
	if r.Header == nil {
		r.Header = make(http.Header)
	}
	r.Header.Set("agentfacade-session-id", sessionID)
	converted, err := convertMessages(req.Messages)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}
	maxSteps := req.MaxSteps
	if maxSteps <= 0 {
		maxSteps = defaultMaxSteps
	}
	if maxSteps > maxStepsCap {
		maxSteps = maxStepsCap
	}
	execMode := strings.ToLower(strings.TrimSpace(req.ExecutionMode))
	if execMode == "" {
		execMode = strings.ToLower(strings.TrimSpace(s.ExecutionMode))
	}
	if execMode == "" {
		execMode = "parallel"
	}
	if execMode != "parallel" && execMode != "sequential" {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "executionMode must be parallel or sequential")
		return
	}

	values := []string{}
	if s.CredentialValues != nil {
		values = s.CredentialValues(r.Context())
	}
	scrub := s.defaultScrubber(values)

	if s.Admin == nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "chat admin service is not configured")
		return
	}
	info, err := s.Admin.ModelInfo(r.Context(), model)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", scrub("model lookup failed: "+err.Error()))
		return
	}
	if !info.Exists {
		writeJSONError(w, http.StatusNotFound, "invalid_request_error", scrub("model not found: "+model))
		return
	}
	if !info.SupportsTools {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", scrub("model "+model+" does not support tool calling"))
		return
	}
	if s.Models == nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "chat model streamer is not configured")
		return
	}
	out, err := newOutputStore(s.OutputDir)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot prepare output directory")
		return
	}
	// The store owns its directory when no OutputDir is configured; without
	// this the run would leave truncated outputs behind for good
	defer out.close()
	reg, mcp, err := s.buildRegistry(r.Context(), r, out, scrub)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", scrub("cannot build tool registry: "+err.Error()))
		return
	}
	_ = mcp

	runID := newRunID()
	sse := newSSE(w)
	recorder := newChatSessionRecorder(req.Messages)
	sse.onEvent = recorder.record
	defer func() { s.saveChatSession(sessionID, model, recorder.snapshot()) }()
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	s.runLogger().Info("agentchat run start", "runId", runID, "sessionId", sessionID, "model", model, "tools", len(reg.tools), "maxSteps", maxSteps)
	sse.write("start", startPayload{SessionID: sessionID, RunID: runID, Model: scrub(model)})

	ctx := r.Context()
	history := converted.messages
	system := joinSystemPrompts(converted.system, chatSystemPrompt(reg))
	var usage runUsage
	finishReason := "stop"

	// The panel's optional reasoning level maps onto the normalized effort
	// face: an off-intent level turns thinking off explicitly, any other
	// non-empty level asks for visible reasoning at that depth, and empty
	// leaves both flags unset so the upstream default applies
	effort := strings.ToLower(strings.TrimSpace(req.Effort))
	thinkOff := effort == "none" || effort == "off" || effort == "disabled"
	if thinkOff {
		effort = "none"
	}
	thinking := effort != "" && !thinkOff
	finish := func(reason string) {
		sse.write("finish", finishPayload{Reason: reason, Usage: usage.payload()})
		s.runLogger().Info("agentchat run finish", "runId", runID, "reason", reason,
			"inputTokens", usage.input, "outputTokens", usage.output)
	}

	for stepIdx := 1; stepIdx <= maxSteps; stepIdx++ {
		if ctx.Err() != nil {
			finish("cancelled")
			return
		}
		sse.write("step", stepPayload{Index: stepIdx})
		irReq := &ir.Request{
			Model:    model,
			System:   system,
			Messages: history,
			Tools:    reg.irTools(),
			Stream:   true,
			Effort:   effort,
			Thinking: thinking,
			ThinkOff: thinkOff,
		}
		encoded, _, encErr := dialect.NewEncoder(dialect.DialectChat).EncodeRequest(irReq)
		if encErr != nil {
			sse.write("error", errorPayload{Type: "internal_error", Message: scrub("encode request: " + encErr.Error())})
			finishReason = ""
			break
		}
		acc := newStepAccumulator(values, scrub)
		streamErr := s.Models.StreamChat(ctx, model, encoded, r.Header, func(ev ir.Event) error {
			handleIRStreamEvent(ev, acc, sse, scrub)
			return nil
		})
		// The scrubber holds back a tail that could still complete a
		// credential; release it once the stream ended so both the panel and
		// the history see the whole answer
		textTail, thinkTail := acc.flushStreams()
		if textTail != "" {
			sse.write("text_delta", deltaPayload{Delta: textTail})
		}
		if thinkTail != "" {
			sse.write("reasoning_delta", deltaPayload{Delta: thinkTail})
		}
		if ctx.Err() != nil {
			finish("cancelled")
			return
		}
		if acc.hasUsage {
			usage.mergeStep(acc.usage)
		}
		if streamErr != nil || acc.stepErr != "" {
			msg := acc.stepErr
			if msg == "" && streamErr != nil {
				msg = streamErr.Error()
			}
			if msg == "" {
				msg = "upstream model error"
			}
			sse.write("error", errorPayload{Type: "upstream_error", Message: scrub(msg)})
			finishReason = ""
			break
		}

		if len(acc.calls) == 0 {
			finish("stop")
			return
		}
		plans := normalizeToolCalls(acc.calls, stepIdx)
		for _, p := range plans {
			sse.write("tool_call", toolCallPayload{
				ToolCallID: p.ID,
				ToolName:   p.Name,
				Args:       scrubJSONArgs(p.Args, scrub),
			})
		}

		results := make([]toolResult, len(plans))
		if acc.stop == "length" {
			// A truncated assistant turn must not execute half-formed calls;
			// every call still gets an isError result so history stays valid.
			for i, p := range plans {
				results[i] = toolResult{
					CallID:  p.ID,
					Name:    p.Name,
					Text:    "Tool call not executed because the model response was truncated (stop reason: length)",
					IsError: true,
				}
			}
		} else {
			s.runToolCalls(ctx, reg, plans, execMode, out, scrub, results)
			if ctx.Err() != nil {
				finish("cancelled")
				return
			}
		}
		for _, res := range results {
			sse.write("tool_result", toolResultPayload{
				ToolCallID: res.CallID,
				ToolName:   res.Name,
				Result:     res.Text,
				IsError:    res.IsError,
			})
		}

		assistantParts := make([]ir.Part, 0, len(plans)+2)
		// Scrubbed once more as a whole: the stream scrubber already redacts
		// each delta, and this catches anything that only became contiguous
		// when the pieces were joined
		if text := scrub(acc.text.String()); text != "" {
			assistantParts = append(assistantParts, ir.Part{Kind: ir.Text, Text: text})
		}
		if thinking := scrub(acc.thinking.String()); thinking != "" {
			assistantParts = append(assistantParts, ir.Part{Kind: ir.Thinking, Text: thinking})
		}
		for i, p := range plans {
			argsForHistory := scrubJSONArgs(p.Args, scrub)
			if !json.Valid(argsForHistory) {
				argsForHistory = json.RawMessage(`{}`)
			}
			assistantParts = append(assistantParts, ir.Part{Kind: ir.ToolCall, ID: p.ID, Name: p.Name, Args: argsForHistory})
			_ = i
		}
		history = append(history, ir.Message{Role: "assistant", Parts: assistantParts})
		for _, res := range results {
			history = append(history, ir.Message{Role: "tool", Parts: []ir.Part{{
				Kind:    ir.ToolResult,
				CallID:  res.CallID,
				Name:    res.Name,
				Text:    res.Text,
				IsError: res.IsError,
			}}})
		}
		if stepIdx == maxSteps {
			finish("max-steps")
			return
		}
	}
	if finishReason == "" {
		return
	}
	finish(finishReason)
}

type stepAccumulator struct {
	text       strings.Builder
	thinking   strings.Builder
	textScrub  *streamScrubber
	thinkScrub *streamScrubber
	calls      []*toolCallAccum
	stop       string
	stepErr    string
	usage      ir.Usage
	hasUsage   bool
}

// newStepAccumulator gives each streamed text kind its own scrubber: a secret
// split across two deltas of the same kind must not survive, and text and
// reasoning arrive on separate channels
func newStepAccumulator(values []string, scrub func(string) string) *stepAccumulator {
	return &stepAccumulator{
		textScrub:  newStreamScrubber(values, scrub),
		thinkScrub: newStreamScrubber(values, scrub),
	}
}

// flushStreams releases the held tail of both streams; call it once the model
// stream of this step finished
func (acc *stepAccumulator) flushStreams() (string, string) {
	text := acc.textScrub.flush()
	thinking := acc.thinkScrub.flush()
	if text != "" {
		acc.text.WriteString(text)
	}
	if thinking != "" {
		acc.thinking.WriteString(thinking)
	}
	return text, thinking
}

type toolCallAccum struct {
	ID   string
	Name string
	args strings.Builder
}

func handleIRStreamEvent(ev ir.Event, acc *stepAccumulator, sse *sseWriter, scrub func(string) string) {
	switch ev.Kind {
	case ir.KText:
		text := acc.textScrub.push(ev.Text)
		if text == "" {
			return
		}
		acc.text.WriteString(text)
		sse.write("text_delta", deltaPayload{Delta: text})
	case ir.KThink:
		text := acc.thinkScrub.push(ev.Text)
		if text == "" {
			return
		}
		acc.thinking.WriteString(text)
		sse.write("reasoning_delta", deltaPayload{Delta: text})
	case ir.KToolStart:
		id := strings.TrimSpace(ev.ID)
		name := strings.TrimSpace(ev.Name)
		if id == "" {
			if len(acc.calls) > 0 {
				last := acc.calls[len(acc.calls)-1]
				if last.Name == "" || last.Name == name {
					if name != "" {
						last.Name = name
					}
				}
			} else if name != "" {
				acc.calls = append(acc.calls, &toolCallAccum{Name: name})
			}
			return
		}
		for _, existing := range acc.calls {
			if existing.ID == id {
				if name != "" {
					existing.Name = name
				}
				return
			}
		}
		acc.calls = append(acc.calls, &toolCallAccum{ID: id, Name: name})
	case ir.KToolArgs:
		id := strings.TrimSpace(ev.ID)
		var target *toolCallAccum
		if id != "" {
			for i := len(acc.calls) - 1; i >= 0; i-- {
				if acc.calls[i].ID == id {
					target = acc.calls[i]
					break
				}
			}
		}
		if target == nil && len(acc.calls) > 0 {
			target = acc.calls[len(acc.calls)-1]
		}
		if target == nil {
			target = &toolCallAccum{ID: id, Name: strings.TrimSpace(ev.Name)}
			acc.calls = append(acc.calls, target)
		}
		if ev.Text != "" {
			target.args.WriteString(ev.Text)
		}
	case ir.KStop:
		acc.stop = ev.Stop
	case ir.KUsage:
		mergeStepUsage(&acc.usage, ev.Usage)
		acc.hasUsage = true
	case ir.KError:
		if acc.stepErr == "" {
			msg := strings.TrimSpace(ev.Text)
			if msg == "" {
				msg = strings.TrimSpace(ev.Code)
			}
			if msg == "" {
				msg = "upstream model error"
			}
			acc.stepErr = msg
		}
	}
}

func mergeStepUsage(dst *ir.Usage, src ir.Usage) {
	maxInto := func(a *int, b int) {
		if b > *a {
			*a = b
		}
	}
	maxInto(&dst.Input, src.Input)
	maxInto(&dst.Output, src.Output)
	maxInto(&dst.Reasoning, src.Reasoning)
	maxInto(&dst.CacheRead, src.CacheRead)
	maxInto(&dst.CacheWrite, src.CacheWrite)
	maxInto(&dst.CacheWrite1h, src.CacheWrite1h)
}

type toolPlan struct {
	ID        string
	Name      string
	Args      json.RawMessage
	ArgsValid bool
}

func normalizeToolCalls(calls []*toolCallAccum, step int) []toolPlan {
	out := make([]toolPlan, 0, len(calls))
	for i, c := range calls {
		id := strings.TrimSpace(c.ID)
		if id == "" {
			id = fmt.Sprintf("call_%d_%d", step, i+1)
		}
		name := strings.TrimSpace(c.Name)
		raw := strings.TrimSpace(c.args.String())
		if raw == "" {
			raw = "{}"
		}
		args := json.RawMessage(raw)
		valid := true
		var probe map[string]json.RawMessage
		if err := json.Unmarshal([]byte(raw), &probe); err != nil || probe == nil {
			valid = false
			args = json.RawMessage(`{}`)
		} else {
			var compact bytes.Buffer
			if json.Compact(&compact, []byte(raw)) == nil {
				args = json.RawMessage(compact.Bytes())
			}
		}
		out = append(out, toolPlan{ID: id, Name: name, Args: args, ArgsValid: valid})
	}
	return out
}

type toolResult struct {
	CallID  string
	Name    string
	Text    string
	IsError bool
}

func (s *Service) runToolCalls(parent context.Context, reg *Registry, plans []toolPlan, mode string, out *outputStore, scrub func(string) string, results []toolResult) {
	runOne := func(i int) {
		results[i] = s.executeToolPlan(parent, reg, plans[i], out, scrub)
	}
	if mode == "sequential" {
		for i := range plans {
			if parent.Err() != nil {
				return
			}
			runOne(i)
		}
		return
	}
	var wg sync.WaitGroup
	for i := range plans {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if parent.Err() != nil {
				results[idx] = toolResult{CallID: plans[idx].ID, Name: plans[idx].Name}
				return
			}
			runOne(idx)
		}(i)
	}
	wg.Wait()
}

func (s *Service) executeToolPlan(parent context.Context, reg *Registry, plan toolPlan, out *outputStore, scrub func(string) string) toolResult {
	res := toolResult{CallID: plan.ID, Name: plan.Name}
	if !plan.ArgsValid {
		res.Text = "invalid tool arguments: model produced a non-object JSON value"
		res.IsError = true
		return res
	}
	tool, ok := reg.byName[plan.Name]
	if !ok || plan.Name == "" {
		res.Text = "unknown tool: " + plan.Name
		res.IsError = true
		return res
	}
	timeout := s.ToolTimeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	started := time.Now()
	var text string
	var isError bool
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				text = "tool panicked"
				isError = true
			}
		}()
		text, isError = tool.execute(ctx, plan.Args)
	}()
	if parent.Err() != nil {
		return res
	}
	if ctx.Err() == context.DeadlineExceeded {
		text = "tool " + plan.Name + " timed out after " + timeout.String()
		isError = true
	}
	limited := applyResultLimits(out, tool.LimitKind, text, scrub)
	res.Text = limited
	res.IsError = isError
	// The timing and the origin names are what makes a slow or failing tool
	// diagnosable from the log alone; the error summary is scrubbed because a
	// tool error may quote the credential it was called with
	logArgs := []any{"tool", plan.Name, "kind", tool.Kind, "isError", isError,
		"durationMs", time.Since(started).Milliseconds()}
	if tool.ServerID != "" {
		logArgs = append(logArgs, "server", tool.ServerID, "remoteTool", tool.RemoteName)
	}
	if isError {
		logArgs = append(logArgs, "errorSummary", summarizeLogText(text, scrub))
	}
	s.runLogger().Info("agentchat tool call", logArgs...)
	return res
}

// summarizeLogText bounds one log field: tool errors can be long upstream
// dumps, and they may quote the credential the tool was called with
func summarizeLogText(text string, scrub func(string) string) string {
	trimmed := strings.TrimSpace(text)
	if scrub != nil {
		trimmed = scrub(trimmed)
	}
	const maxLogText = 200
	if len(trimmed) > maxLogText {
		return headValidUTF8(trimmed, maxLogText) + "..."
	}
	return trimmed
}

// scrubJSONArgs walks JSON strings and redacts credentials before args leave
// over SSE or re-enter model history.
func scrubJSONArgs(raw json.RawMessage, scrub func(string) string) json.RawMessage {
	if scrub == nil {
		return raw
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return json.RawMessage(`{}`)
	}
	var walk func(any) any
	walk = func(node any) any {
		switch x := node.(type) {
		case string:
			return scrub(x)
		case []any:
			out := make([]any, len(x))
			for i, item := range x {
				out[i] = walk(item)
			}
			return out
		case map[string]any:
			out := make(map[string]any, len(x))
			for k, item := range x {
				out[k] = walk(item)
			}
			return out
		default:
			return node
		}
	}
	encoded, err := json.Marshal(walk(v))
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(encoded)
}

var _ = errors.Is
var _ = time.Second
