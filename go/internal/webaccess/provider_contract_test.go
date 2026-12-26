package webaccess

// provider_contract_test.go pins the provider-neutral contract: the declared
// descriptors, the credential injection driven by AuthRule, the failure
// classification, and the REST description adapter later stages use to register
// providers without brand code.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSearchProviderDescriptorsAreComplete(t *testing.T) {
	descriptors := SearchProviderDescriptors()
	if len(descriptors) != len(DefaultSearchProviders) {
		t.Fatalf("registered search providers = %d, want %d", len(descriptors), len(DefaultSearchProviders))
	}
	for i, want := range DefaultSearchProviders[:] {
		if descriptors[i].ID != want {
			t.Fatalf("descriptor %d = %q, want default pool order %q", i, descriptors[i].ID, want)
		}
	}
	seen := map[string]bool{}
	for _, descriptor := range descriptors {
		if descriptor.ID == "" || descriptor.Label == "" {
			t.Fatalf("provider %q has an incomplete descriptor: %+v", descriptor.ID, descriptor)
		}
		if seen[descriptor.ID] {
			t.Fatalf("duplicate provider id %q", descriptor.ID)
		}
		seen[descriptor.ID] = true
		if unsupportedSearchProviders[descriptor.ID] {
			t.Fatalf("provider %q is registered but still listed as unsupported", descriptor.ID)
		}
		fields := map[string]ConfigField{}
		for _, field := range descriptor.Config {
			if field.Key == "" || field.Label == "" {
				t.Fatalf("provider %q declares an incomplete config field: %+v", descriptor.ID, field)
			}
			if _, duplicate := fields[field.Key]; duplicate {
				t.Fatalf("provider %q declares config key %q twice", descriptor.ID, field.Key)
			}
			switch field.Type {
			case ConfigFieldString, ConfigFieldNumber, ConfigFieldBoolean:
			default:
				t.Fatalf("provider %q declares unknown config type %q", descriptor.ID, field.Type)
			}
			fields[field.Key] = field
		}
		authed := map[string]bool{}
		for _, rule := range descriptor.Auth {
			field, declared := fields[rule.Field]
			if !declared {
				t.Fatalf("provider %q auth rule references undeclared field %q", descriptor.ID, rule.Field)
			}
			if !field.Secret {
				t.Fatalf("provider %q auth field %q must be secret", descriptor.ID, rule.Field)
			}
			if authed[rule.Field] {
				t.Fatalf("provider %q declares two auth rules for %q", descriptor.ID, rule.Field)
			}
			authed[rule.Field] = true
			if rule.Name == "" {
				t.Fatalf("provider %q auth rule for %q has no inject name", descriptor.ID, rule.Field)
			}
			switch rule.In {
			case AuthHeader, AuthQuery, AuthBody:
			default:
				t.Fatalf("provider %q auth rule for %q declares unknown location %q", descriptor.ID, rule.Field, rule.In)
			}
		}
		for _, field := range descriptor.Config {
			if field.Secret && !authed[field.Key] {
				t.Fatalf("provider %q secret field %q has no auth rule, so the credential could never be injected", descriptor.ID, field.Key)
			}
		}
		for _, capability := range descriptor.Capabilities {
			switch capability {
			case CapabilityAnswer, CapabilityInlineContent, CapabilityRecency,
				CapabilityDomain, CapabilityCategory, CapabilityObjective, CapabilityModel:
			default:
				t.Fatalf("provider %q declares unknown capability %q", descriptor.ID, capability)
			}
		}
	}
}

// The credential path is the descriptor's AuthRule applied by the shared
// executor: a header gets the declared prefix, a body and a query parameter get
// the bare value.
func TestAuthRuleInjectionThroughExecutor(t *testing.T) {
	const (
		headerKey = "spec-header-secret"
		bodyKey   = "spec-body-secret"
		queryKey  = "spec-query-secret"
	)
	var mu sync.Mutex
	var seenHeader, seenBody, seenQuery, seenExtra string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := map[string]any{}
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&body)
		}
		mu.Lock()
		seenHeader = r.Header.Get("Authorization")
		seenExtra = r.Header.Get("X-Spec")
		seenBody, _ = body["api_key"].(string)
		seenQuery = r.URL.Query().Get("key")
		mu.Unlock()
		_, _ = w.Write([]byte(`{"results":[{"title":"t","url":"https://ok.test/1","snippet":"s"}]}`))
	}))
	defer srv.Close()

	descriptor := ProviderDescriptor{
		ID:    "specauth",
		Label: "Spec Auth",
		Config: []ConfigField{
			{Key: "WEB_TOOLS_SPEC_HEADER_API_KEY", Label: "header key", Type: ConfigFieldString, Secret: true},
			{Key: "WEB_TOOLS_SPEC_BODY_API_KEY", Label: "body key", Type: ConfigFieldString, Secret: true},
			{Key: "WEB_TOOLS_SPEC_QUERY_API_KEY", Label: "query key", Type: ConfigFieldString, Secret: true},
		},
		Auth: []AuthRule{
			{Field: "WEB_TOOLS_SPEC_HEADER_API_KEY", In: AuthHeader, Name: "Authorization", Prefix: "Bot "},
			{Field: "WEB_TOOLS_SPEC_BODY_API_KEY", In: AuthBody, Name: "api_key"},
			{Field: "WEB_TOOLS_SPEC_QUERY_API_KEY", In: AuthQuery, Name: "key"},
		},
	}
	registerProvider(newRESTProvider(descriptor, restSpec{
		BaseURL: srv.URL,
		Header:  map[string]string{"X-Spec": "static"},
		Body:    []restParam{{Name: "q", Source: restFromQuery}},
		Results: restResults{List: []string{"results"}, Title: []string{"title"}, URL: []string{"url"}},
	}))
	t.Cleanup(func() { delete(providerRegistry, descriptor.ID) })

	svc := newTestService(t, MapConfig{
		KeySearchProviders:              descriptor.ID,
		"WEB_TOOLS_SPEC_HEADER_API_KEY": headerKey,
		"WEB_TOOLS_SPEC_BODY_API_KEY":   bodyKey,
		"WEB_TOOLS_SPEC_QUERY_API_KEY":  queryKey,
	}, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: "q"})
	if res.IsError {
		t.Fatalf("search failed: %s", res.Error)
	}
	mu.Lock()
	defer mu.Unlock()
	if seenHeader != "Bot "+headerKey {
		t.Fatalf("header rule injected %q, want the declared prefix plus the value", seenHeader)
	}
	if seenExtra != "static" {
		t.Fatalf("declared static header = %q", seenExtra)
	}
	if seenBody != bodyKey {
		t.Fatalf("body rule injected %q", seenBody)
	}
	if seenQuery != queryKey {
		t.Fatalf("query rule injected %q", seenQuery)
	}
	for _, text := range []string{res.Error, contentText(res)} {
		for _, secret := range []string{headerKey, bodyKey, queryKey} {
			if strings.Contains(text, secret) {
				t.Fatalf("credential %q leaked into the tool output", secret)
			}
		}
	}
}

func TestProviderErrorClassification(t *testing.T) {
	statusServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		code, _ := strconv.Atoi(r.URL.Query().Get("code"))
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"error":"spec body"}`))
	}))
	defer statusServer.Close()

	const secret = "spec-leaky-secret"
	leakServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"upstream rejected ` + secret + `"}`))
	}))
	defer leakServer.Close()

	slowServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(200 * time.Millisecond)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer slowServer.Close()

	svc := newTestService(t, MapConfig{}, Options{})
	cases := []struct {
		status int
		want   ProviderErrorKind
	}{
		{401, ProviderErrorAuth},
		{403, ProviderErrorAuth},
		{402, ProviderErrorQuota},
		{429, ProviderErrorRateLimit},
		{400, ProviderErrorInvalidRequest},
		{504, ProviderErrorTimeout},
		{503, ProviderErrorTransient},
		{418, ProviderErrorUnknown},
	}
	for _, tc := range cases {
		_, status, err := svc.sendOutbound(context.Background(), outboundRequest{
			Label:  "Spec",
			Method: http.MethodPost,
			URL:    statusServer.URL,
			Query:  map[string][]string{"code": {strconv.Itoa(tc.status)}},
			Body:   map[string]any{},
		}, 0)
		var classified *ProviderError
		if !errors.As(err, &classified) {
			t.Fatalf("status %d: expected a classified error, got %v", tc.status, err)
		}
		if classified.Kind != tc.want {
			t.Fatalf("status %d classified as %q, want %q", tc.status, classified.Kind, tc.want)
		}
		if classified.Status != tc.status || status != tc.status {
			t.Fatalf("status %d reported as %d/%d", tc.status, classified.Status, status)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, _, err := svc.sendOutbound(ctx, outboundRequest{Label: "Spec", Method: http.MethodGet, URL: slowServer.URL}, 0)
	var timedOut *ProviderError
	if !errors.As(err, &timedOut) || timedOut.Kind != ProviderErrorTimeout {
		t.Fatalf("deadline classification = %v", err)
	}

	_, _, err = svc.sendOutbound(context.Background(), outboundRequest{
		Label:  "Spec",
		Method: http.MethodGet,
		URL:    leakServer.URL,
		redact: []string{secret},
	}, 0)
	var leaked *ProviderError
	if !errors.As(err, &leaked) || leaked.Kind != ProviderErrorTransient {
		t.Fatalf("expected a transient upstream error, got %v", err)
	}
	if strings.Contains(leaked.Message, secret) {
		t.Fatalf("upstream body kept the credential: %q", leaked.Message)
	}
	if !strings.Contains(leaked.Message, "[redacted]") {
		t.Fatalf("redaction marker missing from %q", leaked.Message)
	}
	if !strings.Contains(leaked.Message, "Spec API error 500") {
		t.Fatalf("classified message should name the provider and status: %q", leaked.Message)
	}

	cancelled, stop := context.WithCancel(context.Background())
	stop()
	_, _, err = svc.sendOutbound(cancelled, outboundRequest{Label: "Spec", Method: http.MethodGet, URL: slowServer.URL}, 0)
	var aborted *ProviderError
	if !errors.As(err, &aborted) || aborted.Kind != ProviderErrorCancelled {
		t.Fatalf("cancellation classification = %v", err)
	}
}

// A restSpec provider declares its request and response shape; the core applies
// the limits, the auth injection and the domain filtering around it.
func TestRESTDescriptionProviderExecution(t *testing.T) {
	type received struct {
		path   string
		header string
		body   map[string]any
	}
	var mu sync.Mutex
	var seen received
	payload := map[string]any{
		"answer": "answer from spec",
		"web": map[string]any{
			"results": []map[string]any{
				{"title": "Spec One", "url": "https://ok.test/1", "snippet": "first", "content": "body one"},
				{"title": "Spec Two", "url": "https://ok.test/2", "snippet": "second", "content": "body two"},
			},
		},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := map[string]any{}
		if r.Body != nil {
			_ = json.NewDecoder(r.Body).Decode(&body)
		}
		mu.Lock()
		seen = received{path: r.URL.Path, header: r.Header.Get("Authorization"), body: body}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(payload)
	}))
	defer srv.Close()

	descriptor := ProviderDescriptor{
		ID:           "testspec",
		Label:        "Spec",
		Capabilities: Capabilities{CapabilityAnswer, CapabilityInlineContent, CapabilityRecency, CapabilityDomain},
		Config: []ConfigField{
			{Key: "WEB_TOOLS_TESTSPEC_BASE_URL", Label: "base", Type: ConfigFieldString},
			{Key: "WEB_TOOLS_TESTSPEC_API_KEY", Label: "key", Type: ConfigFieldString, Secret: true},
		},
		Auth: []AuthRule{{Field: "WEB_TOOLS_TESTSPEC_API_KEY", In: AuthHeader, Name: "Authorization", Prefix: "Bearer "}},
	}
	registerProvider(newRESTProvider(descriptor, restSpec{
		BaseURL: "https://api.spec.test/search",
		Path:    "/v1/search",
		Body: []restParam{
			{Name: "q", Source: restFromQuery},
			{Name: "count", Source: restFromNumResults, Value: 5},
			{Name: "freshness", Source: restFromRecencyFilter},
			{Name: "include", Source: restFromDomainFilter, Domains: restDomainInclude},
			{Name: "exclude", Source: restFromDomainFilter, Domains: restDomainExclude},
			{Name: "full", Source: restFromConstant, Value: true, OnlyWhen: restFromIncludeContent},
		},
		Results: restResults{
			List:    []string{"web.results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "content"},
			Content: []string{"content"},
		},
		Answer: []string{"answer"},
	}))
	t.Cleanup(func() { delete(providerRegistry, descriptor.ID) })

	svc := newTestService(t, MapConfig{
		KeySearchProviders:            descriptor.ID,
		"WEB_TOOLS_TESTSPEC_BASE_URL": srv.URL,
		"WEB_TOOLS_TESTSPEC_API_KEY":  "spec-key",
	}, Options{})
	res := svc.Search(context.Background(), SearchParams{
		Query:          "spec query",
		NumResults:     2,
		IncludeContent: true,
		RecencyFilter:  "week",
		DomainFilter:   []string{"ok.test", "-bad.test"},
	})
	if res.IsError {
		t.Fatalf("spec provider search failed: %s", res.Error)
	}
	mu.Lock()
	if seen.path != "/v1/search" {
		t.Fatalf("request path = %q, want the declared path appended to the base", seen.path)
	}
	if seen.header != "Bearer spec-key" {
		t.Fatalf("auth header = %q", seen.header)
	}
	wantBody := map[string]any{
		"q":         "spec query",
		"count":     float64(2),
		"freshness": "week",
		"include":   []any{"ok.test"},
		"exclude":   []any{"bad.test"},
		"full":      true,
	}
	for key, want := range wantBody {
		got, ok := seen.body[key]
		if !ok {
			t.Fatalf("body is missing %q: %+v", key, seen.body)
		}
		if !equalJSON(got, want) {
			t.Fatalf("body[%q] = %#v, want %#v", key, got, want)
		}
	}
	mu.Unlock()

	q := res.StructuredContent.Queries[0]
	if len(q.Providers) != 1 || q.Providers[0] != descriptor.ID {
		t.Fatalf("providers = %v", q.Providers)
	}
	if q.Answer != "answer from spec" {
		t.Fatalf("answer = %q", q.Answer)
	}
	if len(q.Results) != 2 || q.Results[0].URL != "https://ok.test/1" || q.Results[1].Title != "Spec Two" {
		t.Fatalf("parsed results = %+v", q.Results)
	}
	if q.Results[0].Snippet != "first" {
		t.Fatalf("snippet should prefer the first declared path: %+v", q.Results[0])
	}
	if !strings.Contains(contentText(res), "## Inline content") || !strings.Contains(contentText(res), "body one") {
		t.Fatalf("inline content missing from the tool text: %q", contentText(res))
	}
}

func equalJSON(got, want any) bool {
	gotJSON, err := json.Marshal(got)
	if err != nil {
		return false
	}
	wantJSON, err := json.Marshal(want)
	if err != nil {
		return false
	}
	return string(gotJSON) == string(wantJSON)
}

// Providers inside one query start together and never run one after another:
// the barrier only releases once all three are inside their call. A provider
// that fails still leaves the other results in the merged list.
func TestSearchProvidersRunConcurrently(t *testing.T) {
	var active int32
	var maxActive int32
	entered := make(chan struct{}, 3)
	release := make(chan struct{})
	track := func(ctx context.Context) {
		current := atomic.AddInt32(&active, 1)
		for {
			previous := atomic.LoadInt32(&maxActive)
			if current <= previous || atomic.CompareAndSwapInt32(&maxActive, previous, current) {
				break
			}
		}
		entered <- struct{}{}
		select {
		case <-release:
		case <-ctx.Done():
		}
	}
	registerTestSearchProvider(t, "testpar-a", "Para A", nil, func(ctx context.Context, _ *Service, _ string, _ providerSearchOptions) (providerSearchResponse, error) {
		track(ctx)
		defer atomic.AddInt32(&active, -1)
		return providerSearchResponse{Results: []SearchHit{{Title: "a", URL: "https://par.test/a", Snippet: "a"}}}, nil
	})
	registerTestSearchProvider(t, "testpar-b", "Para B", nil, func(ctx context.Context, _ *Service, _ string, _ providerSearchOptions) (providerSearchResponse, error) {
		track(ctx)
		defer atomic.AddInt32(&active, -1)
		return providerSearchResponse{Results: []SearchHit{{Title: "b", URL: "https://par.test/b", Snippet: "b"}}}, nil
	})
	registerTestSearchProvider(t, "testpar-c", "Para C", nil, func(ctx context.Context, _ *Service, _ string, _ providerSearchOptions) (providerSearchResponse, error) {
		track(ctx)
		defer atomic.AddInt32(&active, -1)
		return providerSearchResponse{}, errors.New("concurrent failure")
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testpar-a,testpar-b,testpar-c"}, Options{})
	done := make(chan SearchResult, 1)
	go func() { done <- svc.Search(context.Background(), SearchParams{Query: "q"}) }()
	for i := 0; i < 3; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatalf("waiting for %d-th provider call: providers are running serially", i+1)
		}
	}
	close(release)
	var res SearchResult
	select {
	case res = <-done:
	case <-time.After(2 * time.Second):
		t.Fatalf("Search did not finish after the barrier released")
	}
	if res.IsError {
		t.Fatalf("one failing provider must not fail the query: %s", res.Error)
	}
	if got := atomic.LoadInt32(&maxActive); got != 3 {
		t.Fatalf("max concurrent provider calls = %d, want 3", got)
	}
	q := res.StructuredContent.Queries[0]
	if len(q.Results) != 2 || q.Results[0].URL != "https://par.test/a" || q.Results[1].URL != "https://par.test/b" {
		t.Fatalf("merged results = %+v", q.Results)
	}
}

// A transport failure must not echo the request URL, which can carry both the
// user query and an AuthQuery credential.
func TestTransportErrorDropsRequestURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{}`))
	}))
	url := srv.URL + "/search?q=query-token&key=auth-token"
	srv.Close()

	svc := newTestService(t, MapConfig{}, Options{})
	_, _, err := svc.sendOutbound(context.Background(), outboundRequest{
		Label:  "Spec",
		Method: http.MethodGet,
		URL:    url,
		redact: []string{"query-token", "auth-token"},
	}, 0)
	var classified *ProviderError
	if !errors.As(err, &classified) || classified.Kind != ProviderErrorNetwork {
		t.Fatalf("expected a network error, got %v", err)
	}
	for _, forbidden := range []string{"query-token", "auth-token", "/search"} {
		if strings.Contains(classified.Message, forbidden) {
			t.Fatalf("transport error kept %q: %q", forbidden, classified.Message)
		}
	}
}

// Legacy provider functions still build their own requests, but the shared
// executor must scrub both their credential and their query from an echoed
// upstream error before Search exposes it.
func TestLegacyProviderErrorRedactsSecretAndQuery(t *testing.T) {
	const (
		secret = "sk-TESTONLY-legacy-secret" // privacy:allow — synthetic test fixture
		query  = "legacy echoed query"
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"echoed ` + secret + ` and ` + query + `"}`))
	}))
	defer srv.Close()

	svc := newTestService(t, MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  secret,
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
	}, Options{})
	res := svc.Search(context.Background(), SearchParams{Query: query})
	if !res.IsError {
		t.Fatalf("expected the upstream 500 to fail the query")
	}
	for _, forbidden := range []string{secret, query} {
		if strings.Contains(res.Error, forbidden) {
			t.Fatalf("legacy provider error kept %q: %q", forbidden, res.Error)
		}
	}
}
