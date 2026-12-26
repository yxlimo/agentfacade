package admin

// mcp_oauth_callback_test.go pins the host side of the MCP OAuth callback
// (design §5.3 step 5): one pending login window per state, a whitelist of
// callback fields, no replay, no revival of expired windows, and the round
// trip browser → callback → next poll → approved session through the real
// login cache and the real admin service.

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/mcp"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

const synthStateValue = "SYNTH-STATE-VALUE"   // privacy:allow
const synthCodeValue = "SYNTH-CODE-VALUE"     // privacy:allow
const synthIssuerValue = "https://as.example" // privacy:allow

func seedLoginCache(t *testing.T, st *store.Store, ctx context.Context, sess storedLogin) {
	t.Helper()
	raw, err := json.Marshal(sess)
	if err != nil {
		t.Fatalf("marshal login %s: %v", sess.LoginID, err)
	}
	if err := st.SetCache(ctx, loginCacheKey(sess.LoginID), string(raw)); err != nil {
		t.Fatalf("seed login %s: %v", sess.LoginID, err)
	}
}

func pendingBrowserLogin(loginID, state string, expiresAt int64) storedLogin {
	return storedLogin{
		LoginID:    loginID,
		UpstreamID: "synth-mcp",
		AccountID:  "synth-acct",
		Status:     "pending",
		Method:     "browser",
		ExpiresAt:  expiresAt,
		Poll:       map[string]any{"state": state},
	}
}

func reloadLogin(t *testing.T, st *store.Store, ctx context.Context, loginID string) *storedLogin {
	t.Helper()
	sess, err := loadLogin(ctx, st, loginID)
	if err != nil {
		t.Fatalf("load login %s: %v", loginID, err)
	}
	if sess == nil {
		t.Fatalf("login %s vanished", loginID)
	}
	return sess
}

func TestMCPOAuthCallbackStoresWhitelistedFieldsForMatchingState(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	svc := NewService(Server{Providers: st})
	seedLoginCache(t, st, ctx, pendingBrowserLogin("login-ok", synthStateValue, time.Now().Add(5*time.Minute).UnixMilli()))

	status, body := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{
		State: synthStateValue,
		Code:  synthCodeValue,
		Iss:   synthIssuerValue,
	})
	if status != http.StatusOK {
		t.Fatalf("status = %d (%q), want 200", status, body)
	}
	if body == "" {
		t.Fatal("empty reply body")
	}

	sess := reloadLogin(t, st, ctx, "login-ok")
	callback, ok := sess.Poll["callback"].(map[string]any)
	if !ok || len(callback) == 0 {
		t.Fatalf("poll after callback = %#v, want a callback entry", sess.Poll)
	}
	want := map[string]string{"state": synthStateValue, "code": synthCodeValue, "iss": synthIssuerValue}
	if len(callback) != len(want) {
		t.Fatalf("callback keys = %#v, want exactly %v", callback, want)
	}
	for key, value := range want {
		if got, _ := callback[key].(string); got != value {
			t.Fatalf("callback[%q] = %q, want %q", key, got, value)
		}
	}
	// Empty fields stay out of the session: an empty error must not appear as
	// "the provider denied the login".
	for _, absent := range []string{"error", "error_description"} {
		if _, exists := callback[absent]; exists {
			t.Fatalf("callback carries empty %q", absent)
		}
	}
}

func TestMCPOAuthCallbackRecordsErrorResponseForPluginDecision(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	svc := NewService(Server{Providers: st})
	seedLoginCache(t, st, ctx, pendingBrowserLogin("login-err", synthStateValue, time.Now().Add(5*time.Minute).UnixMilli()))

	status, _ := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{
		State:            synthStateValue,
		Error:            "access_denied",
		ErrorDescription: "user cancelled",
		Iss:              synthIssuerValue,
	})
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
	sess := reloadLogin(t, st, ctx, "login-err")
	callback, _ := sess.Poll["callback"].(map[string]any)
	if got, _ := callback["error"].(string); got != "access_denied" {
		t.Fatalf("callback error = %q", got)
	}
	if got, _ := callback["iss"].(string); got != synthIssuerValue {
		t.Fatalf("callback iss = %q", got)
	}
	if _, ok := callback["code"]; ok {
		t.Fatal("error callback must not carry a code")
	}
}

func TestMCPOAuthCallbackRejectsUnmatchedFinishedAndExpiredWindows(t *testing.T) {
	finished := pendingBrowserLogin("login-finished", synthStateValue, time.Now().Add(5*time.Minute).UnixMilli())
	finished.Status = "approved"
	expired := pendingBrowserLogin("login-expired", synthStateValue, time.Now().Add(-time.Minute).UnixMilli())

	cases := []struct {
		name  string
		seed  []storedLogin
		state string
	}{
		{name: "unknown state", seed: []storedLogin{pendingBrowserLogin("login-other", "other-state", time.Now().Add(5*time.Minute).UnixMilli())}, state: synthStateValue},
		{name: "no sessions", state: synthStateValue},
		{name: "finished window", seed: []storedLogin{finished}, state: synthStateValue},
		{name: "expired window", seed: []storedLogin{expired}, state: synthStateValue},
		{name: "missing state", seed: []storedLogin{pendingBrowserLogin("login-nostate", synthStateValue, time.Now().Add(5*time.Minute).UnixMilli())}, state: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st, ctx := openHealthTestStore(t)
			svc := NewService(Server{Providers: st})
			for _, sess := range tc.seed {
				seedLoginCache(t, st, ctx, sess)
			}
			status, body := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{State: tc.state, Code: synthCodeValue, Iss: synthIssuerValue})
			if status != http.StatusBadRequest {
				t.Fatalf("status = %d (%q), want 400", status, body)
			}
			// Nothing may be attached to any window: a rejected callback must
			// leave the cache exactly as it was.
			for _, sess := range tc.seed {
				after := reloadLogin(t, st, ctx, sess.LoginID)
				if _, ok := after.Poll["callback"]; ok {
					t.Fatalf("rejected callback wrote into %s", sess.LoginID)
				}
			}
		})
	}
}

func TestMCPOAuthCallbackRejectsReplayWithoutOverwritingGrant(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	svc := NewService(Server{Providers: st})
	seedLoginCache(t, st, ctx, pendingBrowserLogin("login-replay", synthStateValue, time.Now().Add(5*time.Minute).UnixMilli()))

	if status, _ := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{State: synthStateValue, Code: synthCodeValue, Iss: synthIssuerValue}); status != http.StatusOK {
		t.Fatalf("first callback status = %d, want 200", status)
	}
	status, _ := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{State: synthStateValue, Code: "replayed-code", Iss: synthIssuerValue})
	if status != http.StatusConflict {
		t.Fatalf("replay status = %d, want 409", status)
	}
	sess := reloadLogin(t, st, ctx, "login-replay")
	callback, _ := sess.Poll["callback"].(map[string]any)
	if got, _ := callback["code"].(string); got != synthCodeValue {
		t.Fatalf("replay overwrote the grant: code = %q", got)
	}
}

const synthMcpOAuthLoginBody = `
export const loginFlow = {
  method: "browser",
  async begin(_hostArg, ctx) {
    return {
      method: "browser",
      authorizationUrl: "https://as.example/authorize?state=SYNTH-STATE-VALUE",
      expiresAtMs: host.now() + 600000,
      message: "browser",
      state: { state: "SYNTH-STATE-VALUE", verifier: "SYNTH-VERIFIER", serverUrl: ctx.serverUrl },
    };
  },
  async poll(_hostArg, ctx, ticket) {
    // The host keeps the begin state flattened in the poll ticket, so the
    // callback is read off the ticket itself; ticket.state.callback covers a
    // future nested shape. Both read paths must keep working.
    const flat = ticket || {};
    const nested = flat.state && typeof flat.state === "object" ? flat.state : {};
    const cb = flat.callback || nested.callback;
    if (!cb) return { state: "pending" };
    if (cb.state !== "SYNTH-STATE-VALUE") return { state: "failed", message: "state mismatch" };
    return { state: "approved", session: { accessToken: "token:" + cb.code, expiresAtMs: host.now() + 3600000 } };
  },
  async commit(_hostArg, ctx, session) {
    const key = "session:provider:" + ctx.accountId;
    await host.store.secrets.set(key, session, "session");
    return key;
  },
};
export async function mcpAuthHeaders(_hostArg, ctx) {
  const session = await host.store.secrets.get("session:provider:" + ctx.accountId);
  if (!session) return { state: "missing", headers: {} };
  return { state: "ready", headers: { Authorization: "Bearer " + session.accessToken } };
};
export async function mcpAuthRefresh() {
  return { state: "expired", headers: {} };
};
`

func synthMcpOAuthSpec() synthPluginSpec {
	return synthPluginSpec{
		ID:    "synth-mcp-oauth",
		Kind:  "synthmcp",
		Label: "Synth MCP OAuth",
		Login: "browser",
		Body:  synthMcpOAuthLoginBody,
	}
}

func TestMCPOAuthCallbackDrivesNextPollToApprovedSession(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "synth-acct", "synth-mcp-oauth", "synthmcp", "synth-alias")
	hostStore := newLoginFlowMemStore()
	host := newSynthHost(t, []synthPluginSpec{synthMcpOAuthSpec()}, pluginrt.HostOptions{Store: hostStore})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-mcp-oauth", AccountId: "synth-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	loginID := begin.Msg.GetSession().GetLoginId()

	// Before the browser returns, the poll has no callback: still pending and
	// no session is stored.
	status, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: loginID}))
	if err != nil {
		t.Fatalf("GetLoginStatus pending: %v", err)
	}
	if got := status.Msg.GetSession().GetStatus(); got != "pending" {
		t.Fatalf("status before callback = %q, want pending", got)
	}
	if hostStore.secret("session:provider:synth-acct") != nil {
		t.Fatal("pending poll must not store a session")
	}

	// The browser's redirect carries the state the begin ticket recorded.
	sess := reloadLogin(t, st, ctx, loginID)
	state, _ := sess.Poll["state"].(string)
	if state == "" {
		t.Fatalf("begin poll = %#v, want a state field", sess.Poll)
	}
	code, body := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{State: state, Code: synthCodeValue, Iss: synthIssuerValue})
	if code != http.StatusOK {
		t.Fatalf("callback status = %d (%q), want 200", code, body)
	}

	status, err = svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: loginID}))
	if err != nil {
		t.Fatalf("GetLoginStatus approved: %v", err)
	}
	if got := status.Msg.GetSession().GetStatus(); got != "approved" {
		t.Fatalf("status after callback = %q, want approved (msg=%q)", got, status.Msg.GetSession().GetMessage())
	}
	stored := hostStore.secret("session:provider:synth-acct")
	if stored == nil {
		t.Fatal("approved login must store the oauth session")
	}
	var session map[string]any
	if err := json.Unmarshal(stored, &session); err != nil {
		t.Fatalf("session json: %v", err)
	}
	if got, _ := session["accessToken"].(string); got != "token:"+synthCodeValue {
		t.Fatalf("stored accessToken = %q, want the code the browser delivered", got)
	}
}

func TestListPluginsDropsRetiredMcpAuthCapability(t *testing.T) {
	st, _ := openHealthTestStore(t)
	host := newSynthHost(t, []synthPluginSpec{synthMcpOAuthSpec()}, pluginrt.HostOptions{})
	// ListPlugins enumerates the plugin table, so the row is registered the way
	// the startup reconcile would write it.
	for _, pl := range host.List() {
		raw, err := json.Marshal(pl.Manifest)
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
		if err := st.UpsertPluginRow(context.Background(), store.PluginRow{
			ID: pl.Manifest.ID, Source: "dir:" + pl.Manifest.ID,
			State: "active", Manifest: string(raw), UpdatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("register plugin %s: %v", pl.Manifest.ID, err)
		}
	}
	svc := NewService(Server{Providers: st, Plugins: host})
	list, err := svc.ListPlugins(context.Background(), connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	var found bool
	for _, p := range list.Msg.GetPlugins() {
		if p.GetId() != "synth-mcp-oauth" {
			continue
		}
		found = true
		// mcpAuthHeaders/mcpAuthRefresh are plain exports now: only the
		// plugin's loginFlow still maps to a capability
		if hasCap(p, adminv1.PluginCapability_PLUGIN_CAPABILITY_LOGIN) == false {
			t.Fatalf("caps = %v, want LOGIN from loginFlow", p.GetCapabilities())
		}
		if hasCap(p, adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD) {
			t.Fatal("mcp auth plugin without forward must not report FORWARD")
		}
	}
	if !found {
		t.Fatal("synth-mcp-oauth missing from ListPlugins")
	}
}
