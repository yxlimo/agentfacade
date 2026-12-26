package webaccess

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/ir"
	"agentfacade/internal/toolsearch"
)

func TestToolSearcherSearchFetchAndExec(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/search":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			q, _ := body["query"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"answer": "answer " + q,
				"results": []map[string]any{
					{"title": "One", "url": "https://example.com/1", "content": "snippet one"},
					{"title": "Two", "url": "https://example.com/2", "content": "snippet two"},
					{"title": "Three", "url": "https://example.com/3", "content": "snippet three"},
				},
			})
		case "/page":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("fetched page body"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cfg := MapConfig{
		KeySearchProviders:          "tavily",
		"WEB_TOOLS_TAVILY_API_KEY":  "key",
		"WEB_TOOLS_TAVILY_BASE_URL": srv.URL,
		KeyFetchEnabled:             "true",
		KeyFetchProviders:           "http",
		KeyFetchTimeoutMS:           "2000",
		KeyFetchMaxBytes:            "4096",
	}
	lookup := func(_ context.Context, host string) ([]net.IP, error) {
		if normalizeHostname(host) == "public.test" {
			return []net.IP{net.ParseIP("93.184.216.34")}, nil
		}
		return nil, nil
	}
	dialer := &net.Dialer{}
	opts := Options{
		LookupIP: lookup,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}
	svc := newTestService(t, cfg, opts)

	adapter := svc.Searcher()
	hits, err := adapter.Search(ctx, "hello", 2)
	if err != nil {
		t.Fatalf("ToolSearcher.Search error: %v", err)
	}
	if len(hits) != 2 {
		t.Fatalf("limit should cap hits to 2, got %d", len(hits))
	}
	if hits[0].Title != "One" || hits[0].URL != "https://example.com/1" || hits[0].Snippet != "snippet one" {
		t.Fatalf("unexpected first hit: %+v", hits[0])
	}

	var events []ir.Event
	err = toolsearch.Exec(ctx, adapter, "hello world", 2, func(ev ir.Event) error {
		events = append(events, ev)
		return nil
	})
	if err != nil {
		t.Fatalf("toolsearch.Exec error: %v", err)
	}
	if len(events) != 1 || events[0].Kind != ir.KSearch || events[0].Name != toolsearch.HostedWebSearch {
		t.Fatalf("unexpected exec event: %+v", events)
	}
	if len(events[0].Hits) != 2 || events[0].Hits[0].URL != "https://example.com/1" {
		t.Fatalf("unexpected exec hits: %+v", events[0].Hits)
	}

	body, err := adapter.Fetch(ctx, "http://public.test/page")
	if err != nil {
		t.Fatalf("ToolSearcher.Fetch error: %v", err)
	}
	if body != "fetched page body" {
		t.Fatalf("fetched body = %q", body)
	}

	failing := newTestService(t, MapConfig{KeySearchProviders: "tavily"}, Options{})
	failingAdapter := failing.Searcher()
	if _, err := failingAdapter.Search(ctx, "q", 0); err == nil || !strings.Contains(err.Error(), "API key not found") {
		t.Fatalf("expected search error from adapter, got %v", err)
	}
	// With no configuration at all (legacy MCP switch unset) the adapter
	// fetch still goes through the default http provider: web_fetch is an
	// independent capability and must not answer "disabled" here
	disabled := newTestService(t, MapConfig{}, opts)
	body, err = disabled.Searcher().Fetch(ctx, "http://public.test/page")
	if err != nil {
		t.Fatalf("fetch with legacy switch unset failed: %v", err)
	}
	if body != "fetched page body" {
		t.Fatalf("fetch with legacy switch unset body = %q, want the fetched page", body)
	}
}
