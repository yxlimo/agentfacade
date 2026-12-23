package store

import (
	"context"
	"testing"
)

// external_session_test.go pins the external snapshot persistence: upsert
// replaces the previous body for a session, get round-trips headers, and
// list is newest-first with an optional cap.
func TestExternalSessionSnapshotRoundTrip(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	if err := s.UpsertExternalSessionSnapshot(ctx, ExternalSessionSnapshotRow{
		SessionID: "ext-1", Model: "m1", Dialect: "chat", Title: "coder-main",
		Body:      []byte(`{"model":"m1","messages":[]}`),
		Headers:   map[string][]string{"agentfacade-session-id": {"ext-1"}},
		UpdatedAt: 1000,
	}); err != nil {
		t.Fatalf("upsert ext-1: %v", err)
	}
	if err := s.UpsertExternalSessionSnapshot(ctx, ExternalSessionSnapshotRow{
		SessionID: "ext-2", Model: "m2", Dialect: "responses", Title: "ext-2",
		Body: []byte(`{"model":"m2","input":[]}`), Headers: map[string][]string{},
		UpdatedAt: 2000,
	}); err != nil {
		t.Fatalf("upsert ext-2: %v", err)
	}
	// A later request for ext-1 replaces body/model/title/updated_at.
	if err := s.UpsertExternalSessionSnapshot(ctx, ExternalSessionSnapshotRow{
		SessionID: "ext-1", Model: "m1b", Dialect: "chat", Title: "coder-main-2",
		Body:      []byte(`{"model":"m1b"}`),
		Headers:   map[string][]string{"agentfacade-session-id": {"ext-1"}, "x-agent-name": {"coder"}},
		UpdatedAt: 3000,
	}); err != nil {
		t.Fatalf("re-upsert ext-1: %v", err)
	}

	got, ok, err := s.GetExternalSessionSnapshot(ctx, "ext-1")
	if err != nil || !ok {
		t.Fatalf("get ext-1 ok=%v err=%v", ok, err)
	}
	if got.Model != "m1b" || got.Dialect != "chat" || got.Title != "coder-main-2" ||
		string(got.Body) != `{"model":"m1b"}` || got.UpdatedAt != 3000 ||
		got.Headers["x-agent-name"][0] != "coder" {
		t.Fatalf("ext-1 = %+v body=%s, want replaced snapshot with headers", got, got.Body)
	}
	if _, ok, err := s.GetExternalSessionSnapshot(ctx, "missing"); err != nil || ok {
		t.Fatalf("get missing ok=%v err=%v, want absent without error", ok, err)
	}

	rows, err := s.ListExternalSessionSnapshots(ctx, 0)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 2 || rows[0].SessionID != "ext-1" || rows[1].SessionID != "ext-2" {
		t.Fatalf("list = %v, want newest first [ext-1 ext-2]", rows)
	}
	capped, err := s.ListExternalSessionSnapshots(ctx, 1)
	if err != nil || len(capped) != 1 || capped[0].SessionID != "ext-1" {
		t.Fatalf("capped list = %v err=%v, want only ext-1", capped, err)
	}
}
