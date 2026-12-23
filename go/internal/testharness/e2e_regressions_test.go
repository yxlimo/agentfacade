package testharness_test

// e2e_regressions_test.go — 本轮修复问题的真实二进制端到端回归钉子。
//
// 每条用例都 spawn 真 gateway binary（TestMain 构建的 gwBin）、走真 HTTP、
// 打本地 fake upstream；每个用例独立 t.TempDir 作 FACADE_DATA_DIR，绝不碰
// /data 或 ~/.agentfacade。断言写「应该发生什么」并钉住假上游请求数/收到 body。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
	"agentfacade/internal/testharness"
)

const e2eCredToken = "sk-e2e-not-real-token-0123456789abcdef" // privacy:allow — 编造的样例

type e2ePlatform struct {
	id       string
	label    string
	baseURL  string
	kind     string
	models   string
	headers  string
	weight   int
	token    string
	noAcct   bool
	noCred   bool
	disabled bool
}

// e2eSeedPlatforms builds the data dir and seeds platform/provider/credential
// rows through the same store the gateway opens.
func e2eSeedPlatforms(t *testing.T, dataDir string, plats []e2ePlatform, extra func(ctx context.Context, st *store.Store)) {
	t.Helper()
	seedGatewayStore(t, dataDir, func(ctx context.Context, st *store.Store) {
		now := time.Now()
		for _, p := range plats {
			kind := p.kind
			if kind == "" {
				kind = "openai"
			}
			label := p.label
			if label == "" {
				label = p.id
			}
			models := p.models
			if models == "" {
				models = `{"items":["m"]}`
			}
			if err := st.InsertPlatform(ctx, store.PlatformRow{
				RouteAddress: p.id, Label: label, BaseURL: p.baseURL, Kind: kind,
				Models: models, Headers: p.headers,
				CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				t.Fatalf("seed platform %s: %v", p.id, err)
			}
			if p.noAcct {
				continue
			}
			w := p.weight
			if w == 0 {
				w = 10
			}
			acctID := p.id + "-acct"
			if err := st.UpsertProvider(ctx, store.ProviderRow{
				ID: acctID, Platform: p.id, Alias: p.id, Enabled: !p.disabled, Weight: w,
				CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				t.Fatalf("seed provider %s: %v", acctID, err)
			}
			if p.noCred {
				continue
			}
			token := p.token
			if token == "" {
				token = e2eCredToken
			}
			if err := st.SetSecret(ctx, "key:provider:"+acctID+":key", "api_key",
				fmt.Sprintf(`{"apiKey":%q}`, token)); err != nil {
				t.Fatalf("seed secret %s: %v", acctID, err)
			}
		}
		if extra != nil {
			extra(ctx, st)
		}
	})
}

func e2eGateway(t *testing.T, dataDir string, env map[string]string) *testharness.Gateway {
	t.Helper()
	gw, err := testharness.StartGateway(t, testharness.ExecOptions{Binary: gwBin, DataDir: dataDir, Env: env})
	if err != nil {
		t.Fatalf("StartGateway: %v\n--- child log ---\n%s", err, gwLogTail(err))
	}
	return gw
}

func e2eSaveAggregate(t *testing.T, ctx context.Context, st *store.Store, id, display, strategy string, targets []store.AggregateTargetRow) {
	t.Helper()
	now := time.Now()
	if err := st.SaveAggregateModel(ctx, store.AggregateModelRow{
		ID: id, DisplayName: display, Enabled: true, Strategy: strategy,
		Targets: targets, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("save aggregate model %s: %v", id, err)
	}
}

type e2eSSEFrame struct {
	Event string
	Data  map[string]any
	Done  bool
}

func e2eParseSSE(t *testing.T, raw string) []e2eSSEFrame {
	t.Helper()
	var frames []e2eSSEFrame
	var event string
	var dataLines []string
	flush := func() {
		if len(dataLines) == 0 {
			event = ""
			return
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = nil
		ev := event
		event = ""
		if strings.TrimSpace(payload) == "[DONE]" {
			frames = append(frames, e2eSSEFrame{Done: true})
			return
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			t.Fatalf("bad SSE JSON frame (event=%q): %v\n%s", ev, err, payload)
		}
		frames = append(frames, e2eSSEFrame{Event: ev, Data: m})
	}
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		switch {
		case line == "":
			flush()
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			v := strings.TrimPrefix(line, "data:")
			v = strings.TrimPrefix(v, " ")
			dataLines = append(dataLines, v)
		}
	}
	flush()
	return frames
}

func e2eHeader(headers map[string]string, name string) string {
	for k, v := range headers {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

func e2eHasHeaderPrefix(headers map[string]string, prefix string) bool {
	for k := range headers {
		if strings.HasPrefix(strings.ToLower(k), strings.ToLower(prefix)) {
			return true
		}
	}
	return false
}

const e2eResponsesNonStreamBody = `{"id":"resp_1","object":"response","model":"m","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"resp-ok"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`

func e2eResponsesFake(t *testing.T) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: e2eResponsesNonStreamBody}
	})
}

func e2eChatFake(t *testing.T, reply, model string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: fmt.Sprintf(
			`{"id":"c1","object":"chat.completion","model":%q,"choices":[{"index":0,"message":{"role":"assistant","content":%q},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`,
			model, reply)}
	})
}

// ── 1) Responses SSE 生命周期 ────────────────────────────────────────────────

func TestE2EResponsesSSELifecycle(t *testing.T) {
	upstreamSSE := strings.Join([]string{
		`event: response.created`,
		`data: {"type":"response.created","response":{"id":"resp_up","model":"m","status":"in_progress","output":[]}}`,
		``,
		`event: response.in_progress`,
		`data: {"type":"response.in_progress","response":{"id":"resp_up","model":"m","status":"in_progress","output":[]}}`,
		``,
		`event: response.output_item.added`,
		`data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[]}}`,
		``,
		`event: response.reasoning_summary_text.delta`,
		`data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"delta":"思考中"}`,
		``,
		`event: response.reasoning_summary_text.done`,
		`data: {"type":"response.reasoning_summary_text.done","item_id":"rs_1","output_index":0,"text":"思考中"}`,
		``,
		`event: response.output_item.done`,
		`data: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"思考中"}]}}`,
		``,
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","delta":"你好"}`,
		``,
		`event: response.output_item.added`,
		`data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":""}}`,
		``,
		`event: response.function_call_arguments.delta`,
		`data: {"type":"response.function_call_arguments.delta","call_id":"call_1","delta":"{\"path\":"}`,
		``,
		`event: response.function_call_arguments.delta`,
		`data: {"type":"response.function_call_arguments.delta","call_id":"call_1","delta":"\"a.txt\"}"}`,
		``,
		`event: response.output_item.done`,
		`data: {"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\"path\":\"a.txt\"}"}}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_up","model":"m","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"你好"}]},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\"path\":\"a.txt\"}"}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}`,
		``,
	}, "\n")
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "text/event-stream"}, Body: upstreamSSE}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "oc", label: "oc", baseURL: up.URL(), kind: "responses", models: `{"items":["m"]}`},
	}, nil)
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, hdr, body := doJSON(t, http.MethodPost, gw.Base+"/openai/v1/responses",
		map[string]any{"model": "m", "stream": true, "input": "hi"},
		map[string]string{"x-opencode-session": "ses-sse-1"})
	if status != http.StatusOK {
		t.Fatalf("POST /openai/v1/responses stream = %d (%s), want 200", status, body)
	}
	if ct := strings.ToLower(hdr.Get("Content-Type")); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if n := len(up.Requests()); n != 1 {
		t.Fatalf("fake upstream got %d requests, want 1", n)
	} else if up.Requests()[0].Path != "/responses" {
		t.Fatalf("upstream path = %q, want /responses", up.Requests()[0].Path)
	}

	frames := e2eParseSSE(t, string(body))
	wantSeq := 0
	created, inProgress := 0, 0
	reasoningDeltas := []string{}
	textDeltas := []string{}
	argDeltas := []string{}
	argsDone := ""
	var completedResp map[string]any
	for _, f := range frames {
		if f.Done {
			continue
		}
		if f.Data == nil {
			continue
		}
		typ, _ := f.Data["type"].(string)
		if f.Event != "" && f.Event != typ {
			t.Fatalf("SSE event name %q != data.type %q", f.Event, typ)
		}
		seqVal, ok := f.Data["sequence_number"].(float64)
		if !ok {
			t.Fatalf("frame type %q missing sequence_number: %v", typ, f.Data)
		}
		if int(seqVal) != wantSeq {
			t.Fatalf("frame type %q sequence_number=%v, want %d (contiguous from 0)", typ, seqVal, wantSeq)
		}
		wantSeq++
		switch typ {
		case "response.created":
			created++
		case "response.in_progress":
			inProgress++
		case "response.reasoning_summary_text.delta":
			reasoningDeltas = append(reasoningDeltas, fmt.Sprint(f.Data["delta"]))
		case "response.output_text.delta":
			textDeltas = append(textDeltas, fmt.Sprint(f.Data["delta"]))
		case "response.function_call_arguments.delta":
			argDeltas = append(argDeltas, fmt.Sprint(f.Data["delta"]))
		case "response.function_call_arguments.done":
			argsDone = fmt.Sprint(f.Data["arguments"])
		case "response.completed":
			resp, _ := f.Data["response"].(map[string]any)
			completedResp = resp
		}
	}
	if created != 1 || inProgress != 1 {
		t.Fatalf("response.created=%d response.in_progress=%d, want exactly 1 each", created, inProgress)
	}
	if wantSeq == 0 {
		t.Fatal("no SSE frames parsed")
	}
	if len(reasoningDeltas) != 1 || reasoningDeltas[0] != "思考中" {
		t.Fatalf("reasoning deltas = %v, want exactly one delta %q (done frame must not duplicate)", reasoningDeltas, "思考中")
	}
	if joined := strings.Join(textDeltas, ""); joined != "你好" {
		t.Fatalf("text deltas joined = %q, want 你好", joined)
	}
	if joined := strings.Join(argDeltas, ""); joined != `{"path":"a.txt"}` {
		t.Fatalf("function_call arguments deltas joined = %q, want full arguments", joined)
	}
	if argsDone != `{"path":"a.txt"}` {
		t.Fatalf("function_call_arguments.done arguments = %q, want full arguments", argsDone)
	}
	if completedResp == nil {
		t.Fatal("no response.completed response payload")
	}
	out, ok := completedResp["output"].([]any)
	if !ok || len(out) < 2 {
		t.Fatalf("completed.response.output = %v, want message + function_call items", completedResp["output"])
	}
	var sawMessage, sawFunctionCall bool
	for _, ov := range out {
		item, _ := ov.(map[string]any)
		switch item["type"] {
		case "message":
			if content, ok := item["content"].([]any); ok && len(content) > 0 {
				if part, ok := content[0].(map[string]any); ok && part["text"] == "你好" {
					sawMessage = true
				}
			}
		case "function_call":
			if item["name"] == "read" && item["arguments"] == `{"path":"a.txt"}` {
				sawFunctionCall = true
			}
		}
	}
	if !sawMessage || !sawFunctionCall {
		t.Fatalf("completed.output = %v, want message text 你好 and function_call read with full arguments", completedResp["output"])
	}
	usage, ok := completedResp["usage"].(map[string]any)
	if !ok {
		t.Fatalf("completed.response.usage missing: %v", completedResp)
	}
	if usage["input_tokens"] != float64(10) || usage["output_tokens"] != float64(5) {
		t.Fatalf("completed.usage = %v, want input_tokens=10 output_tokens=5", usage)
	}
}

// ── 2) Responses 请求 content 数组 ──────────────────────────────────────────

func TestE2EResponsesRequestContentArray(t *testing.T) {
	up := e2eResponsesFake(t)
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "oc", label: "oc", baseURL: up.URL(), kind: "responses", models: `{"items":["m"]}`},
	}, nil)
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", map[string]any{
		"model": "m",
		"messages": []any{map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": "看这张图"},
				map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://img.example/a.png"}},
				map[string]any{"type": "text", "text": "然后回答"},
			},
		}},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST chat -> responses upstream = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
	}
	if reqs[0].Path != "/responses" {
		t.Fatalf("upstream path = %q, want /responses", reqs[0].Path)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(reqs[0].Body), &sent); err != nil {
		t.Fatalf("upstream body not JSON: %v (%s)", err, reqs[0].Body)
	}
	input, ok := sent["input"].([]any)
	if !ok {
		t.Fatalf("upstream input = %T (%v), want array", sent["input"], sent["input"])
	}
	if len(input) != 1 {
		t.Fatalf("upstream input len = %d (%v), want 1 message item (consecutive parts aggregated, not per-part)", len(input), input)
	}
	item, ok := input[0].(map[string]any)
	if !ok {
		t.Fatalf("input[0] = %T, want object", input[0])
	}
	if item["type"] != "message" || item["role"] != "user" {
		t.Fatalf("input[0] = %v, want message/user", item)
	}
	content, ok := item["content"].([]any)
	if !ok {
		t.Fatalf("message content = %T (%v), want array", item["content"], item["content"])
	}
	if len(content) != 3 {
		t.Fatalf("message content len = %d (%v), want 3 parts aggregated in one item", len(content), content)
	}
	p0, _ := content[0].(map[string]any)
	p1, _ := content[1].(map[string]any)
	p2, _ := content[2].(map[string]any)
	if p0["type"] != "input_text" || p0["text"] != "看这张图" {
		t.Fatalf("content[0] = %v, want input_text 看这张图", p0)
	}
	if p1["type"] != "input_image" || p1["image_url"] != "https://img.example/a.png" {
		t.Fatalf("content[1] = %v, want input_image with url", p1)
	}
	if p2["type"] != "input_text" || p2["text"] != "然后回答" {
		t.Fatalf("content[2] = %v, want input_text 然后回答", p2)
	}
}

// ── 3) 平台头模板注入 ───────────────────────────────────────────────────────

func TestE2EPlatformHeaderTemplate(t *testing.T) {
	up := e2eResponsesFake(t)
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "opencode-go", label: "opencode-go", baseURL: up.URL(), kind: "responses",
		models:  `{"items":["m"]}`,
		headers: `[{"name":"x-opencode-session","value":"{session-id}"}]`,
	}}, nil)
	gw := e2eGateway(t, dataDir, map[string]string{})
	body := map[string]any{"model": "m", "input": "hi"}

	status, _, resp := doJSON(t, http.MethodPost, gw.Base+"/openai/v1/responses", body,
		map[string]string{
			"x-opencode-session":     "ses-render-1",
			"agentfacade_session_id": "internal-must-strip",
			"Cookie":                 "secret-cookie",
		})
	if status != http.StatusOK {
		t.Fatalf("POST responses with session = %d (%s), want 200", status, resp)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
	}
	if got := e2eHeader(reqs[0].Headers, "x-opencode-session"); got != "ses-render-1" {
		t.Fatalf("upstream x-opencode-session = %q, want rendered client session ses-render-1", got)
	}
	if e2eHasHeaderPrefix(reqs[0].Headers, "agentfacade_") {
		t.Fatalf("upstream received an agentfacade_* internal header: %v", reqs[0].Headers)
	}
	if got := e2eHeader(reqs[0].Headers, "Cookie"); got != "" {
		t.Fatalf("upstream Cookie = %q, want dropped by deny-list", got)
	}

	// Missing session: Chinese 400 before any upstream round trip.
	status, _, resp = doJSON(t, http.MethodPost, gw.Base+"/openai/v1/responses", body, nil)
	if status != http.StatusBadRequest {
		t.Fatalf("POST responses without session = %d (%s), want 400", status, resp)
	}
	if !strings.Contains(string(resp), "需要会话标识") || !strings.Contains(string(resp), "opencode-go") {
		t.Fatalf("400 body = %s, want Chinese missing-session message naming the platform", resp)
	}
	if n := len(up.Requests()); n != 1 {
		t.Fatalf("upstream got %d requests after missing-session request, want still 1 (0 for that request)", n)
	}
}

// ── 4) aggregate_model 发布模型端到端 ────────────────────────────────────────

func TestE2EAggregateAliasRouting(t *testing.T) {
	upA := e2eChatFake(t, "a-ok", "upstream-model-a")
	upB := e2eChatFake(t, "b-ok", "upstream-model-b")
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: upA.URL(), models: `{"items":["seed-model"]}`},
		{id: "plat-b", baseURL: upB.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 5, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "a-ok") {
		t.Fatalf("reply = %s, want heaviest target's text", body)
	}
	if got := decodeObj(t, body)["model"]; got != "alias" {
		t.Fatalf("response model = %v, want published alias rewritten back", got)
	}
	if n := len(upA.Requests()); n != 1 {
		t.Fatalf("plat-a upstream got %d requests, want 1", n)
	}
	if n := len(upB.Requests()); n != 0 {
		t.Fatalf("plat-b upstream got %d requests, want 0 (single strategy heaviest only)", n)
	}
	gotBody := upA.Requests()[0].Body
	if !strings.Contains(gotBody, `"model":"upstream-model-a"`) {
		t.Fatalf("upstream body = %s, want rewritten upstream_model upstream-model-a", gotBody)
	}
	if strings.Contains(gotBody, `"model":"alias"`) {
		t.Fatalf("upstream body = %s, still carries the published alias", gotBody)
	}

	// Unknown model: 404 with zero upstream traffic.
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "ghost", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != http.StatusNotFound {
		t.Fatalf("POST unknown model = %d (%s), want 404", status, body)
	}
	if !strings.Contains(string(body), "ghost") {
		t.Fatalf("404 body = %s, want model name in error", body)
	}
	if len(upA.Requests())+len(upB.Requests()) != 1 {
		t.Fatalf("upstreams got %d total requests after unknown model, want still 1", len(upA.Requests())+len(upB.Requests()))
	}
}

func TestE2EAggregatePublishedNoCredential400(t *testing.T) {
	up := e2eChatFake(t, "ok", "m")
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "nocred", baseURL: up.URL(), models: `{"items":["seed-model"]}`, noCred: true},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "nocred-alias", "NoCred Alias", "single", []store.AggregateTargetRow{
			{Group: "nocred", UpstreamModel: "up-m", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "nocred-alias", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != http.StatusBadRequest {
		t.Fatalf("POST published alias without credential = %d (%s), want 400", status, body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("fake upstream got %d requests, want 0 (no usable credential)", n)
	}
}

func TestE2EAggregateBalanceSessionAndWeightZero(t *testing.T) {
	upA := e2eChatFake(t, "a-ok", "upstream-model-a")
	upB := e2eChatFake(t, "b-ok", "upstream-model-b")
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: upA.URL(), models: `{"items":["seed-model"]}`},
		{id: "plat-b", baseURL: upB.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "bal", "Balanced Alias", "balance", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 5, Enabled: true},
		})
		e2eSaveAggregate(t, ctx, st, "w0", "Weight Zero Alias", "balance", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 0, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})
	reqBody := func(model string) map[string]any {
		return map[string]any{"model": model, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}
	}

	// balance without session: 400, zero upstream.
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", reqBody("bal"), nil)
	if status != http.StatusBadRequest {
		t.Fatalf("balance without session = %d (%s), want 400", status, body)
	}
	if !strings.Contains(string(body), "model bal requires a session id") {
		t.Fatalf("400 body = %s, want session requirement message", body)
	}
	if len(upA.Requests())+len(upB.Requests()) != 0 {
		t.Fatalf("upstreams got %d requests without a session, want 0", len(upA.Requests())+len(upB.Requests()))
	}

	// balance with session: 200, exactly one upstream hit, rewritten model.
	sessionHeader := pipeline.SessionHeaders[0]
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", reqBody("bal"),
		map[string]string{sessionHeader: "sess-e2e-1"})
	if status != http.StatusOK {
		t.Fatalf("balance with session = %d (%s), want 200", status, body)
	}
	if total := len(upA.Requests()) + len(upB.Requests()); total != 1 {
		t.Fatalf("upstreams got %d requests with session, want exactly 1", total)
	}
	sent := upA.Requests()
	if len(sent) == 0 {
		sent = upB.Requests()
	}
	if !strings.Contains(sent[0].Body, `"model":"upstream-model-`) || strings.Contains(sent[0].Body, `"model":"bal"`) {
		t.Fatalf("upstream body = %s, want rewritten upstream_model", sent[0].Body)
	}

	// weight=0 target never takes traffic across distinct sessions.
	beforeA, beforeB := len(upA.Requests()), len(upB.Requests())
	for i := 0; i < 6; i++ {
		status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", reqBody("w0"),
			map[string]string{sessionHeader: fmt.Sprintf("sess-w0-%d", i)})
		if status != http.StatusOK {
			t.Fatalf("weight-zero balance session %d = %d (%s), want 200", i, status, body)
		}
	}
	if got := len(upB.Requests()) - beforeB; got != 0 {
		t.Fatalf("weight=0 target got %d requests, want 0 (weight<=0 excluded from balance order)", got)
	}
	if got := len(upA.Requests()) - beforeA; got < 1 {
		t.Fatalf("positive-weight target got %d requests, want at least 1", got)
	}
}

// ── 5) 根 /v1/models 与 dialect ─────────────────────────────────────────────

func TestE2EModelsRootDialectsAndPlatformPrefix(t *testing.T) {
	up := e2eChatFake(t, "ok", "upstream-model-a")
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	// ?dialect=openai
	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/v1/models?dialect=openai", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/models?dialect=openai = %d (%s), want 200", status, body)
	}
	openai := decodeObj(t, body)
	data, _ := openai["data"].([]any)
	if openai["object"] != "list" || len(data) != 1 {
		t.Fatalf("openai listing = %s, want object=list with one published entry", body)
	}
	entry, _ := data[0].(map[string]any)
	if entry["id"] != "alias" || entry["owned_by"] != "plat-a" || entry["object"] != "model" {
		t.Fatalf("openai entry = %v, want id alias / owned_by plat-a / object model", entry)
	}

	// ?dialect=anthropic
	status, _, body = doJSON(t, http.MethodGet, gw.Base+"/v1/models?dialect=anthropic", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET anthropic models = %d (%s), want 200", status, body)
	}
	anth := decodeObj(t, body)
	anthData, _ := anth["data"].([]any)
	if len(anthData) != 1 {
		t.Fatalf("anthropic listing = %s, want one entry", body)
	}
	ae, _ := anthData[0].(map[string]any)
	if ae["id"] != "alias" || ae["type"] != "model" || ae["display_name"] != "Alias One" {
		t.Fatalf("anthropic entry = %v, want id alias / type model / display_name Alias One", ae)
	}
	createdAt, _ := ae["created_at"].(string)
	isoMs := regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`)
	if !isoMs.MatchString(createdAt) {
		t.Fatalf("anthropic created_at = %q, want ISO string with milliseconds", createdAt)
	}

	// ?dialect=responses shares the OpenAI shape
	status, _, body = doJSON(t, http.MethodGet, gw.Base+"/v1/models?dialect=responses", nil, nil)
	if status != http.StatusOK || !strings.Contains(string(body), `"id":"alias"`) {
		t.Fatalf("responses dialect = %d (%s), want openai-shaped listing with alias", status, body)
	}

	// unknown dialect -> 400
	status, _, body = doJSON(t, http.MethodGet, gw.Base+"/v1/models?dialect=bogus", nil, nil)
	if status != http.StatusBadRequest {
		t.Fatalf("unknown dialect = %d (%s), want 400", status, body)
	}
	if !strings.Contains(string(body), "unknown dialect") {
		t.Fatalf("400 body = %s, want unknown-dialect message", body)
	}

	// Platform-prefixed model directories still serve the seeded directory.
	for _, path := range []string{"/openai/v1/models", "/anthropic/v1/models"} {
		status, _, body = doJSON(t, http.MethodGet, gw.Base+path, nil, nil)
		if status != http.StatusOK {
			t.Fatalf("GET %s = %d (%s), want 200", path, status, body)
		}
		if !strings.Contains(string(body), "seed-model") {
			t.Fatalf("GET %s body = %s, want seeded platform model listed", path, body)
		}
	}
}

// ── 6) /health 完整形状与凭据安全 ───────────────────────────────────────────

func e2eHealthSeed(t *testing.T, dataDir string, dbConfig string) {
	t.Helper()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "acme", label: "Acme 开放平台", baseURL: "https://acme.example", kind: "openai", models: `{"items":["m1"]}`, token: e2eCredToken},
		{id: "empty", label: "无账号平台", kind: "openai", models: `{"items":[]}`, noAcct: true},
	}, func(ctx context.Context, st *store.Store) {
		if dbConfig != "" {
			if err := st.SetConfigValue(ctx, "REQUIRE_API_KEY", dbConfig); err != nil {
				t.Fatalf("seed config REQUIRE_API_KEY: %v", err)
			}
		}
	})
}

func TestE2EHealthShapeAndCredentialSafety(t *testing.T) {
	dataDir := t.TempDir()
	e2eHealthSeed(t, dataDir, "")
	gw := e2eGateway(t, dataDir, map[string]string{"REQUIRE_API_KEY": ""})

	status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /health = %d (%s), want 200", status, body)
	}
	if strings.Contains(string(body), e2eCredToken) {
		t.Fatalf("raw credential token leaked into /health body: %s", body)
	}
	m := decodeObj(t, body)
	for _, k := range []string{"status", "dialects", "providers", "upstreams", "snapshot", "auth", "benefits"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("/health missing top-level key %q: %s", k, body)
		}
	}
	if len(m) != 7 {
		t.Fatalf("/health top-level keys = %d (%v), want exactly 7", len(m), m)
	}
	if m["auth"] != "public" {
		t.Fatalf("/health auth = %v, want public (REQUIRE_API_KEY unset)", m["auth"])
	}
	if _, ok := m["snapshot"].(map[string]any); !ok {
		t.Fatalf("/health snapshot missing/malformed: %s", body)
	}
	benefits, ok := m["benefits"].(map[string]any)
	if !ok {
		t.Fatalf("/health benefits missing/malformed: %s", body)
	}
	if lr := benefits["lastRunAt"]; lr != nil {
		s, ok := lr.(string)
		if !ok || !strings.Contains(s, "T") {
			t.Fatalf("/health benefits.lastRunAt = %v, want null or ISO string", lr)
		}
	}
	providers, ok := m["providers"].([]any)
	if !ok || len(providers) != 2 {
		t.Fatalf("/health providers = %v, want both platforms", m["providers"])
	}
	for _, pv := range providers {
		p, _ := pv.(map[string]any)
		for _, k := range []string{"id", "name", "kind", "enabled", "state", "accounts"} {
			if _, ok := p[k]; !ok {
				t.Fatalf("/health providers entry missing %q: %v", k, p)
			}
		}
	}
	upstreams, ok := m["upstreams"].(map[string]any)
	if !ok {
		t.Fatalf("/health upstreams missing/malformed: %s", body)
	}
	acme, ok := upstreams["acme"].(map[string]any)
	if !ok {
		t.Fatalf("/health upstreams.acme missing: %s", body)
	}
	for _, k := range []string{"id", "label", "kind", "region", "enabled", "state", "reason", "policy", "policies", "base", "models", "accounts"} {
		if _, ok := acme[k]; !ok {
			t.Fatalf("/health upstreams.acme missing %q: %s", k, body)
		}
	}
	if acme["state"] != "ready" {
		t.Fatalf("acme state = %v, want ready", acme["state"])
	}
	if models, ok := acme["models"].(float64); !ok || models <= 0 {
		t.Fatalf("acme models = %v, want > 0", acme["models"])
	}
	accounts, ok := acme["accounts"].([]any)
	if !ok || len(accounts) != 1 {
		t.Fatalf("acme accounts = %v, want 1", acme["accounts"])
	}
	acc, _ := accounts[0].(map[string]any)
	for _, k := range []string{"id", "alias", "enabled", "credential", "outOfCredits", "cooldown", "snapshot"} {
		if _, ok := acc[k]; !ok {
			t.Fatalf("/health acme account missing %q: %v", k, acc)
		}
	}
	empty, ok := upstreams["empty"].(map[string]any)
	if !ok {
		t.Fatalf("/health upstreams.empty missing: %s", body)
	}
	if empty["state"] != "no_account" {
		t.Fatalf("empty platform state = %v, want no_account", empty["state"])
	}
}

func TestE2EHealthAuthSwitches(t *testing.T) {
	cases := []struct {
		name     string
		env      map[string]string
		dbConfig string
		want     string
	}{
		{name: "public (env unset)", env: map[string]string{"REQUIRE_API_KEY": ""}, want: "public"},
		{name: "env TRUE", env: map[string]string{"REQUIRE_API_KEY": "TRUE"}, want: "api-key"},
		{name: "env yes", env: map[string]string{"REQUIRE_API_KEY": "yes"}, want: "api-key"},
		{name: "db TRUE", env: map[string]string{"REQUIRE_API_KEY": ""}, dbConfig: "TRUE", want: "api-key"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dataDir := t.TempDir()
			e2eHealthSeed(t, dataDir, tc.dbConfig)
			gw := e2eGateway(t, dataDir, tc.env)
			status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
			if status != http.StatusOK {
				t.Fatalf("GET /health = %d (%s), want 200", status, body)
			}
			m := decodeObj(t, body)
			if m["auth"] != tc.want {
				t.Fatalf("/health auth = %v, want %s", m["auth"], tc.want)
			}
			if strings.Contains(string(body), e2eCredToken) {
				t.Fatalf("raw credential token leaked into /health body: %s", body)
			}
		})
	}
}

// ── 7) targetURL base + 路径直接拼接 ─────────────────────────────────────────

func TestE2ETargetURLBasePlusPath(t *testing.T) {
	t.Run("responses base ends /openai/v1 appends /responses directly", func(t *testing.T) {
		up := e2eResponsesFake(t)
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "oc", baseURL: up.URL() + "/openai/v1", kind: "responses", models: `{"items":["m"]}`},
		}, nil)
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/openai/v1/responses",
			map[string]any{"model": "m", "input": "hi"}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST responses = %d (%s), want 200", status, body)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if reqs[0].Path != "/openai/v1/responses" {
			t.Fatalf("upstream path = %q, want /openai/v1/responses (appended directly)", reqs[0].Path)
		}
	})

	t.Run("chat base ends /v1 appends /chat/completions directly", func(t *testing.T) {
		up := e2eChatFake(t, "chat-ok", "m")
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "plat", baseURL: up.URL() + "/v1", kind: "openai", models: `{"items":["m"]}`},
		}, nil)
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
			map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST chat = %d (%s), want 200", status, body)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if reqs[0].Path != "/v1/chat/completions" {
			t.Fatalf("upstream path = %q, want /v1/chat/completions (appended directly)", reqs[0].Path)
		}
	})
}
