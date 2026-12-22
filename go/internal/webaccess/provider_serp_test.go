package webaccess

// provider_serp_test.go pins every stage 5 SERP proxy through a fake
// upstream: the declared credential placement, the declared query
// parameter, and the declared result path with its title, address and
// snippet fields. Each provider carries its own list path or address field
// spelling in the table so a wrong mapping turns that provider's case red.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSERPSearchProvidersMatrix(t *testing.T) {
	type serpCase struct {
		id        string
		wantTitle string
		check     func(t *testing.T, r *http.Request, body map[string]any)
		payload   string
	}
	cases := []serpCase{
		{
			id:        "serper",
			wantTitle: "Serper Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.Method != http.MethodPost || r.URL.Path != "/search" || r.Header.Get("X-API-KEY") != "test-key-serper" {
					t.Errorf("serper method=%s path=%s key=%q", r.Method, r.URL.Path, r.Header.Get("X-API-KEY"))
				}
				if body["q"] != "serp query" || body["num"].(float64) != 5 {
					t.Errorf("serper payload: %+v", body)
				}
			},
			payload: `{"organic":[{"title":"Serper Result","link":"https://allowed.test/serper","snippet":"serp snippet"}]}`,
		},
		{
			id:        "serpapi",
			wantTitle: "SerpAPI Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				q := r.URL.Query()
				if r.Method != http.MethodGet || r.URL.Path != "/search.json" || q.Get("api_key") != "test-key-serpapi" || q.Get("engine") != "google" || q.Get("q") != "serp query" || q.Get("num") != "5" {
					t.Errorf("serpapi method=%s path=%s query=%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
			},
			payload: `{"organic_results":[{"title":"SerpAPI Result","link":"https://allowed.test/serpapi","snippet":"serp snippet"}]}`,
		},
		{
			id:        "serpbase",
			wantTitle: "SerpBase Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				q := r.URL.Query()
				if r.Method != http.MethodGet || r.URL.Path != "/search" || q.Get("api_key") != "test-key-serpbase" || q.Get("engine") != "google" || q.Get("q") != "serp query" {
					t.Errorf("serpbase method=%s path=%s query=%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
			},
			payload: `{"results":[{"title":"SerpBase Result","url":"https://allowed.test/serpbase","snippet":"serp snippet"}]}`,
		},
		{
			id:        "searchapi",
			wantTitle: "SearchApi Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				q := r.URL.Query()
				if r.Method != http.MethodGet || r.URL.Path != "/api/v1/search" || q.Get("api_key") != "test-key-searchapi" || q.Get("engine") != "google" || q.Get("q") != "serp query" || q.Get("num") != "5" {
					t.Errorf("searchapi method=%s path=%s query=%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
			},
			payload: `{"organic_results":[{"title":"SearchApi Result","link":"https://allowed.test/searchapi","snippet":"serp snippet"}]}`,
		},
		{
			id:        "search1api",
			wantTitle: "Search1API Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.Method != http.MethodPost || r.URL.Path != "/search" || r.Header.Get("Authorization") != "Bearer test-key-search1api" { // privacy:allow — synthetic test fixture
					t.Errorf("search1api method=%s path=%s auth=%q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
				}
				if body["query"] != "serp query" || body["num_results"].(float64) != 5 || body["search_service"] != "google" {
					t.Errorf("search1api payload: %+v", body)
				}
			},
			payload: `{"results":[{"title":"Search1API Result","url":"https://allowed.test/search1api","snippet":"serp snippet"}]}`,
		},
		{
			id:        "serply",
			wantTitle: "Serply Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.Method != http.MethodGet || r.URL.Path != "/v1/search" || r.Header.Get("X-Api-Key") != "test-key-serply" || r.URL.Query().Get("q") != "serp query" {
					t.Errorf("serply method=%s path=%s key=%q q=%q", r.Method, r.URL.Path, r.Header.Get("X-Api-Key"), r.URL.Query().Get("q"))
				}
			},
			payload: `{"results":[{"title":"Serply Result","url":"https://allowed.test/serply","snippet":"serp snippet"}]}`,
		},
		{
			id:        "cloro",
			wantTitle: "Cloro Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.Method != http.MethodPost || r.URL.Path != "/search" || r.Header.Get("Authorization") != "Bearer test-key-cloro" {
					t.Errorf("cloro method=%s path=%s auth=%q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
				}
				if body["query"] != "serp query" || body["engine"] != "google" {
					t.Errorf("cloro payload: %+v", body)
				}
			},
			payload: `{"results":[{"title":"Cloro Result","link":"https://allowed.test/cloro","snippet":"serp snippet"}]}`,
		},
		{
			id:        "xcrawl",
			wantTitle: "XCrawl Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				q := r.URL.Query()
				if r.Method != http.MethodGet || r.URL.Path != "/v1/search" || q.Get("api_key") != "test-key-xcrawl" || q.Get("query") != "serp query" || q.Get("limit") != "5" {
					t.Errorf("xcrawl method=%s path=%s query=%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
			},
			payload: `{"data":[{"title":"XCrawl Result","url":"https://allowed.test/xcrawl","description":"serp snippet"}]}`,
		},
		{
			id:        "serpdive",
			wantTitle: "SerpDive Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				q := r.URL.Query()
				if r.Method != http.MethodGet || r.URL.Path != "/search" || q.Get("api_key") != "test-key-serpdive" || q.Get("q") != "serp query" {
					t.Errorf("serpdive method=%s path=%s query=%s", r.Method, r.URL.Path, r.URL.RawQuery)
				}
			},
			payload: `{"organic_results":[{"title":"SerpDive Result","url":"https://allowed.test/serpdive","snippet":"serp snippet"}]}`,
		},
		{
			id:        "outcrawl",
			wantTitle: "Outcrawl Result",
			check: func(t *testing.T, r *http.Request, body map[string]any) {
				t.Helper()
				if r.Method != http.MethodGet || r.URL.Path != "/v1/search" || r.Header.Get("Authorization") != "Bearer test-key-outcrawl" || r.URL.Query().Get("q") != "serp query" { // privacy:allow — synthetic test fixture
					t.Errorf("outcrawl method=%s path=%s auth=%q q=%q", r.Method, r.URL.Path, r.Header.Get("Authorization"), r.URL.Query().Get("q"))
				}
			},
			payload: `{"results":[{"title":"Outcrawl Result","url":"https://allowed.test/outcrawl","snippet":"serp snippet"}]}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body := map[string]any{}
				if r.Method == http.MethodPost {
					body = decodeBody(t, r)
				}
				tc.check(t, r, body)
				_, _ = w.Write([]byte(tc.payload))
			}))
			defer srv.Close()
			svc := newTestService(t, matrixConfig(tc.id, srv.URL, nil), Options{})
			res := svc.Search(context.Background(), SearchParams{Query: "serp query"})
			urls := queryURLs(t, res)
			wantURL := "https://allowed.test/" + tc.id
			if !equalStrings(urls, []string{wantURL}) {
				t.Fatalf("%s: urls = %v, want [%s]", tc.id, urls, wantURL)
			}
			hit := res.StructuredContent.Queries[0].Results[0]
			if hit.Title != tc.wantTitle {
				t.Fatalf("%s: title = %q, want %q", tc.id, hit.Title, tc.wantTitle)
			}
			if !strings.Contains(hit.Snippet, "serp snippet") {
				t.Fatalf("%s: snippet = %q, want the mapped snippet field", tc.id, hit.Snippet)
			}
			if strings.Contains(contentText(res), "test-key-"+tc.id) {
				t.Fatalf("%s: tool output leaked the credential", tc.id)
			}
		})
	}
}
