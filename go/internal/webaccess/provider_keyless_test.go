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
	"unicode/utf8"
)

func keylessConfig(id, base string, extra MapConfig) MapConfig {
	cfg := MapConfig{
		KeySearchProviders:        id,
		providerBaseURLConfig(id): base,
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
	// IncludeContent selects the advanced tool, whose structured hits
	// carry no snippet: the bounded body lives in the answer instead and
	// the full text only in inline content
	if hit.URL != "https://allowed.test/exa-mcp" || hit.Title != "Exa MCP Result" || hit.Snippet != "" {
		t.Fatalf("hit = %+v", hit)
	}
	if got := res.StructuredContent.Queries[0].Answer; !strings.Contains(got, "mcp snippet body\nSource: Exa MCP Result (https://allowed.test/exa-mcp)") {
		t.Fatalf("answer = %q, want bounded body with its source line", got)
	}
	if !strings.Contains(contentText(res), "mcp snippet body") {
		t.Fatalf("inline content missing: %q", contentText(res))
	}
	mu.Lock()
	defer mu.Unlock()
	if seenPath != "/mcp" || seenTools != "web_search_advanced_exa" || seenTool != "web_search_advanced_exa" {
		t.Fatalf("path=%q tools=%q tool=%q", seenPath, seenTools, seenTool)
	}
	if !strings.Contains(seenAccept, "text/event-stream") || seenSource != "agentfacade" || seenCT != "application/json" {
		t.Fatalf("headers accept=%q source=%q ct=%q", seenAccept, seenSource, seenCT)
	}
	if seenArgs["query"] != "exa mcp query" || seenArgs["numResults"].(float64) != 2 || seenArgs["type"] != "auto" || seenArgs["enableHighlights"] != true || seenArgs["textMaxCharacters"].(float64) != 50000 {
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
	// The basic text shape carries its body in the answer, not the snippet
	if hit.URL != "https://allowed.test/exa-sse" || hit.Snippet != "" {
		t.Fatalf("hit = %+v", hit)
	}
	if got := res.StructuredContent.Queries[0].Answer; !strings.Contains(got, "sse snippet\nSource: SSE Result (https://allowed.test/exa-sse)") {
		t.Fatalf("answer = %q, want the SSE body with its source line", got)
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
		// The snippet is only the first excerpt, and the answer is rebuilt
		// from the excerpts rather than copied from the upstream answer field
		if hit.URL != "https://allowed.test/pm" || hit.Snippet != "excerpt one" {
			t.Fatalf("hit = %+v", hit)
		}
		if got := res.StructuredContent.Queries[0].Answer; got != "excerpt one excerpt two\nSource: PM Result (https://allowed.test/pm)" {
			t.Fatalf("answer = %q, want excerpt-built answer without the upstream answer field", got)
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

	cfg := MapConfig{}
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

// A keyless provider whose configured base targets a loopback address works
// with no extra switch: the fake loopback upstream must be contacted.
func TestKeylessPrivateBaseWorksWithoutSwitch(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte(`{"results":[{"title":"DG Private","url":"https://dg.test/private","snippet":"dg private snippet"}]}`))
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("degoog", srv.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	hit := firstHit(t, res)
	if hit.URL != "https://dg.test/private" {
		t.Fatalf("hit = %+v, want the loopback upstream hit", hit)
	}
	if hits.Load() != 1 {
		t.Fatalf("loopback upstream contacted %d times, want 1", hits.Load())
	}
}

// The shared provider client follows redirects like a plain http.Client:
// a 302 to a second host is followed and its payload feeds the search.
func TestProviderClientFollowsRedirect(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		_, _ = w.Write([]byte(`{"results":[{"title":"DG Redirect","url":"https://dg.test/redirect","snippet":"dg redirect snippet"}]}`))
	}))
	defer target.Close()
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/api/search", http.StatusFound)
	}))
	defer redirector.Close()
	svc := newTestService(t, keylessConfig("degoog", redirector.URL, nil), Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	hit := firstHit(t, res)
	if hit.URL != "https://dg.test/redirect" {
		t.Fatalf("hit = %+v, want the redirect target hit", hit)
	}
	if targetHits.Load() != 1 {
		t.Fatalf("redirect target contacted %d times, want 1", targetHits.Load())
	}
}

// runeCount is the test-side length measure because the caps under test
// are rune based and byte length would hide a split multibyte character
func runeCount(s string) int { return utf8.RuneCountInString(s) }

func directProviderSearch(t *testing.T, svc *Service, id string, req SearchRequest) SearchResponse {
	t.Helper()
	p, ok := providerByID(id)
	if !ok {
		t.Fatalf("provider %q not registered", id)
	}
	resp, err := p.Search(context.Background(), svc.callFor(context.Background(), p), req)
	if err != nil {
		t.Fatalf("%s direct search: %v", id, err)
	}
	return resp
}

// firstAnswerSegment returns the body before the first source line of a
// formatted answer segment, which is the part the caps promise to bound
func firstAnswerSegment(answer string) string {
	if cut := strings.Index(answer, "\nSource:"); cut >= 0 {
		return answer[:cut]
	}
	return answer
}

func TestExaMCPTextBlockLongBodyBounded(t *testing.T) {
	body := strings.Repeat("alpha beta gamma\n", 250) + "EXATAILMARKER"
	text := "Title: Long Exa\nURL: https://long.test/exa\nText: " + body + "\n---\nTitle: Highlighted\nURL: https://long.test/hl\nHighlights:\n- highlighted first line\n- highlighted second line\n---\n"
	var mu sync.Mutex
	var tools []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqBody := decodeBody(t, r)
		mu.Lock()
		if params, ok := reqBody["params"].(map[string]any); ok {
			name, _ := params["name"].(string)
			tools = append(tools, name)
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
		})
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})

	res := svc.Search(context.Background(), SearchParams{Query: "long exa", NumResults: 2})
	hit := firstHit(t, res)
	if hit.Snippet != "" {
		t.Fatalf("Exa MCP hit snippet = %q, want empty for text-block results", hit.Snippet)
	}
	answer := res.StructuredContent.Queries[0].Answer
	if runeCount(firstAnswerSegment(answer)) != 500 {
		t.Fatalf("first answer segment = %d runes, want the 500 rune cap: %q", runeCount(firstAnswerSegment(answer)), answer)
	}
	if !strings.Contains(answer, "Source: Long Exa (https://long.test/exa)") {
		t.Fatalf("answer missing its source line: %q", answer)
	}
	if strings.Contains(answer, "EXATAILMARKER") || strings.Contains(contentText(res), "EXATAILMARKER") {
		t.Fatalf("answer or text carried the full page tail past the cap")
	}
	if !strings.Contains(answer, "- highlighted first line - highlighted second line") {
		t.Fatalf("answer missing the Highlights body: %q", answer)
	}
	if strings.Contains(answer, "---") {
		t.Fatalf("answer kept the block separator: %q", answer)
	}

	resFull := svc.Search(context.Background(), SearchParams{Query: "long exa", NumResults: 2, IncludeContent: true})
	answerFull := resFull.StructuredContent.Queries[0].Answer
	if runeCount(firstAnswerSegment(answerFull)) != 500 || strings.Contains(answerFull, "EXATAILMARKER") {
		t.Fatalf("includeContent answer escaped the cap: %q", answerFull)
	}
	if !strings.Contains(contentText(resFull), "EXATAILMARKER") {
		t.Fatalf("includeContent inline content lost the full body tail")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(tools) != 2 || tools[0] != "web_search_exa" || tools[1] != "web_search_advanced_exa" {
		t.Fatalf("tools = %v, want basic without filters and advanced with includeContent", tools)
	}
}

func TestExaMCPJSONShapeBounded(t *testing.T) {
	highlights := strings.Repeat("highlight word ", 200) + "HLTAILMARKER"
	fullText := strings.Repeat("full text word ", 300) + "TEXTTAILMARKER"
	payload, err := json.Marshal(map[string]any{"results": []any{
		map[string]any{"title": "JSON Exa", "url": "https://long.test/json", "highlights": []any{highlights, "second hl"}, "text": fullText},
		map[string]any{"title": "Text Only", "url": "https://long.test/textonly", "text": strings.Repeat("textonly word ", 200) + "TEXTONLYTAIL"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": string(payload)}}},
		})
	}))
	defer srv.Close()
	svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})

	res := svc.Search(context.Background(), SearchParams{Query: "json exa", NumResults: 2})
	hit := firstHit(t, res)
	if hit.Snippet != "" {
		t.Fatalf("JSON Exa hit snippet = %q, want empty", hit.Snippet)
	}
	answer := res.StructuredContent.Queries[0].Answer
	if runeCount(firstAnswerSegment(answer)) != 500 {
		t.Fatalf("first answer segment = %d runes, want 500: %q", runeCount(firstAnswerSegment(answer)), answer)
	}
	if strings.Contains(answer, "HLTAILMARKER") || strings.Contains(answer, "TEXTONLYTAIL") {
		t.Fatalf("JSON answer carried a body tail past the cap: %q", answer)
	}
	if !strings.Contains(answer, "Source: JSON Exa (https://long.test/json)") {
		t.Fatalf("answer missing its source line: %q", answer)
	}

	resFull := svc.Search(context.Background(), SearchParams{Query: "json exa", NumResults: 2, IncludeContent: true})
	if !strings.Contains(contentText(resFull), "TEXTTAILMARKER") {
		t.Fatalf("includeContent inline content lost the JSON text tail")
	}
	if strings.Contains(resFull.StructuredContent.Queries[0].Answer, "HLTAILMARKER") {
		t.Fatalf("includeContent answer escaped the cap")
	}
}

func TestExaAdvancedFallbackRules(t *testing.T) {
	run := func(t *testing.T, advancedStatus int) (SearchResult, []string, []map[string]any) {
		var mu sync.Mutex
		var tools []string
		var allArgs []map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body := decodeBody(t, r)
			var name string
			var args map[string]any
			if params, ok := body["params"].(map[string]any); ok {
				name, _ = params["name"].(string)
				args, _ = params["arguments"].(map[string]any)
			}
			mu.Lock()
			tools = append(tools, name)
			allArgs = append(allArgs, args)
			mu.Unlock()
			if name == "web_search_advanced_exa" {
				w.WriteHeader(advancedStatus)
				_, _ = w.Write([]byte(`{"error":"advanced failed"}`))
				return
			}
			text := "Title: Basic Fallback\nURL: https://allowed.test/basic\nText: basic fallback body"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": 1,
				"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}},
			})
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("exa", srv.URL, nil), Options{})
		res := svc.Search(context.Background(), SearchParams{
			Query: "filtered exa", NumResults: 3,
			DomainFilter:  []string{"allowed.test", "-blocked.test"},
			RecencyFilter: "week", Category: "news",
		})
		mu.Lock()
		defer mu.Unlock()
		return res, tools, allArgs
	}

	t.Run("advanced 500 falls back to basic with folded query", func(t *testing.T) {
		res, tools, allArgs := run(t, http.StatusInternalServerError)
		hit := firstHit(t, res)
		if hit.URL != "https://allowed.test/basic" {
			t.Fatalf("hit = %+v, want the basic fallback hit", hit)
		}
		if len(tools) != 2 || tools[0] != "web_search_advanced_exa" || tools[1] != "web_search_exa" {
			t.Fatalf("tools = %v, want advanced then basic", tools)
		}
		advanced := allArgs[0]
		include, _ := advanced["includeDomains"].([]any)
		exclude, _ := advanced["excludeDomains"].([]any)
		if advanced["query"] != "filtered exa" || advanced["type"] != "auto" || advanced["category"] != "news" || advanced["enableHighlights"] != true || advanced["textMaxCharacters"].(float64) != 3000 || len(include) != 1 || include[0] != "allowed.test" || len(exclude) != 1 || exclude[0] != "blocked.test" {
			t.Fatalf("advanced args = %+v", advanced)
		}
		if _, ok := advanced["startPublishedDate"]; !ok {
			t.Fatalf("advanced args missing startPublishedDate: %+v", advanced)
		}
		basic := allArgs[1]
		query, _ := basic["query"].(string)
		if !strings.Contains(query, "site:allowed.test") || !strings.Contains(query, "-site:blocked.test") || !strings.Contains(query, "past week") || !strings.Contains(query, "news") {
			t.Fatalf("basic query = %q, want domain, recency and category folded in", query)
		}
		if _, ok := basic["category"]; ok {
			t.Fatalf("basic args carried a structured category: %+v", basic)
		}
	})

	t.Run("advanced 429 does not fall back", func(t *testing.T) {
		res, tools, _ := run(t, http.StatusTooManyRequests)
		if !res.IsError {
			t.Fatalf("advanced 429 must fail the search, got %+v", res.StructuredContent)
		}
		if len(tools) != 1 || tools[0] != "web_search_advanced_exa" {
			t.Fatalf("tools = %v, want only the advanced attempt", tools)
		}
	})
}

func TestParallelLongExcerptsBounded(t *testing.T) {
	excerpt := strings.Repeat("excerpt word ", 250) + "EXCERPTTAIL"
	root := map[string]any{
		"result": map[string]any{
			"structuredContent": map[string]any{
				"answer": strings.Repeat("upstream answer ", 200) + "UPSTREAMTAIL",
				"results": []any{
					map[string]any{"url": "https://p.test/long", "excerpts": []any{excerpt, "second excerpt"}},
					map[string]any{"title": "Titled", "url": "https://p.test/two", "excerpts": []any{"short body"}},
				},
			},
		},
	}
	resp, err := parseParallelMCPResult("Parallel", root, SearchRequest{Query: "q", NumResults: 2, IncludeContent: true})
	if err != nil {
		t.Fatalf("parseParallelMCPResult: %v", err)
	}
	if len(resp.Results) != 2 {
		t.Fatalf("results = %+v, want both hits", resp.Results)
	}
	if got := runeCount(resp.Results[0].Snippet); got != 200 {
		t.Fatalf("snippet = %d runes, want the 200 rune first-excerpt cap", got)
	}
	if strings.Contains(resp.Results[0].Snippet, "EXCERPTTAIL") {
		t.Fatalf("snippet carried the excerpt tail")
	}
	if runeCount(firstAnswerSegment(resp.Answer)) != 500 {
		t.Fatalf("answer segment = %d runes, want 500: %q", runeCount(firstAnswerSegment(resp.Answer)), resp.Answer)
	}
	if strings.Contains(resp.Answer, "EXCERPTTAIL") || strings.Contains(resp.Answer, "UPSTREAMTAIL") || strings.Contains(resp.Answer, "upstream answer") {
		t.Fatalf("answer leaked the full excerpt or the upstream answer field: %q", resp.Answer)
	}
	if !strings.Contains(resp.Answer, "\nSource: Source 1 (https://p.test/long)") {
		t.Fatalf("answer missing the Source N fallback label: %q", resp.Answer)
	}
	if len(resp.InlineContent) != 2 || !strings.Contains(resp.InlineContent[0].Content, "EXCERPTTAIL") || !strings.Contains(resp.InlineContent[0].Content, "second excerpt") {
		t.Fatalf("inline content = %+v, want the full excerpts", resp.InlineContent)
	}

	truncated, err := parseParallelMCPResult("Parallel", root, SearchRequest{Query: "q", NumResults: 1, IncludeContent: true})
	if err != nil {
		t.Fatalf("parseParallelMCPResult truncated: %v", err)
	}
	if len(truncated.InlineContent) != 1 || strings.Contains(truncated.Answer, "Titled") {
		t.Fatalf("truncated = %+v answer %q, want only the first hit everywhere", truncated.InlineContent, truncated.Answer)
	}
}

func TestKeylessExplicitAnswersAreBounded(t *testing.T) {
	t.Run("keenable", func(t *testing.T) {
		snippet := strings.Repeat("keen   word\n", 200) + "KEENTAIL"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := json.Marshal(map[string]any{"results": []any{
				map[string]any{"title": "K Long", "url": "https://k.test/long", "snippet": snippet, "description": "desc"},
			}})
			_, _ = w.Write(payload)
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("keenable", srv.URL, nil), Options{})
		resp := directProviderSearch(t, svc, "keenable", SearchRequest{Query: "q", NumResults: 1, IncludeContent: true})
		if runeCount(resp.Results[0].Snippet) > 500 || runeCount(resp.Results[0].Snippet) < 400 || strings.Contains(resp.Results[0].Snippet, "KEENTAIL") || strings.Contains(resp.Results[0].Snippet, "\n") {
			t.Fatalf("keenable snippet escaped its bound: %q", resp.Results[0].Snippet)
		}
		if resp.Answer != resp.Results[0].Snippet+"\nSource: K Long (https://k.test/long)" {
			t.Fatalf("keenable answer = %q, want the explicit formatted answer", resp.Answer)
		}
		if len(resp.InlineContent) != 0 {
			t.Fatalf("keenable inline = %+v, want none even with includeContent", resp.InlineContent)
		}
	})

	t.Run("anysearch", func(t *testing.T) {
		content := strings.Repeat("content word ", 300) + "CONTENTTAIL"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := json.Marshal(map[string]any{"code": 0, "data": map[string]any{"results": []any{
				map[string]any{"title": "AS Long", "url": "https://as.test/long", "content": content},
			}}})
			_, _ = w.Write(payload)
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("anysearch", srv.URL, nil), Options{})
		resp := directProviderSearch(t, svc, "anysearch", SearchRequest{Query: "q", NumResults: 1, IncludeContent: true})
		if resp.Results[0].Snippet != "" {
			t.Fatalf("anysearch snippet = %q, want empty because content never fills it", resp.Results[0].Snippet)
		}
		if strings.Contains(resp.Answer, "CONTENTTAIL") || strings.Contains(resp.Answer, "content word") {
			t.Fatalf("anysearch answer carried the full content: %q", resp.Answer)
		}
		if len(resp.InlineContent) != 1 || !strings.Contains(resp.InlineContent[0].Content, "CONTENTTAIL") {
			t.Fatalf("anysearch inline = %+v, want the full content", resp.InlineContent)
		}
		respNoContent := directProviderSearch(t, svc, "anysearch", SearchRequest{Query: "q", NumResults: 1})
		if len(respNoContent.InlineContent) != 0 {
			t.Fatalf("anysearch inline without includeContent = %+v, want none", respNoContent.InlineContent)
		}
	})

	t.Run("degoog", func(t *testing.T) {
		content := strings.Repeat("degoog\n\tword  ", 200) + "DEGOOGTAIL"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := json.Marshal(map[string]any{"results": []any{
				map[string]any{"title": "DG   Spaced\nTitle", "url": "https://dg.test/long", "content": content},
			}})
			_, _ = w.Write(payload)
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("degoog", srv.URL, nil), Options{})
		resp := directProviderSearch(t, svc, "degoog", SearchRequest{Query: "q", NumResults: 1, IncludeContent: true})
		wantSnippet := strings.Join(strings.Fields(content), " ")
		if resp.Results[0].Snippet != wantSnippet {
			t.Fatalf("degoog snippet = %q…, want the collapsed content fallback", resp.Results[0].Snippet[:40])
		}
		if resp.Results[0].Title != "DG Spaced Title" {
			t.Fatalf("degoog title = %q, want collapsed whitespace", resp.Results[0].Title)
		}
		if runeCount(firstAnswerSegment(resp.Answer)) != 500 || strings.Contains(resp.Answer, "DEGOOGTAIL") {
			t.Fatalf("degoog answer escaped its bound: %q", resp.Answer)
		}
		if len(resp.InlineContent) != 0 {
			t.Fatalf("degoog inline = %+v, want none even with includeContent", resp.InlineContent)
		}
	})

	t.Run("duckduckgo", func(t *testing.T) {
		snippet := strings.Repeat("ddg   word\n", 200) + "DDGTAIL"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, `<html><body><a class="result__a" href="https://ddg.test/long">DDG Long</a><a class="result__snippet">%s</a></body></html>`, snippet)
		}))
		defer srv.Close()
		svc := newTestService(t, keylessConfig("duckduckgo", srv.URL, nil), Options{})
		resp := directProviderSearch(t, svc, "duckduckgo", SearchRequest{Query: "q", NumResults: 1})
		if strings.Contains(resp.Results[0].Snippet, "\n") {
			t.Fatalf("duckduckgo snippet kept raw whitespace: %q", resp.Results[0].Snippet)
		}
		if runeCount(firstAnswerSegment(resp.Answer)) != 500 || strings.Contains(resp.Answer, "DDGTAIL") {
			t.Fatalf("duckduckgo answer escaped its bound: %q", resp.Answer)
		}
		if !strings.Contains(resp.Answer, "\nSource: DDG Long (https://ddg.test/long)") {
			t.Fatalf("duckduckgo answer missing its source line: %q", resp.Answer)
		}
	})
}

func TestExaRESTLongTextSnippetBounded(t *testing.T) {
	full := strings.Repeat("rest word\n", 300) + "RESTTAIL"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := json.Marshal(map[string]any{"results": []any{
			map[string]any{"title": "REST Long", "url": "https://rest.test/long", "text": full},
		}})
		_, _ = w.Write(payload)
	}))
	defer srv.Close()
	cfg := keylessConfig("exa", srv.URL, MapConfig{providerAPIKeyConfig("exa"): "exa-test-key"})
	svc := newTestService(t, cfg, Options{})
	hit := firstHit(t, svc.Search(context.Background(), SearchParams{Query: "q", NumResults: 1}))
	if runeCount(hit.Snippet) > 500 || runeCount(hit.Snippet) < 400 || strings.Contains(hit.Snippet, "RESTTAIL") || strings.Contains(hit.Snippet, "\n") {
		t.Fatalf("keyed Exa REST snippet escaped its bound: %q", hit.Snippet)
	}
}

func TestFormatSearchResultsAnswerBoundsMultibyteSnippet(t *testing.T) {
	snippet := strings.Repeat("界", 3000) + "TAIL"
	answer := formatSearchResultsAnswer([]SearchHit{{Title: "MB", URL: "https://mb.test/1", Snippet: snippet}})
	if !utf8.ValidString(answer) {
		t.Fatalf("answer is not valid UTF-8")
	}
	if runeCount(firstAnswerSegment(answer)) != 500 || strings.Contains(answer, "TAIL") {
		t.Fatalf("multibyte answer segment = %d runes, want the 500 rune cap without the tail", runeCount(firstAnswerSegment(answer)))
	}
}

func TestAggregateSearchLongBodiesStayBounded(t *testing.T) {
	longBody := func(marker string) string {
		return strings.Repeat("aggregate word ", 350) + marker
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Query().Get("tools") == "web_search_exa":
			text := "Title: Agg Exa\nURL: https://agg.test/exa\nText: " + longBody("EXAAGGTAIL")
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}})
		case r.URL.Path == "/mcp":
			payload, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"structuredContent": map[string]any{"results": []any{
				map[string]any{"title": "Agg PM", "url": "https://agg.test/pm", "excerpts": []any{longBody("PMAGGTAIL")}},
			}}}})
			_, _ = w.Write(payload)
		case r.URL.Path == "/v1/search/public":
			payload, _ := json.Marshal(map[string]any{"results": []any{
				map[string]any{"title": "Agg K", "url": "https://agg.test/k", "snippet": longBody("KEENAGGTAIL")},
			}})
			_, _ = w.Write(payload)
		default:
			t.Errorf("unexpected aggregate request %s %s tools=%q", r.Method, r.URL.Path, r.URL.Query().Get("tools"))
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	cfg := MapConfig{
		KeySearchProviders:                    "exa,parallel-mcp,keenable",
		providerBaseURLConfig("exa"):          srv.URL,
		providerBaseURLConfig("parallel-mcp"): srv.URL,
		providerBaseURLConfig("keenable"):     srv.URL,
	}
	svc := newTestService(t, cfg, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "agg long", NumResults: 5})
	if res.IsError {
		t.Fatalf("aggregate search failed: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if runeCount(q.Answer) >= 10000 {
		t.Fatalf("aggregate answer = %d runes, want far below the raw bodies", runeCount(q.Answer))
	}
	for _, label := range []string{"## Exa", "## Parallel MCP", "## Keenable"} {
		if !strings.Contains(q.Answer, label) {
			t.Fatalf("aggregate answer missing section %q: %q", label, q.Answer)
		}
	}
	for _, tail := range []string{"EXAAGGTAIL", "PMAGGTAIL", "KEENAGGTAIL"} {
		if strings.Contains(q.Answer, tail) || strings.Contains(contentText(res), tail) {
			t.Fatalf("aggregate output carried %s past the per-provider caps", tail)
		}
	}
	if strings.Contains(contentText(res), "## Keenable\n\n## Keenable") {
		t.Fatalf("aggregate output duplicated a provider section")
	}
}
