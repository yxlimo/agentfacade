package webaccess

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func matrixConfig(id, base string, extra MapConfig) MapConfig {
	cfg := MapConfig{
		KeySearchProviders:        id,
		providerAPIKeyConfig(id):  "test-key-" + id,
		providerBaseURLConfig(id): base,
	}
	for k, v := range extra {
		cfg[k] = v
	}
	return cfg
}

func decodeBody(t *testing.T, r *http.Request) map[string]any {
	t.Helper()
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		t.Errorf("read request body: %v", err)
		return map[string]any{}
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Errorf("decode request body: %v (raw=%s)", err, string(raw))
		return map[string]any{}
	}
	return body
}

func TestSearchProviderRequestParseMatrix(t *testing.T) {
	type matrixCase struct {
		id         string
		cfg        func(base string) MapConfig
		serve      func(t *testing.T, w http.ResponseWriter, r *http.Request)
		wantURL    string
		wantTitle  string
		wantAnswer string
		wantSuffix string
	}
	cases := []matrixCase{
		{
			id:  "exa",
			cfg: func(base string) MapConfig { return matrixConfig("exa", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.Header.Get("x-api-key") != "test-key-exa" {
					t.Errorf("exa request path=%s key=%q", r.URL.Path, r.Header.Get("x-api-key"))
				}
				body := decodeBody(t, r)
				if body["query"] != "matrix query" || body["numResults"].(float64) != 5 {
					t.Errorf("exa payload: %+v", body)
				}
				domains, _ := body["includeDomains"].([]any)
				if len(domains) != 1 || domains[0] != "allowed.test" {
					t.Errorf("exa includeDomains: %v", body["includeDomains"])
				}
				if _, ok := body["startPublishedDate"]; !ok {
					t.Errorf("exa missing startPublishedDate for recency filter")
				}
				_, _ = w.Write([]byte(`{"results":[{"title":"Exa Result","url":"https://allowed.test/exa","highlights":["exa snippet"],"text":"exa text"}]}`))
			},
			wantURL: "https://allowed.test/exa", wantTitle: "Exa Result",
		},
		{
			id:  "brave",
			cfg: func(base string) MapConfig { return matrixConfig("brave", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/res/v1/web/search" || r.Header.Get("X-Subscription-Token") != "test-key-brave" {
					t.Errorf("brave request path=%s key=%q", r.URL.Path, r.Header.Get("X-Subscription-Token"))
				}
				if q := r.URL.Query().Get("q"); !strings.Contains(q, "matrix query") || !strings.Contains(q, "site:allowed.test") {
					t.Errorf("brave q=%q", q)
				}
				if r.URL.Query().Get("freshness") != "week" || r.URL.Query().Get("count") != "5" {
					t.Errorf("brave freshness/count=%q/%q", r.URL.Query().Get("freshness"), r.URL.Query().Get("count"))
				}
				_, _ = w.Write([]byte(`{"web":{"results":[{"title":"Brave Result","url":"https://allowed.test/brave","description":"brave snippet"}]}}`))
			},
			wantURL: "https://allowed.test/brave", wantTitle: "Brave Result",
		},
		{
			id:  "gemini",
			cfg: func(base string) MapConfig { return matrixConfig("gemini", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if !strings.HasSuffix(r.URL.Path, "/gemini-2.0-flash:generateContent") || r.Header.Get("x-goog-api-key") != "test-key-gemini" {
					t.Errorf("gemini path=%s key=%q", r.URL.Path, r.Header.Get("x-goog-api-key"))
				}
				body := decodeBody(t, r)
				raw, _ := json.Marshal(body)
				if !strings.Contains(string(raw), "site:allowed.test") || !strings.Contains(string(raw), "google_search") {
					t.Errorf("gemini payload missing prompt/tool: %s", string(raw))
				}
				_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"gemini answer"}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://allowed.test/gemini","title":"Gemini Result"}}]}}]}`))
			},
			wantURL: "https://allowed.test/gemini", wantTitle: "Gemini Result", wantAnswer: "gemini answer",
		},
		{
			id:  "openai",
			cfg: func(base string) MapConfig { return matrixConfig("openai", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/responses" || r.Header.Get("Authorization") != "Bearer test-key-openai" {
					t.Errorf("openai path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				body := decodeBody(t, r)
				if body["model"] != "gpt-4o-mini" || !strings.Contains(body["input"].(string), "site:allowed.test") {
					t.Errorf("openai payload: %+v", body)
				}
				tools, _ := body["tools"].([]any)
				if len(tools) != 1 || tools[0].(map[string]any)["type"] != "web_search" {
					t.Errorf("openai tools: %v", body["tools"])
				}
				_, _ = w.Write([]byte(`{"output_text":"openai answer","output":[{"type":"message","content":[{"type":"output_text","text":"openai answer","annotations":[{"type":"url_citation","url":"https://allowed.test/openai","title":"OpenAI Result"}]}]}]}`))
			},
			wantURL: "https://allowed.test/openai", wantTitle: "OpenAI Result", wantAnswer: "openai answer",
		},
		{
			id:  "parallel",
			cfg: func(base string) MapConfig { return matrixConfig("parallel", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.Header.Get("x-api-key") != "test-key-parallel" {
					t.Errorf("parallel path=%s key=%q", r.URL.Path, r.Header.Get("x-api-key"))
				}
				body := decodeBody(t, r)
				if body["objective"] != "objective x" {
					t.Errorf("parallel objective: %v", body["objective"])
				}
				queries, _ := body["search_queries"].([]any)
				if len(queries) != 1 || queries[0] != "matrix query" {
					t.Errorf("parallel queries: %v", body["search_queries"])
				}
				_, _ = w.Write([]byte(`{"results":[{"title":"Parallel Result","url":"https://allowed.test/parallel","excerpts":["p1","p2"]}]}`))
			},
			wantURL: "https://allowed.test/parallel", wantTitle: "Parallel Result", wantSuffix: "p1",
		},
		{
			id:  "tinyfish",
			cfg: func(base string) MapConfig { return matrixConfig("tinyfish", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-API-Key") != "test-key-tinyfish" {
					t.Errorf("tinyfish key=%q", r.Header.Get("X-API-Key"))
				}
				body := decodeBody(t, r)
				if body["query"] != "matrix query" {
					t.Errorf("tinyfish payload: %+v", body)
				}
				_, _ = w.Write([]byte(`{"data":{"results":[{"title":"TinyFish Result","url":"https://allowed.test/tinyfish","content":"tinyfish content"}]}}`))
			},
			wantURL: "https://allowed.test/tinyfish", wantTitle: "TinyFish Result", wantSuffix: "tinyfish content",
		},
		{
			id:  "searchinfinity",
			cfg: func(base string) MapConfig { return matrixConfig("searchinfinity", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.Header.Get("Authorization") != "Bearer test-key-searchinfinity" { // privacy:allow — synthetic test fixture
					t.Errorf("searchinfinity path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				_, _ = w.Write([]byte(`{"results":[{"title":"SearchInfinity Result","url":"https://allowed.test/searchinfinity","snippet":"si snippet"}]}`))
			},
			wantURL: "https://allowed.test/searchinfinity", wantTitle: "SearchInfinity Result",
		},
		{
			id:  "querit",
			cfg: func(base string) MapConfig { return matrixConfig("querit", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.Header.Get("Authorization") != "Bearer test-key-querit" {
					t.Errorf("querit path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				body := decodeBody(t, r)
				if body["count"].(float64) != 5 {
					t.Errorf("querit payload: %+v", body)
				}
				_, _ = w.Write([]byte(`{"data":{"results":[{"title":"Querit Result","url":"https://allowed.test/querit","snippet":"querit snippet"}]}}`))
			},
			wantURL: "https://allowed.test/querit", wantTitle: "Querit Result",
		},
		{
			id:  "firecrawl",
			cfg: func(base string) MapConfig { return matrixConfig("firecrawl", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/search" || r.Header.Get("Authorization") != "Bearer test-key-firecrawl" { // privacy:allow — synthetic test fixture
					t.Errorf("firecrawl path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				body := decodeBody(t, r)
				if body["limit"].(float64) != 5 {
					t.Errorf("firecrawl payload: %+v", body)
				}
				if _, ok := body["scrapeOptions"]; !ok {
					t.Errorf("firecrawl includeContent should request scrapeOptions")
				}
				_, _ = w.Write([]byte(`{"success":true,"data":{"web":[{"title":"Firecrawl Result","url":"https://allowed.test/firecrawl","description":"firecrawl snippet","markdown":"firecrawl markdown"}]}}`))
			},
			wantURL: "https://allowed.test/firecrawl", wantTitle: "Firecrawl Result", wantSuffix: "firecrawl markdown",
		},
		{
			id:  "jina",
			cfg: func(base string) MapConfig { return matrixConfig("jina", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer test-key-jina" || r.URL.Query().Get("q") != "matrix query" {
					t.Errorf("jina auth=%q q=%q", r.Header.Get("Authorization"), r.URL.Query().Get("q"))
				}
				_, _ = w.Write([]byte(`{"data":[{"title":"Jina Result","url":"https://allowed.test/jina","description":"jina snippet","content":"jina body"}]}`))
			},
			wantURL: "https://allowed.test/jina", wantTitle: "Jina Result",
		},
		{
			id:  "kagi",
			cfg: func(base string) MapConfig { return matrixConfig("kagi", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bot test-key-kagi" || r.URL.Query().Get("q") != "matrix query" || r.URL.Query().Get("limit") != "5" {
					t.Errorf("kagi auth=%q q=%q limit=%q", r.Header.Get("Authorization"), r.URL.Query().Get("q"), r.URL.Query().Get("limit"))
				}
				_, _ = w.Write([]byte(`{"data":[{"t":1,"list":["related"]},{"t":0,"title":"Kagi Result","url":"https://allowed.test/kagi","snippet":"kagi snippet"}]}`))
			},
			wantURL: "https://allowed.test/kagi", wantTitle: "Kagi Result",
		},
		{
			id: "ollama",
			cfg: func(base string) MapConfig {
				return MapConfig{
					KeySearchProviders:   "ollama",
					KeyOllamaURL:         base,
					KeyAllowPrivateHosts: "true",
				}
			},
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/web_search" {
					t.Errorf("ollama path=%s", r.URL.Path)
				}
				body := decodeBody(t, r)
				if body["query"] != "matrix query" || body["max_results"].(float64) != 5 {
					t.Errorf("ollama payload: %+v", body)
				}
				_, _ = w.Write([]byte(`{"results":[{"title":"Ollama Result","url":"https://allowed.test/ollama","content":"ollama content"}]}`))
			},
			wantURL: "https://allowed.test/ollama", wantTitle: "Ollama Result", wantSuffix: "ollama content",
		},
		{
			id:  "perplexity",
			cfg: func(base string) MapConfig { return matrixConfig("perplexity", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer test-key-perplexity" { // privacy:allow — synthetic test fixture
					t.Errorf("perplexity path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				body := decodeBody(t, r)
				if body["model"] != "sonar" {
					t.Errorf("perplexity model: %v", body["model"])
				}
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"perplexity answer"}}],"search_results":[{"title":"Perplexity Result","url":"https://allowed.test/perplexity","snippet":"pplx snippet"}]}`))
			},
			wantURL: "https://allowed.test/perplexity", wantTitle: "Perplexity Result", wantAnswer: "perplexity answer",
		},
		{
			id:  "bocha",
			cfg: func(base string) MapConfig { return matrixConfig("bocha", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/web-search" || r.Header.Get("Authorization") != "Bearer test-key-bocha" {
					t.Errorf("bocha path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				body := decodeBody(t, r)
				if body["summary"] != false || body["count"].(float64) != 5 {
					t.Errorf("bocha payload: %+v", body)
				}
				_, _ = w.Write([]byte(`{"code":200,"msg":"ok","data":{"webPages":{"value":[{"name":"Bocha Result","url":"https://allowed.test/bocha","snippet":"bocha snippet"}]}}}`))
			},
			wantURL: "https://allowed.test/bocha", wantTitle: "Bocha Result",
		},
		{
			id: "searxng",
			cfg: func(base string) MapConfig {
				return MapConfig{
					KeySearchProviders:   "searxng",
					KeySearxngURL:        base,
					KeyAllowPrivateHosts: "true",
				}
			},
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.URL.Query().Get("format") != "json" {
					t.Errorf("searxng path=%s format=%q", r.URL.Path, r.URL.Query().Get("format"))
				}
				if q := r.URL.Query().Get("q"); !strings.Contains(q, "site:allowed.test") || r.URL.Query().Get("time_range") != "month" {
					t.Errorf("searxng q=%q time_range=%q", q, r.URL.Query().Get("time_range"))
				}
				_, _ = w.Write([]byte(`{"results":[{"title":"SearXNG Result","url":"https://allowed.test/searxng","content":"searxng snippet"}]}`))
			},
			wantURL: "https://allowed.test/searxng", wantTitle: "SearXNG Result",
		},
		{
			id:  "duckduckgo",
			cfg: func(base string) MapConfig { return matrixConfig("duckduckgo", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if q := r.URL.Query().Get("q"); q == "" {
					t.Errorf("duckduckgo missing q")
				}
				if ua := r.Header.Get("User-Agent"); ua == "" {
					t.Errorf("duckduckgo missing User-Agent")
				}
				w.Header().Set("Content-Type", "text/html")
				_, _ = w.Write([]byte(`<html><body>` +
					`<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fallowed.test%2Fddg&amp;rut=abc">DDG &amp; Result</a>` +
					`<a class="result__snippet">DDG <b>snippet</b></a>` +
					`<a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a>` +
					`</body></html>`))
			},
			wantURL: "https://allowed.test/ddg", wantTitle: "DDG & Result", wantSuffix: "DDG snippet",
		},
		{
			id:  "tavily",
			cfg: func(base string) MapConfig { return matrixConfig("tavily", base, nil) },
			serve: func(t *testing.T, w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/search" {
					t.Errorf("tavily request = %s %s", r.Method, r.URL.Path)
				}
				body := decodeBody(t, r)
				// The key travels in the body, which is why the descriptor
				// declares it as a field instead of a header
				if body["api_key"] != "test-key-tavily" || body["query"] != "matrix query" || body["max_results"].(float64) != 5 {
					t.Errorf("tavily payload: %+v", body)
				}
				if body["time_range"] != "week" || body["search_depth"] != "basic" {
					t.Errorf("tavily recency/depth: %+v", body)
				}
				domains, _ := body["include_domains"].([]any)
				if len(domains) != 1 || domains[0] != "allowed.test" {
					t.Errorf("tavily include_domains: %v", body["include_domains"])
				}
				_, _ = w.Write([]byte(`{"answer":"tavily answer","results":[{"title":"Tavily Result","url":"https://allowed.test/tavily","content":"tavily snippet"}]}`))
			},
			wantURL: "https://allowed.test/tavily", wantTitle: "Tavily Result", wantAnswer: "tavily answer",
		},
	}

	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				tc.serve(t, w, r)
			}))
			defer srv.Close()
			svc := newTestService(t, tc.cfg(srv.URL), Options{})
			params := SearchParams{
				Query:         "matrix query",
				DomainFilter:  []string{"allowed.test"},
				RecencyFilter: "week",
				Objective:     "objective x",
			}
			if tc.id == "searxng" || tc.id == "exa" {
				params.RecencyFilter = "month"
			}
			if tc.id == "firecrawl" {
				params.IncludeContent = true
			}
			res := svc.Search(context.Background(), params)
			if res.IsError {
				t.Fatalf("%s search failed: %s", tc.id, res.Error)
			}
			q := res.StructuredContent.Queries[0]
			if q.Error != nil {
				t.Fatalf("%s query error: %s", tc.id, *q.Error)
			}
			if len(q.Providers) != 1 || q.Providers[0] != tc.id {
				t.Fatalf("%s provider field = %v", tc.id, q.Providers)
			}
			if len(q.Results) == 0 || q.Results[0].URL != tc.wantURL {
				t.Fatalf("%s results = %+v, want first url %s", tc.id, q.Results, tc.wantURL)
			}
			if q.Results[0].Title != tc.wantTitle {
				t.Fatalf("%s title = %q, want %q", tc.id, q.Results[0].Title, tc.wantTitle)
			}
			if tc.wantSuffix != "" && !strings.Contains(q.Results[0].Snippet, tc.wantSuffix) && !strings.Contains(contentText(res), tc.wantSuffix) {
				t.Fatalf("%s output missing %q: snippet=%q text=%q", tc.id, tc.wantSuffix, q.Results[0].Snippet, contentText(res))
			}
			if tc.wantAnswer != "" && q.Answer != tc.wantAnswer {
				t.Fatalf("%s answer = %q, want %q", tc.id, q.Answer, tc.wantAnswer)
			}
		})
	}
}

func TestSearchProviderErrorMappingMatrix(t *testing.T) {
	ids := []string{
		"exa", "brave", "gemini", "openai", "parallel", "tinyfish", "searchinfinity",
		"querit", "firecrawl", "jina", "kagi", "ollama", "perplexity", "bocha",
		"searxng", "duckduckgo", "tavily",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprint(w, `{"error":"upstream boom"}`)
	}))
	defer srv.Close()
	for _, id := range ids {
		t.Run(id, func(t *testing.T) {
			var cfg MapConfig
			switch id {
			case "searxng":
				cfg = MapConfig{KeySearchProviders: "searxng", KeySearxngURL: srv.URL, KeyAllowPrivateHosts: "true"}
			case "ollama":
				cfg = MapConfig{KeySearchProviders: "ollama", KeyOllamaURL: srv.URL, KeyAllowPrivateHosts: "true"}
			case "tavily":
				cfg = matrixConfig("tavily", srv.URL, nil)
			default:
				cfg = matrixConfig(id, srv.URL, nil)
			}
			svc := newTestService(t, cfg, Options{})
			res := svc.Search(context.Background(), SearchParams{Query: "q"})
			if !res.IsError || !strings.Contains(res.Error, "API error 500") {
				t.Fatalf("%s expected API error 500 mapping, got isError=%v error=%q", id, res.IsError, res.Error)
			}
			if id == "tavily" {
				if strings.Contains(res.Error, "test-key-tavily") {
					t.Fatalf("tavily error leaked API key")
				}
			}
		})
	}
}

// searchPayloadOnce runs one real provider dispatch against a fake upstream
// that answers with one fixed payload
func searchPayloadOnce(t *testing.T, cfg func(string) MapConfig, payload string, params SearchParams) SearchResult {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(payload))
	}))
	defer srv.Close()
	svc := newTestService(t, cfg(srv.URL), Options{})
	return svc.Search(context.Background(), params)
}

func searchPayloadURLs(t *testing.T, res SearchResult) []string {
	t.Helper()
	if res.IsError {
		t.Fatalf("search failed: %s", res.Error)
	}
	query := res.StructuredContent.Queries[0]
	if query.Error != nil {
		t.Fatalf("query error: %s", *query.Error)
	}
	urls := make([]string, 0, len(query.Results))
	for _, hit := range query.Results {
		urls = append(urls, hit.URL)
	}
	return urls
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// The baseline fallback contract: a secondary list is consulted only when the
// primary list is empty, except Brave where the grounding list always follows
// the web list, and empty replies from Brave and Perplexity are provider errors
func TestSearchBaselineFallbackAndEmptySemantics(t *testing.T) {
	t.Run("parallel ignores search_results when results is present", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("parallel", base, nil) },
			`{"results":[{"title":"Primary","url":"https://ok.test/primary","excerpt":"p"}],"search_results":[{"title":"Secondary","url":"https://ok.test/secondary","excerpt":"s"}]}`,
			SearchParams{Query: "q"})
		if got := searchPayloadURLs(t, res); !equalStrings(got, []string{"https://ok.test/primary"}) {
			t.Fatalf("urls = %v, want only the primary list", got)
		}
	})
	t.Run("parallel falls back to search_results when results is empty", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("parallel", base, nil) },
			`{"results":[],"search_results":[{"title":"Secondary","url":"https://ok.test/secondary","excerpt":"s"}]}`,
			SearchParams{Query: "q"})
		if got := searchPayloadURLs(t, res); !equalStrings(got, []string{"https://ok.test/secondary"}) {
			t.Fatalf("urls = %v, want the fallback list", got)
		}
	})
	t.Run("perplexity ignores citations when search_results is present", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("perplexity", base, nil) },
			`{"choices":[{"message":{"content":"pplx answer"}}],"search_results":[{"title":"Primary","url":"https://ok.test/primary","snippet":"s"}],"citations":["https://ok.test/cited"]}`,
			SearchParams{Query: "q"})
		if got := searchPayloadURLs(t, res); !equalStrings(got, []string{"https://ok.test/primary"}) {
			t.Fatalf("urls = %v, want only search_results", got)
		}
		if got := res.StructuredContent.Queries[0].Answer; got != "pplx answer" {
			t.Fatalf("answer = %q, want the message content preserved", got)
		}
	})
	t.Run("perplexity falls back to citations when search_results is empty", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("perplexity", base, nil) },
			`{"choices":[{"message":{"content":"pplx answer"}}],"search_results":[],"citations":["https://ok.test/cited"]}`,
			SearchParams{Query: "q"})
		if got := searchPayloadURLs(t, res); !equalStrings(got, []string{"https://ok.test/cited"}) {
			t.Fatalf("urls = %v, want the citations", got)
		}
		if got := res.StructuredContent.Queries[0].Answer; got != "pplx answer" {
			t.Fatalf("answer = %q, want the message content preserved", got)
		}
	})
	t.Run("brave appends grounding after web results", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("brave", base, nil) },
			`{"web":{"results":[{"title":"Web","url":"https://ok.test/web","description":"w"}]},"grounding":{"generic":[{"title":"Grounding","url":"https://ok.test/grounding","snippet":"g"}]}}`,
			SearchParams{Query: "q"})
		want := []string{"https://ok.test/web", "https://ok.test/grounding"}
		if got := searchPayloadURLs(t, res); !equalStrings(got, want) {
			t.Fatalf("urls = %v, want %v", got, want)
		}
	})
	t.Run("brave with no results is an error", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("brave", base, nil) },
			`{"web":{"results":[]},"grounding":{"generic":[]}}`,
			SearchParams{Query: "q"})
		if !res.IsError || !strings.Contains(res.Error, "Brave returned no results") {
			t.Fatalf("error = %q, want Brave returned no results", res.Error)
		}
	})
	t.Run("perplexity with no answer and no results is an error", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("perplexity", base, nil) },
			`{"choices":[{"message":{"content":""}}],"search_results":[],"citations":[]}`,
			SearchParams{Query: "q"})
		if !res.IsError || !strings.Contains(res.Error, "Perplexity returned no answer or citations") {
			t.Fatalf("error = %q, want Perplexity returned no answer or citations", res.Error)
		}
	})
	t.Run("perplexity answer alone is not an empty-result error", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig { return matrixConfig("perplexity", base, nil) },
			`{"choices":[{"message":{"content":"pplx answer"}}],"search_results":[],"citations":[]}`,
			SearchParams{Query: "q"})
		if got := searchPayloadURLs(t, res); len(got) != 0 {
			t.Fatalf("urls = %v, want none beside the answer", got)
		}
	})
	t.Run("searxng filters domains before truncating", func(t *testing.T) {
		res := searchPayloadOnce(t, func(base string) MapConfig {
			return MapConfig{
				KeySearchProviders:   "searxng",
				KeySearxngURL:        base,
				KeyAllowPrivateHosts: "true",
			}
		}, `{"results":[
			{"title":"Out 1","url":"https://out.test/1","content":"o1"},
			{"title":"Out 2","url":"https://out.test/2","content":"o2"},
			{"title":"In 1","url":"https://allowed.test/1","content":"i1"},
			{"title":"In 2","url":"https://allowed.test/2","content":"i2"},
			{"title":"In 3","url":"https://allowed.test/3","content":"i3"}
		]}`, SearchParams{Query: "q", NumResults: 2, DomainFilter: []string{"allowed.test"}})
		want := []string{"https://allowed.test/1", "https://allowed.test/2"}
		if got := searchPayloadURLs(t, res); !equalStrings(got, want) {
			t.Fatalf("urls = %v, want %v (out-of-domain hits must not crowd out in-domain ones)", got, want)
		}
	})
}
