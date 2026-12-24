package webaccess

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func clearWebToolsEnv(t *testing.T) {
	t.Helper()
	keys := []string{
		KeySearchProviders, KeyFetchProviders, KeySearchTimeoutMS, KeyModelSearchTimeoutMS, KeyFetchTimeoutMS,
		KeyMaxResults, KeyFetchMaxBytes, KeySearxngURL, KeyOllamaURL,
		KeyAllowPrivateHosts, KeyFetchEnabled,
	}
	providerIDs := []string{
		"tavily", "exa", "brave", "gemini", "openai", "parallel", "tinyfish",
		"searchinfinity", "querit", "firecrawl", "jina", "kagi", "ollama",
		"perplexity", "bocha", "duckduckgo", "searxng",
		"xai", "mistral",
		"serper", "serpapi", "serpbase", "searchapi", "search1api", "serply", "parallel-mcp", "keenable", "anysearch", "degoog",
		"cloro", "xcrawl", "serpdive", "outcrawl",
		"crawl4ai", "brightdata",
	}
	for _, id := range providerIDs {
		keys = append(keys, providerAPIKeyConfig(id), providerBaseURLConfig(id))
	}
	for _, k := range keys {
		t.Setenv(k, "")
	}
}

func newTestService(t *testing.T, cfg MapConfig, opts Options) *Service {
	t.Helper()
	clearWebToolsEnv(t)
	if opts.Config == nil {
		opts.Config = cfg
	}
	// Provider state no longer comes from config keys; translate the legacy
	// MapConfig spellings the dispatch tests still use into stored states
	// so the tests exercise the same table-backed resolution production uses.
	if opts.ProviderStates == nil {
		if states, ok := providerStatesFromMapConfig(cfg); ok {
			opts.ProviderStates = fakeProviderStates(states)
		}
	}
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return NewService(opts)
}

type fakeProviderStates []ProviderState

func (f fakeProviderStates) ListProviderStates(context.Context) ([]ProviderState, error) {
	return []ProviderState(f), nil
}

// providerStatesFromMapConfig converts the legacy KeySearchProviders and
// WEB_TOOLS_<ID>_AGGREGATE entries of a test MapConfig into stored states.
// The bool reports whether any such entry was present at all; an explicitly
// empty enabled list stays an explicit all-disabled state.
func providerStatesFromMapConfig(cfg MapConfig) ([]ProviderState, bool) {
	rawEnabled, enabledSet := cfg[KeySearchProviders]
	aggregate := map[string]bool{}
	present := enabledSet
	for key, value := range cfg {
		if !strings.HasPrefix(key, "WEB_TOOLS_") || !strings.HasSuffix(key, "_AGGREGATE") {
			continue
		}
		id := strings.ToLower(strings.ReplaceAll(strings.TrimSuffix(strings.TrimPrefix(key, "WEB_TOOLS_"), "_AGGREGATE"), "_", "-"))
		present = true
		switch strings.ToLower(strings.TrimSpace(value)) {
		case "1", "true", "yes", "on":
			aggregate[id] = true
		case "0", "false", "no", "off":
			aggregate[id] = false
		default:
			aggregate[id] = true
		}
	}
	if !present {
		return nil, false
	}
	enabled := parseProviderList(rawEnabled)
	if enabledSet && len(enabled) == 0 {
		// A synced all-disabled table still has one row per provider; mirror
		// that shape so the fake cannot be confused with an unsynced table.
		states := []ProviderState{}
		for _, d := range SearchProviderDescriptors() {
			states = append(states, ProviderState{ID: d.ID})
		}
		return states, true
	}
	enabledSetMap := map[string]bool{}
	states := []ProviderState{}
	for i, id := range enabled {
		enabledSetMap[id] = true
		participates := true
		if v, ok := aggregate[id]; ok {
			participates = v
		}
		states = append(states, ProviderState{ID: id, Enabled: true, Aggregate: participates, SortOrder: i + 1})
	}
	for id, participates := range aggregate {
		if !enabledSetMap[id] {
			states = append(states, ProviderState{ID: id, Aggregate: participates})
		}
	}
	return states, true
}

// registerTestSearchProvider adds one synthetic provider for the duration of a
// test. The search function keeps the legacy shape; the helper adapts it onto
// the registry so the tests exercise the same dispatch a built-in provider does.
func registerTestSearchProvider(t *testing.T, id, label string, available func(context.Context, *Service) bool, search func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error)) {
	t.Helper()
	var check AvailabilityCheck
	if available != nil {
		check = func(ctx context.Context, call ProviderCall) Availability {
			if available(ctx, call.svc) {
				return Availability{Available: true}
			}
			return Availability{Reason: label + " is not available"}
		}
	}
	registerProvider(Provider{
		Descriptor: ProviderDescriptor{ID: id, Label: label},
		Available:  check,
		Search:     legacySearch(search),
	})
	t.Cleanup(func() { delete(providerRegistry, id) })
}

// legacySearch adapts the older per-call function shape onto SearchFunc so a
// test can register a provider with one closure. Production providers are data
// descriptions or protocol adapters, so nothing but tests uses this.
func legacySearch(fn func(ctx context.Context, s *Service, query string, req SearchRequest) (SearchResponse, error)) SearchFunc {
	return func(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
		return fn(ctx, call.svc, req.Query, req)
	}
}

func TestSearchTavilyAndStringifiedArgs(t *testing.T) {
	var mu sync.Mutex
	var payloads []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/search" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		payloads = append(payloads, body)
		mu.Unlock()
		q, _ := body["query"].(string)
		results := []map[string]any{
			{"title": "Good " + q, "url": "https://example.com/" + q, "content": "good snippet " + q},
			{"title": "Other", "url": "https://other.org/" + q, "content": "other snippet"},
		}
		if q == "alpha" {
			results = append(results, map[string]any{"title": "Bad", "url": "https://bad.example.com/" + q, "content": "bad snippet"})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"answer":  "answer for " + q,
			"results": results,
		})
	}))
	defer srv.Close()

	svc := newTestService(t, MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  "tvly-test-secret",
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
		KeyMaxResults:               "4",
	}, Options{})

	res := svc.Search(context.Background(), SearchParams{Query: "alpha"})
	if res.IsError {
		t.Fatalf("Search returned error: %s (%s)", res.Error, contentText(res))
	}
	if res.StructuredContent == nil || len(res.StructuredContent.Queries) != 1 {
		t.Fatalf("unexpected structured content: %+v", res.StructuredContent)
	}
	q := res.StructuredContent.Queries[0]
	if q.Query != "alpha" || len(q.Providers) != 1 || q.Providers[0] != "tavily" {
		t.Fatalf("unexpected query metadata: %+v", q)
	}
	if q.Answer != "answer for alpha" {
		t.Fatalf("answer = %q", q.Answer)
	}
	if len(q.Results) != 3 || q.Results[0].URL != "https://example.com/alpha" {
		t.Fatalf("unexpected results: %+v", q.Results)
	}
	if q.Error != nil {
		t.Fatalf("unexpected query error: %v", *q.Error)
	}
	if !strings.Contains(contentText(res), "answer for alpha") {
		t.Fatalf("text content missing answer: %q", contentText(res))
	}
	if len(payloads) != 1 {
		t.Fatalf("payload count = %d", len(payloads))
	}
	p := payloads[0]
	if p["api_key"] != "tvly-test-secret" || p["query"] != "alpha" || p["max_results"].(float64) != 4 {
		t.Fatalf("unexpected tavily payload: %+v", p)
	}
	if p["include_answer"] != true || p["search_depth"] != "basic" {
		t.Fatalf("unexpected tavily flags: %+v", p)
	}

	payloads = nil
	rawArgs := []byte(`{"queries":"[\"alpha\",\"beta\"]","domainFilter":"[\"example.com\",\"-bad.example.com\"]","numResults":3}`)
	res2 := svc.SearchTool(context.Background(), rawArgs)
	if res2.IsError {
		t.Fatalf("SearchTool error: %s", res2.Error)
	}
	if res2.StructuredContent == nil || len(res2.StructuredContent.Queries) != 2 {
		t.Fatalf("expected two queries, got %+v", res2.StructuredContent)
	}
	for _, qr := range res2.StructuredContent.Queries {
		if qr.Error != nil {
			t.Fatalf("query %q failed: %s", qr.Query, *qr.Error)
		}
		if len(qr.Results) != 1 || qr.Results[0].URL != "https://example.com/"+qr.Query {
			t.Fatalf("domain filter did not narrow %q to example.com: %+v", qr.Query, qr.Results)
		}
	}
	if len(payloads) != 2 {
		t.Fatalf("expected two payloads, got %d", len(payloads))
	}
	for _, p := range payloads {
		if p["max_results"].(float64) != 3 {
			t.Fatalf("max_results = %v", p["max_results"])
		}
		inc, _ := p["include_domains"].([]any)
		exc, _ := p["exclude_domains"].([]any)
		if len(inc) != 1 || inc[0] != "example.com" || len(exc) != 1 || exc[0] != "bad.example.com" {
			t.Fatalf("domain filter not forwarded: inc=%v exc=%v", inc, exc)
		}
	}
}

func TestSearchParamsClampAndRecency(t *testing.T) {
	var mu sync.Mutex
	var payloads []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		payloads = append(payloads, body)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"answer":  "ok",
			"results": []map[string]any{{"title": "t", "url": "https://example.com/1", "content": "c"}},
		})
	}))
	defer srv.Close()

	baseCfg := MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  "key",
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
	}
	svc := newTestService(t, baseCfg, Options{})
	res := svc.Search(context.Background(), SearchParams{
		Query:          "q1",
		NumResults:     100,
		RecencyFilter:  " WEEK ",
		Category:       "news",
		IncludeContent: false,
	})
	if res.IsError {
		t.Fatalf("unexpected error: %s", res.Error)
	}
	if len(payloads) != 1 {
		t.Fatalf("payloads = %d", len(payloads))
	}
	p := payloads[0]
	if p["max_results"].(float64) != 20 {
		t.Fatalf("max_results should be capped at 20, got %v", p["max_results"])
	}
	if p["time_range"] != "week" {
		t.Fatalf("time_range = %v", p["time_range"])
	}
	if p["topic"] != "news" {
		t.Fatalf("topic = %v", p["topic"])
	}
	if _, ok := p["include_raw_content"]; ok {
		t.Fatalf("includeContent false must not request raw content")
	}

	cfg2 := MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  "key",
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
		KeyMaxResults:               "2",
	}
	svc2 := newTestService(t, cfg2, Options{})
	res2 := svc2.Search(context.Background(), SearchParams{Query: "q2", RecencyFilter: "decade"})
	if res2.IsError {
		t.Fatalf("unexpected error: %s", res2.Error)
	}
	if len(payloads) != 2 {
		t.Fatalf("payloads = %d", len(payloads))
	}
	p2 := payloads[1]
	if p2["max_results"].(float64) != 2 {
		t.Fatalf("default max_results from config should be 2, got %v", p2["max_results"])
	}
	if _, ok := p2["time_range"]; ok {
		t.Fatalf("invalid recency must be omitted, got %v", p2["time_range"])
	}

	res3 := svc2.Search(context.Background(), SearchParams{Query: "q3", NumResults: -5, IncludeContent: true})
	if res3.IsError {
		t.Fatalf("unexpected error: %s", res3.Error)
	}
	p3 := payloads[2]
	if p3["include_raw_content"] != true || p3["search_depth"] != "advanced" {
		t.Fatalf("includeContent should request advanced/raw content: %+v", p3)
	}
	if p3["max_results"].(float64) != 2 {
		t.Fatalf("negative numResults should fall back to config max, got %v", p3["max_results"])
	}
}

// The concurrent provider set comes from WEB_TOOLS_SEARCH_PROVIDERS only.
// Nothing in the request can add, drop or reorder a provider, and an
// unusable provider is skipped with its reason kept for the error that fires
// when no provider at all can run.
func TestSearchProviderPoolAndAvailability(t *testing.T) {
	ctx := context.Background()
	// A fresh install (no env, no DB row) defaults to the six
	// zero-credential providers instead of reporting no provider at all
	fresh := newTestService(t, MapConfig{}, Options{})
	if !fresh.SearchAvailable(ctx) {
		t.Fatalf("fresh install should be available via the keyless defaults")
	}
	if got := fresh.enabledSearchProviders(ctx); !equalStrings(got, DefaultEnabledSearchProviders) {
		t.Fatalf("fresh enabled providers = %v, want %v", got, DefaultEnabledSearchProviders)
	}

	// An explicit empty row is the opt-out: it disables every provider and
	// keeps the original no-configured-provider error
	svc := newTestService(t, MapConfig{KeySearchProviders: ""}, Options{})
	if svc.SearchAvailable(ctx) {
		t.Fatalf("explicitly empty provider config should not be available")
	}
	for _, params := range []SearchParams{{Query: "q"}, {Queries: []string{"q"}}} {
		res := svc.Search(ctx, params)
		if !res.IsError || !strings.Contains(res.Error, "No configured search provider available") {
			t.Fatalf("expected no-configured error, got error=%q", res.Error)
		}
		if !strings.Contains(res.Error, "Web 工具") || strings.Contains(res.Error, KeySearchProviders) {
			t.Fatalf("no-configured error should point at the panel and name no config key: %q", res.Error)
		}
	}

	svcNoKey := newTestService(t, MapConfig{KeySearchProviders: "tavily,kimi"}, Options{})
	if svcNoKey.SearchAvailable(ctx) {
		t.Fatalf("tavily without key should not be available")
	}
	resNoKey := svcNoKey.Search(ctx, SearchParams{Query: "q"})
	if !resNoKey.IsError || !strings.Contains(resNoKey.Error, "No enabled search provider is usable") || !strings.Contains(resNoKey.Error, "WEB_TOOLS_TAVILY_API_KEY") {
		t.Fatalf("expected unusable-provider error naming the key, got error=%q", resNoKey.Error)
	}
	if strings.Contains(resNoKey.Error, "kimi") {
		t.Fatalf("an unimplemented provider must not surface in the error: %q", resNoKey.Error)
	}

	svcKey := newTestService(t, MapConfig{
		KeySearchProviders:         "tavily,brave",
		"WEB_TOOLS_TAVILY_API_KEY": "key",
	}, Options{})
	if !svcKey.SearchAvailable(ctx) {
		t.Fatalf("tavily with key should be available")
	}
	svcAlways := newTestService(t, MapConfig{KeySearchProviders: "duckduckgo"}, Options{})
	if !svcAlways.SearchAvailable(ctx) {
		t.Fatalf("duckduckgo needs no credential and must be available")
	}

	svcPrivate := newTestService(t, MapConfig{
		KeySearchProviders: "searxng",
		KeySearxngURL:      "http://127.0.0.1:8888",
	}, Options{})
	if svcPrivate.SearchAvailable(ctx) {
		t.Fatalf("searxng loopback must be blocked by default")
	}
	resPrivate := svcPrivate.Search(ctx, SearchParams{Query: "q"})
	if !resPrivate.IsError || !strings.Contains(resPrivate.Error, KeyAllowPrivateHosts) {
		t.Fatalf("expected allow-private hint, got isError=%v error=%q", resPrivate.IsError, resPrivate.Error)
	}
	svcPrivateAllowed := newTestService(t, MapConfig{
		KeySearchProviders:   "searxng",
		KeySearxngURL:        "http://127.0.0.1:8888",
		KeyAllowPrivateHosts: "true",
	}, Options{})
	if !svcPrivateAllowed.SearchAvailable(ctx) {
		t.Fatalf("searxng loopback should be available with allow private hosts")
	}
}

// An explicit duckduckgo list dispatching to the fake HTML upstream proves
// the HTML endpoint feeds the real dispatch path. The fresh six-provider
// default has its own test in provider_keyless_test.go
func TestSearchExplicitDuckDuckGoDispatch(t *testing.T) {
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.Query().Get("q")
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><body>` +
			`<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fddg&amp;rut=abc">DDG &amp; Result</a>` +
			`<a class="result__snippet">DDG snippet</a>` +
			`</body></html>`))
	}))
	defer srv.Close()

	// Explicit duckduckgo-only list pointed at the fake upstream
	svc := newTestService(t, MapConfig{
		KeySearchProviders:                  "duckduckgo",
		providerBaseURLConfig("duckduckgo"): srv.URL,
	}, Options{})
	ctx := context.Background()
	if !svc.SearchAvailable(ctx) {
		t.Fatalf("fresh install should report search available via duckduckgo")
	}
	res := svc.Search(ctx, SearchParams{Query: "fresh query"})
	if res.IsError {
		t.Fatalf("fresh search should dispatch to duckduckgo, got error: %s", res.Error)
	}
	if gotQuery != "fresh query" {
		t.Fatalf("duckduckgo upstream saw q=%q, want the search query", gotQuery)
	}
	q := res.StructuredContent.Queries[0]
	if len(q.Providers) != 1 || q.Providers[0] != "duckduckgo" {
		t.Fatalf("providers = %v, want [duckduckgo]", q.Providers)
	}
	if len(q.Results) != 1 || q.Results[0].URL != "https://example.com/ddg" {
		t.Fatalf("results = %+v, want the duckduckgo hit", q.Results)
	}

	// An explicit list still wins over the default: with only tavily
	// configured (and no key) duckduckgo must not be consulted at all
	svcExplicit := newTestService(t, MapConfig{
		KeySearchProviders:                  "tavily",
		providerBaseURLConfig("duckduckgo"): srv.URL,
	}, Options{})
	if svcExplicit.SearchAvailable(ctx) {
		t.Fatalf("explicit tavily-only config without a key should not be available via the default")
	}
}

// A failing or empty provider no longer hides the others: every enabled
// provider runs concurrently and the aggregate keeps the successes.
func TestSearchAggregateFailureSemantics(t *testing.T) {
	ctx := context.Background()
	registerTestSearchProvider(t, "testauto-unavail", "Unavailable", func(context.Context, *Service) bool { return false }, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{}, errors.New("should not be called")
	})
	registerTestSearchProvider(t, "testauto-fail", "Failer", nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{}, errors.New("provider exploded")
	})
	registerTestSearchProvider(t, "testauto-empty", "Empty", nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{}, nil
	})
	registerTestSearchProvider(t, "testauto-ok", "Okey", nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{
			Answer:  "ok answer",
			Results: []SearchHit{{Title: "ok", URL: "https://example.com/ok", Snippet: "ok snippet"}},
		}, nil
	})

	svc := newTestService(t, MapConfig{
		KeySearchProviders: "testauto-unavail,testauto-fail,testauto-empty,testauto-ok",
	}, Options{})
	res := svc.Search(ctx, SearchParams{Query: "q"})
	if res.IsError {
		t.Fatalf("one failing provider must not fail the query: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if len(q.Providers) != 2 || q.Providers[0] != "testauto-empty" || q.Providers[1] != "testauto-ok" {
		t.Fatalf("providers = %v", q.Providers)
	}
	if len(q.Results) != 1 || q.Results[0].URL != "https://example.com/ok" {
		t.Fatalf("unexpected results: %+v", q.Results)
	}
	for _, want := range []string{"ok answer", "## Provider errors", "Failer:** provider exploded"} {
		if !strings.Contains(q.Answer, want) {
			t.Fatalf("aggregate answer missing %q: %q", want, q.Answer)
		}
	}
	if strings.Contains(q.Answer, "should not be called") {
		t.Fatalf("an unavailable provider must never run: %q", q.Answer)
	}

	svcFail := newTestService(t, MapConfig{KeySearchProviders: "testauto-unavail,testauto-fail"}, Options{})
	resFail := svcFail.Search(ctx, SearchParams{Query: "q"})
	if !resFail.IsError || !strings.Contains(resFail.Error, "All search providers failed") || !strings.Contains(resFail.Error, "provider exploded") {
		t.Fatalf("expected all-failed error, got isError=%v error=%q", resFail.IsError, resFail.Error)
	}
	if strings.Contains(resFail.Error, "Unavailable") {
		t.Fatalf("an unavailable provider must be skipped silently: %q", resFail.Error)
	}
	if resFail.StructuredContent == nil || len(resFail.StructuredContent.Queries) != 1 || resFail.StructuredContent.Queries[0].Error == nil {
		t.Fatalf("all-failed search must keep the structured query error")
	}

	svcEmpty := newTestService(t, MapConfig{KeySearchProviders: "testauto-unavail,testauto-empty"}, Options{})
	resEmpty := svcEmpty.Search(ctx, SearchParams{Query: "q"})
	if resEmpty.IsError {
		t.Fatalf("an empty but successful provider must not be an error: %s", resEmpty.Error)
	}
	emptyQuery := resEmpty.StructuredContent.Queries[0]
	if len(emptyQuery.Providers) != 1 || emptyQuery.Providers[0] != "testauto-empty" || emptyQuery.Error != nil || len(emptyQuery.Results) != 0 {
		t.Fatalf("unexpected empty result: %+v", emptyQuery)
	}
}

// Every enabled provider runs for the query; results merge in provider order,
// duplicate URLs collapse, the domain filter applies to the merged list, and
// one provider's failure lands in its own section instead of failing the query.
func TestSearchAggregationMergeDedupAndDomains(t *testing.T) {
	ctx := context.Background()
	registerTestSearchProvider(t, "testagg-a", "Alpha", nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{
			Answer: "answer A",
			Results: []SearchHit{
				{Title: "A1", URL: "https://a.test/1", Snippet: "a1"},
				{Title: "A2", URL: "https://a.test/2", Snippet: "a2"},
				{Title: "Blocked", URL: "https://blocked.test/x", Snippet: "no"},
			},
		}, nil
	})
	registerTestSearchProvider(t, "testagg-b", "Beta", nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{}, errors.New("beta failed")
	})
	registerTestSearchProvider(t, "testagg-c", "Gamma", func(context.Context, *Service) bool { return true }, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{
			Answer: "answer C",
			Results: []SearchHit{
				{Title: "A2 dup", URL: "https://a.test/2", Snippet: "dup"},
				{Title: "C3", URL: "https://c.test/3", Snippet: "c3"},
			},
			InlineContent: []inlineContent{{URL: "https://c.test/3", Title: "C3", Content: "c content"}},
		}, nil
	})

	svc := newTestService(t, MapConfig{KeySearchProviders: "testagg-a,testagg-b,testagg-c"}, Options{})
	res := svc.Search(ctx, SearchParams{
		Query:        "q",
		DomainFilter: []string{"a.test", "c.test"},
	})
	if res.IsError {
		t.Fatalf("partial failure must not be a tool error: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if len(q.Providers) != 2 || q.Providers[0] != "testagg-a" || q.Providers[1] != "testagg-c" {
		t.Fatalf("providers = %v", q.Providers)
	}
	if q.Error != nil {
		t.Fatalf("unexpected query error: %v", *q.Error)
	}
	var urls []string
	for _, h := range q.Results {
		urls = append(urls, h.URL)
	}
	want := []string{"https://a.test/1", "https://a.test/2", "https://c.test/3"}
	if strings.Join(urls, ",") != strings.Join(want, ",") {
		t.Fatalf("aggregated results = %v, want %v", urls, want)
	}
	for _, part := range []string{"## Alpha", "answer A", "## Gamma", "answer C", "## Provider errors", "Beta:** beta failed"} {
		if !strings.Contains(q.Answer, part) {
			t.Fatalf("aggregate answer missing %q: %q", part, q.Answer)
		}
	}

	// The merged list is truncated to the requested count.
	resShort := svc.Search(ctx, SearchParams{Query: "q", NumResults: 2, DomainFilter: []string{"a.test", "c.test"}})
	if resShort.IsError {
		t.Fatalf("unexpected error: %s", resShort.Error)
	}
	if got := resShort.StructuredContent.Queries[0].Results; len(got) != 2 || got[1].URL != "https://a.test/2" {
		t.Fatalf("numResults must truncate the merged list: %+v", got)
	}

	// Inline content only reaches the text when the caller asked for it.
	resContent := svc.Search(ctx, SearchParams{Query: "q", IncludeContent: true})
	if resContent.IsError {
		t.Fatalf("unexpected error: %s", resContent.Error)
	}
	if !strings.Contains(contentText(resContent), "## Inline content") || !strings.Contains(contentText(resContent), "c content") {
		t.Fatalf("inline content missing from text: %q", contentText(resContent))
	}

	// A single contributing provider reads as a plain answer with no labels.
	svcOne := newTestService(t, MapConfig{KeySearchProviders: "testagg-a"}, Options{})
	resOne := svcOne.Search(ctx, SearchParams{Query: "q"})
	if resOne.IsError {
		t.Fatalf("unexpected error: %s", resOne.Error)
	}
	if got := resOne.StructuredContent.Queries[0].Answer; got != "answer A" {
		t.Fatalf("single provider answer = %q, want the plain answer", got)
	}

	registerTestSearchProvider(t, "testagg-off", "Off", func(context.Context, *Service) bool { return false }, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
		return providerSearchResponse{}, errors.New("not available")
	})
	svcNone := newTestService(t, MapConfig{KeySearchProviders: "testagg-off"}, Options{})
	resNone := svcNone.Search(ctx, SearchParams{Query: "q"})
	if !resNone.IsError || !strings.Contains(resNone.Error, "No enabled search provider is usable") {
		t.Fatalf("all unavailable should error, got isError=%v error=%q", resNone.IsError, resNone.Error)
	}
}

func TestSearchQueryConcurrencyCapAndCancellation(t *testing.T) {
	ctx := context.Background()
	var active int32
	var maxActive int32
	entered := make(chan string, 16)
	release := make(chan struct{})
	registerTestSearchProvider(t, "testconc", "Concurrent", nil, func(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
		cur := atomic.AddInt32(&active, 1)
		for {
			prev := atomic.LoadInt32(&maxActive)
			if cur <= prev || atomic.CompareAndSwapInt32(&maxActive, prev, cur) {
				break
			}
		}
		defer atomic.AddInt32(&active, -1)
		entered <- query
		select {
		case <-release:
		case <-ctx.Done():
			return providerSearchResponse{}, ctx.Err()
		}
		return providerSearchResponse{
			Answer:  "ok " + query,
			Results: []SearchHit{{Title: query, URL: "https://example.com/" + query, Snippet: "s"}},
		}, nil
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testconc"}, Options{})
	done := make(chan SearchResult, 1)
	queries := []string{"q1", "q2", "q3", "q4", "q5"}
	go func() {
		done <- svc.Search(ctx, SearchParams{Queries: queries})
	}()
	for i := 0; i < 3; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for %d-th concurrent provider call", i+1)
		}
	}
	select {
	case extra := <-entered:
		t.Fatalf("fourth query entered provider concurrently: %s", extra)
	case <-time.After(60 * time.Millisecond):
	}
	close(release)
	var res SearchResult
	select {
	case res = <-done:
	case <-time.After(2 * time.Second):
		t.Fatalf("Search did not finish after release")
	}
	if res.IsError {
		t.Fatalf("Search error: %s", res.Error)
	}
	if got := atomic.LoadInt32(&maxActive); got != 3 {
		t.Fatalf("max concurrent queries = %d, want 3", got)
	}
	if len(res.StructuredContent.Queries) != len(queries) {
		t.Fatalf("queries = %d, want %d", len(res.StructuredContent.Queries), len(queries))
	}
	for _, q := range res.StructuredContent.Queries {
		if q.Error != nil {
			t.Fatalf("query %q failed: %s", q.Query, *q.Error)
		}
	}

	started := make(chan struct{})
	var startOnce sync.Once
	registerTestSearchProvider(t, "testcancel", "Cancel", nil, func(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
		startOnce.Do(func() { close(started) })
		<-ctx.Done()
		return providerSearchResponse{}, ctx.Err()
	})
	svcCancel := newTestService(t, MapConfig{KeySearchProviders: "testcancel"}, Options{})
	cctx, cancel := context.WithCancel(context.Background())
	cancelDone := make(chan SearchResult, 1)
	go func() {
		cancelDone <- svcCancel.Search(cctx, SearchParams{Query: "blocked"})
	}()
	<-started
	cancel()
	select {
	case res := <-cancelDone:
		if !res.IsError || !strings.Contains(res.Error, "Aborted") {
			t.Fatalf("expected aborted error, got isError=%v error=%q", res.IsError, res.Error)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("Search did not return after context cancellation")
	}

	registerTestSearchProvider(t, "testslow", "Slow", nil, func(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
		<-ctx.Done()
		return providerSearchResponse{}, errors.New("slow provider timed out")
	})
	svcSlow := newTestService(t, MapConfig{
		KeySearchProviders: "testslow",
		KeySearchTimeoutMS: "40",
	}, Options{})
	resSlow := svcSlow.Search(ctx, SearchParams{Query: "q"})
	if !resSlow.IsError || !strings.Contains(resSlow.Error, "slow provider timed out") {
		t.Fatalf("expected timeout error, got isError=%v error=%q", resSlow.IsError, resSlow.Error)
	}
}

func TestSearchNoQueryAndInvalidArgs(t *testing.T) {
	svc := newTestService(t, MapConfig{KeySearchProviders: "tavily"}, Options{})
	ctx := context.Background()
	res := svc.Search(ctx, SearchParams{})
	if !res.IsError || !strings.Contains(res.Error, "No query provided") {
		t.Fatalf("expected no query error: %q", res.Error)
	}
	res2 := svc.Search(ctx, SearchParams{Queries: []string{"   ", ""}})
	if !res2.IsError || !strings.Contains(res2.Error, "No usable query") {
		t.Fatalf("expected no usable query error: %q", res2.Error)
	}
	res3 := svc.SearchTool(ctx, []byte(`{"queries":"[bad json"}`))
	if !res3.IsError || !strings.Contains(res3.Error, "queries must be an array of strings") {
		t.Fatalf("expected stringified array repair error: %q", res3.Error)
	}
	res4 := svc.SearchTool(ctx, []byte(`not json`))
	if !res4.IsError || !strings.Contains(res4.Error, "Invalid web_search arguments") {
		t.Fatalf("expected invalid args error: %q", res4.Error)
	}
	res5 := svc.SearchTool(ctx, []byte(`{"queries":["json array query"],"provider":"tavily"}`))
	if !res5.IsError || !strings.Contains(res5.Error, "API key not found") {
		t.Fatalf("expected missing key error after valid args: %q", res5.Error)
	}
}

func TestSearchCredentialsNotLeaked(t *testing.T) {
	secret := "tvly-super-secret-value-123"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"tavily downstream failure"}`))
	}))
	defer srv.Close()
	var logs strings.Builder
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	svc := newTestService(t, MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  secret,
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
	}, Options{Logger: logger})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	if !res.IsError || !strings.Contains(res.Error, "Tavily API error 500") {
		t.Fatalf("expected upstream error, got isError=%v error=%q", res.IsError, res.Error)
	}
	if strings.Contains(res.Error, secret) || strings.Contains(contentText(res), secret) || strings.Contains(logs.String(), secret) {
		t.Fatalf("credential leaked into result or logs")
	}
	missingSvc := newTestService(t, MapConfig{KeySearchProviders: "brave"}, Options{})
	resMissing := missingSvc.Search(context.Background(), SearchParams{Query: "q"})
	if !resMissing.IsError || !strings.Contains(resMissing.Error, "WEB_TOOLS_BRAVE_API_KEY") {
		t.Fatalf("missing key error should name config key, got %q", resMissing.Error)
	}
}

func contentText(res SearchResult) string {
	if len(res.Content) == 0 {
		return ""
	}
	return res.Content[0].Text
}

func TestDomainFilterHelpers(t *testing.T) {
	if got := normalizeDomain("https://Example.COM/path?x=1"); got != "example.com" {
		t.Fatalf("normalizeDomain URL = %q", got)
	}
	if got := normalizeDomain("-Bad.Example.com"); got != "bad.example.com" {
		t.Fatalf("normalizeDomain negation = %q", got)
	}
	if got := normalizeDomain("localhost"); got != "" {
		t.Fatalf("localhost should not be a domain: %q", got)
	}
	if got := normalizeDomain("not a domain"); got != "" {
		t.Fatalf("spaces should be invalid: %q", got)
	}
	filters := parseDomainFilter([]string{"example.com", "-bad.example.com", "invalid token", "", "sub.test"})
	if len(filters.allowed) != 2 || len(filters.blocked) != 1 {
		t.Fatalf("unexpected parsed filter: %+v", filters)
	}
	hits := []SearchHit{
		{Title: "a", URL: "https://docs.example.com/1"},
		{Title: "b", URL: "https://bad.example.com/1"},
		{Title: "c", URL: "https://sub.test/x"},
		{Title: "d", URL: "https://other.org/x"},
		{Title: "bad url", URL: "::not a url::"},
	}
	filtered := applyDomainFilter(hits, []string{"example.com", "-bad.example.com", "sub.test"})
	if len(filtered) != 2 || filtered[0].URL != "https://docs.example.com/1" || filtered[1].URL != "https://sub.test/x" {
		t.Fatalf("applyDomainFilter = %+v", filtered)
	}
	if got := buildDomainConstrainedQuery("q", []string{"a.com", "b.com", "-bad.com"}, "-"); got != "q site:a.com OR site:b.com -site:bad.com" {
		t.Fatalf("buildDomainConstrainedQuery = %q", got)
	}
}

func TestBlockedIPTable(t *testing.T) {
	blocked := []string{
		"0.0.0.0", "10.1.2.3", "127.0.0.1", "100.64.0.1", "169.254.169.254", // privacy:allow — synthetic test fixture
		"172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", // privacy:allow — synthetic test fixture
		"::", "::1", "fe80::1", "fc00::1", "ff02::1",
	}
	for _, raw := range blocked {
		ip := parseIPForTest(raw)
		if !blockedIP(ip) {
			t.Fatalf("expected %s to be blocked", raw)
		}
	}
	allowed := []string{"8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700::1111"}
	for _, raw := range allowed {
		ip := parseIPForTest(raw)
		if blockedIP(ip) {
			t.Fatalf("expected %s to be public", raw)
		}
	}
}
