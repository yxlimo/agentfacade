// B 档黑盒代表路（方案 5.2）：约 20 条代表路对 Go 版真跑。
//
// 口径：每条断言写「应该发生什么」，不写函数返回。
//
// GAP-1/2/3 三条缺口已修复（2026-12-15），对应断言已改到目标口径：
//
//	GAP-1 pipeline ForwardViaPlugin calls the plugin handle(ctx, call)
//	      hook and decodes its standard Response; plugins without a
//	      handle export do not take the plugin path.
//	GAP-2 binary 按 platform_policy 含 expiry_first 装配
//	      OrderExpiry Selector，KeyProvider 读 quota:<accountId>
//	      快照的 balance.nextExpiryAt（读不到=unknown 排最后）。
//	GAP-3 host.http.fetch 回传补 bodyText（与 body 同值），
//	      binary 注入 host.store（store cache 面）；tokenrhythm
//	      插件读 bodyText 处加 body 回退。
//
// 入口分工：①冒烟四件 + ②厂商代表路走真二进制 spawn（testharness）；
// ③策略两条走进程内 httpapi.Server+真 Catalog.Select（Published 静态候选，
// 无 PluginID 走静态转发面）——这是 binary 现形状下唯一可达的对外策略面。
package testharness_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
	"agentfacade/internal/testharness"
	"time"
)

// ── 二进制构建（TestMain 一次） ─────────────────────────────────────────────

var gwBin string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "af-broadway-bin-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, "mktemp:", err)
		os.Exit(1)
	}
	defer os.RemoveAll(dir)
	gwBin = filepath.Join(dir, "agentfacade")
	// go test 的工作目录是包目录（go/internal/testharness）；模块根在上两级。
	wd, _ := os.Getwd()
	modRoot := filepath.Join(wd, "..", "..")
	cmd := exec.Command("go", "build", "-o", gwBin, "./cmd/server")
	cmd.Dir = modRoot
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "build gateway: %v\n%s\n", err, out)
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Join(wd, "..", "..", "..")
}

func startGW(t *testing.T, env map[string]string) *testharness.Gateway {
	t.Helper()
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{Binary: gwBin, Env: env})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	return gw
}

func gwLogTail(err error) string { return err.Error() }

// ── HTTP 小工具 ────────────────────────────────────────────────────────────

func doJSON(t *testing.T, method, url string, body any, headers map[string]string) (int, http.Header, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(context.Background(), method, url, rdr)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, resp.Header, b
}

func decodeObj(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, b)
	}
	return m
}

// ── ① 冒烟同构四件（真二进制） ─────────────────────────────────────────────

const chatOKUpstream = `{"id":"chatcmpl-1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"chat-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`

func chatFake(t *testing.T) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if strings.Contains(req.Body, `"stream":true`) {
			return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "text/event-stream"}, Body: "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chat-ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\ndata: [DONE]\n\n"}
		}
		return &fakeupstream.Response{Status: 200, Body: chatOKUpstream}
	})
}

func TestSmokeHealthOk(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
		"FACADE_PLUGINS_DIR":      t.TempDir(),
	})
	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
	if status != 200 {
		t.Fatalf("GET /health = %d, want 200 (body %s)", status, body)
	}
	if decodeObj(t, body)["status"] != "ok" {
		t.Fatalf("health body = %s, want {\"status\":\"ok\"}", body)
	}
}

func TestSmokeModelsListShape(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/v1/models", nil, nil)
	if status != 200 {
		t.Fatalf("GET /v1/models = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["object"] != "list" {
		t.Fatalf("models object = %v, want list (body %s)", m["object"], body)
	}
}

func TestSmokeChatNonStreamForward(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "你好"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["object"] != "chat.completion" {
		t.Fatalf("reply object = %v, want chat.completion (body %s)", m["object"], body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if reqs[0].Path != "/chat/completions" {
		t.Fatalf("upstream path = %q, want /chat/completions", reqs[0].Path)
	}
	if !strings.Contains(reqs[0].Body, "你好") {
		t.Fatalf("upstream body = %s, want user text forwarded", reqs[0].Body)
	}
}

func TestSmokeChatStreamSSE(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	status, hdr, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "stream": true, "messages": []any{map[string]any{"role": "user", "content": "你好"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat stream = %d, want 200 (body %s)", status, body)
	}
	if ct := strings.ToLower(hdr.Get("Content-Type")); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if !strings.Contains(string(body), "chat-ok") {
		t.Fatalf("SSE body = %q, want upstream text delivered", body)
	}
	if !strings.Contains(string(body), "[DONE]") {
		t.Fatalf("SSE body = %q, want [DONE] terminator", body)
	}
}

// ── ④ 归属探针：对令牌认 404 / 对外令牌认 401 ───────────────────────────────

func TestSmokeOwnershipProbeDistinguishesTokens(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{"FACADE_UPSTREAM_BASE": up.URL(), "FACADE_UPSTREAM_DIALECT": "chat"})
	probe := "/agentfacade.admin.v1.AdminService/__harness_probe__"

	status, _, body := doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{},
		map[string]string{"Authorization": "Bearer " + gw.AdminToken})
	if status != 404 || !strings.Contains(string(body), "unimplemented") {
		t.Fatalf("our token probe = %d %s, want 404 unimplemented", status, body)
	}
	status, _, body = doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{},
		map[string]string{"Authorization": "Bearer foreign-token"})
	if status != 401 {
		t.Fatalf("foreign token probe = %d %s, want 401", status, body)
	}
	status, _, _ = doJSON(t, http.MethodPost, gw.Base+probe, map[string]any{}, nil)
	if status != 401 {
		t.Fatalf("no-header probe = %d, want 401", status)
	}
}

// ── ② 厂商代表路（真二进制，env 上游按方言挂载时应发生的形状） ──────────────

// ── ② 入口方言代表路（真二进制，env 上游按方言挂载时应发生的形状） ──────────

// 客户端走 anthropic 入口（/anthropic/v1/messages——bare /v1/messages 已按
// 2026-12-15 用户定版删除）、上游按 anthropic 方言转发时，上游应收到
// Anthropic 形状请求（/v1/messages、messages 完整）。
func TestSmokeAnthropicEntryForwardsShape(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"anthropic-ok"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":2}}`}
	})
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "anthropic",
	})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/anthropic/v1/messages",
		map[string]any{"model": "m", "max_tokens": 10, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST /anthropic/v1/messages = %d, want 200 (body %s)", status, body)
	}
	m := decodeObj(t, body)
	if m["type"] != "message" {
		t.Fatalf("reply type = %v, want message (body %s)", m["type"], body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 || reqs[0].Path != "/v1/messages" {
		t.Fatalf("upstream requests = %+v, want one POST /v1/messages", reqs)
	}
}

// 客户端 chat 入口转发到 chat 上游时上游应收到 chat completions 形状。
func TestSmokeChatEntryForwardsShape(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
	})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat = %d, want 200 (body %s)", status, body)
	}
	if !strings.Contains(string(body), "chat-ok") {
		t.Fatalf("reply = %s, want upstream text", body)
	}
}

// quotaProbe reads the account credential through host.store.secrets:
// an empty store deterministically answers missing, seeding the secret
// row makes the same hook answer ok — pinning host injection and the
// secrets namespace scope.
func TestSmokeQuotaProbeViaHostStore(t *testing.T) {
	const pluginJS = `export const manifest = { id: "quotaprobeplug", api: "^1", label: "Quota Probe Plug" };
export async function quotaProbe(accountRef) {
  const acct = String(accountRef?.accountId ?? accountRef?.id ?? "");
  const cred = await host.store.secrets.get("cred:provider:" + acct);
  if (!cred) return { state: "missing", message: "还没有账号密码", views: [], recoverAt: null };
  return { state: "ok", message: "ok", views: [], recoverAt: null };
}
`
	dir := t.TempDir()
	writeSynthPlugin(t, dir, "quotaprobeplug", pluginJS)
	st := quotaTestStoreOf(t)
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{AllowInternal: true, Store: st})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan quota probe plugin: %v", err)
	}
	call := func() (string, string) {
		raw, err := host.CallForAccount(context.Background(), "quotaprobeplug", "acct-1", "quotaProbe",
			map[string]any{"accountId": "acct-1", "id": "acct-1", "platform": "synthplat"})
		if err != nil {
			t.Fatalf("quotaProbe call: %v", err)
		}
		var probe struct {
			State   string `json:"state"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal(raw, &probe); err != nil {
			t.Fatalf("quotaProbe answer not JSON: %v (%s)", err, raw)
		}
		return probe.State, probe.Message
	}
	if state, msg := call(); state != "missing" {
		t.Fatalf("quotaProbe with empty host store = %q (%q), want missing", state, msg)
	}
	if err := st.st.SetSecret(context.Background(), "cred:provider:acct-1", "secret", `{"password":"pw-test-not-real"}`); err != nil {
		t.Fatalf("seed credential cache: %v", err)
	}
	if state, msg := call(); state != "ok" {
		t.Fatalf("quotaProbe after seeding host store = %q (%q), want ok", state, msg)
	}
}

// Handle event-stream contract: the plugin parses each raw frame itself
// (JSON text frames unwrap to their text, plain frames pass through) and
// enqueues ir.Event objects on a ReadableStream; the host delivers them
// as NDJSON event lines through CallHandle. The closing stop event is
// enqueued by the plugin before close, which replaces the old
// onStreamEnd flush. Uses a temp-dir synthetic plugin, never real plugins.
func TestSmokeHandleEventStreamContract(t *testing.T) {
	const pluginJS = `export const manifest = { id: "streamplug", api: "^1", label: "Stream Plug" };
export async function handle(ctx, call) {
  const frames = ['{"text":"one"}', '{"text":"two"}', "plain-frame"];
  const stream = new ReadableStream({
    start(c) {
      for (const frame of frames) {
        let text = frame;
        try {
          const obj = JSON.parse(frame);
          if (obj && typeof obj.text === "string") text = obj.text;
        } catch (e) {}
        c.enqueue({ Kind: 1, Text: text });
      }
      c.enqueue({ Kind: 10, Stop: "stop" });
      c.close();
    },
  });
  return new Response(stream, { status: 200 });
}
`
	dir := t.TempDir()
	writeSynthPlugin(t, dir, "streamplug", pluginJS)
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{AllowInternal: true})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan stream plugin: %v", err)
	}
	if !host.HasHook("streamplug", "handle") {
		t.Fatal("streamplug must export handle")
	}
	res, err := host.CallHandle(context.Background(), "streamplug", pluginrt.HandleCall{
		ModelID: "m", Dialect: "chat", Body: json.RawMessage(`{"model":"m"}`),
	})
	if err != nil {
		t.Fatalf("CallHandle: %v", err)
	}
	defer func() { _ = res.Close() }()
	if res.Status != 200 {
		t.Fatalf("handle status = %d, want 200", res.Status)
	}
	if res.Kind != pluginrt.BodyEvents {
		t.Fatalf("handle body kind = %q, want events", res.Kind)
	}
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read handle body: %v", err)
	}
	var events []ir.Event
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var ev ir.Event
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("event line %q not JSON: %v", line, err)
		}
		events = append(events, ev)
	}
	if len(events) != 4 {
		t.Fatalf("events = %+v, want 3 text events + 1 stop", events)
	}
	wantTexts := []string{"one", "two", "plain-frame"}
	for i, want := range wantTexts {
		if events[i].Kind != ir.KText || events[i].Text != want {
			t.Errorf("event %d = %+v, want KText %q", i, events[i], want)
		}
	}
	if events[3].Kind != ir.KStop || events[3].Stop != "stop" {
		t.Errorf("last event = %+v, want KStop stop", events[3])
	}
}

// ── ③ 策略对外行为（进程内 Server + Published 静态候选） ────────────────────

func newRoutedGateway(t *testing.T, catalog *pipeline.Catalog, sel routing.Selector) *httptest.Server {
	t.Helper()
	srv := &httpapi.Server{
		Pipe:            &pipeline.Pipe{},
		Routing:         catalog,
		RoutingSelector: sel,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func staticTarget(base string, weight int) pipeline.Target {
	return pipeline.Target{BaseURL: base, Dialect: dialect.DialectChat, Weight: weight}
}

// 余额耗尽（402）账号不选：高权重候选回 402 时，请求应落到下一候选并成功，
// 且最终答案来自第二候选的上游（不是把 402 原样回客户端）。
func TestSmokePolicyNoBalanceDegrades(t *testing.T) {
	broke := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 402, Body: `{"error":"no balance"}`}
	})
	rich := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"c2","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"rich-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"m": {staticTarget(broke.URL(), 100), staticTarget(rich.URL(), 10)},
	}}
	gw := newRoutedGateway(t, catalog, pipeline.DefaultRoutingSelector())

	status, _, body := doJSON(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("chat with broke-first candidates = %d (%s), want 200 from the solvent candidate", status, body)
	}
	if !strings.Contains(string(body), "rich-ok") {
		t.Fatalf("reply = %s, want solvent candidate's text", body)
	}
	if len(broke.Requests()) != 1 {
		t.Fatalf("broke upstream got %d requests, want exactly 1 attempt", len(broke.Requests()))
	}
	if len(rich.Requests()) != 1 {
		t.Fatalf("rich upstream got %d requests, want 1", len(rich.Requests()))
	}
}

// expiry_first 重排：KeyProvider 按「先用完先选」（小 key 优先）时，
// 即使输入序/权重序把慢到期账号排在前面，首选也应是先到期的账号。
func TestSmokePolicyExpiryFirstReorders(t *testing.T) {
	late := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cL","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"late-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	early := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cE","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"early-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	// 输入序：晚到期在前且权重更高；expiry key：early=100（先到期）< late=9999。
	catalog := &pipeline.Catalog{Published: map[string][]pipeline.Target{
		"m": {staticTarget(late.URL(), 100), staticTarget(early.URL(), 10)},
	}}
	keys := map[string]float64{late.URL(): 9999, early.URL(): 100}
	sel := routing.Selector{
		Order:    routing.OrderExpiryFirst,
		Affinity: routing.AffinityOff,
		KeyProvider: func(c routing.Candidate) (float64, bool) {
			tgt, ok := c.Payload.(pipeline.Target)
			if !ok {
				return 0, false
			}
			k, ok := keys[tgt.BaseURL]
			return k, ok
		},
	}
	gw := newRoutedGateway(t, catalog, sel)

	status, _, body := doJSON(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("chat expiry = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "early-ok") {
		t.Fatalf("reply = %s, want earliest-expiring candidate's text (expiry_first reorder)", body)
	}
	if len(late.Requests()) != 0 {
		t.Fatalf("late-expiring upstream got %d requests, want 0 (reordered behind)", len(late.Requests()))
	}
	if len(early.Requests()) != 1 {
		t.Fatalf("early-expiring upstream got %d requests, want 1", len(early.Requests()))
	}
}

// ── GAP-1/2/3 目标口径（三条修复后改断言，真二进制面） ──────────────────────

// quotaTestStore is the in-process host store face backed by the real
// store: plugin_store rows scoped by plugin+account, secrets rows by
// key apart. Empty store is the real shape: no credential key means
// the plugin judges missing.
type quotaTestStore struct{ st *store.Store }

func quotaTestStoreOf(t *testing.T) *quotaTestStore {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open test store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate test store: %v", err)
	}
	return &quotaTestStore{st: st}
}

func (s *quotaTestStore) Get(ctx context.Context, pluginID, accountID, key string) (json.RawMessage, error) {
	value, ok, err := s.st.GetPluginStore(ctx, pluginID, accountID, key)
	if err != nil || !ok {
		return nil, err
	}
	return json.RawMessage(value), nil
}

func (s *quotaTestStore) Set(ctx context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	return s.st.SetPluginStore(ctx, pluginID, accountID, key, v, updater)
}

func (s *quotaTestStore) List(ctx context.Context, pluginID, accountID, prefix string) ([]string, error) {
	return s.st.ListPluginStore(ctx, pluginID, accountID, prefix)
}

func (s *quotaTestStore) Delete(ctx context.Context, pluginID, accountID, key string) (bool, error) {
	return s.st.DeletePluginStore(ctx, pluginID, accountID, key)
}

func (s *quotaTestStore) SecretGet(ctx context.Context, key string) (json.RawMessage, error) {
	sec, ok, err := s.st.GetSecret(ctx, key)
	if err != nil || !ok {
		return nil, err
	}
	return json.RawMessage(sec.Data), nil
}

func (s *quotaTestStore) SecretSet(ctx context.Context, key, kind string, v json.RawMessage) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(v))
	if trimmed == "" || trimmed == "null" {
		if _, err := s.st.DeleteSecret(ctx, key); err != nil {
			return nil, err
		}
		return json.RawMessage("null"), nil
	}
	if err := s.st.SetSecret(ctx, key, kind, trimmed); err != nil {
		return nil, err
	}
	return json.RawMessage(trimmed), nil
}

func (s *quotaTestStore) SecretDelete(ctx context.Context, key string) (bool, error) {
	n, err := s.st.DeleteSecret(ctx, key)
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// seedGatewayStore 在 dir 建库并种行后关库（网关自己再开）。
// platform 模板行决定 kind/base 落点（ListProviders join platform 表）。
func seedGatewayStore(t *testing.T, dir string, seed func(ctx context.Context, st *store.Store)) {
	t.Helper()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("open seed store: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate seed store: %v", err)
	}
	seed(ctx, st)
}

// GAP-1 handle priority: a plugin row whose plugin exports handle takes
// the plugin path, and the host decodes the standard Response the plugin
// returns itself; the static upstream is never touched. The reply text
// must come from the plugin Response and the fake upstream must stay at
// zero requests.
// Mutation check: renaming handle back to a non-handle export makes
// CallHandle fail with ErrHookMissing, so this case goes red.
func TestSmokePluginHandleSelfFetch(t *testing.T) {
	plugDir := t.TempDir()
	plugSrc := "export const manifest = { id: \"gap1fake\", api: \"^1\", label: \"GAP1 fake\" };\n" +
		"export async function handle(ctx, call) {\n" +
		"  return Response.json({ id: \"gap1\", object: \"chat.completion\", model: \"m\", choices: [{ index: 0, message: { role: \"assistant\", content: \"gap1-handle-ok\" }, finish_reason: \"stop\" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }, { status: 200 });\n" +
		"}\n"
	if err := os.WriteFile(filepath.Join(plugDir, "index.js"), []byte(plugSrc), 0o644); err != nil {
		t.Fatalf("write fake plugin: %v", err)
	}
	up := chatFake(t)
	dataDir := t.TempDir()
	seedGatewayStore(t, dataDir, func(ctx context.Context, st *store.Store) {
		now := time.Now()
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: "gap1fake", Label: "GAP1 fake", BaseURL: up.URL(), Kind: "openai",
			Models:    `{"items":["m"]}`,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed platform: %v", err)
		}
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: "gap1-acct", Platform: "gap1fake", Enabled: true, Weight: 10,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed provider: %v", err)
		}
		if err := st.SetSecret(ctx, "key:provider:gap1-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
			t.Fatalf("seed credential: %v", err)
		}
		// 默认全 off（设计 §2）：此用例的前提是插件已启用，显式种 active 行。
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: "gap1fake", Source: "dir:gap1fake", State: "active",
			Manifest: `{"id":"gap1fake","api":"^1","label":"GAP1 fake"}`, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed plugin row: %v", err)
		}
	})
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{
		Binary: gwBin, DataDir: dataDir,
		Env: map[string]string{"FACADE_PLUGINS_DIR": plugDir},
	})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	defer gw.Stop()
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat via plugin forward = %d (%s), want 200 from plugin self-fetch", status, body)
	}
	if !strings.Contains(string(body), "gap1-handle-ok") {
		t.Fatalf("reply = %s, want plugin-forward emitted text", body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("fake upstream got %d requests, want 0 (plugin forward owns the fetch)", n)
	}
}

// GAP-1 后半：无插件登记的平台行（platform 名下没有插件）不走
// plugin 路——静态转发面直达上游，不再报 plugin not found 502。
func TestSmokeNoPluginPlatformUsesStaticForward(t *testing.T) {
	up := chatFake(t)
	dataDir := t.TempDir()
	seedGatewayStore(t, dataDir, func(ctx context.Context, st *store.Store) {
		now := time.Now()
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: "noplug", Label: "no plugin", BaseURL: up.URL(), Kind: "openai",
			Models:    `{"items":["m"]}`,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed platform: %v", err)
		}
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: "noplug-acct", Platform: "noplug", Enabled: true, Weight: 10,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed provider: %v", err)
		}
		if err := st.SetSecret(ctx, "key:provider:noplug-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
			t.Fatalf("seed credential: %v", err)
		}
	})
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{
		Binary: gwBin, DataDir: dataDir,
		Env: map[string]string{},
	})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	defer gw.Stop()
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat via no-plugin platform = %d (%s), want 200 from static forward", status, body)
	}
	if !strings.Contains(string(body), "chat-ok") {
		t.Fatalf("reply = %s, want upstream text via static forward", body)
	}
	if n := len(up.Requests()); n != 1 {
		t.Fatalf("fake upstream got %d requests, want 1 (static forward reached it)", n)
	}
}

// GAP-2 binary 面：platform_policy=expiry_first 时 binary 装配
// OrderExpiry + KeyProvider（读 quota:<accountId> 快照的
// balance.nextExpiryAt）——晚到期高权重账号排在先到期账号后面，
// 首选先到期账号的上游。快照缺失账号排最后（unknown≠broke）。
func TestSmokeBinaryExpiryFirstReorders(t *testing.T) {
	late := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cL","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"late-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	early := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"cE","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"early-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	dataDir := t.TempDir()
	seedGatewayStore(t, dataDir, func(ctx context.Context, st *store.Store) {
		now := time.Now()
		// BaseURL 是 platform 属性（ListProviders join platform 表）：
		// 两账号各一个平台行（同 policy），地址各落各行。
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: "expplat-late", Label: "expiry late", BaseURL: late.URL(), Kind: "openai",
			Models:    `{"items":["m"]}`,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed late platform: %v", err)
		}
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: "expplat-early", Label: "expiry early", BaseURL: early.URL(), Kind: "openai",
			Models:    `{"items":["m"]}`,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed early platform: %v", err)
		}
		if err := st.SetPlatformPolicy(ctx, "expplat-late", "expiry_first"); err != nil {
			t.Fatalf("seed late policy: %v", err)
		}
		if err := st.SetPlatformPolicy(ctx, "expplat-early", "expiry_first"); err != nil {
			t.Fatalf("seed early policy: %v", err)
		}
		// late 权重高、输入序在前；early 到期早。expiry key 决定首选。
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: "late-acct", Platform: "expplat-late", Enabled: true, Weight: 100,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed late provider: %v", err)
		}
		if err := st.SetSecret(ctx, "key:provider:late-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
			t.Fatalf("seed credential: %v", err)
		}
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: "early-acct", Platform: "expplat-early", Enabled: true, Weight: 10,
			CreatedAt: now.Add(time.Second), UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed early provider: %v", err)
		}
		if err := st.SetSecret(ctx, "key:provider:early-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
			t.Fatalf("seed credential: %v", err)
		}
		snap := func(expiresAt int64) string {
			return fmt.Sprintf(`{"state":"ok","balance":{"available":10,"availableCny":10,"currency":"CNY","lots":[{"expiresAt":%d}]}}`, expiresAt)
		}
		if err := st.SetCache(ctx, "quota:late-acct", snap(4102444800000)); err != nil {
			t.Fatalf("seed late snapshot: %v", err)
		}
		if err := st.SetCache(ctx, "quota:early-acct", snap(1893456000000)); err != nil {
			t.Fatalf("seed early snapshot: %v", err)
		}
	})
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{
		Binary: gwBin, DataDir: dataDir,
		Env: map[string]string{},
	})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	defer gw.Stop()
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != 200 {
		t.Fatalf("POST chat binary expiry = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "early-ok") {
		t.Fatalf("reply = %s, want earliest-expiring account's text (binary expiry_first)", body)
	}
	if n := len(late.Requests()); n != 0 {
		t.Fatalf("late-expiring upstream got %d requests, want 0 (reordered behind)", n)
	}
	if n := len(early.Requests()); n != 1 {
		t.Fatalf("early-expiring upstream got %d requests, want 1", n)
	}
}
