package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

func seedMcpRenameTarget(t *testing.T, s *Store, id string) (time.Time, int64) {
	t.Helper()
	ctx := context.Background()
	created := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	if err := s.InsertMcpServer(ctx, McpServerRow{
		ID: id, Label: "Web 工具", URL: "http://builtin.local/mcp/" + id,
		AuthMode: "api_key", TimeoutMs: 30000, MaxResponseBytes: 10485760,
		Enabled: true, Builtin: true, Headers: "[]",
		PluginIDs: []string{"web-tools"}, CreatedAt: created, UpdatedAt: created,
	}); err != nil {
		t.Fatalf("InsertMcpServer: %v", err)
	}
	seeded, found, err := s.GetMcpServer(ctx, id)
	if err != nil || !found || seeded.PrimaryID <= 0 {
		t.Fatalf("read back inserted primary id: row=%+v found=%v err=%v", seeded, found, err)
	}
	if err := s.UpsertProvider(ctx, ProviderRow{
		ID: "acct-" + id, Platform: id, Alias: "A", Enabled: true, Weight: 100,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if err := s.SetPlatformPolicy(ctx, id, "fallback"); err != nil {
		t.Fatalf("SetPlatformPolicy: %v", err)
	}
	if err := s.UpsertOverrides(ctx, id, []OverrideRow{
		{ModelID: "m-1", Data: `{"contextWindow":1}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO session_map (upstream, client_session_id, session_id, created_at)
		 VALUES (?, ?, ?, ?)`, id, "cs-1", "ss-1", created.UnixMilli()); err != nil {
		t.Fatalf("seed session_map: %v", err)
	}
	if err := s.SetPin(ctx, id, "acct-"+id); err != nil {
		t.Fatalf("SetPin: %v", err)
	}
	if err := s.UpsertResponseSession(ctx, ResponseSessionRow{
		ResponseID: "resp-" + id, PlatformID: id, AccountID: "acct-" + id, Dialect: "mcp",
	}); err != nil {
		t.Fatalf("UpsertResponseSession: %v", err)
	}
	if err := s.SaveAggregateModel(ctx, AggregateModelRow{
		ID: "agg-1", DisplayName: "Agg", Enabled: true, Strategy: "single",
		Targets: []AggregateTargetRow{
			{Group: id, UpstreamModel: "u-1", Weight: 1, Position: 1, Enabled: true},
		},
	}); err != nil {
		t.Fatalf("SaveAggregateModel: %v", err)
	}
	if err := s.RecordAggregateUsage(ctx, AggregateUsageEntry{
		ModelID: "agg-1", Group: id, UpstreamModel: "u-1", Ok: true,
	}); err != nil {
		t.Fatalf("RecordAggregateUsage: %v", err)
	}
	if err := s.RecordUsage(ctx, UsageRow{
		ProviderID: id, Model: "m", Input: 1, Output: 1, At: created,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	for cacheID, data := range map[string]string{
		"catalog:" + id: `{}`,
		id:              `{}`,
		"login:abc":     `{"accountId":"acct-` + id + `","upstreamId":"` + id + `"}`,
		"login:other":   `{"accountId":"acct-other","upstreamId":"elsewhere"}`,
		"other-cache":   `{}`,
	} {
		if err := s.SetCache(ctx, cacheID, data); err != nil {
			t.Fatalf("SetCache %s: %v", cacheID, err)
		}
	}
	return created, seeded.PrimaryID
}

func TestRenameMcpServerCascades(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	_, primaryID := seedMcpRenameTarget(t, s, "web")
	updated := time.Now().UTC().Truncate(time.Millisecond)
	want := McpServerRow{
		ID: "web-renamed", Label: "改名后", URL: "http://builtin.local/mcp/web-renamed",
		AuthMode: "api_key", TimeoutMs: 31000, MaxResponseBytes: 10485760,
		Enabled: true, Builtin: true, Headers: "[]",
		PluginIDs: []string{"web-tools"}, UpdatedAt: updated,
	}
	if err := s.RenameMcpServer(ctx, primaryID, want); err != nil {
		t.Fatalf("RenameMcpServer: %v", err)
	}
	if _, found, err := s.GetMcpServer(ctx, "web"); err != nil || found {
		t.Fatalf("old mcp row should be gone: found=%v err=%v", found, err)
	}
	got, found, err := s.GetMcpServer(ctx, "web-renamed")
	if err != nil || !found {
		t.Fatalf("new mcp row missing: found=%v err=%v", found, err)
	}
	if got.PrimaryID != primaryID {
		t.Fatalf("rename must preserve primary id: got %d, want %d", got.PrimaryID, primaryID)
	}
	if got.Label != want.Label || got.URL != want.URL || got.AuthMode != "api_key" ||
		got.TimeoutMs != 31000 || !got.Enabled || !got.Builtin ||
		len(got.PluginIDs) != 1 || got.PluginIDs[0] != "web-tools" {
		t.Fatalf("renamed mcp row fields mismatch: %+v", got)
	}
	if _, found, err := s.GetPlatformFull(ctx, "web"); err != nil || found {
		t.Fatalf("old platform row should be gone: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "web-renamed"); err != nil || found {
		t.Fatalf("mcp rename must not create a platform row: found=%v err=%v", found, err)
	}
	providers, err := s.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != "web-renamed" {
		t.Fatalf("provider.platform not migrated: %+v err=%v", providers, err)
	}
	if oldPolicy, err := s.GetPlatformPolicy(ctx, "web"); err != nil || oldPolicy != "" {
		t.Fatalf("old policy survived: %q err=%v", oldPolicy, err)
	}
	if newPolicy, err := s.GetPlatformPolicy(ctx, "web-renamed"); err != nil || newPolicy != "fallback" {
		t.Fatalf("new policy = %q err=%v", newPolicy, err)
	}
	if oldOverrides, err := s.ListOverrides(ctx, "web"); err != nil || len(oldOverrides) != 0 {
		t.Fatalf("old overrides survived: %+v err=%v", oldOverrides, err)
	}
	if newOverrides, err := s.ListOverrides(ctx, "web-renamed"); err != nil || len(newOverrides) != 1 {
		t.Fatalf("new overrides = %+v err=%v", newOverrides, err)
	}
	if _, found, err := s.GetPin(ctx, "web"); err != nil || found {
		t.Fatalf("old pin survived: found=%v err=%v", found, err)
	}
	if pin, found, err := s.GetPin(ctx, "web-renamed"); err != nil || !found || pin != "acct-web" {
		t.Fatalf("new pin = %q found=%v err=%v", pin, found, err)
	}
	if session, found, err := s.GetResponseSession(ctx, "resp-web"); err != nil || !found || session.PlatformID != "web-renamed" {
		t.Fatalf("response_session platform not migrated: %+v found=%v err=%v", session, found, err)
	}
	if aggregates, err := s.ListAggregateModels(ctx); err != nil || len(aggregates) != 1 ||
		len(aggregates[0].Targets) != 1 || aggregates[0].Targets[0].Group != "web-renamed" {
		t.Fatalf("aggregate target group not migrated: %+v err=%v", aggregates, err)
	}
	if usage, err := s.ListAggregateUsage(ctx); err != nil || len(usage) != 1 || usage[0].Group != "web-renamed" {
		t.Fatalf("aggregate usage group not migrated: %+v err=%v", usage, err)
	}
	for _, oldID := range []string{"catalog:web", "web"} {
		if _, found, err := s.GetCache(ctx, oldID); err != nil || found {
			t.Fatalf("old cache %s survived: found=%v err=%v", oldID, found, err)
		}
	}
	for _, newID := range []string{"catalog:web-renamed", "web-renamed"} {
		if _, found, err := s.GetCache(ctx, newID); err != nil || !found {
			t.Fatalf("new cache %s missing: found=%v err=%v", newID, found, err)
		}
	}
	if login, found, err := s.GetCache(ctx, "login:abc"); err != nil || !found ||
		!strings.Contains(login.Data, `"upstreamId":"web-renamed"`) || strings.Contains(login.Data, `"upstreamId":"web"`) {
		t.Fatalf("login cache upstreamId not migrated: %q found=%v err=%v", login.Data, found, err)
	}
	if other, found, err := s.GetCache(ctx, "login:other"); err != nil || !found || !strings.Contains(other.Data, `"upstreamId":"elsewhere"`) {
		t.Fatalf("unrelated login cache changed: %q found=%v err=%v", other.Data, found, err)
	}
	events, err := s.ListUsageEvents(ctx, "web", "", 10, 0, 0)
	if err != nil || len(events) != 1 {
		t.Fatalf("usage_event history must stay on old id: %+v err=%v", events, err)
	}
	if events, err := s.ListUsageEvents(ctx, "web-renamed", "", 10, 0, 0); err != nil || len(events) != 0 {
		t.Fatalf("usage_event must not move to new id: %+v err=%v", events, err)
	}
}

func TestRenameMcpServerRollsBackOnCacheCollision(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	_, primaryID := seedMcpRenameTarget(t, s, "web")
	if err := s.SetCache(ctx, "web-renamed", `{}`); err != nil {
		t.Fatalf("SetCache collision: %v", err)
	}
	err := s.RenameMcpServer(ctx, primaryID, McpServerRow{
		ID: "web-renamed", Label: "新", URL: "http://builtin.local/mcp/web-renamed",
		AuthMode: "api_key", Enabled: true, Builtin: true, PluginIDs: []string{"web-tools"},
	})
	if err == nil {
		t.Fatalf("rename with cache id collision should fail")
	}
	if got, found, gerr := s.GetMcpServer(ctx, "web"); gerr != nil || !found || got.Label != "Web 工具" || !got.Builtin {
		t.Fatalf("rollback should restore old mcp row: %+v found=%v err=%v", got, found, gerr)
	}
	if _, found, gerr := s.GetMcpServer(ctx, "web-renamed"); gerr != nil || found {
		t.Fatalf("rollback should leave no new mcp row: found=%v err=%v", found, gerr)
	}
	providers, err := s.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != "web" {
		t.Fatalf("rollback provider.platform = %+v err=%v", providers, err)
	}
}
