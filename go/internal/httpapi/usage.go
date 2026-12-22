package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/kinds"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// UsageRecorder is the accounting write face (TS lib/router/handle/usage.ts
// recordRequestUsage/recordUnroutedUsage + aggregate.ts recordAggregateUsage).
// cmd/server wires it to the real store adapter; tests and minimal wirings
// may leave it nil (accounting is skipped, requests still serve — TS
// recordUsage swallows its own write errors: 用量是记账，不是业务).
type UsageRecorder interface {
	RecordUsage(ctx context.Context, u store.UsageRow) error
	RecordAggregateUsage(ctx context.Context, e store.AggregateUsageEntry) error
}

// UsageWriter is an alias for UsageRecorder (same write face, alternative
// wiring spelling).
type UsageWriter = UsageRecorder

func (s *Server) usageRecorder() UsageRecorder {
	if s.Usage != nil {
		return s.Usage
	}
	if r, ok := s.Store.(UsageRecorder); ok {
		return r
	}
	return nil
}

// usageMeta is the per-request attribution snapshot the usage rows carry
// (TS detectAgent/detectSession + the client-requested model).
type usageMeta struct {
	Agent           string
	SessionID       string
	ParentSessionID string
	SessionName     string
	AgentName       string
	RequestedModel  string
}

// tokenTotals is the summed usage of one forwarded attempt, read from the
// normalized ir KUsage events (input side first, output side at close: take
// the per-field maximum so a two-event stream never double counts).
type tokenTotals struct {
	Prompt     int
	Completion int
	Reasoning  int
	ttft       *firstContentMeter
	// anthropic selects the Anthropic input_tokens口径: its input_tokens
	// EXCLUDES cache_read/cache_creation, while OpenAI/Responses/Gemini
	// prompt/input totals already INCLUDE the cached subset (TS
	// store/usage.ts uses the normalized promptTokens total directly).
	anthropic bool
}

func isFirstContentEvent(ev ir.Event) bool {
	switch ev.Kind {
	case ir.KText, ir.KThink, ir.KToolArgs, ir.KSearch, ir.KAdvice:
		return ev.Text != ""
	case ir.KToolStart:
		return ev.ID != "" || ev.Name != ""
	default:
		return false
	}
}

// firstContentMeter survives account and candidate retries within one request;
// tokenTotals may be reset for the next attempt, but the first emitted content stays latched.
type firstContentMeter struct {
	set     bool
	elapsed time.Duration
}

func (t *tokenTotals) markFirstContentAt(started, at time.Time) {
	if t.ttft == nil {
		t.ttft = &firstContentMeter{}
	}
	if t.ttft.set {
		return
	}
	t.ttft.elapsed = at.Sub(started)
	if t.ttft.elapsed < 0 {
		t.ttft.elapsed = 0
	}
	t.ttft.set = true
}

func (t *tokenTotals) markFirstContent(started time.Time) {
	t.markFirstContentAt(started, time.Now())
}

// TTFTMs returns -1 when no content was observed; zero is a measured sub-millisecond result.
func (t tokenTotals) TTFTMs() int64 {
	if t.ttft == nil || !t.ttft.set {
		return -1
	}
	return t.ttft.elapsed.Milliseconds()
}

func isAnthropicDialect(d dialect.Dialect) bool {
	return d == dialect.DialectAnthropic
}

// anthropicUsage selects the input-token口径 by the upstream's real usage
// shape, not just the wire dialect: Anthropic's input_tokens EXCLUDES
// cache_read/cache_creation input, while OpenAI/Responses/Gemini prompt
// totals already INCLUDE the cached subset. The wire dialect alone misses
// simulated-client plugins: minimax and zcode decode their Anthropic-shaped
// upstream usage (input_tokens + cache_read_input_tokens +
// cache_creation_input_tokens) while the pipeline maps their target to
// DialectChat; qoder/workbuddy decode OpenAI prompt_tokens (cached subset
// included) and stay on the total口径. PluginID/PlatformKind are checked
// alongside the dialect so both routed plugin targets and direct ones agree.
func anthropicUsage(pluginID, platformKind string, d dialect.Dialect) bool {
	if isAnthropicDialect(d) {
		return true
	}
	for _, id := range []string{pluginID, platformKind} {
		switch strings.ToLower(strings.TrimSpace(id)) {
		case "minimax", "zcode":
			return true
		}
	}
	return false
}

func (t *tokenTotals) observe(ev ir.Event) {
	if ev.Kind != ir.KUsage {
		return
	}
	u := ev.Usage
	prompt := u.Input
	if t.anthropic {
		// Anthropic input_tokens excludes cache; only then add the cache cells
		// (cache_write_1h is already part of cache_write).
		prompt += u.CacheRead + u.CacheWrite
	}
	if prompt > t.Prompt {
		t.Prompt = prompt
	}
	if u.Output > t.Completion {
		t.Completion = u.Output
	}
	if u.Reasoning > t.Reasoning {
		t.Reasoning = u.Reasoning
	}
}

// tokensOfEvents keeps the historical non-Anthropic reading (OpenAI-shaped
// totals where Usage.Input is already the total input).
func tokensOfEvents(events []ir.Event) tokenTotals {
	return tokensOfEventsFor(events, false)
}

// tokensOfEventsFor sums usage with the upstream dialect口径 selected: only
// Anthropic adds cache_read/cache_write to input_tokens.
func tokensOfEventsFor(events []ir.Event, anthropic bool) tokenTotals {
	t := tokenTotals{anthropic: anthropic}
	for _, ev := range events {
		t.observe(ev)
	}
	return t
}

// usageMetaOf snapshots who sent this request and which model they asked
// for (TS detectAgent/detectSession from request headers, body.model as
// agent_model).
//
// Header names are the ones the agentfacade extension really sends — all
// hyphenated (agentfacade-session-id / -parent-session-id / -session-name;
// see the extension's core/session-headers.ts). SessionID reuses the shared
// pipeline chain so attribution and routing cannot pick different sessions.
func usageMetaOf(r *http.Request, requestedModel string) usageMeta {
	h := r.Header
	first := func(names ...string) string {
		for _, name := range names {
			if v := strings.TrimSpace(h.Get(name)); v != "" {
				return v
			}
		}
		return ""
	}
	parent := first("agentfacade-parent-session-id", "x-parent-session-id", "x-opencode-parent-session-id", "parent_session_id", "agentfacade_parent_session_id")
	// Harness/agent name is the neutral x-agent-name header (the extension's
	// agentfacade-session-name is a session title, not the harness name).
	agentName := first("x-agent-name")
	sessionName := first("session_name", "agentfacade-session-name")
	return usageMeta{
		Agent:           detectAgentName(h),
		SessionID:       clipRunes(first(pipeline.SessionHeaders...), 128),
		ParentSessionID: clipRunes(parent, 128),
		SessionName:     clipRunes(sessionName, 64),
		AgentName:       clipRunes(agentName, 64),
		RequestedModel:  requestedModel,
	}
}

// detectAgentName is TS detectAgent(headers).name: pi / opencode / dsh /
// curl, else the first word of the user-agent, "unknown" when absent.
func detectAgentName(h http.Header) string {
	ua := h.Get("User-Agent")
	if h.Get("x-opencode-client") != "" {
		return "opencode"
	}
	lower := strings.ToLower(ua)
	switch {
	case strings.HasPrefix(lower, "pi/"):
		return "pi"
	case strings.Contains(lower, "opencode"):
		return "opencode"
	case strings.Contains(lower, "dsh") || strings.Contains(lower, "harness"):
		return "dsh"
	case strings.HasPrefix(lower, "curl/"):
		return "curl"
	}
	ua = strings.TrimSpace(ua)
	if ua == "" {
		return "unknown"
	}
	first := strings.FieldsFunc(ua, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '/'
	})
	if len(first) == 0 || first[0] == "" {
		return "unknown"
	}
	return clipRunes(first[0], 24)
}

func clipRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// usageStatusOf maps an attempt failure onto the usage row's HTTP status
// (TS call.ts accounting): client gone 499, ModelError / upstream status
// verbatim, a pre-round-trip missing-session 400, otherwise 502 (504 when
// the attempt timed out).
func usageStatusOf(err error) int {
	if err == nil {
		return 200
	}
	if errors.Is(err, context.Canceled) || routing.IsClientGone(err) {
		return 499
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return 504
	}
	var me *pipeline.ModelError
	if errors.As(err, &me) && me.Status > 0 {
		return me.Status
	}
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) && ue.Status > 0 {
		return ue.Status
	}
	var mse *pipeline.MissingSessionError
	if errors.As(err, &mse) {
		return 400
	}
	return 502
}

func statusOrOK(status int, err error) int {
	if err != nil {
		return usageStatusOf(err)
	}
	if status <= 0 {
		return 200
	}
	return status
}

// staticUsageTarget is the accounting target of the no-routing env upstream:
// the static path has no platform/group row, so upstream_id uses a stable
// dialect tag ("static" or "static:<dialect>") instead of the upstream
// BaseURL (a host:port address is neither a platform id nor stable across
// restarts/tests).
func staticUsageTarget(up pipeline.Upstream) pipeline.Target {
	id := strings.TrimSpace(up.PlatformID)
	if id == "" {
		id = "static"
		if up.Dialect != "" {
			id = "static:" + string(up.Dialect)
		}
	}
	return pipeline.Target{PlatformID: id, Dialect: up.Dialect}
}

// pluginForwardError bridges a plugin forward result whose emitted events
// already carry the failure (pluginrt CallForward returns only {status} plus
// emitted ir events; the plugins' {status, queued, upstreamError} reply is
// reflected as a KError event with Code/Status/Text). It implements error and
// unwraps to *pipeline.UpstreamError so outcomeKindOf/usageStatusOf/
// recordAttempt see the upstream status/body while Error() surfaces the
// plugin's message for the usage row error column.
type pluginForwardError struct {
	message         string
	status          int
	queued          bool
	upstreamStatus  int
	upstreamMessage string
	upstream        *pipeline.UpstreamError
}

func (e *pluginForwardError) Error() string { return e.message }
func (e *pluginForwardError) Unwrap() error { return e.upstream }

// pluginForwardFailure recognizes a failed plugin forward call from its
// returned status and emitted events. A 2xx status with no KError event is a
// success; any non-2xx status, a queued KError (Code "queued"/10605) or an
// upstreamError KError (e.g. qoder business error envelope on a 200 status)
// becomes a failure error for routing/accounting/health. The error unwraps
// to an *UpstreamError whose status/body the client-facing error path returns
// (non-stream) while a streaming call that already emitted events keeps its
// KError event presentation and still records the failure.
func pluginForwardFailure(status int, events []ir.Event) error {
	var kerr *ir.Event
	for i := range events {
		if events[i].Kind == ir.KError {
			kerr = &events[i]
			break
		}
	}
	if kerr == nil {
		if status >= 200 && status < 300 {
			return nil
		}
		st := status
		if st <= 0 {
			st = 502
		}
		msg := fmt.Sprintf("plugin forward failed with status %d", st)
		return &pluginForwardError{
			message:         msg,
			status:          st,
			upstreamStatus:  st,
			upstreamMessage: msg,
			upstream:        &pipeline.UpstreamError{Status: st, Body: pluginErrorBody("api_error", msg)},
		}
	}
	// A KError event is a failure even when the transport status is 2xx (a
	// 200 business-error envelope, e.g. WorkBuddy code 11128): prefer the
	// KError's own legal failure status; only fall back to the transport
	// status when the KError carried none (or a 2xx that cannot describe a
	// failure). A 200 (or 0) failure is normalized to 502 so accounting and
	// routing never record a failed forward as a success.
	st := 0
	if kerr.Status > 0 && !(kerr.Status >= 200 && kerr.Status < 300) {
		st = kerr.Status
	} else if status > 0 && !(status >= 200 && status < 300) {
		st = status
	}
	if st <= 0 {
		st = 502
	}
	queued := strings.EqualFold(kerr.Code, "queued") || kerr.Code == "10605"
	var body []byte
	if queued {
		// Encode the queue marker in the synthetic upstream body so
		// pipeline.IsQueuedFailure and outcomeKindOf classify it as "queued".
		b, _ := json.Marshal(map[string]any{
			"code":    "10605",
			"message": kerr.Text,
			"queued":  true,
		})
		body = b
	} else {
		body = pluginErrorBody(kerr.Code, kerr.Text)
	}
	// Keep the plugin/upstream's own answer as the usage row's upstream
	// facts even when the attempt status had to be normalized (200 → 502).
	upstreamStatus := kerr.Status
	if upstreamStatus <= 0 {
		upstreamStatus = status
	}
	if upstreamStatus <= 0 {
		upstreamStatus = st
	}
	msg := kerr.Text
	if msg == "" {
		msg = fmt.Sprintf("plugin forward failed with status %d", st)
	}
	return &pluginForwardError{
		message:         msg,
		status:          st,
		queued:          queued,
		upstreamStatus:  upstreamStatus,
		upstreamMessage: kerr.Text,
		upstream:        &pipeline.UpstreamError{Status: st, Body: body},
	}
}

// pluginErrorBody renders a plugin failure's client error body in the
// gateway's standard error envelope.
func pluginErrorBody(code, msg string) []byte {
	if strings.TrimSpace(code) == "" {
		code = "api_error"
	}
	if msg == "" {
		msg = "plugin forward failed"
	}
	b, err := json.Marshal(map[string]any{
		"error": map[string]string{"type": code, "message": msg},
	})
	if err != nil {
		return []byte(msg)
	}
	return b
}

// recordAttempt writes one usage_event row for one root-target attempt and,
// when the target is an aggregate published-model target, the aggregate_usage
// counter row. Accounting failures are swallowed (TS recordUsage discipline).
func (s *Server) recordAttempt(ctx context.Context, meta usageMeta, t pipeline.Target, started time.Time, status int, err error, tokens tokenTotals) {
	rec := s.usageRecorder()
	if rec == nil {
		return
	}
	// Missing-session template rejection happens before any upstream round
	// trip and writes no usage_event (TS call.ts returns before
	// recordRequestUsage). TS handleAggregate's run closure then still records
	// aggregate_usage(ok:true, 0 tokens) because callUpstream returned early
	// instead of throwing; that is a TS artifact (a 400 rejection counted as a
	// successful attempt). Intentional deviation (2026-12-15 Go口径): write
	// neither usage_event nor aggregate_usage for this pre-round-trip 400.
	var mse *pipeline.MissingSessionError
	if errors.As(err, &mse) {
		return
	}
	upstreamID := t.Group
	if upstreamID == "" {
		upstreamID = t.PlatformID
	}
	if upstreamID == "" {
		// Static/no-routing fallback: never use BaseURL as an upstream id.
		upstreamID = "static"
		if t.Dialect != "" {
			upstreamID = "static:" + string(t.Dialect)
		}
	}
	upstreamModel := t.UpstreamModel
	if upstreamModel == "" {
		upstreamModel = meta.RequestedModel
	}
	// TS usage.ts: route.model.includes("/") → use the part after the first
	// slash (non-aggregate platform prefix "platform/model" yields "model").
	if i := strings.Index(upstreamModel, "/"); i >= 0 {
		upstreamModel = upstreamModel[i+1:]
	}
	agentModel := t.Label
	if agentModel == "" {
		agentModel = meta.RequestedModel
	}
	ok := err == nil && status < 400
	if err == nil && status <= 0 {
		status = 200
	}
	errText := ""
	if err != nil {
		errText = clipRunes(err.Error(), 200)
	}
	upstreamStatus := 0
	upstreamMessage := ""
	var pfe *pluginForwardError
	if errors.As(err, &pfe) {
		upstreamStatus = pfe.upstreamStatus
		if msg := strings.TrimSpace(pfe.upstreamMessage); msg != "" {
			upstreamMessage = clipRunes(msg, 400)
		}
	} else {
		var ue *pipeline.UpstreamError
		if errors.As(err, &ue) && ue != nil {
			upstreamStatus = ue.Status
			if len(ue.Body) > 0 {
				upstreamMessage = clipRunes(strings.TrimSpace(string(ue.Body)), 400)
			}
		}
	}
	// client is TS kind?.label ?? route.platform: the platform row's kind
	// label from the shared registry, falling back to the platform/group id
	// when kind is unknown/legacy (not the row's display label).
	client := ""
	if label, ok := kinds.Label(t.PlatformKind); ok {
		client = label
	} else if t.Group != "" {
		client = t.Group
	} else if t.PlatformID != "" {
		client = t.PlatformID
	} else {
		client = upstreamID
	}
	ttftMs := tokens.TTFTMs()
	dbctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = rec.RecordUsage(dbctx, store.UsageRow{
		TTFTMs:          &ttftMs,
		ProviderID:      upstreamID,
		Model:           upstreamModel,
		Input:           tokens.Prompt,
		Output:          tokens.Completion,
		At:              time.Now(),
		AgentModel:      agentModel,
		Agent:           meta.Agent,
		SessionID:       meta.SessionID,
		ParentSessionID: meta.ParentSessionID,
		SessionName:     meta.SessionName,
		AgentName:       meta.AgentName,
		Client:          client,
		Ok:              ok,
		Status:          status,
		ReasoningTokens: tokens.Reasoning,
		LatencyMs:       time.Since(started).Milliseconds(),
		Error:           errText,
		UpstreamStatus:  upstreamStatus,
		UpstreamMessage: upstreamMessage,
	})
	if t.Group != "" && t.UpstreamModel != "" {
		_ = rec.RecordAggregateUsage(dbctx, store.AggregateUsageEntry{
			ModelID:          agentModel,
			Group:            t.Group,
			UpstreamModel:    t.UpstreamModel,
			Ok:               ok,
			PromptTokens:     int64(tokens.Prompt),
			CompletionTokens: int64(tokens.Completion),
		})
	}
}
