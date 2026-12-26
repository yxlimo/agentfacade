// The handle(ctx, call) entry point: the single whole-request surface a
// plugin exports. The plugin returns a standard Response and owns the
// status line, headers and body bytes; the host decodes the body by
// call.dialect in the pipeline.
//
// call is assembled by the pipeline and carries modelId (always equal to
// body.model, the platform-registered model id), dialect and body (the
// standard request object in that dialect). ctx carries the per-call
// pluginId/platform/account binding and the abort signal. There is no
// ctx.fetch: plugins use the global fetch, which the host routes through
// its controlled transport with the current call's context.
// call intentionally carries no signal because ctx.signal is the sole cancellation source
//
// Response.body arrives in one of three shapes:
//
//   - a plain object (the dialect response object) — read whole as JSON
//   - a ReadableStream of event objects — pumped out as newline-delimited
//     JSON, one ir.Event-shaped object per line
//   - a ReadableStream of Uint8Array/string chunks (raw bytes, usually a
//     fetch passthrough) — pumped out verbatim for dialect stream decode
//
// The stream shapes are pull-based: the host reads one chunk, hands it to
// the pipeline through an io.Pipe, and only reads the next chunk after the
// pipe drains, so a slow consumer backpressures the plugin instead of
// buffering its whole reply. The peeked first chunk decides the stream
// kind before CallHandle returns, which is also what makes the first
// chunk reach the pipeline as early as the plugin produces it.

package pluginrt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/MoeForge/moejs"
)

// ErrHookMissing: the named plugin has no such export. CallHandle wraps
// it so callers can distinguish "plugin does not handle requests" from a
// hook failure.
var ErrHookMissing = errors.New("pluginrt: hook not exported")

// ErrBadHandleBody: the plugin returned a Response whose body is not one
// of the supported shapes, or a stream whose chunks change kind midway.
var ErrBadHandleBody = errors.New("pluginrt: bad handle response body")

// BodyKind is the decoded shape of a handle Response body.
type BodyKind string

const (
	BodyEmpty  BodyKind = "empty"
	BodyObject BodyKind = "object"
	BodyEvents BodyKind = "events"
	BodyBytes  BodyKind = "bytes"
)

// HandleCall is the Go-side description of one handle invocation. Body is
// the standard request object in Dialect as JSON bytes; ModelID must
// equal the body's model field (the pipeline guarantees both are the
// platform-registered model id).
type HandleCall struct {
	ModelID string
	Dialect string
	Body    json.RawMessage
}

// HandleResult is a plugin handle reply: the standard Response status and
// headers plus the body in exactly one of the BodyKind shapes. Body is
// always non-nil; Close must be called when the caller is done with it
// (it releases the pooled runtime a streaming body still holds).
type HandleResult struct {
	Status  int
	Headers map[string]string
	Kind    BodyKind
	Body    io.ReadCloser

	// Forward carries the declarative failure facts the plugin asked the
	// host to classify (queued / upstreamError), read from the response
	// headers below. The pipeline turns them into the same KError
	// classification the old forward reply object produced.
	Forward ForwardResult

	closeOnce func() error
}

// Close releases the body stream and, for streaming bodies, the pooled
// runtime behind it. Safe to call more than once.
func (r *HandleResult) Close() error {
	if r == nil || r.closeOnce == nil {
		return nil
	}
	return r.closeOnce()
}

// ForwardResult is the declarative failure reply a handle plugin sends
// through response headers: x-agentfacade-queued plus the
// x-agentfacade-upstream-{status,code,message} trio. Plugins that
// self-fetch upstream sometimes report a queue or an upstream error
// declaratively without emitting an error event; these fields carry that
// fact so the pipeline can normalize it instead of losing it to the
// status-only surface.
type ForwardResult struct {
	Status           int
	Queued           bool
	UpstreamStatus   int
	UpstreamCode     string
	UpstreamMessage  string
	HasUpstreamError bool
}

// Declarative-failure response header names (lowercase on the wire).
const (
	headerQueued         = "x-agentfacade-queued"
	headerUpstreamError  = "x-agentfacade-upstream-error"
	headerUpstreamStatus = "x-agentfacade-upstream-status"
	headerUpstreamCode   = "x-agentfacade-upstream-code"
	headerUpstreamMsg    = "x-agentfacade-upstream-message"
)

// forwardFromHeaders reads the declarative failure facts out of a handle
// reply's headers. Header values never carry credentials by construction:
// they are the plugin's own reply metadata, and the pipeline only turns
// them into a classification event.
func forwardFromHeaders(status int, headers map[string]string) ForwardResult {
	out := ForwardResult{Status: status}
	if v := strings.ToLower(strings.TrimSpace(headers[headerQueued])); v == "1" || v == "true" {
		out.Queued = true
	}
	if v := strings.TrimSpace(headers[headerUpstreamStatus]); v != "" {
		out.UpstreamStatus, _ = strconv.Atoi(v)
	}
	out.UpstreamCode = strings.TrimSpace(headers[headerUpstreamCode])
	out.UpstreamMessage = strings.TrimSpace(headers[headerUpstreamMsg])
	if v := strings.ToLower(strings.TrimSpace(headers[headerUpstreamError])); v == "1" || v == "true" {
		out.HasUpstreamError = true
	} else if out.UpstreamStatus > 0 || out.UpstreamCode != "" || out.UpstreamMessage != "" {
		out.HasUpstreamError = true
	}
	return out
}

// jsHelpersSource defines the small JS-side bridges the host needs around
// webapi objects it cannot inspect from Go (Headers internals, stream
// readers, AbortController construction). It runs once per runtime at
// install time and returns the function table.
const jsHelpersSource = `(() => {
  const headersToObject = (h) => {
    const out = {};
    if (!h) return out;
    if (typeof h.forEach === 'function') {
      h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
      return out;
    }
    if (typeof h === 'object') {
      for (const k of Object.keys(h)) out[k.toLowerCase()] = String(h[k]);
    }
    return out;
  };
  const pumpNext = async (reader) => {
    const r = await reader.read();
    if (r.done) return {done: true, kind: 'end', value: null};
    const v = r.value;
    if (typeof v === 'string') return {done: false, kind: 'bytes', value: v};
    if (v instanceof Uint8Array) return {done: false, kind: 'bytes', value: v};
    if (v instanceof ArrayBuffer) return {done: false, kind: 'bytes', value: new Uint8Array(v)};
    if (ArrayBuffer.isView(v)) return {done: false, kind: 'bytes', value: new Uint8Array(v.buffer, v.byteOffset, v.byteLength)};
    return {done: false, kind: 'event', value: v};
  };
  const pumpCancel = (reader) => { try { const p = reader.cancel(); if (p && p.catch) p.catch(() => {}); } catch (e) {} };
  let currentController = null;
  const beginSignal = () => { currentController = new AbortController(); return currentController.signal; };
  const abortSignal = () => { if (currentController) currentController.abort(); };
  const makeCtx = (pluginId, platform, account, signal) => ({pluginId: pluginId, platform: platform, account: account, signal: signal});
  const makeHandleCall = (modelId, dialect, body) => ({modelId: modelId, dialect: dialect, body: body});
  const watchSettle = (promise, cb) => { promise.then((v) => cb(true, v), (e) => cb(false, e)); };
  return {headersToObject, pumpNext, pumpCancel, beginSignal, abortSignal, makeCtx, makeHandleCall, watchSettle};
})()`

// jsHelpers is the evaluated helper table for one runtime.
type jsHelpers struct {
	headersToObject moejs.Value
	pumpNext        moejs.Value
	pumpCancel      moejs.Value
	beginSignal     moejs.Value
	abortSignal     moejs.Value
	makeCtx         moejs.Value
	makeHandleCall  moejs.Value
	watchSettle     moejs.Value
}

func installJSHelpers(rt *moejs.Runtime) (jsHelpers, error) {
	var out jsHelpers
	realm := rt.Realm()
	table, err := realm.EvalScript("pluginrt-helpers", jsHelpersSource)
	if err != nil {
		return out, fmt.Errorf("pluginrt: install JS helpers: %w", err)
	}
	get := func(name string) moejs.Value {
		v, err := rt.Get(table, name)
		if err != nil {
			return moejs.Undefined()
		}
		return v
	}
	out.headersToObject = get("headersToObject")
	out.pumpNext = get("pumpNext")
	out.pumpCancel = get("pumpCancel")
	out.beginSignal = get("beginSignal")
	out.abortSignal = get("abortSignal")
	out.makeCtx = get("makeCtx")
	out.makeHandleCall = get("makeHandleCall")
	out.watchSettle = get("watchSettle")
	return out, nil
}

// HasHook reports whether pluginID's compiled module exports hook.
// It reads the module's static export list (moejs Module.Exports) —
// no runtime checkout, no hook execution — so a caller can probe
// "does this plugin export handle?" before choosing the plugin path.
// A compiled-but-off plugin still answers (its capability face must stay
// readable while disabled — ListPlugins shows it). Unknown, failed, or
// pending plugins report false: their exports are not trustworthy.
func (h *Host) HasHook(pluginID, hook string) bool {
	e := h.compiledModuleOf(pluginID)
	if e == nil {
		return false
	}
	for _, name := range e.mod.Exports() {
		if name == hook {
			return true
		}
	}
	return false
}

// HasHookPath reports whether pluginID exports a possibly nested hook such
// as "startup.ensure" or "startup.afterLogin". A top-level name is checked
// against the compiled module's static export list; nested members need a
// pooled runtime to inspect the export object, because Module.Hook only
// records a path and does not verify that a nested member exists. No hook is
// executed. Unknown, failed, or pending plugins report false.
func (h *Host) HasHookPath(pluginID, hook string) bool {
	e := h.compiledModuleOf(pluginID)
	if e == nil {
		return false
	}
	parts := strings.Split(hook, ".")
	for _, p := range parts {
		if p == "" {
			return false
		}
	}
	root := false
	for _, name := range e.mod.Exports() {
		if name == parts[0] {
			root = true
			break
		}
	}
	if !root {
		return false
	}
	if len(parts) == 1 {
		return true
	}
	pr, err := h.checkout(context.Background(), e, "")
	if err != nil {
		return false
	}
	defer h.returnRuntime(pr, false)
	v, ok := pr.rt.Export(parts[0])
	if !ok || !v.IsObject() {
		return false
	}
	for _, member := range parts[1:] {
		nv, err := pr.rt.Get(v, member)
		if err != nil || !nv.IsObject() {
			return false
		}
		v = nv
	}
	return v.AsObject().IsCallable()
}

// compiledModuleOf returns the trustworthy compiled entry for pluginID, or
// nil when the plugin is unknown, uncompiled, failed, or pending.
func (h *Host) compiledModuleOf(pluginID string) *entry {
	h.mu.RLock()
	e, ok := h.byID[pluginID]
	h.mu.RUnlock()
	if !ok || e.mod == nil || e.plugin.State == StateFailed || e.plugin.State == StatePending {
		return nil
	}
	return e
}

// pumpChunk is one pulled stream chunk in Go form.
type pumpChunk struct {
	done  bool
	kind  string // "bytes" or "event"
	raw   []byte
	event []byte
}

// pumpNextOnce pulls one chunk from a JS stream reader by running the
// loop until the read settles. The peek and every later pull go through
// here so first-chunk latency and steady-state chunks share one path.

// errPromiseSettled stops the loop as soon as the promise the host is
// waiting for settles. Pending fetches and timers keep their holds for
// the next Run (the stream pump), so first-chunk latency does not wait
// for a producer blocked on an upstream request.
var errPromiseSettled = errors.New("pluginrt: promise settled")

// callAndAwait runs fn on the loop and waits only until its returned
// value is ready (a plain value, or a promise that fulfills/rejects).
// Unlike loop.Run waiting for idle, pending fetches or timers started
// by the hook stay parked for the next Run instead of blocking this one.
func (pr *pooledRuntime) callAndAwait(fn func(*moejs.Runtime) (moejs.Value, error)) (moejs.Value, bool, moejs.Value, error) {
	var value, reason moejs.Value = moejs.Undefined(), moejs.Undefined()
	var rejected, settled bool
	run := func(fn func(*moejs.Runtime) (moejs.Value, error)) error {
		return pr.loop.Run(func(rt *moejs.Runtime) error {
			if fn == nil {
				return nil
			}
			res, err := fn(rt)
			if err != nil {
				return err
			}
			state, result, isPromise := moejs.PromiseResult(res)
			if !isPromise {
				value, settled = res, true
				pr.loop.Interrupt(errPromiseSettled)
				return nil
			}
			switch state {
			case moejs.PromiseFulfilled:
				value, settled = result, true
				pr.loop.Interrupt(errPromiseSettled)
				return nil
			case moejs.PromiseRejected:
				reason, rejected, settled = result, true, true
				pr.loop.Interrupt(errPromiseSettled)
				return nil
			}
			cb := rt.Function("__settle", 2, func(_ *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
				ok := false
				if len(args) > 0 && args[0].IsBool() {
					ok = args[0].AsBool()
				}
				if len(args) > 1 {
					if ok {
						value = args[1]
					} else {
						reason = args[1]
					}
				}
				rejected, settled = !ok, true
				pr.loop.Interrupt(errPromiseSettled)
				return moejs.Undefined(), nil
			})
			_, werr := rt.CallFunction(pr.helpers.watchSettle, moejs.Undefined(), res, cb)
			return werr
		})
	}
	runErr := run(fn)
	for runErr != nil {
		var ie *moejs.InterruptedError
		if errors.As(runErr, &ie) && ie.Value == errPromiseSettled && settled {
			pr.rt.ClearInterrupt()
			runErr = nil
			break
		}
		return moejs.Undefined(), false, moejs.Undefined(), runErr
	}
	if !settled {
		return moejs.Undefined(), false, moejs.Undefined(), ErrHookPending
	}
	return value, rejected, reason, nil
}

// pumpNextOnce pulls one chunk from a JS stream reader by running the
// loop until the read settles. The peek and every later pull go through
// here so first-chunk latency and steady-state chunks share one path.
func (pr *pooledRuntime) pumpNextOnce(reader moejs.Value) (pumpChunk, error) {
	value, rejected, reason, err := pr.callAndAwait(func(rt *moejs.Runtime) (moejs.Value, error) {
		return rt.CallFunction(pr.helpers.pumpNext, moejs.Undefined(), reader)
	})
	if err != nil {
		return pumpChunk{}, err
	}
	if rejected {
		return pumpChunk{}, fmt.Errorf("pluginrt: handle stream read rejected: %s", rejectReason(pr.rt, reason))
	}
	if value.IsUndefined() {
		return pumpChunk{}, fmt.Errorf("%w: stream read did not return a promise", ErrBadHandleBody)
	}
	return pr.chunkFromValue(value)
}

func (pr *pooledRuntime) chunkFromValue(result moejs.Value) (pumpChunk, error) {
	if !result.IsObject() {
		return pumpChunk{}, fmt.Errorf("%w: stream read result is not an object", ErrBadHandleBody)
	}
	doneV, err := pr.rt.Get(result, "done")
	if err != nil {
		return pumpChunk{}, err
	}
	if doneV.IsBool() && doneV.AsBool() {
		return pumpChunk{done: true, kind: "end"}, nil
	}
	kindV, err := pr.rt.Get(result, "kind")
	if err != nil || !kindV.IsString() {
		return pumpChunk{}, fmt.Errorf("%w: stream chunk without kind", ErrBadHandleBody)
	}
	kind := kindV.AsString().GoString()
	valV, err := pr.rt.Get(result, "value")
	if err != nil {
		return pumpChunk{}, err
	}
	switch kind {
	case "bytes":
		if valV.IsString() {
			return pumpChunk{kind: kind, raw: []byte(valV.AsString().GoString())}, nil
		}
		gv, gerr := pr.rt.ToGo(valV)
		if gerr != nil {
			return pumpChunk{}, fmt.Errorf("%w: byte chunk converts: %v", ErrBadHandleBody, gerr)
		}
		switch gv := gv.(type) {
		case []byte:
			return pumpChunk{kind: kind, raw: gv}, nil
		case []any:
			raw := make([]byte, len(gv))
			for i, e := range gv {
				n, ok := e.(int64)
				if !ok || n < 0 || n > 255 {
					return pumpChunk{}, fmt.Errorf("%w: byte chunk element is not a byte", ErrBadHandleBody)
				}
				raw[i] = byte(n)
			}
			return pumpChunk{kind: kind, raw: raw}, nil
		}
		return pumpChunk{}, fmt.Errorf("%w: byte chunk of unsupported type", ErrBadHandleBody)
	case "event":
		b, err := pr.rt.AppendJSON(nil, valV)
		if err != nil {
			return pumpChunk{}, fmt.Errorf("%w: event chunk is not JSON: %v", ErrBadHandleBody, err)
		}
		return pumpChunk{kind: kind, event: b}, nil
	}
	return pumpChunk{}, fmt.Errorf("%w: unknown stream chunk kind %q", ErrBadHandleBody, kind)
}

// CallHandle runs a plugin's handle(ctx, call) hook for one request and
// returns its standard Response in decoded-body form. ModelID/Dialect/
// Body come from the pipeline-assembled call; the account and platform
// bindings come from WithCall(ctx) exactly as for Call.
//
// Streaming bodies keep the pooled runtime checked out until the
// returned HandleResult is Closed (the pump goroutine owns the finish);
// object/bytes bodies captured whole release it at once. The whole hook
// invocation runs under one CallTimeout window, like Call; the pump
// phase is bounded by ctx instead, because a long generation must not
// die on the hook timer.
func (h *Host) CallHandle(ctx context.Context, pluginID string, call HandleCall) (*HandleResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cc, _ := CallContextFromContext(ctx)
	if cc.Platform != nil && !cc.Platform.Enabled {
		return nil, fmt.Errorf("pluginrt: platform %q is disabled", cc.Platform.PlatformID)
	}
	h.mu.RLock()
	e, ok := h.byID[pluginID]
	h.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, pluginID)
	}
	if e.state() != StateActive {
		if e.plugin.Err != nil {
			return nil, fmt.Errorf("pluginrt: plugin %q is %s: %w", pluginID, e.state(), e.plugin.Err)
		}
		return nil, fmt.Errorf("pluginrt: plugin %q is %s", pluginID, e.state())
	}
	hk, err := e.mod.Hook("handle")
	if err != nil {
		return nil, fmt.Errorf("%w: plugin %q hook %q: %v", ErrHookMissing, pluginID, "handle", err)
	}

	callCtx, cancel := context.WithTimeout(ctx, h.callTimeout())
	defer cancel()

	pr, err := h.checkout(callCtx, e, platformBucketOf(cc.Platform))
	if err != nil {
		return nil, fmt.Errorf("pluginrt: plugin %q runtime: %w", pluginID, err)
	}
	// finish returns the runtime (or drops it) and clears the per-call
	// binding. Streaming results hand it to the pump goroutine instead.
	finish := func(discard bool) {
		pr.holder.clearCall()
		h.returnRuntime(pr, discard)
	}
	pr.holder.bindCall(callCtx, cc, h)
	scoped := &callScope{h: h, pr: pr, e: e, pluginID: pluginID}

	// The abort signal ctx carries: one controller per invocation, aborted
	// when the caller's context ends. The watcher posts onto the loop
	// posts onto the loop because abort() must run there.
	var signalVal moejs.Value
	if err := pr.loop.Run(func(rt *moejs.Runtime) error {
		s, cerr := rt.CallFunction(pr.helpers.beginSignal, moejs.Undefined())
		if cerr != nil {
			return cerr
		}
		signalVal = s
		return nil
	}); err != nil {
		finish(true)
		return nil, fmt.Errorf("pluginrt: plugin %q handle: signal: %w", pluginID, err)
	}
	abortOnCancel := func(cctx context.Context) (stop func() bool) {
		return context.AfterFunc(cctx, func() {
			// abort() must run on the loop; the JS-side registry owns
			// the controller, so the task only invokes the helper.
			// RunOnLoop wakes a loop.Run parked on a timer and keeps a
			// non-running loop's Run alive until the task has run.
			pr.loop.RunOnLoop(func(rt *moejs.Runtime) {
				_, _ = rt.CallFunction(pr.helpers.abortSignal, moejs.Undefined())
			})
		})
	}
	stopAbort := abortOnCancel(callCtx)
	defer func() {
		if stopAbort != nil {
			stopAbort()
		}
	}()

	// Assemble ctx and call JS-side so the signal value rides inside
	// plain objects without a Go-container conversion.
	var ctxVal, callVal moejs.Value
	{
		var platformVal, accountVal moejs.Value
		platformVal = moejs.Null()
		accountVal = moejs.Null()
		if cc.Platform != nil {
			pv, perr := pr.rt.FromGo(map[string]any{
				"platformId":   cc.Platform.PlatformID,
				"kind":         cc.Platform.Kind,
				"label":        cc.Platform.Label,
				"baseUrl":      cc.Platform.BaseURL,
				"allowedHosts": append([]string(nil), cc.Platform.AllowedHosts...),
			})
			if perr != nil {
				finish(true)
				return nil, fmt.Errorf("pluginrt: plugin %q handle ctx: %w", pluginID, perr)
			}
			platformVal = pv
		}
		if cc.Account != nil {
			av, aerr := pr.rt.FromGo(map[string]any{"id": cc.Account.ID})
			if aerr != nil {
				finish(true)
				return nil, fmt.Errorf("pluginrt: plugin %q handle ctx: %w", pluginID, aerr)
			}
			accountVal = av
		}
		var bodyVal moejs.Value
		if len(call.Body) == 0 {
			bodyVal = moejs.Null()
		} else {
			bv, berr := pr.rt.ParseJSON(call.Body)
			if berr != nil {
				finish(false)
				return nil, fmt.Errorf("pluginrt: plugin %q handle call body: %w", pluginID, berr)
			}
			bodyVal = bv
		}
		var aerr error
		ctxVal, aerr = pr.rt.CallFunction(pr.helpers.makeCtx, moejs.Undefined(), moejs.String(pluginID), platformVal, accountVal, signalVal)
		if aerr != nil {
			finish(true)
			return nil, fmt.Errorf("pluginrt: plugin %q handle ctx: %w", pluginID, aerr)
		}
		callVal, aerr = pr.rt.CallFunction(pr.helpers.makeHandleCall, moejs.Undefined(),
			moejs.String(call.ModelID), moejs.String(call.Dialect), bodyVal)
		if aerr != nil {
			finish(true)
			return nil, fmt.Errorf("pluginrt: plugin %q handle call: %w", pluginID, aerr)
		}
	}
	// The webapi fetch context must outlive the hook call: a stream's
	// producer may still be inside a fetch when handle returns its
	// Response. The hook timeout still bounds JS through the interrupt
	// above; the pump resets the context to its own derived ctx.
	pr.api.SetContext(ctx)
	stop := context.AfterFunc(callCtx, func() { pr.loop.Interrupt(callCtx.Err()) })
	res, rejected, reason, runErr := pr.callAndAwait(func(rt *moejs.Runtime) (moejs.Value, error) {
		return rt.Call(hk, ctxVal, callVal)
	})
	stop()
	if runErr != nil {
		finish(discardAfter(runErr))
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "handle", runErr)
	}
	if rejected {
		finish(false)
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q rejected: %s",
			pluginID, "handle", rejectReason(pr.rt, reason))
	}
	return scoped.finishResponse(ctx, res, finish, abortOnCancel)
}

// abortFn resolves the controller's abort method value on the loop

// finishResponse extracts status/headers/body from the settled handle
// result and, for stream bodies, starts the pump that owns the runtime
// until the result is Closed.
func (s *callScope) finishResponse(ctx context.Context, res moejs.Value, finish func(bool), abortOnCancel func(context.Context) func() bool) (*HandleResult, error) {
	pr := s.pr
	pluginID := s.pluginID
	if !res.IsObject() {
		finish(false)
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q must return a Response object", pluginID, "handle")
	}
	status := 200
	if v, err := pr.rt.Get(res, "status"); err == nil && v.IsNumber() {
		if n := int(v.AsNumber()); n > 0 {
			status = n
		}
	}
	headers := map[string]string{}
	if hv, err := pr.rt.Get(res, "headers"); err == nil && hv.IsObject() && !hv.IsNull() {
		if ov, cerr := pr.rt.CallFunction(pr.helpers.headersToObject, moejs.Undefined(), hv); cerr == nil {
			if gvRaw, gerr := pr.rt.ToGo(ov); gerr == nil {
				if gv, ok := gvRaw.(map[string]any); ok {
					for k, val := range gv {
						headers[strings.ToLower(k)] = scalarString(val)
					}
				}
			}
		}
	}
	out := &HandleResult{
		Status:  status,
		Headers: headers,
		Forward: forwardFromHeaders(status, headers),
	}
	bodyV, err := pr.rt.Get(res, "body")
	if err != nil {
		finish(false)
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q body: %w", pluginID, "handle", err)
	}
	if bodyV.IsUndefined() || bodyV.IsNull() {
		out.Kind = BodyEmpty
		out.Body = io.NopCloser(strings.NewReader(""))
		finish(false)
		return out, nil
	}
	if bodyV.IsString() {
		out.Kind = BodyBytes
		out.Body = io.NopCloser(strings.NewReader(bodyV.AsString().GoString()))
		finish(false)
		return out, nil
	}
	if bodyV.IsObject() {
		if reader, ok := pr.streamReader(bodyV); ok {
			return s.startPump(ctx, out, reader, finish, abortOnCancel)
		}
	}
	// Non-stream body: raw bytes when the value converts to []byte,
	// otherwise the dialect response object as JSON.
	if gv, gerr := pr.rt.ToGo(bodyV); gerr == nil && gv != nil {
		switch gv.(type) {
		case []byte:
			out.Kind = BodyBytes
			out.Body = io.NopCloser(strings.NewReader(string(gv.([]byte))))
			finish(false)
			return out, nil
		}
	}
	b, jerr := pr.rt.AppendJSON(nil, bodyV)
	if jerr != nil {
		finish(false)
		return nil, fmt.Errorf("%w: plugin %q hook %q body is not JSON: %v", ErrBadHandleBody, pluginID, "handle", jerr)
	}
	out.Kind = BodyObject
	out.Body = io.NopCloser(strings.NewReader(string(b)))
	finish(false)
	return out, nil
}

// streamReader returns the JS reader for a ReadableStream body, when the
// value quacks like one (a getReader method). Duck-typing keeps plain
// object bodies on the object path.
func (pr *pooledRuntime) streamReader(body moejs.Value) (moejs.Value, bool) {
	gr, err := pr.rt.Get(body, "getReader")
	if err != nil || !gr.IsObject() || !gr.AsObject().IsCallable() {
		return moejs.Undefined(), false
	}
	reader, err := pr.rt.CallFunction(gr, body)
	if err != nil {
		return moejs.Undefined(), false
	}
	return reader, true
}

// startPump peeks the first chunk to fix the stream kind, then hands the
// runtime to a pump goroutine that feeds an io.Pipe one chunk at a time.
// The returned result's Close stops the pump and releases the runtime.
func (s *callScope) startPump(ctx context.Context, out *HandleResult, reader moejs.Value, finish func(bool), abortOnCancel func(context.Context) func() bool) (*HandleResult, error) {
	pr := s.pr
	pluginID := s.pluginID
	pumpCtx, pumpCancel := context.WithCancel(ctx)
	pr.api.SetContext(pumpCtx)
	first, err := pr.pumpNextOnce(reader)
	if err != nil {
		pumpCancel()
		finish(true)
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q stream: %w", pluginID, "handle", err)
	}
	if first.done {
		out.Kind = BodyEmpty
		out.Body = io.NopCloser(strings.NewReader(""))
		pumpCancel()
		finish(false)
		return out, nil
	}
	kind := BodyBytes
	if first.kind == "event" {
		kind = BodyEvents
	}
	out.Kind = kind

	pipeR, pipeW := io.Pipe()
	stopAbort := abortOnCancel(pumpCtx)
	done := make(chan struct{})
	var closeErr error
	out.Body = pipeR
	out.closeOnce = func() error {
		_ = pipeR.Close()
		pumpCancel()
		// Cancel the JS reader so a producer blocked inside the loop
		// (waiting on a fetch chunk) unwinds instead of hanging Close.
		pr.loop.RunOnLoop(func(rt *moejs.Runtime) {
			_, _ = rt.CallFunction(pr.helpers.pumpCancel, moejs.Undefined(), reader)
		})
		<-done
		return closeErr
	}
	go func() {
		defer close(done)
		defer func() {
			if stopAbort != nil {
				stopAbort()
			}
			pumpCancel()
			finish(false)
		}()
		chunk := first
		for {
			if chunk.done {
				_ = pipeW.Close()
				return
			}
			if chunk.kind != first.kind {
				closeErr = fmt.Errorf("%w: stream chunk kind changed from %q to %q", ErrBadHandleBody, first.kind, chunk.kind)
				_ = pipeW.CloseWithError(closeErr)
				return
			}
			var payload []byte
			if chunk.kind == "event" {
				payload = append(append([]byte{}, chunk.event...), '\n')
			} else {
				payload = chunk.raw
			}
			if _, werr := pipeW.Write(payload); werr != nil {
				// Reader went away (Close or pipeline abort): stop the
				// producer instead of surfacing a write error nobody
				// is reading anymore.
				pr.loop.RunOnLoop(func(rt *moejs.Runtime) {
					_, _ = rt.CallFunction(pr.helpers.pumpCancel, moejs.Undefined(), reader)
				})
				return
			}
			next, perr := pr.pumpNextOnce(reader)
			if perr != nil {
				if pumpCtx.Err() != nil {
					_ = pipeW.CloseWithError(pumpCtx.Err())
					return
				}
				closeErr = fmt.Errorf("pluginrt: plugin %q hook %q stream: %w", pluginID, "handle", perr)
				_ = pipeW.CloseWithError(closeErr)
				return
			}
			chunk = next
		}
	}()
	return out, nil
}

// scalarString renders one header value the host pulled out of JS.
func scalarString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int64:
		return strconv.FormatInt(x, 10)
	default:
		return fmt.Sprint(x)
	}
}

// beginHookSignal creates the per-call AbortSignal on the loop and aborts
// it when callCtx ends. The returned stop unregisters the watcher.
func (pr *pooledRuntime) beginHookSignal(callCtx context.Context) (moejs.Value, func() bool, error) {
	var signalVal moejs.Value
	if err := pr.loop.Run(func(rt *moejs.Runtime) error {
		s, cerr := rt.CallFunction(pr.helpers.beginSignal, moejs.Undefined())
		if cerr != nil {
			return cerr
		}
		signalVal = s
		return nil
	}); err != nil {
		return moejs.Undefined(), func() bool { return true }, err
	}
	stop := context.AfterFunc(callCtx, func() {
		pr.loop.RunOnLoop(func(rt *moejs.Runtime) {
			_, _ = rt.CallFunction(pr.helpers.abortSignal, moejs.Undefined())
		})
	})
	return signalVal, func() bool { return stop() }, nil
}

// hookCtxValue builds the JS ctx every hook receives ({pluginId, account,
// platform, signal}) from the host-side CallContext. Account and platform
// are null when the call binds none; the values are fresh objects per call,
// so JS-side mutation cannot reach the Go holder's own binding.
func (pr *pooledRuntime) hookCtxValue(pluginID string, cc CallContext, signal moejs.Value) (moejs.Value, error) {
	platformVal := moejs.Null()
	accountVal := moejs.Null()
	if cc.Platform != nil {
		pv, err := pr.rt.FromGo(map[string]any{
			"platformId":   cc.Platform.PlatformID,
			"kind":         cc.Platform.Kind,
			"label":        cc.Platform.Label,
			"baseUrl":      cc.Platform.BaseURL,
			"allowedHosts": append([]string(nil), cc.Platform.AllowedHosts...),
		})
		if err != nil {
			return moejs.Undefined(), err
		}
		platformVal = pv
	}
	if cc.Account != nil && cc.Account.ID != "" {
		av, err := pr.rt.FromGo(map[string]any{"id": cc.Account.ID})
		if err != nil {
			return moejs.Undefined(), err
		}
		accountVal = av
	}
	return pr.rt.CallFunction(pr.helpers.makeCtx, moejs.Undefined(), moejs.String(pluginID), platformVal, accountVal, signal)
}

// callScope bundles one in-flight hook invocation's shared state.
type callScope struct {
	h        *Host
	pr       *pooledRuntime
	e        *entry
	pluginID string
}

// hookRunBoundary keeps the callCtx deadline plumbing in one place for
// the loop-backed invocations: interrupt the loop (not just the runtime,
// which would leave a sleeping loop asleep) when the context ends.
func (s *callScope) interruptOn(ctx context.Context) (stop func()) {
	stopF := context.AfterFunc(ctx, func() { s.pr.loop.Interrupt(ctx.Err()) })
	return func() { stopF() }
}
