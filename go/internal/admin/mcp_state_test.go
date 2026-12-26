package admin

// mcp_state_test.go pins two judgments the panel renders:
//   - an OAuth session whose access token expired but whose refresh token remains is usable, because the proxy recovers it by refreshing
//   - ListMcpServers carries the same UpstreamState vocabulary as ListUpstreams, computed from the server's own accounts

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func seedMcpStateServer(t *testing.T, st *store.Store, ctx context.Context, id, authMode string, enabled bool) {
	t.Helper()
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: id, Label: id, URL: "https://mcp.example.com/mcp", AuthMode: authMode, Enabled: enabled,
	}); err != nil {
		t.Fatalf("insert mcp server %s: %v", id, err)
	}
}

func seedMcpStateAccount(t *testing.T, st *store.Store, ctx context.Context, serverID, accountID string, enabled bool) {
	t.Helper()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: serverID, Alias: accountID, Enabled: enabled, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert account %s: %v", accountID, err)
	}
}

func seedSessionSecret(t *testing.T, st *store.Store, ctx context.Context, accountID string, expiresAtMs int64, refreshToken string) {
	t.Helper()
	data := map[string]any{
		"accessToken":   "access-test-value", // privacy:allow — synthetic test token
		"tokenType":     "Bearer",
		"expiresAtMs":   expiresAtMs,
		"issuer":        "https://as.example/auth",
		"clientId":      "core-test-client",
		"tokenEndpoint": "https://as.example/token",
		"resource":      "https://mcp.example.com/mcp",
	}
	if refreshToken != "" {
		data["refreshToken"] = refreshToken // privacy:allow — synthetic test token
	}
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := st.UpsertSecret(ctx, sessionSecretID(accountID), "session", string(raw)); err != nil {
		t.Fatalf("seed session secret: %v", err)
	}
}

func TestReadSlotExpiredAccessTokenWithRefreshTokenIsUsable(t *testing.T) {
	_, st := seedModelsURLService(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	cases := []struct {
		name       string
		accountID  string
		expiresAt  int64
		refresh    string
		wantStatus string
	}{
		{"expired with refresh token", "acct-exp-refresh", now - int64(time.Hour/time.Millisecond), "refresh-test-value", statusUsable}, // privacy:allow — synthetic test token
		{"expired without refresh token", "acct-exp-bare", now - int64(time.Hour/time.Millisecond), "", statusExpired},
		{"unexpired with refresh token", "acct-fresh-refresh", now + int64(time.Hour/time.Millisecond), "refresh-test-value", statusUsable}, // privacy:allow — synthetic test token
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			seedSessionSecret(t, st, ctx, tc.accountID, tc.expiresAt, tc.refresh)
			row := store.ProviderRow{ID: tc.accountID, Platform: "scys-mcp"}
			v, err := readSlot(ctx, st, row, credentialSlot{
				ID: sessionSecretID(tc.accountID), Form: "session", Label: "登录会话", Inference: true,
			})
			if err != nil {
				t.Fatalf("readSlot: %v", err)
			}
			if v.Status != tc.wantStatus {
				t.Fatalf("status = %q, want %q", v.Status, tc.wantStatus)
			}
		})
	}
}

func TestListAccountsExpiredSessionWithRefreshTokenReportsUsable(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	past := time.Now().Add(-time.Hour).UnixMilli()

	seedMcpStateServer(t, st, ctx, "scys-mcp", "oauth", true)
	seedMcpStateAccount(t, st, ctx, "scys-mcp", "15", true)
	seedSessionSecret(t, st, ctx, "15", past, "refresh-test-value") // privacy:allow — synthetic test token

	seedMcpStateServer(t, st, ctx, "bare-mcp", "oauth", true)
	seedMcpStateAccount(t, st, ctx, "bare-mcp", "16", true)
	seedSessionSecret(t, st, ctx, "16", past, "")

	resp, err := svc.ListAccounts(ctx, connect.NewRequest(&adminv1.ListAccountsRequest{}))
	if err != nil {
		t.Fatalf("ListAccounts: %v", err)
	}
	byID := map[string]*adminv1.Account{}
	for _, acc := range resp.Msg.GetAccounts() {
		byID[acc.GetId()] = acc
	}
	if got := byID["15"].GetStatus(); got != statusUsable {
		t.Fatalf("account 15 status = %q, want usable (expired access token with refresh token)", got)
	}
	if got := byID["15"].GetDetail(); got != "" {
		t.Fatalf("account 15 detail = %q, want empty for a usable session", got)
	}
	if got := byID["16"].GetStatus(); got != statusExpired {
		t.Fatalf("account 16 status = %q, want expired (no refresh token)", got)
	}
}

func TestListMcpServersState(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	now := time.Now()
	past := now.Add(-time.Hour).UnixMilli()
	future := now.Add(time.Hour).UnixMilli()

	seedMcpStateServer(t, st, ctx, "off-srv", "oauth", false)
	seedMcpStateAccount(t, st, ctx, "off-srv", "acct-off-srv", true)
	seedSessionSecret(t, st, ctx, "acct-off-srv", future, "refresh-test-value") // privacy:allow — synthetic test token

	seedMcpStateServer(t, st, ctx, "empty-srv", "oauth", true)

	seedMcpStateServer(t, st, ctx, "ready-srv", "oauth", true)
	seedMcpStateAccount(t, st, ctx, "ready-srv", "acct-ready", true)
	seedSessionSecret(t, st, ctx, "acct-ready", past, "refresh-test-value") // privacy:allow — synthetic test token

	seedMcpStateServer(t, st, ctx, "acct-off", "oauth", true)
	seedMcpStateAccount(t, st, ctx, "acct-off", "acct-disabled", false)
	seedSessionSecret(t, st, ctx, "acct-disabled", future, "refresh-test-value") // privacy:allow — synthetic test token

	seedMcpStateServer(t, st, ctx, "cred-exp", "oauth", true)
	seedMcpStateAccount(t, st, ctx, "cred-exp", "acct-expired", true)
	seedSessionSecret(t, st, ctx, "acct-expired", past, "")

	resp, err := svc.ListMcpServers(ctx, connect.NewRequest(&adminv1.ListMcpServersRequest{}))
	if err != nil {
		t.Fatalf("ListMcpServers: %v", err)
	}
	states := map[string]adminv1.UpstreamState{}
	for _, srv := range resp.Msg.GetServers() {
		states[srv.GetId()] = srv.GetState()
	}
	want := map[string]adminv1.UpstreamState{
		"off-srv":   adminv1.UpstreamState_UPSTREAM_STATE_DISABLED,
		"empty-srv": adminv1.UpstreamState_UPSTREAM_STATE_NO_CREDENTIAL,
		"ready-srv": adminv1.UpstreamState_UPSTREAM_STATE_READY,
		"acct-off":  adminv1.UpstreamState_UPSTREAM_STATE_DISABLED,
		"cred-exp":  adminv1.UpstreamState_UPSTREAM_STATE_CREDENTIAL_EXPIRED,
	}
	for id, ws := range want {
		if states[id] != ws {
			t.Fatalf("server %s state = %v, want %v (all states: %v)", id, states[id], ws, states)
		}
	}

}

func TestAddUpdateMcpServerReturnState(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	addResp, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "fresh-srv", Label: "Fresh", Url: "https://fresh.example.com/mcp", AuthMode: "oauth",
	}))
	if err != nil {
		t.Fatalf("AddMcpServer: %v", err)
	}
	if got := addResp.Msg.GetServer().GetState(); got != adminv1.UpstreamState_UPSTREAM_STATE_NO_CREDENTIAL {
		t.Fatalf("added server state = %v, want NO_CREDENTIAL", got)
	}

	disabled := false
	updResp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "fresh-srv"),
		Id:        "fresh-srv", Label: "Fresh", Url: "https://fresh.example.com/mcp", AuthMode: "oauth", Enabled: &disabled,
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer: %v", err)
	}
	if got := updResp.Msg.GetServer().GetState(); got != adminv1.UpstreamState_UPSTREAM_STATE_DISABLED {
		t.Fatalf("updated server state = %v, want DISABLED", got)
	}
}
