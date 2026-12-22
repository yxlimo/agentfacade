package webaccess

import (
	"context"
	"strings"
	"sync"
	"testing"
)

// The panel aggregate switch decides participation without touching the
// enabled list: an enabled provider with aggregation off must not be
// called, and when every enabled provider is off web_search reports that
// instead of pretending no provider is configured.
func TestSearchAggregateFilterSkipsOptedOutProviders(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	called := map[string]int{}
	register := func(id, label string) {
		registerTestSearchProvider(t, id, label, nil, func(context.Context, *Service, string, providerSearchOptions) (providerSearchResponse, error) {
			mu.Lock()
			called[id]++
			mu.Unlock()
			return providerSearchResponse{
				Answer:  "answer " + id,
				Results: []SearchHit{{Title: id, URL: "https://" + id + ".test/1", Snippet: "s"}},
			}, nil
		})
	}
	register("testaggx-a", "AggX A")
	register("testaggx-b", "AggX B")
	t.Setenv(ProviderAggregateConfigKey("testaggx-a"), "")
	t.Setenv(ProviderAggregateConfigKey("testaggx-b"), "")

	svc := newTestService(t, MapConfig{
		KeySearchProviders:                        "testaggx-b,testaggx-a",
		ProviderAggregateConfigKey("testaggx-a"): "false",
	}, Options{})
	res := svc.Search(ctx, SearchParams{Query: "q"})
	if res.IsError {
		t.Fatalf("Search returned error: %s", res.Error)
	}
	q := res.StructuredContent.Queries[0]
	if len(q.Providers) != 1 || q.Providers[0] != "testaggx-b" {
		t.Fatalf("providers = %v, want only the aggregating provider", q.Providers)
	}
	mu.Lock()
	aCalls, bCalls := called["testaggx-a"], called["testaggx-b"]
	mu.Unlock()
	if aCalls != 0 || bCalls != 1 {
		t.Fatalf("calls a=%d b=%d, want a=0 b=1", aCalls, bCalls)
	}
	if !svc.SearchAvailable(ctx) {
		t.Fatal("SearchAvailable should be true while one aggregating provider is usable")
	}

	svcNone := newTestService(t, MapConfig{
		KeySearchProviders:                        "testaggx-a,testaggx-b",
		ProviderAggregateConfigKey("testaggx-a"): "false",
		ProviderAggregateConfigKey("testaggx-b"): "false",
	}, Options{})
	resNone := svcNone.Search(ctx, SearchParams{Query: "q"})
	if !resNone.IsError || !strings.Contains(resNone.Error, "participates in aggregation") {
		t.Fatalf("all opted out should error about aggregation, got isError=%v error=%q", resNone.IsError, resNone.Error)
	}
	if svcNone.SearchAvailable(ctx) {
		t.Fatal("SearchAvailable should be false when no enabled provider aggregates")
	}
}
