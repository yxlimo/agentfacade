package admin

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// plugin_lifecycles_test.go — host-side lifecycle hook wiring exercised
// through a real pluginrt host and a synthetic plugin (no real upstream).

const synthLifecycleBody = `
function pinfo() {
  try { return host?.platform?.() ?? null; } catch { return null; }
}
export const startup = {
  async ensure(accountRef) {
    await host.store.account.set("observed:ensure:" + accountRef.accountId, {
      accountId: accountRef.accountId, id: accountRef.id, platform: pinfo()
    });
    const mode = await host.config.get("SYNTH_ENSURE_MODE");
    if (mode === "fail") throw new Error("ensure boom");
    return "present";
  },
  async describe(accountRef) {
    await host.store.account.set("observed:describe:" + accountRef.accountId, { accountId: accountRef.accountId, id: accountRef.id });
    const mode = await host.config.get("SYNTH_DESCRIBE_MODE");
    if (mode === "fail") throw new Error("describe boom");
    return "expires in 30 min";
  },
  async afterLogin(accountRef) {
    await host.store.account.set("observed:afterLogin:" + accountRef.accountId, {
      accountId: accountRef.accountId, id: accountRef.id, platform: pinfo()
    });
  },
};
export async function catalogRefresh(accountRef, opts) {
  const acct = accountRef && typeof accountRef.accountId === "string" ? accountRef.accountId : "";
  await host.store.account.set("observed:refresh:" + acct, {
    accountId: acct, id: accountRef && accountRef.id,
    force: !!(opts && opts.force === true), platform: pinfo()
  });
  const failAccount = await host.config.get("SYNTH_REFRESH_FAIL");
  if (failAccount && failAccount === acct) throw new Error("refresh boom");
  const failAll = await host.config.get("SYNTH_REFRESH_FAIL_ALL");
  if (failAll === "true") throw new Error("refresh all boom");
  if (!acct) {
    return [{ id: "static-model", displayName: "Static", maxOutputTokens: 4096, reasoning: false, credits: 0.5 }];
  }
  return [
    { id: "remote-model-" + acct, displayName: "Remote " + acct, contextWindow: 128000, maxOutputTokens: 65536, reasoning: true, toolCall: true, credits: 1.5 },
    { id: "shared-model", displayName: "Shared", maxOutputTokens: 16384, reasoning: false, credits: 0.25 }
  ];
}
export async function models(accountRef) {
  const acct = accountRef && typeof accountRef.accountId === "string" ? accountRef.accountId : "";
  await host.store.account.set("observed:models:" + acct, { accountId: acct });
  return [{ id: "stale-from-models", displayName: "Stale" }];
}
export const loginFlow = {
  method: "password",
  async begin(hostArg, ctx) {
    return { method: "device", authorizationUrl: "https://verify.example/device",
      userCode: "SYNTH-CODE", expiresAtMs: host.now() + 300000, message: "等待授权",
      state: { ticket: "synth-ticket" } };
  },
  async poll(hostArg, ctx) {
    const mode = await host.config.get("SYNTH_POLL_MODE");
    if (mode === "fail") throw new Error("poll boom");
    return { state: "approved", session: { accessToken: "synth-access-token" } };
  },
  async commit(hostArg, ctx, session) {
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, session, "session");
    return id;
  },
  async submit(hostArg, ctx, input) {
    return { accessToken: "pw-token", username: input.username };
  },
  async exchangeCode(hostArg, ctx, code) {
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, { accessToken: "code:" + code }, "session");
    return { ok: true, message: "凭据已更新。", credentialId: id };
  },
  async importToken(hostArg, ctx, token) {
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, { accessToken: token }, "session");
    return { ok: true, message: "凭据已导入。", credentialId: id };
  },
};
`

const synthLifecycleNoHookBody = `
export const startup = {
  async ensure(accountRef) {
    await host.store.account.set("observed:ensure:" + accountRef.accountId, true);
    return "present";
  },
};
export const loginFlow = {
  method: "password",
  async begin(hostArg, ctx) {
    return { method: "device", authorizationUrl: "https://verify.example/device",
      userCode: "SYNTH-CODE", expiresAtMs: host.now() + 300000, message: "等待授权",
      state: { ticket: "synth-ticket" } };
  },
  async submit(hostArg, ctx, input) { return { accessToken: "pw-token" }; },
  async commit(hostArg, ctx, submitted) { return "session:provider:" + ctx.accountId; },
};
`

type lifecycleModes struct {
	mu              sync.Mutex
	ensureFail      bool
	describeFail    bool
	afterLoginFail  bool
	pollFail        bool
	refreshFail     string
	refreshFailAll  bool
	refreshUnhooked bool
}

func (m *lifecycleModes) configGet(_ context.Context, _ string, key string) (json.RawMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	val := func(cond bool) json.RawMessage {
		if cond {
			return json.RawMessage(`"fail"`)
		}
		return json.RawMessage(`"ok"`)
	}
	switch key {
	case "SYNTH_ENSURE_MODE":
		return val(m.ensureFail), nil
	case "SYNTH_DESCRIBE_MODE":
		return val(m.describeFail), nil
	case "SYNTH_AFTERLOGIN_MODE":
		return val(m.afterLoginFail), nil
	case "SYNTH_POLL_MODE":
		return val(m.pollFail), nil
	case "SYNTH_REFRESH_FAIL":
		b, _ := json.Marshal(m.refreshFail)
		return b, nil
	case "SYNTH_REFRESH_FAIL_ALL":
		if m.refreshFailAll {
			return json.RawMessage(`"true"`), nil
		}
		return json.RawMessage(`"false"`), nil
	default:
		return nil, nil
	}
}

func (m *lifecycleModes) setFail(which string, on bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	switch which {
	case "ensure":
		m.ensureFail = on
	case "describe":
		m.describeFail = on
	case "afterLogin":
		m.afterLoginFail = on
	case "poll":
		m.pollFail = on
	case "refreshAll":
		m.refreshFailAll = on
	}
}

type lifecycleObserved struct {
	AccountID string                 `json:"accountId"`
	ID        string                 `json:"id"`
	Platform  *observedLoginPlatform `json:"platform"`
	Force     bool                   `json:"force"`
}

func lifecycleObservedHook(t *testing.T, hostStore *loginFlowMemStore, hook, accountID string) *lifecycleObserved {
	t.Helper()
	raw := hostStore.get(accountID, "observed:"+hook+":"+accountID)
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var got lifecycleObserved
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal observed:%s:%s (%s): %v", hook, accountID, raw, err)
	}
	return &got
}

func seedLifecyclePlatform(t *testing.T, st *store.Store, ctx context.Context, platformID, kind, accountID string, enabled bool) {
	t.Helper()
	now := time.Now()
	if _, found, err := st.GetPlatformFull(ctx, platformID); err != nil {
		t.Fatalf("get platform %s: %v", platformID, err)
	} else if !found {
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: platformID, Label: "Synth Lifecycle " + platformID,
			BaseURL: "https://synth-lc.example", Kind: kind,
			PluginID: "synth-lifecycle", PluginIDs: []string{"synth-lifecycle"},
			Enabled: enabled, Models: "[]", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("insert platform %s: %v", platformID, err)
		}
	}
	if accountID != "" {
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: accountID, Platform: platformID, Enabled: true, Weight: 1,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("upsert provider %s: %v", accountID, err)
		}
	}
}

func lifecycleFixture(t *testing.T, body string) (*store.Store, context.Context, *pluginrt.Host, *loginFlowMemStore, *service, *lifecycleModes) {
	t.Helper()
	st, ctx := openHealthTestStore(t)
	hostStore := newLoginFlowMemStore()
	modes := &lifecycleModes{}
	host := newSynthHost(t, []synthPluginSpec{{
		ID:             "synth-lifecycle",
		Kind:           "synthlc",
		Label:          "Synth Lifecycle",
		Login:          "password",
		DefaultBaseURL: "https://synth-lc.example",
		AllowedHosts:   []string{"synth-lc.example"},
		Body:           body,
		ConfigFields: []pluginrt.ConfigFieldManifest{
			{Key: "SYNTH_ENSURE_MODE", Label: "Ensure Mode", Type: "string"},
			{Key: "SYNTH_DESCRIBE_MODE", Label: "Describe Mode", Type: "string"},
			{Key: "SYNTH_AFTERLOGIN_MODE", Label: "AfterLogin Mode", Type: "string"},
			{Key: "SYNTH_POLL_MODE", Label: "Poll Mode", Type: "string"},
			{Key: "SYNTH_REFRESH_FAIL", Label: "Refresh Fail", Type: "string"},
			{Key: "SYNTH_REFRESH_FAIL_ALL", Label: "Refresh Fail All", Type: "string"},
		},
	}}, pluginrt.HostOptions{Store: hostStore, ConfigGet: modes.configGet})
	svc := NewService(Server{Providers: st, Plugins: host})
	return st, ctx, host, hostStore, svc, modes
}

func catalogIDsOf(t *testing.T, svc *service, ctx context.Context, plat store.PlatformRow, acct store.ProviderRow) []string {
	t.Helper()
	models, err := svc.effectivePlatformCatalog(ctx, nil, plat, []store.ProviderRow{acct})
	if err != nil {
		t.Fatalf("effectivePlatformCatalog: %v", err)
	}
	return catalogModelIDs(models)
}

func TestPluginStartupBindsPlatformAndHostRefreshFillsCatalog(t *testing.T) {
	st, ctx, _, hostStore, svc, _ := lifecycleFixture(t, synthLifecycleBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-acct-1", true)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-acct-off", true)
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "lc-acct-off", Platform: "synth-lc", Enabled: false, Weight: 1,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("disable account: %v", err)
	}
	seedLifecyclePlatform(t, st, ctx, "synth-lc-disabled", "synthlc", "lc-disabled-acct", false)

	svc.RunPluginStartup(ctx)

	ens := lifecycleObservedHook(t, hostStore, "ensure", "lc-acct-1")
	if ens == nil {
		t.Fatal("startup.ensure was not called for the enabled account")
	}
	if ens.AccountID != "lc-acct-1" || ens.ID != "lc-acct-1" {
		t.Fatalf("startup.ensure accountRef = %+v, want accountId/id lc-acct-1", ens)
	}
	wantPlatform := &observedLoginPlatform{
		PlatformID: "synth-lc", Kind: "synthlc", Label: "Synth Lifecycle synth-lc",
		BaseURL: "https://synth-lc.example",
	}
	if ens.Platform == nil || ens.Platform.PlatformID != wantPlatform.PlatformID ||
		ens.Platform.Kind != wantPlatform.Kind || ens.Platform.Label != wantPlatform.Label ||
		ens.Platform.BaseURL != wantPlatform.BaseURL || !containsString(ens.Platform.AllowedHosts, "synth-lc.example") {
		t.Fatalf("startup.ensure host.platform() = %+v, want %+v", ens.Platform, wantPlatform)
	}
	if lifecycleObservedHook(t, hostStore, "describe", "lc-acct-1") == nil {
		t.Fatal("startup.describe was not called after ensure")
	}
	if lifecycleObservedHook(t, hostStore, "afterLogin", "lc-acct-1") == nil {
		t.Fatal("startup.afterLogin was not dispatched for non-catalog duties")
	}
	if lifecycleObservedHook(t, hostStore, "ensure", "lc-acct-off") != nil {
		t.Fatal("startup.ensure called for a disabled account")
	}
	if lifecycleObservedHook(t, hostStore, "ensure", "lc-disabled-acct") != nil {
		t.Fatal("startup.ensure called under a disabled platform row")
	}
	ref := lifecycleObservedHook(t, hostStore, "refresh", "lc-acct-1")
	if ref == nil || !ref.Force || ref.Platform == nil || ref.Platform.PlatformID != "synth-lc" {
		t.Fatalf("catalogRefresh observation = %+v, want force=true bound to synth-lc", ref)
	}
	if lifecycleObservedHook(t, hostStore, "refresh", "lc-acct-off") != nil {
		t.Fatal("catalogRefresh called for a disabled account")
	}
	if lifecycleObservedHook(t, hostStore, "models", "lc-acct-1") != nil {
		t.Fatal("host read or refresh path called the retired models() hook")
	}

	plat, _, err := st.GetPlatformFull(ctx, "synth-lc")
	if err != nil {
		t.Fatalf("get platform: %v", err)
	}
	acct, _, err := st.GetProvider(ctx, "lc-acct-1")
	if err != nil {
		t.Fatalf("get provider: %v", err)
	}
	ids := catalogIDsOf(t, svc, ctx, plat, acct)
	wantIDs := []string{"remote-model-lc-acct-1", "shared-model"}
	if !reflect.DeepEqual(ids, wantIDs) {
		t.Fatalf("models after startup refresh = %v, want %v", ids, wantIDs)
	}
	models, err := svc.effectivePlatformCatalog(ctx, nil, plat, []store.ProviderRow{acct})
	if err != nil {
		t.Fatalf("effectivePlatformCatalog: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("effectivePlatformCatalog = %+v, want 2 catalog models", models)
	}
	for _, m := range models {
		if m.MaxOutputTokens == nil || m.Credits == nil {
			t.Fatalf("models lost remote traits: %+v", m)
		}
		if m.ID == "remote-model-lc-acct-1" && (*m.MaxOutputTokens != 65536 || m.Reasoning == nil || !*m.Reasoning ||
			m.Credits == nil || *m.Credits != 1.5) {
			t.Fatalf("models lost remote traits: %+v", m)
		}
	}
	entry, ok := svc.hostCatalogOf("synth-lc")
	if !ok || entry.fetchedAt <= 0 {
		t.Fatalf("host catalogue cache = %+v ok=%v, want fetchedAt", entry, ok)
	}
	if plat.Models != "[]" {
		t.Fatalf("plugin refresh wrote platform.models = %s, want untouched []", plat.Models)
	}

	// Manual refresh pierces the freshness window and dispatches catalogRefresh

	if _, err := hostStore.Set(ctx, "synth-lifecycle", "lc-acct-1", "observed:refresh:lc-acct-1", json.RawMessage(`null`), nil); err != nil {
		t.Fatalf("reset observation: %v", err)
	}
	resp, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "synth-lc"}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("manual refresh after startup: ok=%v err=%v msg=%s", resp != nil && resp.Msg.GetOk(), err, resp.Msg.GetMessage())
	}
	if lifecycleObservedHook(t, hostStore, "refresh", "lc-acct-1") == nil {
		t.Fatal("manual refresh did not dispatch catalogRefresh")
	}
}

func TestStartPluginLifecyclesRunsInBackground(t *testing.T) {
	st, ctx, _, hostStore, svc, _ := lifecycleFixture(t, synthLifecycleBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-bg", true)

	done := make(chan struct{})
	svc.StartPluginLifecycles(ctx)
	go func() {
		defer close(done)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if lifecycleObservedHook(t, hostStore, "ensure", "lc-bg") != nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("StartPluginLifecycles did not dispatch startup.ensure in the background")
	}
}

func TestAfterLoginDispatchedOnAllSuccessfulLoginPaths(t *testing.T) {
	paths := []struct {
		name string
		call func(t *testing.T, ctx context.Context, svc *service)
	}{
		{
			name: "commitLogin poll approved",
			call: func(t *testing.T, ctx context.Context, svc *service) {
				beg, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
					UpstreamId: "synth-lc", AccountId: "lc-login",
				}))
				if err != nil || !beg.Msg.GetOk() {
					t.Fatalf("BeginLogin: ok=%v err=%v", beg.Msg.GetOk(), err)
				}
				status, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{
					LoginId: beg.Msg.GetSession().GetLoginId(),
				}))
				if err != nil || status.Msg.GetSession().GetStatus() != "approved" {
					t.Fatalf("GetLoginStatus: %+v err=%v", status.Msg, err)
				}
			},
		},
		{
			name: "LoginWithPassword commit",
			call: func(t *testing.T, ctx context.Context, svc *service) {
				resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
					UpstreamId: "synth-lc", AccountId: "lc-login", Username: "u", Password: "p",
				}))
				if err != nil || !resp.Msg.GetOk() {
					t.Fatalf("LoginWithPassword: %+v err=%v", resp.Msg, err)
				}
			},
		},
		{
			name: "ExchangeLoginCode",
			call: func(t *testing.T, ctx context.Context, svc *service) {
				resp, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
					UpstreamId: "synth-lc", AccountId: "lc-login", Code: "synth-code",
				}))
				if err != nil || !resp.Msg.GetOk() {
					t.Fatalf("ExchangeLoginCode: %+v err=%v", resp.Msg, err)
				}
			},
		},
		{
			name: "ImportLoginToken",
			call: func(t *testing.T, ctx context.Context, svc *service) {
				resp, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
					UpstreamId: "synth-lc", AccountId: "lc-login", Token: "synth-token",
				}))
				if err != nil || !resp.Msg.GetOk() {
					t.Fatalf("ImportLoginToken: %+v err=%v", resp.Msg, err)
				}
			},
		},
	}
	for _, tc := range paths {
		t.Run(tc.name, func(t *testing.T) {
			st, ctx, _, hostStore, svc, _ := lifecycleFixture(t, synthLifecycleBody)
			seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-login", true)

			tc.call(t, ctx, svc)

			got := lifecycleObservedHook(t, hostStore, "refresh", "lc-login")
			if got == nil || got.AccountID != "lc-login" || got.ID != "lc-login" || !got.Force {
				t.Fatalf("catalogRefresh observation = %+v, want accountRef lc-login and force=true", got)
			}
			if got.Platform == nil || got.Platform.PlatformID != "synth-lc" {
				t.Fatalf("catalogRefresh host.platform() = %+v, want platform synth-lc", got.Platform)
			}
			if lifecycleObservedHook(t, hostStore, "afterLogin", "lc-login") == nil {
				t.Fatal("startup.afterLogin was not dispatched for non-catalog duties")
			}
			plat, _, err := st.GetPlatformFull(ctx, "synth-lc")
			if err != nil {
				t.Fatalf("get platform: %v", err)
			}
			acct, _, err := st.GetProvider(ctx, "lc-login")
			if err != nil {
				t.Fatalf("get provider: %v", err)
			}
			ids := catalogIDsOf(t, svc, ctx, plat, acct)
			want := []string{"remote-model-lc-login", "shared-model"}
			if !reflect.DeepEqual(ids, want) {
				t.Fatalf("models right after login = %v, want %v", ids, want)
			}
		})
	}
}

func TestAfterLoginCatalogFailureDoesNotFailLogin(t *testing.T) {
	st, ctx, _, hostStore, svc, modes := lifecycleFixture(t, synthLifecycleBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-login", true)
	modes.setFail("refreshAll", true)

	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-lc", AccountId: "lc-login", Username: "u", Password: "p",
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("LoginWithPassword should succeed despite catalogRefresh error: %+v err=%v", resp.Msg, err)
	}
	if lifecycleObservedHook(t, hostStore, "refresh", "lc-login") == nil {
		t.Fatal("catalogRefresh was not attempted after login")
	}
	plat, _, err := st.GetPlatformFull(ctx, "synth-lc")
	if err != nil {
		t.Fatalf("get platform: %v", err)
	}
	acct, _, err := st.GetProvider(ctx, "lc-login")
	if err != nil {
		t.Fatalf("get provider: %v", err)
	}
	if ids := catalogIDsOf(t, svc, ctx, plat, acct); len(ids) != 0 {
		t.Fatalf("failed catalogRefresh should not have published a catalog, got %v", ids)
	}
}

func TestAfterLoginSkippedWhenPluginHasNoHook(t *testing.T) {
	st, ctx, _, _, svc, _ := lifecycleFixture(t, synthLifecycleNoHookBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-login", true)

	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-lc", AccountId: "lc-login", Username: "u", Password: "p",
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("LoginWithPassword: %+v err=%v", resp.Msg, err)
	}
	up, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	for _, u := range up.Msg.GetUpstreams() {
		if u.GetId() == "synth-lc" && !u.GetManualRefreshDisabled() {
			t.Fatal("plugin without catalogRefresh must report manual_refresh_disabled=true")
		}
	}
}

func TestRefreshPlatformModelsPluginBranch(t *testing.T) {
	st, ctx, _, hostStore, svc, modes := lifecycleFixture(t, synthLifecycleBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-a", true)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-b", true)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "lc-off", true)
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "lc-off", Platform: "synth-lc", Enabled: false, Weight: 1,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("disable account: %v", err)
	}

	resp, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{
		PlatformId: "synth-lc",
	}))
	if err != nil {
		t.Fatalf("RefreshPlatformModels: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("RefreshPlatformModels failed: %s", resp.Msg.GetMessage())
	}
	want := []string{"remote-model-lc-a", "shared-model", "remote-model-lc-b"}
	if !reflect.DeepEqual(resp.Msg.GetModels(), want) {
		t.Fatalf("refresh models = %v, want union %v", resp.Msg.GetModels(), want)
	}
	for _, id := range []string{"lc-a", "lc-b"} {
		got := lifecycleObservedHook(t, hostStore, "refresh", id)
		if got == nil || got.AccountID != id || got.ID != id || !got.Force {
			t.Fatalf("catalogRefresh(%s) = %+v, want accountRef and force=true", id, got)
		}
		if got.Platform == nil || got.Platform.PlatformID != "synth-lc" {
			t.Fatalf("catalogRefresh(%s) host.platform() = %+v", id, got.Platform)
		}
	}
	if lifecycleObservedHook(t, hostStore, "refresh", "lc-off") != nil {
		t.Fatal("catalogRefresh called for a disabled account")
	}
	plat, _, err := st.GetPlatformFull(ctx, "synth-lc")
	if err != nil {
		t.Fatalf("get platform: %v", err)
	}
	if plat.Models != "[]" {
		t.Fatalf("plugin refresh wrote platform.models = %s, want untouched []", plat.Models)
	}
	if lifecycleObservedHook(t, hostStore, "models", "lc-a") != nil {
		t.Fatal("models() hook was called by the host catalog path")
	}
	entry, ok := svc.hostCatalogOf("synth-lc")
	if !ok || len(entry.models) != 3 || entry.fetchedAt <= 0 {
		t.Fatalf("host catalogue cache = %+v ok=%v, want 3 models with fetchedAt", entry, ok)
	}
	// One account failing still answers ok=true with the other account's
	// models and records the failure message.
	modes.mu.Lock()
	modes.refreshFail = "lc-a"
	modes.mu.Unlock()
	partial, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{
		PlatformId: "synth-lc",
	}))
	if err != nil {
		t.Fatalf("partial RefreshPlatformModels: %v", err)
	}
	if !partial.Msg.GetOk() || !reflect.DeepEqual(partial.Msg.GetModels(), []string{"remote-model-lc-b", "shared-model"}) {
		t.Fatalf("partial refresh = ok:%v models:%v msg:%s", partial.Msg.GetOk(), partial.Msg.GetModels(), partial.Msg.GetMessage())
	}
	if !strings.Contains(partial.Msg.GetMessage(), "lc-a") {
		t.Fatalf("partial refresh message missing failure account: %s", partial.Msg.GetMessage())
	}

	modes.setFail("refreshAll", true)
	failed, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{
		PlatformId: "synth-lc",
	}))
	if err != nil {
		t.Fatalf("failed RefreshPlatformModels: %v", err)
	}
	if failed.Msg.GetOk() {
		t.Fatal("all accounts failed but refresh reported ok=true")
	}
	if after, ok := svc.hostCatalogOf("synth-lc"); !ok || !reflect.DeepEqual(catalogModelIDs(after.models), []string{"remote-model-lc-b", "shared-model"}) {
		t.Fatalf("failed refresh must keep the previous host catalogue, got %+v ok=%v", after, ok)
	}
}

func TestRefreshPlatformModelsPluginNoAccountsNoHook(t *testing.T) {
	st, ctx, _, hostStore, svc, _ := lifecycleFixture(t, synthLifecycleBody)
	seedLifecyclePlatform(t, st, ctx, "synth-lc", "synthlc", "", true)

	resp, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{
		PlatformId: "synth-lc",
	}))
	if err != nil {
		t.Fatalf("RefreshPlatformModels: %v", err)
	}
	if !resp.Msg.GetOk() || !reflect.DeepEqual(resp.Msg.GetModels(), []string{"static-model"}) {
		t.Fatalf("no-account static hook refresh = ok:%v models:%v msg:%s", resp.Msg.GetOk(), resp.Msg.GetModels(), resp.Msg.GetMessage())
	}
	got := lifecycleObservedHook(t, hostStore, "refresh", "")
	if got == nil || !got.Force || got.Platform == nil || got.Platform.PlatformID != "synth-lc" {
		t.Fatalf("no-account catalogRefresh observation = %+v, want empty accountRef with force=true", got)
	}
	if lifecycleObservedHook(t, hostStore, "models", "") != nil {
		t.Fatal("models() hook called on the no-account static hook path")
	}
	if entry, ok := svc.hostCatalogOf("synth-lc"); !ok || len(entry.models) != 1 || entry.models[0].ID != "static-model" {
		t.Fatalf("host catalogue cache = %+v ok=%v, want static-model", entry, ok)
	}
	noHookSt, noHookCtx := openHealthTestStore(t)
	_, _, _, noHookStore, noHookSvc, _ := lifecycleFixture(t, synthLifecycleNoHookBody)
	seedLifecyclePlatform(t, noHookSt, noHookCtx, "synth-lc", "synthlc", "lc-nohook", true)
	noHookSvc.deps.Providers = noHookSt
	noResp, err := noHookSvc.RefreshPlatformModels(noHookCtx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{
		PlatformId: "synth-lc",
	}))
	if err != nil {
		t.Fatalf("no-hook RefreshPlatformModels: %v", err)
	}
	if noResp.Msg.GetOk() || !strings.Contains(noResp.Msg.GetMessage(), "禁止手动刷新") {
		t.Fatalf("no-hook refresh = ok:%v msg:%s", noResp.Msg.GetOk(), noResp.Msg.GetMessage())
	}
	if len(noHookStore.get("lc-nohook", "observed:ensure:lc-nohook")) != 0 {
		t.Fatal("no-hook refresh unexpectedly dispatched a lifecycle hook")
	}
}

func containsString(haystack []string, needle string) bool {
	for _, s := range haystack {
		if s == needle {
			return true
		}
	}
	return false
}
