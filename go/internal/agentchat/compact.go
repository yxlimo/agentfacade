package agentchat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
)

// compactAttempts bounds the summary model calls: one retry is enough to ride
// out a transient upstream failure without stalling the panel
const compactAttempts = 2

// statusClientClosed mirrors the gateway's client-gone accounting: the caller
// walked away, so the answer is not an upstream failure
const statusClientClosed = 499

// CompactRequest is the POST /admin/chat/compact JSON body. SummaryModel is
// optional and defaults to Model, exactly like pi's compaction model override.
type CompactRequest struct {
	SessionID    string        `json:"sessionId,omitempty"`
	Model        string        `json:"model"`
	SummaryModel string        `json:"summaryModel"`
	Messages     []ChatMessage `json:"messages"`
}

// CompactResponse is the full replacement thread plus the summary text the
// panel shows in place of the discarded history
type CompactResponse struct {
	SessionID string        `json:"sessionId,omitempty"`
	Summary   string        `json:"summary"`
	Messages  []ChatMessage `json:"messages"`
	Usage     usagePayload  `json:"usage"`
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// CompactHandler returns the JSON (non-streaming) compaction endpoint. The
// panel mounts it behind the same admin bearer gate as the chat stream.
func (s *Service) CompactHandler() http.Handler {
	return http.HandlerFunc(s.ServeCompact)
}

// ServeCompact handles POST /admin/chat/compact: validate before calling the
// model, then answer one JSON document. Errors are JSON here, never SSE, so
// the panel can show them without parsing an event stream.
func (s *Service) ServeCompact(w http.ResponseWriter, r *http.Request) {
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
	var req CompactRequest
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
	if len(req.Messages) == 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "messages must be a non-empty array")
		return
	}
	if _, err := convertMessages(req.Messages); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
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
	summaryModel := strings.TrimSpace(req.SummaryModel)
	if summaryModel == "" {
		summaryModel = model
	}
	if summaryModel != model {
		summaryInfo, err := s.Admin.ModelInfo(r.Context(), summaryModel)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "internal_error", scrub("summary model lookup failed: "+err.Error()))
			return
		}
		if !summaryInfo.Exists {
			writeJSONError(w, http.StatusNotFound, "invalid_request_error", scrub("summary model not found: "+summaryModel))
			return
		}
	}
	if s.Models == nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "chat model streamer is not configured")
		return
	}

	window := s.contextWindow(r.Context(), model, scrub)
	estimated := estimateConversationTokens(req.Messages, 0)
	s.runLogger().Info("agentchat compact start", "model", scrub(model), "summaryModel", scrub(summaryModel),
		"messages", len(req.Messages), "estimatedTokens", estimated, "contextWindow", window,
		"overThreshold", shouldCompact(estimated, window, defaultReserveTokens))

	out, cerr := s.compact(r.Context(), req, summaryModel, window, r.Header, scrub)
	if cerr != nil {
		s.runLogger().Warn("agentchat compact failed", "model", scrub(model), "type", cerr.typ, "message", scrub(cerr.message))
		writeJSONError(w, cerr.status, cerr.typ, scrub(cerr.message))
		return
	}
	s.runLogger().Info("agentchat compact finish", "model", scrub(model),
		"summaryModel", scrub(summaryModel), "keptMessages", len(out.messages)-1,
		"inputTokens", out.usage.input, "outputTokens", out.usage.output)
	s.saveChatSession(sessionID, model, out.messages)
	writeJSONResponse(w, http.StatusOK, CompactResponse{
		SessionID: sessionID,
		Summary:   scrub(out.summary),
		Messages:  out.messages,
		Usage:     out.usage.payload(),
	})
}

// compactError carries the HTTP answer for a failed compaction: the panel needs
// the status and a readable message, and a failure must never return a
// half-written summary
type compactError struct {
	status  int
	typ     string
	message string
	retry   bool
}

func (e *compactError) Error() string { return e.message }

func badRequest(msg string) *compactError {
	return &compactError{status: http.StatusBadRequest, typ: "invalid_request_error", message: msg}
}

func upstreamFailure(msg string, retry bool) *compactError {
	return &compactError{status: http.StatusBadGateway, typ: "upstream_error", message: msg, retry: retry}
}

func cancelledFailure(msg string) *compactError {
	return &compactError{status: statusClientClosed, typ: "cancelled", message: msg}
}

// contextWindow resolves the target model's window from its traits; a lookup
// failure must not block compaction, so it falls back to the shared default
func (s *Service) contextWindow(ctx context.Context, model string, scrub func(string) string) int {
	if s.Admin == nil {
		return defaultContextWindow
	}
	window, err := s.Admin.ContextWindow(ctx, model)
	if err != nil {
		s.runLogger().Warn("agentchat compact window lookup failed", "model", scrub(model), "error", scrub(err.Error()))
		return defaultContextWindow
	}
	if window <= 0 {
		return defaultContextWindow
	}
	return window
}

// compactOutcome is one successful compaction result.
type compactOutcome struct {
	summary  string
	messages []ChatMessage
	usage    runUsage
}

// compact runs the pi compaction algorithm: pick a cut that leaves the recent
// tail verbatim, summarize everything before it, and keep tool calls paired
// with their results across the boundary.
func (s *Service) compact(ctx context.Context, req CompactRequest, summaryModel string, window int, headers http.Header, scrub func(string) string) (compactOutcome, *compactError) {
	var out compactOutcome
	previous, history, hasPrevious := previousSummaryOf(req.Messages)
	keep := effectiveKeepRecentTokens(window)
	cut := findCutPoint(history, keep)
	s.runLogger().Info("agentchat compact cut", "summaryModel", scrub(summaryModel), "cut", describeCut(cut, len(history)),
		"keepRecentTokens", keep, "hasPreviousSummary", hasPrevious)

	historyEnd := cut.firstKept
	var turnMessages []ChatMessage
	if cut.isSplitTurn() {
		historyEnd = cut.turnStart
		turnMessages = history[cut.turnStart:cut.firstKept]
	}
	historyMessages := history[:historyEnd]

	if len(historyMessages) == 0 && len(turnMessages) == 0 {
		switch {
		case len(history) == 0 && !hasPrevious:
			return out, badRequest("no messages to compact: the conversation is empty")
		case len(history) == 0:
			// Only a former checkpoint is left: hand it back unchanged, there
			// is nothing new to fold in
			summary := appendFileOps(previous, nil, nil)
			out.summary = summary
			out.messages = append([]ChatMessage{summaryMessage(summary)}, history[cut.firstKept:]...)
			return out, nil
		}
		// Manual compaction must also work on a short thread: the panel asked
		// for it, so when the whole thread still fits the tail budget there is
		// no prefix to fold only because nothing was cut. Summarize all of it
		// and keep just the checkpoint
		cut = compactCut{firstKept: len(history), turnStart: -1}
		historyMessages = history
	}

	summary := previous
	if len(historyMessages) > 0 {
		text, cerr := s.summarize(ctx, summaryModel, headers, promptFor(historyMessages, summary), &out.usage, scrub)
		if cerr != nil {
			return out, cerr
		}
		summary = text
	}
	if len(turnMessages) > 0 {
		turnText, cerr := s.summarize(ctx, summaryModel, headers, promptForTurn(turnMessages, summary), &out.usage, scrub)
		if cerr != nil {
			return out, cerr
		}
		summary = mergeSplitSummaries(summary, turnText)
	}
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return out, upstreamFailure("summary model returned an empty summary", false)
	}
	readFiles, modifiedFiles := collectFileOps(append(append([]ChatMessage{}, historyMessages...), turnMessages...))
	summary = appendFileOps(summary, readFiles, modifiedFiles)

	out.summary = summary
	out.messages = append([]ChatMessage{summaryMessage(summary)}, history[cut.firstKept:]...)
	return out, nil
}

// promptFor picks the initial or update prompt: an existing checkpoint is
// updated in place so earlier decisions survive the second compaction
func promptFor(msgs []ChatMessage, previousSummary string) string {
	conversation := serializeMessages(msgs)
	if strings.TrimSpace(previousSummary) != "" {
		return updateSummaryPrompt(previousSummary, conversation)
	}
	return initialSummaryPrompt(conversation)
}

// promptForTurn renders the partial-turn input: with a checkpoint already in
// hand the fragment continues that summary, otherwise it starts one
func promptForTurn(msgs []ChatMessage, previousSummary string) string {
	conversation := serializeMessages(msgs)
	if strings.TrimSpace(previousSummary) != "" {
		return turnPrefixPrompt(conversation)
	}
	return initialSummaryPrompt(conversation)
}

// summaryRun accumulates one summary model call.
type summaryRun struct {
	text        strings.Builder
	sawToolCall bool
	stop        string
	stepErr     string
	usage       ir.Usage
	hasUsage    bool
}

func (run *summaryRun) sink(ev ir.Event) error {
	switch ev.Kind {
	case ir.KText:
		run.text.WriteString(ev.Text)
	case ir.KThink:
		// Reasoning never enters the summary text
	case ir.KToolStart, ir.KToolArgs:
		run.sawToolCall = true
	case ir.KStop:
		run.stop = strings.TrimSpace(ev.Stop)
	case ir.KUsage:
		mergeStepUsage(&run.usage, ev.Usage)
		run.hasUsage = true
	case ir.KError:
		if run.stepErr == "" {
			msg := strings.TrimSpace(ev.Text)
			if msg == "" {
				msg = strings.TrimSpace(ev.Code)
			}
			if msg == "" {
				msg = "upstream model error"
			}
			run.stepErr = msg
		}
	}
	return nil
}

// summarize performs one summary call through the normal routing/pipeline path,
// retrying a transient stream failure once. A truncated or tool-calling answer
// is a hard failure: a half summary would silently drop the conversation.
func (s *Service) summarize(ctx context.Context, model string, headers http.Header, prompt string, usage *runUsage, scrub func(string) string) (string, *compactError) {
	var lastErr *compactError
	for attempt := 1; attempt <= compactAttempts; attempt++ {
		text, cerr := s.summarizeOnce(ctx, model, headers, prompt, usage, scrub)
		if cerr == nil {
			return text, nil
		}
		lastErr = cerr
		if !cerr.retry || attempt == compactAttempts || ctx.Err() != nil {
			return "", cerr
		}
		s.runLogger().Warn("agentchat compact retry", "attempt", attempt, "type", cerr.typ)
	}
	return "", lastErr
}

func (s *Service) summarizeOnce(ctx context.Context, model string, headers http.Header, prompt string, usage *runUsage, scrub func(string) string) (string, *compactError) {
	irReq := &ir.Request{
		Model:    model,
		System:   summarySystemPrompt,
		Messages: []ir.Message{{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: prompt}}}},
		Stream:   true,
	}
	// Every failure text and the summary itself leave this function scrubbed:
	// the summary is shown to the panel and replayed as history, and an
	// upstream error may quote the credential it was called with
	sfail := func(msg string, retry bool) *compactError {
		return upstreamFailure(scrub(msg), retry)
	}
	encoded, _, encErr := dialect.NewEncoder(dialect.DialectChat).EncodeRequest(irReq)
	if encErr != nil {
		return "", &compactError{status: http.StatusInternalServerError, typ: "internal_error", message: scrub("encode summary request: " + encErr.Error())}
	}
	run := &summaryRun{}
	streamErr := s.Models.StreamChat(ctx, model, encoded, headers, run.sink)
	if ctx.Err() != nil {
		return "", cancelledFailure("compaction cancelled before the summary model answered")
	}
	if run.hasUsage {
		usage.mergeStep(run.usage)
	}
	if streamErr != nil {
		if errors.Is(streamErr, context.Canceled) || errors.Is(streamErr, context.DeadlineExceeded) {
			return "", cancelledFailure("summary model call cancelled")
		}
		return "", sfail("summary model call failed: "+streamErr.Error(), true)
	}
	if run.stepErr != "" {
		return "", sfail("summary model call failed: "+run.stepErr, true)
	}
	if run.sawToolCall {
		return "", upstreamFailure("summary model answered with tool calls; a summary must be plain text", false)
	}
	if strings.EqualFold(run.stop, "length") {
		return "", upstreamFailure("summary model stopped at the length limit; the conversation did not fit one summary", false)
	}
	text := strings.TrimSpace(run.text.String())
	if text == "" {
		return "", sfail("summary model returned no text", false)
	}
	return scrub(text), nil
}
