package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func newAggGatewayWithKeys(t *testing.T, st *store.Store, base string) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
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

func TestAggregateErrorClassification(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	ctx := context.Background()
	now := time.Now()

	// Platform with an enabled account but no stored credential.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "nocred", Label: "nocred", BaseURL: up.URL(), Kind: "openai",
		Models: `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "nocred-acct", Platform: "nocred", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "nocred-model", DisplayName: "nocred-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "nocred", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	// Platform with all accounts turned off.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "alloff", Label: "alloff", BaseURL: up.URL(), Kind: "openai",
		Models: `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "alloff-acct", Platform: "alloff", Enabled: false, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alloff-model", DisplayName: "alloff-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "alloff", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	// Catalogue fetched but empty → 503 catalogueNotReady.
	seedAggPlatform(t, st, "emptyplat", up.URL(), 10)
	if err := st.UpdatePlatformModels(ctx, "emptyplat", `{"items":[]}`, now); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "empty-model", DisplayName: "empty-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "emptyplat", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	gw := newAggGatewayWithKeys(t, st, up.URL())

	cases := []struct {
		model  string
		status int
		want   string
	}{
		{"ghost", http.StatusNotFound, `unknown model`},
		{"nocred-model", http.StatusBadRequest, "no usable credential"},
		{"alloff-model", http.StatusBadRequest, "no account turned on"},
	}
	for _, tc := range cases {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
			`{"model":"`+tc.model+`","messages":[{"role":"user","content":"hi"}]}`, nil)
		if status != tc.status {
			t.Fatalf("%s status = %d (%s), want %d", tc.model, status, body, tc.status)
		}
		if !strings.Contains(string(body), tc.want) {
			t.Fatalf("%s body = %s, want %q", tc.model, body, tc.want)
		}
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests, want 0 for all classified errors", n)
	}
}

type failingKeyReader struct{}

func (failingKeyReader) GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error) {
	return store.SecretRow{}, false, errors.New("secret read failed")
}

type failingProviderLister struct{ err error }

func (f failingProviderLister) ListProviders(context.Context) ([]store.ProviderRow, error) {
	return nil, f.err
}

func insertAggPlatformKind(t *testing.T, st *store.Store, id, base, kind, models string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(context.Background(), store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: base, Kind: kind, Models: models, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", id, err)
	}
}

func insertAggAccount(t *testing.T, st *store.Store, id, platform string, weight int, secretID, secretData string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: id, Platform: platform, Enabled: true, Weight: weight, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
	if secretID != "" {
		if err := st.UpsertSecret(context.Background(), secretID, "api_key", secretData); err != nil {
			t.Fatalf("upsert secret %s: %v", secretID, err)
		}
	}
}

func aggCatalogServer(t *testing.T, st *store.Store, catalog *pipeline.Catalog, base string) *httptest.Server {
	t.Helper()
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

func TestAggregateAccountPolicyAvailability(t *testing.T) {
	ctx := context.Background()
	now := time.Now()
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	insertAggPlatformKind(t, st, "pp", up.URL(), "openai", `{"items":["up"]}`)
	insertAggAccount(t, st, "pp-a", "pp", 10, "key:provider:pp-a:key", `{"apiKey":"key-a"}`)
	insertAggAccount(t, st, "pp-b", "pp", 1, "key:provider:pp-b:key", `{"apiKey":"key-b"}`)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-pol", DisplayName: "alias-pol", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "pp", UpstreamModel: "up", Weight: 10, Enabled: true}},
	})
	if err := st.SetCooldown(ctx, store.CooldownRow{ProviderID: "pp-a", UntilMs: now.Add(time.Hour).UnixMilli(), Reason: "test"}); err != nil {
		t.Fatal(err)
	}
	gw := newAggregateGateway(t, st, up.URL())

	// single: no silent switch to pp-b; 503 cooling + Retry-After; zero upstream.
	status, hdr, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-pol","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusServiceUnavailable || !strings.Contains(string(body), "cooling") {
		t.Fatalf("single cooling = %d (%s), want 503 cooling", status, body)
	}
	if hdr.Get("Retry-After") == "" {
		t.Fatalf("single cooling Retry-After header missing")
	}
	if n := len(up.Requests()); n != 0 {
		t.Fatalf("single cooling sent %d upstream requests, want 0", n)
	}

	// fallback: skips cooling pp-a, serves pp-b with its own key.
	if err := st.SetPlatformPolicy(ctx, "pp", "fallback"); err != nil {
		t.Fatal(err)
	}
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-pol","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("fallback = %d (%s), want 200 from pp-b", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fallback upstream requests = %d, want 1", len(reqs))
	}
	auth := ""
	for k, v := range reqs[0].Headers {
		if strings.EqualFold(k, "Authorization") {
			auth = v
		}
	}
	if !strings.Contains(auth, "key-b") {
		t.Fatalf("fallback Authorization = %q, want pp-b key (skipping cooling pp-a)", auth)
	}
}

func TestAggregateExpiryFirstSkipsNonOKProbeLots(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	insertAggPlatformKind(t, st, "pe", up.URL(), "openai", `{"items":["up"]}`)
	insertAggAccount(t, st, "pe-a", "pe", 10, "key:provider:pe-a:key", `{"apiKey":"key-a"}`)
	insertAggAccount(t, st, "pe-b", "pe", 1, "key:provider:pe-b:key", `{"apiKey":"key-b"}`)
	if err := st.SetPlatformPolicy(ctx, "pe", "expiry_first"); err != nil {
		t.Fatal(err)
	}
	// A's probe is not ok (stale lots must not rank it first); B's is ok.
	if err := st.SetCache(ctx, "quota:pe-a", fmt.Sprintf(`{"state":"unauthorized","balance":{"available":10,"lots":[{"expiresAt":%d}]}}`, now+1000)); err != nil {
		t.Fatal(err)
	}
	if err := st.SetCache(ctx, "quota:pe-b", fmt.Sprintf(`{"state":"ok","balance":{"available":10,"lots":[{"expiresAt":%d}]}}`, now+100000)); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-exp", DisplayName: "alias-exp", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "pe", UpstreamModel: "up", Weight: 10, Enabled: true}},
	})
	gw := newAggregateGateway(t, st, up.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias-exp","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("expiry_first = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("expiry_first upstream requests = %d, want 1", len(reqs))
	}
	auth := ""
	for k, v := range reqs[0].Headers {
		if strings.EqualFold(k, "Authorization") {
			auth = v
		}
	}
	if !strings.Contains(auth, "key-b") {
		t.Fatalf("expiry_first Authorization = %q, want key-b (A's non-ok probe lots ignored)", auth)
	}
}

func TestAggregateRoutingErrorClassificationExpiredUnknownCredits(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	up := aggChatFake(t, "ok")

	// out_of_credits → 402 usage_limit_error + Retry-After, zero upstream.
	stS := openAggStore(t)
	insertAggPlatformKind(t, stS, "ps", up.URL(), "openai", `{"items":["m"]}`)
	insertAggAccount(t, stS, "ps-a", "ps", 10, "key:provider:ps-a:key", `{"apiKey":"k"}`)
	if err := stS.SetCache(ctx, "quota:ps-a", fmt.Sprintf(`{"state":"no_quota","recoverAtMs":%d}`, now+120000)); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, stS, store.AggregateModelRow{
		ID: "spent-model", DisplayName: "spent-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "ps", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	gwS := newAggregateGateway(t, stS, up.URL())
	status, hdr, body := doReq(t, http.MethodPost, gwS.URL+"/v1/chat/completions",
		`{"model":"spent-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusPaymentRequired {
		t.Fatalf("out_of_credits = %d (%s), want 402", status, body)
	}
	if !strings.Contains(string(body), "usage_limit_error") || !strings.Contains(string(body), "out of credits") {
		t.Fatalf("out_of_credits body = %s, want usage_limit_error out of credits", body)
	}
	if hdr.Get("Retry-After") == "" {
		t.Fatalf("out_of_credits Retry-After header missing")
	}

	// expired credential → 400, zero upstream.
	stExp := openAggStore(t)
	insertAggPlatformKind(t, stExp, "pexp", up.URL(), "qoder", `{"items":["m"]}`)
	insertAggAccount(t, stExp, "pexp-a", "pexp", 10, "session:provider:pexp-a",
		fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, now-60000))
	saveAggModel(t, stExp, store.AggregateModelRow{
		ID: "expired-model", DisplayName: "expired-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "pexp", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	gwExp := newAggregateGatewayWithHooks(t, stExp, up.URL(), inferWithFakePlugins{
		manifests: []pluginrt.Manifest{{
			ID:        "qoder",
			Platforms: []pluginrt.PlatformEntry{{Kind: "qoder", InferWith: "session"}},
		}},
	})
	status, _, body = doReq(t, http.MethodPost, gwExp.URL+"/v1/chat/completions",
		`{"model":"expired-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "expired credential") {
		t.Fatalf("expired credential = %d (%s), want 400 expired credential", status, body)
	}

	// unreadable credential → 503, zero upstream.
	stUnk := openAggStore(t)
	insertAggPlatformKind(t, stUnk, "punk", up.URL(), "openai", `{"items":["m"]}`)
	insertAggAccount(t, stUnk, "punk-a", "punk", 10, "key:provider:punk-a:key", `{"apiKey":"k"}`)
	saveAggModel(t, stUnk, store.AggregateModelRow{
		ID: "unknown-model", DisplayName: "unknown-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "punk", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	unkCat := &pipeline.Catalog{Providers: stUnk, Platforms: stUnk, Aggregates: stUnk, Keys: failingKeyReader{}}
	gwUnk := aggCatalogServer(t, stUnk, unkCat, up.URL())
	status, _, body = doReq(t, http.MethodPost, gwUnk.URL+"/v1/chat/completions",
		`{"model":"unknown-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusServiceUnavailable || !strings.Contains(string(body), "unreadable credential") {
		t.Fatalf("unreadable credential = %d (%s), want 503 unreadable credential", status, body)
	}

	// 原始 Models 列为空，但聚合目标自己声明了上游模型 m：m 进入计算目录
	// （TS declaredModels），请求应按成功处理而不是 503。
	stCat := openAggStore(t)
	insertAggPlatformKind(t, stCat, "pcat", up.URL(), "openai", "")
	insertAggAccount(t, stCat, "pcat-a", "pcat", 10, "key:provider:pcat-a:key", `{"apiKey":"k"}`)
	saveAggModel(t, stCat, store.AggregateModelRow{
		ID: "cat-model", DisplayName: "cat-model", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "pcat", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	gwCat := newAggregateGateway(t, stCat, up.URL())
	status, _, body = doReq(t, http.MethodPost, gwCat.URL+"/v1/chat/completions",
		`{"model":"cat-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("declared target with empty raw Models = %d (%s), want 200", status, body)
	}

	// ListProviders gateway fault → 500 with a generic message (no internal error leak).
	leakCat := &pipeline.Catalog{
		Providers:  failingProviderLister{err: errors.New("secret-dsn-leak")},
		Platforms:  stCat,
		Aggregates: stCat,
	}
	gwLeak := aggCatalogServer(t, stCat, leakCat, up.URL())
	status, _, body = doReq(t, http.MethodPost, gwLeak.URL+"/v1/chat/completions",
		`{"model":"cat-model","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusInternalServerError {
		t.Fatalf("providers read failure = %d (%s), want 500", status, body)
	}
	if !strings.Contains(string(body), "internal gateway error") {
		t.Fatalf("providers read failure body = %s, want generic internal gateway error", body)
	}
	if strings.Contains(string(body), "secret-dsn-leak") || strings.Contains(string(body), "resolve model") {
		t.Fatalf("providers read failure leaked internal detail: %s", body)
	}

	if n := len(up.Requests()); n != 1 {
		t.Fatalf("upstream requests = %d, want 1 (only the declared-target success case)", n)
	}
}

func TestAggregateModelsBillingOverrideBreaksUpstreamCost(t *testing.T) {
	ctx := context.Background()
	st := openAggStore(t)
	up := aggChatFake(t, "ok")
	traits := `{"items":["u1","u2","u3"],"traits":{` +
		`"u1":{"billing":{"mode":"token","inputPerMillion":9,"outputPerMillion":9}},` +
		`"u2":{"billing":{"mode":"token","inputPerMillion":9,"outputPerMillion":9}},` +
		`"u3":{"billing":{"mode":"token","inputPerMillion":9,"outputPerMillion":9}}}}`
	insertAggPlatformKind(t, st, "pcost", up.URL(), "openai", traits)
	insertAggAccount(t, st, "pcost-a", "pcost", 10, "key:provider:pcost-a:key", `{"apiKey":"k"}`)
	if err := st.UpsertOverrides(ctx, "pcost", []store.OverrideRow{
		{PlatformID: "pcost", ModelID: "u1", Data: `{"billingMode":"none"}`},
		{PlatformID: "pcost", ModelID: "u2", Data: `{"billingMode":"multiplier","billingMultiplier":0.5}`},
		{PlatformID: "pcost", ModelID: "u3", Data: `{"billingMode":"token","billingInputPerMillion":1,"billingOutputPerMillion":2}`},
	}); err != nil {
		t.Fatal(err)
	}
	for _, m := range []struct{ id, upModel string }{{"m-none", "u1"}, {"m-mult", "u2"}, {"m-tok", "u3"}} {
		saveAggModel(t, st, store.AggregateModelRow{
			ID: m.id, DisplayName: m.id, Enabled: true, Strategy: "single",
			Targets: []store.AggregateTargetRow{{Group: "pcost", UpstreamModel: m.upModel, Weight: 10, Enabled: true}},
		})
	}
	gw := newAggregateGateway(t, st, up.URL())
	status, _, body := doReq(t, http.MethodGet, gw.URL+"/v1/models", "", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/models = %d (%s), want 200", status, body)
	}
	var listing struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(body, &listing); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, body)
	}
	byID := map[string]map[string]any{}
	for _, e := range listing.Data {
		if id, ok := e["id"].(string); ok {
			byID[id] = e
		}
	}
	if _, has := byID["m-none"]["cost"]; has {
		t.Fatalf("billingMode none still emits cost: %v", byID["m-none"])
	}
	if _, has := byID["m-mult"]["cost"]; has {
		t.Fatalf("billingMode multiplier still emits cost: %v", byID["m-mult"])
	}
	cost, has := byID["m-tok"]["cost"].(map[string]any)
	if !has || cost == nil {
		t.Fatalf("billingMode token missing cost: %v", byID["m-tok"])
	}
}

func TestAggregateTargetWeightZeroDoesNotWin(t *testing.T) {
	upZero := aggChatFake(t, "zero")
	upMain := aggChatFake(t, "main")
	st := openAggStore(t)
	// Old bug: weight 0 kept the provider weight (100) and beat target weight 1.
	seedAggPlatform(t, st, "pzero", upZero.URL(), 100)
	seedAggPlatform(t, st, "pmain", upMain.URL(), 100)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "wmodel", DisplayName: "wmodel", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "pzero", UpstreamModel: "aaa", Weight: 0, Enabled: true},
			{Group: "pmain", UpstreamModel: "zzz", Weight: 1, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upMain.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"wmodel","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK || !strings.Contains(string(body), "main") {
		t.Fatalf("POST = %d (%s), want main target", status, body)
	}
	if n := len(upZero.Requests()); n != 0 {
		t.Fatalf("weight-0 target got %d requests, want 0", n)
	}
}

func TestAggregateBalanceSameSessionSticky(t *testing.T) {
	upA := aggChatFake(t, "a")
	upB := aggChatFake(t, "b")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-b", upB.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "bal", DisplayName: "bal", Enabled: true, Strategy: "balance",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "ma", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "mb", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())
	for i := 0; i < 2; i++ {
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
			`{"model":"bal","prompt_cache_key":"session-1","messages":[{"role":"user","content":"hi"}]}`, nil)
		if status != http.StatusOK {
			t.Fatalf("balance POST = %d (%s), want 200", status, body)
		}
	}
	na, nb := len(upA.Requests()), len(upB.Requests())
	if !((na == 2 && nb == 0) || (na == 0 && nb == 2)) {
		t.Fatalf("same session split across targets: a=%d b=%d, want sticky", na, nb)
	}
}

func TestAggregateResponseModelLabel(t *testing.T) {
	up := aggChatFake(t, "hello")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-model", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, up.URL())
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST = %d (%s), want 200", status, body)
	}
	var resp struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Model != "alias" {
		t.Fatalf("client response model = %q, want published alias %q", resp.Model, "alias")
	}
	if got := up.Requests()[0].Body; !strings.Contains(got, `"model":"up-model"`) {
		t.Fatalf("upstream body = %s, want upstream_model up-model", got)
	}

	// Anthropic created_at carries milliseconds (TS toISOString).
	listing := aggregateAnthropicListing([]AggregateCatalogEntry{{ID: "x", Display: "X", Created: 1700000000}})
	if got := listing["data"].([]map[string]any)[0]["created_at"]; got != "2023-11-14T22:13:20.000Z" {
		t.Fatalf("anthropic created_at = %v, want millisecond RFC3339", got)
	}
}

func TestAggregateCatalogFixes(t *testing.T) {
	st := openAggStore(t)
	ctx := context.Background()
	now := time.Now()
	// Serving platform with traits incl. billing/modalities.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "p1", Label: "p1", BaseURL: "http://127.0.0.1:1", Kind: "openai",
		Models:    `{"items":["up-model"],"traits":{"up-model":{"contextWindow":128000,"maxOutputTokens":8192,"reasoning":true,"toolCall":true,"efforts":["low","high"],"modalitiesInput":["text","image"],"modalitiesOutput":["text"],"billing":{"mode":"token","inputPerMillion":1.5,"outputPerMillion":2.5}}},"fetchedAt":1700000000000}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "p1-acct", Platform: "p1", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:p1-acct:key", "api_key", `{"apiKey":"k"}`); err != nil {
		t.Fatal(err)
	}
	// Platform with no credential: not published.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "p2", Label: "p2", BaseURL: "http://127.0.0.1:1", Kind: "openai",
		Models: `{"items":["um"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "p2-acct", Platform: "p2", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertOverrides(ctx, "p1", []store.OverrideRow{{
		PlatformID: "p1", ModelID: "up-model", Data: `{"contextWindow":64000,"effortOptions":["high","low"]}`,
	}}); err != nil {
		t.Fatal(err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "p1", UpstreamModel: "up-model", Weight: 10, Enabled: true},
			{Group: "p2", UpstreamModel: "um", Weight: 10, Enabled: true},
		},
	})
	svc := admin.NewService(admin.Server{Providers: st})
	entries := svc.ListAggregateCatalog(ctx)
	if len(entries) != 1 || entries[0].ID != "alias" {
		t.Fatalf("catalog entries = %+v, want only reachable alias", entries)
	}
	e := entries[0]
	if e.ContextWindow != 64000 {
		t.Fatalf("contextWindow = %d, want override 64000", e.ContextWindow)
	}
	if len(e.Efforts) != 3 || e.Efforts[0] != "off" || e.Efforts[1] != "high" || e.Efforts[2] != "low" {
		t.Fatalf("efforts = %v, want [off high low] from override", e.Efforts)
	}
	if len(e.ModalitiesIn) != 2 || e.ModalitiesIn[0] != "text" || e.ModalitiesIn[1] != "image" {
		t.Fatalf("modalities in = %v, want [text image] whole object", e.ModalitiesIn)
	}
	text, _ := e.Cost["text"].(map[string]any)
	if text == nil {
		t.Fatalf("cost = %v, want text pricing", e.Cost)
	}
	in, _ := text["input"].(map[string]any)
	if in == nil || in["price"] != 1.5 {
		t.Fatalf("cost input = %v, want price 1.5", text["input"])
	}
}
