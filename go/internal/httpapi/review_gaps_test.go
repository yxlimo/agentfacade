package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/ir"
	"agentfacade/internal/kinds"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/upstreamfailures"
)

// ── 共享 kind registry 一致性 ──────────────────────────────────────────────
//
// 三处（admin catalogKindRegistered / pipeline kindRegistered / httpapi
// platformModelCountFallback）现在都从 internal/kinds 读同一张表。本用例
// 钉住共享表本身，并验证 httpapi 的 fallback 计数对表内每个 kind 都一致：
// 新增 TS simulated / open-platform kind 时只改 kinds 包就不会再漂移。

func TestPlatformModelCountFallbackMatchesKindRegistry(t *testing.T) {
	for _, k := range kinds.All() {
		plat := store.PlatformRow{ID: "p", Kind: k, Models: `{"items":["a","b"]}`}
		if got := platformModelCountFallback(plat, []string{"c"}); got != 3 {
			t.Fatalf("kind %q fallback models = %d, want 3 (2 stored + 1 declared)", k, got)
		}
		// Mixed-case / padded kind canonicalizes the same way.
		plat.Kind = "  " + strings.ToUpper(k) + " "
		if got := platformModelCountFallback(plat, nil); got != 2 {
			t.Fatalf("kind %q (uppercase) fallback models = %d, want 2", k, got)
		}
	}
	// Unknown and empty kinds stay unrecognized with zero models.
	if got := platformModelCountFallback(store.PlatformRow{Kind: "not-a-kind", Models: `{"items":["a"]}`}, nil); got != 0 {
		t.Fatalf("unknown kind fallback models = %d, want 0", got)
	}
	if got := platformModelCountFallback(store.PlatformRow{Kind: "", Models: `{"items":["a"]}`}, nil); got != 0 {
		t.Fatalf("empty kind fallback models = %d, want 0", got)
	}
}

func TestKindRegistryInvariants(t *testing.T) {
	// TS kindOf exact lookup: the seven kinds registered by TS platform
	// modules (openai/anthropic/responses/minimax/qoder/workbuddy/zcode).
	wantRegistered := []string{"openai", "anthropic", "responses", "minimax", "qoder", "workbuddy", "zcode"}
	all := kinds.All()
	if len(all) != len(wantRegistered) {
		t.Fatalf("kinds.All() = %v, want the 7 TS registered kinds %v", all, wantRegistered)
	}
	seen := map[string]bool{}
	for _, k := range all {
		if seen[k] {
			t.Fatalf("kind %q listed twice in kinds.All()", k)
		}
		seen[k] = true
		if !kinds.IsRegistered(k) {
			t.Fatalf("kind %q in All() but IsRegistered false", k)
		}
	}
	for _, k := range wantRegistered {
		if !seen[k] {
			t.Fatalf("expected kind %q missing from registry", k)
		}
	}
	// TS kindOf is an exact registry lookup: no trim/lowercase, empty is null.
	if kinds.IsRegistered("") || kinds.IsRegistered("OpenAI") || kinds.IsRegistered(" qoder ") {
		t.Fatalf("IsRegistered must mirror TS kindOf exact lookup")
	}
	// Go legacy compatibility: empty kind still canonicalises to openai for
	// dialect/default behavior, and Go-known legacy gemini/vendor rows stay
	// usable through IsKnown (never via IsRegistered).
	if !kinds.IsKnown("") || kinds.Dialect("") != "openai" {
		t.Fatalf("empty kind compatibility: IsKnown=%v Dialect=%q, want true/openai", kinds.IsKnown(""), kinds.Dialect(""))
	}
	for _, k := range []string{"gemini", "sensenova", "intern-ai", "tokenrhythm", "qiniu", "xinghuo"} {
		if kinds.IsRegistered(k) {
			t.Fatalf("legacy Go kind %q must not satisfy TS kindOf/IsRegistered", k)
		}
		if !kinds.IsKnown(k) {
			t.Fatalf("legacy Go kind %q should stay accepted by IsKnown", k)
		}
	}
	// TS openPlatform=true for the three compatible-platform dialect kinds.
	for _, k := range []string{"openai", "anthropic", "responses"} {
		if !kinds.IsOpenPlatform(k) {
			t.Fatalf("kind %q must be openPlatform", k)
		}
	}
	for _, k := range []string{"minimax", "qoder", "workbuddy", "zcode", "qiniu"} {
		if kinds.IsOpenPlatform(k) {
			t.Fatalf("kind %q must not be openPlatform", k)
		}
	}
	if kinds.IsRegistered("bogus") {
		t.Fatalf("bogus kind must not be registered")
	}
}

// ── 流式响应 model 别名回写 ────────────────────────────────────────────────

func newAggregateGatewayDialect(t *testing.T, st *store.Store, base string, d dialect.Dialect) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: d}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

const responsesSSEUpstream = "" +
	"event: response.created\n" +
	`data: {"type":"response.created","response":{"id":"resp_1","object":"response","model":"up-model-x","status":"in_progress","output":[]}}` + "\n\n" +
	"event: response.output_item.added\n" +
	`data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}` + "\n\n" +
	"event: response.content_part.added\n" +
	`data: {"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}` + "\n\n" +
	"event: response.output_text.delta\n" +
	`data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hi"}` + "\n\n" +
	"event: response.output_text.done\n" +
	`data: {"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"hi"}` + "\n\n" +
	"event: response.content_part.done\n" +
	`data: {"type":"response.content_part.done","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hi"}}` + "\n\n" +
	"event: response.output_item.done\n" +
	`data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}}` + "\n\n" +
	"event: response.completed\n" +
	`data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"up-model-x","status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}` + "\n\n"

const anthropicSSEUpstream = "" +
	"event: message_start\n" +
	`data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"up-model-x","content":[],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}` + "\n\n" +
	"event: content_block_start\n" +
	`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}` + "\n\n" +
	"event: content_block_delta\n" +
	`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}` + "\n\n" +
	"event: content_block_stop\n" +
	`data: {"type":"content_block_stop","index":0}` + "\n\n" +
	"event: message_delta\n" +
	`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}` + "\n\n" +
	"event: message_stop\n" +
	`data: {"type":"message_stop"}` + "\n\n"

func streamAliasFake(t *testing.T, sse string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "text/event-stream"},
			Body:    sse,
		}
	})
}

func seedAliasModel(t *testing.T, st *store.Store, platformID, upstreamModel string) {
	t.Helper()
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-x", DisplayName: "Alias X", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: platformID, UpstreamModel: upstreamModel, Weight: 10, Enabled: true},
		},
	})
}

func TestAggregateStreamModelAliasRewriteResponses(t *testing.T) {
	up := streamAliasFake(t, responsesSSEUpstream)
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-r", up.URL(), 10)
	seedAliasModel(t, st, "plat-r", "up-model-x")
	gw := newAggregateGatewayDialect(t, st, up.URL(), dialect.DialectResponses)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"alias-x","input":"hi","stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /v1/responses stream alias = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if !strings.Contains(reqs[0].Body, `"up-model-x"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model-x", reqs[0].Body)
	}
	if !strings.Contains(string(body), `"alias-x"`) {
		t.Fatalf("client SSE lacks published alias: %q", body)
	}
	if strings.Contains(string(body), "up-model-x") {
		t.Fatalf("client SSE leaked upstream_model: %q", body)
	}
}

func TestAggregateStreamModelAliasRewriteAnthropic(t *testing.T) {
	up := streamAliasFake(t, anthropicSSEUpstream)
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	seedAliasModel(t, st, "plat-a", "up-model-x")
	gw := newAggregateGatewayDialect(t, st, up.URL(), dialect.DialectAnthropic)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/anthropic/v1/messages",
		`{"model":"alias-x","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /anthropic/v1/messages stream alias = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	if !strings.Contains(reqs[0].Body, `"up-model-x"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model-x", reqs[0].Body)
	}
	if !strings.Contains(string(body), `"alias-x"`) {
		t.Fatalf("client SSE lacks published alias: %q", body)
	}
	if strings.Contains(string(body), "up-model-x") {
		t.Fatalf("client SSE leaked upstream_model: %q", body)
	}
}

// 非法聚合策略：HTTP 级 500，且上游零请求。
func TestAggregateInvalidStrategyHTTP500(t *testing.T) {
	up := aggChatFake(t, "never")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-s", up.URL(), 10)
	now := time.Now()
	if err := st.SaveAggregateModel(t.Context(), store.AggregateModelRow{
		ID: "alias-bad", DisplayName: "Bad", Enabled: true, Strategy: "not-a-strategy",
		CreatedAt: now, UpdatedAt: now,
		Targets: []store.AggregateTargetRow{
			{Group: "plat-s", UpstreamModel: "up-model-s", Weight: 10, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
	gw := newAggregateGateway(t, st, up.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-bad","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusInternalServerError {
		t.Fatalf("invalid strategy status = %d (%s), want 500", status, body)
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests, want 0 for invalid strategy", n)
	}
}

// ── review follow-up unit pins ──────────────────────────────────────────────

func TestTokenTotalsCacheAccounting(t *testing.T) {
	// OpenAI/Responses/Gemini prompt/input totals already INCLUDE the cached
	// subset: do not add CacheRead/CacheWrite on top.
	openai := []ir.Event{{Kind: ir.KUsage, Usage: ir.Usage{Input: 100, CacheRead: 40, CacheWrite: 5, Output: 7}}}
	if got := tokensOfEvents(openai); got.Prompt != 100 || got.Completion != 7 {
		t.Fatalf("openai tokens = %+v, want prompt=100 completion=7 (cached subset not added)", got)
	}
	if got := tokensOfEventsFor(openai, true); got.Prompt != 145 {
		t.Fatalf("anthropic-reading tokens = %+v, want prompt=145", got)
	}
	// Anthropic input_tokens EXCLUDES cache_read/cache_creation: both are added.
	anth := []ir.Event{{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, CacheRead: 5, CacheWrite: 2, Output: 3}}}
	if got := tokensOfEventsFor(anth, true); got.Prompt != 17 || got.Completion != 3 {
		t.Fatalf("anthropic tokens = %+v, want prompt=17 completion=3", got)
	}
	if got := tokensOfEventsFor(anth, false); got.Prompt != 10 {
		t.Fatalf("non-anthropic reading = %+v, want prompt=10", got)
	}
}

func TestPluginForwardFailureBridge(t *testing.T) {
	queued := []ir.Event{{Kind: ir.KError, Code: "queued", Status: 429, Text: "模型排队中"}}
	err := pluginForwardFailure(429, queued)
	if err == nil {
		t.Fatal("queued plugin forward must produce a failure error")
	}
	if !pipeline.IsQueuedFailure(err) {
		t.Fatalf("queued plugin failure not recognized as queued: %v", err)
	}
	if got := usageStatusOf(err); got != 429 {
		t.Fatalf("queued status = %d, want 429", got)
	}
	if got := outcomeKindOf(err); got != "queued" {
		t.Fatalf("queued outcome kind = %q, want queued", got)
	}
	if err := pluginForwardFailure(403, []ir.Event{{Kind: ir.KError, Code: "permission_error", Status: 403, Text: "denied"}}); err == nil || pipeline.IsQueuedFailure(err) || usageStatusOf(err) != 403 {
		t.Fatalf("403 plugin failure = %v (status %d), want failure at 403", err, usageStatusOf(err))
	}
	if err := pluginForwardFailure(200, []ir.Event{{Kind: ir.KText, Text: "ok"}}); err != nil {
		t.Fatalf("successful plugin forward = %v, want nil", err)
	}
	if err := pluginForwardFailure(500, nil); err == nil || usageStatusOf(err) != 500 {
		t.Fatalf("500 plugin forward = %v (status %d), want failure at 500", err, usageStatusOf(err))
	}
	// KError Status=200 business envelope is a failure: attempt status is
	// normalized to 502 while the upstream fact (200) is preserved for usage.
	envErr := pluginForwardFailure(200, []ir.Event{{Kind: ir.KError, Code: "11128", Status: 200, Text: "upstream rejected the request"}})
	var pfe *pluginForwardError
	if envErr == nil || usageStatusOf(envErr) != 502 || !errors.As(envErr, &pfe) || pfe.upstreamStatus != 200 || pfe.upstreamMessage != "upstream rejected the request" {
		t.Fatalf("200-envelope plugin failure = %v (status %d, pfe %+v), want failure 502 with upstream fact 200/message", envErr, usageStatusOf(envErr), pfe)
	}
	// A legal KError status wins over the transport status; a non-2xx
	// transport status never overrides a more accurate plugin status.
	if got := usageStatusOf(pluginForwardFailure(200, []ir.Event{{Kind: ir.KError, Code: "rate_limit_error", Status: 429, Text: "too many"}})); got != 429 {
		t.Fatalf("KError 429 over transport 200 = %d, want 429", got)
	}
	if got := usageStatusOf(pluginForwardFailure(500, []ir.Event{{Kind: ir.KError, Code: "no_balance", Status: 402, Text: "no credits"}})); got != 402 {
		t.Fatalf("KError 402 over transport 500 = %d, want 402", got)
	}
	// KError status missing (<=0) falls back to the transport status.
	if got := usageStatusOf(pluginForwardFailure(403, []ir.Event{{Kind: ir.KError, Code: "permission_error", Text: "denied"}})); got != 403 {
		t.Fatalf("KError without status + transport 403 = %d, want 403", got)
	}
}

type captureUsage struct {
	mu   sync.Mutex
	rows []store.UsageRow
	aggs []store.AggregateUsageEntry
}

func (c *captureUsage) RecordUsage(ctx context.Context, u store.UsageRow) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rows = append(c.rows, u)
	return nil
}

func (c *captureUsage) RecordAggregateUsage(ctx context.Context, e store.AggregateUsageEntry) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.aggs = append(c.aggs, e)
	return nil
}

func TestUsageRecordsCachedInputTokens(t *testing.T) {
	rec := &captureUsage{}
	s := &Server{Usage: rec}
	tokens := tokensOfEvents([]ir.Event{{Kind: ir.KUsage, Usage: ir.Usage{Input: 100, CacheRead: 80, CacheWrite: 20, Output: 5}}})
	s.recordAttempt(context.Background(), usageMeta{RequestedModel: "m"},
		pipeline.Target{PlatformID: "p", Dialect: dialect.DialectChat}, time.Now(), 200, nil, tokens)
	if len(rec.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(rec.rows))
	}
	row := rec.rows[0]
	if row.Input != 100 || row.CachedTokens != 80 {
		t.Fatalf("usage input/cached = %d/%d, want 100/80 (cached is a subset of prompt)", row.Input, row.CachedTokens)
	}
	openaiStream := tokenTotals{anthropic: false}
	for _, u := range []ir.Usage{
		{Input: 20, CacheRead: 12},
		{Input: 30, CacheRead: 18, Output: 4},
	} {
		openaiStream.observe(ir.Event{Kind: ir.KUsage, Usage: u})
	}
	if openaiStream.Prompt != 30 || openaiStream.Cached != 18 || openaiStream.Completion != 4 {
		t.Fatalf("OpenAI cumulative stream totals = %+v, want prompt 30, cached 18, completion 4", openaiStream)
	}
	// Anthropic input_tokens excludes cache reads/writes; cache totals must not be added twice.
	anthropicStream := tokensOfEventsFor([]ir.Event{
		{Kind: ir.KUsage, Usage: ir.Usage{Input: 20, CacheRead: 12, CacheWrite: 8}},
		{Kind: ir.KUsage, Usage: ir.Usage{Input: 20, CacheRead: 15, CacheWrite: 8, Output: 4}},
	}, true)
	if anthropicStream.Prompt != 43 || anthropicStream.Cached != 15 || anthropicStream.Completion != 4 {
		t.Fatalf("Anthropic cumulative stream totals = %+v, want prompt 43, cached 15, completion 4", anthropicStream)
	}
}

func TestUsageEventClientLabelAndUpstreamModel(t *testing.T) {
	for kind, want := range map[string]string{
		"openai": "开放平台（OpenAI 兼容）", "anthropic": "Anthropic 兼容", "responses": "Responses 兼容",
		"minimax": "MiniMax Code", "qoder": "Qoder", "workbuddy": "WorkBuddy", "zcode": "ZCode",
	} {
		if got, ok := kinds.Label(kind); !ok || got != want {
			t.Fatalf("kinds.Label(%q) = %q/%v, want %q/true", kind, got, ok, want)
		}
	}
	if _, ok := kinds.Label("qiniu"); ok {
		t.Fatal("legacy vendor kind must not have a TS kind label")
	}

	rec := &captureUsage{}
	s := &Server{Usage: rec}
	ctx := context.Background()
	s.recordAttempt(ctx, usageMeta{Agent: "pi", RequestedModel: "plat-prefix/model-x"},
		pipeline.Target{PlatformID: "plat-prefix", PlatformKind: "openai", Dialect: dialect.DialectChat},
		time.Now(), 200, nil, tokenTotals{})
	if len(rec.rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rec.rows))
	}
	row := rec.rows[0]
	if row.Client != "开放平台（OpenAI 兼容）" {
		t.Fatalf("client = %q, want kind label openai", row.Client)
	}
	if row.ProviderID != "plat-prefix" || row.Model != "model-x" {
		t.Fatalf("provider/model = %q/%q, want plat-prefix/model-x (prefix stripped)", row.ProviderID, row.Model)
	}

	// Aggregate unavailable target: failure row + aggregate_usage failed, client label from kind.
	rec2 := &captureUsage{}
	s2 := &Server{Usage: rec2}
	me := &pipeline.ModelError{Status: 402, Type: "usage_limit_error", Message: "upstream plat-g is out of credits"}
	s2.recordAttempt(ctx, usageMeta{RequestedModel: "alias"},
		pipeline.Target{Group: "plat-g", UpstreamModel: "up-m", PlatformKind: "anthropic", Label: "alias"},
		time.Now(), 402, me, tokenTotals{})
	if len(rec2.rows) != 1 || len(rec2.aggs) != 1 {
		t.Fatalf("rows/aggs = %d/%d, want 1/1", len(rec2.rows), len(rec2.aggs))
	}
	if rec2.rows[0].Client != "Anthropic 兼容" || rec2.rows[0].Ok || rec2.rows[0].Status != 402 {
		t.Fatalf("aggregate failure row = %+v, want client Anthropic 兼容 / ok=false / 402", rec2.rows[0])
	}
	if rec2.aggs[0].Ok || rec2.aggs[0].Group != "plat-g" || rec2.aggs[0].UpstreamModel != "up-m" {
		t.Fatalf("aggregate_usage = %+v, want failed plat-g/up-m", rec2.aggs[0])
	}

	// Static no-routing path: upstream_id is a stable static identifier, not BaseURL.
	rec3 := &captureUsage{}
	s3 := &Server{Usage: rec3}
	s3.recordAttempt(ctx, usageMeta{RequestedModel: "m"},
		pipeline.Target{BaseURL: "http://127.0.0.1:54321", Dialect: dialect.DialectChat},
		time.Now(), 200, nil, tokenTotals{})
	if len(rec3.rows) != 1 || rec3.rows[0].ProviderID != "static:chat" {
		t.Fatalf("static provider id = %q, want static:chat (never the base URL)", rec3.rows[0].ProviderID)
	}
	if rec3.rows[0].Client != "static:chat" {
		t.Fatalf("static client = %q, want static:chat fallback", rec3.rows[0].Client)
	}
}

// TestPluginForwardQueuedHealthAndUsage drives a synthetic plugin forward
// hook (temp dir, arbitrary id) that emits a queued KError while its config
// flag is set and a normal text reply afterwards: the queued answer becomes
// a failed usage row + /health queued outcome, and a success breaks it.
func TestPluginForwardQueuedHealthAndUsage(t *testing.T) {
	upstreamfailures.Reset()
	t.Cleanup(upstreamfailures.Reset)

	var queued atomic.Bool
	queued.Store(true)
	const pluginJS = `export const manifest = { id: "qplug", api: "^1", kind: "openai", label: "Queued Plug", login: "key" };
export async function forward(req, emit) {
  const isQueued = await host.config.get("SYNTH_QUEUED");
  if (isQueued === true) {
    emit({ Kind: 12, Text: "模型排队中，请稍后重试", Code: "queued", Status: 429 });
    return { status: 429 };
  }
  emit({ Kind: 1, Text: "qd-ok" });
  emit({ Kind: 10, Stop: "stop" });
  return { status: 200 };
}
`
	dir := t.TempDir()
	pdir := filepath.Join(dir, "qplug")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(pluginJS), 0o644); err != nil {
		t.Fatal(err)
	}
	host := pluginrt.NewHost([]string{dir}, pluginrt.HostOptions{
		AllowInternal: true,
		ConfigGet: func(ctx context.Context, pluginID, key string) (json.RawMessage, error) {
			if key == "SYNTH_QUEUED" {
				if queued.Load() {
					return json.RawMessage("true"), nil
				}
				return json.RawMessage("false"), nil
			}
			return nil, nil
		},
	})
	ctx := context.Background()
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan plugin: %v", err)
	}
	if !host.HasHook("qplug", "forward") {
		t.Fatal("plugin must export forward")
	}

	st, hctx := newHealthFixStore(t)
	seedHealthFix(t, st, hctx, "qplat", "openai", "qacct", true, `{"items":["seed-model"]}`)
	if err := st.SetSecret(hctx, "key:provider:qacct:key", "api_key",
		`{"apiKey":"sk-test-not-real-0123456789"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("set key secret: %v", err)
	}
	usage := &captureUsage{}
	s := &Server{
		Pipe:                &pipeline.Pipe{Host: host},
		Upstream:            pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:             replyPluginCatalog("qplug", "qplat"),
		Store:               st,
		Admin:               healthFixAdmin(st),
		Usage:               usage,
		HealthCacheMaxAgeMs: 300000,
	}
	gw := httptest.NewServer(s.Handler())
	defer gw.Close()

	const reqBody = `{"model":"seed-model","messages":[{"role":"user","content":"hi"}]}`
	post := func() (int, string) {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", reqBody, nil)
		return status, string(body)
	}
	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "ready" {
		t.Fatalf("baseline state = %q, want ready", state)
	}
	status, body := post()
	if status != http.StatusTooManyRequests || !strings.Contains(body, "排队") {
		t.Fatalf("queued request = %d (%s), want 429 failure with queue text", status, body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows after first queued request = %d, want 1", len(usage.rows))
	}
	first := usage.rows[0]
	if first.Ok || first.Status != 429 || first.UpstreamStatus != 429 || first.Error == "" {
		t.Fatalf("first queued usage row = %+v, want failed status 429/upstream 429/error", first)
	}
	status, body = post()
	if status != http.StatusTooManyRequests || !strings.Contains(body, "排队") {
		t.Fatalf("second queued request = %d (%s), want 429 queue reply", status, body)
	}
	if len(usage.rows) != 2 {
		t.Fatalf("usage rows = %d, want 2", len(usage.rows))
	}
	last := usage.rows[len(usage.rows)-1]
	if last.Ok || last.Status != 429 || last.UpstreamStatus != 429 || last.Error == "" {
		t.Fatalf("queued usage row = %+v, want failed status 429/upstream 429/error", last)
	}
	if last.Client != "开放平台（OpenAI 兼容）" || last.ProviderID != "qplat" || last.Model != "seed-model" {
		t.Fatalf("queued usage attribution = client %q provider %q model %q, want openai/qplat/seed-model", last.Client, last.ProviderID, last.Model)
	}
	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "queued" {
		t.Fatalf("state after two queued requests = %q, want queued", state)
	}
	queued.Store(false)
	status, body = post()
	if status != http.StatusOK || !strings.Contains(body, "qd-ok") {
		t.Fatalf("successful request = %d (%s), want 200 with qd-ok", status, body)
	}
	last = usage.rows[len(usage.rows)-1]
	if !last.Ok || last.Status != 200 {
		t.Fatalf("success usage row = %+v, want ok/200", last)
	}
	if state, _, _ := healthStateOf(t, gw.URL, "qplat"); state != "ready" {
		t.Fatalf("state after success = %q, want ready", state)
	}
}
