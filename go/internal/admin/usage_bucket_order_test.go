package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestUsageSummaryAndEventsExposeCachedTokens(t *testing.T) {
	fake := &usageSubagentFakeStore{events: []store.UsageEventRow{
		{ID: 1, UpstreamID: "p1", UpstreamModel: "m", Ok: true, PromptTokens: 100, CachedTokens: 40, ReasoningTokens: 5},
		{ID: 2, UpstreamID: "p2", UpstreamModel: "m", Ok: true, PromptTokens: 50, CachedTokens: 0},
		{ID: 3, UpstreamID: "p1", UpstreamModel: "m", Ok: false, Status: 500, PromptTokens: 20, CachedTokens: 10},
	}}
	svc := NewService(Server{Providers: fake})
	ctx := context.Background()
	resp, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	if got := resp.Msg.GetTotal().GetCachedTokens(); got != 50 {
		t.Fatalf("total cached = %d, want 50", got)
	}
	if got := resp.Msg.GetTotal().GetPromptTokens(); got != 170 {
		t.Fatalf("total prompt = %d, want 170 (cache is not added twice)", got)
	}
	upstreamCached := map[string]int64{}
	for _, b := range resp.Msg.GetByUpstream() {
		upstreamCached[b.GetKey()] = b.GetSummary().GetCachedTokens()
	}
	if upstreamCached["p1"] != 50 || upstreamCached["p2"] != 0 || len(upstreamCached) != 2 {
		t.Fatalf("by_upstream cached = %v, want p1=50 and p2=0", upstreamCached)
	}
	modelCached := map[string]int64{}
	for _, b := range resp.Msg.GetByModel() {
		modelCached[b.GetKey()] = b.GetSummary().GetCachedTokens()
	}
	if modelCached["p1/m"] != 50 || modelCached["p2/m"] != 0 || len(modelCached) != 2 {
		t.Fatalf("by_model cached = %v, want p1/m=50 and p2/m=0", modelCached)
	}
	events, err := svc.ListUsageEvents(ctx, connect.NewRequest(&adminv1.ListUsageEventsRequest{}))
	if err != nil {
		t.Fatalf("ListUsageEvents: %v", err)
	}
	if len(events.Msg.GetEvents()) != 3 {
		t.Fatalf("events = %d, want 3", len(events.Msg.GetEvents()))
	}
	for i, want := range []int64{40, 0, 10} {
		if got := events.Msg.GetEvents()[i].GetCachedTokens(); got != want {
			t.Fatalf("event %d cached = %d, want %d", i, got, want)
		}
	}
}

func TestUsageBucketsSortByTokensDescending(t *testing.T) {
	buckets := bucketsOf(map[string]*usageTotals{
		"less":   {PromptTokens: 10, CompletionTokens: 5},
		"most":   {PromptTokens: 100, CompletionTokens: 50},
		"middle": {PromptTokens: 40, CompletionTokens: 10},
		"tie-a":  {PromptTokens: 20, CompletionTokens: 0},
		"tie-b":  {PromptTokens: 0, CompletionTokens: 20},
	}, true)
	got := make([]string, 0, len(buckets))
	for _, b := range buckets {
		got = append(got, b.GetKey())
	}
	want := []string{"most", "middle", "tie-a", "tie-b", "less"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("bucket order = %v, want %v", got, want)
		}
	}
}
