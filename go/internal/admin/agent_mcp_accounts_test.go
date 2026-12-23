package admin

import (
	"context"
	"fmt"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func TestAgentMCPAccountToolsReadAndCreateAccounts(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "scys-mcp", Label: "生财有术", BaseURL: "https://mcp.scys.com/shengcai-web/mcp",
		Kind: "mcp", Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-1", Platform: "scys-mcp", Kind: "mcp", Alias: "main", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	expires := now.Add(time.Hour).UnixMilli()
	if err := st.UpsertSecret(ctx, "session:provider:acct-1", "session", fmt.Sprintf(`{"accessToken":"fake","expiresAtMs":%d}`, expires)); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("seed session: %v", err)
	}
	host := newSynthHost(t, []synthPluginSpec{{
		ID: "mcp-oauth", Kind: "mcp", Label: "MCP OAuth", Login: "browser",
		AllowedHosts: []string{"*"},
		Body:         "export const loginFlow = { method: \"browser\", begin() { return {}; }, poll() { return {}; }, commit() { return {}; } };\n",
	}}, pluginrt.HostOptions{})
	svc := NewService(Server{Providers: st, Plugins: host})

	accounts, err := svc.AgentListMcpAccounts(ctx, "scys-mcp")
	if err != nil {
		t.Fatalf("AgentListMcpAccounts: %v", err)
	}
	if len(accounts) != 1 || accounts[0].ID != "acct-1" || accounts[0].CredentialStatus != "usable" {
		t.Fatalf("accounts = %+v", accounts)
	}
	created, err := svc.AgentAddMcpAccount(ctx, "scys-mcp", "work")
	if err != nil {
		t.Fatalf("AgentAddMcpAccount: %v", err)
	}
	if created.ID == "" || created.Platform != "scys-mcp" || created.Alias != "work" || created.CredentialStatus != "missing" {
		t.Fatalf("created = %+v", created)
	}
	accounts, err = svc.AgentListMcpAccounts(ctx, "scys-mcp")
	if err != nil {
		t.Fatalf("AgentListMcpAccounts after add: %v", err)
	}
	if len(accounts) != 2 {
		t.Fatalf("accounts after add = %+v", accounts)
	}
}
