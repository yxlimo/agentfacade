package webaccess

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Duplicate queries in one request collapse in order and hit the provider once
func TestNormalizeQueryListDedupsAndPreservesOrder(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	registerTestSearchProvider(t, "testdedup-q", "Dedup Queries", nil, func(_ context.Context, _ *Service, query string, _ SearchRequest) (SearchResponse, error) {
		mu.Lock()
		seen = append(seen, query)
		mu.Unlock()
		return SearchResponse{
			Answer:  "answer " + query,
			Results: []SearchHit{{Title: query, URL: "https://example.com/" + query, Snippet: "s"}},
		}, nil
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testdedup-q"}, Options{})
	res := svc.Search(context.Background(), SearchParams{
		Queries: []string{"alpha", " beta ", "alpha", "beta", "gamma", " alpha "},
	})
	if res.IsError {
		t.Fatalf("Search error: %s", res.Error)
	}
	want := []string{"alpha", "beta", "gamma"}
	got := make([]string, 0, len(res.StructuredContent.Queries))
	for _, q := range res.StructuredContent.Queries {
		got = append(got, q.Query)
		if len(q.Results) != 1 {
			t.Fatalf("query %s results = %+v, want one unique hit", q.Query, q.Results)
		}
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("queries = %v, want %v", got, want)
	}
	sort.Strings(seen)
	if strings.Join(seen, ",") != strings.Join(want, ",") {
		t.Fatalf("provider calls = %v, want %v", seen, want)
	}
}

// The same result URL never appears twice whether it comes from two providers
// or two different queries
func TestSearchDedupsResultURLsAcrossProvidersAndQueries(t *testing.T) {
	registerTestSearchProvider(t, "testdedup-p1", "P1", nil, func(_ context.Context, _ *Service, query string, _ SearchRequest) (SearchResponse, error) {
		return SearchResponse{
			Results: []SearchHit{
				{Title: "shared " + query, URL: "https://example.com/shared", Snippet: "shared"},
				{Title: "p1 " + query, URL: "https://example.com/p1", Snippet: "p1"},
			},
		}, nil
	})
	registerTestSearchProvider(t, "testdedup-p2", "P2", nil, func(_ context.Context, _ *Service, query string, _ SearchRequest) (SearchResponse, error) {
		return SearchResponse{
			Results: []SearchHit{
				{Title: "shared dup", URL: "https://example.com/shared", Snippet: "dup"},
				{Title: "p2 " + query, URL: "https://example.com/p2-" + query, Snippet: "p2"},
			},
		}, nil
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testdedup-p1,testdedup-p2"}, Options{})
	res := svc.Search(context.Background(), SearchParams{Queries: []string{"q1", "q2"}})
	if res.IsError {
		t.Fatalf("Search error: %s", res.Error)
	}
	seen := map[string]int{}
	for _, q := range res.StructuredContent.Queries {
		for _, hit := range q.Results {
			seen[hit.URL]++
		}
	}
	for url, count := range seen {
		if count != 1 {
			t.Fatalf("result URL %s appeared %d times, want 1 (all results: %v)", url, count, seen)
		}
	}
	if len(seen) != 4 {
		t.Fatalf("unique result URLs = %v, want 4 (shared, p1, p2-q1, p2-q2)", seen)
	}
	text := contentText(res)
	if strings.Count(text, "https://example.com/shared") != 1 {
		t.Fatalf("readable text repeated the shared URL: %q", text)
	}
}

// Identical concurrent searches share one upstream run; different parameters
// never borrow another caller's result
func TestSearchSingleFlightSharesIdenticalCallsOnly(t *testing.T) {
	var calls int32
	release := make(chan struct{})
	registerTestSearchProvider(t, "testflight", "Flight", nil, func(ctx context.Context, _ *Service, query string, req SearchRequest) (SearchResponse, error) {
		atomic.AddInt32(&calls, 1)
		select {
		case <-release:
		case <-ctx.Done():
			return SearchResponse{}, ctx.Err()
		}
		return SearchResponse{
			Answer:  fmt.Sprintf("answer %s n=%d", query, req.NumResults),
			Results: []SearchHit{{Title: query, URL: "https://example.com/" + query, Snippet: "s"}},
		}, nil
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testflight"}, Options{})
	const parallel = 8
	results := make([]SearchResult, parallel)
	var wg sync.WaitGroup
	for i := 0; i < parallel; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = svc.Search(context.Background(), SearchParams{Query: "same", NumResults: 2})
		}(i)
	}
	deadline := time.After(2 * time.Second)
	for atomic.LoadInt32(&calls) == 0 {
		select {
		case <-deadline:
			t.Fatal("shared search did not reach the provider")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	close(release)
	wg.Wait()
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("upstream calls for %d identical searches = %d, want 1", parallel, got)
	}
	for i, res := range results {
		if res.IsError || contentText(res) != contentText(results[0]) {
			t.Fatalf("caller %d got a different result: %+v", i, res)
		}
	}

	// A different query and a different result count start their own flights
	other := svc.Search(context.Background(), SearchParams{Query: "other", NumResults: 2})
	limited := svc.Search(context.Background(), SearchParams{Query: "same", NumResults: 3})
	if other.IsError || limited.IsError {
		t.Fatalf("different parameters failed: other=%q limited=%q", other.Error, limited.Error)
	}
	if !strings.Contains(contentText(other), "answer other") || !strings.Contains(contentText(limited), "n=3") {
		t.Fatalf("parameters crossed between flights: other=%q limited=%q", contentText(other), contentText(limited))
	}
	if got := atomic.LoadInt32(&calls); got != 3 {
		t.Fatalf("upstream calls after distinct parameters = %d, want 3", got)
	}
}

// A failed flight is retired so later searches can succeed, and one caller's
// cancellation never aborts another caller sharing the same flight
func TestSearchSingleFlightFailureAndCancellationIsolation(t *testing.T) {
	var calls int32
	var fail atomic.Bool
	fail.Store(true)
	release := make(chan struct{})
	registerTestSearchProvider(t, "testflight2", "Flight2", nil, func(ctx context.Context, _ *Service, query string, _ SearchRequest) (SearchResponse, error) {
		atomic.AddInt32(&calls, 1)
		select {
		case <-release:
		case <-ctx.Done():
			return SearchResponse{}, ctx.Err()
		}
		if fail.Load() {
			return SearchResponse{}, errors.New("upstream boom")
		}
		return SearchResponse{Answer: "recovered " + query}, nil
	})
	svc := newTestService(t, MapConfig{KeySearchProviders: "testflight2"}, Options{})

	close(release)
	failed := svc.Search(context.Background(), SearchParams{Query: "retry"})
	if !failed.IsError || !strings.Contains(failed.Error, "upstream boom") {
		t.Fatalf("first flight = %+v, want upstream boom", failed)
	}
	fail.Store(false)
	recovered := svc.Search(context.Background(), SearchParams{Query: "retry"})
	if recovered.IsError || !strings.Contains(contentText(recovered), "recovered retry") {
		t.Fatalf("search after failure = %+v, want success (failure poisoned the flight)", recovered)
	}

	// Now hold a flight while the leader cancels and a waiter stays alive
	release = make(chan struct{})
	leaderCtx, cancel := context.WithCancel(context.Background())
	leaderDone := make(chan SearchResult, 1)
	go func() {
		leaderDone <- svc.Search(leaderCtx, SearchParams{Query: "shared"})
	}()
	deadline := time.After(2 * time.Second)
	for atomic.LoadInt32(&calls) < 3 {
		select {
		case <-deadline:
			t.Fatal("held flight did not reach the provider")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	waiterDone := make(chan SearchResult, 1)
	go func() {
		waiterDone <- svc.Search(context.Background(), SearchParams{Query: "shared"})
	}()
	// Give the waiter time to join the held flight before canceling the leader
	time.Sleep(30 * time.Millisecond)
	cancel()
	select {
	case res := <-leaderDone:
		if !res.IsError || !strings.Contains(res.Error, "Aborted") {
			t.Fatalf("canceled leader = %+v, want Aborted", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("canceled leader did not return")
	}
	close(release)
	select {
	case res := <-waiterDone:
		if res.IsError || !strings.Contains(contentText(res), "recovered shared") {
			t.Fatalf("waiter result = %+v, want shared success despite leader cancellation", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter did not finish")
	}
	if got := atomic.LoadInt32(&calls); got != 3 {
		t.Fatalf("upstream calls = %d, want 3 (one shared held run)", got)
	}
}
