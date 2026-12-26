package admin

import (
	"context"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// TestListUpstreamsFillsPluginLoginCredentialQuotaAndState pins the platform
// page view for a platform whose login is a plugin loginFlow and whose inference
// credential is an api_key: the account view must carry the plugin login
// session credential, the account/platform quota snapshot and the derived
// platform state instead of the zero values the panel rendered.
func TestListUpstreamsFillsPluginLoginCredentialQuotaAndState(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	host := newSynthHost(t, []synthPluginSpec{{
		ID: "synth-login", Kind: "synthlogin", Label: "Synth Login", Login: "device",
		Quota: &pluginrt.QuotaManifest{
			ID:       "synth-console",
			BaseURLs: []string{"https://synth-infer.example/v1"},
			Label:    "Synth Console",
		},
		Body: synthQuotaBody,
	}}, pluginrt.HostOptions{})
	now := time.Now()

	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "synth-plat", Label: "Synth Login",
		BaseURL: "https://synth-infer.example/v1",
		Kind:    "responses", Models: "[]",
		PluginIDs: []string{"synth-login"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "og1", Platform: "synth-plat", Kind: "responses",
		Alias: "Synth Login", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:og1:key", "key", `{"apiKey":"fake-og-key"}`); err != nil { // privacy:allow — 编造的样例
		t.Fatalf("seed key secret: %v", err)
	}
	expires := now.Add(24 * time.Hour).UnixMilli()
	sessionRaw := fmt.Sprintf(`{"accessToken":"fake-og-access","expiresAtMs":%d,"generation":1}`, expires) // privacy:allow — 编造的样例
	if err := st.UpsertSecret(ctx, "session:provider:og1", "session", sessionRaw); err != nil {
		t.Fatalf("seed session secret: %v", err)
	}
	if err := st.SetCache(ctx, "quota:og1", `{"state":"ok","balance":{"available":120,"total":200,"used":80,"unit":"credits"}}`); err != nil {
		t.Fatalf("seed quota cache: %v", err)
	}

	svc := NewService(Server{Providers: st, Plugins: host})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	var up *adminv1.Upstream
	for _, item := range resp.Msg.GetUpstreams() {
		if item.GetId() == "synth-plat" {
			up = item
			break
		}
	}
	if up == nil {
		t.Fatal("ListUpstreams did not return synth-plat")
	}
	if up.GetState() != adminv1.UpstreamState_UPSTREAM_STATE_READY {
		t.Fatalf("upstream state = %v, want READY", up.GetState())
	}
	if up.GetQuotaPluginId() != "synth-console" || up.GetQuotaPluginLabel() != "Synth Console" {
		t.Fatalf("quota plugin = %q/%q, want synth-console/Synth Console", up.GetQuotaPluginId(), up.GetQuotaPluginLabel())
	}
	if up.GetQuota().GetBalance().GetAvailable() != 120 {
		t.Fatalf("platform quota available = %v, want 120", up.GetQuota().GetBalance().GetAvailable())
	}
	if len(up.GetAccounts()) != 1 {
		t.Fatalf("accounts = %d, want 1", len(up.GetAccounts()))
	}
	acc := up.GetAccounts()[0]
	if acc.GetStatus() != "usable" {
		t.Fatalf("account status = %q, want usable", acc.GetStatus())
	}
	if acc.GetCredentialCount() != 2 {
		t.Fatalf("account credential_count = %d, want 2 (api key + plugin login session)", acc.GetCredentialCount())
	}
	if acc.GetDetail() != "" {
		t.Fatalf("account detail = %q, want empty", acc.GetDetail())
	}
	if acc.GetQuota().GetBalance().GetAvailable() != 120 {
		t.Fatalf("account quota available = %v, want 120", acc.GetQuota().GetBalance().GetAvailable())
	}

	credsResp, err := svc.ListCredentials(ctx, connect.NewRequest(&adminv1.ListCredentialsRequest{AccountId: "og1"}))
	if err != nil {
		t.Fatalf("ListCredentials: %v", err)
	}
	creds := map[string]*adminv1.Credential{}
	for _, c := range credsResp.Msg.GetCredentials() {
		creds[c.GetId()] = c
	}
	keyCred := creds["key:provider:og1:key"]
	sessionCred := creds["session:provider:og1"]
	if keyCred == nil {
		t.Fatalf("credentials missing inference key: %+v", creds)
	}
	if sessionCred == nil {
		t.Fatalf("credentials missing plugin login session (want session:provider:og1): %+v", creds)
	}
	if sessionCred.GetKind() != "session" || sessionCred.GetStatus() != "usable" || sessionCred.GetLabel() != "登录会话" {
		t.Fatalf("plugin login session credential = %+v, want kind=session status=usable label=登录会话", sessionCred)
	}

	accountsResp, err := svc.ListAccounts(ctx, connect.NewRequest(&adminv1.ListAccountsRequest{}))
	if err != nil {
		t.Fatalf("ListAccounts: %v", err)
	}
	for _, account := range accountsResp.Msg.GetAccounts() {
		if account.GetId() == "og1" {
			if account.GetQuota().GetBalance().GetAvailable() != 120 {
				t.Fatalf("ListAccounts quota available = %v, want 120", account.GetQuota().GetBalance().GetAvailable())
			}
			return
		}
	}
	t.Fatal("ListAccounts did not return og1")
}
