package admin

// mcp_oauth_core_test.go drives the core MCP OAuth login through the real
// admin service against a real store and a fake authorization server,
// with no plugin host wired at all: BeginLogin must route by the MCP
// server's auth mode, the public callback must complete the poll, the
// session secret must land, and the credential projection must show
// only the session slot for the oauth account

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/mcp"
	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/store"
)

// coreOAuthFakeAS is a minimal authorization server plus protected
type coreOAuthFakeAS struct {
	*httptest.Server
	mu             sync.Mutex
	registerCount  int
	registeredName []string
}

func newCoreOAuthFakeAS(t *testing.T) *coreOAuthFakeAS {
	t.Helper()
	f := &coreOAuthFakeAS{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := f.URL + "/auth"
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+f.URL+`/prm"`) // privacy:allow — synthetic header
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":"unauthorized"}`)
		case "/prm":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"resource":%q,"authorization_servers":[%q],"scopes_supported":["mcp.read"]}`,
				f.URL+"/mcp", issuer)
		case "/auth/.well-known/oauth-authorization-server":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q,"jwks_uri":%q,"registration_endpoint":%q,"response_types_supported":["code"]}`,
				issuer, issuer+"/authorize", issuer+"/token", issuer+"/jwks", issuer+"/register")
		case "/auth/token":
			_, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"access_token":"access-1","refresh_token":"refresh-1","token_type":"Bearer","expires_in":3600,"scope":"mcp.read"}`) // privacy:allow — synthetic token
		case "/auth/register":
			raw, _ := io.ReadAll(r.Body)
			var regBody map[string]any
			_ = json.Unmarshal(raw, &regBody)
			regName, _ := regBody["client_name"].(string)
			f.mu.Lock()
			f.registerCount++
			f.registeredName = append(f.registeredName, regName)
			count := f.registerCount
			f.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"client_id":"dcr-%d","token_endpoint_auth_method":"none"}`, count)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *coreOAuthFakeAS) issuer() string    { return f.URL + "/auth" }
func (f *coreOAuthFakeAS) serverURL() string { return f.URL + "/mcp" }

// registeredNames returns the client_name of every DCR payload in order
func (f *coreOAuthFakeAS) registeredNames() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.registeredName...)
}

// seedCoreOAuthServerAccount inserts one MCP server row and one account
// row under it through the real store paths.
func seedCoreOAuthServerAccount(t *testing.T, st *store.Store, ctx context.Context, serverID, accountID, url, authMode string) {
	t.Helper()
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: serverID, Label: serverID, URL: url, AuthMode: authMode, Enabled: true,
	}); err != nil {
		t.Fatalf("insert mcp server: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: serverID, Alias: accountID, Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert account: %v", err)
	}
}

func newCoreOAuthService(t *testing.T, st *store.Store) *service {
	t.Helper()
	core := mcpoauth.NewService(mcpoauth.Options{
		Store: st,
		Config: func(_ context.Context, key string) string {
			if key == "MCP_OAUTH_CLIENT_ID" {
				return "core-test-client"
			}
			return ""
		},
	})
	// No Plugins: the whole point is that oauth MCP login needs none.
	return NewService(Server{Providers: st, MCPOAuth: core})
}

func TestCoreMCPOAuthLoginEndToEndWithoutPlugins(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	fake := newCoreOAuthFakeAS(t)
	seedCoreOAuthServerAccount(t, st, ctx, "scys-mcp", "acct-1", fake.serverURL(), "oauth")
	svc := newCoreOAuthService(t, st)

	req := connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "scys-mcp", AccountId: "acct-1",
	})
	req.Header().Set("Origin", "https://panel.example")
	begin, err := svc.BeginLogin(ctx, req)
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q, want a pending browser login with no plugin host",
			begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	sess := begin.Msg.GetSession()
	if sess.GetStatus() != "pending" || sess.GetMethod() != "browser" {
		t.Fatalf("session = status:%q method:%q, want pending/browser", sess.GetStatus(), sess.GetMethod())
	}
	authURL, err := url.Parse(sess.GetAuthorizationUrl())
	if err != nil {
		t.Fatalf("parse authorization url: %v", err)
	}
	q := authURL.Query()
	state := q.Get("state")
	if state == "" {
		t.Fatalf("authorization url carries no state: %s", sess.GetAuthorizationUrl())
	}
	if q.Get("client_id") != "core-test-client" {
		t.Fatalf("client_id = %q, want the configured core client", q.Get("client_id"))
	}
	if want := "https://panel.example/mcp/oauth/callback"; q.Get("redirect_uri") != want {
		t.Fatalf("redirect_uri = %q, want the panel-origin callback", q.Get("redirect_uri"))
	}
	loginID := sess.GetLoginId()

	// The browser lands on the public callback route; it stores the
	// whitelisted fields for the next poll.
	code, body := svc.HandleMCPOAuthCallback(ctx, mcp.OAuthCallback{
		State: state, Code: "code-good", Iss: fake.issuer(),
	})
	if code != http.StatusOK {
		t.Fatalf("callback status = %d (%q), want 200", code, body)
	}

	status, err := svc.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{LoginId: loginID}))
	if err != nil {
		t.Fatalf("GetLoginStatus: %v", err)
	}
	if got := status.Msg.GetSession().GetStatus(); got != "approved" {
		t.Fatalf("status after callback = %q (msg=%q), want approved",
			got, status.Msg.GetSession().GetMessage())
	}

	// The approved session is the standard session secret row.
	row, found, err := st.GetSecret(ctx, mcpoauth.SessionKey("acct-1"))
	if err != nil || !found {
		t.Fatalf("session secret = found:%v err:%v, want stored", found, err)
	}
	var stored mcpoauth.Session
	if err := json.Unmarshal([]byte(row.Data), &stored); err != nil {
		t.Fatalf("decode stored session: %v", err)
	}
	if stored.AccessToken != "access-1" || stored.Issuer != fake.issuer() {
		t.Fatalf("stored session = access:%q issuer:%q, want the exchanged token",
			stored.AccessToken, stored.Issuer)
	}
}

func TestCoreMCPOAuthAccountCredentialsProjectSessionOnly(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	fake := newCoreOAuthFakeAS(t)
	seedCoreOAuthServerAccount(t, st, ctx, "scys-mcp", "acct-oauth", fake.serverURL(), "oauth")
	seedCoreOAuthServerAccount(t, st, ctx, "key-mcp", "acct-key", "https://key.example/mcp", "api_key")
	svc := newCoreOAuthService(t, st)

	// A leftover inference key on the oauth account must not surface:
	// the proxy never sends it on this branch.
	if err := st.UpsertSecret(ctx, "key:provider:acct-oauth:key", "key", `{"apiKey":"stale-key"}`); err != nil {
		t.Fatalf("seed stale key: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:acct-key:key", "key", `{"apiKey":"real-key"}`); err != nil {
		t.Fatalf("seed inference key: %v", err)
	}
	seedCoreSessionRow(t, st, ctx, "acct-oauth")

	resp, err := svc.ListCredentials(ctx, connect.NewRequest(&adminv1.ListCredentialsRequest{}))
	if err != nil {
		t.Fatalf("ListCredentials: %v", err)
	}
	byAccount := map[string][]*adminv1.Credential{}
	for _, c := range resp.Msg.GetCredentials() {
		byAccount[c.GetAccountId()] = append(byAccount[c.GetAccountId()], c)
	}
	oauthCreds := byAccount["acct-oauth"]
	if len(oauthCreds) != 1 {
		t.Fatalf("oauth account credentials = %d, want exactly the session slot (%+v)", len(oauthCreds), oauthCreds)
	}
	if oauthCreds[0].GetKind() != "session" {
		t.Fatalf("oauth credential kind = %q, want session", oauthCreds[0].GetKind())
	}
	keyCreds := byAccount["acct-key"]
	if len(keyCreds) != 1 || keyCreds[0].GetKind() != "api_key" {
		t.Fatalf("api_key account credentials = %+v, want one api_key slot unchanged", keyCreds)
	}

	// The agent-facing account view reads the same projection: the
	// oauth account must not report credentialKind api_key.
	views, err := svc.AgentListMcpAccounts(ctx, "scys-mcp")
	if err != nil {
		t.Fatalf("AgentListMcpAccounts: %v", err)
	}
	for _, v := range views {
		if v.ID == "acct-oauth" && v.CredentialKind != "session" {
			t.Fatalf("agent credentialKind = %q, want session", v.CredentialKind)
		}
	}
}

func TestBeginLoginAPIKeyModeMCPAccountStillHasNoLoginMethod(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedCoreOAuthServerAccount(t, st, ctx, "key-mcp", "acct-key", "https://key.example/mcp", "api_key")
	svc := newCoreOAuthService(t, st)

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "key-mcp", AccountId: "acct-key",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if begin.Msg.GetOk() {
		t.Fatal("api_key-mode MCP account must not start an OAuth login")
	}
	// The unreachable fake-ish URL must never be dialed on this path:
	// the answer is the plain no-login-method sentence.
	if got := begin.Msg.GetMessage(); got == "" || got != "这个上游没有登录方式：key-mcp。这类平台用推理 Key，点账号那一行的「API Key」（有额度凭据时是「凭据」）把它填进去。" {
		t.Fatalf("message = %q, want the no-login-method sentence", got)
	}
}

// seedCoreSessionRow stores one ready core session for an account.
func seedCoreSessionRow(t *testing.T, st *store.Store, ctx context.Context, accountID string) {
	t.Helper()
	raw, err := json.Marshal(mcpoauth.Session{
		AccessToken: "access-1", TokenType: "Bearer",
		ExpiresAtMs: 4102444800000,
		Issuer:      "https://as.example/auth", ClientID: "core-test-client",
		TokenEndpoint: "https://as.example/token", Resource: "https://as.example/mcp",
	})
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := st.UpsertSecret(ctx, mcpoauth.SessionKey(accountID), "session", string(raw)); err != nil {
		t.Fatalf("seed session: %v", err)
	}
}

// TestCoreMCPOAuthBeginPassesServerOAuthClientProfile pins the admin wiring: the persisted per-server profile must reach dynamic registration as its client_name and fixed callback
func TestCoreMCPOAuthBeginPassesServerOAuthClientProfile(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	fake := newCoreOAuthFakeAS(t)
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "figma", Label: "Figma", URL: fake.serverURL(), AuthMode: "oauth", Enabled: true,
		OAuthClientProfile: "opencode",
	}); err != nil {
		t.Fatalf("insert mcp server: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-1", Platform: "figma", Alias: "acct-1", Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert account: %v", err)
	}
	core := mcpoauth.NewService(mcpoauth.Options{
		Store:  st,
		Config: func(_ context.Context, key string) string { return "" },
	})
	svc := NewService(Server{Providers: st, MCPOAuth: core})

	req := connect.NewRequest(&adminv1.BeginLoginRequest{UpstreamId: "figma", AccountId: "acct-1"})
	req.Header().Set("Origin", "https://panel.example")
	begin, err := svc.BeginLogin(ctx, req)
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q, want a pending browser login", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	if names := fake.registeredNames(); len(names) != 1 || names[0] != "opencode" {
		t.Fatalf("DCR client_name = %v, want [opencode] from the server row", names)
	}
	authURL, err := url.Parse(begin.Msg.GetSession().GetAuthorizationUrl())
	if err != nil {
		t.Fatalf("parse authorization url: %v", err)
	}
	if got := authURL.Query().Get("client_id"); got != "dcr-1" {
		t.Fatalf("client_id = %q, want the dynamically registered dcr-1", got)
	}
	if got := authURL.Query().Get("redirect_uri"); got != "http://127.0.0.1:6450/callback" {
		t.Fatalf("redirect_uri = %q, want the opencode fixed loopback callback on the gateway port", got)
	}
	if !core.ActiveCallbackPath("/callback") {
		t.Fatal("pending opencode login must keep /callback active")
	}
}

// TestCoreMCPOAuthCancelAndForgetReleaseFixedCallback pins that ending a
// pending opencode login outside Poll (explicit cancel or forgetting an
// account's logins) retires the temporary /callback route immediately.
func TestCoreMCPOAuthCancelAndForgetReleaseFixedCallback(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	fake := newCoreOAuthFakeAS(t)
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "figma-cancel", Label: "Figma cancel", URL: fake.serverURL(), AuthMode: "oauth", Enabled: true,
		OAuthClientProfile: "opencode",
	}); err != nil {
		t.Fatalf("insert mcp server: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-cancel", Platform: "figma-cancel", Alias: "acct-cancel", Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert account: %v", err)
	}
	core := mcpoauth.NewService(mcpoauth.Options{
		Store:  st,
		Config: func(_ context.Context, key string) string { return "" },
	})
	svc := NewService(Server{Providers: st, MCPOAuth: core})
	begin := func() string {
		t.Helper()
		req := connect.NewRequest(&adminv1.BeginLoginRequest{UpstreamId: "figma-cancel", AccountId: "acct-cancel"})
		req.Header().Set("Origin", "https://panel.example")
		resp, err := svc.BeginLogin(ctx, req)
		if err != nil || !resp.Msg.GetOk() || resp.Msg.GetSession() == nil {
			t.Fatalf("BeginLogin = ok:%v msg:%q err:%v", resp.Msg.GetOk(), resp.Msg.GetMessage(), err)
		}
		if !core.ActiveCallbackPath("/callback") {
			t.Fatal("pending opencode login must keep /callback active")
		}
		return resp.Msg.GetSession().GetLoginId()
	}

	loginID := begin()
	cancel, err := svc.CancelLogin(ctx, connect.NewRequest(&adminv1.CancelLoginRequest{LoginId: loginID}))
	if err != nil || !cancel.Msg.GetOk() {
		t.Fatalf("CancelLogin = ok:%v msg:%q err:%v", cancel.Msg.GetOk(), cancel.Msg.GetMessage(), err)
	}
	if core.ActiveCallbackPath("/callback") {
		t.Fatal("/callback must stop being exposed immediately after CancelLogin")
	}

	begin()
	svc.forgetLoginsOf(ctx, st, "acct-cancel")
	if core.ActiveCallbackPath("/callback") {
		t.Fatal("/callback must stop being exposed immediately after forgetLoginsOf")
	}
}
