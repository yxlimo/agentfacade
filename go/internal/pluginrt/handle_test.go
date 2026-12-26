package pluginrt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// handle_test.go pins the handle(ctx, call) + standard Response contract:
// the three body shapes, first-chunk latency on streams, ctx/call echo,
// signal cancellation, declarative-failure headers, manifest dialect
// normalization, and that a forward-only plugin no longer answers.

func scanHandlePlugin(t *testing.T, source string) (*Host, Plugin) {
	t.Helper()
	return scanHandlePluginWithOptions(t, source, HostOptions{})
}

func scanHandlePluginWithOptions(t *testing.T, source string, opts HostOptions) (*Host, Plugin) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "handleprobe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHost([]string{dir}, opts)
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	return h, list[0]
}

const handleManifest = `export const manifest = { id: "handleprobe", api: "^1", platforms: [{ kind: "handlekind", label: "Handle", dialect: "messages" }] };`

func callHandleOK(t *testing.T, h *Host, ctx context.Context) *HandleResult {
	t.Helper()
	res, err := h.CallHandle(ctx, "handleprobe", HandleCall{
		ModelID: "m-1", Dialect: "anthropic",
		Body: json.RawMessage(`{"model":"m-1","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}`),
	})
	if err != nil {
		t.Fatalf("CallHandle: %v", err)
	}
	return res
}

func readHandleBody(t *testing.T, res *HandleResult) string {
	t.Helper()
	defer func() { _ = res.Close() }()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return string(b)
}

func TestCallHandleObjectBodyAndCtxCallEcho(t *testing.T) {
	src := handleManifest + `
export async function handle(ctx, call) {
  return {
    status: 201,
    headers: { "x-echo-model": call.modelId, "x-echo-body-model": String(call.body.model), "x-echo-dialect": call.dialect, "x-echo-account": String(ctx.account && ctx.account.id), "x-echo-platform": String(ctx.platform && ctx.platform.platformId), "x-echo-signal": String(!!ctx.signal && ctx.signal.aborted === false), "x-call-has-signal": String("signal" in call) },
    body: { choices: [{ message: { content: "pong" } }] },
  };
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	ctx := WithCall(context.Background(), CallContext{
		Account:  &CallAccount{ID: "acct-1"},
		Platform: &PlatformContext{PlatformID: "plat-1", Kind: "handlekind", Enabled: true},
	})
	res := callHandleOK(t, h, ctx)
	if res.Status != 201 {
		t.Fatalf("status = %d, want 201", res.Status)
	}
	if res.Kind != BodyObject {
		t.Fatalf("kind = %q, want object", res.Kind)
	}
	wantHeaders := map[string]string{
		"x-echo-model": "m-1", "x-echo-body-model": "m-1", "x-echo-dialect": "anthropic",
		"x-echo-account": "acct-1", "x-echo-platform": "plat-1", "x-echo-signal": "true", "x-call-has-signal": "false",
	}
	for k, want := range wantHeaders {
		if got := res.Headers[k]; got != want {
			t.Fatalf("header %s = %q, want %q (all: %v)", k, got, want, res.Headers)
		}
	}
	body := readHandleBody(t, res)
	if !strings.Contains(body, "pong") {
		t.Fatalf("body = %s, want dialect object with pong", body)
	}
	if got := p.Manifest.DialectForKind("handlekind"); got != "anthropic" {
		t.Fatalf("manifest dialect normalized = %q, want anthropic (messages folded)", got)
	}
}

func TestCallHandleEventStreamBody(t *testing.T) {
	src := handleManifest + `
export async function handle(ctx, call) {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue({ Kind: 1, Text: "hello" });
      c.enqueue({ Kind: 1, Text: " world" });
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	res := callHandleOK(t, h, context.Background())
	if res.Kind != BodyEvents {
		t.Fatalf("kind = %q, want events", res.Kind)
	}
	body := readHandleBody(t, res)
	lines := strings.Split(strings.TrimSpace(body), "\n")
	if len(lines) != 2 {
		t.Fatalf("event lines = %d (%q), want 2 NDJSON objects", len(lines), body)
	}
	var ev struct {
		Text string
	}
	if err := json.Unmarshal([]byte(lines[0]), &ev); err != nil || ev.Text != "hello" {
		t.Fatalf("first event = %s err=%v, want hello", lines[0], err)
	}
}

func TestCallHandleRawBytesStreamFirstChunkEarly(t *testing.T) {
	// The producer enqueues the first chunk, then blocks on a fetch the
	// test holds shut. The first chunk must reach the caller while the
	// producer is still blocked: a host that buffers the whole stream
	// before returning the first read fails the entered-check below.
	release := make(chan struct{})
	entered := make(chan struct{})
	var enterOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		enterOnce.Do(func() { close(entered) })
		<-release
		_, _ = w.Write([]byte("x"))
	}))
	defer srv.Close()

	src := `export const manifest = { id: "handleprobe", api: "^1", platforms: [{ kind: "handlekind", label: "Handle", allowedHosts: ["127.0.0.1"] }] };
export async function handle(ctx, call) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(c) {
      c.enqueue(enc.encode("first\n"));
      try { await fetch("` + srv.URL + `/block"); } catch (e) {}
      try { c.enqueue(enc.encode("second\n")); } catch (e) {}
      try { c.close(); } catch (e) {}
    },
  });
  return new Response(stream, { status: 200 });
}`
	h, p := scanHandlePluginWithOptions(t, src, HostOptions{AllowInternal: true})
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	res := callHandleOK(t, h, context.Background())
	defer func() { _ = res.Close() }()
	if res.Kind != BodyBytes {
		t.Fatalf("kind = %q, want bytes", res.Kind)
	}
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("producer never reached the blocking fetch")
	}
	// Producer is blocked inside fetch now; the first chunk must still
	// be readable.
	buf := make([]byte, 64)
	n, err := res.Body.Read(buf)
	if err != nil {
		t.Fatalf("first read: %v", err)
	}
	if string(buf[:n]) != "first\n" {
		t.Fatalf("first chunk = %q, want first\\n", buf[:n])
	}
	close(release)
	rest, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("rest read: %v", err)
	}
	if string(rest) != "second\n" {
		t.Fatalf("rest = %q, want second\\n", rest)
	}
}

func TestCallHandleSignalCancellationReachesPlugin(t *testing.T) {
	src := handleManifest + `
export async function handle(ctx, call) {
  const enc = new TextEncoder();
  const NL = String.fromCharCode(10);
  const signal = ctx.signal;
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode("before" + NL + "init:" + String(signal.aborted) + NL + "callhas:" + String("signal" in call) + NL));
      const wait = new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          try { c.enqueue(enc.encode("listener-fired:" + String(signal.aborted) + NL)); } catch (e) {}
          resolve();
        }, { once: true });
        setTimeout(resolve, 3000);
      });
      wait.then(() => {
        try { c.close(); } catch (e) {}
      });
    },
  });
  return new Response(stream, { status: 200 });
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	res := callHandleOK(t, h, ctx)
	defer func() { _ = res.Close() }()

	buf := make([]byte, 64)
	n, err := res.Body.Read(buf)
	if err != nil || !strings.HasPrefix(string(buf[:n]), "before\ninit:false\ncallhas:false") {
		t.Fatalf("first chunk = %q err=%v, want before/init:false/callhas:false", buf[:n], err)
	}
	cancel()
	done := make(chan string, 1)
	go func() {
		b, _ := io.ReadAll(res.Body)
		done <- string(b)
	}()
	select {
	case rest := <-done:
		if !strings.Contains(rest, "listener-fired:true") {
			t.Fatalf("after cancel rest = %q, want the abort listener to fire with aborted=true", rest)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stream did not finish after cancel within 5s")
	}
}

func TestCallHandleMixedStreamKindsError(t *testing.T) {
	src := handleManifest + `
export async function handle(ctx, call) {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue({ Kind: 1, Text: "object-first" });
      c.enqueue("string-second");
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	res := callHandleOK(t, h, context.Background())
	defer func() { _ = res.Close() }()
	_, err := io.ReadAll(res.Body)
	if err == nil {
		t.Fatal("mixed-kind stream must error on read")
	}
	if !errors.Is(err, ErrBadHandleBody) {
		t.Fatalf("read err = %v, want ErrBadHandleBody", err)
	}
}

func TestCallHandleDeclarativeFailureHeaders(t *testing.T) {
	src := handleManifest + `
export async function handle(ctx, call) {
  return new Response("{}", {
    status: 200,
    headers: {
      "x-agentfacade-queued": "1",
      "x-agentfacade-upstream-status": "429",
      "x-agentfacade-upstream-code": "rate_limited",
      "x-agentfacade-upstream-message": "slow down",
    },
  });
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	res := callHandleOK(t, h, context.Background())
	defer func() { _ = res.Close() }()
	if !res.Forward.Queued {
		t.Fatalf("Forward.Queued = false, want true (headers %v)", res.Headers)
	}
	if !res.Forward.HasUpstreamError || res.Forward.UpstreamStatus != 429 || res.Forward.UpstreamCode != "rate_limited" || res.Forward.UpstreamMessage != "slow down" {
		t.Fatalf("Forward = %+v, want 429/rate_limited/slow down", res.Forward)
	}
}

func TestCallHandleForwardOnlyPluginHasNoHandle(t *testing.T) {
	src := handleManifest + `
export async function forward(req, emit) {
  emit({ Kind: 1, Text: "old path" });
  return { status: 200 };
}`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	if h.HasHook("handleprobe", "handle") {
		t.Fatal("forward-only plugin must not probe as handle")
	}
	// HasHook stays a truthful static-export probe (admin probes other
	// hooks through it); the forward surface is gone because nothing
	// calls it anymore — CallHandle below is the proof.
	if !h.HasHook("handleprobe", "forward") {
		t.Fatal("HasHook must keep reporting real exports truthfully")
	}
	_, err := h.CallHandle(context.Background(), "handleprobe", HandleCall{ModelID: "m-1", Dialect: "chat", Body: json.RawMessage(`{"model":"m-1"}`)})
	if !errors.Is(err, ErrHookMissing) {
		t.Fatalf("CallHandle err = %v, want ErrHookMissing", err)
	}
	for _, c := range h.CapabilitiesOf("handleprobe") {
		if c == CapHandle {
			t.Fatal("forward-only plugin must not carry the handle capability")
		}
	}
}

// TestHandleAndHookCtxShapeAgree pins that handle(ctx, call) and an ordinary
// hook receive the identical ctx shape from the shared builder: an unbound
// or empty-id account reads as null on both paths, never as an {id:""} object
// on one path and null on the other
func TestHandleAndHookCtxShapeAgree(t *testing.T) {
	src := handleManifest + `
function shape(ctx) {
  return {
    account: ctx.account === null ? "null" : (ctx.account ? String(ctx.account.id) : "undef"),
    platform: ctx.platform === null ? "null" : (ctx.platform ? String(ctx.platform.platformId) : "undef"),
    signal: typeof ctx.signal,
  };
}
export async function probe(ctx) { return shape(ctx); }
export async function handle(ctx, call) { return { status: 200, body: shape(ctx) }; }
`
	h, p := scanHandlePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s err=%v", p.State, p.Err)
	}
	cases := []struct {
		name string
		ctx  context.Context
		want map[string]any
	}{
		{"no binding", context.Background(), map[string]any{"account": "null", "platform": "null", "signal": "object"}},
		{"empty account id", WithCall(context.Background(), CallContext{Account: &CallAccount{ID: ""}}), map[string]any{"account": "null", "platform": "null", "signal": "object"}},
		{"bound account and platform", WithCall(context.Background(), CallContext{
			Account:  &CallAccount{ID: "acct-1"},
			Platform: &PlatformContext{PlatformID: "plat-1", Kind: "handlekind", Enabled: true},
		}), map[string]any{"account": "acct-1", "platform": "plat-1", "signal": "object"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := h.CallHook(tc.ctx, "handleprobe", "", "probe", nil)
			if err != nil {
				t.Fatalf("probe hook: %v", err)
			}
			var hookShape map[string]any
			if err := json.Unmarshal(raw, &hookShape); err != nil {
				t.Fatalf("probe result not object: %v (%s)", err, raw)
			}
			res := callHandleOK(t, h, tc.ctx)
			var handleShape map[string]any
			body := readHandleBody(t, res)
			if err := json.Unmarshal([]byte(body), &handleShape); err != nil {
				t.Fatalf("handle body not object: %v (%s)", err, body)
			}
			for key, want := range tc.want {
				if hookShape[key] != want {
					t.Fatalf("hook ctx %s = %v, want %v (all: %v)", key, hookShape[key], want, hookShape)
				}
				if handleShape[key] != want {
					t.Fatalf("handle ctx %s = %v, want %v (hook shape %v)", key, handleShape[key], want, hookShape)
				}
			}
			if len(hookShape) != len(handleShape) {
				t.Fatalf("ctx shape key count drift: hook %v handle %v", hookShape, handleShape)
			}
		})
	}
}

func TestManifestDialectValidation(t *testing.T) {
	bad := `export const manifest = { id: "handleprobe", api: "^1", platforms: [{ kind: "handlekind", dialect: "carrier-pigeon" }] };
export async function handle(ctx, call) { return new Response("x"); }`
	_, p := scanHandlePlugin(t, bad)
	if p.State != StateFailed {
		t.Fatalf("unknown dialect state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), "dialect") {
		t.Fatalf("err = %v, want a dialect validation error", p.Err)
	}
}
