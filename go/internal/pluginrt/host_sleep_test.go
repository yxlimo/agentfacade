package pluginrt

// Host-side tests for host.sleep(ms) and generic one-round loginFlow.poll
// behaviour. Every plugin here is a minimal synthetic plugin written into
// t.TempDir(); none of these tests reference real plugin directories.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const hostSleepPluginSrc = `
export const manifest = { id: "sleepsyn", api: "^1", kind: "testsyn", label: "SleepSyn", login: "device" };

let calls = 0;

export async function sleepEcho(ctx, args) {
  const started = host.now();
  await host.sleep(args.ms);
  return {
    ok: true,
    elapsedMs: host.now() - started,
    hasSleep: typeof host.sleep === "function",
    hasSetTimeout: typeof globalThis.setTimeout !== "undefined",
    hasSetInterval: typeof globalThis.setInterval !== "undefined",
  };
}

export async function sleepArg(ctx, args) {
  try {
    if (args && args.missing) {
      await host.sleep();
    } else if (args && args.literal === "NaN") {
      await host.sleep(NaN);
    } else if (args && args.literal === "Infinity") {
      await host.sleep(Infinity);
    } else if (args && args.literal === "negative") {
      await host.sleep(-1);
    } else if (args && args.literal === "extra") {
      await host.sleep(1, 2);
    } else {
      await host.sleep(args.ms);
    }
    return { resolved: true };
  } catch (e) {
    return { rejected: true, message: String((e && e.message) || e) };
  }
}

export async function interruptSleep(ctx, args) {
  calls += 1;
  await host.sleep(args.ms);
  return { calls };
}

export async function callCount() {
  return { calls };
}

export const loginFlow = {
  method: "device",
  label: "sleepsyn",
  timeoutMs: 30000,
  pollIntervalMs: 20,
  async begin() {
    return { method: "device", expiresAtMs: host.now() + 30000, state: { ok: true } };
  },
  async poll(ctx, input) {
    const ms = Number(input.ticket && input.ticket.pollIntervalMs) || 20;
    await host.sleep(ms);
    calls += 1;
    if (calls < 2) return { state: "pending" };
    return { state: "approved", session: { rounds: calls } };
  },
  async commit(ctx, input) {
    return "session:testsyn:acct";
  },
};
`

func newSyntheticSleepHost(t *testing.T, timeout time.Duration) *Host {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "sleepsyn")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(hostSleepPluginSrc), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{CallTimeout: timeout})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	list := h.List()
	if len(list) != 1 || list[0].State != StateActive {
		t.Fatalf("plugins = %+v (err=%v), want one active synthetic plugin", list, list[0].Err)
	}
	return h
}

func decodeHookMap(t *testing.T, raw json.RawMessage, what string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("%s: decode %s: %v", what, raw, err)
	}
	return m
}

func TestHostSleepResolvesWithinDeadline(t *testing.T) {
	h := newSyntheticSleepHost(t, time.Second)
	started := time.Now()
	raw, err := h.CallHook(context.Background(), "sleepsyn", "", "sleepEcho", map[string]any{"ms": 30})
	if err != nil {
		t.Fatalf("sleepEcho: %v", err)
	}
	elapsed := time.Since(started)
	m := decodeHookMap(t, raw, "sleepEcho")
	if m["ok"] != true {
		t.Fatalf("sleepEcho = %v, want ok:true", m)
	}
	if m["hasSleep"] != true {
		t.Fatalf("sleepEcho hasSleep = %v, want true", m["hasSleep"])
	}
	// The event loop installs the Node timer globals by design (fetch and
	// timers settle there); host.sleep stays the bounded wait primitive.
	if m["hasSetTimeout"] != true || m["hasSetInterval"] != true {
		t.Fatalf("sleepEcho globals setTimeout=%v setInterval=%v, want both present (event loop timers)", m["hasSetTimeout"], m["hasSetInterval"])
	}
	if elapsed < 25*time.Millisecond {
		t.Fatalf("sleepEcho returned in %v, want >=25ms (real host.sleep wait)", elapsed)
	}
	if elapsed > 900*time.Millisecond {
		t.Fatalf("sleepEcho returned in %v, want within call deadline", elapsed)
	}
}

func TestHostSleepRejectsInvalidArguments(t *testing.T) {
	h := newSyntheticSleepHost(t, time.Second)
	cases := []struct {
		name string
		args map[string]any
		want string
	}{
		{"negative", map[string]any{"literal": "negative"}, "negative"},
		{"NaN", map[string]any{"literal": "NaN"}, "NaN"},
		{"Infinity", map[string]any{"literal": "Infinity"}, "Infinity"},
		{"string", map[string]any{"ms": "10"}, "non-number"},
		{"missing", map[string]any{"missing": true}, "missing"},
		{"extra", map[string]any{"literal": "extra"}, "exactly one"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := h.CallHook(context.Background(), "sleepsyn", "", "sleepArg", tc.args)
			if err != nil {
				t.Fatalf("sleepArg(%s): %v", tc.name, err)
			}
			m := decodeHookMap(t, raw, "sleepArg "+tc.name)
			if m["rejected"] != true {
				t.Fatalf("sleepArg(%s) = %v, want rejected:true", tc.name, m)
			}
			msg, _ := m["message"].(string)
			if !strings.Contains(msg, "host.sleep") || !strings.Contains(msg, tc.want) {
				t.Fatalf("sleepArg(%s) message = %q, want host.sleep + %q", tc.name, msg, tc.want)
			}
		})
	}
}

func TestHostSleepRejectsBeyondCallDeadline(t *testing.T) {
	h := newSyntheticSleepHost(t, 120*time.Millisecond)
	started := time.Now()
	raw, err := h.CallHook(context.Background(), "sleepsyn", "", "sleepArg", map[string]any{"ms": 5000})
	if err != nil {
		t.Fatalf("sleepArg(over limit): %v", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("over-limit rejection took %v, want immediate rejection", elapsed)
	}
	m := decodeHookMap(t, raw, "sleepArg over limit")
	if m["rejected"] != true {
		t.Fatalf("over-limit result = %v, want rejected:true", m)
	}
	msg, _ := m["message"].(string)
	if !strings.Contains(msg, "host.sleep") || !strings.Contains(msg, "超出调用时限") {
		t.Fatalf("over-limit message = %q, want host.sleep + 超出调用时限", msg)
	}
}

func TestHostSleepContextTimeoutDiscardsRuntimeAndNextCallWorks(t *testing.T) {
	h := newSyntheticSleepHost(t, 80*time.Millisecond)
	started := time.Now()
	_, err := h.CallHook(context.Background(), "sleepsyn", "", "interruptSleep", map[string]any{"ms": 5000})
	if err == nil {
		t.Fatal("interruptSleep with 5000ms under 80ms timeout succeeded, want context deadline error")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("interrupted sleep took %v, want bounded interruption", elapsed)
	}
	if !strings.Contains(err.Error(), "context deadline exceeded") &&
		!strings.Contains(err.Error(), "超出调用时限") &&
		!strings.Contains(err.Error(), "host.sleep") {
		t.Fatalf("interrupted sleep error = %v, want deadline/sleep reason", err)
	}
	// The interrupted runtime must be discarded: the fresh runtime's module
	// counter starts at 0, so callCount returns 1 (reuse would keep calls=1
	// from interruptSleep and return 2).
	raw, err := h.CallHook(context.Background(), "sleepsyn", "", "callCount", nil)
	if err != nil {
		t.Fatalf("callCount after interrupt: %v", err)
	}
	m := decodeHookMap(t, raw, "callCount after interrupt")
	if got, _ := m["calls"].(float64); got != 1 {
		t.Fatalf("callCount after interrupt = %v, want 1 (interrupted runtime must not be reused)", m["calls"])
	}
	// The next real call on the fresh runtime works normally.
	raw, err = h.CallHook(context.Background(), "sleepsyn", "", "sleepEcho", map[string]any{"ms": 5})
	if err != nil {
		t.Fatalf("sleepEcho after interrupt: %v", err)
	}
	if m := decodeHookMap(t, raw, "sleepEcho after interrupt"); m["ok"] != true {
		t.Fatalf("sleepEcho after interrupt = %v, want ok:true", m)
	}
}

func TestHostSleepContextCancelDiscardsRuntimeAndNextCallWorks(t *testing.T) {
	h := newSyntheticSleepHost(t, 5*time.Second)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(30 * time.Millisecond)
		cancel()
	}()
	started := time.Now()
	_, err := h.CallHook(ctx, "sleepsyn", "", "interruptSleep", map[string]any{"ms": 5000})
	if err == nil {
		t.Fatal("interruptSleep with canceled ctx succeeded, want context canceled error")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("canceled sleep took %v, want bounded cancellation", elapsed)
	}
	if !strings.Contains(err.Error(), "context canceled") &&
		!strings.Contains(err.Error(), "wait aborted") &&
		!strings.Contains(err.Error(), "host.sleep") {
		t.Fatalf("canceled sleep error = %v, want context canceled reason", err)
	}
	raw, err := h.CallHook(context.Background(), "sleepsyn", "", "callCount", nil)
	if err != nil {
		t.Fatalf("callCount after cancel: %v", err)
	}
	m := decodeHookMap(t, raw, "callCount after cancel")
	if got, _ := m["calls"].(float64); got != 1 {
		t.Fatalf("callCount after cancel = %v, want 1 (canceled runtime must not be reused)", m["calls"])
	}
}

func TestGenericLoginFlowPollSingleRoundPending(t *testing.T) {
	h := newSyntheticSleepHost(t, 2*time.Second)
	ctx := context.Background()
	beginRaw, err := h.CallHook(context.Background(), "sleepsyn", "", "loginFlow.begin", map[string]any{"accountId": "acct"})
	if err != nil {
		t.Fatalf("loginFlow.begin: %v", err)
	}
	begin := decodeHookMap(t, beginRaw, "loginFlow.begin")
	ticket := map[string]any{
		"method":         "device",
		"expiresAtMs":    begin["expiresAtMs"],
		"state":          begin["state"],
		"pollIntervalMs": 20,
	}
	pollInput := map[string]any{"ticket": ticket}
	started := time.Now()
	raw, err := h.CallHook(ctx, "sleepsyn", "acct", "loginFlow.poll", pollInput)
	if err != nil {
		t.Fatalf("loginFlow.poll (round 1): %v", err)
	}
	elapsed := time.Since(started)
	first := decodeHookMap(t, raw, "loginFlow.poll round 1")
	if first["state"] != "pending" {
		t.Fatalf("poll round 1 state = %v, want pending (one round only)", first["state"])
	}
	if elapsed < 15*time.Millisecond {
		t.Fatalf("poll round 1 returned in %v, want >=15ms (waited one pollIntervalMs via host.sleep)", elapsed)
	}
	raw, err = h.CallHook(ctx, "sleepsyn", "acct", "loginFlow.poll", pollInput)
	if err != nil {
		t.Fatalf("loginFlow.poll (round 2): %v", err)
	}
	second := decodeHookMap(t, raw, "loginFlow.poll round 2")
	if second["state"] != "approved" {
		t.Fatalf("poll round 2 state = %v, want approved", second["state"])
	}
}
