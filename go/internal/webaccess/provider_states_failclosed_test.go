package webaccess

// provider_states_failclosed_test.go pins B1: once a ProviderStates lister
// is wired, a read failure or an empty table fails closed. No default
// provider may run and no upstream may be contacted. The zero-credential
// defaults apply only when no lister is wired at all.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

type errProviderStates struct{ err error }

func (f errProviderStates) ListProviderStates(context.Context) ([]ProviderState, error) {
	return nil, f.err
}

func countingExaMCPServer(t *testing.T, hits *atomic.Int32) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": 1,
			"result": map[string]any{"content": []any{map[string]any{
				"type": "text",
				"text": "Title: T\nURL: https://allowed.test/x\nText: snippet",
			}}},
		})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestProviderStatesErrorFailsClosedAndNeverCallsUpstream(t *testing.T) {
	var hits atomic.Int32
	srv := countingExaMCPServer(t, &hits)
	cfg := MapConfig{
		providerBaseURLConfig("exa"): srv.URL,
		KeyAllowPrivateHosts:         "true",
	}
	svc := newTestService(t, cfg, Options{ProviderStates: errProviderStates{err: errors.New("table read boom")}})
	ctx := context.Background()
	if svc.SearchAvailable(ctx) {
		t.Fatal("SearchAvailable must be false when the provider-state read fails")
	}
	res := svc.Search(ctx, SearchParams{Query: "anything"})
	if !res.IsError {
		t.Fatalf("Search must fail closed on provider-state read error, got %+v", res)
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream was contacted %d times despite fail-closed dispatch", hits.Load())
	}
}

func TestProviderStatesEmptyTableFailsClosedAndNeverCallsUpstream(t *testing.T) {
	var hits atomic.Int32
	srv := countingExaMCPServer(t, &hits)
	cfg := MapConfig{
		providerBaseURLConfig("exa"): srv.URL,
		KeyAllowPrivateHosts:         "true",
	}
	svc := newTestService(t, cfg, Options{ProviderStates: fakeProviderStates{}})
	ctx := context.Background()
	if svc.SearchAvailable(ctx) {
		t.Fatal("SearchAvailable must be false when the provider-state table is empty")
	}
	res := svc.Search(ctx, SearchParams{Query: "anything"})
	if !res.IsError {
		t.Fatalf("Search must fail closed on an empty provider-state table, got %+v", res)
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream was contacted %d times despite the empty table", hits.Load())
	}
}
func TestProviderStatesNilListerKeepsZeroCredentialDefaults(t *testing.T) {
	var hits atomic.Int32
	srv := countingExaMCPServer(t, &hits)
	cfg := MapConfig{
		providerBaseURLConfig("exa"): srv.URL,
		KeyAllowPrivateHosts:         "true",
	}
	// No lister and no legacy state keys: the offline defaults apply. Only
	// the resolution and availability are asserted here; a full Search would
	// dispatch to every default provider and leave the fake upstream.
	svc := newTestService(t, cfg, Options{})
	if svc.opts.ProviderStates != nil {
		t.Fatalf("test setup expected an unwired lister, got %T", svc.opts.ProviderStates)
	}
	ctx := context.Background()
	enabled := map[string]bool{}
	for _, state := range svc.providerStates(ctx) {
		if state.Enabled {
			enabled[state.ID] = true
		}
	}
	for _, id := range DefaultEnabledSearchProviders {
		if !enabled[id] {
			t.Fatalf("default provider %s not enabled with an unwired lister; enabled=%v", id, enabled)
		}
	}
	if !svc.SearchAvailable(ctx) {
		t.Fatal("defaults must keep search available when no lister is wired")
	}
	if hits.Load() != 0 {
		t.Fatalf("availability checks must not call upstream, hits=%d", hits.Load())
	}
}

// A stale enabled row for a provider id that no longer resolves (its plugin
// was disabled or deleted) never participates in dispatch and never causes
// an upstream call.
func TestStaleEnabledRowForUnknownProviderNeverDispatches(t *testing.T) {
	var hits atomic.Int32
	srv := countingExaMCPServer(t, &hits)
	cfg := MapConfig{
		providerBaseURLConfig("exa"): srv.URL,
		KeyAllowPrivateHosts:         "true",
	}
	states := fakeProviderStates{
		{ID: "ghost-search", Enabled: true, Aggregate: true, SortOrder: 1},
	}
	svc := newTestService(t, cfg, Options{ProviderStates: states})
	ctx := context.Background()
	if svc.SearchAvailable(ctx) {
		t.Fatal("a stale enabled row for an unknown provider must not make search available")
	}
	res := svc.Search(ctx, SearchParams{Query: "anything"})
	if !res.IsError {
		t.Fatalf("search with only a stale enabled row must fail, got %+v", res)
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream contacted %d times for a stale provider row", hits.Load())
	}
}
