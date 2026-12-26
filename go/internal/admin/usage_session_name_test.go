package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func bucketByKey(buckets []*adminv1.UsageBucket, key string) *adminv1.UsageBucket {
	for _, b := range buckets {
		if b.GetKey() == key {
			return b
		}
	}
	return nil
}

func bucketKeys(buckets []*adminv1.UsageBucket) []string {
	keys := make([]string, 0, len(buckets))
	for _, b := range buckets {
		keys = append(keys, b.GetKey())
	}
	return keys
}

// TestGetUsageSummarySessionLabelsUseSessionName pins the session-name
// replacement for the retired harness dimension: session, root-session and
// subagent buckets display the subagent role and fall back to the session id, never to agent_name
func TestGetUsageSummarySessionLabelsUseSessionName(t *testing.T) {
	st := newUsageTestStore(t)
	ctx := context.Background()
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	seed := func(id int, session, parent, sessionName, agentName string, tokens int) {
		t.Helper()
		if err := st.RecordUsage(ctx, store.UsageRow{
			ProviderID: "up1", Model: "m1", Agent: "pi",
			SessionID: session, ParentSessionID: parent,
			SessionName: sessionName, AgentName: agentName,
			Ok: true, Input: tokens, At: base.Add(time.Duration(id) * time.Second),
		}); err != nil {
			t.Fatalf("RecordUsage %d: %v", id, err)
		}
	}
	seed(1, "ses-main", "", "主会话标题", "coder-main", 100)
	seed(2, "ses-child", "ses-main", "子任务标题", "reviewer", 20)
	seed(3, "ses-child-2", "ses-main", "", "coder-sub", 10)
	seed(4, "ses-nameless", "", "", "harness-x", 15)
	seed(5, "ses-title-only", "", "", "", 7)
	if err := st.UpsertExternalSessionSnapshot(ctx, store.ExternalSessionSnapshotRow{
		SessionID: "ses-title-only", Title: "快照标题", Model: "m1", Dialect: "chat",
		Body: []byte(`{}`), Headers: map[string][]string{}, UpdatedAt: base.UnixMilli(),
	}); err != nil {
		t.Fatalf("UpsertExternalSessionSnapshot: %v", err)
	}

	svc := NewService(Server{Providers: st})
	resp, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
	if err != nil {
		t.Fatalf("GetUsageSummary: %v", err)
	}
	msg := resp.Msg

	if len(msg.GetByAgentName()) != 0 {
		t.Fatalf("by_agent_name must no longer aggregate harness names, got %v", bucketKeys(msg.GetByAgentName()))
	}

	bySession := bucketKeys(msg.GetBySession())
	for _, want := range []string{"主会话标题", "子任务标题", "ses-child-2", "ses-nameless", "快照标题"} {
		if bucketByKey(msg.GetBySession(), want) == nil {
			t.Fatalf("by_session missing %q, got %v", want, bySession)
		}
	}
	for _, forbidden := range []string{"coder-main", "reviewer", "coder-sub", "harness-x"} {
		if bucketByKey(msg.GetBySession(), forbidden) != nil {
			t.Fatalf("by_session must not display harness name %q, got %v", forbidden, bySession)
		}
	}
	if got := bucketByKey(msg.GetByParentSession(), "主会话标题"); got == nil || got.GetSummary().GetRequests() != 3 || got.GetSummary().GetPromptTokens() != 130 {
		t.Fatalf("root session bucket = %+v, want 主会话标题 with 3 requests / 130 tokens", got)
	}
	for _, forbidden := range []string{"coder-main", "reviewer", "coder-sub"} {
		if bucketByKey(msg.GetByParentSession(), forbidden) != nil {
			t.Fatalf("by_parent_session must not display %q", forbidden)
		}
	}
	if got := bucketByKey(msg.GetByParentSession(), "快照标题"); got == nil || got.GetSummary().GetRequests() != 1 {
		t.Fatalf("snapshot title fallback missing in by_parent_session: %+v", got)
	}

	sub := msg.GetBySubagent()
	if len(sub) != 2 {
		t.Fatalf("by_subagent = %v, want the two parent-tagged child sessions", bucketKeys(sub))
	}
	if got := bucketByKey(sub, "reviewer"); got == nil || got.GetSummary().GetPromptTokens() != 20 {
		t.Fatalf("subagent role bucket = %+v, want reviewer / 20 tokens", got)
	}
	if bucketByKey(sub, "子任务标题") != nil {
		t.Fatalf("by_subagent must not display the session name, got %v", bucketKeys(sub))
	}
	if got := bucketByKey(sub, "coder-sub"); got == nil || got.GetSummary().GetPromptTokens() != 10 {
		t.Fatalf("subagent id fallback = %+v, want coder-sub / 10 tokens", got)
	}

	// The detail proto field stays intact for protocol compatibility
	events, err := svc.ListUsageEvents(ctx, connect.NewRequest(&adminv1.ListUsageEventsRequest{}))
	if err != nil {
		t.Fatalf("ListUsageEvents: %v", err)
	}
	if len(events.Msg.GetEvents()) != 5 {
		t.Fatalf("ListUsageEvents count = %d, want 5", len(events.Msg.GetEvents()))
	}
}
