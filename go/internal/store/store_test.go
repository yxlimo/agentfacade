package store

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"
	"github.com/google/go-cmp/cmp/cmpopts"
)

// 口径源（派单）：Open 到 t.TempDir()+Migrate 幂等（两遍不报错、schema 14 表齐）；
// UpsertProvider/ListProviders 往返一致；RecordUsage 落行可查。

func openMigrated(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	if err := s.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return s
}

// TestMigrateIdempotentAndSchema: Migrate twice is a no-op success,
// all 14 tables exist, user_version is recorded and never lowered.
func TestMigrateIdempotentAndSchema(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()
	ctx := context.Background()

	for i := 1; i <= 3; i++ {
		if err := s.Migrate(ctx); err != nil {
			t.Fatalf("Migrate pass %d: %v", i, err)
		}
	}

	rows, err := s.db.QueryContext(ctx,
		"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	if err != nil {
		t.Fatalf("list tables: %v", err)
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		tables = append(tables, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate tables: %v", err)
	}
	wantTables := []string{
		"aggregate_model", "aggregate_target", "aggregate_usage", "cache",
		"config", "cooldown", "locks", "platform", "platform_model_override",
		"platform_pin", "platform_policy", "plugin", "provider", "response_session", "secrets", "session_map", "usage_event",
	}
	if diff := cmp.Diff(wantTables, tables); diff != "" {
		t.Fatalf("tables (-want +got), want 17:\n%s", diff)
	}

	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		t.Fatalf("PRAGMA user_version: %v", err)
	}
	if v != SchemaVersion {
		t.Fatalf("user_version = %d, want %d", v, SchemaVersion)
	}
}

// TestOpenCreatesLayout: Open creates the data dir + db file with the
// TS-mirroring permissions (dir 0700, file 0600).
func TestOpenCreatesLayout(t *testing.T) {
	dir := t.TempDir() + "/nested"
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	di, err := statMode(dir)
	if err != nil {
		t.Fatalf("stat dir: %v", err)
	}
	if di != 0o700 {
		t.Fatalf("data dir perm = %#o, want 0700", di)
	}
	fi, err := statMode(dir + "/agentfacade.db")
	if err != nil {
		t.Fatalf("stat db file: %v", err)
	}
	if fi != 0o600 {
		t.Fatalf("db file perm = %#o, want 0600", fi)
	}
}

// TestProviderRoundTrip: insert -> list returns the same row (Kind/
// BaseURL empty until a platform row exists); upsert updates in place
// (no duplicate) preserving created_at; weight clamps to [-10000,10000];
// ordering follows platform, weight DESC, created_at, id.
func TestProviderRoundTrip(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	base := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

	rows := []ProviderRow{
		{ID: "p-b", Platform: "plat2", Alias: "B", Enabled: true, Weight: 5, CreatedAt: base, UpdatedAt: base},
		{ID: "p-a2", Platform: "plat1", Alias: "A2", Enabled: false, Weight: 100, CreatedAt: base.Add(time.Hour), UpdatedAt: base.Add(time.Hour)},
		{ID: "p-a1", Platform: "plat1", Alias: "A1", Enabled: true, Weight: 100, CreatedAt: base, UpdatedAt: base},
		{ID: "p-a0", Platform: "plat1", Alias: "A0", Enabled: true, Weight: -3, CreatedAt: base, UpdatedAt: base},
	}
	for _, r := range rows {
		if err := s.UpsertProvider(ctx, r); err != nil {
			t.Fatalf("UpsertProvider(%s): %v", r.ID, err)
		}
	}

	got, err := s.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	// Order: platform asc; within plat1 weight desc (100s first, tie by
	// created_at so p-a1 before p-a2, then -3); then plat2.
	wantOrder := []ProviderRow{rows[2], rows[1], rows[3], rows[0]}
	if diff := cmp.Diff(wantOrder, got, cmpopts.EquateEmpty()); diff != "" {
		t.Fatalf("ListProviders round-trip/order (-want +got):\n%s", diff)
	}

	// Update in place: same ID, changed fields, created_at preserved.
	upd := wantOrder[0]
	upd.Alias = "A1-renamed"
	upd.Enabled = false
	upd.Weight = 999999 // clamps to 10000 on write
	upd.UpdatedAt = base.Add(2 * time.Hour)
	if err := s.UpsertProvider(ctx, upd); err != nil {
		t.Fatalf("UpsertProvider update: %v", err)
	}
	got, err = s.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders after update: %v", err)
	}
	if len(got) != 4 {
		t.Fatalf("after update: %d providers, want still 4 (no duplicate): %+v", len(got), got)
	}
	renamed := got[0] // weight 10000 now sorts first within plat1; plat1 still first overall
	wantRenamed := ProviderRow{
		ID: "p-a1", Platform: "plat1", Alias: "A1-renamed", Enabled: false,
		Weight: 10000, CreatedAt: base, UpdatedAt: base.Add(2 * time.Hour),
	}
	if diff := cmp.Diff(wantRenamed, renamed, cmpopts.EquateEmpty()); diff != "" {
		t.Fatalf("updated row (-want +got):\n%s", diff)
	}

	// Negative clamp on the low side.
	if err := s.UpsertProvider(ctx, ProviderRow{ID: "p-neg", Platform: "plat9", Weight: -999999}); err != nil {
		t.Fatalf("UpsertProvider negative clamp: %v", err)
	}
	got, err = s.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders after neg: %v", err)
	}
	found := false
	for _, r := range got {
		if r.ID == "p-neg" {
			found = true
			if r.Weight != -10000 {
				t.Fatalf("p-neg weight = %d, want clamped -10000", r.Weight)
			}
			if r.CreatedAt.IsZero() {
				t.Fatal("p-neg created_at zero, want defaulted to now")
			}
		}
	}
	if !found {
		t.Fatalf("p-neg missing from list: %+v", got)
	}
}

// TestListProvidersEmpty: a fresh migrated DB lists zero providers
// (non-nil empty slice shape from the TS port).
func TestListProvidersEmpty(t *testing.T) {
	s := openMigrated(t)
	got, err := s.ListProviders(context.Background())
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("got %d providers on empty DB, want 0: %+v", len(got), got)
	}
}

// TestProviderKindBaseURLFromPlatform: Kind/BaseURL come from the
// platform table join, not from the upserted row (documented contract).
func TestProviderKindBaseURLFromPlatform(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO platform (id, label, base_url, kind, created_at, updated_at)
		 VALUES ('platX', 'Platform X', 'https://up.example/v1', 'anthropic', ?, ?)`, now, now); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	// Bogus Kind/BaseURL on the row must NOT be persisted by upsert.
	if err := s.UpsertProvider(ctx, ProviderRow{
		ID: "px1", Platform: "platX", Enabled: true, Weight: 1,
		Kind: "bogus", BaseURL: "https://wrong.example",
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	got, err := s.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("got %d providers, want 1", len(got))
	}
	if got[0].Kind != "anthropic" || got[0].BaseURL != "https://up.example/v1" {
		t.Fatalf("Kind/BaseURL = %q/%q, want platform's anthropic/https://up.example/v1", got[0].Kind, got[0].BaseURL)
	}
}

// TestRecordUsage: rows land in usage_event with the documented column
// mapping (ProviderID->upstream_id, Model->upstream_model,
// Input->prompt_tokens total, Output->completion_tokens, At->ts/day/hour).
func TestRecordUsage(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	at := time.Date(2026, 3, 4, 15, 30, 0, 0, time.Local)

	rows := []UsageRow{
		{ProviderID: "prov-1", Model: "glm-5", Input: 120, Output: 30, CachedTokens: 96, At: at},
		{ProviderID: "prov-2", Model: "opus-x", Input: 0, Output: 7, At: at.Add(time.Hour)},
	}
	for _, u := range rows {
		if err := s.RecordUsage(ctx, u); err != nil {
			t.Fatalf("RecordUsage(%+v): %v", u, err)
		}
	}

	type storedRow struct {
		TS         int64
		Day        string
		Hour       int
		UpID       string
		UpModel    string
		Prompt     int
		Completion int
		Cached     int
		OK         int
	}
	qr, err := s.db.QueryContext(ctx,
		`SELECT ts, day, hour, upstream_id, upstream_model, prompt_tokens, completion_tokens, cached_tokens, ok
		 FROM usage_event ORDER BY ts, upstream_id`)
	if err != nil {
		t.Fatalf("query usage_event: %v", err)
	}
	defer qr.Close()
	var got []storedRow
	for qr.Next() {
		var r storedRow
		if err := qr.Scan(&r.TS, &r.Day, &r.Hour, &r.UpID, &r.UpModel, &r.Prompt, &r.Completion, &r.Cached, &r.OK); err != nil {
			t.Fatalf("scan usage row: %v", err)
		}
		got = append(got, r)
	}
	if err := qr.Err(); err != nil {
		t.Fatalf("iterate usage rows: %v", err)
	}
	want := []storedRow{
		{TS: at.UnixMilli(), Day: at.Format("2006-01-02"), Hour: at.Hour(), UpID: "prov-1", UpModel: "glm-5", Prompt: 120, Completion: 30, Cached: 96, OK: 1},
		{TS: at.Add(time.Hour).UnixMilli(), Day: at.Format("2006-01-02"), Hour: at.Add(time.Hour).Hour(), UpID: "prov-2", UpModel: "opus-x", Prompt: 0, Completion: 7, Cached: 0, OK: 1},
	}
	if diff := cmp.Diff(want, got); diff != "" {
		t.Fatalf("usage_event rows (-want +got):\n%s", diff)
	}
	events, err := s.ListUsageEvents(ctx, "", "", 0, 0, 0)
	if err != nil {
		t.Fatalf("ListUsageEvents: %v", err)
	}
	if len(events) != 2 || events[1].CachedTokens != 96 || events[0].CachedTokens != 0 {
		t.Fatalf("ListUsageEvents cached tokens = %+v, want newest 0 and oldest 96", events)
	}

	// Zero At defaults to now (row still lands, ts near now).
	if err := s.RecordUsage(ctx, UsageRow{ProviderID: "prov-3", Model: "m", Input: 1, Output: 1}); err != nil {
		t.Fatalf("RecordUsage zero At: %v", err)
	}
	var n int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM usage_event").Scan(&n); err != nil {
		t.Fatalf("count usage_event: %v", err)
	}
	if n != 3 {
		t.Fatalf("usage_event count = %d, want 3", n)
	}
}

func TestUsageCacheTokensMigrationPreservesHistory(t *testing.T) {
	ctx := context.Background()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	if _, err := s.db.ExecContext(ctx, schemaSQL); err != nil {
		t.Fatalf("create previous schema: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, "ALTER TABLE usage_event DROP COLUMN cached_tokens"); err != nil {
		t.Fatalf("recreate pre-cache usage schema: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO usage_event
		(ts, day, hour, upstream_id, upstream_model, agent_model, agent, client, ok, status, prompt_tokens, completion_tokens, reasoning_tokens)
		VALUES (1700000000000, '2023-11-14', 22, 'legacy', 'm', 'm', 'pi', 'legacy', 1, 200, 120, 30, 10)`); err != nil {
		t.Fatalf("seed legacy usage: %v", err)
	}
	for range 2 {
		if err := s.Migrate(ctx); err != nil {
			t.Fatalf("Migrate: %v", err)
		}
	}
	events, err := s.ListUsageEvents(ctx, "", "", 0, 0, 0)
	if err != nil || len(events) != 1 {
		t.Fatalf("legacy ListUsageEvents = %+v, %v", events, err)
	}
	legacy := events[0]
	if legacy.PromptTokens != 120 || legacy.CompletionTokens != 30 || legacy.ReasoningTokens != 10 || legacy.CachedTokens != 0 || legacy.UpstreamID != "legacy" {
		t.Fatalf("legacy usage = %+v, want tokens preserved and cached=0", legacy)
	}
	if err := s.RecordUsage(ctx, UsageRow{ProviderID: "new", Model: "m", Input: 80, Output: 5, CachedTokens: 64, Ok: true, Status: 200}); err != nil {
		t.Fatalf("RecordUsage after migration: %v", err)
	}
	events, err = s.ListUsageEvents(ctx, "", "", 0, 0, 0)
	if err != nil || len(events) != 2 || events[0].CachedTokens != 64 || events[1].CachedTokens != 0 {
		t.Fatalf("usage after migration = %+v, %v, want cached 64 then legacy 0", events, err)
	}
}

// TestOpenReopenPersists: closing and reopening the same dir keeps data
// and Migrate stays idempotent across reopen.
func TestOpenReopenPersists(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if err := s.UpsertProvider(ctx, ProviderRow{ID: "keep", Platform: "p", Enabled: true}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	s2, err := Open(dir)
	if err != nil {
		t.Fatalf("re-Open: %v", err)
	}
	defer func() { _ = s2.Close() }()
	if err := s2.Migrate(ctx); err != nil {
		t.Fatalf("re-Migrate: %v", err)
	}
	got, err := s2.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders after reopen: %v", err)
	}
	if len(got) != 1 || got[0].ID != "keep" {
		t.Fatalf("after reopen got %+v, want single provider keep", got)
	}
}

// TestNormalizeUpstreamErrorMessageReplacesVolatileIDs pins the generic
// volatile-id normalization: ids embedded in free text (JSON message fields
// or plain bodies), UUIDs and long mixed alphanumeric runs are replaced with
// a placeholder, while hyphenated model names stay readable and distinct
// error details keep separate groups.
func TestNormalizeUpstreamErrorMessageReplacesVolatileIDs(t *testing.T) {
	const (
		msgA = `{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 202612171428145818397018268d9d62j7R3oKx)","type":"new_api_error"}}`
		msgB = `{"error":{"type":"new_api_error","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 202612180930001234567890abcdef0123456789xyz)","code":"model_not_found"}}`
		msgC = `{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: 0f8fad5b-d9cb-469f-a165-70867728950e)","type":"new_api_error"}}`
		want = `{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-free under group default (distributor) (request id: <id>)","type":"new_api_error"}}`
	)
	for _, msg := range []string{msgA, msgB, msgC} {
		if got := NormalizeUpstreamErrorMessage(msg); got != want {
			t.Fatalf("normalized = %s, want %s", got, want)
		}
	}

	// A different error detail stays separate even with the same request id shape.
	other := `{"error":{"code":"model_not_found","message":"No available channel for model iceman-contributor-paid under group default (distributor) (request id: 202612171428145818397018268d9d62j7R3oKx)","type":"new_api_error"}}`
	if NormalizeUpstreamErrorMessage(other) == want {
		t.Fatal("different model name must not collapse into the same group")
	}
	if !strings.Contains(NormalizeUpstreamErrorMessage(other), "iceman-contributor-paid") {
		t.Fatalf("hyphenated model name was rewritten: %s", NormalizeUpstreamErrorMessage(other))
	}

	// UUID and long hash tokens in plain text are replaced too; short labels are
	// normalized by label so request ids of any length do not split a group.
	uuidA := NormalizeUpstreamErrorMessage("  upstream failed: 0F8FAD5B-D9CB-469F-A165-70867728950E  ")
	uuidB := NormalizeUpstreamErrorMessage("upstream failed: 6ba7b810-9dad-11d1-80b4-00c04fd430c8")
	if uuidA != uuidB || uuidA != "upstream failed: <id>" {
		t.Fatalf("uuid normalization = %q / %q, want %q", uuidA, uuidB, "upstream failed: <id>")
	}
	if got := NormalizeUpstreamErrorMessage("request id: r1 failed"); got != "request id: <id> failed" {
		t.Fatalf("short labelled id = %q, want request id: <id> failed", got)
	}
	if got := NormalizeUpstreamErrorMessage("hash 0123456789abcdef0123456789abcdef rejected"); got != "hash <id> rejected" {
		t.Fatalf("long hash = %q, want hash <id> rejected", got)
	}
	if got := NormalizeUpstreamErrorMessage("model deepseek-v4.1-flash-1214 unavailable"); got != "model deepseek-v4.1-flash-1214 unavailable" {
		t.Fatalf("hyphenated dated model name was rewritten: %q", got)
	}
}

// statMode returns the permission bits of path.
func statMode(path string) (uint32, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	return uint32(fi.Mode().Perm()), nil
}
