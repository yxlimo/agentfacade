package store

import (
	"context"
	"slices"
	"testing"
	"time"
)

func TestMcpServerStoreLifecycleAndModelIsolation(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	now := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)

	row := McpServerRow{
		ID: "github", Label: "GitHub", URL: "https://mcp.example.com/mcp",
		AuthMode: "oauth", TimeoutMs: 1234, MaxResponseBytes: 5678, Enabled: true,
		Headers:   `[{"Name":"X-API-Key","Value":"{api-key}"}]`,
		PluginIDs: []string{"mcp-oauth", "web-tools"},
		CreatedAt: now, UpdatedAt: now,
		OAuthClientProfile: "opencode",
	}
	if err := s.InsertMcpServer(ctx, row); err != nil {
		t.Fatalf("InsertMcpServer: %v", err)
	}

	// Model platform listings must not see the MCP target; MCP listings must.
	platforms, err := s.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	if len(platforms) != 0 {
		t.Fatalf("ListPlatforms leaked MCP row: %+v", platforms)
	}
	servers, err := s.ListMcpServers(ctx)
	if err != nil {
		t.Fatalf("ListMcpServers: %v", err)
	}
	if len(servers) != 1 || servers[0].ID != "github" {
		t.Fatalf("ListMcpServers = %+v, want one github row", servers)
	}
	if servers[0].AuthMode != "oauth" || servers[0].TimeoutMs != 1234 ||
		servers[0].MaxResponseBytes != 5678 || !servers[0].Enabled {
		t.Fatalf("stored protocol fields wrong: %+v", servers[0])
	}
	if !slices.Equal(servers[0].PluginIDs, []string{"mcp-oauth", "web-tools"}) {
		t.Fatalf("plugin ids = %v", servers[0].PluginIDs)
	}

	if servers[0].OAuthClientProfile != "opencode" {
		t.Fatalf("stored oauth client profile = %q, want opencode", servers[0].OAuthClientProfile)
	}
	got, found, err := s.GetMcpServer(ctx, "github")
	if err != nil || !found {
		t.Fatalf("GetMcpServer found=%v err=%v", found, err)
	}
	got.Label = "GitHub renamed"
	got.URL = "https://mcp-new.example.com/mcp"
	got.AuthMode = "api_key"
	got.OAuthClientProfile = "claude-code"
	got.Enabled = false
	got.UpdatedAt = now.Add(time.Hour)
	if err := s.UpdateMcpServer(ctx, got); err != nil {
		t.Fatalf("UpdateMcpServer: %v", err)
	}
	updated, found, err := s.GetMcpServer(ctx, "github")
	if err != nil || !found {
		t.Fatalf("GetMcpServer after update found=%v err=%v", found, err)
	}
	if updated.Label != "GitHub renamed" || updated.URL != "https://mcp-new.example.com/mcp" ||
		updated.AuthMode != "api_key" || updated.Enabled {
		t.Fatalf("update not persisted: %+v", updated)
	}
	if !slices.Equal(updated.PluginIDs, []string{"mcp-oauth", "web-tools"}) {
		t.Fatalf("update dropped plugin ids: %v", updated.PluginIDs)
	}
	if updated.OAuthClientProfile != "claude-code" {
		t.Fatalf("update did not persist oauth client profile: %+v", updated)
	}
	// An insert without a name stores the persisted default, and a blank update resets to it
	if err := s.InsertMcpServer(ctx, McpServerRow{ID: "plain", Label: "Plain", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatalf("InsertMcpServer plain: %v", err)
	}
	plain, found, err := s.GetMcpServer(ctx, "plain")
	if err != nil || !found || plain.OAuthClientProfile != "default" {
		t.Fatalf("plain oauth client profile = %+v found=%v err=%v, want persisted default", plain, found, err)
	}
	updated.OAuthClientProfile = "   "
	if err := s.UpdateMcpServer(ctx, updated); err != nil {
		t.Fatalf("UpdateMcpServer blank name: %v", err)
	}
	reset, found, err := s.GetMcpServer(ctx, "github")
	if err != nil || !found || reset.OAuthClientProfile != "default" {
		t.Fatalf("blank update oauth client profile = %+v found=%v err=%v, want persisted default", reset, found, err)
	}
}

func TestDeleteMcpServerClearsTracesButKeepsUsageEvent(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	now := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)

	if err := s.InsertMcpServer(ctx, McpServerRow{
		ID: "github", Label: "GitHub", URL: "https://mcp.example.com/mcp",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertMcpServer: %v", err)
	}
	if err := s.InsertPlatform(ctx, PlatformRow{
		RouteAddress: "model-keep", Label: "Model", BaseURL: "https://model.example.com/v1",
		Models: "[]", Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform model: %v", err)
	}
	if err := s.UpsertProvider(ctx, ProviderRow{
		ID: "acct-1", Platform: "github", Alias: "a", Enabled: true,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	for _, secretID := range []string{
		"key:provider:acct-1:key", "session:provider:acct-1", "account:acct-1:oauth",
	} {
		if err := s.UpsertSecret(ctx, secretID, "key", `{"apiKey":"x"}`); err != nil {
			t.Fatalf("UpsertSecret %s: %v", secretID, err)
		}
	}
	if err := s.SetCooldown(ctx, CooldownRow{
		ProviderID: "acct-1", UntilMs: now.Add(time.Hour).UnixMilli(), Reason: "x",
	}); err != nil {
		t.Fatalf("SetCooldown: %v", err)
	}
	if err := s.UpsertResponseSession(ctx, ResponseSessionRow{
		ResponseID: "resp-1", PlatformID: "github", AccountID: "acct-1",
		Dialect: "mcp", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertResponseSession: %v", err)
	}
	if _, err := s.db.ExecContext(ctx,
		"INSERT INTO session_map (upstream, client_session_id, session_id, created_at) VALUES (?, ?, ?, ?)",
		"github", "client-1", "sess-1", now.UnixMilli()); err != nil {
		t.Fatalf("insert session_map: %v", err)
	}
	if err := s.SetPlatformPolicy(ctx, "github", "single"); err != nil {
		t.Fatalf("SetPlatformPolicy: %v", err)
	}
	if err := s.UpsertOverrides(ctx, "github", []OverrideRow{
		{PlatformID: "github", ModelID: "m1", Data: `{}`},
	}); err != nil {
		t.Fatalf("UpsertOverrides: %v", err)
	}
	if err := s.SetPin(ctx, "github", "acct-1"); err != nil {
		t.Fatalf("SetPin: %v", err)
	}
	for id, data := range map[string]string{
		"catalog:github": `{}`,
		"github":         `{}`,
		"quota:acct-1":   `{}`,
		"acct-1:probe":   `{}`,
		"login:abc":      `{"accountId":"acct-1","upstreamId":"github"}`,
		"other-cache":    `{}`,
	} {
		if err := s.SetCache(ctx, id, data); err != nil {
			t.Fatalf("SetCache %s: %v", id, err)
		}
	}
	if err := s.RecordUsage(ctx, UsageRow{
		ProviderID: "acct-1", Model: "m", Input: 1, Output: 1, At: now,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}

	// Deleting a model platform must be refused by the MCP-only delete path.
	if deleted, err := s.DeleteMcpServer(ctx, "model-keep"); err != nil || deleted {
		t.Fatalf("DeleteMcpServer on model row deleted=%v err=%v", deleted, err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "model-keep"); err != nil || !found {
		t.Fatalf("model platform was touched: found=%v err=%v", found, err)
	}

	deleted, err := s.DeleteMcpServer(ctx, "github")
	if err != nil || !deleted {
		t.Fatalf("DeleteMcpServer deleted=%v err=%v", deleted, err)
	}

	if _, found, err := s.GetMcpServer(ctx, "github"); err != nil || found {
		t.Fatalf("mcp row still present: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetPlatformFull(ctx, "github"); err != nil || found {
		t.Fatalf("platform row still present: found=%v err=%v", found, err)
	}
	if _, found, err := s.GetProvider(ctx, "acct-1"); err != nil || found {
		t.Fatalf("provider row still present: found=%v err=%v", found, err)
	}
	for _, prefix := range []string{"key:provider:acct-1", "session:provider:acct-1", "account:acct-1"} {
		secrets, err := s.ListSecrets(ctx, prefix)
		if err != nil {
			t.Fatalf("ListSecrets %s: %v", prefix, err)
		}
		if len(secrets) != 0 {
			t.Fatalf("secret prefix %s survived delete: %+v", prefix, secrets)
		}
	}
	if cds, err := s.ListCooldowns(ctx); err != nil || len(cds) != 0 {
		t.Fatalf("cooldown survived delete: %+v err=%v", cds, err)
	}
	if _, found, err := s.GetResponseSession(ctx, "resp-1"); err != nil || found {
		t.Fatalf("response_session survived delete: found=%v err=%v", found, err)
	}
	sessionMaps, err := s.ListSessionMap(ctx)
	if err != nil || len(sessionMaps) != 0 {
		t.Fatalf("session_map survived delete: %+v err=%v", sessionMaps, err)
	}
	if overrides, err := s.ListOverrides(ctx, "github"); err != nil || len(overrides) != 0 {
		t.Fatalf("overrides survived delete: %+v err=%v", overrides, err)
	}
	if policy, err := s.GetPlatformPolicy(ctx, "github"); err != nil || policy != "" {
		t.Fatalf("platform policy survived delete: %q err=%v", policy, err)
	}
	if _, found, err := s.GetPin(ctx, "github"); err != nil || found {
		t.Fatalf("platform pin survived delete: found=%v err=%v", found, err)
	}
	for _, id := range []string{"catalog:github", "github", "quota:acct-1", "acct-1:probe", "login:abc"} {
		if _, found, err := s.GetCache(ctx, id); err != nil || found {
			t.Fatalf("cache %s survived delete: found=%v err=%v", id, found, err)
		}
	}
	if _, found, err := s.GetCache(ctx, "other-cache"); err != nil || !found {
		t.Fatalf("unrelated cache was removed: found=%v err=%v", found, err)
	}
	events, err := s.ListUsageEvents(ctx, "acct-1", "", 10, 0, 0)
	if err != nil || len(events) != 1 {
		t.Fatalf("usage_event must be kept: %+v err=%v", events, err)
	}
}
