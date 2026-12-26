package webaccess

// restspec_test.go pins the data-description adapter on its own: every request
// source it can map, every response shape it can read, the failure envelope, and
// one provider that exists only as a description plus a descriptor.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// restProbe records the last request a probe provider sent.
type restProbe struct {
	method string
	path   string
	query  url.Values
	body   map[string]any
}

func (p *restProbe) handle(response string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p.method = r.Method
		p.path = r.URL.Path
		p.query = r.URL.Query()
		if r.Body != nil {
			raw, _ := io.ReadAll(r.Body)
			if len(raw) > 0 {
				var body map[string]any
				if err := json.Unmarshal(raw, &body); err == nil {
					p.body = body
				}
			}
		}
		_, _ = w.Write([]byte(response))
	}
}

const restProbeID = "restprobe"

// runRESTProbe registers one description-only provider, points it at a local
// upstream and runs a search through the real Service dispatch.
func runRESTProbe(t *testing.T, spec restSpec, response string, params SearchParams, opts Options) (restProbe, SearchResult) {
	t.Helper()
	probe := restProbe{}
	srv := httptest.NewServer(probe.handle(response))
	t.Cleanup(srv.Close)
	if spec.BaseURL == "" {
		spec.BaseURL = srv.URL
	}
	if spec.Path == "" {
		spec.Path = "/probe"
	}
	descriptor := ProviderDescriptor{
		ID:    restProbeID,
		Label: "REST Probe",
		Config: []ConfigField{
			{Key: providerBaseURLConfig(restProbeID), Label: "REST Probe base", Type: ConfigFieldString},
		},
	}
	registerProvider(newRESTProvider(descriptor, spec))
	t.Cleanup(func() { delete(providerRegistry, restProbeID) })
	cfg := MapConfig{
		KeySearchProviders:                 restProbeID,
		providerBaseURLConfig(restProbeID): srv.URL,
	}
	svc := newTestService(t, cfg, opts)
	return probe, svc.Search(context.Background(), params)
}

func TestRESTSpecMapsRequestSources(t *testing.T) {
	fixedNow := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name   string
		params func() SearchParams
		spec   restSpec
		check  func(t *testing.T, p restProbe)
	}{
		{
			name:   "query",
			params: func() SearchParams { return SearchParams{Query: "probe query"} },
			spec:   restSpec{Body: []restParam{{Name: "q", Source: restFromQuery}}},
			check: func(t *testing.T, p restProbe) {
				if p.body["q"] != "probe query" {
					t.Fatalf("body q = %#v", p.body["q"])
				}
			},
		},
		{
			name: "queryConstrained embeds both domain sides",
			params: func() SearchParams {
				return SearchParams{Query: "probe query", DomainFilter: []string{"ok.test", "-bad.test"}}
			},
			spec: restSpec{Query: []restParam{{Name: "q", Source: restFromQueryConstrained}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.query.Get("q"); got != "probe query site:ok.test -site:bad.test" {
					t.Fatalf("q = %q", got)
				}
			},
		},
		{
			name:   "queryConstrained include side only",
			params: func() SearchParams { return SearchParams{Query: "q", DomainFilter: []string{"ok.test"}} },
			spec:   restSpec{Body: []restParam{{Name: "q", Source: restFromQueryConstrained, Domains: restDomainInclude}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["q"]; got != "q site:ok.test" {
					t.Fatalf("q = %#v", got)
				}
			},
		},
		{
			name:   "queryConstrained exclude side only",
			params: func() SearchParams { return SearchParams{Query: "q", DomainFilter: []string{"-bad.test"}} },
			spec:   restSpec{Body: []restParam{{Name: "q", Source: restFromQueryConstrained, Domains: restDomainExclude}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["q"]; got != "q -site:bad.test" {
					t.Fatalf("q = %#v", got)
				}
			},
		},
		{
			name:   "numResults",
			params: func() SearchParams { return SearchParams{Query: "q", NumResults: 2} },
			spec:   restSpec{Body: []restParam{{Name: "count", Source: restFromNumResults, Value: 5}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["count"]; got != float64(2) {
					t.Fatalf("count = %#v, want the requested count", got)
				}
			},
		},
		{
			name:   "includeContent",
			params: func() SearchParams { return SearchParams{Query: "q", IncludeContent: true} },
			spec:   restSpec{Body: []restParam{{Name: "full", Source: restFromIncludeContent}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["full"]; got != true {
					t.Fatalf("full = %#v", got)
				}
			},
		},
		{
			name:   "recencyFilter",
			params: func() SearchParams { return SearchParams{Query: "q", RecencyFilter: "week"} },
			spec:   restSpec{Body: []restParam{{Name: "freshness", Source: restFromRecencyFilter}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["freshness"]; got != "week" {
					t.Fatalf("freshness = %#v", got)
				}
			},
		},
		{
			name:   "recencyFilter fallback",
			params: func() SearchParams { return SearchParams{Query: "q"} },
			spec:   restSpec{Body: []restParam{{Name: "freshness", Source: restFromRecencyFilter, Value: "year"}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["freshness"]; got != "year" {
					t.Fatalf("freshness = %#v, want the declared fallback", got)
				}
			},
		},
		{
			name:   "recencyDate is an absolute cut-off",
			params: func() SearchParams { return SearchParams{Query: "q", RecencyFilter: "week"} },
			spec:   restSpec{Body: []restParam{{Name: "startPublishedDate", Source: restFromRecencyDate}}},
			check: func(t *testing.T, p restProbe) {
				want := fixedNow.Add(-7 * 24 * time.Hour).Format(time.RFC3339)
				if got := p.body["startPublishedDate"]; got != want {
					t.Fatalf("startPublishedDate = %#v, want %s", got, want)
				}
			},
		},
		{
			name:   "domainFilter both sides",
			params: func() SearchParams { return SearchParams{Query: "q", DomainFilter: []string{"ok.test", "-bad.test"}} },
			spec: restSpec{Body: []restParam{
				{Name: "include", Source: restFromDomainFilter, Domains: restDomainInclude},
				{Name: "exclude", Source: restFromDomainFilter, Domains: restDomainExclude},
			}},
			check: func(t *testing.T, p restProbe) {
				include, _ := p.body["include"].([]any)
				exclude, _ := p.body["exclude"].([]any)
				if len(include) != 1 || include[0] != "ok.test" || len(exclude) != 1 || exclude[0] != "bad.test" {
					t.Fatalf("include/exclude = %#v/%#v", p.body["include"], p.body["exclude"])
				}
			},
		},
		{
			name:   "category passes through",
			params: func() SearchParams { return SearchParams{Query: "q", Category: "news"} },
			spec:   restSpec{Body: []restParam{{Name: "category", Source: restFromCategory}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["category"]; got != "news" {
					t.Fatalf("category = %#v", got)
				}
			},
		},
		{
			name:   "objective falls back to the query",
			params: func() SearchParams { return SearchParams{Query: "probe query"} },
			spec:   restSpec{Body: []restParam{{Name: "objective", Source: restFromObjective}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["objective"]; got != "probe query" {
					t.Fatalf("objective = %#v, want the query", got)
				}
			},
		},
		{
			name:   "objective keeps the caller's text",
			params: func() SearchParams { return SearchParams{Query: "q", Objective: "objective x"} },
			spec:   restSpec{Body: []restParam{{Name: "objective", Source: restFromObjective}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["objective"]; got != "objective x" {
					t.Fatalf("objective = %#v", got)
				}
			},
		},
		{
			name:   "model",
			params: func() SearchParams { return SearchParams{Query: "q", Model: "probe-model"} },
			spec:   restSpec{Body: []restParam{{Name: "model", Source: restFromModel, Value: "default-model"}}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["model"]; got != "probe-model" {
					t.Fatalf("model = %#v", got)
				}
			},
		},
		{
			name:   "onlyWhen gate drops the parameter",
			params: func() SearchParams { return SearchParams{Query: "q"} },
			spec: restSpec{Body: []restParam{
				{Name: "q", Source: restFromQuery},
				{Name: "full", Source: restFromConstant, Value: true, OnlyWhen: restFromIncludeContent},
			}},
			check: func(t *testing.T, p restProbe) {
				if _, ok := p.body["full"]; ok {
					t.Fatalf("gated parameter was sent: %#v", p.body)
				}
			},
		},
		{
			name:   "onlyWhenIn accepts a declared value",
			params: func() SearchParams { return SearchParams{Query: "q", Category: "news"} },
			spec: restSpec{Body: []restParam{
				{Name: "topic", Source: restFromConstant, Value: "news", OnlyWhen: restFromCategory, OnlyWhenIn: []string{"news"}},
			}},
			check: func(t *testing.T, p restProbe) {
				if got := p.body["topic"]; got != "news" {
					t.Fatalf("topic = %#v", got)
				}
			},
		},
		{
			name:   "onlyWhenIn rejects another value",
			params: func() SearchParams { return SearchParams{Query: "q", Category: "docs"} },
			spec: restSpec{Body: []restParam{
				{Name: "topic", Source: restFromConstant, Value: "news", OnlyWhen: restFromCategory, OnlyWhenIn: []string{"news"}},
			}},
			check: func(t *testing.T, p restProbe) {
				if _, ok := p.body["topic"]; ok {
					t.Fatalf("topic was sent for an undeclared category: %#v", p.body)
				}
			},
		},
		{
			name:   "array wraps a scalar in a list",
			params: func() SearchParams { return SearchParams{Query: "probe query"} },
			spec:   restSpec{Body: []restParam{{Name: "queries", Source: restFromQuery, Array: true}}},
			check: func(t *testing.T, p restProbe) {
				list, _ := p.body["queries"].([]any)
				if len(list) != 1 || list[0] != "probe query" {
					t.Fatalf("queries = %#v", p.body["queries"])
				}
			},
		},
		{
			name:   "dotted name nests the body",
			params: func() SearchParams { return SearchParams{Query: "probe query"} },
			spec: restSpec{Body: []restParam{
				{Name: "messages.0.role", Source: restFromConstant, Value: "user"},
				{Name: "messages.0.content", Source: restFromQuery},
			}},
			check: func(t *testing.T, p restProbe) {
				messages, _ := p.body["messages"].([]any)
				if len(messages) != 1 {
					t.Fatalf("messages = %#v", p.body["messages"])
				}
				message, _ := messages[0].(map[string]any)
				if message["role"] != "user" || message["content"] != "probe query" {
					t.Fatalf("message = %#v", messages[0])
				}
			},
		},
		{
			name:   "get method keeps the declared path",
			params: func() SearchParams { return SearchParams{Query: "probe query"} },
			spec:   restSpec{Method: "GET", Query: []restParam{{Name: "q", Source: restFromQuery}}},
			check: func(t *testing.T, p restProbe) {
				if p.method != http.MethodGet || p.path != "/probe" {
					t.Fatalf("request = %s %s", p.method, p.path)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts := Options{Now: func() time.Time { return fixedNow }}
			probe, res := runRESTProbe(t, tc.spec, `{"results":[{"title":"probe","url":"https://ok.test/probe"}]}`, tc.params(), opts)
			if res.IsError {
				t.Fatalf("probe search failed: %s", res.Error)
			}
			tc.check(t, probe)
		})
	}
}

func TestRESTSpecMapsResponseFields(t *testing.T) {
	const payload = `{
		"answer": "spec answer",
		"primary": {"hits": [
			{"title": "Primary One", "url": "https://ok.test/one", "snippet": "one snippet", "body": "one body"},
			{"title": "Primary Two", "url": "https://ok.test/two", "content": "two content"}
		]},
		"secondary": [
			{"kind": 1, "url": "https://ok.test/skipped"},
			{}
		],
		"cited": ["https://ok.test/cited"]
	}`
	spec := restSpec{
		Results: restResults{
			List:           []string{"primary.hits"},
			Extra:          []string{"secondary", "cited"},
			Title:          []string{"title"},
			URL:            []string{"url"},
			Snippet:        []string{"snippet"},
			Content:        []string{"body", "content"},
			SkipWhenTruthy: []string{"kind"},
		},
		Answer: []string{"answer"},
	}
	params := SearchParams{Query: "q", NumResults: 3, IncludeContent: true}
	probe, res := runRESTProbe(t, spec, payload, params, Options{})
	if res.IsError {
		t.Fatalf("probe search failed: %s", res.Error)
	}
	_ = probe
	query := res.StructuredContent.Queries[0]
	if query.Error != nil {
		t.Fatalf("query error: %s", *query.Error)
	}
	if query.Answer != "spec answer" {
		t.Fatalf("answer = %q", query.Answer)
	}
	if len(query.Results) != 3 {
		t.Fatalf("results = %+v, want 3 after skipping the flagged entry", query.Results)
	}
	wantURLs := []string{"https://ok.test/one", "https://ok.test/two", "https://ok.test/cited"}
	for i, want := range wantURLs {
		if query.Results[i].URL != want {
			t.Fatalf("result %d url = %q, want %q (order = %+v)", i, query.Results[i].URL, want, query.Results)
		}
	}
	if query.Results[0].Snippet != "one snippet" {
		t.Fatalf("snippet should come from the declared path: %+v", query.Results[0])
	}
	if query.Results[1].Snippet != "two content" {
		t.Fatalf("snippet should fall back to content: %+v", query.Results[1])
	}
	if query.Results[2].Title != "https://ok.test/cited" {
		t.Fatalf("a bare citation uses its URL as the title: %+v", query.Results[2])
	}
	// Inline content follows only the results that survived, never the skipped
	// entry or the bare citation, which carries no body
	text := contentText(res)
	if !strings.Contains(text, "one body") || !strings.Contains(text, "two content") {
		t.Fatalf("inline content missing from %q", text)
	}
	if strings.Contains(text, "https://ok.test/skipped") {
		t.Fatalf("flagged entry reaches the output: %q", text)
	}
}

func TestRESTSpecMapsFailureEnvelope(t *testing.T) {
	cases := []struct {
		name     string
		payload  string
		failure  []restFailure
		wantErr  string
		wantHits int
	}{
		{
			name:    "flag reports failure",
			payload: `{"success": false, "error": "upstream refused the crawl"}`,
			failure: []restFailure{{Paths: []string{"success"}, Message: []string{"error"}}},
			wantErr: "upstream refused the crawl",
		},
		{
			name:    "status code outside the accepted list",
			payload: `{"code": 500, "msg": "quota exhausted"}`,
			failure: []restFailure{{Paths: []string{"code"}, Success: []string{"0", "200"}, Message: []string{"msg"}}},
			wantErr: "quota exhausted",
		},
		{
			name:     "accepted status code",
			payload:  `{"code": 200, "msg": "ok", "results":[{"title":"t","url":"https://ok.test/accepted"}]}`,
			failure:  []restFailure{{Paths: []string{"code"}, Success: []string{"0", "200"}, Message: []string{"msg"}}},
			wantHits: 1,
		},
		{
			name:     "missing flag is not a failure",
			payload:  `{"results":[{"title":"t","url":"https://ok.test/absent"}]}`,
			failure:  []restFailure{{Paths: []string{"success"}, Message: []string{"error"}}},
			wantHits: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spec := restSpec{
				Failure: tc.failure,
				Results: restResults{List: []string{"results"}, Title: []string{"title"}, URL: []string{"url"}},
			}
			_, res := runRESTProbe(t, spec, tc.payload, SearchParams{Query: "q"}, Options{})
			if tc.wantErr != "" {
				if !res.IsError || !strings.Contains(res.Error, tc.wantErr) {
					t.Fatalf("isError=%v error=%q, want %q", res.IsError, res.Error, tc.wantErr)
				}
				return
			}
			if res.IsError {
				t.Fatalf("accepted response failed: %s", res.Error)
			}
			if got := len(res.StructuredContent.Queries[0].Results); got != tc.wantHits {
				t.Fatalf("results = %d, want %d", got, tc.wantHits)
			}
		})
	}
}

// A provider that exists only as a descriptor plus a data description is a
// first-class citizen: it projects its configuration, injects its credential and
// answers with mapped results, without a line of Go written for it.
func TestRESTSyntheticProviderNeedsOnlyADescription(t *testing.T) {
	const (
		id     = "acme"
		secret = "sk-TESTONLY-acme-synthetic" // privacy:allow — synthetic test fixture
	)
	var seenKey, seenPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenKey = r.Header.Get("x-acme-key")
		seenPath = r.URL.Path
		_, _ = w.Write([]byte(`{"web":{"items":[{"label":"Acme","link":"https://ok.test/acme","text":"acme body"}]}}`))
	}))
	defer srv.Close()

	descriptor := ProviderDescriptor{
		ID:           id,
		Label:        "Acme",
		Capabilities: Capabilities{CapabilityInlineContent, CapabilityDomain},
		Config: []ConfigField{
			{Key: "WEB_TOOLS_ACME_API_KEY", Label: "Acme API KEY", Type: ConfigFieldString, Secret: true, Description: "Acme 服务的 API KEY（只写不读）"},
			{Key: "WEB_TOOLS_ACME_BASE_URL", Label: "Acme 服务地址", Type: ConfigFieldString, Fallback: "https://api.acme.test"},
		},
		Auth: []AuthRule{{Field: "WEB_TOOLS_ACME_API_KEY", In: AuthHeader, Name: "x-acme-key"}},
	}
	registerProvider(newRESTProvider(descriptor, restSpec{
		Path: "search",
		Body: []restParam{
			{Name: "q", Source: restFromQueryConstrained},
			{Name: "limit", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:    []string{"web.items"},
			Title:   []string{"label"},
			URL:     []string{"link"},
			Snippet: []string{"text"},
			Content: []string{"text"},
		},
	}))
	t.Cleanup(func() { delete(providerRegistry, id) })

	// The catalog picks the description up unchanged, which is what the panel
	// projects
	var projected *ProviderDescriptor
	for _, entry := range SearchProviderDescriptors() {
		if entry.ID == id {
			d := entry
			projected = &d
		}
	}
	if projected == nil {
		t.Fatalf("description-only provider %q missing from the catalog", id)
	}
	if len(projected.Config) != 2 {
		t.Fatalf("projected config = %+v", projected.Config)
	}

	svc := newTestService(t, MapConfig{
		KeySearchProviders:        id,
		"WEB_TOOLS_ACME_API_KEY":  secret,
		"WEB_TOOLS_ACME_BASE_URL": srv.URL,
	}, Options{})
	res := svc.Search(context.Background(), SearchParams{
		Query:          "acme query",
		DomainFilter:   []string{"ok.test"},
		IncludeContent: true,
	})
	if res.IsError {
		t.Fatalf("description-only provider failed: %s", res.Error)
	}
	if seenKey != secret {
		t.Fatalf("credential was not injected by the descriptor's auth rule: %q", seenKey)
	}
	if seenPath != "/search" {
		t.Fatalf("request path = %q", seenPath)
	}
	query := res.StructuredContent.Queries[0]
	if len(query.Results) != 1 || query.Results[0].URL != "https://ok.test/acme" || query.Results[0].Title != "Acme" {
		t.Fatalf("mapped results = %+v", query.Results)
	}
	for _, text := range []string{res.Error, contentText(res)} {
		if strings.Contains(text, secret) {
			t.Fatalf("credential leaked into the tool output")
		}
	}
}
