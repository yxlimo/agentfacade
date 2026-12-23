// mcpoauth_test.go drives the core MCP OAuth flow against a fake
// authorization server and a real store: discovery, registration
// priority, PKCE/resource/scope URL parameters, redirect choice,
// handoff polling, iss/state validation, code exchange, refresh
// rotation and the no-secret-leak rule on errors
package mcpoauth

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/oauth2"

	"agentfacade/internal/mcpoauth/profile"
	"agentfacade/internal/store"
)

// fakeAS is a scriptable authorization server plus protected-resource
// document on one httptest origin, so the issuer is that origin + /auth
type fakeAS struct {
	*httptest.Server

	mu sync.Mutex

	resourceOverride string
	scopes           []string
	issSupported     bool
	cimdSupported    bool
	handoffEnabled   bool
	handoffMode      string // pending | complete | reject400
	refreshScript    map[string]refreshReply

	registerCount     int
	tokenForms        []map[string]string
	registerNames     []string
	registerURIs      []string
	registerRedirects []string
	handoffForms      []map[string]string
}

type refreshReply struct {
	status int
	body   string
}

func newFakeAS(t *testing.T) *fakeAS {
	t.Helper()
	f := &fakeAS{
		scopes:        []string{"mcp.read"},
		refreshScript: map[string]refreshReply{},
	}
	f.Server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeAS) issuer() string    { return f.URL + "/auth" }
func (f *fakeAS) serverURL() string { return f.URL + "/mcp" }

func (f *fakeAS) handle(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Path {
	case "/mcp":
		w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+f.URL+`/prm"`) // privacy:allow — synthetic header
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":"unauthorized"}`)
	case "/prm", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource":
		resource := f.resourceOverride
		if resource == "" {
			resource = f.serverURL()
		}
		scopes := f.scopes
		if scopes == nil {
			scopes = []string{"mcp.read", "mcp.write"}
		}
		w.Header().Set("Content-Type", "application/json")
		raw, _ := json.Marshal(map[string]any{
			"resource":              resource,
			"authorization_servers": []string{f.issuer()},
			"scopes_supported":      scopes,
		})
		_, _ = w.Write(raw)
	case "/auth/.well-known/oauth-authorization-server":
		meta := map[string]any{
			"issuer":                   f.issuer(),
			"authorization_endpoint":   f.issuer() + "/authorize",
			"token_endpoint":           f.issuer() + "/token",
			"registration_endpoint":    f.issuer() + "/register",
			"jwks_uri":                 f.issuer() + "/jwks",
			"response_types_supported": []string{"code"},
			"authorization_response_iss_parameter_supported": f.issSupported,
			"client_id_metadata_document_supported":          f.cimdSupported,
		}
		if f.handoffEnabled {
			meta["authorization_handoff_endpoint"] = f.issuer() + "/handoff"
		}
		w.Header().Set("Content-Type", "application/json")
		raw, _ := json.Marshal(meta)
		_, _ = w.Write(raw)
	case "/auth/register":
		f.registerCount++
		raw, _ := io.ReadAll(r.Body)
		var regBody map[string]any
		_ = json.Unmarshal(raw, &regBody)
		regName, _ := regBody["client_name"].(string)
		f.registerNames = append(f.registerNames, regName)
		regURI, _ := regBody["client_uri"].(string)
		f.registerURIs = append(f.registerURIs, regURI)
		regRedirect, _ := regBody["redirect_uris"].([]any)
		redirects := make([]string, 0, len(regRedirect))
		for _, r := range regRedirect {
			s, _ := r.(string)
			redirects = append(redirects, s)
		}
		f.registerRedirects = append(f.registerRedirects, strings.Join(redirects, ","))
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"client_id":"dcr-%d","token_endpoint_auth_method":"none"}`, f.registerCount)
	case "/auth/token":
		raw, _ := io.ReadAll(r.Body)
		values, _ := url.ParseQuery(string(raw))
		form := map[string]string{}
		for key := range values {
			form[key] = values.Get(key)
		}
		f.tokenForms = append(f.tokenForms, form)
		w.Header().Set("Content-Type", "application/json")
		if form["grant_type"] == "refresh_token" {
			if reply, ok := f.refreshScript[form["refresh_token"]]; ok {
				w.WriteHeader(reply.status)
				_, _ = io.WriteString(w, reply.body)
				return
			}
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
			return
		}
		if form["code"] == "code-bad" {
			// The description carries a marker secret that must never
			// reach a caller-visible error
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"leaked-marker-secret"}`)
			return
		}
		_, _ = io.WriteString(w, `{"access_token":"access-1","refresh_token":"refresh-1","token_type":"Bearer","expires_in":3600,"scope":"mcp.read"}`) // privacy:allow — synthetic token
	case "/auth/handoff":
		raw, _ := io.ReadAll(r.Body)
		values, _ := url.ParseQuery(string(raw))
		f.handoffForms = append(f.handoffForms, map[string]string{
			"state":          values.Get("state"),
			"code_challenge": values.Get("code_challenge"),
		})
		w.Header().Set("Content-Type", "application/json")
		switch f.handoffMode {
		case "complete":
			callback := f.issuer() + "/callback?state=STATE-HOLDER&code=code-handoff&iss=" + url.QueryEscape(f.issuer())
			_, _ = io.WriteString(w, `{"status":"complete","callback_uri":`+strconvQuote(callback)+`}`)
		case "reject400":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"unknown state"}`)
		default:
			_, _ = io.WriteString(w, `{"status":"pending"}`)
		}
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func strconvQuote(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

func (f *fakeAS) registers() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.registerCount
}

// registeredNames returns the client_name of every DCR payload in order
func (f *fakeAS) registeredNames() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.registerNames...)
}

// registeredURIs returns the client_uri of every DCR payload in order
func (f *fakeAS) registeredURIs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.registerURIs...)
}

// registeredRedirects returns the joined redirect_uris of every DCR payload in order
func (f *fakeAS) registeredRedirects() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.registerRedirects...)
}

func (f *fakeAS) forms() []map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]string(nil), f.tokenForms...)
}

func (f *fakeAS) handoffs() []map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]string(nil), f.handoffForms...)
}

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st
}

// configOf builds a ConfigLookup from a plain map (env-shaped values
// only; the env > DB composition itself lives in the wiring layer)
func configOf(values map[string]string) ConfigLookup {
	return func(_ context.Context, key string) string { return values[key] }
}

func newService(st *store.Store, cfg ConfigLookup) *Service {
	return NewService(Options{Store: st, Config: cfg})
}

// beginOK runs a Begin that must succeed against the fake
func beginOK(t *testing.T, svc *Service, accountID, origin string, fake *fakeAS) BeginResult {
	t.Helper()
	got, err := svc.Begin(context.Background(), BeginRequest{
		AccountID:     accountID,
		ServerURL:     fake.serverURL(),
		Origin:        origin,
		ClientProfile: "default",
	})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}
	return got
}

func TestBeginDiscoversAndBuildsAuthorizationURL(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(map[string]string{
		"MCP_OAUTH_CLIENT_ID":     "preconfigured-client",
		"MCP_OAUTH_CLIENT_SECRET": "preconfigured-secret",
	}))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)

	authURL, err := url.Parse(got.AuthorizationURL)
	if err != nil {
		t.Fatalf("parse authorization url: %v", err)
	}
	q := authURL.Query()
	if authURL.Scheme+"://"+authURL.Host+authURL.Path != fake.issuer()+"/authorize" {
		t.Fatalf("authorization endpoint = %s, want the discovered one", got.AuthorizationURL)
	}
	if q.Get("client_id") != "preconfigured-client" {
		t.Fatalf("client_id = %q", q.Get("client_id"))
	}
	if want := "https://panel.example/mcp/oauth/callback"; q.Get("redirect_uri") != want {
		t.Fatalf("redirect_uri = %q, want %q", q.Get("redirect_uri"), want)
	}
	if q.Get("state") == "" || q.Get("state") != got.State.State {
		t.Fatalf("state param = %q, ticket state = %q", q.Get("state"), got.State.State)
	}
	if q.Get("code_challenge_method") != "S256" {
		t.Fatalf("code_challenge_method = %q, want S256", q.Get("code_challenge_method"))
	}
	if want := oauth2.S256ChallengeFromVerifier(got.State.Verifier); q.Get("code_challenge") != want {
		t.Fatalf("code_challenge does not match the ticket verifier")
	}
	if q.Get("response_type") != "code" {
		t.Fatalf("response_type = %q", q.Get("response_type"))
	}
	if want := fake.serverURL(); q.Get("resource") != want {
		t.Fatalf("resource = %q, want canonical %q", q.Get("resource"), want)
	}
	if q.Get("scope") != "mcp.read" {
		t.Fatalf("scope = %q, want the single scopes_supported entry", q.Get("scope"))
	}
	if got.Method != "browser" || got.ExpiresAtMs <= 0 {
		t.Fatalf("result = %+v", got)
	}
	if got.State.Issuer != fake.issuer() || got.State.TokenEndpoint != fake.issuer()+"/token" {
		t.Fatalf("ticket issuer/endpoint = %q %q", got.State.Issuer, got.State.TokenEndpoint)
	}
	if got.State.ClientSecret != "preconfigured-secret" {
		t.Fatal("ticket must carry the preconfigured secret for the exchange")
	}
}

func TestBeginRejectsResourceMismatch(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.resourceOverride = "https://other.example/mcp"
	fake.mu.Unlock()
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	_, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: profile.Default,
	})
	if err == nil {
		t.Fatal("Begin against a mismatched resource must fail")
	}
	if err.Error() != "受保护资源声明的地址与目标 MCP 服务器不一致。" {
		t.Fatalf("error = %q, want the resource mismatch sentence", err.Error())
	}
}

func TestBeginClientRegistrationDCRThenCache(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(nil))

	first := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if first.State.ClientID != "dcr-1" {
		t.Fatalf("client id = %q, want the DCR-registered one", first.State.ClientID)
	}
	if fake.registers() != 1 {
		t.Fatalf("registrations = %d, want 1", fake.registers())
	}
	if names := fake.registeredNames(); len(names) != 1 || names[0] != "AgentFacade" {
		t.Fatalf("default DCR client_name = %v, want the gateway default", names)
	}
	row, found, err := st.GetCache(context.Background(), ClientCacheKey("acct-1", fake.issuer()))
	if err != nil || !found {
		t.Fatalf("client cache row = found:%v err:%v, want stored", found, err)
	}
	var cached clientRegistration
	if err := json.Unmarshal([]byte(row.Data), &cached); err != nil || cached.ClientID != "dcr-1" || cached.Issuer != fake.issuer() || cached.RedirectURI != "https://panel.example/mcp/oauth/callback" {
		t.Fatalf("cached registration = %+v err:%v", cached, err)
	}

	second := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if second.State.ClientID != "dcr-1" {
		t.Fatalf("second client id = %q, want the cached one", second.State.ClientID)
	}
	if fake.registers() != 1 {
		t.Fatalf("registrations after cache hit = %d, want still 1", fake.registers())
	}
}

// TestBeginCacheRedirectMismatchReRegisters pins the cache binding: a
// registration minted for a different redirect URI must not be reused,
// because the authorization server would reject the authorize call for
// the new URI. The fresh registration overwrites the cache row
func TestBeginCacheRedirectMismatchReRegisters(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	ctx := context.Background()
	stale, _ := json.Marshal(clientRegistration{
		ClientID: "stale-client", Issuer: fake.issuer(),
		RedirectURI: "https://panel.example/some-other-callback",
	})
	if err := st.SetCache(ctx, ClientCacheKey("acct-1", fake.issuer()), string(stale)); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	svc := newService(st, configOf(nil))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if got.State.ClientID == "stale-client" {
		t.Fatal("a client registered for another redirect URI was reused")
	}
	if fake.registers() != 1 {
		t.Fatalf("registrations = %d, want 1 fresh DCR registration", fake.registers())
	}
	wantRedirect := "https://panel.example/mcp/oauth/callback"
	if got.State.RedirectURI != wantRedirect {
		t.Fatalf("redirect_uri = %q, want %q", got.State.RedirectURI, wantRedirect)
	}
	row, _, err := st.GetCache(ctx, ClientCacheKey("acct-1", fake.issuer()))
	if err != nil {
		t.Fatalf("read cache: %v", err)
	}
	var cached clientRegistration
	if err := json.Unmarshal([]byte(row.Data), &cached); err != nil {
		t.Fatalf("decode cache: %v", err)
	}
	if cached.ClientID != got.State.ClientID || cached.RedirectURI != wantRedirect {
		t.Fatalf("cache was not overwritten with the fresh registration: %+v", cached)
	}
}

// TestBeginLegacyCacheWithoutRedirectURIReregisters pins the migration:
// cache rows written before redirectUri existed carry no binding and must
// miss the cache so the login re-registers with the current redirect URI
// instead of reviving a portless (or otherwise stale) registration
func TestBeginLegacyCacheWithoutRedirectURIReregisters(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	ctx := context.Background()
	legacy := []byte(`{"clientId":"legacy-client","issuer":"` + fake.issuer() + `"}`)
	if err := st.SetCache(ctx, ClientCacheKey("acct-1", fake.issuer()), string(legacy)); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	svc := newService(st, configOf(nil))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if got.State.ClientID == "legacy-client" {
		t.Fatal("a legacy cache row without redirectUri was reused")
	}
	if fake.registers() != 1 {
		t.Fatalf("registrations = %d, want 1 fresh DCR registration", fake.registers())
	}
}

// TestBeginHandoffOnlyUsesConfiguredLoopbackRedirect pins the wiring
// contract: when cmd/server supplies an explicit-port loopback URI, the
// handoff-only fallback uses it byte-for-byte instead of the default
func TestBeginHandoffOnlyUsesConfiguredLoopbackRedirect(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.handoffEnabled = true
	fake.mu.Unlock()
	svc := NewService(Options{
		Store:               st,
		Config:              configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}),
		LoopbackRedirectURI: "http://localhost:49152/mcp/oauth/callback",
	})
	got, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), ClientProfile: profile.Default,
	})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if want := "http://localhost:49152/mcp/oauth/callback"; got.State.RedirectURI != want {
		t.Fatalf("redirect_uri = %q, want the configured loopback %q", got.State.RedirectURI, want)
	}
}

func TestBeginPreconfiguredClientBeatsCache(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	ctx := context.Background()
	raw, _ := json.Marshal(clientRegistration{ClientID: "cached-client", Issuer: fake.issuer()})
	if err := st.SetCache(ctx, ClientCacheKey("acct-1", fake.issuer()), string(raw)); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "preconfigured-client"}))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if got.State.ClientID != "preconfigured-client" {
		t.Fatalf("client id = %q, want preconfigured over cache", got.State.ClientID)
	}
	if fake.registers() != 0 {
		t.Fatalf("registrations = %d, want 0", fake.registers())
	}
}

func TestBeginCIMDWhenSupportedAndConfigured(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.cimdSupported = true
	fake.mu.Unlock()
	svc := newService(st, configOf(map[string]string{
		"MCP_OAUTH_CLIENT_METADATA_URL": "https://client.example/metadata.json",
	}))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if got.State.ClientID != "https://client.example/metadata.json" {
		t.Fatalf("client id = %q, want the CIMD metadata URL", got.State.ClientID)
	}
	if fake.registers() != 0 {
		t.Fatalf("registrations = %d, want 0 for CIMD", fake.registers())
	}
}

// The opencode profile skips CIMD (whose identity cannot carry it) and
// registers with that name, its client_uri and its fixed loopback
// callback; a second Begin reuses the cache under the same profile
func TestBeginOpencodeProfileSkipsCIMDAndRegisters(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.cimdSupported = true
	fake.mu.Unlock()
	svc := newService(st, configOf(map[string]string{
		"MCP_OAUTH_CLIENT_METADATA_URL": "https://client.example/metadata.json",
	}))
	got, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: "opencode",
	})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if got.State.ClientID != "dcr-1" {
		t.Fatalf("client id = %q, want a DCR client not the CIMD metadata URL", got.State.ClientID)
	}
	if names := fake.registeredNames(); len(names) != 1 || names[0] != "opencode" {
		t.Fatalf("DCR client_name = %v, want [opencode]", names)
	}
	if uris := fake.registeredURIs(); len(uris) != 1 || uris[0] != "https://opencode.ai" {
		t.Fatalf("DCR client_uri = %v, want [https://opencode.ai]", uris)
	}
	if redirects := fake.registeredRedirects(); len(redirects) != 1 || redirects[0] != "http://127.0.0.1:6450/callback" {
		t.Fatalf("DCR redirect_uris = %v, want the fixed opencode loopback callback", redirects)
	}
	if got.State.RedirectURI != "http://127.0.0.1:6450/callback" {
		t.Fatalf("ticket redirect_uri = %q, want the fixed opencode callback overriding the panel origin", got.State.RedirectURI)
	}
	if got.State.Profile != "opencode" {
		t.Fatalf("ticket profile = %q, want opencode", got.State.Profile)
	}
	row, found, err := st.GetCache(context.Background(), ClientCacheKey("acct-1", fake.issuer()))
	if err != nil || !found {
		t.Fatalf("client cache = found:%v err:%v", found, err)
	}
	var cached clientRegistration
	if err := json.Unmarshal([]byte(row.Data), &cached); err != nil || cached.ClientName != "opencode" || cached.Profile != "opencode" {
		t.Fatalf("cached registration = %+v err:%v, want profile opencode", cached, err)
	}
	// same name again hits the cache without a second registration
	again, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: "opencode",
	})
	if err != nil {
		t.Fatalf("second Begin: %v", err)
	}
	if again.State.ClientID != "dcr-1" || fake.registers() != 1 {
		t.Fatalf("second begin client=%q registers=%d, want cache hit", again.State.ClientID, fake.registers())
	}
}

// A portless MCP_OAUTH_REDIRECT_URI must not leak into the opencode fixed
// callback because Begin derives that port from the loopback fallback
// (the gateway listen port) rather than from the configured redirect URI
func TestBeginOpencodeIgnoresPortlessConfiguredRedirectURI(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := NewService(Options{
		Store: st,
		Config: configOf(map[string]string{
			"MCP_OAUTH_REDIRECT_URI": "http://localhost/mcp/oauth/callback",
		}),
		LoopbackRedirectURI: "http://localhost:49152/mcp/oauth/callback",
	})
	got, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: "opencode",
	})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if got.State.RedirectURI != "http://127.0.0.1:49152/callback" {
		t.Fatalf("ticket redirect_uri = %q, want the opencode callback on the loopback port", got.State.RedirectURI)
	}
	if redirects := fake.registeredRedirects(); len(redirects) != 1 || redirects[0] != "http://127.0.0.1:49152/callback" {
		t.Fatalf("DCR redirect_uris = %v, want the opencode callback on the loopback port", redirects)
	}
}

// A portless or unparseable loopback fallback must still yield an explicit
// port for the opencode fixed callback because a portless 127.0.0.1 URI
// would never reach this gateway
func TestBeginOpencodePortlessLoopbackFallsBackToDefaultPort(t *testing.T) {
	for _, loopback := range []string{
		"http://localhost/mcp/oauth/callback",
		"http://localhost:/mcp/oauth/callback",
		"::not a uri",
	} {
		st := openTestStore(t)
		fake := newFakeAS(t)
		svc := NewService(Options{
			Store: st,
			Config: configOf(map[string]string{
				"MCP_OAUTH_REDIRECT_URI": "http://localhost/mcp/oauth/callback",
			}),
			LoopbackRedirectURI: loopback,
		})
		got, err := svc.Begin(context.Background(), BeginRequest{
			AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: "opencode",
		})
		if err != nil {
			t.Fatalf("loopback %q Begin: %v", loopback, err)
		}
		if got.State.RedirectURI != "http://127.0.0.1:6450/callback" {
			t.Fatalf("loopback %q ticket redirect_uri = %q, want the default-port opencode callback", loopback, got.State.RedirectURI)
		}
		if redirects := fake.registeredRedirects(); len(redirects) != 1 || redirects[0] != "http://127.0.0.1:6450/callback" {
			t.Fatalf("loopback %q DCR redirect_uris = %v, want the default-port opencode callback", loopback, redirects)
		}
	}
}

func TestLoopbackPortFallback(t *testing.T) {
	for in, want := range map[string]string{
		"http://localhost:49152/mcp/oauth/callback": "49152",
		"http://localhost:6450/mcp/oauth/callback":  "6450",
		"http://localhost/mcp/oauth/callback":       "6450",
		"http://localhost:/mcp/oauth/callback":      "6450",
		"":                                          "6450",
		"::not a uri":                               "6450",
	} {
		if got := loopbackPort(in); got != want {
			t.Fatalf("loopbackPort(%q) = %q, want %q", in, got, want)
		}
	}
}

// A changed profile must miss the cached registration and register again under that profile's client_name, then hit the cache under that profile
func TestBeginClientProfileChangeReRegisters(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(nil))
	begin := func(profileID string) BeginResult {
		got, err := svc.Begin(context.Background(), BeginRequest{
			AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: profileID,
		})
		if err != nil {
			t.Fatalf("Begin(%q): %v", profileID, err)
		}
		return got
	}
	if first := begin("default"); first.State.ClientID != "dcr-1" {
		t.Fatalf("first client id = %q, want dcr-1", first.State.ClientID)
	}
	if second := begin("opencode"); second.State.ClientID != "dcr-2" {
		t.Fatalf("opencode client id = %q, want a fresh dcr-2 registration", second.State.ClientID)
	}
	if third := begin("claude-code"); third.State.ClientID != "dcr-3" {
		t.Fatalf("claude-code client id = %q, want a fresh dcr-3 registration", third.State.ClientID)
	}
	if names := fake.registeredNames(); len(names) != 3 || names[0] != "AgentFacade" || names[1] != "opencode" || names[2] != "Claude Code" {
		t.Fatalf("registered names = %v, want [AgentFacade opencode Claude Code]", names)
	}
	if again := begin("claude-code"); again.State.ClientID != "dcr-3" || fake.registers() != 3 {
		t.Fatalf("same-profile begin client=%q registers=%d, want cache hit on dcr-3", again.State.ClientID, fake.registers())
	}
}

// A cache row written before the profile binding existed carries no profile and must miss even when its client_name and redirect_uri match
func TestBeginLegacyCacheWithoutProfileReRegisters(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	ctx := context.Background()
	legacy, _ := json.Marshal(clientRegistration{
		ClientID: "legacy-client", Issuer: fake.issuer(),
		RedirectURI: "https://panel.example/mcp/oauth/callback",
		ClientName:  "AgentFacade",
	})
	if err := st.SetCache(ctx, ClientCacheKey("acct-1", fake.issuer()), string(legacy)); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	svc := newService(st, configOf(nil))
	got := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if got.State.ClientID == "legacy-client" {
		t.Fatal("a legacy cache row without profile was reused for the default profile")
	}
	if fake.registers() != 1 {
		t.Fatalf("registrations = %d, want 1 fresh DCR registration", fake.registers())
	}
	if names := fake.registeredNames(); len(names) != 1 || names[0] != "AgentFacade" {
		t.Fatalf("registered names = %v, want [AgentFacade]", names)
	}
}

// The claude-code profile changes only the presented identity: its
// redirect URI follows the default logic (panel origin here) and no
// fixed callback path becomes active.
func TestBeginClaudeCodeProfileUsesDefaultRedirect(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(nil))
	got, err := svc.Begin(context.Background(), BeginRequest{
		AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: "claude-code",
	})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}
	if got.State.RedirectURI != "https://panel.example/mcp/oauth/callback" {
		t.Fatalf("redirect_uri = %q, want the default panel-origin callback", got.State.RedirectURI)
	}
	if names := fake.registeredNames(); len(names) != 1 || names[0] != "Claude Code" {
		t.Fatalf("DCR client_name = %v, want [Claude Code]", names)
	}
	if uris := fake.registeredURIs(); len(uris) != 1 || uris[0] != "https://claude.ai" {
		t.Fatalf("DCR client_uri = %v, want [https://claude.ai]", uris)
	}
	if svc.ActiveCallbackPath("/callback") {
		t.Fatal("claude-code login must not activate the fixed /callback path")
	}
}

// The fixed /callback path is live only while an opencode login is
// pending: Poll reaching a terminal verdict retires just that login,
// and expiry retires whatever is left.
func TestActiveCallbackPathLifecycle(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	now := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)
	svc := NewService(Options{
		Store:               st,
		Config:              configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}),
		LoopbackRedirectURI: "http://localhost:49152/mcp/oauth/callback",
		Now:                 func() time.Time { return now },
	})
	ctx := context.Background()
	failPoll := func(ticket Ticket) {
		t.Helper()
		result, err := svc.Poll(ctx, PollRequest{
			AccountID: "acct-1",
			Ticket:    ticket,
			Callback:  &Callback{State: ticket.State, Error: "access_denied"},
		})
		if err != nil || result.State != "failed" {
			t.Fatalf("Poll = %+v err=%v, want failed", result, err)
		}
	}
	begin := func(accountID, profileID string) BeginResult {
		t.Helper()
		got, err := svc.Begin(ctx, BeginRequest{
			AccountID: accountID, ServerURL: fake.serverURL(), Origin: "https://panel.example", ClientProfile: profileID,
		})
		if err != nil {
			t.Fatalf("Begin(%s): %v", profileID, err)
		}
		return got
	}

	// Nothing pending yet, and the default profile never activates it
	if svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback active before any login")
	}
	begin("acct-1", "default")
	if svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback active for a default-profile login")
	}

	// Two concurrent opencode logins share the path; retiring one keeps the other live
	first := begin("acct-1", "opencode")
	if first.State.RedirectURI != "http://127.0.0.1:49152/callback" {
		t.Fatalf("opencode redirect_uri = %q, want the fixed callback on the loopback port", first.State.RedirectURI)
	}
	second := begin("acct-2", "opencode")
	if !svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback not active during pending opencode logins")
	}
	failPoll(first.State)
	if !svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback retired while the second opencode login is still pending")
	}
	failPoll(second.State)
	if svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback still active after both opencode logins failed")
	}

	// A login left pending past its window expires out of the table
	begin("acct-3", "opencode")
	if !svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback not active for the expiring login")
	}
	now = now.Add(LoginWindowMs*time.Millisecond + time.Second)
	if svc.ActiveCallbackPath("/callback") {
		t.Fatal("/callback still active after the login window expired")
	}
}

func TestBeginRedirectURISelection(t *testing.T) {
	cases := []struct {
		name       string
		origin     string
		configured string
		handoff    bool
		want       string
		wantErr    string
	}{
		{
			name:   "https panel origin wins",
			origin: "https://panel.example",
			want:   "https://panel.example/mcp/oauth/callback",
		},
		{
			name:   "loopback http origin wins",
			origin: "http://localhost:3000",
			want:   "http://localhost:3000/mcp/oauth/callback",
		},
		{
			name:       "plain http domain origin wins over configured redirect",
			origin:     "http://panel.example:6450",
			configured: "https://gateway.example/mcp/oauth/callback",
			want:       "http://panel.example:6450/mcp/oauth/callback",
		},
		{
			name:    "handoff only falls back to loopback",
			handoff: true,
			want:    "http://localhost:6450/mcp/oauth/callback",
		},
		{
			name:    "nothing usable fails",
			wantErr: "没有可用的回调地址：请从面板发起登录，或配置 MCP_OAUTH_REDIRECT_URI。",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := openTestStore(t)
			fake := newFakeAS(t)
			fake.mu.Lock()
			fake.handoffEnabled = tc.handoff
			fake.mu.Unlock()
			cfg := map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}
			if tc.configured != "" {
				cfg["MCP_OAUTH_REDIRECT_URI"] = tc.configured
			}
			svc := newService(st, configOf(cfg))
			got, err := svc.Begin(context.Background(), BeginRequest{
				AccountID: "acct-1", ServerURL: fake.serverURL(), Origin: tc.origin, ClientProfile: profile.Default,
			})
			if tc.wantErr != "" {
				if err == nil || err.Error() != tc.wantErr {
					t.Fatalf("err = %v, want %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("Begin: %v", err)
			}
			if got.State.RedirectURI != tc.want {
				t.Fatalf("redirect_uri = %q, want %q", got.State.RedirectURI, tc.want)
			}
		})
	}
}

func TestPollCallbackExchangeApproves(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(map[string]string{
		"MCP_OAUTH_CLIENT_ID":     "c1",
		"MCP_OAUTH_CLIENT_SECRET": "c-secret",
	}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	res, err := svc.Poll(context.Background(), PollRequest{
		AccountID: "acct-1",
		Ticket:    began.State,
		Callback:  &Callback{State: began.State.State, Code: "code-good", Iss: fake.issuer()},
	})
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if res.State != "approved" || res.Session == nil {
		t.Fatalf("poll = %+v, want approved with a session", res)
	}
	if res.Session.AccessToken != "access-1" || res.Session.RefreshToken != "refresh-1" {
		t.Fatalf("session tokens = %q/%q", res.Session.AccessToken, res.Session.RefreshToken)
	}
	if res.Session.Issuer != fake.issuer() || res.Session.ClientID != "c1" || res.Session.Scope != "mcp.read" {
		t.Fatalf("session identity = %+v", res.Session)
	}
	forms := fake.forms()
	if len(forms) != 1 {
		t.Fatalf("token calls = %d, want 1", len(forms))
	}
	form := forms[0]
	if form["grant_type"] != "authorization_code" || form["code"] != "code-good" {
		t.Fatalf("exchange form = %v", form)
	}
	if form["code_verifier"] != began.State.Verifier {
		t.Fatal("exchange must present the ticket verifier (PKCE)")
	}
	if form["redirect_uri"] != began.State.RedirectURI || form["resource"] != began.State.Resource {
		t.Fatalf("exchange redirect/resource = %q/%q", form["redirect_uri"], form["resource"])
	}
}

func TestPollRejectsStateMismatchWithoutExchange(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	res, err := svc.Poll(context.Background(), PollRequest{
		AccountID: "acct-1",
		Ticket:    began.State,
		Callback:  &Callback{State: "somebody-elses-state", Code: "code-good", Iss: fake.issuer()},
	})
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if res.State != "failed" {
		t.Fatalf("poll = %+v, want failed on state mismatch", res)
	}
	if len(fake.forms()) != 0 {
		t.Fatal("a mismatched code must never reach the token endpoint")
	}
}

func TestPollRejectsWrongIssuerAndMissingRequiredIss(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.issSupported = true
	fake.mu.Unlock()
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if !began.State.IssRequired {
		t.Fatal("ticket must record issRequired when the metadata declares support")
	}
	cases := []struct {
		name     string
		callback Callback
	}{
		{name: "missing iss while required", callback: Callback{State: began.State.State, Code: "code-good"}},
		{name: "wrong iss", callback: Callback{State: began.State.State, Code: "code-good", Iss: "https://other.example/auth"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := svc.Poll(context.Background(), PollRequest{
				AccountID: "acct-1", Ticket: began.State, Callback: &tc.callback,
			})
			if err != nil {
				t.Fatalf("Poll: %v", err)
			}
			if res.State != "failed" {
				t.Fatalf("poll = %+v, want failed on iss violation", res)
			}
		})
	}
	if len(fake.forms()) != 0 {
		t.Fatal("an iss-violating code must never reach the token endpoint")
	}
}

func TestPollErrorCallbackUsesCoreSentenceWithoutDescription(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	res, err := svc.Poll(context.Background(), PollRequest{
		AccountID: "acct-1",
		Ticket:    began.State,
		Callback: &Callback{
			State: began.State.State, Error: "access_denied",
			ErrorDescription: "denied-marker-detail", Iss: fake.issuer(),
		},
	})
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if res.State != "failed" || res.Message != "授权被拒绝或在浏览器里取消了。" {
		t.Fatalf("poll = %+v, want the denied sentence", res)
	}
	if strings.Contains(res.Message, "denied-marker-detail") {
		t.Fatal("error_description must never reach the panel sentence")
	}
}

func TestPollHandoffPendingAndReject(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.handoffEnabled = true
	fake.mu.Unlock()
	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	if began.State.AuthorizationHandoffEndpoint == "" {
		t.Fatal("ticket must capture the handoff endpoint from discovered metadata")
	}

	// Pending: no callback anywhere, handoff says not complete yet
	res, err := svc.Poll(context.Background(), PollRequest{AccountID: "acct-1", Ticket: began.State})
	if err != nil || res.State != "pending" {
		t.Fatalf("pending poll = %+v err:%v", res, err)
	}
	forms := fake.handoffs()
	if len(forms) == 0 || forms[0]["state"] != began.State.State || forms[0]["code_challenge"] != began.State.CodeChallenge {
		t.Fatalf("handoff form = %v, want state+code_challenge of the ticket", forms)
	}

	// Reject: a 400 from the handoff endpoint fails the login outright
	fake.mu.Lock()
	fake.handoffMode = "reject400"
	fake.mu.Unlock()
	res, err = svc.Poll(context.Background(), PollRequest{AccountID: "acct-1", Ticket: began.State})
	if err != nil {
		t.Fatalf("Poll reject: %v", err)
	}
	if res.State != "failed" || res.Message != "授权服务拒绝了登录请求，请重新发起登录。" {
		t.Fatalf("reject poll = %+v, want the handoff rejection sentence", res)
	}
}

// TestPollHandoffCompleteApproves uses a handoff handler that echoes the
// posted state back in callback_uri, the shape a real handoff endpoint
// answers with
func TestPollHandoffCompleteApproves(t *testing.T) {
	st := openTestStore(t)
	var f *fakeAS
	f = &fakeAS{scopes: []string{"mcp.read"}, refreshScript: map[string]refreshReply{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/auth/handoff" {
			raw, _ := io.ReadAll(r.Body)
			values, _ := url.ParseQuery(string(raw))
			callback := f.issuer() + "/callback?state=" + url.QueryEscape(values.Get("state")) + "&code=code-handoff&iss=" + url.QueryEscape(f.issuer())
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"complete","callback_uri":`+strconvQuote(callback)+`}`)
			return
		}
		f.handle(w, r)
	}))
	t.Cleanup(f.Close)
	f.handoffEnabled = true

	svc := newService(st, configOf(map[string]string{"MCP_OAUTH_CLIENT_ID": "c1"}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", f)
	res, err := svc.Poll(context.Background(), PollRequest{AccountID: "acct-1", Ticket: began.State})
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if res.State != "approved" || res.Session == nil || res.Session.AccessToken != "access-1" {
		t.Fatalf("handoff-complete poll = %+v, want approved with the exchanged session", res)
	}
}

func TestPollTokenFailureNeverLeaksSecrets(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	svc := newService(st, configOf(map[string]string{
		"MCP_OAUTH_CLIENT_ID":     "c1",
		"MCP_OAUTH_CLIENT_SECRET": "client-secret-marker",
	}))
	began := beginOK(t, svc, "acct-1", "https://panel.example", fake)
	res, err := svc.Poll(context.Background(), PollRequest{
		AccountID: "acct-1",
		Ticket:    began.State,
		Callback:  &Callback{State: began.State.State, Code: "code-bad", Iss: fake.issuer()},
	})
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if res.State != "failed" || res.Message != "换取令牌失败，请重新发起登录。" {
		t.Fatalf("poll = %+v, want the token-failed sentence", res)
	}
	for _, secret := range []string{"leaked-marker-secret", "code-bad", "client-secret-marker"} {
		if strings.Contains(res.Message, secret) {
			t.Fatalf("failure message leaks %q: %q", secret, res.Message)
		}
	}
}

func seedSession(t *testing.T, svc *Service, accountID string, session Session) {
	t.Helper()
	if err := svc.SaveSession(context.Background(), accountID, session); err != nil {
		t.Fatalf("seed session: %v", err)
	}
}

func TestHeadersStatesAndExpirySkew(t *testing.T) {
	st := openTestStore(t)
	fixedNow := time.UnixMilli(1_800_000_000_000)
	svc := NewService(Options{
		Store:  st,
		Config: configOf(nil),
		Now:    func() time.Time { return fixedNow },
	})
	ctx := context.Background()

	// Missing: nothing stored
	got, err := svc.Headers(ctx, "acct-none")
	if err != nil || got.State != "missing" {
		t.Fatalf("missing headers = %+v err:%v", got, err)
	}

	// Ready: expiry comfortably future
	seedSession(t, svc, "acct-ready", Session{
		AccessToken: "access-live", TokenType: "Bearer",
		ExpiresAtMs: fixedNow.Add(time.Hour).UnixMilli(),
	})
	got, err = svc.Headers(ctx, "acct-ready")
	if err != nil || got.State != "ready" || got.Headers["Authorization"] != "Bearer access-live" {
		t.Fatalf("ready headers = %+v err:%v", got, err)
	}

	// Skew: expiry inside the 30s early window already reads expired,
	// because the upstream may reject it by the time the request lands
	seedSession(t, svc, "acct-skew", Session{
		AccessToken: "access-skew", TokenType: "Bearer",
		ExpiresAtMs: fixedNow.Add(10 * time.Second).UnixMilli(),
	})
	got, err = svc.Headers(ctx, "acct-skew")
	if err != nil || got.State != "expired" {
		t.Fatalf("skew headers = %+v err:%v, want expired inside the 30s skew", got, err)
	}
}

func TestRefreshRotatesAndPreservesOldRefreshTokenWhenOmitted(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t)
	fake.mu.Lock()
	fake.refreshScript["refresh-old-rotate"] = refreshReply{status: 200, body: `{"access_token":"access-2","refresh_token":"refresh-new","token_type":"Bearer","expires_in":3600}`}
	fake.refreshScript["refresh-old-keep"] = refreshReply{status: 200, body: `{"access_token":"access-3","token_type":"Bearer","expires_in":3600}`}
	fake.mu.Unlock()
	svc := newService(st, configOf(nil))
	ctx := context.Background()
	base := func(refresh string) Session {
		return Session{
			AccessToken: "access-1", RefreshToken: refresh, TokenType: "Bearer",
			ExpiresAtMs: time.Now().Add(-time.Minute).UnixMilli(),
			Issuer:      fake.issuer(), ClientID: "c1",
			TokenEndpoint: fake.issuer() + "/token", Resource: fake.serverURL(),
		}
	}

	seedSession(t, svc, "acct-rotate", base("refresh-old-rotate"))
	got, err := svc.Refresh(ctx, "acct-rotate")
	if err != nil || got.State != "ready" || got.Headers["Authorization"] != "Bearer access-2" {
		t.Fatalf("rotate refresh = %+v err:%v", got, err)
	}
	row, found, _ := st.GetSecret(ctx, SessionKey("acct-rotate"))
	if !found {
		t.Fatal("rotated session must be persisted")
	}
	var stored Session
	if err := json.Unmarshal([]byte(row.Data), &stored); err != nil {
		t.Fatalf("stored session: %v", err)
	}
	if stored.RefreshToken != "refresh-new" || stored.AccessToken != "access-2" {
		t.Fatalf("stored session = %+v, want the rotated pair", stored)
	}

	seedSession(t, svc, "acct-keep", base("refresh-old-keep"))
	got, err = svc.Refresh(ctx, "acct-keep")
	if err != nil || got.State != "ready" {
		t.Fatalf("keep refresh = %+v err:%v", got, err)
	}
	row, found, _ = st.GetSecret(ctx, SessionKey("acct-keep"))
	if !found {
		t.Fatal("refreshed session must be persisted")
	}
	stored = Session{}
	if err := json.Unmarshal([]byte(row.Data), &stored); err != nil {
		t.Fatalf("stored session: %v", err)
	}
	if stored.RefreshToken != "refresh-old-keep" {
		t.Fatalf("refresh after omission = %q, want the old token preserved", stored.RefreshToken)
	}
}

func TestRefreshFailureClearsSessionAndOldTokenNeverUsable(t *testing.T) {
	st := openTestStore(t)
	fake := newFakeAS(t) // no script: every refresh is refused
	svc := newService(st, configOf(nil))
	ctx := context.Background()
	seedSession(t, svc, "acct-1", Session{
		AccessToken: "access-stale", RefreshToken: "refresh-dead", TokenType: "Bearer",
		ExpiresAtMs: time.Now().Add(-time.Minute).UnixMilli(),
		Issuer:      fake.issuer(), ClientID: "c1",
		TokenEndpoint: fake.issuer() + "/token", Resource: fake.serverURL(),
	})
	got, err := svc.Refresh(ctx, "acct-1")
	if err != nil || got.State != "expired" {
		t.Fatalf("failed refresh = %+v err:%v, want expired", got, err)
	}
	if _, found, _ := st.GetSecret(ctx, SessionKey("acct-1")); found {
		t.Fatal("a failed refresh must clear the session secret")
	}
	after, err := svc.Headers(ctx, "acct-1")
	if err != nil || after.State != "missing" {
		t.Fatalf("headers after failed refresh = %+v err:%v, want missing (old token retired)", after, err)
	}
}

func TestRefreshWithoutRefreshTokenClearsSession(t *testing.T) {
	st := openTestStore(t)
	svc := newService(st, configOf(nil))
	ctx := context.Background()
	seedSession(t, svc, "acct-1", Session{
		AccessToken: "access-stale", TokenType: "Bearer",
		ExpiresAtMs:   time.Now().Add(-time.Minute).UnixMilli(),
		TokenEndpoint: "https://as.example/token",
	})
	got, err := svc.Refresh(ctx, "acct-1")
	if err != nil || got.State != "expired" {
		t.Fatalf("refresh = %+v err:%v, want expired", got, err)
	}
	if _, found, _ := st.GetSecret(ctx, SessionKey("acct-1")); found {
		t.Fatal("a session without a refresh token must be cleared on refresh")
	}
}
