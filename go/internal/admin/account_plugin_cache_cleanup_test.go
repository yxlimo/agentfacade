package admin

// pluginStore.Set mirrors secret-shaped plugin credentials into account-scoped
// cache rows (`<account>:<key>`) and pluginStore.Get falls back to that copy
// after the secrets row is gone. LogoutAccount/DeleteAccount must clear the
// whole account cache namespace or a retired plugin session (the MCP OAuth
// access token) comes back to life.

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func openHealthTestStore(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st, ctx
}

func seedSnapPlatform(t *testing.T, st *store.Store, ctx context.Context, platID, kind, baseURL string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: baseURL, Kind: kind, Models: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platID, err)
	}
}

func addSnapAccount(t *testing.T, st *store.Store, ctx context.Context, accountID, platID string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platID, Alias: accountID, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func seedPluginAccountState(t *testing.T, st *store.Store, ctx context.Context, accountID string) {
	t.Helper()
	session := fmt.Sprintf(`{"accessToken":"tok-test-%s","expiresAtMs":%d}`, accountID, time.Now().Add(time.Hour).UnixMilli())
	if err := st.SetSecret(ctx, "session:provider:"+accountID, "session", session); err != nil {
		t.Fatalf("seed session secret %s: %v", accountID, err)
	}
	if err := st.SetSecret(ctx, "key:provider:"+accountID+":key", "key", `{"apiKey":"key-`+accountID+`"}`); err != nil {
		t.Fatalf("seed key secret %s: %v", accountID, err)
	}
	for id, data := range map[string]string{
		accountID + ":session:provider:" + accountID:      session,
		accountID + ":oauth:client:https://as.example":    `{"clientId":"dcr-` + accountID + `"}`,
		accountID + ":key:provider:" + accountID + ":key": `{"apiKey":"key-` + accountID + `"}`,
		accountID + ":salt:device":                        `{"salt":"salt-` + accountID + `"}`,
	} {
		if err := st.SetCache(ctx, id, data); err != nil {
			t.Fatalf("seed cache %s: %v", id, err)
		}
	}
	for _, key := range []string{"session:provider:" + accountID, "members"} {
		if _, err := st.SetPluginStore(ctx, "plug", accountID, key, json.RawMessage(`{"seeded":true}`), nil); err != nil {
			t.Fatalf("seed plugin_store %s: %v", key, err)
		}
	}
}

func assertPluginAccountStateCleared(t *testing.T, st *store.Store, ctx context.Context, accountID string) {
	t.Helper()
	for _, id := range []string{
		"session:provider:" + accountID,
		"key:provider:" + accountID + ":key",
		accountID + ":session:provider:" + accountID,
		accountID + ":oauth:client:https://as.example",
		accountID + ":key:provider:" + accountID + ":key",
		accountID + ":salt:device",
	} {
		if _, found, err := st.GetSecret(ctx, id); err != nil {
			t.Fatalf("GetSecret(%s): %v", id, err)
		} else if found {
			t.Fatalf("secret %s survived cleanup for %s", id, accountID)
		}
		if _, found, err := st.GetCache(ctx, id); err != nil {
			t.Fatalf("GetCache(%s): %v", id, err)
		} else if found {
			t.Fatalf("cache %s survived cleanup for %s", id, accountID)
		}
	}
	rows, err := st.ListCacheByPrefix(ctx, accountID+":")
	if err != nil {
		t.Fatalf("ListCacheByPrefix(%s:): %v", accountID, err)
	}
	if len(rows) != 0 {
		t.Fatalf("account-scoped cache rows for %s survived: %+v", accountID, rows)
	}
	keys, err := st.ListPluginStore(ctx, "plug", accountID, "")
	if err != nil {
		t.Fatalf("ListPluginStore(%s): %v", accountID, err)
	}
	if len(keys) != 0 {
		t.Fatalf("plugin_store rows for %s survived cleanup: %v", accountID, keys)
	}
}

func assertPluginAccountStateKept(t *testing.T, st *store.Store, ctx context.Context, accountID string) {
	t.Helper()
	if _, found, err := st.GetSecret(ctx, "session:provider:"+accountID); err != nil || !found {
		t.Fatalf("session secret for untouched %s = found:%v err:%v", accountID, found, err)
	}
	for _, id := range []string{
		accountID + ":session:provider:" + accountID,
		accountID + ":oauth:client:https://as.example",
		accountID + ":salt:device",
	} {
		if _, found, err := st.GetCache(ctx, id); err != nil || !found {
			t.Fatalf("cache %s for untouched account = found:%v err:%v", id, found, err)
		}
	}
	if _, ok, err := st.GetPluginStore(ctx, "plug", accountID, "members"); err != nil || !ok {
		t.Fatalf("plugin_store row for untouched account = ok:%v err:%v", accountID, err)
	}
}

func TestLogoutDeleteClearAccountScopedPluginCache(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "plug", "qoder", "https://plug.example/v1")
	for _, id := range []string{"acct-1", "acct-2", "acct-10"} {
		addSnapAccount(t, st, ctx, id, "plug")
		seedPluginAccountState(t, st, ctx, id)
		if err := st.RecordUsage(ctx, store.UsageRow{
			ProviderID: id, Model: "m", Input: 1, Output: 1, At: time.Now(),
		}); err != nil {
			t.Fatalf("record usage %s: %v", id, err)
		}
	}
	// Platform-scoped and unrelated cache rows must survive an account delete
	if err := st.SetCache(ctx, "catalog:plug", `{"items":["m"]}`); err != nil {
		t.Fatalf("seed catalog cache: %v", err)
	}
	if _, err := st.SetPluginStore(ctx, "plug", "", "shared", json.RawMessage(`"keep"`), nil); err != nil {
		t.Fatalf("seed plugin-level plugin_store row: %v", err)
	}
	svc := NewService(Server{Providers: st})

	if _, err := svc.LogoutAccount(ctx, connect.NewRequest(&adminv1.LogoutAccountRequest{AccountId: "acct-1"})); err != nil {
		t.Fatalf("LogoutAccount(acct-1): %v", err)
	}
	assertPluginAccountStateCleared(t, st, ctx, "acct-1")
	assertPluginAccountStateKept(t, st, ctx, "acct-10")
	assertPluginAccountStateKept(t, st, ctx, "acct-2")
	if _, found, err := st.GetCache(ctx, "catalog:plug"); err != nil || !found {
		t.Fatalf("platform-scoped cache after logout = found:%v err:%v", found, err)
	}
	if events, err := st.ListUsageEvents(ctx, "acct-1", "", 10, 0, 0); err != nil || len(events) != 1 {
		t.Fatalf("usage_event for logged-out acct-1 must stay: %+v err=%v", events, err)
	}

	if _, err := svc.DeleteAccount(ctx, connect.NewRequest(&adminv1.DeleteAccountRequest{Id: "acct-2"})); err != nil {
		t.Fatalf("DeleteAccount(acct-2): %v", err)
	}
	assertPluginAccountStateCleared(t, st, ctx, "acct-2")
	if _, found, err := st.GetProvider(ctx, "acct-2"); err != nil || found {
		t.Fatalf("acct-2 provider row = found:%v err:%v", found, err)
	}
	assertPluginAccountStateKept(t, st, ctx, "acct-10")
	if events, err := st.ListUsageEvents(ctx, "acct-2", "", 10, 0, 0); err != nil || len(events) != 1 {
		t.Fatalf("usage_event for deleted acct-2 must stay: %+v err=%v", events, err)
	}
	if _, found, err := st.GetCache(ctx, "catalog:plug"); err != nil || !found {
		t.Fatalf("platform-scoped cache after delete = found:%v err=%v", found, err)
	}
	if got, ok, err := st.GetPluginStore(ctx, "plug", "", "shared"); err != nil || !ok || got != `"keep"` {
		t.Fatalf("plugin-level plugin_store row after logout+delete = %q ok=%v err=%v, want kept", got, ok, err)
	}
}
