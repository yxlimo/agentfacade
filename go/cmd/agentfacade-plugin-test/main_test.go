package main

// Host-side tests for the plugin test runner (plan §3.2/§3.3 P1). Every
// plugin here is a minimal synthetic plugin written into t.TempDir(); no
// test references a real plugins/<id> directory.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const synCLISource = `
export const manifest = {
  id: "syncli", api: "^1", kind: "syncli", label: "SynCli", login: "key",
  configFields: [{ key: "greeting", label: "Greeting", type: "string" }],
  allowedHosts: [],
};

export function hello(ctx, args) {
  return { got: args, now: host.now() };
}

export function multi(ctx, input) {
  return { input, aIsNull: input[0] === null, accountId: ctx.account?.id ?? "" };
}

export async function storeRoundTrip(ctx, args) {
  await host.store.account.set(args.key, args.value);
  const got = await host.store.account.get(args.key);
  return { got };
}

export async function storeUpdaterRoundTrip(ctx, args) {
  const made = await host.store.plugin.set("members", (cur) => [...(cur ?? []), "m1"]);
  const appended = await host.store.plugin.set("members", (cur) => [...cur, "m2"]);
  let inner;
  const withReentry = await host.store.plugin.set("members", (cur) => {
    inner = host.store.plugin.get("members").catch((e) => String(e));
    return [...cur, "m3"];
  });
  const reentry = await inner;
  const members = await host.store.plugin.get("members");
  return { made, appended, withReentry, members, reentry };
}

export function readConfig(ctx, args) {
  return { value: host.config.get(args.key) };
}

export function writeLog(ctx, args) {
  host.log.info(args.msg || "syncli hello log", "detail-x");
  return { logged: true };
}

export function nowOnly() {
  return { now: host.now() };
}

export async function sleepNow(ctx, args) {
  const before = host.now();
  await host.sleep(args.ms);
  const after = host.now();
  return { before, after };
}

export async function fetchUrl(ctx, args) {
  const resp = await fetch(args.url, {
    method: "POST",
    headers: { "x-syn": "1" },
    body: args.body,
  });
  return { status: resp.status, body: await resp.text() };
}

export function fail() {
  throw new Error("syncli boom");
}

export async function handle(ctx, call) {
  return new Response(
    'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":" world"}}]}\n\n' +
    'data: [DONE]\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
`

func writeSyntheticPlugin(t *testing.T, name, src string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir plugin: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	return dir
}

func ndjsonLines(requests ...map[string]any) string {
	var b strings.Builder
	for _, req := range requests {
		raw, err := json.Marshal(req)
		if err != nil {
			panic(err)
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	return b.String()
}

type testResponse struct {
	ID     json.RawMessage `json:"id"`
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func runSession(t *testing.T, input string) (map[string]testResponse, string) {
	t.Helper()
	var out bytes.Buffer
	var errBuf bytes.Buffer
	if err := run(strings.NewReader(input), &out, &errBuf); err != nil {
		t.Fatalf("run: %v (stderr=%s)", err, errBuf.String())
	}
	dec := json.NewDecoder(&out)
	byID := map[string]testResponse{}
	for {
		var resp testResponse
		if err := dec.Decode(&resp); err != nil {
			if err == io.EOF {
				break
			}
			t.Fatalf("decode response: %v (stdout=%s)", err, out.String())
		}
		byID[string(resp.ID)] = resp
	}
	return byID, errBuf.String()
}

func mustOK(t *testing.T, responses map[string]testResponse, id string) json.RawMessage {
	t.Helper()
	resp, ok := responses[id]
	if !ok {
		t.Fatalf("missing response id=%s", id)
	}
	if !resp.OK {
		msg := ""
		if resp.Error != nil {
			msg = resp.Error.Code + ": " + resp.Error.Message
		}
		t.Fatalf("response id=%s not ok (%s)", id, msg)
	}
	return resp.Result
}

func decodeMap(t *testing.T, raw json.RawMessage, what string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("%s: decode %s: %v", what, raw, err)
	}
	return m
}

func decodeAny(t *testing.T, raw json.RawMessage, what string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("%s: decode %s: %v", what, raw, err)
	}
	return v
}

func TestPluginTestCLIProtocol(t *testing.T) {
	pluginDir := writeSyntheticPlugin(t, "syncli", synCLISource)
	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("content-type", "application/json")
		_, _ = fmt.Fprintf(w, `{"seenMethod":%q,"seenBody":%q}`, r.Method, string(body))
	}))
	defer upstream.Close()

	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{
			"dir":    pluginDir,
			"config": map[string]any{"greeting": map[string]any{"hello": "world"}},
			"store": map[string]any{
				"account": map[string]any{"acctA": map[string]any{"preloaded": map[string]any{"n": 1}}},
				"plugin":  map[string]any{"members": []any{"seed"}},
				"secrets": map[string]any{"session:provider:acctA": map[string]any{"tok": "seeded"}},
			},
			"callTimeoutMs": 5000,
			"nowMs":         1700000000000,
		}},
		map[string]any{"id": 2, "method": "call", "params": map[string]any{"hook": "hello", "input": map[string]any{"x": 1}}},
		map[string]any{"id": 3, "method": "call", "params": map[string]any{
			"hook": "multi", "input": []any{nil, map[string]any{"a": 1}, "s"}, "accountId": "acctA",
		}},
		map[string]any{"id": 4, "method": "store.account.set", "params": map[string]any{
			"accountId": "acctA", "key": "k1", "value": map[string]any{"nested": []any{1, 2}},
		}},
		map[string]any{"id": 5, "method": "store.account.get", "params": map[string]any{"accountId": "acctA", "key": "k1"}},
		map[string]any{"id": 6, "method": "call", "params": map[string]any{
			"hook": "storeRoundTrip", "input": map[string]any{"key": "k1", "value": map[string]any{"fromPlugin": true}}, "accountId": "acctA",
		}},
		map[string]any{"id": 7, "method": "store.account.get", "params": map[string]any{"accountId": "acctA", "key": "k1"}},
		map[string]any{"id": 8, "method": "store.account.get", "params": map[string]any{"accountId": "acctA", "key": "preloaded"}},
		map[string]any{"id": 9, "method": "store.account.get", "params": map[string]any{"accountId": "acctA", "key": "missing"}},
		map[string]any{"id": 10, "method": "config.get", "params": map[string]any{"key": "greeting"}},
		map[string]any{"id": 11, "method": "config.set", "params": map[string]any{"key": "greeting", "value": "hi"}},
		map[string]any{"id": 12, "method": "call", "params": map[string]any{"hook": "readConfig", "input": map[string]any{"key": "greeting"}}},
		map[string]any{"id": 13, "method": "clock.set", "params": map[string]any{"nowMs": 1700000001000}},
		map[string]any{"id": 14, "method": "call", "params": map[string]any{"hook": "nowOnly"}},
		map[string]any{"id": 15, "method": "clock.advance", "params": map[string]any{"ms": 500}},
		map[string]any{"id": 16, "method": "call", "params": map[string]any{"hook": "nowOnly"}},
		map[string]any{"id": 17, "method": "call", "params": map[string]any{"hook": "sleepNow", "input": map[string]any{"ms": 5}}},
		map[string]any{"id": 18, "method": "call", "params": map[string]any{"hook": "writeLog", "input": map[string]any{"msg": "syncli hello log"}}},
		map[string]any{"id": 19, "method": "logs"},
		map[string]any{"id": 20, "method": "call", "params": map[string]any{
			"hook": "fetchUrl", "input": map[string]any{"url": upstream.URL + "/probe", "body": "payload-1"},
		}},
		map[string]any{"id": 21, "method": "callHandle", "params": map[string]any{
			"modelId": "syn-model", "dialect": "chat",
			"req": map[string]any{"model": "syn-model", "messages": []any{map[string]any{"role": "user", "content": "hi"}}},
		}},
		map[string]any{"id": 22, "method": "call", "params": map[string]any{"hook": "fail"}},
		map[string]any{"id": 23, "method": "no.such.method"},
		map[string]any{"id": 24, "method": "shutdown"},
	)

	responses, stderr := runSession(t, input)
	if stderr != "" {
		t.Fatalf("unexpected stderr: %s", stderr)
	}

	// load: active plugin, manifest, capabilities, path.
	loadRes := decodeMap(t, mustOK(t, responses, "1"), "load")
	plugin := loadRes["plugin"].(map[string]any)
	if plugin["id"] != "syncli" || plugin["state"] != "active" {
		t.Fatalf("load plugin = %v, want id=syncli state=active", plugin)
	}
	if plugin["path"] != pluginDir {
		t.Fatalf("load plugin path = %v, want %s", plugin["path"], pluginDir)
	}
	caps, _ := plugin["capabilities"].([]any)
	if len(caps) != 1 || caps[0] != "handle" {
		t.Fatalf("capabilities = %v, want [handle]", plugin["capabilities"])
	}
	manifest := plugin["manifest"].(map[string]any)
	if manifest["id"] != "syncli" {
		t.Fatalf("manifest = %v, want id syncli", manifest)
	}

	// call: args round-trip and injected clock nowMs.
	hello := decodeMap(t, mustOK(t, responses, "2"), "hello")
	if got, _ := hello["got"].(map[string]any); got == nil || got["x"] != float64(1) {
		t.Fatalf("hello = %v, want got.x=1", hello)
	}
	if hello["now"] != float64(1700000000000) {
		t.Fatalf("hello now = %v, want injected 1700000000000", hello["now"])
	}

	// call passes the input value through (JSON null preserved) and binds accountId into ctx.
	multi := decodeMap(t, mustOK(t, responses, "3"), "multi")
	if multi["aIsNull"] != true {
		t.Fatalf("multi aIsNull = %v, want true (null preserved)", multi["aIsNull"])
	}
	arr, _ := multi["input"].([]any)
	if len(arr) != 3 || arr[0] != nil || arr[2] != "s" {
		t.Fatalf("multi input = %v, want [null {a:1} s]", multi["input"])
	}
	if b, _ := arr[1].(map[string]any); b == nil || b["a"] != float64(1) {
		t.Fatalf("multi input[1] = %v, want {a:1}", arr[1])
	}
	if multi["accountId"] != "acctA" {
		t.Fatalf("multi accountId = %v, want acctA", multi["accountId"])
	}

	// store: set/get transparent for JSON values, shared with host.store.
	setResult := decodeAny(t, mustOK(t, responses, "4"), "store.set")
	if m, ok := setResult.(map[string]any); !ok || m["nested"] == nil {
		t.Fatalf("store.set result = %v, want echoed object", setResult)
	}
	getResult := decodeMap(t, mustOK(t, responses, "5"), "store.get")
	if getResult["nested"] == nil {
		t.Fatalf("store.get k1 = %v, want nested value", getResult)
	}
	rt := decodeMap(t, mustOK(t, responses, "6"), "storeRoundTrip")
	if got, _ := rt["got"].(map[string]any); got == nil || got["fromPlugin"] != true {
		t.Fatalf("storeRoundTrip = %v, want got.fromPlugin=true", rt)
	}
	after := decodeMap(t, mustOK(t, responses, "7"), "store.get after plugin set")
	if after["fromPlugin"] != true {
		t.Fatalf("store.get after plugin set = %v, want fromPlugin=true", after)
	}
	preloaded := decodeMap(t, mustOK(t, responses, "8"), "store.get preloaded")
	if preloaded["n"] != float64(1) {
		t.Fatalf("preloaded = %v, want {n:1}", preloaded)
	}
	if v := decodeAny(t, mustOK(t, responses, "9"), "store.get missing"); v != nil {
		t.Fatalf("missing store key = %v, want null", v)
	}

	// config: injected config reaches host.config.get; config.set updates it.
	cfgGet := decodeMap(t, mustOK(t, responses, "10"), "config.get")
	if helloCfg, _ := cfgGet["hello"].(string); helloCfg != "world" {
		t.Fatalf("config greeting = %v, want {hello:world}", cfgGet)
	}
	if v := decodeAny(t, mustOK(t, responses, "11"), "config.set"); v != "hi" {
		t.Fatalf("config.set result = %v, want hi", v)
	}
	readCfg := decodeMap(t, mustOK(t, responses, "12"), "readConfig")
	if readCfg["value"] != "hi" {
		t.Fatalf("host.config.get after config.set = %v, want hi", readCfg["value"])
	}

	// clock: set / advance drive host.now(); host.sleep still waits in real
	// time and does not move the injected clock.
	clockSet := decodeMap(t, mustOK(t, responses, "13"), "clock.set")
	if clockSet["nowMs"] != float64(1700000001000) {
		t.Fatalf("clock.set = %v, want nowMs 1700000001000", clockSet)
	}
	now1 := decodeMap(t, mustOK(t, responses, "14"), "nowOnly after set")
	if now1["now"] != float64(1700000001000) {
		t.Fatalf("now after set = %v, want 1700000001000", now1["now"])
	}
	adv := decodeMap(t, mustOK(t, responses, "15"), "clock.advance")
	if adv["nowMs"] != float64(1700000001500) {
		t.Fatalf("clock.advance = %v, want 1700000001500", adv)
	}
	now2 := decodeMap(t, mustOK(t, responses, "16"), "nowOnly after advance")
	if now2["now"] != float64(1700000001500) {
		t.Fatalf("now after advance = %v, want 1700000001500", now2["now"])
	}
	sleep := decodeMap(t, mustOK(t, responses, "17"), "sleepNow")
	if sleep["before"] != float64(1700000001500) || sleep["after"] != float64(1700000001500) {
		t.Fatalf("sleepNow = %v, want fixed clock unchanged (host.sleep still real time)", sleep)
	}

	// logs: host.log.* entries are captured with level, msg and attrs.
	logsRes := decodeMap(t, mustOK(t, responses, "19"), "logs")
	entries, _ := logsRes["entries"].([]any)
	foundLog := false
	for _, raw := range entries {
		entry, _ := raw.(map[string]any)
		if entry == nil {
			continue
		}
		if entry["level"] == "info" && entry["msg"] == "syncli hello log" {
			foundLog = true
			attrs, _ := entry["attrs"].(map[string]any)
			if attrs == nil || attrs["plugin"] != "syncli" {
				t.Fatalf("log entry attrs = %v, want plugin=syncli", entry["attrs"])
			}
		}
	}
	if !foundLog {
		t.Fatalf("logs entries = %v, want info entry with msg syncli hello log", entries)
	}

	// host.http.fetch reaches a 127.0.0.1 fake upstream (AllowInternal).
	fetchRes := decodeMap(t, mustOK(t, responses, "20"), "fetchUrl")
	if fetchRes["status"] != float64(200) {
		t.Fatalf("fetchUrl status = %v, want 200", fetchRes["status"])
	}
	bodyText, _ := fetchRes["body"].(string)
	if !strings.Contains(bodyText, `"seenMethod":"POST"`) || !strings.Contains(bodyText, `"seenBody":"payload-1"`) {
		t.Fatalf("fetchUrl body = %q, want upstream echo", bodyText)
	}

	// callHandle: the plugin's standard Response comes back as
	// status + headers + raw body text (SSE bytes here).
	streamRes := decodeMap(t, mustOK(t, responses, "21"), "callHandle")
	if streamRes["status"] != float64(200) {
		t.Fatalf("callHandle status = %v, want 200", streamRes["status"])
	}
	handleBody, _ := streamRes["body"].(string)
	if !strings.Contains(handleBody, `"content":"hello"`) || !strings.Contains(handleBody, `"content":" world"`) {
		t.Fatalf("callHandle body = %q, want the plugin SSE reply verbatim", handleBody)
	}

	// hook error -> ok:false with clear message.
	failResp := responses["22"]
	if failResp.OK || failResp.Error == nil {
		t.Fatalf("fail response = %+v, want ok:false with error", failResp)
	}
	if !strings.Contains(failResp.Error.Message, "syncli boom") {
		t.Fatalf("fail error message = %q, want syncli boom", failResp.Error.Message)
	}
	unknownResp := responses["23"]
	if unknownResp.OK || unknownResp.Error == nil || unknownResp.Error.Code != "method_not_found" {
		t.Fatalf("unknown method response = %+v, want ok:false method_not_found", unknownResp)
	}

	// shutdown ok, and the temporary data dir is gone after run returns.
	_ = mustOK(t, responses, "24")
	assertDirEmpty(t, tmpRoot)
}

func TestPluginTestCLILoadFailures(t *testing.T) {
	brokenDir := writeSyntheticPlugin(t, "broken", "export const manifest = { id: \"broken\", api: \"^1\"")

	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{"dir": filepath.Join(t.TempDir(), "does-not-exist")}},
		map[string]any{"id": 2, "method": "call", "params": map[string]any{"hook": "hello"}},
		map[string]any{"id": 3, "method": "load", "params": map[string]any{"dir": brokenDir}},
		map[string]any{"id": 4, "method": "shutdown"},
	)
	responses, _ := runSession(t, input)

	missing := responses["1"]
	if missing.OK || missing.Error == nil || missing.Error.Code != "load_error" {
		t.Fatalf("missing dir response = %+v, want ok:false load_error", missing)
	}
	notLoaded := responses["2"]
	if notLoaded.OK || notLoaded.Error == nil {
		t.Fatalf("call before load = %+v, want ok:false", notLoaded)
	}
	failedRes := decodeMap(t, mustOK(t, responses, "3"), "load broken")
	failedPlugin := failedRes["plugin"].(map[string]any)
	if failedPlugin["state"] != "failed" {
		t.Fatalf("broken plugin state = %v, want failed", failedPlugin["state"])
	}
	if msg, _ := failedPlugin["err"].(string); msg == "" {
		t.Fatalf("broken plugin err = %v, want non-empty failure reason", failedPlugin["err"])
	}
	_ = mustOK(t, responses, "4")
	assertDirEmpty(t, tmpRoot)
}

func TestPluginTestCLICleanupOnEOF(t *testing.T) {
	pluginDir := writeSyntheticPlugin(t, "syncli", synCLISource)
	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{"dir": pluginDir, "callTimeoutMs": 1000}},
	)
	responses, _ := runSession(t, input)
	_ = mustOK(t, responses, "1")
	assertDirEmpty(t, tmpRoot)
}

func assertDirEmpty(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read temp root: %v", err)
	}
	if len(entries) != 0 {
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("temp data dir not cleaned: %v", names)
	}
}

// Guard that the runner's injectable clock is real-wall-clock when no fixed
// clock was injected (HostOptions.Now falls back to time.Now through the
// closure). Kept in this package so a regression in the CLI wiring fails here.
func TestPluginTestCLIRealClockMode(t *testing.T) {
	pluginDir := writeSyntheticPlugin(t, "syncli", synCLISource)
	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	before := time.Now().UnixMilli()
	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{"dir": pluginDir, "callTimeoutMs": 1000}},
		map[string]any{"id": 2, "method": "call", "params": map[string]any{"hook": "nowOnly"}},
		map[string]any{"id": 3, "method": "shutdown"},
	)
	responses, _ := runSession(t, input)
	_ = mustOK(t, responses, "1")
	nowRes := decodeMap(t, mustOK(t, responses, "2"), "nowOnly real clock")
	after := time.Now().UnixMilli()
	got, _ := nowRes["now"].(float64)
	if int64(got) < before || int64(got) > after {
		t.Fatalf("real clock now = %v, want within [%d,%d]", nowRes["now"], before, after)
	}
	_ = mustOK(t, responses, "3")
}

// TestPluginTestCLIStoreNamespaces pins the task-02 RPC surface: the
// account/plugin/secrets namespaces are separate, preloads seed all
// three, and the legacy store.get/store.set methods are gone
func TestPluginTestCLIStoreNamespaces(t *testing.T) {
	pluginDir := writeSyntheticPlugin(t, "syncli", synCLISource)
	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{
			"dir": pluginDir,
			"store": map[string]any{
				"account": map[string]any{"acctA": map[string]any{"k": "acct-val"}},
				"plugin":  map[string]any{"members": []any{"seed"}},
				"secrets": map[string]any{"session:provider:acctA": map[string]any{"tok": "seeded"}},
			},
		}},
		map[string]any{"id": 2, "method": "store.plugin.get", "params": map[string]any{"key": "members"}},
		map[string]any{"id": 3, "method": "store.secrets.get", "params": map[string]any{"key": "session:provider:acctA"}},
		map[string]any{"id": 4, "method": "store.account.get", "params": map[string]any{"accountId": "acctA", "key": "session:provider:acctA"}},
		map[string]any{"id": 5, "method": "store.plugin.set", "params": map[string]any{"key": "members", "value": []any{"seed", "x"}}},
		map[string]any{"id": 6, "method": "store.plugin.list", "params": map[string]any{"prefix": "mem"}},
		map[string]any{"id": 7, "method": "store.secrets.set", "params": map[string]any{"key": "session:provider:acctB", "value": map[string]any{"tok": "b"}, "kind": "session"}},
		map[string]any{"id": 8, "method": "store.plugin.get", "params": map[string]any{"key": "session:provider:acctB"}},
		map[string]any{"id": 9, "method": "store.secrets.delete", "params": map[string]any{"key": "session:provider:acctA"}},
		map[string]any{"id": 10, "method": "store.get", "params": map[string]any{"key": "k"}},
		map[string]any{"id": 11, "method": "store.set", "params": map[string]any{"key": "k", "value": 1}},
		map[string]any{"id": 12, "method": "shutdown"},
	)
	responses, _ := runSession(t, input)
	_ = mustOK(t, responses, "1")

	members := decodeAny(t, mustOK(t, responses, "2"), "store.plugin.get preload")
	if arr, _ := members.([]any); len(arr) != 1 || arr[0] != "seed" {
		t.Fatalf("plugin preload = %v, want [seed]", members)
	}
	secret := decodeMap(t, mustOK(t, responses, "3"), "store.secrets.get preload")
	if secret["tok"] != "seeded" {
		t.Fatalf("secrets preload = %v, want tok=seeded", secret)
	}
	if v := decodeAny(t, mustOK(t, responses, "4"), "account view of secret key"); v != nil {
		t.Fatalf("account namespace saw secrets row: %v, want null", v)
	}
	_ = mustOK(t, responses, "5")
	listRaw := mustOK(t, responses, "6")
	var keys []string
	if err := json.Unmarshal(listRaw, &keys); err != nil || len(keys) != 1 || keys[0] != "members" {
		t.Fatalf("store.plugin.list = %s err=%v, want [members]", listRaw, err)
	}
	_ = mustOK(t, responses, "7")
	if v := decodeAny(t, mustOK(t, responses, "8"), "plugin view of secret key"); v != nil {
		t.Fatalf("plugin namespace saw secrets row: %v, want null", v)
	}
	if v := decodeAny(t, mustOK(t, responses, "9"), "store.secrets.delete"); v != true {
		t.Fatalf("secrets delete = %v, want true", v)
	}
	for _, id := range []string{"10", "11"} {
		resp := responses[id]
		if resp.OK || resp.Error == nil || resp.Error.Code != "method_not_found" {
			t.Fatalf("legacy store method id=%s response = %+v, want method_not_found", id, resp)
		}
	}
	_ = mustOK(t, responses, "12")
}

// TestPluginTestCLIMemStoreUpdater pins the runner's JS updater path: the
// updater read-modify-write lands both appends, and a re-entrant
// host.store call from inside the updater is rejected fast (the runner
// shares the production host layer, so its memStore never deadlocks)
func TestPluginTestCLIMemStoreUpdater(t *testing.T) {
	pluginDir := writeSyntheticPlugin(t, "syncli", synCLISource)
	tmpRoot := t.TempDir()
	t.Setenv("TMPDIR", tmpRoot)

	input := ndjsonLines(
		map[string]any{"id": 1, "method": "load", "params": map[string]any{"dir": pluginDir}},
		map[string]any{"id": 2, "method": "call", "params": map[string]any{"hook": "storeUpdaterRoundTrip", "input": map[string]any{}}},
		map[string]any{"id": 3, "method": "shutdown"},
	)
	responses, _ := runSession(t, input)
	_ = mustOK(t, responses, "1")
	out := decodeMap(t, mustOK(t, responses, "2"), "storeUpdaterRoundTrip")
	eq := func(name string, got, want any) {
		t.Helper()
		gj, _ := json.Marshal(got)
		wj, _ := json.Marshal(want)
		if string(gj) != string(wj) {
			t.Fatalf("%s = %s, want %s (full out=%v)", name, gj, wj, out)
		}
	}
	eq("made", out["made"], []any{"m1"})
	eq("appended", out["appended"], []any{"m1", "m2"})
	eq("withReentry", out["withReentry"], []any{"m1", "m2", "m3"})
	eq("members", out["members"], []any{"m1", "m2", "m3"})
	if s, _ := out["reentry"].(string); !strings.Contains(s, "re-entrant") {
		t.Fatalf("reentry = %v, want fast re-entrant rejection", out["reentry"])
	}
	_ = mustOK(t, responses, "3")
}

// TestMemStoreUpdaterSerializesReadModifyWrite pins that two concurrent
// updaters on one key both land: the first updater is held open while the
// second starts, so without whole-operation serialization the second
// would read the stale value and the first write would clobber it (or
// vice versa). Mutation (releasing the lock across the updater) loses
// one member and turns this red
func TestMemStoreUpdaterSerializesReadModifyWrite(t *testing.T) {
	m := newMemStore()
	ctx := context.Background()
	if _, err := m.Set(ctx, "plug", "", "members", json.RawMessage(`[]`), nil); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	doneA := make(chan error, 1)
	go func() {
		_, err := m.Set(ctx, "plug", "", "members", nil, func(current json.RawMessage) (json.RawMessage, error) {
			close(started)
			<-release
			var arr []string
			if err := json.Unmarshal(current, &arr); err != nil {
				return nil, err
			}
			return json.Marshal(append(arr, "a"))
		})
		doneA <- err
	}()
	<-started
	doneB := make(chan error, 1)
	go func() {
		_, err := m.Set(ctx, "plug", "", "members", nil, func(current json.RawMessage) (json.RawMessage, error) {
			var arr []string
			if err := json.Unmarshal(current, &arr); err != nil {
				return nil, err
			}
			return json.Marshal(append(arr, "b"))
		})
		doneB <- err
	}()
	// Give B its chance to (incorrectly) finish on a stale read, then let
	// A complete; serialization makes B wait for A and read A's value
	bFinished := false
	var bErr error
	select {
	case bErr = <-doneB:
		bFinished = true
	case <-time.After(150 * time.Millisecond):
	}
	close(release)
	if err := <-doneA; err != nil {
		t.Fatalf("updater A: %v", err)
	}
	if !bFinished {
		bErr = <-doneB
	}
	if bErr != nil {
		t.Fatalf("updater B: %v", bErr)
	}
	got, err := m.Get(ctx, "plug", "", "members")
	if err != nil {
		t.Fatal(err)
	}
	var arr []string
	if err := json.Unmarshal(got, &arr); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, member := range arr {
		seen[member] = true
	}
	if !seen["a"] || !seen["b"] || len(arr) != 2 {
		t.Fatalf("concurrent updater members = %v, want both a and b", arr)
	}
}

// TestMemStoreSecretSetSpacedNullClears pins production parity for the
// runner store: a null with surrounding whitespace clears the secret row
// (TrimSpace comparison), and a spaced object value is stored trimmed
func TestMemStoreSecretSetSpacedNullClears(t *testing.T) {
	m := newMemStore()
	ctx := context.Background()
	if _, err := m.SecretSet(ctx, "k", "secret", json.RawMessage(` {"v":1} `)); err != nil {
		t.Fatal(err)
	}
	got, err := m.SecretGet(ctx, "k")
	if err != nil || string(got) != `{"v":1}` {
		t.Fatalf("spaced object stored = %q err=%v, want trimmed value", got, err)
	}
	next, err := m.SecretSet(ctx, "k", "secret", json.RawMessage(" null "))
	if err != nil || string(next) != "null" {
		t.Fatalf("spaced null set = %q err=%v, want null/nil", next, err)
	}
	got, err = m.SecretGet(ctx, "k")
	if err != nil || got != nil {
		t.Fatalf("secret after spaced null = %q err=%v, want cleared", got, err)
	}
}
