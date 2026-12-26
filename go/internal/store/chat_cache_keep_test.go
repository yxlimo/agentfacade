package store

import (
	"context"
	"testing"
)

// chat_cache_keep_test.go pins task #28 persistence: replace is atomic and
// preserves heartbeat state for sessions that stay selected, heartbeat
// updates land verbatim, and deletion removes exactly one row.

func TestChatCacheKeepReplacePreservesHeartbeatState(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	if err := s.ReplaceChatCacheKeep(ctx, []string{"chat-a", "chat-b"}, 1000, 241000); err != nil {
		t.Fatalf("replace: %v", err)
	}
	rows, err := s.ListChatCacheKeep(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %v, want 2", rows)
	}
	for _, r := range rows {
		if r.CreatedAt != 1000 || r.UpdatedAt != 1000 || r.NextHeartbeatAt != 241000 ||
			r.LastHeartbeatAt != 0 || r.LastError != "" {
			t.Fatalf("new row = %+v, want created/updated 1000 next 241000 zero heartbeat", r)
		}
	}

	// Heartbeat outcome lands verbatim on chat-a only.
	if err := s.UpdateChatCacheKeepHeartbeat(ctx, "chat-a", 241000, 481000, ""); err != nil {
		t.Fatalf("heartbeat update: %v", err)
	}
	if err := s.UpdateChatCacheKeepHeartbeat(ctx, "chat-b", 0, 999000, "upstream down"); err != nil {
		t.Fatalf("heartbeat failure update: %v", err)
	}

	// Re-replace keeping chat-a (plus duplicate id) and adding chat-c:
	// chat-a state must survive untouched, chat-b must be gone, chat-c new.
	if err := s.ReplaceChatCacheKeep(ctx, []string{"chat-a", "chat-a", "chat-c"}, 2000, 242000); err != nil {
		t.Fatalf("re-replace: %v", err)
	}
	a, ok, err := s.GetChatCacheKeep(ctx, "chat-a")
	if err != nil || !ok {
		t.Fatalf("get chat-a ok=%v err=%v", ok, err)
	}
	if a.LastHeartbeatAt != 241000 || a.NextHeartbeatAt != 481000 || a.CreatedAt != 1000 {
		t.Fatalf("chat-a after re-replace = %+v, want heartbeat state preserved", a)
	}
	if _, ok, _ := s.GetChatCacheKeep(ctx, "chat-b"); ok {
		t.Fatalf("chat-b survived replace that unselected it")
	}
	c, ok, err := s.GetChatCacheKeep(ctx, "chat-c")
	if err != nil || !ok || c.NextHeartbeatAt != 242000 {
		t.Fatalf("chat-c = %+v ok=%v err=%v, want new row next 242000", c, ok, err)
	}

	// Empty replace clears the whole set.
	if err := s.ReplaceChatCacheKeep(ctx, nil, 3000, 243000); err != nil {
		t.Fatalf("empty replace: %v", err)
	}
	rows, err = s.ListChatCacheKeep(ctx)
	if err != nil || len(rows) != 0 {
		t.Fatalf("rows after empty replace = %v err=%v, want none", rows, err)
	}
}

func TestChatCacheKeepSetNextAndDelete(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	if err := s.ReplaceChatCacheKeep(ctx, []string{"chat-x"}, 100, 200); err != nil {
		t.Fatalf("replace: %v", err)
	}
	if err := s.SetChatCacheKeepNext(ctx, "chat-x", 500); err != nil {
		t.Fatalf("set next: %v", err)
	}
	row, ok, err := s.GetChatCacheKeep(ctx, "chat-x")
	if err != nil || !ok || row.NextHeartbeatAt != 500 || row.LastHeartbeatAt != 0 {
		t.Fatalf("row = %+v ok=%v err=%v, want next 500 only", row, ok, err)
	}
	if err := s.DeleteChatCacheKeep(ctx, "chat-x"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, ok, _ := s.GetChatCacheKeep(ctx, "chat-x"); ok {
		t.Fatalf("chat-x survived delete")
	}
	// Deleting a missing row (archived twice) is not an error.
	if err := s.DeleteChatCacheKeep(ctx, "chat-x"); err != nil {
		t.Fatalf("delete missing: %v", err)
	}
}
