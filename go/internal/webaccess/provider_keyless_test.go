package webaccess

// provider_keyless_test.go pins the zero-configuration providers against
// fake upstreams: the request shape each keyless endpoint expects, the
// parsed hits, the always-available rule without a key, and the guarantee
// that errors never carry a credential or the upstream body back

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func keylessConfig(id, base string, extra MapConfig) MapConfig {
	cfg := MapConfig{
		KeySearchProviders:        id,
		providerBaseURLConfig(id): base,
		// The configured base is a loopback test server; the keyless base
		// gate needs the explicit allow-private switch for it, exactly like
		// an operator pointing a provider at a local endpoint.
		KeyAllowPrivateHosts: "true",
	}
	for k, v := range extra {
		cfg[k] = v
	}
	return cfg
}

func firstHit(t *testing.T, res SearchResult) SearchHit {
	t.Helper()
	if res.IsError {
		t.Fatalf("search failed: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if q.Error != nil {
		t.Fatalf("query failed: %s", *q.Error)
	}
	if len(q.Results) == 0 {
		t.Fatalf("no results in %+v", q)
	}
	return q.Results[0]
}

func TestExaWithoutKeyUsesFreeMCPJSON(t *testing.T) {
	var mu sync.Mutex
	var seenPath, seenTools, seenAccept, seenSource, seenCT, seenTool string
	var seenArgs map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := decodeBody(t, r)
		mu.Lock()
		seenPath = r.URL.Path
		seenTools = r.URL.Query().Get("tools")
		seenAccept = r.Header.Get("Accept")
		seenSource = r.Header.Get("x-exa-source")
		seenCT = r.Header.Get("Content-Type")
		if params, ok := body["params"].(map[string]any); ok {
			seenTool, _ = params["name"].(string)
			seenArgs, _ = params["arguments"].(map[string]any)
		}
		mu.Unlock()
		text := "Title: Exa MCP Result\nURL: https://allowed.test/exa-mcp\nText: mcp snippet body\n\nTitle: Second\nURL: https://allowed.test/exa-2\nText: second snippet"
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
		})
	}))
	defer srv.Close()

	svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})
	if !svc.SearchAvailable(context.Background()) {
		t.Fatal("exa without a key must be available via the free MCP endpoint")
	}
	res := svc.Search(context.Background(), SearchParams{Query: "exa mcp query", NumResults: 2, IncludeContent: true})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/exa-mcp" || hit.Title != "Exa MCP Result" || !strings.Contains(hit.Snippet, "mcp snippet") {
		t.Fatalf("hit = %+v", hit)
	}
	if !strings.Contains(contentText(res), "mcp snippet body") {
		t.Fatalf("inline content missing: %q", contentText(res))
	}
	mu.Lock()
	defer mu.Unlock()
	if seenPath != "/mcp" || seenTools != "web_search_exa" || seenTool != "web_search_exa" {
		t.Fatalf("path=%q tools=%q tool=%q", seenPath, seenTools, seenTool)
	}
	if !strings.Contains(seenAccept, "text/event-stream") || seenSource != "agentfacade" || seenCT != "application/json" {
		t.Fatalf("headers accept=%q source=%q ct=%q", seenAccept, seenSource, seenCT)
	}
	if seenArgs["query"] != "exa mcp query" || seenArgs["numResults"].(float64) != 2 {
		t.Fatalf("args = %+v", seenArgs)
	}
}

func TestExaWithoutKeyUsesFreeMCPSSE(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		text := "Title: SSE Result\nURL: https://allowed.test/exa-sse\nText: sse snippet"
		payload, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
		})
		fmt.Fprintf(w, "event: message\ndata: %s\n\n", payload)
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/exa-sse" || !strings.Contains(hit.Snippet, "sse snippet") {
		t.Fatalf("hit = %+v", hit)
	}
}

func TestExaWithKeyKeepsREST(t *testing.T) {
	var mu sync.Mutex
	var seenPath, seenKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenPath = r.URL.Path
		seenKey = r.Header.Get("x-api-key")
		mu.Unlock()
		_, _ = w.Write([]byte(`{"results":[{"title":"REST Result","url":"https://allowed.test/exa-rest","highlights":["rest snippet"],"text":"rest text"}]}`))
	}))
	defer srv.Close()
	cfg := keylessConfig("exa", srv.URL, MapConfig{providerAPIKeyConfig("exa"): "exa-test-key"})
	svc := newTestService(t, cfg, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/exa-rest" {
		t.Fatalf("hit = %+v", hit)
	}
	mu.Lock()
	defer mu.Unlock()
	if seenPath != "/search" || seenKey != "exa-test-key" {
		t.Fatalf("REST path=%q key=%q, want /search with the configured key", seenPath, seenKey)
	}
}

func TestExaMCPErrorClassificationDoesNotLeakContent(t *testing.T) {
	cases := []struct {
		name    string
		payload string
		want    string
	}{
		{"rate limited meta", `{"jsonrpc":"2.0","id":1,"result":{"isError":false,"_meta":{"ai.exa/rateLimited":true},"content":[{"type":"text","text":"RATE-LIMIT-BODY-SECRET"}]}}`, "rate limited"},
		{"isError", `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"TOOL-ERROR-BODY-SECRET"}]}}`, "tool returned an error"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(tc.payload))
			}))
			defer srv.Close()
			svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})
			res := svc.Search(context.Background(), SearchParams{Query: "q"})
			if !res.IsError || !strings.Contains(res.Error, tc.want) {
				t.Fatalf("error = %q, want %q", res.Error, tc.want)
			}
			if strings.Contains(res.Error, "BODY-SECRET") || strings.Contains(contentText(res), "BODY-SECRET") {
				t.Fatalf("error leaked tool content: %q", res.Error)
			}
		})
	}
}

func TestParallelMCPWithoutKeyStructuredAndText(t *testing.T) {
	t.Run("structuredContent JSON", func(t *testing.T) {
		var mu sync.Mutex
		var seenPath, seenUA, seenAccept, seenAuth, seenName string
		var seenObjective, seenQuery string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body := decodeBody(t, r)
			mu.Lock()
			seenPath = r.URL.Path
			seenUA = r.Header.Get("User-Agent")
			seenAccept = r.Header.Get("Accept")
			seenAuth = r.Header.Get("Authorization")
			if params, ok := body["params"].(map[string]any); ok {
				seenName, _ = params["name"].(string)
				if args, ok := params["arguments"].(map[string]any); ok {
					seenObjective, _ = args["objective"].(string)
					if queries, ok := args["search_queries"].([]any); ok && len(queries) > 0 {
						seenQuery, _ = queries[0].(string)
					}
				}
			}
			mu.Unlock()
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"answer":"pm answer","results":[{"title":"PM Result","url":"https://allowed.test/pm","excerpts":["excerpt one","excerpt two"]}]},"content":[{"type":"text","text":"ignored"}]}}`))
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("parallel-mcp", srv.URL, nil), Options{})
		if !svc.SearchAvailable(context.Background()) {
			t.Fatal("parallel-mcp without a key must be available")
		}
		res := svc.Search(context.Background(), SearchParams{Query: "pm query", DomainFilter: []string{"allowed.test"}, RecencyFilter: "week", IncludeContent: true})
		hit := firstHit(t, res)
		if hit.URL != "https://allowed.test/pm" || !strings.Contains(hit.Snippet, "excerpt one") {
			t.Fatalf("hit = %+v", hit)
		}
		if got := res.StructuredContent.Queries[0].Answer; !strings.Contains(got, "pm answer") {
			t.Fatalf("answer = %q, want structured answer", got)
		}
		if !strings.Contains(contentText(res), "excerpt one") {
			t.Fatalf("inline content missing: %q", contentText(res))
		}
		mu.Lock()
		defer mu.Unlock()
		if seenPath != "/mcp" || seenUA != "agentfacade" || !strings.Contains(seenAccept, "text/event-stream") || seenAuth != "" {
			t.Fatalf("path=%q ua=%q accept=%q auth=%q", seenPath, seenUA, seenAccept, seenAuth)
		}
		if seenName != "web_search" || seenObjective != "pm query" || !strings.Contains(seenQuery, "site:allowed.test") || !strings.Contains(seenQuery, "recency:week") {
			t.Fatalf("name=%q objective=%q query=%q", seenName, seenObjective, seenQuery)
		}
	})
	t.Run("SSE text JSON results with key", func(t *testing.T) {
		var mu sync.Mutex
		var seenAuth string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			seenAuth = r.Header.Get("Authorization")
			mu.Unlock()
			w.Header().Set("Content-Type", "text/event-stream")
			text := `{"answer":"sse answer","results":[{"title":"SSE PM","url":"https://allowed.test/pm-sse","snippet":"sse snippet"}]}`
			payload, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": 1,
				"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
			})
			fmt.Fprintf(w, "data: %s\n\n", payload)
		}))
		defer srv.Close()
		cfg := keylessConfig("parallel-mcp", srv.URL, MapConfig{providerAPIKeyConfig("parallel-mcp"): "pm-test-key"})
		svc := newTestService(t, cfg, Options{})
		res := svc.Search(context.Background(), SearchParams{Query: "q", Objective: "find things"})
		hit := firstHit(t, res)
		if hit.URL != "https://allowed.test/pm-sse" {
			t.Fatalf("hit = %+v", hit)
		}
		mu.Lock()
		defer mu.Unlock()
		if seenAuth != "Bearer pm-test-key" {
			t.Fatalf("auth = %q", seenAuth)
		}
	})
	t.Run("text blocks", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			text := "Title: Text PM\nURL: https://allowed.test/pm-text\nExcerpts: block excerpt"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
			})
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("parallel-mcp", srv.URL, nil), Options{})
		hit := firstHit(t, svc.Search(context.Background(), SearchParams{Query: "q"}))
		if hit.URL != "https://allowed.test/pm-text" || !strings.Contains(hit.Snippet, "block excerpt") {
			t.Fatalf("hit = %+v", hit)
		}
	})
}

func TestKeenableKeylessAndKeyedPaths(t *testing.T) {
	run := func(t *testing.T, withKey bool) (SearchResult, map[string]any, string, string) {
		var mu sync.Mutex
		var seenPath, seenTitle, seenKey string
		var seenBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			seenPath = r.URL.Path
			seenTitle = r.Header.Get("X-Keenable-Title")
			seenKey = r.Header.Get("X-API-Key")
			seenBody = decodeBody(t, r)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"results":[{"title":"K One","url":"https://allowed.test/k1","snippet":"k snippet","description":"k desc"},{"title":"K Two","url":"https://allowed.test/k2","description":"only description"}]}`))
		}))
		defer srv.Close()
		extra := MapConfig{}
		if withKey {
			extra[providerAPIKeyConfig("keenable")] = "keenable-test-key"
		}
		svc := newTestService(t, keylessConfig("keenable", srv.URL, extra), Options{})
		res := svc.Search(context.Background(), SearchParams{
			Query: "k query", NumResults: 2, DomainFilter: []string{"allowed.test"},
			RecencyFilter: "month", Objective: "k objective",
		})
		mu.Lock()
		defer mu.Unlock()
		return res, seenBody, seenTitle, seenPath + "|" + seenKey
	}
	t.Run("without key uses public endpoint", func(t *testing.T) {
		res, body, title, pathKey := run(t, false)
		hit := firstHit(t, res)
		if hit.Snippet != "k snippet" {
			t.Fatalf("snippet preference = %+v", hit)
		}
		q := res.StructuredContent.Queries[0]
		if len(q.Results) != 2 || q.Results[1].Snippet != "only description" {
			t.Fatalf("description fallback = %+v", q.Results)
		}
		if title != "agentfacade" || pathKey != "/v1/search/public|" {
			t.Fatalf("title=%q pathKey=%q", title, pathKey)
		}
		if body["query"] != "k query" || body["max_results"].(float64) != 2 || body["snippet_max_length"].(float64) != 500 || body["site"] != "allowed.test" || body["objective"] != "k objective" {
			t.Fatalf("body = %+v", body)
		}
		if _, ok := body["published_after"]; !ok {
			t.Fatalf("published_after missing: %+v", body)
		}
	})
	t.Run("with key uses authed endpoint", func(t *testing.T) {
		res, _, _, pathKey := run(t, true)
		_ = firstHit(t, res)
		if pathKey != "/v1/search|keenable-test-key" {
			t.Fatalf("pathKey = %q", pathKey)
		}
	})
	t.Run("429 without key names the keyless limit", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"slow down"}`))
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("keenable", srv.URL, nil), Options{})
		res := svc.Search(context.Background(), SearchParams{Query: "q"})
		if !res.IsError || !strings.Contains(res.Error, "keyless rate limit") {
			t.Fatalf("error = %q, want keyless rate limit hint", res.Error)
		}
	})
}

func TestAnySearchKeylessClampsAndParses(t *testing.T) {
	var mu sync.Mutex
	var seenBody map[string]any
	var seenAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenBody = decodeBody(t, r)
		seenAuth = r.Header.Get("Authorization")
		mu.Unlock()
		if r.URL.Path != "/v1/search" {
			t.Errorf("path = %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"results":[{"title":"AS Result","url":"https://allowed.test/as","snippet":"as snippet","content":"as full content"}]}}`))
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("anysearch", srv.URL, nil), Options{})
	if !svc.SearchAvailable(context.Background()) {
		t.Fatal("anysearch without a key must be available")
	}
	res := svc.Search(context.Background(), SearchParams{Query: "as query", NumResults: 20, IncludeContent: true})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/as" || hit.Snippet != "as snippet" {
		t.Fatalf("hit = %+v", hit)
	}
	if !strings.Contains(contentText(res), "as full content") {
		t.Fatalf("inline content missing: %q", contentText(res))
	}
	mu.Lock()
	defer mu.Unlock()
	if seenAuth != "" || seenBody["query"] != "as query" || seenBody["max_results"].(float64) != 10 {
		t.Fatalf("auth=%q body=%+v, want no auth and max_results clamped to 10", seenAuth, seenBody)
	}
}

func TestAnySearchWithKeyAndErrorCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer as-test-key" {
			t.Errorf("auth = %q", r.Header.Get("Authorization"))
		}
		_, _ = w.Write([]byte(`{"code":1,"message":"bad as request as-test-key as query"}`))
	}))
	defer srv.Close()
	cfg := keylessConfig("anysearch", srv.URL, MapConfig{providerAPIKeyConfig("anysearch"): "as-test-key"})
	svc := newTestService(t, cfg, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "as query"})
	if !res.IsError || !strings.Contains(res.Error, "bad as request") {
		t.Fatalf("error = %q", res.Error)
	}
	if strings.Contains(res.Error, "as-test-key") || strings.Contains(res.Error, "as query") {
		t.Fatalf("error leaked secret or query: %q", res.Error)
	}
}

func TestDegoogKeylessFoldsDomainsAndFiltersLocally(t *testing.T) {
	var mu sync.Mutex
	var seenBody map[string]any
	var seenAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenBody = decodeBody(t, r)
		seenAuth = r.Header.Get("Authorization")
		mu.Unlock()
		if r.URL.Path != "/api/search" {
			t.Errorf("path = %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"results":[{"title":"Out","url":"https://out.test/o","snippet":"out"},{"title":"In","url":"https://allowed.test/in","snippet":"in snippet","content":"in content"}]}`))
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("degoog", srv.URL, nil), Options{})
	if !svc.SearchAvailable(context.Background()) {
		t.Fatal("degoog without configuration must be available")
	}
	res := svc.Search(context.Background(), SearchParams{
		Query: "dg query", NumResults: 1, DomainFilter: []string{"allowed.test", "-out.test"}, RecencyFilter: "week", IncludeContent: true,
	})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/in" {
		t.Fatalf("hit = %+v, want the in-domain hit ahead of truncation", hit)
	}
	mu.Lock()
	query, _ := seenBody["query"].(string)
	if seenAuth != "" || seenBody["type"] != "web" || seenBody["page"].(float64) != 1 || seenBody["time"] != "week" || !strings.Contains(query, "site:allowed.test") || !strings.Contains(query, "-site:out.test") {
		t.Fatalf("auth=%q body=%+v", seenAuth, seenBody)
	}
	mu.Unlock()
	// with a key the same endpoint carries the bearer credential: the lock
	// must be released first or the fake upstream deadlocks against it
	cfg := keylessConfig("degoog", srv.URL, MapConfig{providerAPIKeyConfig("degoog"): "dg-test-key"})
	svcKey := newTestService(t, cfg, Options{})
	resKey := svcKey.Search(context.Background(), SearchParams{Query: "dg query"})
	_ = firstHit(t, resKey)
	mu.Lock()
	defer mu.Unlock()
	if seenAuth != "Bearer dg-test-key" {
		t.Fatalf("keyed auth = %q", seenAuth)
	}
}

func TestKeylessProvidersAlwaysAvailableWithoutKey(t *testing.T) {
	for _, id := range []string{"exa", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"} {
		t.Run(id, func(t *testing.T) {
			svc := newTestService(t, keylessConfig(id, "https://example.invalid", nil), Options{})
			if !svc.SearchAvailable(context.Background()) {
				t.Fatalf("%s must be available without any key", id)
			}
		})
	}
}

func TestKeylessProviderErrorDoesNotLeakKey(t *testing.T) {
	const secret = "pm-leak-check-secret"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		fmt.Fprintf(w, `{"error":"echo %s for pm query"}`, secret)
	}))
	defer srv.Close()
	cfg := keylessConfig("parallel-mcp", srv.URL, MapConfig{providerAPIKeyConfig("parallel-mcp"): secret})
	svc := newTestService(t, cfg, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "pm query"})
	if !res.IsError {
		t.Fatal("expected upstream 500 to fail")
	}
	if strings.Contains(res.Error, secret) || strings.Contains(res.Error, "pm query") || strings.Contains(contentText(res), secret) {
		t.Fatalf("error leaked secret or query: %q", res.Error)
	}
}

func TestFreshDefaultsHitAllSixKeylessUpstreams(t *testing.T) {
	var mu sync.Mutex
	hits := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Query().Get("q") == "fresh six":
			hits["duckduckgo"]++
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(`<html><body><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fddg.test%2F1&amp;rut=x">DDG Six</a><a class="result__snippet">ddg six snippet</a></body></html>`))
		case r.URL.Query().Get("tools") == "web_search_exa":
			hits["exa"]++
			text := "Title: Exa Six\nURL: https://exa.test/1\nText: exa six snippet"
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}})
		case r.URL.Path == "/mcp":
			hits["parallel-mcp"]++
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"results":[{"title":"PM Six","url":"https://pm.test/1","excerpts":["pm six snippet"]}]}}}`))
		case r.URL.Path == "/v1/search/public":
			hits["keenable"]++
			_, _ = w.Write([]byte(`{"results":[{"title":"K Six","url":"https://k.test/1","snippet":"k six snippet"}]}`))
		case r.URL.Path == "/v1/search":
			hits["anysearch"]++
			_, _ = w.Write([]byte(`{"code":0,"data":{"results":[{"title":"AS Six","url":"https://as.test/1","snippet":"as six snippet"}]}}`))
		case r.URL.Path == "/api/search":
			hits["degoog"]++
			_, _ = w.Write([]byte(`{"results":[{"title":"DG Six","url":"https://dg.test/1","snippet":"dg six snippet"}]}`))
		default:
			t.Errorf("unexpected fresh-default request %s %s tools=%q", r.Method, r.URL.Path, r.URL.Query().Get("tools"))
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfg := MapConfig{KeyAllowPrivateHosts: "true"}
	for _, id := range DefaultEnabledSearchProviders {
		cfg[providerBaseURLConfig(id)] = srv.URL
	}
	svc := newTestService(t, cfg, Options{})
	ctx := context.Background()
	if got := svc.enabledSearchProviders(ctx); !equalStrings(got, DefaultEnabledSearchProviders) {
		t.Fatalf("fresh enabled = %v, want %v", got, DefaultEnabledSearchProviders)
	}
	if !svc.SearchAvailable(ctx) {
		t.Fatal("fresh install must report search available")
	}
	res := svc.Search(ctx, SearchParams{Query: "fresh six", NumResults: 20})
	if res.IsError {
		t.Fatalf("fresh search failed: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if !equalStrings(q.Providers, DefaultEnabledSearchProviders) {
		t.Fatalf("providers = %v, want all six in default order", q.Providers)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, id := range DefaultEnabledSearchProviders {
		if hits[id] == 0 {
			t.Fatalf("fresh search never reached %s upstream: hits=%v", id, hits)
		}
	}
	// an explicit list still wins: only the named provider runs
	svcExplicit := newTestService(t, MapConfig{
		KeySearchProviders:                  "duckduckgo",
		providerBaseURLConfig("exa"):        srv.URL,
		providerBaseURLConfig("duckduckgo"): srv.URL,
	}, Options{})
	if got := svcExplicit.enabledSearchProviders(ctx); !equalStrings(got, []string{"duckduckgo"}) {
		t.Fatalf("explicit enabled = %v, want only duckduckgo", got)
	}
}

// A REST-shaped configured base (the declared Exa REST default and its
// variants) must never be suffixed into an MCP URL on the REST host: the
// keyless shape belongs on the default MCP host. Bases that already name an
// MCP endpoint, the MCP host itself, and loopback/IP endpoints are honoured.
func TestResolveExaMCPEndpointIgnoresRESTBase(t *testing.T) {
	cases := []struct {
		name       string
		configured string
		want       string
	}{
		{"unset", "", exaMCPEndpoint},
		{"rest host root", "https://api.exa.ai", exaMCPEndpoint},
		{"rest host search path", "https://api.exa.ai/search", exaMCPEndpoint},
		{"declared rest default", "https://api.exa.ai/search", exaMCPEndpoint},
		{"mcp host root", "https://mcp.exa.ai", "https://mcp.exa.ai/mcp"},
		{"mcp host full", "https://mcp.exa.ai/mcp", "https://mcp.exa.ai/mcp"},
		{"custom mcp path", "https://proxy.example.com/mcp", "https://proxy.example.com/mcp"},
		{"custom mcp root path", "https://proxy.example.com/mcp/", "https://proxy.example.com/mcp"},
		{"loopback test server", "http://127.0.0.1:43117", "http://127.0.0.1:43117/mcp"},
		{"localhost test server", "http://localhost:43117", "http://localhost:43117/mcp"},
		{"unparsable", "://bad url", exaMCPEndpoint},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := resolveExaMCPEndpoint(tc.configured); got != tc.want {
				t.Fatalf("resolveExaMCPEndpoint(%q) = %q, want %q", tc.configured, got, tc.want)
			}
		})
	}
}

// The keyless Exa MCP call forwards the category and recency fields the MCP
// tool accepts, and omits them entirely when the request did not set them.
func TestExaWithoutKeyForwardsCategoryAndRecency(t *testing.T) {
	var mu sync.Mutex
	var seenArgs map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := decodeBody(t, r)
		mu.Lock()
		if params, ok := body["params"].(map[string]any); ok {
			seenArgs, _ = params["arguments"].(map[string]any)
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{
				"type": "text",
				"text": "Title: T\nURL: https://allowed.test/x\nText: snippet",
			}}},
		})
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{
		Query: "categorized", NumResults: 1, Category: "news", RecencyFilter: "week",
	})
	hit := firstHit(t, res)
	if hit.URL != "https://allowed.test/x" {
		t.Fatalf("hit = %+v", hit)
	}
	mu.Lock()
	defer mu.Unlock()
	if seenArgs["category"] != "news" {
		t.Fatalf("arguments = %v, want category news forwarded", seenArgs)
	}
	if _, ok := seenArgs["startPublishedDate"]; !ok {
		t.Fatalf("arguments = %v, want startPublishedDate forwarded for week recency", seenArgs)
	}
}

// Numeric success code 200 from AnySearch must be accepted like string "200".
func TestAnySearchNumericSuccessCode200(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"code":200,"data":{"results":[{"title":"AS","url":"https://as.test/1","snippet":"as snippet"}]}}`))
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("anysearch", srv.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q", NumResults: 1})
	hit := firstHit(t, res)
	if hit.URL != "https://as.test/1" {
		t.Fatalf("hit = %+v, want the AnySearch result behind numeric code 200", hit)
	}
}

func TestUpstreamCodeKindClassification(t *testing.T) {
	cases := []struct {
		code     any
		wantKind ProviderErrorKind
		wantCode int
	}{
		{float64(401), ProviderErrorAuth, 401},
		{float64(403), ProviderErrorAuth, 403},
		{float64(402), ProviderErrorQuota, 402},
		{float64(429), ProviderErrorRateLimit, 429},
		{float64(408), ProviderErrorTimeout, 408},
		{float64(503), ProviderErrorTransient, 503},
		{"401", ProviderErrorAuth, 401},
		{"-32000", ProviderErrorInvalidResponse, 0},
		{float64(-32000), ProviderErrorInvalidResponse, 0},
		{float64(1001), ProviderErrorInvalidResponse, 0},
		{"not-a-code", ProviderErrorInvalidResponse, 0},
		{true, ProviderErrorInvalidResponse, 0},
	}
	for _, tc := range cases {
		kind, status := upstreamCodeKind(tc.code)
		if kind != tc.wantKind || status != tc.wantCode {
			t.Fatalf("upstreamCodeKind(%v) = %s/%d, want %s/%d", tc.code, kind, status, tc.wantKind, tc.wantCode)
		}
	}
}

// An MCP JSON-RPC error carrying an HTTP-shaped code classifies by that
// code instead of flattening to a generic invalid response.
func TestMCPFailureClassifiesRPCErrorCode(t *testing.T) {
	root := map[string]any{"error": map[string]any{"code": float64(401), "message": "bad credential"}}
	err := mcpFailure("Exa", root, "query", "")
	pe := providerErrorOf(err)
	if pe.Kind != ProviderErrorAuth || pe.Status != 401 {
		t.Fatalf("mcpFailure kind/status = %s/%d, want auth/401 (err=%v)", pe.Kind, pe.Status, err)
	}
	root = map[string]any{"error": map[string]any{"code": float64(429), "message": "slow down"}}
	pe = providerErrorOf(mcpFailure("Parallel", root, "query", ""))
	if pe.Kind != ProviderErrorRateLimit || pe.Status != 429 {
		t.Fatalf("mcpFailure kind/status = %s/%d, want rate_limit/429", pe.Kind, pe.Status)
	}
}

// Parallel inline content is generated after truncation: a hit dropped by
// the result cap must not leave its inline body behind.
func TestParallelInlineContentDroppedWithTruncatedHit(t *testing.T) {
	root := map[string]any{
		"result": map[string]any{
			"structuredContent": map[string]any{
				"results": []any{
					map[string]any{"title": "One", "url": "https://p.test/1", "snippet": "s1", "excerpts": []any{"body one"}},
					map[string]any{"title": "Two", "url": "https://p.test/2", "snippet": "s2", "excerpts": []any{"body two"}},
					map[string]any{"title": "Three", "url": "https://p.test/3", "snippet": "s3", "excerpts": []any{"body three"}},
				},
			},
		},
	}
	resp, err := parseParallelMCPResult("Parallel", root, SearchRequest{Query: "q", NumResults: 1, IncludeContent: true})
	if err != nil {
		t.Fatalf("parseParallelMCPResult: %v", err)
	}
	if len(resp.Results) != 1 || resp.Results[0].URL != "https://p.test/1" {
		t.Fatalf("results = %+v, want only the first hit", resp.Results)
	}
	if len(resp.InlineContent) != 1 || resp.InlineContent[0].URL != "https://p.test/1" {
		t.Fatalf("inline content = %+v, want only the surviving first hit", resp.InlineContent)
	}
}

// A keyless provider whose configured base targets a private address is
// refused before any request leaves, unless private hosts are allowed.
func TestKeylessPrivateBaseBlocked(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte(`{"results":[]}`))
	}))
	defer srv.Close()
	cfg := keylessConfig("degoog", srv.URL, MapConfig{KeyAllowPrivateHosts: "false"})
	svc := newTestService(t, cfg, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	if !res.IsError {
		t.Fatalf("search against a private configured base must be refused, got %+v", res)
	}
	if hits.Load() != 0 {
		t.Fatalf("private upstream contacted %d times despite the base gate", hits.Load())
	}
}

// The shared provider client never follows a redirect: a 302 to a second
// host surfaces as a failure and the redirect target is never contacted.
func TestProviderClientDoesNotFollowRedirect(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		_, _ = w.Write([]byte(`{"results":[]}`))
	}))
	defer target.Close()
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/api/search", http.StatusFound)
	}))
	defer redirector.Close()
	svc := newTestService(t, keylessConfig("degoog", redirector.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	if !res.IsError {
		t.Fatalf("a redirect-only upstream must fail, got %+v", res)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target contacted %d times; provider client must not follow redirects", targetHits.Load())
	}
}
