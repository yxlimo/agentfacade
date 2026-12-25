package store

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// TestSessionNameBackfill pins the one-shot history backfill: the latest
// non-empty usage_event session_name wins per session, snapshot titles fill
// only sessions still unnamed, and a title that merely echoes the session id
// or the session's own agent_name never becomes a session name.
func TestSessionNameBackfill(t *testing.T) {
	ctx := context.Background()
	st := openUnmigrated(t)
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	record := func(session, name, agent string, at time.Time) {
		t.Helper()
		if err := st.RecordUsage(ctx, UsageRow{
			ProviderID: "up1", Model: "m1", Agent: "pi", At: at,
			SessionID: session, SessionName: name, AgentName: agent, Ok: true, Input: 1,
		}); err != nil {
			t.Fatalf("RecordUsage %s: %v", session, err)
		}
	}
	snap := func(session, title string) {
		t.Helper()
		if err := st.UpsertExternalSessionSnapshot(ctx, ExternalSessionSnapshotRow{
			SessionID: session, Title: title, Model: "m1", Dialect: "chat",
			Body: []byte(`{}`), Headers: map[string][]string{}, UpdatedAt: base.UnixMilli(),
		}); err != nil {
			t.Fatalf("UpsertExternalSessionSnapshot %s: %v", session, err)
		}
	}
	record("ses-a", "旧标题", "coder-a", base)
	record("ses-a", "", "coder-a", base.Add(time.Second))
	record("ses-a", "最新标题", "coder-a", base.Add(2*time.Second))
	record("ses-b", "", "coder-b", base)
	record("ses-d", "", "coder-d", base)
	record("ses-e", "事件标题", "coder-e", base)
	snap("ses-b", "快照标题")
	snap("ses-c", "ses-c")
	snap("ses-d", "coder-d")
	snap("ses-e", "快照标题e")

	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	names, err := st.ListSessionNames(ctx)
	if err != nil {
		t.Fatalf("ListSessionNames: %v", err)
	}
	want := map[string]string{
		"ses-a": "最新标题",
		"ses-b": "快照标题",
		"ses-e": "事件标题",
	}
	for id, w := range want {
		if names[id] != w {
			t.Fatalf("session_name[%q] = %q, want %q (all=%v)", id, names[id], w, names)
		}
	}
	for _, absent := range []string{"ses-c", "ses-d"} {
		if _, ok := names[absent]; ok {
			t.Fatalf("session_name[%q] = %q, want absent (all=%v)", absent, names[absent], names)
		}
	}

	// A name posted after the backfill must survive later migrations: the
	// backfill inserts only missing rows and never clobbers a live name.
	if err := st.UpsertSessionName(ctx, "ses-a", "改名之后", base.Add(time.Hour).UnixMilli()); err != nil {
		t.Fatalf("UpsertSessionName: %v", err)
	}
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate again: %v", err)
	}
	got, ok, err := st.GetSessionName(ctx, "ses-a")
	if err != nil || !ok || got != "改名之后" {
		t.Fatalf("GetSessionName(ses-a) = %q,%v,%v, want 改名之后,true,nil after re-migrate", got, ok, err)
	}
}

// TestCleanSessionName pins the shared cleaning rules: header values are
// percent-decoded UTF-8, control runes are removed, surrounding space is
// trimmed, and the result is clipped to 128 runes.
func TestCleanSessionName(t *testing.T) {
	long := strings.Repeat("会", 200)
	for _, tc := range []struct {
		name string
		fn   func(string) string
		in   string
		want string
	}{
		{"header percent decoding", SanitizeSessionNameHeader, "%E4%B8%AD%E6%96%87%20%E4%BC%9A%E8%AF%9D", "中文 会话"},
		{"header invalid percent kept verbatim", SanitizeSessionNameHeader, "100%zz 会话", "100%zz 会话"},
		{"header controls stripped after decode", SanitizeSessionNameHeader, "a%01b%7Fc%09 d", "abc d"},
		{"header trims and clips to 128 runes", SanitizeSessionNameHeader, "  " + long + "  ", strings.Repeat("会", 128)},
		{"plain clean does not percent decode", CleanSessionName, "%E4%B8%AD%E6%96%87", "%E4%B8%AD%E6%96%87"},
		{"plain clean strips controls and clips", CleanSessionName, " a\x00b\x7fc ", "abc"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.fn(tc.in)
			if got != tc.want {
				t.Fatalf("clean(%q) = %q, want %q", tc.in, got, tc.want)
			}
			if utf8.RuneCountInString(got) > 128 {
				t.Fatalf("clean(%q) = %d runes, want <= 128", tc.in, utf8.RuneCountInString(got))
			}
		})
	}
}
