// Streaming forward entry point (plan §4, A-path): the host owns the pipe.
//
// The host reads the upstream response body frame by frame and calls the
// plugin's exported forwardStream hook once per frame:
//
//		forwardStream(req, frame, emit)
//
//	  - req is the whole request as plain JSON data (model, input items,
//	    stream flag, tool declarations, account reference), the parsed
//	    reqJSON. The same req value is passed on every frame of one stream.
//	  - frame is one upstream frame as a string. Framing is the host's job:
//	    body is read line by line, SSE "data:" prefixes are stripped (one
//	    leading space, per SSE), blank lines and other SSE field lines
//	    (event:/id:/retry:/comment) are skipped, every other line is delivered
//	    verbatim. There is no sentinel frame: when body reaches EOF the
//	    host then calls the plugin's optional `onStreamEnd(req, emit)`
//	    export (same req value and same emit function as the frame calls,
//	    under the same per-frame timeout — the stream-finish signal; a
//	    plugin that holds a tail back across frames, like a stateful
//	    rewriter, flushes it from there) and only then finishes. Plugins
//	    without the export simply skip the call, so existing hooks are
//	    unaffected.
//	  - emit(eventJSON) hands one translated event back to the host. The same
//	    function is also reachable as host.stream.emit during the stream
//	    (the host global is swapped for the duration of the stream and
//	    restored afterwards). eventJSON is either a JSON string or a plain
//	    object; its shape is the JSON wire form of ir.Event as encoding/json
//	    writes it (field names, Kind as its numeric value, e.g.
//	    {"Kind":1,"Text":"..."} for KText). The host decodes it into ir.Event
//	    and passes it to sink; a malformed event is an error, never dropped.
//
// Backpressure is structural: one goroutine reads a frame, runs the hook,
// and only then reads the next frame — a slow sink stalls the body read, and
// no read-ahead buffers the stream. Every frame runs under the same
// CallTimeout deadline mechanism as Call (context.AfterFunc interrupts the
// runtime), so a hook that loops forever on one frame is interrupted within
// the bound and its runtime is discarded, never pooled.
//
// Hot reload: the entry (and its compiled module) is pinned at stream start;
// a Reload mid-stream swaps the registry entry and the in-flight stream
// keeps finishing on the old module, exactly like an in-flight Call.
package pluginrt

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/MoeForge/moejs"

	"agentfacade/internal/ir"
)

// ErrBadEventFrame: the plugin emitted an event that does not decode as
// ir.Event. The stream stops; the error is never swallowed.
var ErrBadEventFrame = errors.New("pluginrt: bad stream event frame")

// errStreamClosed is thrown into JS when emit is called after the stream
// ended (the plugin stashed host.stream.emit and calls it later).
var errStreamClosed = errors.New("pluginrt: stream.emit called after stream closed")

// errStreamFrameTooLarge bounds one body line, mirroring the fetch body cap.
var errStreamFrameTooLarge = errors.New("pluginrt: stream frame too large")

const maxStreamFrame = 8 << 20 // 8 MiB per frame line

// CallStream runs a plugin's stream forward hook (forwardStream) over
// body: each upstream frame is fed to the hook and each event the plugin
// emits is decoded into ir.Event and handed to sink, one at a time.
//
//   - reqJSON is the whole request as plain JSON data (see the package
//     comment above); empty means the hook receives null.
//   - body is the upstream response body the host has already obtained
//     (e.g. from host.http.fetch's streaming response, read host-side).
//   - sink receives the translated ir.Events; if sink returns an error the
//     stream stops and that error is returned verbatim.
//
// The account for host.store comes from WithAccount(ctx), as with Call. The
// The account for host.store comes from WithAccount(ctx), as with Call. Each
// frame runs under a fresh CallTimeout bound: a frame whose hook invocation
// overruns is interrupted, its runtime discarded, and CallStream returns the
// deadline error; there is no whole-stream window, so a long generation
// spanning many frames is not killed by one timer. Caveat: a body whose Read
// error. Caveat: a body whose Read blocks forever despite ctx expiry cannot
// be interrupted from here — callers pass bodies that honor ctx (http
// response bodies do).
func (h *Host) CallStream(ctx context.Context, pluginID string, reqJSON []byte, body io.Reader, sink func(ir.Event) error) error {
	if body == nil {
		return errors.New("pluginrt: CallStream: nil body")
	}
	if sink == nil {
		return errors.New("pluginrt: CallStream: nil sink")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	h.mu.RLock()
	e, ok := h.byID[pluginID]
	h.mu.RUnlock()
	if p := platformFromContext(ctx); p != nil && !p.Enabled {
		return fmt.Errorf("pluginrt: platform %q is disabled", p.PlatformID)
	}
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginNotFound, pluginID)
	}
	if e.state() != StateActive {
		if e.plugin.Err != nil {
			return fmt.Errorf("pluginrt: plugin %q is %s: %w", pluginID, e.state(), e.plugin.Err)
		}
		return fmt.Errorf("pluginrt: plugin %q is %s", pluginID, e.state())
	}
	hk, err := e.mod.Hook("forwardStream")
	if err != nil {
		return fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "forwardStream", err)
	}

	// No whole-stream callCtx: the CallTimeout bound is per frame (see
	// streamFrame), so a long generation spanning many frames is not
	// killed by one window. The holder carries only the caller's ctx,
	// which host.store/host.config read during a frame.
	pr, err := h.checkout(ctx, e, platformBucketOf(platformFromContext(ctx)))

	if err != nil {
		return fmt.Errorf("pluginrt: plugin %q runtime: %w", pluginID, err)
	}
	// Bind per-call state on the pooled runtime, cleared in finish below so
	// no account or context leaks into the next call on this runtime.
	accountID := accountFromContext(ctx)
	pr.holder.ctx = ctx
	pr.holder.accountID = accountID
	pr.holder.platform = platformFromContext(ctx)

	st := &streamState{pluginID: pluginID, sink: sink}
	emitVal := pr.rt.Function("emit", 1, func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
		return st.emit(pr.rt, args)
	})

	// Install host.stream.emit alongside the usual host primitives for
	// the duration of the stream; finish restores the plain host object
	// before the runtime goes back to the pool.
	merged := h.hostObject(pr.holder)
	merged["stream"] = map[string]any{"emit": emitVal}
	if err := pr.rt.SetGlobal("host", merged); err != nil {
		h.returnRuntime(pr, true)
		return fmt.Errorf("pluginrt: plugin %q stream: install host.stream: %w", pluginID, err)
	}

	// finish is the single exit path once the runtime is checked out and
	// host.stream installed: close the emit channel, restore the plain
	// host global, clear the holder, and pool (or drop) the runtime.
	finish := func(discard bool, ferr error) error {
		h.finishStream(pr, st, discard)
		return ferr
	}

	// req is parsed once and the same value passed per frame (see package
	// comment); a plugin mutating it mutates its own view only.
	var reqVal moejs.Value
	if len(reqJSON) == 0 {
		reqVal = moejs.Null()
	} else {
		v, perr := pr.rt.ParseJSON(reqJSON)
		if perr != nil {
			return finish(false, fmt.Errorf("pluginrt: plugin %q stream: req: %w", pluginID, perr))
		}
		reqVal = v
	}

	br := bufio.NewReader(body)
	for {
		if cerr := ctx.Err(); cerr != nil {
			return finish(false, cerr)
		}
		line, rerr := readStreamLine(br)
		if frame, isFrame := streamFrameOf(line); isFrame {
			if ferr := h.streamFrame(pr, hk, reqVal, emitVal, frame, st); ferr != nil {
				return ferr
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			return finish(false, fmt.Errorf("pluginrt: plugin %q stream: read: %w", pluginID, rerr))
		}
	}
	// EOF: the stream-finish signal. If the plugin exported onStreamEnd,
	// call it (same req value, same emit) so a stateful plugin can flush
	// whatever it held back across frames before the stream ends.
	if ferr := h.streamEnd(pr, e, reqVal, emitVal, st); ferr != nil {
		return ferr
	}
	return finish(false, nil)
}

// streamEnd delivers the EOF finish signal: if the plugin exported
// onStreamEnd, invoke it once with (req, emit) under the same per-frame
// timeout as a frame call, so a stateful plugin can flush what it held
// back across frames. No export means no signal (existing plugins
// unaffected). Errors fold into finish exactly like a frame's: a recorded
// sink/bad-frame fatal bubbles verbatim, a JS throw is wrapped, a pending
// promise discards the runtime.
func (h *Host) streamEnd(pr *pooledRuntime, e *entry, reqVal, emitVal moejs.Value, st *streamState) error {
	pluginID := st.pluginID
	ek, err := e.mod.Hook("onStreamEnd")
	if err != nil {
		return nil
	}
	frameCtx, cancel := context.WithTimeout(pr.holder.ctx, h.callTimeout())
	defer cancel()
	saved := pr.holder.ctx
	pr.holder.ctx = frameCtx
	defer func() { pr.holder.ctx = saved }()
	stop := context.AfterFunc(frameCtx, func() { pr.rt.Interrupt(frameCtx.Err()) })
	res, err := pr.rt.Call(ek, reqVal, emitVal)
	stop()
	if err != nil {
		h.finishStream(pr, st, discardAfter(err))
		if st.fatal != nil {
			return st.fatal
		}
		return fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "onStreamEnd", err)
	}
	if st.fatal != nil {
		h.finishStream(pr, st, false)
		return st.fatal
	}
	if pstate, result, isPromise := moejs.PromiseResult(res); isPromise {
		switch pstate {
		case moejs.PromiseFulfilled:
		case moejs.PromiseRejected:
			h.finishStream(pr, st, false)
			return fmt.Errorf("pluginrt: plugin %q hook %q rejected: %s",
				pluginID, "onStreamEnd", rejectReason(pr.rt, result))
		default:
			h.finishStream(pr, st, true)
			return fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "onStreamEnd", ErrHookPending)
		}
	}
	return nil
}

// streamFrame invokes forwardStream once for one frame and folds every
// outcome into finish: clean return, JS throw, recorded sink/bad-frame
// failure (which takes precedence and bubbles up verbatim), promise
// rejection/pending mirroring Call, and interrupt-on-deadline. It returns
// nil only when the frame completed cleanly and the loop may continue; on
// any failure it has already finished the runtime and returns a non-nil
// error for the caller to return as-is.
func (h *Host) streamFrame(pr *pooledRuntime, hk moejs.Hook, reqVal, emitVal moejs.Value, frame string, st *streamState) error {
	pluginID := st.pluginID
	// Per-frame bound: a fresh timer each frame (CallTimeout), so one long
	// generation across many frames survives while a single looping frame
	// is interrupted. The holder ctx is rebound for the frame so host
	// primitives opened during the frame see the frame deadline.
	frameCtx, cancel := context.WithTimeout(pr.holder.ctx, h.callTimeout())
	defer cancel()
	saved := pr.holder.ctx
	pr.holder.ctx = frameCtx
	defer func() { pr.holder.ctx = saved }()
	stop := context.AfterFunc(frameCtx, func() { pr.rt.Interrupt(frameCtx.Err()) })
	res, err := pr.rt.Call(hk, reqVal, moejs.String(frame), emitVal)
	stop()
	if err != nil {
		// A sink or bad-frame failure reached JS as a thrown Error; if the
		// plugin did not catch it, it surfaces here wrapped as an
		// Exception — the recorded fatal error wins and bubbles verbatim.
		h.finishStream(pr, st, discardAfter(err))
		if st.fatal != nil {
			return st.fatal
		}
		return fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "forwardStream", err)
	}
	if st.fatal != nil {
		// The plugin caught the emit throw JS-side and returned normally;
		// the failure still stops the stream.
		h.finishStream(pr, st, false)
		return st.fatal
	}
	// Await a promise the hook returned, as far as moejs's job drain
	// settled it (same handling as Call).
	if pstate, result, isPromise := moejs.PromiseResult(res); isPromise {
		switch pstate {
		case moejs.PromiseFulfilled:
			// Frame done.
		case moejs.PromiseRejected:
			h.finishStream(pr, st, false)
			return fmt.Errorf("pluginrt: plugin %q hook %q rejected: %s",
				pluginID, "forwardStream", rejectReason(pr.rt, result))
		default: // pending
			h.finishStream(pr, st, true)
			return fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "forwardStream", ErrHookPending)
		}
	}
	return nil
}

// finishStream closes emit and restores the plain host global, then pools
// (or drops) the runtime. It is streamFrame's exit helper; CallStream's
// own finish closure covers the paths that never reach a frame call.
func (h *Host) finishStream(pr *pooledRuntime, st *streamState, discard bool) {
	st.closed = true
	if !discard {
		_ = pr.rt.SetGlobal("host", h.hostObject(pr.holder))
	}
	pr.holder.ctx = nil
	pr.holder.accountID = ""
	pr.holder.platform = nil
	h.returnRuntime(pr, discard)
}

// streamState is the per-stream emit channel state: the sink, whether
// the stream is closed, and the first fatal failure (sink error verbatim
// or a bad-frame decode error). Only the goroutine running the hook touches
// it — emit runs on the JS goroutine, which is that same goroutine.
type streamState struct {
	pluginID string
	sink     func(ir.Event) error
	closed   bool
	fatal    error // first sink/bad-frame failure; stops the stream
}

// emit is the JS-side emit(eventJSON): decode one ir.Event from a JSON
// string or a plain object, hand it to sink, and throw (returning the
// error) on any failure. Sink and bad-frame failures are also recorded in
// fatal so the host loop stops the stream even if the plugin catches the
// throw and carries on.
func (s *streamState) emit(rt *moejs.Runtime, args []moejs.Value) (moejs.Value, error) {
	if s.closed {
		return moejs.Null(), errStreamClosed
	}
	if s.fatal != nil {
		return moejs.Null(), s.fatal
	}
	a := moejs.Arg(args, 0)
	var raw []byte
	if a.IsString() {
		raw = []byte(a.AsString().GoString())
	} else {
		b, err := rt.AppendJSON(nil, a)
		if err != nil {
			boerr := fmt.Errorf("%w: event is not JSON: %v", ErrBadEventFrame, err)
			s.fatal = boerr
			return moejs.Null(), boerr
		}
		raw = b
	}
	var ev ir.Event
	if err := json.Unmarshal(raw, &ev); err != nil {
		boerr := fmt.Errorf("%w: %v", ErrBadEventFrame, err)
		s.fatal = boerr
		return moejs.Null(), boerr
	}
	if err := s.sink(ev); err != nil {
		s.fatal = err
		return moejs.Null(), err
	}
	return moejs.Undefined(), nil
}

// readStreamLine reads one \n-terminated line from r and returns it without
// the terminator (a trailing \r is stripped). Data followed by io.EOF is
// returned together with io.EOF so the caller can deliver the final
// unterminated frame before finishing. A line over maxStreamFrame fails
// with errStreamFrameTooLarge.
func readStreamLine(r *bufio.Reader) (string, error) {
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(frag) > 0 {
			buf = append(buf, frag...)
			if len(buf) > maxStreamFrame {
				return "", errStreamFrameTooLarge
			}
		}
		switch {
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		case err == nil:
			s := strings.TrimSuffix(string(buf), "\n")
			return strings.TrimSuffix(s, "\r"), nil
		case errors.Is(err, io.EOF):
			return strings.TrimSuffix(string(buf), "\r"), io.EOF
		default:
			return strings.TrimSuffix(string(buf), "\r"), err
		}
	}
}

// streamFrameOf classifies one body line into the frame the plugin
// receives. SSE handling is the host's: "data:" lines become frames with the
// prefix (and one leading space) stripped; blank lines, comments, and
// event:/id:/retry: field lines are not frames. Any other line is a frame
// verbatim, so plain line-oriented bodies (NDJSON, vendor protocols) pass
// through untouched.
func streamFrameOf(line string) (string, bool) {
	if line == "" {
		return "", false
	}
	if rest, ok := strings.CutPrefix(line, "data:"); ok {
		return strings.TrimPrefix(rest, " "), true
	}
	if strings.HasPrefix(line, ":") {
		return "", false
	}
	for _, field := range []string{"event:", "id:", "retry:"} {
		if strings.HasPrefix(line, field) {
			return "", false
		}
	}
	return line, true
}

// ErrHookMissing: the named plugin has no such export. CallForward
// returns it wrapped so callers (pipeline) can fall back to the
// forwardStream surface instead of surfacing a hard failure.
var ErrHookMissing = errors.New("pluginrt: hook not exported")

// HasHook reports whether pluginID's compiled module exports hook.
// It reads the module's static export list (moejs Module.Exports) —
// no runtime checkout, no hook execution — so a caller can probe
// "does this plugin export forward?" before choosing a surface.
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

// CallForward runs a plugin's whole-request forward hook — the
// self-fetching surface, CallStream's single-shot sibling:
//
//		forward(req, emit)
//
//	  - req is the whole request as plain JSON data (same shape
//	    CallStream passes to forwardStream per frame).
//	  - emit(eventJSON) hands one translated event back to the
//	    host, exactly as in CallStream — the same emit function is
//	    also installed as host.stream.emit for the duration of the
//	    call, and events decode through the same streamState path
//	    (malformed event = ErrBadEventFrame, sink error stops the
//	    call and bubbles verbatim).
//	  - The hook's return value is read for its {status} field
//	    (the plugins' documented {status, upstreamMaxTokens,
//	    upstreamError?} reply); a missing/unparseable status reads
//	    as 200 — the events already delivered are the reply, the
//	    status is bookkeeping. A JS throw is wrapped like
//	    CallStream's frame failures; a rejected promise keeps the
//	    runtime, a pending one discards it. The whole call runs
//	    under one CallTimeout window (forward does its own fetch
//	    internally, so per-frame windows make no sense here).
//
// CallForward is the status-only compatibility wrapper; CallForwardResult
// returns the complete ForwardResult reply.
//
// No forward export: ErrHookMissing (wrapped) — never silent, so the
// caller can degrade to forwardStream deliberately. The account for
// host.store comes from WithAccount(ctx), as with CallStream.
func (h *Host) CallForward(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (int, error) {
	res, err := h.CallForwardResult(ctx, pluginID, reqJSON, sink)
	if err != nil {
		return 0, err
	}
	return res.Status, nil
}

// ForwardResult is the complete return reply of a plugin's forward hook:
// {status?, queued?, upstreamError?: {status?, message?, businessCode?}}.
// Plugins that self-fetch upstream sometimes report a queue or an upstream
// error declaratively in the return object without emitting a KError event;
// these fields carry that fact so the pipeline can normalize it instead of
// losing it to the status-only legacy surface.
type ForwardResult struct {
	Status          int
	Queued          bool
	UpstreamStatus  int
	UpstreamCode    string
	UpstreamMessage string
	// HasUpstreamError distinguishes an absent upstreamError from one that
	// carries only a code/message (or a 200 business-error envelope).
	HasUpstreamError bool
}

// CallForwardResult runs the forward hook and reads its complete return
// reply. Status defaults to 200 (the emitted events are the reply payload);
// queued and the upstreamError object are read when present.
func (h *Host) CallForwardResult(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (ForwardResult, error) {
	if sink == nil {
		return ForwardResult{}, errors.New("pluginrt: CallForward: nil sink")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if p := platformFromContext(ctx); p != nil && !p.Enabled {
		return ForwardResult{}, fmt.Errorf("pluginrt: platform %q is disabled", p.PlatformID)
	}
	h.mu.RLock()
	e, ok := h.byID[pluginID]
	h.mu.RUnlock()
	if !ok {
		return ForwardResult{}, fmt.Errorf("%w: %q", ErrPluginNotFound, pluginID)
	}
	if e.state() != StateActive {
		if e.plugin.Err != nil {
			return ForwardResult{}, fmt.Errorf("pluginrt: plugin %q is %s: %w", pluginID, e.state(), e.plugin.Err)
		}
		return ForwardResult{}, fmt.Errorf("pluginrt: plugin %q is %s", pluginID, e.state())
	}
	hk, err := e.mod.Hook("forward")
	if err != nil {
		return ForwardResult{}, fmt.Errorf("%w: plugin %q hook %q: %v", ErrHookMissing, pluginID, "forward", err)
	}

	callCtx, cancel := context.WithTimeout(ctx, h.callTimeout())
	defer cancel()

	pr, err := h.checkout(callCtx, e, platformBucketOf(platformFromContext(ctx)))
	if err != nil {
		return ForwardResult{}, fmt.Errorf("pluginrt: plugin %q runtime: %w", pluginID, err)
	}
	pr.holder.ctx = callCtx
	pr.holder.accountID = accountFromContext(ctx)
	pr.holder.platform = platformFromContext(ctx)

	st := &streamState{pluginID: pluginID, sink: sink}
	emitVal := pr.rt.Function("emit", 1, func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
		return st.emit(pr.rt, args)
	})
	merged := h.hostObject(pr.holder)
	merged["stream"] = map[string]any{"emit": emitVal}
	if err := pr.rt.SetGlobal("host", merged); err != nil {
		h.returnRuntime(pr, true)
		return ForwardResult{}, fmt.Errorf("pluginrt: plugin %q forward: install host.stream: %w", pluginID, err)
	}
	finish := func(discard bool, out ForwardResult, ferr error) (ForwardResult, error) {
		h.finishStream(pr, st, discard)
		return out, ferr
	}

	var reqVal moejs.Value
	if len(reqJSON) == 0 {
		reqVal = moejs.Null()
	} else {
		v, perr := pr.rt.ParseJSON(reqJSON)
		if perr != nil {
			return finish(false, ForwardResult{}, fmt.Errorf("pluginrt: plugin %q forward: req: %w", pluginID, perr))
		}
		reqVal = v
	}

	stop := context.AfterFunc(callCtx, func() { pr.rt.Interrupt(callCtx.Err()) })
	res, err := pr.rt.Call(hk, reqVal, emitVal)
	stop()
	if err != nil {
		h.finishStream(pr, st, discardAfter(err))
		if st.fatal != nil {
			return ForwardResult{}, st.fatal
		}
		return ForwardResult{}, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "forward", err)
	}
	if st.fatal != nil {
		return finish(false, ForwardResult{}, st.fatal)
	}
	if pstate, result, isPromise := moejs.PromiseResult(res); isPromise {
		switch pstate {
		case moejs.PromiseFulfilled:
			res = result
		case moejs.PromiseRejected:
			return finish(false, ForwardResult{}, fmt.Errorf("pluginrt: plugin %q hook %q rejected: %s",
				pluginID, "forward", rejectReason(pr.rt, result)))
		default:
			return finish(true, ForwardResult{}, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, "forward", ErrHookPending))
		}
	}
	out := ForwardResult{Status: 200}
	if res.IsObject() {
		readForwardReply(pr.rt, res, &out)
	}
	return finish(false, out, nil)
}

// readForwardReply fills out from the plugin forward hook's return object:
// status (default 200), queued bool, and the upstreamError object's
// status/message plus businessCode (falling back to a legacy string code).
func readForwardReply(rt *moejs.Runtime, res moejs.Value, out *ForwardResult) {
	if v, err := rt.Get(res, "status"); err == nil && v.IsNumber() {
		if n := v.AsNumber(); n > 0 {
			out.Status = int(n)
		}
	}
	if v, err := rt.Get(res, "queued"); err == nil && v.IsBool() {
		out.Queued = v.AsBool()
	}
	ue, err := rt.Get(res, "upstreamError")
	if err != nil || !ue.IsObject() {
		return
	}
	out.HasUpstreamError = true
	if v, err := rt.Get(ue, "status"); err == nil && v.IsNumber() {
		if n := v.AsNumber(); n > 0 {
			out.UpstreamStatus = int(n)
		}
	}
	if v, err := rt.Get(ue, "message"); err == nil && v.IsString() {
		out.UpstreamMessage = v.AsString().GoString()
	}
	code := ""
	if v, err := rt.Get(ue, "businessCode"); err == nil {
		code = scalarText(v)
	}
	if code == "" {
		if v, err := rt.Get(ue, "code"); err == nil {
			code = scalarText(v)
		}
	}
	out.UpstreamCode = code
}

func scalarText(v moejs.Value) string {
	switch {
	case v.IsString():
		return strings.TrimSpace(v.AsString().GoString())
	case v.IsNumber():
		n := v.AsNumber()
		if n == float64(int64(n)) {
			return strconv.FormatInt(int64(n), 10)
		}
		return strconv.FormatFloat(n, 'f', -1, 64)
	default:
		return ""
	}
}
