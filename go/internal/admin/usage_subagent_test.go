package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

type usageSubagentFakeStore struct {
	events []store.UsageEventRow
}

func (f *usageSubagentFakeStore) ListProviders(context.Context) ([]store.ProviderRow, error) {
	return nil, nil
}

func (f *usageSubagentFakeStore) ListUsageEvents(
	context.Context, string, string, int64, int64, int64,
) ([]store.UsageEventRow, error) {
	return f.events, nil
}

func (f *usageSubagentFakeStore) ListUpstreamErrorGroups(
	context.Context, int64, int64,
) ([]store.UpstreamErrorGroupRow, error) {
	return nil, nil
}

func TestGetUsageSummarySubagentOnlyCountsParentTaggedSessions(t *testing.T) {
	fake := &usageSubagentFakeStore{
		events: []store.UsageEventRow{
			{
				ID: 1, UpstreamID: "qoder", UpstreamModel: "glm-5.3",
				Agent: "pi", SessionID: "ses-main", ParentSessionID: "",
				AgentName: "be-match", Ok: true, PromptTokens: 100,
			},
			{
				ID: 2, UpstreamID: "qoder", UpstreamModel: "glm-5.3",
				Agent: "pi", SessionID: "ses-child", ParentSessionID: "ses-main",
				AgentName: "reviewer", Ok: true, PromptTokens: 20,
			},
			{
				ID: 3, UpstreamID: "qoder", UpstreamModel: "glm-5.3",
				Agent: "pi", SessionID: "ses-other", ParentSessionID: "",
				AgentName: "", Ok: true, PromptTokens: 10,
			},
		},
	}
	svc := NewService(Server{Providers: fake})
	resp, err := svc.GetUsageSummary(
		context.Background(),
		connect.NewRequest(&adminv1.GetUsageSummaryRequest{}),
	)
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	buckets := resp.Msg.GetBySubagent()
	if len(buckets) != 1 {
		keys := make([]string, 0, len(buckets))
		for _, b := range buckets {
			keys = append(keys, b.GetKey())
		}
		t.Fatalf("by_subagent = %v, want only parent-tagged session", keys)
	}
	// The subagent bucket displays the role, not the child session id or name
	if got := buckets[0].GetKey(); got != "reviewer" {
		t.Fatalf("by_subagent key = %q, want reviewer", got)
	}
	if got := buckets[0].GetSummary().GetRequests(); got != 1 {
		t.Fatalf("subagent requests = %d, want 1", got)
	}
}
