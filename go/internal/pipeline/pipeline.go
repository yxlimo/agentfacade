// Package pipeline is the minimal vertical slice linking the three client
// entries (chat / responses / anthropic) through ir to one upstream:
//
//	client body --DecodeRequest(clientDialect)--> ir.Request
//	            --EncodeRequest(upstreamDialect)--> upstream body
//	            --POST up.Base+path(upstreamDialect)--> upstream reply
//	            --DecodeResponse/DecodeStream(upstreamDialect)--> []ir.Event
//	            --EncodeResponse/EncodeStream(clientDialect)--> client wire
//
// TS correspondence: this is the happy-path core of 旧 TS 版/lib/router/
// app.ts handle() + lib/upstream/forward/ (decode the client dialect to
// the normalized shape, build the target dialect's request, send, normalize
// the reply). The dispatch order for this slice fixes the Go shapes
// directly (no TS six-way pivot): each dialect codec converts to/from ir
// directly (see internal/dialect package doc).
//
// Selection is deliberately absent: routing (internal/routing, three-axis)
// is NOT wired in this slice. The caller passes a single concrete Upstream
// (main.go reads it from FACADE_UPSTREAM_BASE / FACADE_UPSTREAM_DIALECT as a
// placeholder). Injection point for routing: httpapi resolves a Selector
// target into the Upstream handed to Forward/ForwardStream, and the pipeline
// body stays unchanged.
//
// Hosted-tool interception seam (plan §5.1 dual mode; execution layer in
// internal/toolsearch): before forwarding, pipeline consults
// toolsearch.ShouldIntercept(req, TargetCap{NativeHosted: <chosen upstream
// natively hosts the declared tool>}). On a hit (client declared a hosted
// web_search/google_search, upstream has no native hosted capability), the
// intercepted path runs toolsearch.Exec against the search adapter and
// merges the synthesized KSearch Hit events into the event run feeding the
// continuation turn upstream; results only ever flow back upstream. On a
// miss, the existing forwarding below runs unchanged (hosted passthrough:
// dialect layer only translates declaration/result frames). The seam is
// commentary-only today — Forward/ForwardStream signatures do not change —
// and the wiring lands with the failover/continuation loop that can feed
// hits upstream.
//
// Upstream errors are never swallowed: a non-2xx reply becomes *UpstreamError
// carrying status + raw body verbatim (and in its Error() string), mirroring
// the TS discipline of forwarding the upstream status/body for diagnosis
// (see lib/router/upstreams/*-transport.ts error passthrough). Conversion
// losses at every hop are returned as diags, never dropped silently.
package pipeline

import (
	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/toolsearch"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// Upstream is one concrete forwarding target: where to POST, in which
// dialect, over which client. Routing normally fills this from a Selector
// decision (platform/kind/account); for now main.go fills it from env.
type Upstream struct {
	// Base is the upstream root, e.g. "http://127.0.0.1:54321" or
	// "https://api.example.com/v1". The dialect path is appended to it.
	Base string
	// Dialect is the wire dialect the upstream speaks.
	Dialect dialect.Dialect
	// Client sends the request; nil means http.DefaultClient.
	Client *http.Client
	// APIKey, when non-empty, is sent as "Authorization: Bearer <key>".
	// Anthropic-style upstreams that want x-api-key can set it in the
	// client transport instead; this slice sends Bearer uniformly and says
	// so here rather than guessing per dialect.
	APIKey string
	// Path, when non-empty, overrides the dialect's default request path
	// (e.g. a platform-specific "/v2/chat/completions"). Empty = dialect
	// default.
	Path string
	// Forwarded, when non-nil, is the client's raw header bag for the
	// deny-list passthrough + session extraction (nil = no client headers
	// reached pipeline — the env fallback / direct Forward callers).
	Forwarded map[string][]string
	// Headers is the platform row's header templates (nil = no platform
	// row, env fallback: no template injection, passthrough order only).
	Headers []HeaderTemplate
	// PlatformID/PlatformLabel name the platform for the missing-session
	// 400 log + message (TS resolveForwardedHeaders platformId/label).
	PlatformID    string
	PlatformLabel string
	// AccountID is the chosen account, forwarded as x-account-id when set
	// (TS attributionHeaders); empty sends nothing.
	AccountID string
	// SessionCustom is the Catalog-stamped SESSION_HEADER names; nil
	// falls back to the env read (direct Forward callers).
	SessionCustom []string
	// UpstreamModel, when non-empty, is the model name the UPSTREAM knows
	// this request by (aggregate target's upstream_model): preparePeek
	// rewrites the decoded ir.Request.Model to it before the encode, so
	// the wire body (chat/responses/anthropic/gemini body field, plugin
	// reqJSON) carries the upstream name while the client asked by the
	// published alias (TS route.model = target.upstreamModel,
	// lib/router/handle/aggregate.ts routeInGroup).
	UpstreamModel string
	// PassthroughBody, when true and the target dialect matches the client
	// dialect, forwards the request body bytes verbatim (only rewriting the
	// top-level model for UpstreamModel) instead of decoding→encoding through
	// IR. previous_response_id expansion sets this for Responses targets so raw
	// history item fields survive to the upstream.
	PassthroughBody bool
}

// Pipe forwards normalized requests. It holds no state beyond what each
// call is handed; a zero Pipe is usable.
type Pipe struct {
	Upstream Upstream
	// Host, when set, enables ForwardViaPlugin/ForwardStreamViaPlugin
	// (pluginrt.CallStream). Nil leaves the plugin paths erroring
	// loudly; the static Forward paths are unaffected.
	Host PluginHost
	// Search, when set, enables the hosted-tool intercept path
	// (Forward/ForwardStream consult toolsearch.ShouldIntercept before
	// forwarding; a hit runs Exec against Search and splices the result
	// into one continuation forward). Nil = intercept disabled: a
	// would-be hit degrades to the pre-wiring passthrough exactly
	// (zero-regression default). main.go wires FakeSearcher for the
	// smoke/e2e placeholder; a real vendor adapter replaces it when
	// the vendor choice lands.
	Search toolsearch.Searcher
	// CatalogModel, when set, resolves the host-owned catalogue entry for the
	// model a plugin forward sends, so the plugin does not need its own memory
	CatalogModel HostCatalogModel
	// RetrySleep, when set, replaces the real backoff wait between transient
	// upstream retries so tests never wait in real time. Nil means a real
	// context-aware timer.
	RetrySleep func(time.Duration)
}

// HostCatalogModel returns the full CatalogModel JSON and maxOutputTokens
// for one plugin forward request
type HostCatalogModel func(ctx context.Context, pluginID, accountRef, model string) (json.RawMessage, *int64)

// UpstreamError is a non-2xx upstream reply, carried verbatim: the status
// and the raw body both survive into the error chain (errors.As recovers
// the typed value; Error() includes status and body for log lines).
type UpstreamError struct {
	Status int
	Body   []byte
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("pipeline: upstream status %d: %s", e.Status, strings.TrimSpace(string(e.Body)))
}

// errNoUpstream reports forwarding with an empty Base (no FACADE_UPSTREAM_BASE
// configured). The http layer maps it to 502.
var errNoUpstream = fmt.Errorf("pipeline: no upstream base configured (FACADE_UPSTREAM_BASE unset)")

// upstreamPath is the default request path per dialect. OpenAI chat and
// Responses open platforms send {base}/chat/completions and {base}/responses:
// their base URL already carries the dialect's own path/version segment
// (e.g. https://api.openai.com/v1 or Volcengine Ark .../api/plan/v3), so the
// gateway must not invent an extra /v1. Anthropic keeps /v1/messages; gemini
// is the generateContent endpoint whose model segment rides in the PATH (the
// gemini codec does not carry it in ir.Model for the wire path — its decoder
// reads body["model"] only, and the model still travels in the body where the
// dialect has a model field). The default keeps the {model} placeholder;
// targetURL substitutes it from ctx's WithPathModel (set by the httpapi
// gemini entry from the client path), or the caller sets Upstream.Path
// explicitly. The stream flag selects the gemini wire variant: a streaming
// forward speaks :streamGenerateContent, non-streaming :generateContent.
func upstreamPath(d dialect.Dialect, stream bool) string {
	switch d {
	case dialect.DialectResponses:
		return "/responses"
	case dialect.DialectChat:
		return "/chat/completions"
	case dialect.DialectAnthropic:
		return "/v1/messages"
	case dialect.DialectGemini:
		if stream {
			return "/v1beta/models/{model}:streamGenerateContent"
		}
		return "/v1beta/models/{model}:generateContent"
	}
	return "/chat/completions"
}

func (u Upstream) client() *http.Client {
	if u.Client != nil {
		return u.Client
	}
	return http.DefaultClient
}

// targetURL builds the upstream URL. Gemini paths embed the model
// (/v1beta/models/{model}:generateContent — the model travels in the
// PATH, not the body; see the upstreamPath note above). Substitution
// sources, in order: the ctx path model (httpapi gemini entry sets
// it via WithPathModel), then the Upstream.Path the caller already
// substituted. A still-literal {model} is refused loudly rather than
// sent. stream selects the gemini wire variant: the default template
// is built with the :streamGenerateContent suffix, and an explicit
// Upstream.Path still ending in :generateContent is corrected to it —
// the ForwardStream decision is httpapi's (gemini path suffix), and
// targetURL threads it to the wire instead of inventing it from the
// gemini encoder (which has no stream field to set).
func (u Upstream) targetURL(ctx context.Context, stream bool) (string, error) {
	if strings.TrimSpace(u.Base) == "" {
		return "", errNoUpstream
	}
	base := strings.TrimRight(u.Base, "/")
	path := u.Path
	if path == "" {
		path = upstreamPath(u.Dialect, stream)
	} else if stream && strings.HasSuffix(path, ":generateContent") {
		// Gemini streaming selects the :streamGenerateContent suffix;
		// an explicit Path (a routing target's) still carrying the
		// non-stream suffix is corrected here — the caller never has
		// to know which variant it is forwarding.
		path = strings.TrimSuffix(path, ":generateContent") + ":streamGenerateContent"
	}
	if strings.Contains(path, "{model}") {
		model, ok := pathModelFromContext(ctx)
		if u.UpstreamModel != "" {
			// aggregate target: the upstream model name wins over the
			// client's path segment (TS route.model)
			model, ok = u.UpstreamModel, true
		}
		if !ok {
			return "", fmt.Errorf("pipeline: upstream path still contains {model} placeholder (no model in ctx; set WithPathModel or substitute Upstream.Path)")
		}
		path = strings.Replace(path, "{model}", model, 1)
	}
	return base + path, nil
}

// prepare runs the shared request half: decode the client body to ir,
// re-encode for the upstream dialect, and build the POST request. It
// returns the diags from both conversions (decode first, then encode).
// Kept as the no-peek entry: it delegates to preparePeek (pipeline_-
// wiring.go) and discards the intercept probe, so callers that never
// branch on a hit see byte-identical behavior.
func (p *Pipe) prepare(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, Stream bool) (*http.Request, []ir.ConversionDiagnostic, error) {
	httpReq, _, diags, err := p.preparePeek(ctx, clientDialect, body, up, Stream)
	return httpReq, diags, err
}

// readUpstreamError drains a non-2xx reply body into an *UpstreamError.
func readUpstreamError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return &UpstreamError{Status: resp.StatusCode, Body: b}
}

// transientRetryBackoffs is the wait before the first and second retry of a
// transient upstream failure: one initial attempt plus these two retries
var transientRetryBackoffs = []time.Duration{300 * time.Millisecond, 900 * time.Millisecond}

// isTransientUpstreamStatus reports whether a status is worth retrying on
// the same target: 5xx only, because 4xx verdicts (400/401/402/429 and the
// rest) describe the request or the account, not a momentary upstream fault
func isTransientUpstreamStatus(status int) bool {
	return status >= 500 && status <= 599
}

// isTransientUpstreamErr reports whether a dial/send failure is worth
// retrying on the same target: connection failures are, while timeouts and
// caller cancellation are not because the request may already be running
// upstream or nobody is left to answer it
func isTransientUpstreamErr(ctx context.Context, err error) bool {
	if err == nil || ctx.Err() != nil {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return false
	}
	return true
}

// retrySleep waits one backoff step, honoring caller cancellation on the
// real-clock path and delegating to the injected sleeper in tests
func (p *Pipe) retrySleep(ctx context.Context, d time.Duration) error {
	if p.RetrySleep != nil {
		p.RetrySleep(d)
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// doUpstream sends one prepared request and retries transient failures on
// the same target/account: a 5xx reply or a connection error is resent
// after the backoff schedule, because a single momentary upstream fault
// must not fail a request the same upstream can still serve
// It wraps only the send-until-response-headers step, so a streaming reply
// that already produced events is never replayed, and an exhausted or
// non-transient reply is returned untouched for the caller's verbatim
// *UpstreamError conversion
// A request whose body cannot be replayed (no GetBody) is never resent
func (p *Pipe) doUpstream(ctx context.Context, up Upstream, proto *http.Request) (*http.Response, error) {
	resendable := proto.GetBody != nil || proto.Body == nil || proto.Body == http.NoBody
	var lastErr error
	for attempt := 0; ; attempt++ {
		req := proto
		if attempt > 0 {
			req = proto.Clone(ctx)
			if proto.GetBody != nil {
				body, err := proto.GetBody()
				if err != nil {
					return nil, lastErr
				}
				req.Body = body
			}
		}
		resp, err := up.client().Do(req)
		if err != nil {
			lastErr = err
			if !resendable || attempt >= len(transientRetryBackoffs) || !isTransientUpstreamErr(ctx, err) {
				return nil, err
			}
			if serr := p.retrySleep(ctx, transientRetryBackoffs[attempt]); serr != nil {
				return nil, serr
			}
			continue
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return resp, nil
		}
		if !resendable || attempt >= len(transientRetryBackoffs) || !isTransientUpstreamStatus(resp.StatusCode) {
			return resp, nil
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if serr := p.retrySleep(ctx, transientRetryBackoffs[attempt]); serr != nil {
			return nil, serr
		}
	}
}

// Forward is the non-Streaming slice: decode → encode for upstream →
// POST → decode the reply to events. It returns the events UN-translated
// (ir); the caller renders them with the client dialect's
// EncodeResponse. status is the upstream HTTP status (200 on success);
// on a non-2xx reply err is *UpstreamError with status/body verbatim and
// events are nil.
func (p *Pipe) Forward(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream) (status int, events []ir.Event, diags []ir.ConversionDiagnostic, err error) {
	httpReq, decoded, diags, err := p.preparePeek(ctx, clientDialect, body, up, false)
	if err != nil {
		return 0, nil, diags, err
	}
	if decoded != nil {
		// Hosted-tool intercept hit: Exec the gateway search, splice the
		// normalized result into the request for one continuation forward,
		// and merge the synthesized KSearch event ahead of the reply
		// events. Searcher errors bubble (no silent degrade to passthrough).
		return p.forwardIntercepted(ctx, decoded, up, false, nil)
	}
	resp, err := p.doUpstream(ctx, up, httpReq)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: POST %s: %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, nil, diags, readUpstreamError(resp)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: read %s reply: %w", up.Dialect, err)
	}
	dec := dialect.NewDecoder(up.Dialect)
	evs, decDiags, err := dec.DecodeResponse(raw)
	diags = append(diags, decDiags...)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s response: %w", up.Dialect, err)
	}
	return resp.StatusCode, evs, diags, nil
}

// ForwardStream is the Streaming slice: decode → encode for upstream
// (forcing req.Stream) → POST → DecodeStream the reply, invoking sink per
// normalized event in wire order. status is the upstream HTTP status; a
// non-2xx reply becomes *UpstreamError before any event is sunk. sink
// errors stop the Stream and are returned verbatim (dialect decoders
// never rewrite them; see internal/dialect Decoder contract).
func (p *Pipe) ForwardStream(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, sink func(ir.Event) error) (status int, diags []ir.ConversionDiagnostic, err error) {
	if sink == nil {
		return 0, nil, fmt.Errorf("pipeline: nil sink")
	}
	httpReq, decoded, diags, err := p.preparePeek(ctx, clientDialect, body, up, true)
	if err != nil {
		return 0, diags, err
	}
	if decoded != nil {
		// Hosted-tool intercept hit: same continuation as Forward, with
		// the synthesized KSearch sunk first, then the reply Streamed.
		_, _, diags, err := p.forwardIntercepted(ctx, decoded, up, true, sink)
		return 0, diags, err
	}
	// Streaming accepts: ask the upstream for SSE where the dialect
	// supports it. Gemini NDJSON also flows through DecodeStream, so a
	// single Accept is safe (decoders tolerate both shapes).
	httpReq.Header.Set("Accept", "text/event-Stream, application/json")
	resp, err := p.doUpstream(ctx, up, httpReq)
	if err != nil {
		return 0, diags, fmt.Errorf("pipeline: POST %s (Stream): %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, diags, readUpstreamError(resp)
	}
	dec := dialect.NewDecoder(up.Dialect)
	if err := dec.DecodeStream(resp.Body, sink); err != nil {
		return resp.StatusCode, diags, fmt.Errorf("pipeline: decode %s Stream: %w", up.Dialect, err)
	}
	return resp.StatusCode, diags, nil
}
