package admin

// login_flow_test.go — admin login face wired through the plugin runtime
// with minimal synthetic login plugins written into t.TempDir():
//   - device flow: begin → GetLoginStatus polls pending → approved runs
//     loginFlow.commit, writes the session secret, returns approved;
//   - password flow: begin → submit/commit, pending windows close with the
//     outcome; a plugin rejection closes pending failed with its sentence;
//   - token/code hooks: exchangeCode/importToken dispatch through CallHook;
//     platforms without those hooks keep the capability refusal sentences;
//   - platforms without a login plugin keep the no-login sentence.

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// loginFlowMemStore is an in-memory StoreIface capturing what plugin
// hooks write through host.store: plugin_store rows scoped by
// plugin+account, and secrets rows by key kept apart
type loginFlowMemStore struct {
	mu      sync.Mutex
	m       map[string]json.RawMessage
	secrets map[string]json.RawMessage
}

func newLoginFlowMemStore() *loginFlowMemStore {
	return &loginFlowMemStore{
		m:       map[string]json.RawMessage{},
		secrets: map[string]json.RawMessage{},
	}
}

func loginFlowAccountKey(pluginID, accountID, key string) string {
	if accountID == "" {
		accountID = "0"
	}
	return pluginID + "\x00" + accountID + "\x00" + key
}

func (s *loginFlowMemStore) Get(_ context.Context, pluginID, accountID, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.m[loginFlowAccountKey(pluginID, accountID, key)]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *loginFlowMemStore) Set(_ context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	next := v
	if updater != nil {
		s.mu.Lock()
		cur := append(json.RawMessage(nil), s.m[loginFlowAccountKey(pluginID, accountID, key)]...)
		s.mu.Unlock()
		if len(cur) == 0 {
			cur = json.RawMessage("null")
		}
		computed, err := updater(cur)
		if err != nil {
			return nil, err
		}
		next = computed
	}
	if len(next) == 0 {
		next = json.RawMessage("null")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[loginFlowAccountKey(pluginID, accountID, key)] = append(json.RawMessage(nil), next...)
	return append(json.RawMessage(nil), next...), nil
}

func (s *loginFlowMemStore) List(_ context.Context, pluginID, accountID, prefix string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ns := pluginID + "\x00"
	if accountID == "" {
		accountID = "0"
	}
	ns += accountID + "\x00"
	out := []string{}
	for k := range s.m {
		if strings.HasPrefix(k, ns) {
			key := strings.TrimPrefix(k, ns)
			if strings.HasPrefix(key, prefix) {
				out = append(out, key)
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

func (s *loginFlowMemStore) Delete(_ context.Context, pluginID, accountID, key string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := loginFlowAccountKey(pluginID, accountID, key)
	if _, ok := s.m[k]; !ok {
		return false, nil
	}
	delete(s.m, k)
	return true, nil
}

func (s *loginFlowMemStore) SecretGet(_ context.Context, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.secrets[key]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *loginFlowMemStore) SecretSet(_ context.Context, key, _ string, v json.RawMessage) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(v) == 0 || string(v) == "null" {
		delete(s.secrets, key)
		return json.RawMessage("null"), nil
	}
	s.secrets[key] = append(json.RawMessage(nil), v...)
	return append(json.RawMessage(nil), v...), nil
}

func (s *loginFlowMemStore) SecretDelete(_ context.Context, key string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.secrets[key]; !ok {
		return false, nil
	}
	delete(s.secrets, key)
	return true, nil
}

// secret reads a secrets row the way the login assertions need it
func (s *loginFlowMemStore) secret(key string) json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append(json.RawMessage(nil), s.secrets[key]...)
}

// get reads an account-namespace row across plugins, for observed:*
// assertions whose synthetic plugin ids vary per fixture
func (s *loginFlowMemStore) get(accountID, key string) json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	if accountID == "" {
		accountID = "0"
	}
	suffix := "\x00" + accountID + "\x00" + key
	for k, v := range s.m {
		if strings.HasSuffix(k, suffix) {
			return append(json.RawMessage(nil), v...)
		}
	}
	return nil
}

const synthDeviceLoginBody = `
export const loginFlow = {
  method: "device",
  async begin(ctx) {
    return {
      method: "device",
      authorizationUrl: "https://verify.example/device",
      userCode: "SYNTH-CODE",
      expiresAtMs: host.now() + 300000,
      message: "等待授权",
      state: { ticket: "synth-ticket" },
    };
  },
  async poll(ctx, input) {
    const mode = await host.config.get("SYNTH_POLL_MODE");
    if (mode === "approved") {
      return {
        state: "approved",
        session: {
          accessToken: "synth-access-token",
          refreshToken: "synth-refresh-token",
          expiresAtMs: host.now() + 3600000,
          generation: 1,
        },
      };
    }
    if (mode === "denied") {
      return { state: "failed", message: "授权被拒绝。" };
    }
    return { state: "pending" };
  },
  async commit(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, input.session, "session");
    return id;
  },
};
`

const synthPasswordLoginBody = `
export const loginFlow = {
  method: "password",
  async begin(ctx) {
    return { method: "password", message: "请输入账号密码", state: {} };
  },
  async submit(ctx, input) {
    if (!input || !input.username || !input.password) {
      throw new Error("没有配置账号密码。");
    }
    return {
      accessToken: "pw-access-token",
      username: input.username,
      remember: input.extra && input.extra.remember,
    };
  },
  async commit(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, input.session, "session");
    return id;
  },
};
`

// synthWrappedPasswordLoginBody answers submit with a {session, hasKey}
// wrapper like the sensenova plugin, so commit must receive the bare
// session because the host unwraps the wrapper before calling commit
const synthWrappedPasswordLoginBody = `
export const loginFlow = {
  method: "password",
  async begin(ctx) {
    return { method: "password", message: "请输入账号密码", state: {} };
  },
  async submit(ctx, input) {
    return {
      session: { accessToken: "wrapped-access-token", username: input.username },
      hasKey: true,
    };
  },
  async commit(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, input.session, "session");
    return id;
  },
};
`

func synthWrappedPasswordLoginSpec() synthPluginSpec {
	return synthPluginSpec{ID: "synth-wrapped-password", Kind: "synthwrappedpassword", Label: "Synth Wrapped Password", Login: "password", Body: synthWrappedPasswordLoginBody}
}

func TestLoginPasswordWrappedSubmitCommitReceivesBareSession(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "wp-acct", "synth-wrapped-password", "synthwrappedpassword", "wp-alias")
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{synthWrappedPasswordLoginSpec()}, pluginrt.HostOptions{Store: hostStore})
	svc := NewService(Server{Providers: st, Plugins: host})

	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-wrapped-password", AccountId: "wp-acct",
		Username: "synth-user", Password: "synth-pass",
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("LoginWithPassword = ok:false msg:%q, want ok", resp.Msg.GetMessage())
	}
	stored := hostStore.secret("session:provider:wp-acct")
	var sess map[string]any
	if err := json.Unmarshal(stored, &sess); err != nil {
		t.Fatalf("stored session not object: %v (%s)", err, stored)
	}
	if sess["accessToken"] != "wrapped-access-token" {
		t.Fatalf("stored session = %s, want bare session with accessToken", stored)
	}
	if _, present := sess["session"]; present {
		t.Fatalf("stored session = %s, want no nested session wrapper key", stored)
	}
	if _, present := sess["hasKey"]; present {
		t.Fatalf("stored session = %s, want no hasKey wrapper field stored as session", stored)
	}
}

const synthTokenLoginBody = `
export const loginFlow = {
  method: "token",
  async begin(ctx) {
    return { method: "token", message: "请粘贴 token", state: { ticket: "tok-begin-ticket" } };
  },
  async commit(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, input.session, "session");
    return id;
  },
  async exchangeCode(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, { accessToken: "code:" + input.code, loginId: String(input.loginId ?? ""), ticket: input.ticket ?? null }, "session");
    return { ok: true, message: "凭据已更新。", credentialId: id };
  },
  async importToken(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, { accessToken: input.token }, "session");
    return { ok: true, message: "凭据已导入。", credentialId: id };
  },
};
`

func synthDeviceLoginSpec() synthPluginSpec {
	return synthPluginSpec{ID: "synth-device", Kind: "synthdevice", Label: "Synth Device", Login: "device", Body: synthDeviceLoginBody,
		ConfigFields: []pluginrt.ConfigFieldManifest{{Key: "SYNTH_POLL_MODE", Label: "Poll Mode", Type: "string"}}}
}

func synthPasswordLoginSpec() synthPluginSpec {
	return synthPluginSpec{ID: "synth-password", Kind: "synthpassword", Label: "Synth Password", Login: "password", Body: synthPasswordLoginBody}
}

func synthTokenLoginSpec() synthPluginSpec {
	return synthPluginSpec{ID: "synth-token", Kind: "synphtoken", Label: "Synth Token", Login: "token", Body: synthTokenLoginBody}
}

func synthNoLoginSpec() synthPluginSpec {
	return synthPluginSpec{ID: "synth-no-login", Kind: "synthnologin", Label: "Synth No Login", Login: "key"}
}

// loginModeConfig serves the synthetic device plugin's poll mode as a JSON
// string: 0 pending, 1 approved, 2 denied.
func loginModeConfig(mode *atomic.Int32) func(context.Context, string, string) (json.RawMessage, error) {
	return func(_ context.Context, _ string, key string) (json.RawMessage, error) {
		if key != "SYNTH_POLL_MODE" {
			return nil, nil
		}
		switch mode.Load() {
		case 1:
			return json.RawMessage(`"approved"`), nil
		case 2:
			return json.RawMessage(`"denied"`), nil
		default:
			return json.RawMessage(`"pending"`), nil
		}
	}
}

// seedLoginTestAccount inserts a provider (account) row under a platform row.
func seedLoginTestAccount(t *testing.T, st *store.Store, ctx context.Context, id, platform, kind, alias string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platform, Label: platform, BaseURL: "https://" + platform + ".example",
		Kind: kind, Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platform, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: id, Platform: platform, Kind: kind, Alias: alias, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
}

func TestGetLoginStatusDeviceFlowApproved(t *testing.T) {
	mode := &atomic.Int32{} // 0 pending, 1 approved, 2 denied

	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "dev-acct", "synth-device", "synthdevice", "dev-alias")
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{synthDeviceLoginSpec()}, pluginrt.HostOptions{
		Store:     hostStore,
		ConfigGet: loginModeConfig(mode),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-device", AccountId: "dev-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q, want ok session (device path must reach loginFlow.begin)", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	sess := begin.Msg.GetSession()
	if sess.GetStatus() != "pending" || sess.GetMethod() != "device" || sess.GetUserCode() != "SYNTH-CODE" {
		t.Fatalf("begin session = %+v, want pending device SYNTH-CODE", sess)
	}
	if sess.GetExpiresAt() <= time.Now().UnixMilli() {
		t.Fatalf("begin expiresAt = %d, want future", sess.GetExpiresAt())
	}

	// First status call: plugin poll still pending.
	status1, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := status1.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("status after pending poll = %q, want pending", got)
	}
	if hostStore.secret("session:provider:dev-acct") != nil {
		t.Fatal("pending poll must not save a session")
	}

	// Plugin approves: next status call polls approved, commits, stores.
	mode.Store(1)
	status2, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: sess.GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus approved: %v", err)
	}
	appr := status2.Msg.GetSession()
	if appr.GetStatus() != "approved" {
		t.Fatalf("status after approved poll = %q (%s), want approved", appr.GetStatus(), appr.GetMessage())
	}
	if appr.GetMessage() != "登录完成。" {
		t.Fatalf("approved message = %q, want 登录完成。", appr.GetMessage())
	}
	if appr.GetCredential() == nil || appr.GetCredential().GetKind() != "session" {
		t.Fatalf("approved credential = %+v, want session credential row", appr.GetCredential())
	}
	// commit wrote the plugin's own host.store copy…
	commitCopy := hostStore.secret("session:provider:dev-acct")
	if len(commitCopy) == 0 || !strings.Contains(string(commitCopy), "synth-access-token") {
		t.Fatalf("plugin commit host.store copy = %s, want session with the approved token", commitCopy)
	}
	// …and the admin layer wrote the secrets row credentials/routing read.
	sec, found, err := st.GetSecret(ctx, "session:provider:dev-acct")
	if err != nil || !found {
		t.Fatalf("session secret row missing: found=%v err=%v", found, err)
	}
	if !strings.Contains(sec.Data, "synth-access-token") {
		t.Fatalf("session secret data = %s, want accessToken", sec.Data)
	}
	// Stored login row reflects approved + credential id.
	stored, err := loadLogin(ctx, st, sess.GetLoginId())
	if err != nil || stored == nil {
		t.Fatalf("load stored login: %v (nil=%v)", err, stored == nil)
	}
	if stored.Status != "approved" || stored.CredentialID != "session:provider:dev-acct" {
		t.Fatalf("stored login = status:%q credential:%q, want approved/session:provider:dev-acct", stored.Status, stored.CredentialID)
	}

	// A fresh device flow whose plugin denies ends failed with the plugin's sentence.
	mode.Store(2)
	begin2, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-device", AccountId: "dev-acct",
	}))
	if err != nil || !begin2.Msg.GetOk() {
		t.Fatalf("second BeginLogin: err=%v ok=%v", err, begin2.Msg.GetOk())
	}
	failed, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: begin2.Msg.GetSession().GetLoginId()}))
	if err != nil {
		t.Fatalf("GetLoginStatus denied: %v", err)
	}
	if got := failed.Msg.GetSession().GetStatus(); got != "failed" {
		t.Fatalf("denied status = %q, want failed", got)
	}
	if msg := failed.Msg.GetSession().GetMessage(); !strings.Contains(msg, "授权被拒绝") {
		t.Fatalf("denied message = %q, want the plugin's refusal sentence", msg)
	}
}

func TestLoginDispatchFollowsPlatformPluginIDs(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	now := time.Now()
	// Custom platform id with plugin_ids carrying synth-device: login dispatch
	// must follow the platform's plugin, not a hardcoded platform id.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "custom-plat", Label: "Custom Plat", BaseURL: "https://custom.example/v1",
		Kind: "responses", Models: "[]", PluginIDs: []string{"synth-device"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "custom-acct", Platform: "custom-plat", Kind: "responses", Alias: "custom",
		Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	host := newSynthHost(t, []synthPluginSpec{synthDeviceLoginSpec()}, pluginrt.HostOptions{
		Store:     newLoginFlowMemStore(),
		ConfigGet: loginModeConfig(&atomic.Int32{}),
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "custom-plat", AccountId: "custom-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin custom-plat: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("custom-plat BeginLogin = ok:%v msg:%q, want device session", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	if got := begin.Msg.GetSession().GetMethod(); got != "device" {
		t.Fatalf("custom-plat begin method = %q, want device", got)
	}
}

func TestLoginPasswordFlowClosesPendingAndValidates(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "pw-acct", "synth-password", "synthpassword", "pw-alias")
	seedLoginTestAccount(t, st, ctx, "nl-acct", "synth-no-login", "synthnologin", "nl-alias")
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{synthPasswordLoginSpec(), synthNoLoginSpec()}, pluginrt.HostOptions{
		Store: hostStore,
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	// Password begin opens a pending password session; status must stay
	// pending (password flows finish through submit/commit, not poll).
	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-password", AccountId: "pw-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin synth-password: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("synth-password BeginLogin = ok:%v msg:%q, want pending password session", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	if got := begin.Msg.GetSession().GetMethod(); got != "password" {
		t.Fatalf("synth-password begin method = %q, want password", got)
	}
	loginID := begin.Msg.GetSession().GetLoginId()
	pending, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: loginID}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := pending.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("password flow status before submit = %q, want pending", got)
	}

	resp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-password", AccountId: "pw-acct",
		Username: "synth-user", Password: "synth-pass",
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword: %v", err)
	}
	if !resp.Msg.GetOk() || resp.Msg.GetMessage() != "登录完成。" {
		t.Fatalf("LoginWithPassword = ok:%v msg:%q, want ok 登录完成。", resp.Msg.GetOk(), resp.Msg.GetMessage())
	}
	hostSess := hostStore.secret("session:provider:pw-acct")
	if !strings.Contains(string(hostSess), "pw-access-token") {
		t.Fatalf("synth-password host.store session = %s, want access token", hostSess)
	}
	closed, err := loadLogin(ctx, st, loginID)
	if err != nil || closed == nil {
		t.Fatalf("load closed pending login: %v", err)
	}
	if closed.Status != "approved" || closed.CredentialID != "session:provider:pw-acct" {
		t.Fatalf("pending login after password success = status:%q credential:%q", closed.Status, closed.CredentialID)
	}

	// Empty credentials make the plugin reject with its own sentence; the
	// admin face must close the pending window failed.
	begin2, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-password", AccountId: "pw-acct",
	}))
	if err != nil || !begin2.Msg.GetOk() {
		t.Fatalf("second BeginLogin: err=%v ok=%v", err, begin2.Msg.GetOk())
	}
	failResp, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-password", AccountId: "pw-acct",
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword empty: %v", err)
	}
	if failResp.Msg.GetOk() || !strings.Contains(failResp.Msg.GetMessage(), "没有配置账号密码。") {
		t.Fatalf("LoginWithPassword empty = ok:%v msg:%q, want plugin rejection", failResp.Msg.GetOk(), failResp.Msg.GetMessage())
	}
	closedFail, err := loadLogin(ctx, st, begin2.Msg.GetSession().GetLoginId())
	if err != nil || closedFail == nil {
		t.Fatalf("load failed pending login: %v", err)
	}
	if closedFail.Status != "failed" || !strings.Contains(closedFail.Message, "没有配置账号密码。") {
		t.Fatalf("pending login after failed submit = status:%q msg:%q", closedFail.Status, closedFail.Message)
	}

	// Platform without a login plugin: no-login sentence and password refusal.
	noLoginBegin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-no-login", AccountId: "nl-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin synth-no-login: %v", err)
	}
	if noLoginBegin.Msg.GetOk() {
		t.Fatal("synth-no-login BeginLogin ok=true, want no-login refusal")
	}
	if msg := noLoginBegin.Msg.GetMessage(); !strings.HasPrefix(msg, "这个上游没有登录方式：synth-no-login。") {
		t.Fatalf("synth-no-login begin message = %q, want no-login sentence", msg)
	}
	noLoginPw, err := svc.LoginWithPassword(ctx, connect.NewRequest(&adminv1.LoginWithPasswordRequest{
		UpstreamId: "synth-no-login", AccountId: "nl-acct",
		Username: "u", Password: "p",
	}))
	if err != nil {
		t.Fatalf("LoginWithPassword synth-no-login: %v", err)
	}
	if want := "这个账号不支持账号密码登录：nl-alias"; noLoginPw.Msg.GetOk() || noLoginPw.Msg.GetMessage() != want {
		t.Fatalf("synth-no-login LoginWithPassword = ok:%v msg:%q, want ok:false %q", noLoginPw.Msg.GetOk(), noLoginPw.Msg.GetMessage(), want)
	}
}

func TestExchangeCodeAndImportTokenCapabilityDispatch(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "tok-acct", "synth-token", "synphtoken", "tok")
	seedLoginTestAccount(t, st, ctx, "dev-acct", "synth-device", "synthdevice", "dev")
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{synthTokenLoginSpec(), synthDeviceLoginSpec()}, pluginrt.HostOptions{
		Store: hostStore,
	})
	svc := NewService(Server{Providers: st, Plugins: host})

	// Empty inputs keep the TS empty-input sentences.
	empty, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct", Code: "   ",
	}))
	if err != nil {
		t.Fatalf("ExchangeLoginCode empty: %v", err)
	}
	if empty.Msg.GetOk() || empty.Msg.GetMessage() != "缺少授权码。" {
		t.Fatalf("empty code = ok:%v msg:%q, want 缺少授权码。", empty.Msg.GetOk(), empty.Msg.GetMessage())
	}
	emptyTok, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct", Token: "",
	}))
	if err != nil {
		t.Fatalf("ImportLoginToken empty: %v", err)
	}
	if emptyTok.Msg.GetOk() || emptyTok.Msg.GetMessage() != "缺少 token。" {
		t.Fatalf("empty token = ok:%v msg:%q, want 缺少 token。", emptyTok.Msg.GetOk(), emptyTok.Msg.GetMessage())
	}

	// exchangeCode hook success: hook called through CallHook, session stored.
	ex, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct", Code: "AUTH-CODE-1",
	}))
	if err != nil {
		t.Fatalf("ExchangeLoginCode: %v", err)
	}
	if !ex.Msg.GetOk() {
		t.Fatalf("ExchangeLoginCode = ok:false msg:%q, want hook success", ex.Msg.GetMessage())
	}
	if !strings.Contains(ex.Msg.GetMessage(), "凭据已更新") {
		t.Fatalf("exchange message = %q, want plugin outcome message", ex.Msg.GetMessage())
	}
	sessRaw := hostStore.secret("session:provider:tok-acct")
	if len(sessRaw) == 0 || !strings.Contains(string(sessRaw), "AUTH-CODE-1") {
		t.Fatalf("exchange stored session = %s, want submitted code in token", sessRaw)
	}

	// exchangeCode carries the owning login session id and begin ticket even
	// when several logins for the same account are pending.
	begA, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct",
	}))
	if err != nil || !begA.Msg.GetOk() {
		t.Fatalf("BeginLogin A: err=%v ok=%v msg=%q", err, begA.Msg.GetOk(), begA.Msg.GetMessage())
	}
	begB, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct",
	}))
	if err != nil || !begB.Msg.GetOk() {
		t.Fatalf("BeginLogin B: err=%v ok=%v msg=%q", err, begB.Msg.GetOk(), begB.Msg.GetMessage())
	}
	loginA := begA.Msg.GetSession().GetLoginId()
	loginB := begB.Msg.GetSession().GetLoginId()
	if loginA == "" || loginB == "" || loginA == loginB {
		t.Fatalf("two pending logins should have distinct ids: %q %q", loginA, loginB)
	}
	ex2, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct", Code: "AUTH-CODE-2", LoginId: loginA,
	}))
	if err != nil || !ex2.Msg.GetOk() {
		t.Fatalf("ExchangeLoginCode with loginId: err=%v ok=%v msg=%q", err, ex2.Msg.GetOk(), ex2.Msg.GetMessage())
	}
	gotSession := string(hostStore.secret("session:provider:tok-acct"))
	if !strings.Contains(gotSession, `"loginId":"`+loginA+`"`) ||
		!strings.Contains(gotSession, `"ticket":{"ticket":"tok-begin-ticket"}`) {
		t.Fatalf("exchange session = %s, want loginId %q and begin ticket", gotSession, loginA)
	}

	// importToken hook success: direct token backfill.
	im, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "synth-token", AccountId: "tok-acct", Token: "import-token-1",
	}))
	if err != nil {
		t.Fatalf("ImportLoginToken: %v", err)
	}
	if !im.Msg.GetOk() || !strings.Contains(im.Msg.GetMessage(), "凭据已导入") {
		t.Fatalf("ImportLoginToken = ok:%v msg:%q, want hook success", im.Msg.GetOk(), im.Msg.GetMessage())
	}
	imported := hostStore.secret("session:provider:tok-acct")
	if len(imported) == 0 || !strings.Contains(string(imported), "import-token-1") {
		t.Fatalf("imported session = %s, want the backfilled token", imported)
	}

	// No-hook platform (synth-device exports loginFlow without those members):
	// capability refusal sentences, not empty-input sentences.
	noEx, err := svc.ExchangeLoginCode(ctx, connect.NewRequest(&adminv1.ExchangeLoginCodeRequest{
		UpstreamId: "synth-device", AccountId: "dev-acct", Code: "some-code",
	}))
	if err != nil {
		t.Fatalf("synth-device ExchangeLoginCode: %v", err)
	}
	if noEx.Msg.GetOk() || noEx.Msg.GetMessage() != "这个平台不使用授权码：synth-device" {
		t.Fatalf("synth-device exchange = ok:%v msg:%q, want capability refusal", noEx.Msg.GetOk(), noEx.Msg.GetMessage())
	}
	noImp, err := svc.ImportLoginToken(ctx, connect.NewRequest(&adminv1.ImportLoginTokenRequest{
		UpstreamId: "synth-device", AccountId: "dev-acct", Token: "some-token",
	}))
	if err != nil {
		t.Fatalf("synth-device ImportLoginToken: %v", err)
	}
	if noImp.Msg.GetOk() || noImp.Msg.GetMessage() != "这个平台不使用回填 token：synth-device" {
		t.Fatalf("synth-device import = ok:%v msg:%q, want capability refusal", noImp.Msg.GetOk(), noImp.Msg.GetMessage())
	}
}
