package admin

import (
	"context"
	"encoding/json"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// login_platform_context_test.go — host.platform() on the login chain.
// One synthetic plugin declares both workbuddy (cn) and workbuddy-ai (global)
// platform entries; every loginFlow hook records the host.platform() it saw
// in host.store so the Go side can assert the full platform row binding.

const synthDualLoginBody = `
function observedPlatform() {
  try { return host?.platform?.() ?? null; } catch { return null; }
}
export const loginFlow = {
  method: "password",
  async begin(hostArg, ctx) {
    await host.store.account.set("observed:begin", observedPlatform());
    return {
      method: "device",
      authorizationUrl: "https://verify.example/device",
      userCode: "CTX-CODE",
      expiresAtMs: host.now() + 300000,
      message: "等待授权",
      state: { ticket: "ctx-ticket" },
    };
  },
  async poll(hostArg, ctx, ticket) {
    await host.store.account.set("observed:poll", observedPlatform());
    const mode = await host.config.get("SYNTH_POLL_MODE");
    if (mode === "approved") {
      return { state: "approved", session: { accessToken: "ctx-access-token" } };
    }
    return { state: "pending" };
  },
  async commit(hostArg, ctx, session) {
    await host.store.account.set("observed:commit", observedPlatform());
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, session, "session");
    return id;
  },
  async submit(hostArg, ctx, input) {
    await host.store.account.set("observed:submit", observedPlatform());
    return { accessToken: "ctx-pw-token", username: input.username };
  },
  async exchangeCode(hostArg, ctx, code) {
    await host.store.account.set("observed:exchangeCode", observedPlatform());
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, { accessToken: "code:" + code }, "session");
    return { ok: true, message: "凭据已更新。", credentialId: id };
  },
  async importToken(hostArg, ctx, token) {
    await host.store.account.set("observed:importToken", observedPlatform());
    const id = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(id, { accessToken: token }, "session");
    return { ok: true, message: "凭据已导入。", credentialId: id };
  },
};
`

type observedLoginPlatform struct {
	PlatformID   string   `json:"platformId"`
	Kind         string   `json:"kind"`
	Label        string   `json:"label"`
	BaseURL      string   `json:"baseUrl"`
	AllowedHosts []string `json:"allowedHosts"`
}

func loginObservedPlatform(t *testing.T, hostStore *loginFlowMemStore, accountID, hook string) *observedLoginPlatform {
	t.Helper()
	raw := hostStore.get(accountID, "observed:"+hook)
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var got observedLoginPlatform
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal observed:%s (%s): %v", hook, raw, err)
	}
	return &got
}

func assertLoginObservedPlatform(t *testing.T, hostStore *loginFlowMemStore, accountID, hook string, want *observedLoginPlatform) {
	t.Helper()
	got := loginObservedPlatform(t, hostStore, accountID, hook)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s host.platform() = %+v, want %+v", hook, got, want)
	}
}

func seedDualLoginPlatform(t *testing.T, st *store.Store, ctx context.Context, platformID, accountID, kind, label, baseURL string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platformID, Label: label, BaseURL: baseURL, Kind: kind,
		PluginIDs: []string{"synth-dual-login"}, Enabled: true,
		Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platformID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platformID, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func dualLoginFixture(t *testing.T) (*store.Store, context.Context, *pluginrt.Host, *loginFlowMemStore, *service, *atomic.Int32) {
	t.Helper()
	st, ctx := openHealthTestStore(t)
	seedDualLoginPlatform(t, st, ctx, "workbuddy-cn", "wb-cn-acct", "workbuddy",
		"WorkBuddy（中国区）", "https://copilot.tencent.com")
	seedDualLoginPlatform(t, st, ctx, "workbuddy-ai", "wb-ai-acct", "workbuddy-ai",
		"WorkBuddy（国际区）", "https://www.workbuddy.ai")
	hostStore := newLoginFlowMemStore()
	mode := &atomic.Int32{}
	host := newSynthHost(t, []synthPluginSpec{{
		ID:    "synth-dual-login",
		Label: "WorkBuddy",
		Platforms: []pluginrt.PlatformEntry{
			{Kind: "workbuddy", Login: "password",
				DefaultBaseURL: "https://copilot.tencent.com", AllowedHosts: []string{"copilot.tencent.com"}},
			{Kind: "workbuddy-ai", Login: "password",
				DefaultBaseURL: "https://www.workbuddy.ai", AllowedHosts: []string{"www.workbuddy.ai"}},
		},
		Body: synthDualLoginBody,
		ConfigFields: []pluginrt.ConfigFieldManifest{
			{Key: "SYNTH_POLL_MODE", Label: "Poll Mode", Type: "string"},
		},
	}}, pluginrt.HostOptions{Store: hostStore, ConfigGet: loginModeConfig(mode)})
	return st, ctx, host, hostStore, NewService(Server{Providers: st, Plugins: host}), mode
}

func TestLoginHooksBindPlatformContextByAccountRowKind(t *testing.T) {
	_, ctx, _, hostStore, svc, mode := dualLoginFixture(t)
	wantAI := &observedLoginPlatform{
		PlatformID: "workbuddy-ai", Kind: "workbuddy-ai", Label: "WorkBuddy（国际区）",
		BaseURL: "https://www.workbuddy.ai", AllowedHosts: []string{"www.workbuddy.ai"},
	}
	wantCN := &observedLoginPlatform{
		PlatformID: "workbuddy-cn", Kind: "workbuddy", Label: "WorkBuddy（中国区）",
		BaseURL: "https://copilot.tencent.com", AllowedHosts: []string{"copilot.tencent.com"},
	}

	// BeginLogin for the international account must see workbuddy-ai, not cn.
	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "workbuddy-ai", AccountId: "wb-ai-acct",
	}))
	if err != nil || !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin workbuddy-ai: err=%v ok=%v msg=%q", err, begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "begin", wantAI)

	// GetLoginStatus drives poll then commit; both run under the same row.
	pending, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{
		LoginId: begin.Msg.GetSession().GetLoginId(),
	}))
	if err != nil || pending.Msg.GetSession().GetStatus() != "pending" {
		t.Fatalf("GetLoginStatus pending: err=%v session=%+v", err, pending.Msg.GetSession())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "poll", wantAI)

	mode.Store(1)
	approved, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{
		LoginId: begin.Msg.GetSession().GetLoginId(),
	}))
	if err != nil || approved.Msg.GetSession().GetStatus() != "approved" {
		t.Fatalf("GetLoginStatus approved: err=%v session=%+v", err, approved.Msg.GetSession())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "commit", wantAI)

	// Password submit + commit.
	pw, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "workbuddy-ai", AccountId: "wb-ai-acct",
		Username: "u", Password: "p",
	}))
	if err != nil || !pw.Msg.GetOk() {
		t.Fatalf("LoginWithPassword: err=%v ok=%v msg=%q", err, pw.Msg.GetOk(), pw.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "submit", wantAI)
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "commit", wantAI)

	// exchangeCode and importToken fall back to plugin-id upstream with an
	// account row: the row's platform must still be bound.
	ex, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-dual-login", AccountId: "wb-ai-acct", Code: "AUTH-CODE",
	}))
	if err != nil || !ex.Msg.GetOk() {
		t.Fatalf("ExchangeLoginCode: err=%v ok=%v msg=%q", err, ex.Msg.GetOk(), ex.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "exchangeCode", wantAI)

	im, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "synth-dual-login", AccountId: "wb-ai-acct", Token: "IMPORT-TOKEN",
	}))
	if err != nil || !im.Msg.GetOk() {
		t.Fatalf("ImportLoginToken: err=%v ok=%v msg=%q", err, im.Msg.GetOk(), im.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "importToken", wantAI)

	// The same plugin serving the domestic account sees the cn row instead.
	cnBegin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "workbuddy-cn", AccountId: "wb-cn-acct",
	}))
	if err != nil || !cnBegin.Msg.GetOk() {
		t.Fatalf("BeginLogin workbuddy-cn: err=%v ok=%v msg=%q", err, cnBegin.Msg.GetOk(), cnBegin.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-cn-acct", "begin", wantCN)
}

// loginSingleArgHost deliberately exposes only CallForAccount so BeginLogin
// takes its non-CallMulti branch while still reading the plugin registry.
type loginSingleArgHost struct {
	inner *pluginrt.Host
}

func (w loginSingleArgHost) List() []pluginrt.Plugin { return w.inner.List() }
func (w loginSingleArgHost) CapabilitiesOf(id string) []pluginrt.Capability {
	return w.inner.CapabilitiesOf(id)
}
func (w loginSingleArgHost) PluginStateOf(id string) (pluginrt.State, bool) {
	return w.inner.PluginStateOf(id)
}
func (w loginSingleArgHost) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return w.inner.SetPluginEnabled(ctx, id, enabled)
}
func (w loginSingleArgHost) CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error) {
	return w.inner.CallForAccount(ctx, pluginID, accountID, hook, args)
}

func TestBeginLoginCallForAccountBranchBindsPlatformContext(t *testing.T) {
	st, ctx, host, hostStore, _, _ := dualLoginFixture(t)
	svc := NewService(Server{Providers: st, Plugins: loginSingleArgHost{inner: host}})
	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "workbuddy-ai", AccountId: "wb-ai-acct",
	}))
	if err != nil || !begin.Msg.GetOk() {
		t.Fatalf("BeginLogin CallForAccount branch: err=%v ok=%v msg=%q", err, begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "wb-ai-acct", "begin", &observedLoginPlatform{
		PlatformID: "workbuddy-ai", Kind: "workbuddy-ai", Label: "WorkBuddy（国际区）",
		BaseURL: "https://www.workbuddy.ai", AllowedHosts: []string{"www.workbuddy.ai"},
	})
}

func TestLoginHooksStayNullWithoutAccountOrPlatformRow(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{{
		ID:    "synth-dual-login",
		Kind:  "synth-null",
		Label: "Synth Null",
		Login: "password",
		Body:  synthDualLoginBody,
		ConfigFields: []pluginrt.ConfigFieldManifest{
			{Key: "SYNTH_POLL_MODE", Label: "Poll Mode", Type: "string"},
		},
	}}, pluginrt.HostOptions{Store: hostStore})
	svc := NewService(Server{Providers: st, Plugins: host})

	// UpstreamId resolves the loaded plugin-id fallback while the account id
	// has no provider row: host.platform() must stay null.
	ex, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-dual-login", AccountId: "ghost-acct", Code: "C",
	}))
	if err != nil || !ex.Msg.GetOk() {
		t.Fatalf("ExchangeLoginCode ghost-acct: err=%v ok=%v msg=%q", err, ex.Msg.GetOk(), ex.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "ghost-acct", "exchangeCode", nil)

	im, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "synth-dual-login", AccountId: "ghost-acct", Token: "T",
	}))
	if err != nil || !im.Msg.GetOk() {
		t.Fatalf("ImportLoginToken ghost-acct: err=%v ok=%v msg=%q", err, im.Msg.GetOk(), im.Msg.GetMessage())
	}
	assertLoginObservedPlatform(t, hostStore, "ghost-acct", "importToken", nil)

	// An account row whose platform row does not exist must also stay null.
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "orphan-acct", Platform: "orphan-platform", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert orphan provider: %v", err)
	}
	callCtx := svc.loginCallCtx(ctx, svc.loginStoreOf(), "orphan-acct", store.ProviderRow{})
	if cc, ok := pluginrt.CallContextFromContext(callCtx); ok && cc.Platform != nil {
		t.Fatalf("orphan platform bound %+v, want nil platform context", cc.Platform)
	}
}
