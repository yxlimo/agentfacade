package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ── aggregate_model 闭环（§5 发布模型：别名 → 目标平台，改写 upstream_model） ──

type aggCatalogAdapter struct {
	svc interface {
		ListAggregateCatalog(context.Context) []admin.AggregateCatalogEntry
	}
}

func (a aggCatalogAdapter) ListAggregateCatalog(ctx context.Context) []AggregateCatalogEntry {
	raw := a.svc.ListAggregateCatalog(ctx)
	out := make([]AggregateCatalogEntry, 0, len(raw))
	for _, e := range raw {
		out = append(out, AggregateCatalogEntry{
			ID: e.ID, Display: e.Display, OwnedBy: e.OwnedBy, Created: e.Created,
			Reasoning: e.Reasoning, ToolCall: e.ToolCall,
			ContextWindow: e.ContextWindow, MaxOutputTokens: e.MaxOutputTokens,
			Efforts: e.Efforts, ModalitiesIn: e.ModalitiesIn, ModalitiesOut: e.ModalitiesOut, Cost: e.Cost,
		})
	}
	return out
}

func openAggStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st
}

func seedAggPlatform(t *testing.T, st *store.Store, id, baseURL string, weight int) {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: baseURL, Kind: "openai",
		Models:    `{"items":["seed-model"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: id + "-acct", Platform: id, Enabled: true, Weight: weight,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:"+id+"-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
		t.Fatalf("seed secret: %v", err)
	}
}

func saveAggModel(t *testing.T, st *store.Store, m store.AggregateModelRow) {
	t.Helper()
	now := time.Now()
	m.CreatedAt, m.UpdatedAt = now, now
	if err := st.SaveAggregateModel(context.Background(), m); err != nil {
		t.Fatalf("save aggregate model: %v", err)
	}
}

func aggChatFake(t *testing.T, reply string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: `{"id":"c1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"` + reply + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
}

func newAggregateGateway(t *testing.T, st *store.Store, base string) *httptest.Server {
	return newAggregateGatewayWithHooks(t, st, base, nil)
}

func newAggregateGatewayWithHooks(t *testing.T, st *store.Store, base string, hooks pipeline.PluginHookChecker) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st, Hooks: hooks}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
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

func int64p(v int64) *int64 { return &v }

// 别名 → 目标平台假上游；上游收到改写后的 upstream_model；single 只打权重最高目标。
func TestAggregateAliasRewritesUpstreamModelToHeaviestTarget(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	upB := aggChatFake(t, "b-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-b", upB.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 5, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST alias = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "a-ok") {
		t.Fatalf("reply = %s, want heaviest target's text", body)
	}
	if n := len(upA.Requests()); n != 1 {
		t.Fatalf("plat-a upstream got %d requests, want 1", n)
	}
	if n := len(upB.Requests()); n != 0 {
		t.Fatalf("plat-b upstream got %d requests, want 0 (single: heaviest only)", n)
	}
	got := upA.Requests()[0].Body
	if !strings.Contains(got, `"model":"upstream-model-a"`) {
		t.Fatalf("upstream body = %s, want rewritten upstream_model upstream-model-a", got)
	}
	if strings.Contains(got, `"model":"alias"`) {
		t.Fatalf("upstream body = %s, still carries the published alias", got)
	}
}

// 未知模型 404 且假上游零请求（发布目录存在时绝不兜底到上游）。
func TestAggregateUnknownModel404ZeroUpstream(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"ghost","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusNotFound {
		t.Fatalf("POST unknown model = %d (%s), want 404", status, body)
	}
	if !strings.Contains(string(body), "unknown model") || !strings.Contains(string(body), "ghost") {
		t.Fatalf("404 body = %s, want model-not-found error", body)
	}
	if n := len(upA.Requests()); n != 0 {
		t.Fatalf("fake upstream got %d requests, want 0 for unknown model", n)
	}
}

// /v1/models 根路由列发布别名（OpenAI/Anthropic 两种形状）；未知 dialect 400。
func TestAggregateModelsRootRouteListingAndDialects(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		ContextWindow: int64p(64000),
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, _, body := doReq(t, http.MethodGet, gw.URL+"/v1/models", "", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/models = %d (%s), want 200", status, body)
	}
	var openai struct {
		Object string           `json:"object"`
		Data   []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(body, &openai); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	if openai.Object != "list" || len(openai.Data) != 1 {
		t.Fatalf("openai listing = %s, want one published entry", body)
	}
	if openai.Data[0]["id"] != "alias" || openai.Data[0]["name"] != "Alias One" || openai.Data[0]["owned_by"] != "plat-a" {
		t.Fatalf("entry = %v, want alias/Alias One/plat-a", openai.Data[0])
	}
	if openai.Data[0]["object"] != "model" {
		t.Fatalf("object = %v, want model", openai.Data[0]["object"])
	}

	status, _, body = doReq(t, http.MethodGet, gw.URL+"/v1/models?dialect=anthropic", "", nil)
	if status != http.StatusOK {
		t.Fatalf("GET anthropic models = %d (%s), want 200", status, body)
	}
	var anth struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(body, &anth); err != nil {
		t.Fatalf("anthropic body not JSON: %v (%s)", err, body)
	}
	if len(anth.Data) != 1 || anth.Data[0]["id"] != "alias" || anth.Data[0]["type"] != "model" {
		t.Fatalf("anthropic listing = %s, want alias in anthropic shape", body)
	}
	if anth.Data[0]["display_name"] != "Alias One" {
		t.Fatalf("anthropic display_name = %v, want Alias One", anth.Data[0]["display_name"])
	}

	status, _, body = doReq(t, http.MethodGet, gw.URL+"/v1/models?dialect=responses", "", nil)
	if status != http.StatusOK || !strings.Contains(string(body), `"id":"alias"`) {
		t.Fatalf("responses dialect = %d (%s), want openai-shaped listing with alias", status, body)
	}

	status, _, body = doReq(t, http.MethodGet, gw.URL+"/v1/models?dialect=bogus", "", nil)
	if status != http.StatusBadRequest {
		t.Fatalf("unknown dialect = %d (%s), want 400", status, body)
	}
	if !strings.Contains(string(body), "unknown dialect") {
		t.Fatalf("400 body = %s, want unknown-dialect message", body)
	}
}

// balance 无会话 → 400（上游零请求）；带会话头 → 200（rendezvous 命中一个目标）。
func TestAggregateBalanceRequiresSessionAndRoutesWithOne(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	upB := aggChatFake(t, "b-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-b", upB.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "balance",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 5, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadRequest {
		t.Fatalf("balance without session = %d (%s), want 400", status, body)
	}
	if !strings.Contains(string(body), "model alias requires a session id") {
		t.Fatalf("400 body = %s, want balance session requirement message", body)
	}
	if n := len(upA.Requests()) + len(upB.Requests()); n != 0 {
		t.Fatalf("upstreams got %d requests without a session, want 0", n)
	}

	sessionHeader := pipeline.SessionHeaders[0]
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`,
		map[string]string{sessionHeader: "sess-1"})
	if status != http.StatusOK {
		t.Fatalf("balance with session = %d (%s), want 200", status, body)
	}
	reqsA, reqsB := upA.Requests(), upB.Requests()
	if total := len(reqsA) + len(reqsB); total != 1 {
		t.Fatalf("upstreams got %d requests with session, want exactly 1", total)
	}
	got := ""
	if len(reqsA) == 1 {
		got = reqsA[0].Body
	} else {
		got = reqsB[0].Body
	}
	if strings.Contains(got, `"model":"alias"`) || !strings.Contains(got, "upstream-model-") {
		t.Fatalf("upstream body = %s, want rewritten upstream_model", got)
	}
}

// fallback 策略：首目标 500 → 降级到下一权重目标，上游收到该目标的 upstream_model。
func TestAggregateFallbackDegradesToNextWeightTarget(t *testing.T) {
	broken := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 500, Body: `{"error":"boom"}`}
	})
	healthy := aggChatFake(t, "b-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", broken.URL(), 10)
	seedAggPlatform(t, st, "plat-b", healthy.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "upstream-model-b", Weight: 5, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, broken.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("fallback = %d (%s), want 200 from the next target", status, body)
	}
	if !strings.Contains(string(body), "b-ok") {
		t.Fatalf("reply = %s, want second target's text", body)
	}
	if n := len(broken.Requests()); n != 3 {
		t.Fatalf("broken upstream got %d requests, want 3 attempts (first + 2 transient retries before degrade)", n)
	}
	if n := len(healthy.Requests()); n != 1 {
		t.Fatalf("healthy upstream got %d requests, want 1", n)
	}
	if got := healthy.Requests()[0].Body; !strings.Contains(got, `"model":"upstream-model-b"`) {
		t.Fatalf("healthy upstream body = %s, want rewritten upstream-model-b", got)
	}
}
