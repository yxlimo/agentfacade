package testharness_test

// review_followup_e2e_test.go — 真二进制端到端钉子（独立 review follow-up）：
//   - cached prompt_tokens 不重复计算（chat + responses）
//   - 聚合发布模型非流式请求的 /health outcome 环（queued 两次 → queued，成功打断）
//   - 聚合 out_of_credits 记账（402 + usage_event 失败 + aggregate_usage failed，上游零请求）
//     与混合可用/不可用 target 不重复计数
//   - usage_event 的 client kind label 与平台前缀 upstream_model 剥离

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

func e2eHealthState(t *testing.T, base, platID string) string {
	t.Helper()
	status, _, body := doJSON(t, http.MethodGet, base+"/health", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /health = %d (%s), want 200", status, body)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("/health not JSON: %v (%s)", err, body)
	}
	ups, _ := m["upstreams"].(map[string]any)
	up, _ := ups[platID].(map[string]any)
	if up == nil {
		t.Fatalf("/health upstreams.%s missing: %s", platID, body)
	}
	return fmt.Sprint(up["state"])
}

func TestE2EReviewCachedTokensAccounting(t *testing.T) {
	t.Run("chat", func(t *testing.T) {
		const chatBody = `{"id":"chatcmpl-c","object":"chat.completion","model":"up-model-a","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":7,"total_tokens":107,"prompt_tokens_details":{"cached_tokens":40}}}`
		up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Body: chatBody}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "plat-cached", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
		}, func(ctx context.Context, st *store.Store) {
			e2eSaveAggregate(t, ctx, st, "alias-cached", "Alias Cached", "single", []store.AggregateTargetRow{
				{Group: "plat-cached", UpstreamModel: "up-model-a", Weight: 10, Enabled: true},
			})
		})
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias-cached"), nil)
		if status != http.StatusOK {
			t.Fatalf("POST cached chat alias = %d (%s), want 200", status, body)
		}
		usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
			evs := usagePinListEvents(t, st)
			if len(evs) != 1 {
				t.Fatalf("usage_event rows = %d, want 1", len(evs))
			}
			if evs[0].PromptTokens != 100 || evs[0].CompletionTokens != 7 || !evs[0].Ok {
				t.Fatalf("chat cached usage_event = %+v, want prompt_tokens=100 completion=7 ok=true", evs[0])
			}
			if evs[0].Client != "API 开放平台" {
				t.Fatalf("chat client = %q, want openai kind label", evs[0].Client)
			}
			aggs := usagePinListAgg(t, st)
			if len(aggs) != 1 || aggs[0].PromptTokens != 100 || aggs[0].CompletionTokens != 7 || aggs[0].Succeeded != 1 {
				t.Fatalf("chat aggregate_usage = %+v, want prompt=100 completion=7 succeeded=1", aggs)
			}
		})
	})
	t.Run("responses", func(t *testing.T) {
		const respBody = `{"id":"resp_1","object":"response","model":"up-model-r","status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":80,"output_tokens":4,"total_tokens":84,"input_tokens_details":{"cached_tokens":30}}}`
		up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Body: respBody}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "plat-resp", kind: "responses", baseURL: up.URL(), models: `{"items":["seed-r"]}`},
		}, func(ctx context.Context, st *store.Store) {
			e2eSaveAggregate(t, ctx, st, "alias-resp", "Alias Resp", "single", []store.AggregateTargetRow{
				{Group: "plat-resp", UpstreamModel: "up-model-r", Weight: 10, Enabled: true},
			})
		})
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/responses", map[string]any{
			"model": "alias-resp", "input": "hi",
		}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST cached responses alias = %d (%s), want 200", status, body)
		}
		usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
			evs := usagePinListEvents(t, st)
			if len(evs) != 1 {
				t.Fatalf("usage_event rows = %d, want 1", len(evs))
			}
			if evs[0].PromptTokens != 80 || evs[0].CompletionTokens != 4 || !evs[0].Ok {
				t.Fatalf("responses cached usage_event = %+v, want prompt=80 completion=4 ok=true", evs[0])
			}
			if evs[0].Client != "API 开放平台" {
				t.Fatalf("responses client = %q, want responses kind label", evs[0].Client)
			}
			aggs := usagePinListAgg(t, st)
			if len(aggs) != 1 || aggs[0].PromptTokens != 80 || aggs[0].CompletionTokens != 4 {
				t.Fatalf("responses aggregate_usage = %+v, want prompt=80 completion=4", aggs)
			}
		})
	})
}

func TestE2EReviewAggregateNonStreamHealthQueued(t *testing.T) {
	var queued atomic.Bool
	queued.Store(true)
	const queuedBody = `{"code":"10605","message":"{\"isQueued\":true,\"retryAfterSeconds\":30}"}`
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if queued.Load() {
			return &fakeupstream.Response{Status: 403, Body: queuedBody}
		}
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-q", "ok-now", 5, 2)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "qplat", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias-q", "Alias Q", "single", []store.AggregateTargetRow{
			{Group: "qplat", UpstreamModel: "up-q", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})
	req := usageChatReq("alias-q")
	if state := e2eHealthState(t, gw.Base, "qplat"); state != "ready" {
		t.Fatalf("baseline health state = %q, want ready", state)
	}
	for i := 0; i < 2; i++ {
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", req, nil)
		if status != http.StatusForbidden {
			t.Fatalf("queued aggregate request %d = %d (%s), want 403", i+1, status, body)
		}
	}
	if state := e2eHealthState(t, gw.Base, "qplat"); state != "queued" {
		t.Fatalf("aggregate non-stream health state after two queued = %q, want queued", state)
	}
	queued.Store(false)
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", req, nil)
	if status != http.StatusOK {
		t.Fatalf("aggregate success after queued = %d (%s), want 200", status, body)
	}
	if state := e2eHealthState(t, gw.Base, "qplat"); state != "ready" {
		t.Fatalf("health state after success = %q, want ready", state)
	}
}

func TestE2EReviewOutOfCreditsAccounting(t *testing.T) {
	t.Run("all targets out_of_credits", func(t *testing.T) {
		up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-spent", "never", 1, 1)}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "spentplat", baseURL: up.URL(), models: `{"items":["seed-spent"]}`},
		}, func(ctx context.Context, st *store.Store) {
			if err := st.SetCache(ctx, "quota:spentplat-acct", `{"state":"no_quota"}`); err != nil {
				t.Fatalf("seed exhausted quota cache: %v", err)
			}
			e2eSaveAggregate(t, ctx, st, "alias-spent", "Alias Spent", "single", []store.AggregateTargetRow{
				{Group: "spentplat", UpstreamModel: "up-spent", Weight: 10, Enabled: true},
			})
		})
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias-spent"), nil)
		if status != http.StatusPaymentRequired {
			t.Fatalf("POST out-of-credits alias = %d (%s), want 402", status, body)
		}
		if n := len(up.Requests()); n != 0 {
			t.Fatalf("fake upstream got %d requests, want 0 for out-of-credits target", n)
		}
		usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
			evs := usagePinListEvents(t, st)
			if len(evs) != 1 {
				t.Fatalf("usage_event rows = %d, want 1 failed unrouted row", len(evs))
			}
			ev := evs[0]
			if ev.Ok || ev.Status != 402 || ev.UpstreamID != "spentplat" || ev.UpstreamModel != "up-spent" || ev.Error == "" {
				t.Fatalf("out-of-credits usage_event = %+v, want ok=false status=402 spentplat/up-spent error", ev)
			}
			if ev.Client != "API 开放平台" {
				t.Fatalf("out-of-credits client = %q, want openai kind label", ev.Client)
			}
			aggs := aggUsageFactsOf(usagePinListAgg(t, st))
			if len(aggs) != 1 || aggs[0].Failed != 1 || aggs[0].Succeeded != 0 || aggs[0].Requests != 1 {
				t.Fatalf("out-of-credits aggregate_usage = %+v, want failed=1 succeeded=0 requests=1", aggs)
			}
		})
	})
	t.Run("mixed available and unavailable targets", func(t *testing.T) {
		spentUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-spent", "never", 1, 1)}
		})
		richUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-rich", "rich-ok", 9, 4)}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{
			{id: "spent2", baseURL: spentUp.URL(), models: `{"items":["seed-spent"]}`},
			{id: "rich2", baseURL: richUp.URL(), models: `{"items":["seed-rich"]}`},
		}, func(ctx context.Context, st *store.Store) {
			if err := st.SetCache(ctx, "quota:spent2-acct", `{"state":"no_quota"}`); err != nil {
				t.Fatalf("seed exhausted quota cache: %v", err)
			}
			e2eSaveAggregate(t, ctx, st, "alias-mix", "Alias Mix", "fallback", []store.AggregateTargetRow{
				{Group: "spent2", UpstreamModel: "up-spent", Weight: 10, Enabled: true},
				{Group: "rich2", UpstreamModel: "up-rich", Weight: 1, Enabled: true},
			})
		})
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias-mix"), nil)
		if status != http.StatusOK || !strings.Contains(string(body), "rich-ok") {
			t.Fatalf("mixed POST = %d (%s), want 200 from rich target", status, body)
		}
		if n := len(spentUp.Requests()); n != 0 {
			t.Fatalf("spent upstream got %d requests, want 0", n)
		}
		if n := len(richUp.Requests()); n != 1 {
			t.Fatalf("rich upstream got %d requests, want 1", n)
		}
		usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
			evs := usagePinListEvents(t, st)
			if len(evs) != 2 {
				t.Fatalf("usage_event rows = %d, want 2 (one failed unavailable + one success, no duplicates)", len(evs))
			}
			failed, succeeded := 0, 0
			for _, ev := range evs {
				if ev.Ok {
					succeeded++
				} else {
					failed++
				}
			}
			if failed != 1 || succeeded != 1 {
				t.Fatalf("usage_event failed/succeeded = %d/%d, want 1/1 (no duplicate accounting)", failed, succeeded)
			}
			aggs := aggUsageFactsOf(usagePinListAgg(t, st))
			totalFailed, totalSucceeded := int64(0), int64(0)
			for _, a := range aggs {
				totalFailed += a.Failed
				totalSucceeded += a.Succeeded
			}
			if totalFailed != 1 || totalSucceeded != 1 {
				t.Fatalf("aggregate_usage failed/succeeded totals = %d/%d, want 1/1 (got %+v)", totalFailed, totalSucceeded, aggs)
			}
		})
	})
}

func TestE2EReviewClientLabelAndUpstreamModelPrefix(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("seed-prefix", "prefix-ok", 6, 3)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-prefix", baseURL: up.URL(), models: `{"items":["seed-prefix"]}`},
	}, nil)
	gw := e2eGateway(t, dataDir, map[string]string{})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("plat-prefix/seed-prefix"), nil)
	if status != http.StatusOK || !strings.Contains(string(body), "prefix-ok") {
		t.Fatalf("POST platform-prefixed model = %d (%s), want 200 prefix-ok", status, body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows = %d, want 1", len(evs))
		}
		ev := evs[0]
		if ev.UpstreamID != "plat-prefix" {
			t.Fatalf("usage_event upstream_id = %q, want plat-prefix", ev.UpstreamID)
		}
		if ev.UpstreamModel != "seed-prefix" {
			t.Fatalf("usage_event upstream_model = %q, want seed-prefix (platform prefix stripped)", ev.UpstreamModel)
		}
		if ev.Client != "API 开放平台" {
			t.Fatalf("usage_event client = %q, want openai kind label (not platform id)", ev.Client)
		}
		if ev.AgentModel != "plat-prefix/seed-prefix" {
			t.Fatalf("usage_event agent_model = %q, want requested model plat-prefix/seed-prefix", ev.AgentModel)
		}
	})
}

// TestE2EReviewCachedTokensAnthropicDirect pins the Anthropic input_tokens
// 口径 on the direct Anthropic path: input_tokens excludes cache, so
// prompt_tokens = input + cache_read + cache_creation.
func TestE2EReviewCachedTokensAnthropicDirect(t *testing.T) {
	const anthBody = `{"id":"msg_c","type":"message","role":"assistant","model":"claude-x","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":3,"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}`
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: anthBody}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-anth", kind: "anthropic", baseURL: up.URL(), models: `{"items":["seed-a"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias-anth", "Alias Anth", "single", []store.AggregateTargetRow{
			{Group: "plat-anth", UpstreamModel: "up-anth", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias-anth"), nil)
	if status != http.StatusOK {
		t.Fatalf("POST cached anth alias = %d (%s), want 200", status, body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows = %d, want 1", len(evs))
		}
		if evs[0].PromptTokens != 17 || evs[0].CompletionTokens != 3 || !evs[0].Ok {
			t.Fatalf("anthropic cached usage_event = %+v, want prompt_tokens=17 (10+5+2) completion=3 ok=true", evs[0])
		}
		if evs[0].Client != "API 开放平台" {
			t.Fatalf("anthropic client = %q, want anthropic kind label", evs[0].Client)
		}
		aggs := usagePinListAgg(t, st)
		if len(aggs) != 1 || aggs[0].PromptTokens != 17 || aggs[0].CompletionTokens != 3 {
			t.Fatalf("anthropic aggregate_usage = %+v, want prompt=17 completion=3", aggs)
		}
	})
}
