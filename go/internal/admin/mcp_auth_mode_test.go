package admin

// mcp_auth_mode_test.go pins design §5.3's last paragraph through the real
// UpdateMcpServer path: flipping an MCP server's auth mode must retire the
// credentials the old mode left in the accounts, so a stale token can never
// ride along with the new mode.

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

const synthOAuthIssuerKey = "oauth:client:https://as.example" // privacy:allow

func addApiKeyMcpServer(t *testing.T, svc *service, id string) {
	t.Helper()
	if _, err := svc.AddMcpServer(context.Background(), connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: id, Label: id, Url: "https://" + id + ".example/mcp", AuthMode: "api_key",
	})); err != nil {
		t.Fatalf("AddMcpServer(%s): %v", id, err)
	}
}

func seedMcpAccount(t *testing.T, st *store.Store, ctx context.Context, accountID, platform string) {
	t.Helper()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platform, Alias: accountID, Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

// seedAccountCredentialResidue plants one account's api key, oauth session and
// oauth client registration exactly where the plugin host writes them.
func seedAccountCredentialResidue(t *testing.T, st *store.Store, ctx context.Context, accountID string) {
	t.Helper()
	if err := st.SetSecret(ctx, "key:provider:"+accountID+":key", "key", `{"apiKey":"api-key-for-`+accountID+`"}`); err != nil {
		t.Fatalf("seed key secret %s: %v", accountID, err)
	}
	if err := st.SetSecret(ctx, "session:provider:"+accountID, "session", `{"accessToken":"oauth-for-`+accountID+`"}`); err != nil {
		t.Fatalf("seed session secret %s: %v", accountID, err)
	}
	for id, data := range map[string]string{
		accountID + ":session:provider:" + accountID: `{"accessToken":"cached"}`,
		accountID + ":" + synthOAuthIssuerKey:        `{"clientId":"dcr"}`,
	} {
		if err := st.SetCache(ctx, id, data); err != nil {
			t.Fatalf("seed cache %s: %v", id, err)
		}
	}
}

func assertGone(t *testing.T, st *store.Store, ctx context.Context, accountID, what string) {
	t.Helper()
	for _, id := range []string{
		"key:provider:" + accountID + ":key",
		"session:provider:" + accountID,
		accountID + ":session:provider:" + accountID,
		accountID + ":" + synthOAuthIssuerKey,
	} {
		if _, found, err := st.GetSecret(ctx, id); err != nil {
			t.Fatalf("read secret %s: %v", id, err)
		} else if found {
			continue
		}
		if _, found, err := st.GetCache(ctx, id); err != nil {
			t.Fatalf("read cache %s: %v", id, err)
		} else if found {
			t.Fatalf("%s: %s still present after the mode switch", what, id)
		}
	}
}

func TestUpdateMcpServerToOAuthClearsApiKeys(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	addApiKeyMcpServer(t, svc, "api-mode")
	seedMcpAccount(t, st, ctx, "acct-1", "api-mode")
	seedMcpAccount(t, st, ctx, "acct-2", "api-mode")
	seedAccountCredentialResidue(t, st, ctx, "acct-1")
	seedAccountCredentialResidue(t, st, ctx, "acct-2")
	// Another platform's account must keep its credentials: the cleanup is
	// scoped to the server being switched.
	seedMcpAccount(t, st, ctx, "other-acct", "other-plat")
	seedAccountCredentialResidue(t, st, ctx, "other-acct")

	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "api-mode"),
		Id:        "api-mode", Label: "api-mode", Url: "https://api-mode.example/mcp", AuthMode: "oauth",
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer to oauth: %v", err)
	}
	if got := resp.Msg.GetServer().GetAuthMode(); got != "oauth" {
		t.Fatalf("auth mode = %q, want oauth", got)
	}
	for _, accountID := range []string{"acct-1", "acct-2"} {
		assertGone(t, st, ctx, accountID, accountID)
	}
	if _, found, err := st.GetSecret(ctx, "key:provider:other-acct:key"); err != nil || !found {
		t.Fatalf("unrelated account key = found:%v err:%v, want kept", found, err)
	}
}

func TestUpdateMcpServerToApiKeyClearsOAuthSessionsButKeepsKeys(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if _, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "oauth-mode", Label: "oauth-mode", Url: "https://oauth-mode.example/mcp", AuthMode: "oauth",
	})); err != nil {
		t.Fatalf("AddMcpServer: %v", err)
	}
	seedMcpAccount(t, st, ctx, "acct-1", "oauth-mode")
	seedAccountCredentialResidue(t, st, ctx, "acct-1")

	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "oauth-mode"),
		Id:        "oauth-mode", Label: "oauth-mode", Url: "https://oauth-mode.example/mcp", AuthMode: "api_key",
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer to api_key: %v", err)
	}
	if got := resp.Msg.GetServer().GetAuthMode(); got != "api_key" {
		t.Fatalf("auth mode = %q, want api_key", got)
	}
	// OAuth material is retired on the way out.
	for _, id := range []string{
		"session:provider:acct-1",
		"acct-1:session:provider:acct-1",
		"acct-1:" + synthOAuthIssuerKey,
	} {
		if _, found, err := st.GetSecret(ctx, id); err != nil {
			t.Fatalf("read secret %s: %v", id, err)
		} else if found {
			t.Fatalf("%s still present after switching to api_key", id)
		}
		if _, found, err := st.GetCache(ctx, id); err != nil {
			t.Fatalf("read cache %s: %v", id, err)
		} else if found {
			t.Fatalf("%s still present after switching to api_key", id)
		}
	}
	// Switching to api_key does not delete an api key the user may have typed
	// in beforehand: only the retired mode's material goes.
	if _, found, err := st.GetSecret(ctx, "key:provider:acct-1:key"); err != nil || !found {
		t.Fatalf("api key after switch = found:%v err:%v, want kept", found, err)
	}
}

func TestUpdateMcpServerWithoutAuthModeChangeKeepsCredentials(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	addApiKeyMcpServer(t, svc, "same-mode")
	seedMcpAccount(t, st, ctx, "acct-1", "same-mode")
	seedAccountCredentialResidue(t, st, ctx, "acct-1")

	if _, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "same-mode"),
		Id:        "same-mode", Label: "same-mode v2", Url: "https://same-mode.example/mcp",
		AuthMode: "api_key", TimeoutMs: 5000,
	})); err != nil {
		t.Fatalf("UpdateMcpServer same mode: %v", err)
	}
	if _, found, err := st.GetSecret(ctx, "key:provider:acct-1:key"); err != nil || !found {
		t.Fatalf("api key = found:%v err:%v, want untouched", found, err)
	}
	if _, found, err := st.GetSecret(ctx, "session:provider:acct-1"); err != nil || !found {
		t.Fatalf("oauth session = found:%v err:%v, want untouched", found, err)
	}
}

// The switch must be refused (and the mode left alone) when the store cannot
// delete the retired credentials: persisting the new mode while the old token
// survives is exactly what the cleanup exists to prevent.
func TestUpdateMcpServerRefusesAuthModeSwitchWhenDeleteFaceUnavailable(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	addApiKeyMcpServer(t, svc, "no-delete")
	seedMcpAccount(t, st, ctx, "acct-1", "no-delete")
	seedAccountCredentialResidue(t, st, ctx, "acct-1")

	// A store face without the delete methods models a wiring mistake: the
	// switch must fail instead of persisting a mode whose old token survives.
	svc.deps.Providers = stripDeleteFace{ProviderReader: st}
	_, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "no-delete"),
		Id:        "no-delete", Label: "no-delete", Url: "https://no-delete.example/mcp", AuthMode: "oauth",
	}))
	if err == nil {
		t.Fatal("auth mode switch succeeded without a way to delete the old credentials")
	}
	row, found, gerr := st.GetMcpServer(ctx, "no-delete")
	if gerr != nil || !found {
		t.Fatalf("read server = found:%v err:%v", found, gerr)
	}
	if row.AuthMode != "api_key" {
		t.Fatalf("persisted auth mode = %q, want api_key (refused switch must not persist)", row.AuthMode)
	}
	if _, found, serr := st.GetSecret(ctx, "key:provider:acct-1:key"); serr != nil || !found {
		t.Fatalf("api key = found:%v err:%v, want untouched", found, serr)
	}
}

// stripDeleteFace hides the credential-delete methods from the mcpStore face.
type stripDeleteFace struct {
	ProviderReader
}

func (s stripDeleteFace) ListProviders(ctx context.Context) ([]store.ProviderRow, error) {
	return s.ProviderReader.ListProviders(ctx)
}
