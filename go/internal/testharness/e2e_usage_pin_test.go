package testharness_test

// e2e_usage_pin_test.go — 7b8b375「用量落库 + expiry_first pin 接线」的真二进制
// 端到端钉子（A 档用量落库 + B 档平台 pin 选路）。
//
// 每条用例 spawn 真 gateway binary（TestMain 构建的 gwBin）、走真 HTTP、
// 打本地 fake upstream，再从网关的 agentfacade.db 读 usage_event /
// aggregate_usage 断言「应该发生什么」。断言用 google/go-cmp。
// 每个用例独立 t.TempDir 作 FACADE_DATA_DIR，绝不碰 /data 或 ~/.agentfacade。

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
	"agentfacade/internal/testharness"
)

const (
	usagePinKeyA = "sk-e2e-not-real-acct-a-0123456789" // privacy:allow — 编造的样例
	usagePinKeyB = "sk-e2e-not-real-acct-b-0123456789" // privacy:allow — 编造的样例
)

func usageChatReq(model string) map[string]any {
	return map[string]any{"model": model, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}
}

func usageChatBody(model, content string, prompt, completion int) string {
	return fmt.Sprintf(
		`{"id":"chatcmpl-u","object":"chat.completion","model":%q,"choices":[{"index":0,"message":{"role":"assistant","content":%q},"finish_reason":"stop"}],"usage":{"prompt_tokens":%d,"completion_tokens":%d,"total_tokens":%d}}`,
		model, content, prompt, completion, prompt+completion)
}

// usagePinRead opens the gateway data dir read-only (no migration) and hands
// the store to fn. Safe while the gateway is running (WAL + busy_timeout).
func usagePinRead(t *testing.T, dir string, fn func(ctx context.Context, st *store.Store)) {
	t.Helper()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("open gateway store for read: %v", err)
	}
	defer st.Close()
	fn(context.Background(), st)
}

// usagePinWrite opens the gateway data dir and applies a small mutation
// (pin set/delete) against the same db the running gateway reads.
func usagePinWrite(t *testing.T, dir string, fn func(ctx context.Context, st *store.Store)) {
	t.Helper()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatalf("open gateway store for write: %v", err)
	}
	defer st.Close()
	fn(context.Background(), st)
}

type usageEventFact struct {
	UpstreamID       string
	UpstreamModel    string
	AgentModel       string
	Agent            string
	SessionID        string
	Client           string
	Ok               bool
	Status           int64
	PromptTokens     int64
	CompletionTokens int64
	ReasoningTokens  int64
	Error            string
	UpstreamStatus   int64
	UpstreamMessage  string
}

func usageEventFactOf(r store.UsageEventRow) usageEventFact {
	return usageEventFact{
		UpstreamID:    r.UpstreamID,
		UpstreamModel: r.UpstreamModel,
		AgentModel:    r.AgentModel,
		Agent:         r.Agent,
		SessionID:     r.SessionID,
		// Older tests in this file predate the TS kind-label client口径 and
		// expect the upstream id; raw kind labels are pinned by the new
		// review-followup e2e test.
		Client:           r.Client,
		Ok:               r.Ok,
		Status:           int64(r.Status),
		PromptTokens:     int64(r.PromptTokens),
		CompletionTokens: int64(r.CompletionTokens),
		ReasoningTokens:  int64(r.ReasoningTokens),
		Error:            r.Error,
		UpstreamStatus:   int64(r.UpstreamStatus),
		UpstreamMessage:  r.UpstreamMessage,
	}
}

type aggUsageFact struct {
	ModelID          string
	Group            string
	UpstreamModel    string
	Requests         int64
	Succeeded        int64
	Failed           int64
	PromptTokens     int64
	CompletionTokens int64
}

func aggUsageFactsOf(rows []store.AggregateUsageRow) []aggUsageFact {
	out := make([]aggUsageFact, len(rows))
	for i, r := range rows {
		out[i] = aggUsageFact{
			ModelID:          r.ModelID,
			Group:            r.Group,
			UpstreamModel:    r.UpstreamModel,
			Requests:         int64(r.Requests),
			Succeeded:        int64(r.Succeeded),
			Failed:           int64(r.Failed),
			PromptTokens:     int64(r.PromptTokens),
			CompletionTokens: int64(r.CompletionTokens),
		}
	}
	return out
}

func usagePinListEvents(t *testing.T, st *store.Store) []store.UsageEventRow {
	t.Helper()
	evs, err := st.ListUsageEvents(context.Background(), "", "", 0, 0, 0)
	if err != nil {
		t.Fatalf("ListUsageEvents: %v", err)
	}
	return evs
}

func usagePinListAgg(t *testing.T, st *store.Store) []store.AggregateUsageRow {
	t.Helper()
	rows, err := st.ListAggregateUsage(context.Background())
	if err != nil {
		t.Fatalf("ListAggregateUsage: %v", err)
	}
	return rows
}

// ── A1+A2: 聚合发布模型成功请求（非流式）用量落库 + 同模型第二次累加 ──────────

func TestE2EUsageAggregatePublishedSuccess(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-model-a", "aggregate-ok", 13, 7)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})
	headers := map[string]string{
		"User-Agent":               "pi/1.0",
		pipeline.SessionHeaders[0]: "sess-usage-1",
	}

	// 第一次请求
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias"), headers)
	if status != http.StatusOK {
		t.Fatalf("POST alias = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "aggregate-ok") {
		t.Fatalf("reply = %s, want upstream content", body)
	}
	if n := len(up.Requests()); n != 1 {
		t.Fatalf("fake upstream got %d requests, want 1", n)
	} else if !strings.Contains(up.Requests()[0].Body, `"model":"up-model-a"`) {
		t.Fatalf("upstream body = %s, want rewritten upstream_model up-model-a", up.Requests()[0].Body)
	}

	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows after first request = %d, want 1", len(evs))
		}
		want := usageEventFact{
			UpstreamID:       "plat-a",
			UpstreamModel:    "up-model-a",
			AgentModel:       "alias",
			Agent:            "pi",
			SessionID:        "sess-usage-1",
			Client:           "API 开放平台",
			Ok:               true,
			Status:           200,
			PromptTokens:     13,
			CompletionTokens: 7,
		}
		if d := cmp.Diff(want, usageEventFactOf(evs[0])); d != "" {
			t.Errorf("usage_event row mismatch (-want +got):\n%s", d)
		}
		if evs[0].LatencyMs < 0 {
			t.Errorf("latency_ms = %d, want >= 0", evs[0].LatencyMs)
		}
		if evs[0].Ts <= 0 {
			t.Errorf("ts = %d, want > 0", evs[0].Ts)
		}
		aggs := usagePinListAgg(t, st)
		wantAgg := []aggUsageFact{{
			ModelID: "alias", Group: "plat-a", UpstreamModel: "up-model-a",
			Requests: 1, Succeeded: 1, Failed: 0,
			PromptTokens: 13, CompletionTokens: 7,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(aggs)); d != "" {
			t.Errorf("aggregate_usage after first request mismatch (-want +got):\n%s", d)
		}
		if len(aggs) == 1 && aggs[0].LastUsedAt.UnixMilli() <= 0 {
			t.Errorf("aggregate_usage last_used_at = %v, want non-zero", aggs[0].LastUsedAt)
		}
	})

	// 第二次成功请求：同一 (model_id,group,upstream_model) 行累加，usage_event 两行。
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias"), headers)
	if status != http.StatusOK {
		t.Fatalf("second POST alias = %d (%s), want 200", status, body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 2 {
			t.Fatalf("usage_event rows after second request = %d, want 2", len(evs))
		}
		for i, ev := range evs {
			if !ev.Ok || ev.AgentModel != "alias" || ev.UpstreamModel != "up-model-a" {
				t.Errorf("usage_event[%d] = %+v, want ok success for alias/up-model-a", i, ev)
			}
		}
		wantAgg := []aggUsageFact{{
			ModelID: "alias", Group: "plat-a", UpstreamModel: "up-model-a",
			Requests: 2, Succeeded: 2, Failed: 0,
			PromptTokens: 26, CompletionTokens: 14,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(usagePinListAgg(t, st))); d != "" {
			t.Errorf("aggregate_usage after second request mismatch (-want +got):\n%s", d)
		}
	})
}

// ── A3: 聚合发布模型上游失败（500，超长正文截断）＋ 失败不污染成功计数 ──────

func TestE2EUsageAggregateFailureRecorded(t *testing.T) {
	calls := 0
	longBody := `{"error":"boom-` + strings.Repeat("A", 600) + `"}`
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		calls++
		// the first client request burns all three attempts (first + 2 transient retries) on 500 before the upstream recovers
		if calls <= 3 {
			return &fakeupstream.Response{Status: 500, Body: longBody}
		}
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-model-a", "recovered", 5, 3)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias"), nil)
	if status < 400 {
		t.Fatalf("POST alias against 500 upstream = %d (%s), want error status", status, body)
	}

	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows after failed request = %d, want 1", len(evs))
		}
		ev := evs[0]
		if ev.Ok {
			t.Errorf("usage_event ok = true, want false for upstream 500")
		}
		if ev.Status != 500 {
			t.Errorf("usage_event status = %d, want 500 from upstream", ev.Status)
		}
		if ev.UpstreamStatus != 500 {
			t.Errorf("usage_event upstream_status = %d, want 500", ev.UpstreamStatus)
		}
		if ev.Error == "" {
			t.Errorf("usage_event error = empty, want non-empty failure text")
		}
		if !strings.HasPrefix(ev.UpstreamMessage, `{"error":"boom-`) {
			t.Errorf("usage_event upstream_message = %q, want upstream body prefix preserved", ev.UpstreamMessage)
		}
		if runes := []rune(ev.UpstreamMessage); len(runes) != 400 {
			t.Errorf("usage_event upstream_message length = %d runes, want truncated to 400", len(runes))
		}
		wantAgg := []aggUsageFact{{
			ModelID: "alias", Group: "plat-a", UpstreamModel: "up-model-a",
			Requests: 1, Succeeded: 0, Failed: 1,
			PromptTokens: 0, CompletionTokens: 0,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(usagePinListAgg(t, st))); d != "" {
			t.Errorf("aggregate_usage after failed request mismatch (-want +got):\n%s", d)
		}
	})

	// 失败之后再来一次成功：failed 仍为 1，succeeded 变 1（失败不污染成功计数）。
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("alias"), nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias after recovery = %d (%s), want 200", status, body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 2 {
			t.Fatalf("usage_event rows after recovery = %d, want 2", len(evs))
		}
		newest := evs[0] // ORDER BY id DESC
		want := usageEventFact{
			UpstreamID: "plat-a", UpstreamModel: "up-model-a", AgentModel: "alias",
			Agent: "Go-http-client", Client: "API 开放平台", Ok: true, Status: 200, PromptTokens: 5, CompletionTokens: 3,
		}
		if d := cmp.Diff(want, usageEventFactOf(newest)); d != "" {
			t.Errorf("recovered usage_event row mismatch (-want +got):\n%s", d)
		}
		wantAgg := []aggUsageFact{{
			ModelID: "alias", Group: "plat-a", UpstreamModel: "up-model-a",
			Requests: 2, Succeeded: 1, Failed: 1,
			PromptTokens: 5, CompletionTokens: 3,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(usagePinListAgg(t, st))); d != "" {
			t.Errorf("aggregate_usage after recovery mismatch (-want +got):\n%s", d)
		}
	})
}

// ── A4: 聚合目标 Unavailable（账号在冷却中 → 未发生上游请求）──────────────

func TestE2EUsageAggregateUnavailableTarget(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-cool", "never", 1, 1)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "coolplat", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "cool-alias", "Cool Alias", "single", []store.AggregateTargetRow{
			{Group: "coolplat", UpstreamModel: "up-cool", Weight: 10, Enabled: true},
		})
		// 账号凭据可用但在冷却中 → availability=stateCooling → 根目标带 Unavailable，
		// routing.Select 尝试该目标时命中 Unavailable 分支（无上游 round trip）。
		if err := st.SetCooldown(ctx, store.CooldownRow{
			ProviderID: "coolplat-acct",
			UntilMs:    time.Now().Add(10 * time.Minute).UnixMilli(),
			Reason:     "test cooling",
			UpdatedAt:  time.Now(),
		}); err != nil {
			t.Fatalf("seed cooldown: %v", err)
		}
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("cool-alias"), nil)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("POST cooling alias = %d (%s), want 503 from Unavailable target", status, body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("fake upstream got %d requests, want 0 for unavailable target", n)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows for unavailable target = %d, want 1", len(evs))
		}
		want := usageEventFact{
			UpstreamID: "coolplat", UpstreamModel: "up-cool", AgentModel: "cool-alias",
			Agent: "Go-http-client", Client: "API 开放平台", Ok: false, Status: 503, Error: "upstream account is cooling down",
		}
		if d := cmp.Diff(want, usageEventFactOf(evs[0])); d != "" {
			t.Errorf("usage_event row mismatch (-want +got):\n%s", d)
		}
		if evs[0].Error == "" {
			t.Errorf("usage_event error = empty, want unavailable classification text")
		}
		wantAgg := []aggUsageFact{{
			ModelID: "cool-alias", Group: "coolplat", UpstreamModel: "up-cool",
			Requests: 1, Succeeded: 0, Failed: 1,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(usagePinListAgg(t, st))); d != "" {
			t.Errorf("aggregate_usage for unavailable target mismatch (-want +got):\n%s", d)
		}
	})
}

// ── A5: 流式请求 usage 落库（OpenAI SSE + usage 帧）─────────────────────────

func TestE2EUsageStreamTokensRecorded(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"id":"chatcmpl-s","object":"chat.completion.chunk","model":"up-model-a","choices":[{"index":0,"delta":{"content":"stream-ok"},"finish_reason":null}]}`,
		``,
		`data: {"id":"chatcmpl-s","object":"chat.completion.chunk","model":"up-model-a","choices":[],"usage":{"prompt_tokens":21,"completion_tokens":9,"total_tokens":30}}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "text/event-stream"}, Body: sse}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "alias", "Alias One", "single", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, hdr, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
		map[string]any{"model": "alias", "stream": true, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias stream = %d (%s), want 200", status, body)
	}
	if ct := strings.ToLower(hdr.Get("Content-Type")); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if !strings.Contains(string(body), "stream-ok") {
		t.Fatalf("stream body = %s, want streamed content", body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows after stream = %d, want 1", len(evs))
		}
		want := usageEventFact{
			UpstreamID: "plat-a", UpstreamModel: "up-model-a", AgentModel: "alias",
			Agent: "Go-http-client", Client: "API 开放平台", Ok: true, Status: 200,
			PromptTokens: 21, CompletionTokens: 9,
		}
		if d := cmp.Diff(want, usageEventFactOf(evs[0])); d != "" {
			t.Errorf("stream usage_event row mismatch (-want +got):\n%s", d)
		}
		wantAgg := []aggUsageFact{{
			ModelID: "alias", Group: "plat-a", UpstreamModel: "up-model-a",
			Requests: 1, Succeeded: 1, Failed: 0,
			PromptTokens: 21, CompletionTokens: 9,
		}}
		if d := cmp.Diff(wantAgg, aggUsageFactsOf(usagePinListAgg(t, st))); d != "" {
			t.Errorf("stream aggregate_usage mismatch (-want +got):\n%s", d)
		}
	})
}

// ── A6: 非聚合普通平台请求落 usage_event，但 aggregate_usage 不新增行 ─────────

func TestE2ENonAggregatePlatformUsage(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("seed-model", "plain-ok", 11, 4)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-plain", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, nil)
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("seed-model"), nil)
	if status != http.StatusOK {
		t.Fatalf("POST seed-model = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "plain-ok") {
		t.Fatalf("reply = %s, want upstream content", body)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows for plain platform request = %d, want 1", len(evs))
		}
		want := usageEventFact{
			UpstreamID: "plat-plain", UpstreamModel: "seed-model", AgentModel: "seed-model",
			Agent: "Go-http-client", Client: "API 开放平台", Ok: true, Status: 200, PromptTokens: 11, CompletionTokens: 4,
		}
		if d := cmp.Diff(want, usageEventFactOf(evs[0])); d != "" {
			t.Errorf("plain platform usage_event row mismatch (-want +got):\n%s", d)
		}
		if evs[0].Client == "" {
			t.Errorf("plain platform usage_event client = empty, want attribution")
		}
		if aggs := usagePinListAgg(t, st); len(aggs) != 0 {
			t.Errorf("aggregate_usage rows for non-aggregate request = %d (%+v), want 0", len(aggs), aggs)
		}
	})
}

// ── A7: balance 无会话 400 预检不写 usage_event（TS 口径），上游 0 请求 ──────

func TestE2EUsageBalanceMissingSessionNoRow(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-model-a", "never", 1, 1)}
	})
	dataDir := t.TempDir()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "plat-a", baseURL: up.URL(), models: `{"items":["seed-model"]}`},
	}, func(ctx context.Context, st *store.Store) {
		e2eSaveAggregate(t, ctx, st, "bal", "Balanced Alias", "balance", []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model-a", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("bal"), nil)
	if status != http.StatusBadRequest {
		t.Fatalf("POST balance without session = %d (%s), want 400", status, body)
	}
	if !strings.Contains(string(body), "requires a session id") {
		t.Fatalf("400 body = %s, want session requirement message", body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("fake upstream got %d requests, want 0", n)
	}
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		if evs := usagePinListEvents(t, st); len(evs) != 0 {
			t.Errorf("usage_event rows after pre-check 400 = %d (%+v), want 0", len(evs), evs)
		}
		if aggs := usagePinListAgg(t, st); len(aggs) != 0 {
			t.Errorf("aggregate_usage rows after pre-check 400 = %d (%+v), want 0", len(aggs), aggs)
		}
	})
}

// ── B: expiry_first 平台 pin 优先选账号（真路由 + fake upstream + 真库 pin）──

func TestE2EExpiryFirstPinSelectsAccount(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: usageChatBody("up-pin", "pin-ok", 1, 1)}
	})
	dataDir := t.TempDir()
	seedGatewayStore(t, dataDir, func(ctx context.Context, st *store.Store) {
		now := time.Now()
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: "pinplat", Label: "pinplat", BaseURL: up.URL(), Kind: "openai",
			Models: `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed platform: %v", err)
		}
		if err := st.SetPlatformPolicy(ctx, "pinplat", "expiry_first"); err != nil {
			t.Fatalf("seed policy: %v", err)
		}
		// 权重故意 A(100) > B(10)：无 pin 时若按权重会选 A；按到期应选 B。
		for _, acct := range []struct {
			id, key string
			weight  int
		}{
			{"acct-a", usagePinKeyA, 100},
			{"acct-b", usagePinKeyB, 10},
		} {
			if err := st.UpsertProvider(ctx, store.ProviderRow{
				ID: acct.id, Platform: "pinplat", Alias: acct.id, Enabled: true, Weight: acct.weight,
				CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				t.Fatalf("seed provider %s: %v", acct.id, err)
			}
			if err := st.SetSecret(ctx, "key:provider:"+acct.id+":key", "api_key",
				fmt.Sprintf(`{"apiKey":%q}`, acct.key)); err != nil {
				t.Fatalf("seed credential %s: %v", acct.id, err)
			}
		}
		snap := func(expiresAt int64) string {
			return fmt.Sprintf(`{"state":"ok","balance":{"available":10,"availableCny":10,"currency":"CNY","lots":[{"expiresAt":%d}]}}`, expiresAt)
		}
		if err := st.SetCache(ctx, "quota:acct-a", snap(4102444800000)); err != nil { // 更晚到期
			t.Fatalf("seed quota a: %v", err)
		}
		if err := st.SetCache(ctx, "quota:acct-b", snap(1893456000000)); err != nil { // 更早到期
			t.Fatalf("seed quota b: %v", err)
		}
		e2eSaveAggregate(t, ctx, st, "pinalias", "Pin Alias", "single", []store.AggregateTargetRow{
			{Group: "pinplat", UpstreamModel: "up-pin", Weight: 10, Enabled: true},
		})
	})
	gw := e2eGateway(t, dataDir, map[string]string{})

	lastAuth := func() string {
		t.Helper()
		reqs := up.Requests()
		if len(reqs) == 0 {
			t.Fatalf("fake upstream got no requests")
		}
		last := reqs[len(reqs)-1]
		if !strings.Contains(last.Body, `"model":"up-pin"`) {
			t.Errorf("upstream body = %s, want rewritten upstream_model up-pin", last.Body)
		}
		return e2eHeader(last.Headers, "Authorization")
	}

	// B1: 未设 pin → 按最早到期选 B（即使 A 权重更高）。
	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("pinalias"), nil)
	if status != http.StatusOK {
		t.Fatalf("no-pin request = %d (%s), want 200", status, body)
	}
	if auth := lastAuth(); !strings.Contains(auth, usagePinKeyB) {
		t.Errorf("no-pin upstream Authorization does not carry account B key (expiry_first should pick earliest-expiring B); got %q", auth)
	}

	// B2: pin 指向 A（到期更晚）→ 请求落到 A，上游鉴权属于 A。
	usagePinWrite(t, dataDir, func(ctx context.Context, st *store.Store) {
		if err := st.SetPin(ctx, "pinplat", "acct-a"); err != nil {
			t.Fatalf("SetPin: %v", err)
		}
	})
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("pinalias"), nil)
	if status != http.StatusOK {
		t.Fatalf("pinned-to-A request = %d (%s), want 200", status, body)
	}
	if auth := lastAuth(); !strings.Contains(auth, usagePinKeyA) {
		t.Errorf("pinned-to-A upstream Authorization does not carry account A key; got %q", auth)
	}

	// B3a: 删除 pin → 回落按最早到期选 B。
	usagePinWrite(t, dataDir, func(ctx context.Context, st *store.Store) {
		if err := st.DeletePin(ctx, "pinplat"); err != nil {
			t.Fatalf("DeletePin: %v", err)
		}
	})
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("pinalias"), nil)
	if status != http.StatusOK {
		t.Fatalf("after DeletePin request = %d (%s), want 200", status, body)
	}
	if auth := lastAuth(); !strings.Contains(auth, usagePinKeyB) {
		t.Errorf("after DeletePin upstream Authorization does not carry account B key; got %q", auth)
	}

	// B3b: pin 指向不存在账号 → 忽略 pin，回落按最早到期选 B。
	usagePinWrite(t, dataDir, func(ctx context.Context, st *store.Store) {
		if err := st.SetPin(ctx, "pinplat", "ghost-account"); err != nil {
			t.Fatalf("SetPin ghost: %v", err)
		}
	})
	status, _, body = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", usageChatReq("pinalias"), nil)
	if status != http.StatusOK {
		t.Fatalf("pinned-to-ghost request = %d (%s), want 200", status, body)
	}
	if auth := lastAuth(); !strings.Contains(auth, usagePinKeyB) {
		t.Errorf("pinned-to-ghost upstream Authorization does not carry account B key; got %q", auth)
	}
	if n := len(up.Requests()); n != 4 {
		t.Errorf("fake upstream requests = %d, want 4 (one per scenario)", n)
	}
}

// keep testharness import referenced if helpers are trimmed later
var _ = testharness.ErrBinaryNotReady
