package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/webaccess"
)

type fakeWebTools struct {
	searchResult webaccess.SearchResult
	fetchResult  webaccess.FetchResult
	searchParams *webaccess.SearchParams
	fetchParams  *webaccess.FetchParams
	searchCalls  int
	fetchCalls   int
}

func (f *fakeWebTools) Search(_ context.Context, p webaccess.SearchParams) webaccess.SearchResult {
	f.searchCalls++
	cp := p
	f.searchParams = &cp
	return f.searchResult
}

func (f *fakeWebTools) Fetch(_ context.Context, p webaccess.FetchParams) webaccess.FetchResult {
	f.fetchCalls++
	cp := p
	f.fetchParams = &cp
	return f.fetchResult
}

func strPtr(v string) *string { return &v }

func okSearchResult() webaccess.SearchResult {
	return webaccess.SearchResult{StructuredContent: &webaccess.SearchStructuredContent{
		ResponseID: "resp-search-1",
		Queries: []webaccess.SearchQueryStructured{{
			Query:   "first angle",
			Answer:  "answer one",
			Error:   nil,
			Results: []webaccess.SearchHit{{Title: "Hit One", URL: "https://example.com/one", Snippet: "snip"}},
		}},
	}}
}

func okFetchResult() webaccess.FetchResult {
	return webaccess.FetchResult{StructuredContent: &webaccess.FetchStructuredContent{
		ResponseID: strPtr("resp-fetch-1"),
		URLs: []webaccess.FetchURLStructured{{
			URL:     "https://example.com/page",
			Title:   "Page",
			Content: "body text",
		}},
	}}
}

func webAPITestServer(tools WebTools, required bool) *Server {
	srv := &Server{
		WebTools:      tools,
		RequireAPIKey: required,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"gw-secret"}
		},
	}
	if !required {
		srv.RequireAPIKeyOf = func(context.Context) bool { return false }
	}
	return srv
}

func postWeb(t *testing.T, srv *Server, path, body string, key string) *httptest.ResponseRecorder {
	t.Helper()
	reader := strings.NewReader(body)
	req := httptest.NewRequest(http.MethodPost, path, reader)
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	rr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rr, req)
	return rr
}

// TestWebSearchSuccessShape pins the success contract: the request decodes
// into webaccess.SearchParams and the reply is the structured content itself
func TestWebSearchSuccessShape(t *testing.T) {
	tools := &fakeWebTools{searchResult: okSearchResult()}
	srv := webAPITestServer(tools, false)
	rr := postWeb(t, srv, "/v1/web/search", `{"queries":["first angle"],"numResults":3,"includeContent":true}`, "")
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	if tools.searchCalls != 1 || tools.searchParams == nil {
		t.Fatalf("webaccess Search not called once: calls=%d", tools.searchCalls)
	}
	if len(tools.searchParams.Queries) != 1 || tools.searchParams.Queries[0] != "first angle" || tools.searchParams.NumResults != 3 || !tools.searchParams.IncludeContent {
		t.Fatalf("params reaching webaccess = %+v", tools.searchParams)
	}
	var got webaccess.SearchStructuredContent
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("body not structured content: %v (%s)", err, rr.Body.String())
	}
	if got.ResponseID != "resp-search-1" || len(got.Queries) != 1 || got.Queries[0].Query != "first angle" || len(got.Queries[0].Results) != 1 || got.Queries[0].Results[0].URL != "https://example.com/one" {
		t.Fatalf("structured content = %+v", got)
	}
	if strings.Contains(rr.Body.String(), `"content"`) && !strings.Contains(rr.Body.String(), "answer one") {
		t.Fatalf("body looks like a tool-result wrapper instead of structured content: %s", rr.Body.String())
	}
}

// TestWebFetchSuccessShape pins the fetch twin of the search contract
func TestWebFetchSuccessShape(t *testing.T) {
	tools := &fakeWebTools{fetchResult: okFetchResult()}
	srv := webAPITestServer(tools, false)
	rr := postWeb(t, srv, "/v1/web/fetch", `{"urls":["https://example.com/page"],"mode":"raw"}`, "")
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	if tools.fetchCalls != 1 || tools.fetchParams == nil {
		t.Fatalf("webaccess Fetch not called once: calls=%d", tools.fetchCalls)
	}
	if len(tools.fetchParams.URLs) != 1 || tools.fetchParams.URLs[0] != "https://example.com/page" || tools.fetchParams.Mode != "raw" {
		t.Fatalf("params reaching webaccess = %+v", tools.fetchParams)
	}
	var got webaccess.FetchStructuredContent
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("body not structured content: %v (%s)", err, rr.Body.String())
	}
	if got.ResponseID == nil || *got.ResponseID != "resp-fetch-1" || len(got.URLs) != 1 || got.URLs[0].Content != "body text" {
		t.Fatalf("structured content = %+v", got)
	}
}

// TestWebAPIBadBodiesAre400 pins empty and malformed bodies as client errors
// that never reach the webaccess service
func TestWebAPIBadBodiesAre400(t *testing.T) {
	for _, tc := range []struct{ path, body string }{
		{"/v1/web/search", ""},
		{"/v1/web/search", "   "},
		{"/v1/web/search", `{"queries":`},
		{"/v1/web/search", `["not-an-object"]`},
		{"/v1/web/fetch", ""},
		{"/v1/web/fetch", `{bad json`},
		{"/v1/web/fetch", `"just-a-string"`},
	} {
		tools := &fakeWebTools{searchResult: okSearchResult(), fetchResult: okFetchResult()}
		srv := webAPITestServer(tools, false)
		rr := postWeb(t, srv, tc.path, tc.body, "")
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("POST %s body=%q status = %d, want 400; body=%s", tc.path, tc.body, rr.Code, rr.Body.String())
		}
		assertErrorEnvelope(t, rr.Body.String())
		if tools.searchCalls != 0 || tools.fetchCalls != 0 {
			t.Fatalf("POST %s body=%q reached webaccess (search=%d fetch=%d)", tc.path, tc.body, tools.searchCalls, tools.fetchCalls)
		}
	}
}

// TestWebAPIToolErrorsAre502 pins webaccess IsError mapping to the standard
// envelope with the webaccess error text preserved
func TestWebAPIToolErrorsAre502(t *testing.T) {
	tools := &fakeWebTools{
		searchResult: webaccess.SearchResult{IsError: true, Error: "No enabled search provider is usable"},
		fetchResult:  webaccess.FetchResult{IsError: true, Error: "web_fetch is disabled"},
	}
	srv := webAPITestServer(tools, false)

	rr := postWeb(t, srv, "/v1/web/search", `{"queries":["x"]}`, "")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("search status = %d, want 502; body=%s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Body.String(), "No enabled search provider is usable") {
		t.Fatalf("search 502 body = %s, want webaccess error text", rr.Body.String())
	}
	assertErrorEnvelope(t, rr.Body.String())

	rr = postWeb(t, srv, "/v1/web/fetch", `{"url":"https://example.com"}`, "")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("fetch status = %d, want 502; body=%s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Body.String(), "web_fetch is disabled") {
		t.Fatalf("fetch 502 body = %s, want webaccess error text", rr.Body.String())
	}
	assertErrorEnvelope(t, rr.Body.String())
}

// TestWebAPIGatewayGate pins both routes behind the gateway key gate: with
// the gate on they reject keyless and wrong-key calls before webaccess runs,
// accept the stored key, and open up again when the gate is off
func TestWebAPIGatewayGate(t *testing.T) {
	tools := &fakeWebTools{searchResult: okSearchResult(), fetchResult: okFetchResult()}
	srv := webAPITestServer(tools, true)

	for _, tc := range []struct{ path, body string }{
		{"/v1/web/search", `{"queries":["x"]}`},
		{"/v1/web/fetch", `{"url":"https://example.com"}`},
	} {
		searchBefore, fetchBefore := tools.searchCalls, tools.fetchCalls
		for _, key := range []string{"", "wrong-key"} {
			rr := postWeb(t, srv, tc.path, tc.body, key)
			if rr.Code != http.StatusUnauthorized {
				t.Fatalf("POST %s key=%q status = %d, want 401; body=%s", tc.path, key, rr.Code, rr.Body.String())
			}
		}
		if tools.searchCalls != searchBefore || tools.fetchCalls != fetchBefore {
			t.Fatalf("gated rejections reached webaccess for %s", tc.path)
		}
		rr := postWeb(t, srv, tc.path, tc.body, "gw-secret")
		if rr.Code != http.StatusOK {
			t.Fatalf("POST %s with stored key status = %d, want 200; body=%s", tc.path, rr.Code, rr.Body.String())
		}
	}

	// Gate off means public again, exactly like the inference entries
	srv.RequireAPIKeyOf = func(context.Context) bool { return false }
	rr := postWeb(t, srv, "/v1/web/search", `{"queries":["x"]}`, "")
	if rr.Code != http.StatusOK {
		t.Fatalf("gate-off search status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
}
