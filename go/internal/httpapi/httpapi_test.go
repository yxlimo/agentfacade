package httpapi

import (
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

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// 口径源（派单）：/health 200 {status:ok}、/v1/models 空列表形状、
// chat 非流转发 200、chat 流式 SSE 帧序、专用端点口子 404 形状、
// 上游错误透传 status。

const chatClientBody = `{"model":"m","messages":[{"role":"user","content":"你好"}]}`
const chatStreamClientBody = `{"model":"m","stream":true,"messages":[{"role":"user","content":"你好"}]}`
const chatUpstreamBody = `{"id":"chatcmpl-1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"查到了。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`
const chatUpstreamSSE = "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
	"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"查到了。\"},\"finish_reason\":null}]}\n\n" +
	"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":12}}\n\n" +
	"data: [DONE]\n\n"

// fakeUpstream records what the gateway sent it and replies canned.
type fakeUpstream struct {
	status    int
	body      string
	path      string
	bodyBytes []byte
}

func (f *fakeUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.path = r.URL.Path
		f.bodyBytes, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		// Explicit Content-Length so a streaming client's body read
		// sees EOF right after the canned NDJSON/SSE (chunked
		// keep-alive would hold the stream open and the gemini
		// line reader would wait for a line that never comes).
		w.Header().Set("Content-Length", fmt.Sprint(len(f.body)))
		w.WriteHeader(f.status)
		_, _ = w.Write([]byte(f.body))
	})
}

func newGateway(t *testing.T, fake *fakeUpstream) (*httptest.Server, *Server) {
	t.Helper()
	up := httptest.NewServer(fake.handler())
	t.Cleanup(up.Close)
	s := &Server{Upstream: pipeline.Upstream{Base: up.URL, Dialect: dialect.DialectChat}}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	return gw, s
}

func doReq(t *testing.T, method, url, body string, headers map[string]string) (int, http.Header, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != "" {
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

// TestHealth: GET /health -> 200 with the full TS shape (app.ts:90-166):
// status/dialects/providers/upstreams/snapshot/auth/benefits. With no store
// wired the tables are honest empties and the snapshot has never run.
func TestHealth(t *testing.T) {
	gw, _ := newGateway(t, &fakeUpstream{status: 200, body: chatUpstreamBody})
	status, header, body := doReq(t, http.MethodGet, gw.URL+"/health", "", nil)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	for _, k := range []string{"status", "dialects", "providers", "upstreams", "snapshot", "auth", "benefits"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("health body missing %q (TS /health shape): %s", k, body)
		}
	}
	if m["status"] != "ok" {
		t.Fatalf("status = %v, want ok (body %s)", m["status"], body)
	}
	dialects, ok := m["dialects"].([]any)
	if !ok || len(dialects) != 3 || dialects[0] != "anthropic" || dialects[1] != "openai" || dialects[2] != "responses" {
		t.Fatalf("dialects = %v, want [anthropic openai responses] (TS CATALOG_DIALECTS)", m["dialects"])
	}
	if m["auth"] != "public" {
		t.Fatalf("auth = %v, want public (requireApiKey false)", m["auth"])
	}
	providers, ok := m["providers"].([]any)
	if !ok || len(providers) != 0 {
		t.Fatalf("providers = %v, want empty list (no store wired)", m["providers"])
	}
	upstreams, ok := m["upstreams"].(map[string]any)
	if !ok || len(upstreams) != 0 {
		t.Fatalf("upstreams = %v, want empty map (no store wired)", m["upstreams"])
	}
	snap, ok := m["snapshot"].(map[string]any)
	if !ok {
		t.Fatalf("snapshot missing/malformed: %s", body)
	}
	if snap["at"] != nil || snap["stale"] != true || snap["refreshing"] != false || snap["maxAgeMs"] != float64(300000) {
		t.Fatalf("snapshot = %v, want at:null stale:true refreshing:false maxAgeMs:300000", snap)
	}
	ben, ok := m["benefits"].(map[string]any)
	if !ok {
		t.Fatalf("benefits missing/malformed: %s", body)
	}
	if ben["enabled"] != false || ben["running"] != false || ben["lastRunAt"] != nil || ben["lastOutcome"] != nil {
		t.Fatalf("benefits = %v, want honest zeros/nulls (nothing run)", ben)
	}
	if ben["intervalMs"] != float64(3600000) {
		t.Fatalf("benefits.intervalMs = %v, want 3600000 (TS BENEFITS_INTERVAL_MS default)", ben["intervalMs"])
	}
}

// TestModelsEmptyListShape: GET /v1/models -> 200 {"object":"list","data":[]}.
func TestModelsEmptyListShape(t *testing.T) {
	gw, _ := newGateway(t, &fakeUpstream{status: 200, body: chatUpstreamBody})
	status, _, body := doReq(t, http.MethodGet, gw.URL+"/v1/models", "", nil)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	if m["object"] != "list" {
		t.Fatalf("object = %v, want list (body %v)", m["object"], m)
	}
	data, ok := m["data"].([]any)
	if !ok || len(data) != 0 {
		t.Fatalf("data = %v, want empty list (body %v)", m["data"], m)
	}
}

// TestChatNonStreamForward: POST /v1/chat/completions reaches the
// upstream at its default path and the client gets a chat.completion
// with the upstream text, finish_reason and usage.
func TestChatNonStreamForward(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
	gw, _ := newGateway(t, fake)

	status, header, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", chatClientBody, nil)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if fake.path != "/chat/completions" {
		t.Fatalf("upstream path = %q, want /chat/completions", fake.path)
	}
	if !strings.Contains(string(fake.bodyBytes), "你好") {
		t.Fatalf("upstream body = %s, want user text forwarded", fake.bodyBytes)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("client body not JSON: %v (%s)", err, body)
	}
	if m["object"] != "chat.completion" {
		t.Fatalf("object = %v, want chat.completion (body %s)", m["object"], body)
	}
	if m["id"] != "chatcmpl-1" || m["model"] != "m" {
		t.Fatalf("id/model = %v/%v, want chatcmpl-1/m", m["id"], m["model"])
	}
	choices, ok := m["choices"].([]any)
	if !ok || len(choices) != 1 {
		t.Fatalf("choices = %v, want one choice (body %s)", m["choices"], body)
	}
	ch := choices[0].(map[string]any)
	if ch["finish_reason"] != "stop" {
		t.Fatalf("finish_reason = %v, want stop", ch["finish_reason"])
	}
	msg, _ := ch["message"].(map[string]any)
	if msg["content"] != "查到了。" {
		t.Fatalf("message.content = %v, want 查到了。 (body %s)", msg["content"], body)
	}
	usage, _ := m["usage"].(map[string]any)
	if usage["prompt_tokens"] == nil || usage["completion_tokens"] == nil {
		t.Fatalf("usage = %v, want prompt/completion tokens (body %s)", m["usage"], body)
	}
}

// TestChatStreamSSEFrameOrder: stream:true -> SSE frames: opening
// chunk (role), content chunk, final chunk with finish_reason=stop
// carrying usage, then [DONE].
func TestChatStreamSSEFrameOrder(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: chatUpstreamSSE}
	gw, _ := newGateway(t, fake)

	status, header, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", chatStreamClientBody, nil)
	if status != 200 {
		t.Fatalf("status = %d, want 200 (body %s)", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.Contains(strings.ToLower(ct), "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if !strings.Contains(string(fake.bodyBytes), `"stream":true`) {
		t.Fatalf("upstream body did not request stream: %s", fake.bodyBytes)
	}

	frames := sseDataPayloads(string(body))
	if len(frames) < 3 {
		t.Fatalf("got %d SSE data frames, want >=3: %q", len(frames), body)
	}
	if frames[len(frames)-1] != "[DONE]" {
		t.Fatalf("last frame = %q, want [DONE] (body %q)", frames[len(frames)-1], body)
	}
	// Frame 0: opening chunk with role assistant.
	first := decodeFrame(t, frames[0])
	if first["object"] != "chat.completion.chunk" {
		t.Fatalf("first frame object = %v, want chat.completion.chunk (%s)", first["object"], frames[0])
	}
	firstChoices := first["choices"].([]any)
	firstDelta := firstChoices[0].(map[string]any)["delta"].(map[string]any)
	if firstDelta["role"] != "assistant" {
		t.Fatalf("first delta = %v, want role=assistant", firstDelta)
	}
	// Some content frame carries the upstream text.
	foundText := false
	for _, f := range frames[:len(frames)-1] {
		m := decodeFrame(t, f)
		for _, c := range m["choices"].([]any) {
			d := c.(map[string]any)["delta"].(map[string]any)
			if d["content"] == "查到了。" {
				foundText = true
			}
		}
	}
	if !foundText {
		t.Fatalf("no content frame carries 查到了。 (body %q)", body)
	}
	// Final chunk before [DONE]: finish_reason stop + usage present.
	final := decodeFrame(t, frames[len(frames)-2])
	finalChoices := final["choices"].([]any)
	if got := finalChoices[0].(map[string]any)["finish_reason"]; got != "stop" {
		t.Fatalf("final finish_reason = %v, want stop (%s)", got, frames[len(frames)-2])
	}
	if _, ok := final["usage"]; !ok {
		t.Fatalf("final frame has no usage (%s)", frames[len(frames)-2])
	}
}

// TestDedicatedEndpointStubs404: dedicated endpoints answer 501
// not_implemented (route opening only) and are never forwarded
// upstream; unknown paths still answer 404 not_found_error.
func TestDedicatedEndpointStubs404(t *testing.T) {
	type tc struct {
		method, path string
		wantStatus   int
		wantType     string
	}
	cases := []tc{
		{http.MethodPost, "/v1/images/generations", http.StatusNotImplemented, "not_implemented"},
		{http.MethodPost, "/v1/embeddings", http.StatusNotImplemented, "not_implemented"},
		{http.MethodGet, "/v1/files", http.StatusNotImplemented, "not_implemented"},
		{http.MethodPost, "/v1/audio/speech", http.StatusNotImplemented, "not_implemented"},
		{http.MethodGet, "/no/such/route", http.StatusNotFound, "not_found_error"},
	}
	for _, tc := range cases {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
			gw, _ := newGateway(t, fake)
			status, _, body := doReq(t, tc.method, gw.URL+tc.path, `{}`, nil)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.wantStatus, body)
			}
			var m map[string]any
			if err := json.Unmarshal(body, &m); err != nil {
				t.Fatalf("body not JSON: %v (%s)", err, body)
			}
			errObj, ok := m["error"].(map[string]any)
			if !ok || errObj["type"] != tc.wantType || errObj["message"] == nil || errObj["message"] == "" {
				t.Fatalf("body = %v, want error.type=%s with message", m, tc.wantType)
			}
			if fake.path != "" {
				t.Fatalf("stub path was forwarded upstream (%q)", fake.path)
			}
		})
	}
}

// TestUpstreamErrorPassthroughStatus: a non-2xx upstream reply reaches
// the client with its status and body verbatim — non-stream and
// stream alike (stream must not degrade into an empty 200).
func TestUpstreamErrorPassthroughStatus(t *testing.T) {
	cases := []struct {
		name       string
		upStatus   int
		upBody     string
		clientBody string
		path       string
	}{
		{name: "non-stream 429 verbatim", upStatus: 429, upBody: `{"error":"slow down"}`, clientBody: chatClientBody, path: "/v1/chat/completions"},
		{name: "stream 503 verbatim not empty 200", upStatus: 503, upBody: "upstream down", clientBody: chatStreamClientBody, path: "/v1/chat/completions"},
		{name: "non-stream 401 verbatim", upStatus: 401, upBody: `{"error":"bad key"}`, clientBody: chatClientBody, path: "/v1/chat/completions"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeUpstream{status: tc.upStatus, body: tc.upBody}
			gw, _ := newGateway(t, fake)
			status, _, body := doReq(t, http.MethodPost, gw.URL+tc.path, tc.clientBody, nil)
			if status != tc.upStatus {
				t.Fatalf("status = %d, want upstream %d (body %s)", status, tc.upStatus, body)
			}
			if string(body) != tc.upBody {
				t.Fatalf("body = %q, want verbatim %q", body, tc.upBody)
			}
		})
	}
}

// TestNoUpstreamConfigured502: without a base the gateway answers 502
// in the local error shape instead of hanging or 500-ing.
func TestNoUpstreamConfigured502(t *testing.T) {
	s := &Server{} // no Upstream at all
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", chatClientBody, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (body %s)", status, body)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	errObj, ok := m["error"].(map[string]any)
	if !ok || errObj["type"] != "api_error" {
		t.Fatalf("body = %v, want error.type=api_error", m)
	}
}

// TestAdminProbeShape: the testharness ownership probe — right token
// gets 404 unimplemented; wrong/absent token (or unconfigured) gets 401.
func TestAdminProbeShape(t *testing.T) {
	probePath := "/agentfacade.admin.v1.AdminService/__harness_probe__"
	cases := []struct {
		name     string
		token    string // configured on server; "" = unconfigured
		header   string // Authorization header sent; "" = none
		wantCode int
		wantBody string // substring required in body
	}{
		{name: "right token -> 404 unimplemented", token: "adm-1", header: "Bearer adm-1", wantCode: 404, wantBody: "unimplemented"},
		{name: "wrong token -> 401", token: "adm-1", header: "Bearer nope", wantCode: 401, wantBody: "unauthenticated"},
		{name: "no header -> 401", token: "adm-1", header: "", wantCode: 401},
		{name: "unconfigured token -> 401 even with header", token: "", header: "Bearer adm-1", wantCode: 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
			_, s := newGateway(t, fake)
			s.AdminToken = tc.token
			// Handler was already built by newGateway without the token;
			// rebuild a fresh server around the same upstream instead.
			_ = s
			gw2 := httptest.NewServer((&Server{
				Upstream:   pipeline.Upstream{Base: fakeBase(t, fake), Dialect: dialect.DialectChat},
				AdminToken: tc.token,
			}).Handler())
			defer gw2.Close()

			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			status, _, body := doReq(t, http.MethodPost, gw2.URL+probePath, `{}`, headers)
			if status != tc.wantCode {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.wantCode, body)
			}
			if tc.wantBody != "" && !strings.Contains(string(body), tc.wantBody) {
				t.Fatalf("body %q does not contain %q", body, tc.wantBody)
			}
		})
	}
}

func fakeBase(t *testing.T, fake *fakeUpstream) string {
	t.Helper()
	srv := httptest.NewServer(fake.handler())
	t.Cleanup(srv.Close)
	return srv.URL
}

func sseDataPayloads(body string) []string {
	var out []string
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "data:") {
			out = append(out, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	return out
}

func decodeFrame(t *testing.T, payload string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		t.Fatalf("SSE frame not JSON: %v (%q)", err, payload)
	}
	return m
}

// ── family 前缀入口（opencode inference 形状，去 /inference）──────────────
//
// 用户定版（2026-12-15）：OpenAI 双 base 并存（/v1 与 /openai/v1 共享同一
// handler）；Anthropic 只保留 /anthropic/v1/messages（bare /v1/messages
// 已删除，POST 过去应 404）；Google 是 google/v1beta，model 在路径里、
// 流式看 :streamGenerateContent 后缀（不看 body.stream）。
// 错配组合（家族与端点不匹配）与未知家族一律不注册 → 404。

const anthropicClientBody = `{"model":"m","max_tokens":16,"messages":[{"role":"user","content":"你好"}]}`
const anthropicUpstreamBody = `{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"你好呀"}],"stop_reason":"end_turn","usage":{"input_tokens":9,"output_tokens":3}}`
const responsesClientBody = `{"model":"m","input":"你好"}`
const responsesUpstreamBody = `{"id":"resp_1","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"查到了。"}]}],"status":"completed","usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}`
const geminiClientBody = `{"contents":[{"role":"user","parts":[{"text":"你好"}]}]}`
const geminiUpstreamBody = `{"candidates":[{"content":{"role":"model","parts":[{"text":"好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5},"responseId":"r1","modelVersion":"gemini-test"}`
const geminiStreamUpstream = "{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"好\"}]}}]}\n" +
	"{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"呀\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":5}}\n"

// gatewayOn builds a gateway whose single upstream speaks dialect d
// (newGateway hardcodes chat; the family tests need anthropic/gemini
// upstreams to decode the canned replies).
func gatewayOn(t *testing.T, fake *fakeUpstream, d dialect.Dialect) *httptest.Server {
	t.Helper()
	up := httptest.NewServer(fake.handler())
	t.Cleanup(up.Close)
	s := &Server{Upstream: pipeline.Upstream{Base: up.URL, Dialect: d}}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func TestFamilyOpenAIChat(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
	gw, _ := newGateway(t, fake)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/openai/v1/chat/completions", chatClientBody, nil)
	if status != 200 {
		t.Fatalf("POST /openai/v1/chat/completions = %d, want 200 (body %s)", status, body)
	}
	if fake.path != "/chat/completions" {
		t.Fatalf("upstream path = %q, want /chat/completions", fake.path)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("client body not JSON: %v (%s)", err, body)
	}
	if m["object"] != "chat.completion" {
		t.Fatalf("object = %v, want chat.completion (body %s)", m["object"], body)
	}
}

func TestFamilyOpenAIResponses(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: responsesUpstreamBody}
	gw := gatewayOn(t, fake, dialect.DialectResponses)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/openai/v1/responses", responsesClientBody, nil)
	if status != 200 {
		t.Fatalf("POST /openai/v1/responses = %d, want 200 (body %s)", status, body)
	}
	if fake.path != "/responses" {
		t.Fatalf("upstream path = %q, want /responses", fake.path)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("client body not JSON: %v (%s)", err, body)
	}
	// The responses encoder emits no "object" field (its output shape
	// is pinned by the encoder itself); assert id + output text instead.
	if m["id"] != "resp_1" {
		t.Fatalf("id = %v, want resp_1 (body %s)", m["id"], body)
	}
	out, ok := m["output"].([]any)
	if !ok || len(out) == 0 {
		t.Fatalf("output = %v, want one message part (body %s)", m["output"], body)
	}
}

func TestFamilyAnthropicMessages(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: anthropicUpstreamBody}
	gw := gatewayOn(t, fake, dialect.DialectAnthropic)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/anthropic/v1/messages", anthropicClientBody, nil)
	if status != 200 {
		t.Fatalf("POST /anthropic/v1/messages = %d, want 200 (body %s)", status, body)
	}
	if fake.path != "/v1/messages" {
		t.Fatalf("upstream path = %q, want /v1/messages", fake.path)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("client body not JSON: %v (%s)", err, body)
	}
	if m["type"] != "message" {
		t.Fatalf("type = %v, want message (body %s)", m["type"], body)
	}
}

// TestFamilyAnthropicBareV1Deleted pins the user ruling: the bare
// /v1/messages registration is gone — only /anthropic/v1/messages
// serves the anthropic dialect (openai dual-base does NOT extend to
// anthropic). The 404 must come from NotFound, never forwarded.
func TestFamilyAnthropicBareV1Deleted(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: anthropicUpstreamBody}
	gw := gatewayOn(t, fake, dialect.DialectAnthropic)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/messages", anthropicClientBody, nil)
	if status != http.StatusNotFound {
		t.Fatalf("POST /v1/messages = %d, want 404 (body %s)", status, body)
	}
	if fake.path != "" {
		t.Fatalf("deleted bare entry was forwarded upstream (%q)", fake.path)
	}
}

func TestFamilyGeminiNonStream(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: geminiUpstreamBody}
	gw := gatewayOn(t, fake, dialect.DialectGemini)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/google/v1beta/models/gemini-test:generateContent", geminiClientBody, nil)
	if status != 200 {
		t.Fatalf("POST gemini generateContent = %d, want 200 (body %s)", status, body)
	}
	// The path model must reach the upstream URL ({model} substituted).
	if fake.path != "/v1beta/models/gemini-test:generateContent" {
		t.Fatalf("upstream path = %q, want /v1beta/models/gemini-test:generateContent", fake.path)
	}
	var m map[string]any
	if err := json.Unmarshal(body, &m); err != nil {
		t.Fatalf("client body not JSON: %v (%s)", err, body)
	}
	if m["responseId"] != "r1" {
		t.Fatalf("responseId = %v, want r1 (body %s)", m["responseId"], body)
	}
}

func TestFamilyGeminiStream(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: geminiStreamUpstream}
	gw := gatewayOn(t, fake, dialect.DialectGemini)
	status, header, body := doReq(t, http.MethodPost, gw.URL+"/google/v1beta/models/gemini-test:streamGenerateContent", geminiClientBody, nil)
	if status != 200 {
		t.Fatalf("POST gemini streamGenerateContent = %d, want 200 (body %s)", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.Contains(strings.ToLower(ct), "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream (path suffix picked streaming)", ct)
	}
	if fake.path != "/v1beta/models/gemini-test:streamGenerateContent" {
		t.Fatalf("upstream path = %q, want /v1beta/models/gemini-test:streamGenerateContent", fake.path)
	}
	if !strings.Contains(string(body), "好呀") && !strings.Contains(string(body), `"好"`) {
		t.Fatalf("stream body carries no upstream text: %q", body)
	}
}

// TestFamilyGeminiStreamEmptyUpstream pins the errCh single-read fix: a
// gemini :streamGenerateContent upstream replying 200 with an EMPTY
// body yields zero events; the zero-events branch already drained
// errCh, so the tail read must not receive from it again (a second
// receive would block the handler forever). The request must return
// (with its SSE closing frame) within 2s.
func TestFamilyGeminiStreamEmptyUpstream(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: ""}
	gw := gatewayOn(t, fake, dialect.DialectGemini)
	type result struct {
		status int
		ct     string
		body   string
	}
	resCh := make(chan result, 1)
	go func() {
		req, err := http.NewRequest(http.MethodPost,
			gw.URL+"/google/v1beta/models/gemini-test:streamGenerateContent",
			strings.NewReader(geminiClientBody))
		if err != nil {
			resCh <- result{status: -1, body: err.Error()}
			return
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			resCh <- result{status: -1, body: err.Error()}
			return
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		resCh <- result{status: resp.StatusCode, ct: resp.Header.Get("Content-Type"), body: string(b)}
	}()
	select {
	case res := <-resCh:
		if res.status != 200 {
			t.Fatalf("empty gemini stream = %d (body %q), want 200", res.status, res.body)
		}
		if !strings.Contains(strings.ToLower(res.ct), "text/event-stream") {
			t.Fatalf("Content-Type = %q, want text/event-stream", res.ct)
		}
		if !strings.Contains(res.body, "finishReason") {
			t.Fatalf("stream body %q carries no gemini closing frame", res.body)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("empty gemini stream hung the handler (>2s): forwardStream read errCh twice")
	}
}

func TestFamilyModelsSameShape(t *testing.T) {
	paths := []string{"/v1/models", "/openai/v1/models", "/anthropic/v1/models", "/google/v1beta/models"}
	for _, p := range paths {
		t.Run(p, func(t *testing.T) {
			fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
			gw, _ := newGateway(t, fake)
			status, _, body := doReq(t, http.MethodGet, gw.URL+p, "", nil)
			if status != 200 {
				t.Fatalf("GET %s = %d, want 200 (body %s)", p, status, body)
			}
			var m map[string]any
			if err := json.Unmarshal(body, &m); err != nil {
				t.Fatalf("body not JSON: %v (%s)", err, body)
			}
			if m["object"] != "list" {
				t.Fatalf("object = %v, want list (body %v)", m["object"], m)
			}
			if data, ok := m["data"].([]any); !ok || len(data) != 0 {
				t.Fatalf("data = %v, want empty list (body %v)", m["data"], m)
			}
		})
	}
}

// TestFamilyMismatched404: family/endpoint mismatches and unknown
// families are never registered — they answer the chi NotFound 404
// and are never forwarded upstream.
func TestFamilyMismatched404(t *testing.T) {
	cases := []struct{ method, path string }{
		{http.MethodPost, "/anthropic/v1/chat/completions"},
		{http.MethodPost, "/anthropic/v1/responses"},
		{http.MethodPost, "/openai/v1/messages"},
		{http.MethodPost, "/google/v1beta/chat/completions"},
		{http.MethodPost, "/foo/v1/chat/completions"},
		{http.MethodGet, "/foo/v1/models"},
	}
	for _, tc := range cases {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			fake := &fakeUpstream{status: 200, body: chatUpstreamBody}
			gw, _ := newGateway(t, fake)
			status, _, body := doReq(t, tc.method, gw.URL+tc.path, `{}`, nil)
			if status != http.StatusNotFound {
				t.Fatalf("%s %s = %d, want 404 (body %s)", tc.method, tc.path, status, body)
			}
			if fake.path != "" {
				t.Fatalf("mismatched path was forwarded upstream (%q)", fake.path)
			}
		})
	}
}

// TestForwardResponsesQuotaOnlyPluginGoesDirect pins the dialect-row
// forward path: a platform row whose only plugin is QUOTA+LOGIN (no
// forward export) must NOT take the plugin forward path. The request goes
// straight to the platform row's base_url with the account's stored
// inference key, answering 200.
//
// The plugin is a synthetic QUOTA-only plugin written to a temp dir (the
// host must not run inference through a plugin that never exports forward).
func TestForwardResponsesQuotaOnlyPluginGoesDirect(t *testing.T) {
	const directKey = "sk-direct"
	var gotPath, gotAuth string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		if gotAuth == "Bearer "+directKey {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"resp_1","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"direct-ok"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"message":"not found"}}`))
	}))
	t.Cleanup(up.Close)

	dir := t.TempDir()
	pdir := filepath.Join(dir, "quotaplug")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	const pluginJS = `export const manifest = { id: "quotaplug", api: "^1", kind: "responses", label: "Quota Plug", login: "key" };
export async function quotaProbe(accountRef) {
  return { state: "missing", message: "no credential", views: [], recoverAt: null };
}
`
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(pluginJS), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "quotaplug", Label: "quotaplug", BaseURL: up.URL, Kind: "responses",
		Models:    `{"items":["m"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acc-1", Platform: "quotaplug", Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:acc-1:key", "key", `{"apiKey":"`+directKey+`"}`); err != nil {
		t.Fatalf("seed inference key: %v", err)
	}

	// quotaplug is registered ACTIVE; every other scanned plugin stays off
	// (the default when absent from PluginStates).
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{"quotaplug": pluginrt.StateActive},
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan plugins: %v", err)
	}
	if !host.HasHook("quotaplug", "quotaProbe") {
		t.Fatal("quotaplug should export quotaProbe (the QUOTA-only shape)")
	}
	if host.HasHook("quotaplug", "forward") {
		t.Fatal("quotaplug must NOT export forward — this test needs the QUOTA-only shape")
	}

	upst := pipeline.Upstream{Base: up.URL, Dialect: dialect.DialectResponses}
	catalog := &pipeline.Catalog{Providers: st, Hooks: host, Keys: st}
	// 发布目录播种（与 cmd/server SeedCatalogAtStartup 同一 Target 口径）。
	if provs, perr := st.ListProviders(ctx); perr == nil {
		catalog.SetSeededPublished(map[string][]pipeline.Target{"m": catalog.TargetsForProviders(ctx, provs)})
	}
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst, Host: host},
		Upstream:        upst,
		Routing:         catalog,
		RoutingSelector: pipeline.DefaultRoutingSelector(),
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /v1/responses = %d (%s), want 200 from the direct path", status, body)
	}
	if !strings.Contains(string(body), "direct-ok") {
		t.Fatalf("reply = %s, want the direct path's text", body)
	}
	if gotPath != "/responses" {
		t.Fatalf("upstream path = %q, want /responses", gotPath)
	}
	if gotAuth != "Bearer "+directKey {
		t.Fatalf("upstream Authorization = %q, want the account's stored inference key (direct path)", gotAuth)
	}
}
