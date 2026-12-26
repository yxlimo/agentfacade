package admin

import (
	"context"
	"errors"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// seedPrimaryRouteEvent records one successful usage event for the
// primary-route tests. ProviderID/Model are the resolved upstream
// coordinates, AgentModel is the client-requested published-model alias.
func seedPrimaryRouteEvent(t *testing.T, st *store.Store, at time.Time, provider, upstreamModel, agentModel string, prompt, completion int) {
	t.Helper()
	if err := st.RecordUsage(context.Background(), store.UsageRow{
		ProviderID: provider, Model: upstreamModel, AgentModel: agentModel,
		Ok: true, Input: prompt, Output: completion, At: at,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
}

// TestGetUsageSummaryByPrimaryRoute pins the primary-route dimension:
// it aggregates on agent_model, labels buckets with the published
// model's display name (falling back to the alias), merges every
// platform/upstream model behind one alias, keeps distinct aliases
// apart, and buckets an empty agent_model under 未知.
func TestGetUsageSummaryByPrimaryRoute(t *testing.T) {
	st := newUsageTestStore(t)
	ctx := context.Background()
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)

	// coder-alias has a display name; plain-alias is published with an
	// empty display name; ghost-alias has no published model at all.
	for _, m := range []store.AggregateModelRow{
		{ID: "coder-alias", DisplayName: "Coder Display", Enabled: true, Strategy: "single"},
		{ID: "plain-alias", DisplayName: "", Enabled: true, Strategy: "single"},
	} {
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("SaveAggregateModel %s: %v", m.ID, err)
		}
	}

	// Same alias coder-alias resolves through two platforms and two
	// upstream models; it must still merge into one primary route.
	seedPrimaryRouteEvent(t, st, base, "up1", "upstream-a", "coder-alias", 60, 40)
	seedPrimaryRouteEvent(t, st, base.Add(time.Second), "up2", "upstream-b", "coder-alias", 50, 0)
	seedPrimaryRouteEvent(t, st, base.Add(2*time.Second), "up1", "upstream-a", "plain-alias", 30, 0)
	seedPrimaryRouteEvent(t, st, base.Add(3*time.Second), "up1", "upstream-c", "ghost-alias", 20, 0)
	// Empty and whitespace-only agent models both count as unknown.
	seedPrimaryRouteEvent(t, st, base.Add(4*time.Second), "up1", "upstream-a", "", 10, 0)
	seedPrimaryRouteEvent(t, st, base.Add(5*time.Second), "up2", "upstream-b", "   ", 5, 0)

	svc := NewService(Server{Providers: st})
	resp, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	buckets := resp.Msg.GetByPrimaryRoute()
	keys := bucketKeys(buckets)

	// Display name wins for coder-alias, aliases stand in for
	// plain-alias (empty display) and ghost-alias (unpublished), and
	// the empty agent model lands under 未知. Token-descending order:
	// coder 150, plain 30, ghost 20, unknown 15.
	wantKeys := []string{"Coder Display", "plain-alias", "ghost-alias", "未知"}
	if len(keys) != len(wantKeys) {
		t.Fatalf("by_primary_route keys = %v, want %v", keys, wantKeys)
	}
	for i := range wantKeys {
		if keys[i] != wantKeys[i] {
			t.Fatalf("by_primary_route[%d] = %q, want %q (all keys %v)", i, keys[i], wantKeys[i], keys)
		}
	}

	coder := bucketByKey(buckets, "Coder Display")
	if coder == nil {
		t.Fatalf("by_primary_route missing display-name bucket, got %v", keys)
	}
	if got := coder.GetSummary().GetRequests(); got != 2 {
		t.Fatalf("Coder Display requests = %d, want 2 merged across platforms", got)
	}
	if got := coder.GetSummary().GetPromptTokens() + coder.GetSummary().GetCompletionTokens(); got != 150 {
		t.Fatalf("Coder Display tokens = %d, want 150 merged across upstream models", got)
	}
	if bucketByKey(buckets, "coder-alias") != nil {
		t.Fatalf("by_primary_route must label coder-alias by display name, not alias (keys %v)", keys)
	}

	unknown := bucketByKey(buckets, "未知")
	if unknown == nil {
		t.Fatalf("by_primary_route missing 未知 bucket, got %v", keys)
	}
	if got := unknown.GetSummary().GetRequests(); got != 2 {
		t.Fatalf("未知 requests = %d, want 2 (empty and whitespace agent_model)", got)
	}
	if got := unknown.GetSummary().GetPromptTokens(); got != 15 {
		t.Fatalf("未知 prompt tokens = %d, want 15", got)
	}

	// by_model keeps the upstream-grained dimension: the two coder-alias
	// upstream models stay separate there even though the primary
	// route merged them.
	if got := bucketByKey(resp.Msg.GetByModel(), "up1/upstream-a"); got == nil {
		t.Fatalf("by_model missing up1/upstream-a, got %v", bucketKeys(resp.Msg.GetByModel()))
	}
	if got := bucketByKey(resp.Msg.GetByModel(), "up2/upstream-b"); got == nil {
		t.Fatalf("by_model missing up2/upstream-b, got %v", bucketKeys(resp.Msg.GetByModel()))
	}
	if bucketByKey(resp.Msg.GetByModel(), "Coder Display") != nil {
		t.Fatalf("by_model must not use primary-route display names, got %v", bucketKeys(resp.Msg.GetByModel()))
	}
}

// TestGetUsageSummaryByPrimaryRouteTieBreaksOnBucketKey pins stable
// ordering: equal token totals fall back to bucket key order, where
// the key is the display name when one exists.
func TestGetUsageSummaryByPrimaryRouteTieBreaksOnBucketKey(t *testing.T) {
	st := newUsageTestStore(t)
	ctx := context.Background()
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)

	for _, m := range []store.AggregateModelRow{
		{ID: "a-alias", DisplayName: "Zebra", Enabled: true, Strategy: "single"},
		{ID: "b-alias", DisplayName: "Alpha", Enabled: true, Strategy: "single"},
	} {
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("SaveAggregateModel %s: %v", m.ID, err)
		}
	}
	seedPrimaryRouteEvent(t, st, base, "up1", "upstream-a", "a-alias", 20, 0)
	seedPrimaryRouteEvent(t, st, base.Add(time.Second), "up1", "upstream-a", "b-alias", 20, 0)

	svc := NewService(Server{Providers: st})
	resp, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	keys := bucketKeys(resp.Msg.GetByPrimaryRoute())
	// Equal tokens: the tie breaks on the display key, so Alpha (from
	// b-alias) precedes Zebra (from a-alias) even though the alias
	// order is the reverse.
	if len(keys) != 2 || keys[0] != "Alpha" || keys[1] != "Zebra" {
		t.Fatalf("by_primary_route tie order = %v, want [Alpha Zebra]", keys)
	}
}

// TestGetUsageSummaryByPrimaryRouteDuplicateDisplayNamesUnique pins
// label unique-ification: two aliases sharing one display name yield
// distinct bucket keys, allocated deterministically by alias order.
func TestGetUsageSummaryByPrimaryRouteDuplicateDisplayNamesUnique(t *testing.T) {
	st := newUsageTestStore(t)
	ctx := context.Background()
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)

	for _, m := range []store.AggregateModelRow{
		{ID: "dup-a", DisplayName: "Same", Enabled: true, Strategy: "single"},
		{ID: "dup-b", DisplayName: "Same", Enabled: true, Strategy: "single"},
	} {
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("SaveAggregateModel %s: %v", m.ID, err)
		}
	}
	seedPrimaryRouteEvent(t, st, base, "up1", "upstream-a", "dup-a", 10, 0)
	seedPrimaryRouteEvent(t, st, base.Add(time.Second), "up1", "upstream-a", "dup-b", 100, 0)

	svc := NewService(Server{Providers: st})
	resp, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	buckets := resp.Msg.GetByPrimaryRoute()
	keys := bucketKeys(buckets)
	// Token order puts dup-b first; unique-ification ran in alias
	// order, so dup-a owns the bare "Same" key and dup-b is "Same #2".
	if len(keys) != 2 || keys[0] != "Same #2" || keys[1] != "Same" {
		t.Fatalf("by_primary_route duplicate-label keys = %v, want [Same #2 Same]", keys)
	}
	if got := bucketByKey(buckets, "Same #2").GetSummary().GetPromptTokens(); got != 100 {
		t.Fatalf("Same #2 prompt tokens = %d, want 100 from dup-b", got)
	}
	if got := bucketByKey(buckets, "Same").GetSummary().GetPromptTokens(); got != 10 {
		t.Fatalf("Same prompt tokens = %d, want 10 from dup-a", got)
	}
}

// primaryRouteDisplayFakeStore is a usageStore that also answers the
// published-model display lookup, letting the tests drive the display
// failure fallback without a database.
type primaryRouteDisplayFakeStore struct {
	events []store.UsageEventRow
	models []store.AggregateModelRow
	err    error
}

func (f *primaryRouteDisplayFakeStore) ListProviders(context.Context) ([]store.ProviderRow, error) {
	return nil, nil
}

func (f *primaryRouteDisplayFakeStore) ListUsageEvents(
	context.Context, string, string, int64, int64, int64,
) ([]store.UsageEventRow, error) {
	return f.events, nil
}

func (f *primaryRouteDisplayFakeStore) ListUpstreamErrorGroups(
	context.Context, int64, int64,
) ([]store.UpstreamErrorGroupRow, error) {
	return nil, nil
}

func (f *primaryRouteDisplayFakeStore) ListAggregateModels(context.Context) ([]store.AggregateModelRow, error) {
	return f.models, f.err
}

// TestGetUsageSummaryByPrimaryRouteDisplayLookupFailureFallsBack pins
// graceful degradation: when the published-model lookup fails the
// summary still succeeds and buckets fall back to the alias itself.
func TestGetUsageSummaryByPrimaryRouteDisplayLookupFailureFallsBack(t *testing.T) {
	fake := &primaryRouteDisplayFakeStore{
		events: []store.UsageEventRow{
			{ID: 1, UpstreamID: "up1", UpstreamModel: "upstream-a", AgentModel: "coder-alias", Ok: true, PromptTokens: 42},
		},
		err: errors.New("display lookup unavailable"),
	}
	svc := NewService(Server{Providers: fake})
	resp, err := svc.GetUsageSummary(
		context.Background(),
		connect.NewRequest(&adminv1.GetUsageSummaryRequest{}),
	)
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	keys := bucketKeys(resp.Msg.GetByPrimaryRoute())
	if len(keys) != 1 || keys[0] != "coder-alias" {
		t.Fatalf("by_primary_route on display failure = %v, want [coder-alias]", keys)
	}
}
