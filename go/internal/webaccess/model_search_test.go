package webaccess

// model_search_test.go pins the stage 5 model-inside search contract: the
// three protocol families build the documented requests, parse answers and
// citations out of every documented shape, treat an answer without sources
// as success, and run on their own timeout instead of the ordinary search
// timeout.

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func queryURLs(t *testing.T, res SearchResult) []string {
	t.Helper()
	if res.IsError {
		t.Fatalf("search failed unexpectedly: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if q.Error != nil {
		t.Fatalf("query error: %s", *q.Error)
	}
	urls := make([]string, 0, len(q.Results))
	for _, hit := range q.Results {
		urls = append(urls, hit.URL)
	}
	return urls
}

func TestModelSearchProtocolMatrix(t *testing.T) {
	type modelCase struct {
		name        string
		id          string
		extra       MapConfig
		params      SearchParams
		check       func(t *testing.T, r *http.Request, body map[string]any)
		payload     string
		wantAnswer  string
		wantURLs    []string
		wantError   string
		wantTitle   string
		wantSnippet string
	}
	cases := []modelCase{
		{
			name: "openai sources from web_search_call and annotations deduplicated",
			id:   "openai",
			params: SearchParams{
				Query: "model query", DomainFilter: []string{"allowed.test"},
			},
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.URL.Path != "/responses" || r.Header.Get("Authorization") != "Bearer test-key-openai" {
					t.Errorf("openai path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				if body["model"] != "gpt-4o-mini" {
					t.Errorf("openai model = %v, want the declared default", body["model"])
				}
				if !strings.Contains(body["input"].(string), "site:allowed.test") {
					t.Errorf("openai input = %v, want the domain folded in", body["input"])
				}
				include, _ := body["include"].([]any)
				found := false
				for _, entry := range include {
					if entry == "web_search_call.action.sources" {
						found = true
					}
				}
				if !found {
					t.Errorf("openai include = %v, want web_search_call.action.sources requested", body["include"])
				}
			},
			payload: `{"output_text":"openai answer","output":[` +
				`{"type":"web_search_call","action":{"type":"search","sources":[{"type":"url","url":"https://allowed.test/source1","title":"Source One"},{"type":"url","url":"https://allowed.test/source1"}]}},` +
				`{"type":"message","content":[{"type":"output_text","text":"openai answer","annotations":[{"type":"url_citation","url":"https://allowed.test/source2","title":"Source Two"},{"type":"url_citation","url":"https://allowed.test/source1","title":"Duplicate"}]}]}` +
				`]}`,
			wantAnswer: "openai answer",
			wantURLs:   []string{"https://allowed.test/source1", "https://allowed.test/source2"},
			wantTitle:  "Source One",
		},
		{
			name:       "openai answer without citations still succeeds",
			id:         "openai",
			payload:    `{"output":[{"type":"message","content":[{"type":"output_text","text":"answer only","annotations":[]}]}]}`,
			wantAnswer: "answer only",
		},
		{
			name:      "openai empty reply is an error",
			id:        "openai",
			payload:   `{"output":[]}`,
			wantError: "returned no answer or citations",
		},
		{
			name: "xai default model and top-level citations",
			id:   "xai",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.URL.Path != "/responses" || r.Header.Get("Authorization") != "Bearer test-key-xai" {
					t.Errorf("xai path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				if body["model"] != "grok-3-mini" {
					t.Errorf("xai model = %v, want the declared default grok-3-mini", body["model"])
				}
				include, _ := body["include"].([]any)
				if len(include) != 1 || include[0] != "web_search_call.action.sources" {
					t.Errorf("xai include = %v, want web_search_call.action.sources requested", body["include"])
				}
			},
			payload:    `{"output_text":"xai answer","citations":["https://allowed.test/xai-citation"],"output":[]}`,
			wantAnswer: "xai answer",
			wantURLs:   []string{"https://allowed.test/xai-citation"},
		},
		{
			name:  "xai configured model beats the default",
			id:    "xai",
			extra: MapConfig{providerModelConfigKey("xai"): "grok-custom-1"},
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if body["model"] != "grok-custom-1" {
					t.Errorf("xai model = %v, want the configured model", body["model"])
				}
			},
			payload:    `{"output_text":"xai configured answer","output":[]}`,
			wantAnswer: "xai configured answer",
		},
		{
			name:   "xai request model beats the configured model",
			id:     "xai",
			extra:  MapConfig{providerModelConfigKey("xai"): "grok-custom-1"},
			params: SearchParams{Query: "model query", Model: "grok-request-model"},
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if body["model"] != "grok-request-model" {
					t.Errorf("xai model = %v, want the request model to win", body["model"])
				}
			},
			payload:    `{"output_text":"xai request answer","output":[]}`,
			wantAnswer: "xai request answer",
		},
		{
			name: "gemini grounding answer and chunks deduplicated",
			id:   "gemini",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if !strings.Contains(r.URL.Path, "/models/") || !strings.HasSuffix(r.URL.Path, "/gemini-2.0-flash:generateContent") || r.Header.Get("x-goog-api-key") != "test-key-gemini" {
					t.Errorf("gemini path=%s key=%q", r.URL.Path, r.Header.Get("x-goog-api-key"))
				}
				raw, _ := body["tools"].([]any)
				if len(raw) != 1 {
					t.Errorf("gemini tools = %v, want one google_search tool", body["tools"])
				}
			},
			payload:    `{"candidates":[{"content":{"parts":[{"text":"gemini answer"}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://allowed.test/gemini","title":"Gemini Source"}},{"web":{"uri":"https://allowed.test/gemini","title":"Duplicate"}}]}}]}`,
			wantAnswer: "gemini answer",
			wantURLs:   []string{"https://allowed.test/gemini"},
			wantTitle:  "Gemini Source",
		},
		{
			name:       "gemini answer without grounding still succeeds",
			id:         "gemini",
			payload:    `{"candidates":[{"content":{"parts":[{"text":"gemini plain answer"}]},"groundingMetadata":{"groundingChunks":[]}}]}`,
			wantAnswer: "gemini plain answer",
		},
		{
			name:      "gemini empty reply is an error",
			id:        "gemini",
			payload:   `{"candidates":[]}`,
			wantError: "returned no answer or citations",
		},
		{
			name: "mistral conversations answer and tool references",
			id:   "mistral",
			params: SearchParams{
				Query: "model query", DomainFilter: []string{"allowed.test"},
			},
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.URL.Path != "/conversations" || r.Header.Get("Authorization") != "Bearer test-key-mistral" { // privacy:allow — synthetic test fixture
					t.Errorf("mistral path=%s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
				}
				if body["model"] != "mistral-medium-latest" {
					t.Errorf("mistral model = %v, want the declared default", body["model"])
				}
				if body["stream"] != false {
					t.Errorf("mistral stream = %v, want a single complete reply", body["stream"])
				}
				if !strings.Contains(body["inputs"].(string), "model query") || !strings.Contains(body["inputs"].(string), "site:allowed.test") {
					t.Errorf("mistral inputs = %v, want the query with the domain folded in", body["inputs"])
				}
				tools, _ := body["tools"].([]any)
				if len(tools) != 1 || tools[0].(map[string]any)["type"] != "web_search" {
					t.Errorf("mistral tools = %v, want one web_search tool", body["tools"])
				}
			},
			payload:     `{"outputs":[{"type":"message.output","content":[{"type":"text","text":"mistral answer"},{"type":"tool_reference","source":{"name":"Mistral Source","url":"https://allowed.test/mistral","description":"Mistral Snippet"}}]}]}`,
			wantAnswer:  "mistral answer",
			wantURLs:    []string{"https://allowed.test/mistral"},
			wantTitle:   "Mistral Source",
			wantSnippet: "Mistral Snippet",
		},
		{
			name:       "mistral string content answer without references still succeeds",
			id:         "mistral",
			payload:    `{"outputs":[{"type":"message.output","content":"mistral plain answer"}]}`,
			wantAnswer: "mistral plain answer",
		},
		{
			name:      "mistral empty reply is an error",
			id:        "mistral",
			payload:   `{"outputs":[]}`,
			wantError: "returned no answer or citations",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := decodeBody(t, r)
				if tc.check != nil {
					tc.check(t, r, body)
				}
				_, _ = w.Write([]byte(tc.payload))
			}))
			defer srv.Close()
			svc := newTestService(t, matrixConfig(tc.id, srv.URL, tc.extra), Options{})
			params := tc.params
			if params.Query == "" {
				params.Query = "model query"
			}
			res := svc.Search(context.Background(), params)
			if tc.wantError != "" {
				if !res.IsError || !strings.Contains(res.Error, tc.wantError) {
					t.Fatalf("%s: expected error containing %q, got isError=%v error=%q", tc.name, tc.wantError, res.IsError, res.Error)
				}
				return
			}
			urls := queryURLs(t, res)
			if !equalStrings(urls, tc.wantURLs) {
				t.Fatalf("%s: urls = %v, want %v", tc.name, urls, tc.wantURLs)
			}
			if got := res.StructuredContent.Queries[0].Answer; got != tc.wantAnswer {
				t.Fatalf("%s: answer = %q, want %q", tc.name, got, tc.wantAnswer)
			}
			if tc.wantTitle != "" {
				hits := res.StructuredContent.Queries[0].Results
				if len(hits) == 0 || hits[0].Title != tc.wantTitle {
					t.Fatalf("%s: first hit = %+v, want title %q", tc.name, hits, tc.wantTitle)
				}
				if tc.wantSnippet != "" {
					hits := res.StructuredContent.Queries[0].Results
					if len(hits) == 0 || hits[0].Snippet != tc.wantSnippet {
						t.Fatalf("%s: first hit = %+v, want snippet %q", tc.name, hits, tc.wantSnippet)
					}
				}
			}
		})
	}
}

// A model-inside call routinely outlives the ordinary search timeout: with
// the ordinary budget at 40ms and a slow fake upstream, the call must still
// succeed on the model-search budget, and a short model-search budget must
// cut the same slow upstream even when the ordinary budget is long.
func TestModelSearchTimeoutIsIndependentOfOrdinarySearchTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(200 * time.Millisecond)
		_, _ = w.Write([]byte(`{"output_text":"slow answer","output":[]}`))
	}))
	defer srv.Close()

	longModel := newTestService(t, matrixConfig("openai", srv.URL, MapConfig{
		KeySearchTimeoutMS:      "40",
		KeyModelSearchTimeoutMS: "5000",
	}), Options{})
	res := longModel.Search(context.Background(), SearchParams{Query: "slow query"})
	if res.IsError {
		t.Fatalf("model search was cut by the ordinary timeout: %s", res.Error)
	}
	if got := res.StructuredContent.Queries[0].Answer; got != "slow answer" {
		t.Fatalf("answer = %q, want the slow upstream reply", got)
	}

	shortModel := newTestService(t, matrixConfig("openai", srv.URL, MapConfig{
		KeySearchTimeoutMS:      "5000",
		KeyModelSearchTimeoutMS: "40",
	}), Options{})
	res = shortModel.Search(context.Background(), SearchParams{Query: "slow query"})
	if !res.IsError {
		t.Fatalf("model search ignored the short model-search timeout and succeeded")
	}
	if !strings.Contains(res.Error, "timed out") {
		t.Fatalf("expected a timeout classified failure, got %q", res.Error)
	}
}

// Stage 5 registers xai and mistral as ordinary pool members and keeps the
// SERP proxies whose endpoint, auth placement and response shape could not be
// verified out of the registry, naming each as unsupported instead of guessed.
func TestStage5ProvidersRegisteredAndUnsupportedPinned(t *testing.T) {
	implemented := []string{
		"xai", "mistral",
		"serper", "serpapi", "searchapi",
	}
	for _, id := range implemented {
		p, ok := providerByID(id)
		if !ok {
			t.Fatalf("provider %s is not registered", id)
		}
		if unsupportedSearchProviders[id] {
			t.Fatalf("provider %s is registered but still listed as unsupported", id)
		}
		fields := map[string]ConfigField{}
		for _, field := range p.Descriptor.Config {
			fields[field.Key] = field
		}
		if _, ok := fields[providerAPIKeyConfig(id)]; !ok {
			t.Fatalf("provider %s declares no API key field", id)
		}
		if _, ok := fields[providerBaseURLConfig(id)]; !ok {
			t.Fatalf("provider %s declares no base URL field", id)
		}
	}
	modelFields := map[string]struct{ key, fallback string }{
		"openai":  {providerModelConfigKey("openai"), "gpt-4o-mini"},
		"gemini":  {providerModelConfigKey("gemini"), "gemini-2.0-flash"},
		"xai":     {providerModelConfigKey("xai"), "grok-3-mini"},
		"mistral": {providerModelConfigKey("mistral"), "mistral-medium-latest"},
	}
	for id, want := range modelFields {
		p, _ := providerByID(id)
		found := false
		for _, field := range p.Descriptor.Config {
			if field.Key == want.key {
				found = true
				if field.Fallback != want.fallback {
					t.Fatalf("provider %s model fallback = %q, want %q", id, field.Fallback, want.fallback)
				}
				if field.Secret {
					t.Fatalf("provider %s model field must not be secret", id)
				}
			}
		}
		if !found {
			t.Fatalf("provider %s declares no model config field %s", id, want.key)
		}
		if !p.modelSearch {
			t.Fatalf("provider %s must be marked as a model-search provider", id)
		}
	}
	for _, id := range []string{
		"autom", "sofya", "specstream", "brightdata",
		"serpbase", "search1api", "serply", "cloro", "xcrawl", "serpdive", "outcrawl",
	} {
		if _, ok := providerByID(id); ok {
			t.Fatalf("provider %s must stay unregistered", id)
		}
		if !unsupportedSearchProviders[id] {
			t.Fatalf("provider %s must stay listed as unsupported", id)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// TestModelSearchDefaultEndpointsPerProvider pins the default endpoint each
// model-search provider uses when its base URL config is empty: the runtime
// endpoint and the panel descriptor fallback must agree per provider, and no
// provider may silently inherit another provider's host.
func TestModelSearchDefaultEndpointsPerProvider(t *testing.T) {
	cases := []struct {
		id       string
		host     string
		path     string
		fallback string
		body     string
	}{
		{id: "openai", host: "api.openai.com", path: "/v1/responses", fallback: openaiResponses, body: `{"output_text":"ok","output":[]}`},
		{id: "xai", host: "api.x.ai", path: "/v1/responses", fallback: xaiResponses, body: `{"output_text":"ok","output":[]}`},
		{id: "gemini", host: "generativelanguage.googleapis.com", path: "/v1beta/models/gemini-2.0-flash:generateContent", fallback: geminiEndpoint, body: `{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}`},
		{id: "mistral", host: "api.mistral.ai", path: "/v1/conversations", fallback: mistralConversations, body: `{"outputs":[{"type":"message.output","content":[{"type":"text","text":"ok"}]}]}`},
	}
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			cfg := MapConfig{
				KeySearchProviders:          tc.id,
				providerAPIKeyConfig(tc.id): "test-key-" + tc.id,
			}
			var gotURL string
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				gotURL = r.URL.String()
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(tc.body)),
					Request:    r,
				}, nil
			})}
			svc := newTestService(t, cfg, Options{HTTPClient: client})
			_ = svc.Search(context.Background(), SearchParams{Query: "q"})
			if gotURL == "" {
				t.Fatal("provider was not called")
			}
			parsed, err := url.Parse(gotURL)
			if err != nil {
				t.Fatalf("parse endpoint %q: %v", gotURL, err)
			}
			if parsed.Host != tc.host || parsed.Path != tc.path {
				t.Fatalf("default endpoint = %s%s, want %s%s", parsed.Host, parsed.Path, tc.host, tc.path)
			}
			p, ok := providerByID(tc.id)
			if !ok {
				t.Fatalf("provider %s not registered", tc.id)
			}
			found := false
			for _, field := range p.Descriptor.Config {
				if field.Key == providerBaseURLConfig(tc.id) {
					found = true
					if field.Fallback != tc.fallback {
						t.Fatalf("descriptor base fallback = %q, want %q", field.Fallback, tc.fallback)
					}
				}
			}
			if !found {
				t.Fatalf("provider %s declares no base URL fallback field", tc.id)
			}
		})
	}
}
