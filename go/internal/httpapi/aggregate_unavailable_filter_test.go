package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// newNoSleepGateway is newAggregateGateway with the transient-retry backoff
// sleep replaced by a no-op, so retry scenarios never wait in real time
func newNoSleepGateway(t *testing.T, st *store.Store, base string) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst, RetrySleep: func(time.Duration) {}},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

// setupUnavailableMix builds a two-target aggregate model: the available
// "oracle" platform (its fake upstream always answers 502 with a distinctive
// body) plus the "volcengine" platform whose only account is out of credits
// (quota probe state no_quota) and therefore expands to an Unavailable
// target. extraTargets appends another target row to the model.
func setupUnavailableMix(t *testing.T, strategy, modelID string, extraTargets []store.AggregateTargetRow) (*httptest.Server, *fakeupstream.Server, *fakeupstream.Server) {
	t.Helper()
	ctx := context.Background()

	oracleUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: http.StatusBadGateway, Body: `{"error":{"message":"oracle upstream exploded"}}`}
	})
	volcUp := aggChatFake(t, "volc-ok")

	st := openAggStore(t)
	seedAggPlatform(t, st, "oracle", oracleUp.URL(), 100)
	seedAggPlatform(t, st, "volcengine", volcUp.URL(), 10)
	if err := st.SetCache(ctx, "quota:volcengine-acct",
		fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, time.Now().Add(2*time.Minute).UnixMilli())); err != nil {
		t.Fatalf("seed volcengine quota: %v", err)
	}

	targets := []store.AggregateTargetRow{
		{Group: "oracle", UpstreamModel: "seed-model", Weight: 100, Enabled: true},
		{Group: "volcengine", UpstreamModel: "seed-model", Weight: 10, Enabled: true},
	}
	targets = append(targets, extraTargets...)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: modelID, DisplayName: modelID, Enabled: true, Strategy: strategy,
		Targets: targets,
	})
	return newNoSleepGateway(t, st, oracleUp.URL()), oracleUp, volcUp
}

// The available target's real upstream error must reach the client: an
// Unavailable sibling must never be tried after it, because trying it would
// replace the real 502 with the sibling's classified 402.
func TestAggregateFallbackUnavailableTargetDoesNotSwallowUpstreamError(t *testing.T) {
	gw, oracleUp, volcUp := setupUnavailableMix(t, "fallback", "coder-fallback", nil)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"coder-fallback","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("fallback = %d (%s), want 502 from the available target's upstream", status, body)
	}
	if !strings.Contains(string(body), "oracle upstream exploded") {
		t.Fatalf("fallback body = %s, want the available target's upstream error verbatim", body)
	}
	if strings.Contains(string(body), "volcengine") || strings.Contains(string(body), "out of credits") {
		t.Fatalf("fallback body = %s, want no trace of the unavailable target", body)
	}
	if n := len(oracleUp.Requests()); n != 3 {
		t.Fatalf("oracle upstream got %d requests, want 3 (first + 2 transient retries)", n)
	}
	if n := len(volcUp.Requests()); n != 0 {
		t.Fatalf("volcengine upstream got %d requests, want 0", n)
	}
}

// Same pin for balance: with this session key the rendezvous order puts the
// available target first, and its 502 must surface instead of degrading into
// the unavailable sibling's classified error.
func TestAggregateBalanceUnavailableTargetDoesNotSwallowUpstreamError(t *testing.T) {
	gw, oracleUp, volcUp := setupUnavailableMix(t, "balance", "coder-balance", nil)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"coder-balance","prompt_cache_key":"session-2","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("balance = %d (%s), want 502 from the available target's upstream", status, body)
	}
	if !strings.Contains(string(body), "oracle upstream exploded") {
		t.Fatalf("balance body = %s, want the available target's upstream error verbatim", body)
	}
	if strings.Contains(string(body), "volcengine") || strings.Contains(string(body), "out of credits") {
		t.Fatalf("balance body = %s, want no trace of the unavailable target", body)
	}
	if n := len(oracleUp.Requests()); n != 3 {
		t.Fatalf("oracle upstream got %d requests, want 3 (first + 2 transient retries)", n)
	}
	if n := len(volcUp.Requests()); n != 0 {
		t.Fatalf("volcengine upstream got %d requests, want 0", n)
	}
}

// When every target is unavailable the classified error must still surface
// (zero upstream requests), never a silent unknown-model answer.
func TestAggregateFallbackAllUnavailableKeepsClassifiedError(t *testing.T) {
	ctx := context.Background()
	volcUp := aggChatFake(t, "volc-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "volcengine", volcUp.URL(), 10)
	if err := st.SetCache(ctx, "quota:volcengine-acct",
		fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, time.Now().Add(2*time.Minute).UnixMilli())); err != nil {
		t.Fatalf("seed volcengine quota: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "all-spent", DisplayName: "all-spent", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "volcengine", UpstreamModel: "seed-model", Weight: 10, Enabled: true},
		},
	})
	gw := newNoSleepGateway(t, st, volcUp.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"all-spent","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusPaymentRequired {
		t.Fatalf("all-unavailable fallback = %d (%s), want 402 classified out-of-credits error", status, body)
	}
	if !strings.Contains(string(body), "volcengine") || !strings.Contains(string(body), "out of credits") {
		t.Fatalf("all-unavailable fallback body = %s, want the target's classified error", body)
	}
	if n := len(volcUp.Requests()); n != 0 {
		t.Fatalf("volcengine upstream got %d requests, want 0", n)
	}
}

// A nested child's own fallback strategy must filter its unavailable
// targets too: the parent delegates to the child, and the child must not
// swallow the available leaf's real upstream error either.
func TestAggregateNestedChildFallbackUnavailableTargetDoesNotSwallowUpstreamError(t *testing.T) {
	ctx := context.Background()
	oracleUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: http.StatusBadGateway, Body: `{"error":{"message":"oracle upstream exploded"}}`}
	})
	volcUp := aggChatFake(t, "volc-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "oracle", oracleUp.URL(), 100)
	seedAggPlatform(t, st, "volcengine", volcUp.URL(), 10)
	if err := st.SetCache(ctx, "quota:volcengine-acct",
		fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, time.Now().Add(2*time.Minute).UnixMilli())); err != nil {
		t.Fatalf("seed volcengine quota: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-fallback", DisplayName: "child-fallback", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "oracle", UpstreamModel: "seed-model", Weight: 100, Enabled: true},
			{Group: "volcengine", UpstreamModel: "seed-model", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "parent-fallback", DisplayName: "parent-fallback", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{TargetModel: "child-fallback", Weight: 10, Enabled: true},
		},
	})
	gw := newNoSleepGateway(t, st, oracleUp.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"parent-fallback","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("nested child fallback = %d (%s), want 502 from the available leaf's upstream", status, body)
	}
	if !strings.Contains(string(body), "oracle upstream exploded") {
		t.Fatalf("nested child fallback body = %s, want the available leaf's upstream error verbatim", body)
	}
	if strings.Contains(string(body), "volcengine") || strings.Contains(string(body), "out of credits") {
		t.Fatalf("nested child fallback body = %s, want no trace of the unavailable leaf", body)
	}
	if n := len(oracleUp.Requests()); n != 3 {
		t.Fatalf("oracle upstream got %d requests, want 3 (first + 2 transient retries)", n)
	}
	if n := len(volcUp.Requests()); n != 0 {
		t.Fatalf("volcengine upstream got %d requests, want 0", n)
	}
}

// Single keeps its semantics: the heaviest target is the only one tried, so
// an unavailable heaviest target answers its own classified error and the
// available sibling is never silently switched to.
func TestAggregateSingleUnavailableHeaviestKeepsClassifiedError(t *testing.T) {
	ctx := context.Background()
	oracleUp := aggChatFake(t, "oracle-ok")
	volcUp := aggChatFake(t, "volc-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "oracle", oracleUp.URL(), 10)
	seedAggPlatform(t, st, "volcengine", volcUp.URL(), 100)
	if err := st.SetCache(ctx, "quota:volcengine-acct",
		fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, time.Now().Add(2*time.Minute).UnixMilli())); err != nil {
		t.Fatalf("seed volcengine quota: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "single-spent", DisplayName: "single-spent", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "volcengine", UpstreamModel: "seed-model", Weight: 100, Enabled: true},
			{Group: "oracle", UpstreamModel: "seed-model", Weight: 10, Enabled: true},
		},
	})
	gw := newNoSleepGateway(t, st, volcUp.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"single-spent","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusPaymentRequired {
		t.Fatalf("single unavailable heaviest = %d (%s), want 402 classified out-of-credits error", status, body)
	}
	if !strings.Contains(string(body), "volcengine") || !strings.Contains(string(body), "out of credits") {
		t.Fatalf("single unavailable heaviest body = %s, want the heaviest target's classified error", body)
	}
	if n := len(oracleUp.Requests()) + len(volcUp.Requests()); n != 0 {
		t.Fatalf("upstreams got %d requests, want 0 (single never switches)", n)
	}
}

// A transient 502 from the available target is retried on that same target
// before any degrade happens, so two 502s followed by a 200 succeed without
// the unavailable sibling ever being consulted.
func TestAggregateFallbackRetriesTransient502OnSameTargetThenSucceeds(t *testing.T) {
	ctx := context.Background()
	var oracleCalls atomic.Int32
	oracleUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if oracleCalls.Add(1) < 3 {
			return &fakeupstream.Response{Status: http.StatusBadGateway, Body: `{"error":{"message":"oracle transient exploded"}}`}
		}
		return &fakeupstream.Response{Status: 200, Body: `{"id":"c1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"oracle-recovered"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`}
	})
	volcUp := aggChatFake(t, "volc-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "oracle", oracleUp.URL(), 100)
	seedAggPlatform(t, st, "volcengine", volcUp.URL(), 10)
	if err := st.SetCache(ctx, "quota:volcengine-acct",
		fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, time.Now().Add(2*time.Minute).UnixMilli())); err != nil {
		t.Fatalf("seed volcengine quota: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "coder-retry", DisplayName: "coder-retry", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "oracle", UpstreamModel: "seed-model", Weight: 100, Enabled: true},
			{Group: "volcengine", UpstreamModel: "seed-model", Weight: 10, Enabled: true},
		},
	})
	gw := newNoSleepGateway(t, st, oracleUp.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"coder-retry","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("fallback with transient 502s = %d (%s), want 200 after same-target retries", status, body)
	}
	if !strings.Contains(string(body), "oracle-recovered") {
		t.Fatalf("body = %s, want the recovered reply from the available target", body)
	}
	if n := len(oracleUp.Requests()); n != 3 {
		t.Fatalf("oracle upstream got %d requests, want 3 (first + 2 transient retries)", n)
	}
	if n := len(volcUp.Requests()); n != 0 {
		t.Fatalf("volcengine upstream got %d requests, want 0", n)
	}
}
