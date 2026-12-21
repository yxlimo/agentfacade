package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

// All servers in this file are httptest fakes: the adapter never talks to a real
// authorization server.

const (
	nowMs      = 1_700_000_000_000
	secretVal  = "sk-TESTONLY-client-secret" // privacy:allow — synthetic, not a credential
	accessVal  = "sk-TESTONLY-access"        // privacy:allow
	refreshVal = "sk-TESTONLY-refresh"       // privacy:allow
)

func testService(client *http.Client) *Service {
	return New(Options{Client: client, Now: func() time.Time { return time.UnixMilli(nowMs) }})
}

func TestPKCEMatchesXoauth2(t *testing.T) {
	s := testService(&http.Client{})
	p := s.PKCE()
	if p.Method != "S256" {
		t.Fatalf("method = %q, want S256", p.Method)
	}
	if len(p.Verifier) < 43 || len(p.Verifier) > 128 {
		t.Fatalf("verifier length = %d, want 43..128 (RFC 7636)", len(p.Verifier))
	}
	if want := oauth2.S256ChallengeFromVerifier(p.Verifier); p.Challenge != want {
		t.Fatalf("challenge = %q, want x/oauth2 S256 of the verifier %q", p.Challenge, want)
	}
	second := s.PKCE()
	if second.Verifier == p.Verifier {
		t.Fatal("two PKCE calls minted the same verifier")
	}
	if oauth2.S256ChallengeFromVerifier(second.Verifier) != second.Challenge {
		t.Fatal("second challenge is not the S256 digest of its verifier")
	}
}

// tokenServer answers the token endpoint and records what arrived.
type tokenServer struct {
	*httptest.Server
	form   url.Values
	auth   string
	bodier string
}

func newTokenServer(t *testing.T, status int, body string) *tokenServer {
	t.Helper()
	ts := &tokenServer{}
	ts.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ts.auth = r.Header.Get("Authorization")
		ts.bodier = r.Header.Get("Content-Type")
		raw, _ := io.ReadAll(r.Body)
		ts.form, _ = url.ParseQuery(string(raw))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(ts.Close)
	return ts
}

func TestExchangeCodeAuthStylesAndTokenMapping(t *testing.T) {
	cases := []struct {
		name           string
		authMethod     string
		secret         string
		wantBasic      bool
		wantSecretForm bool
	}{
		{name: "default confidential client uses client_secret_post", authMethod: "", secret: secretVal, wantSecretForm: true},
		{name: "client_secret_post", authMethod: "client_secret_post", secret: secretVal, wantSecretForm: true},
		{name: "client_secret_basic", authMethod: "client_secret_basic", secret: secretVal, wantBasic: true},
		{name: "public client none", authMethod: "none", secret: "", wantSecretForm: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts := newTokenServer(t, 200, fmt.Sprintf(
				`{"access_token":%q,"refresh_token":%q,"token_type":"bearer","expires_in":3600,"scope":"mcp.read","issuer":"https://issuer.example"}`,
				accessVal, refreshVal))
			s := testService(ts.Client())
			tok, err := s.ExchangeCode(context.Background(), ExchangeRequest{
				TokenURL:     ts.URL + "/token",
				Code:         "code-1",
				RedirectURI:  "https://panel.example/mcp/oauth/callback",
				CodeVerifier: "verifier-value",
				ClientID:     "client-1",
				ClientSecret: tc.secret,
				AuthMethod:   tc.authMethod,
				Resource:     "https://mcp.example/mcp",
				Scope:        "mcp.read",
			})
			if err != nil {
				t.Fatalf("exchange: %v", err)
			}
			if tc.wantBasic {
				if !strings.HasPrefix(ts.auth, "Basic ") {
					t.Fatalf("Authorization = %q, want Basic client authentication", ts.auth)
				}
				if ts.form.Get("client_secret") != "" {
					t.Fatal("client_secret_basic must not put the secret in the form")
				}
			} else {
				if ts.auth != "" {
					t.Fatalf("Authorization = %q, want no header for %q", ts.auth, tc.authMethod)
				}
				if tc.wantSecretForm && ts.form.Get("client_secret") != secretVal {
					t.Fatalf("form client_secret missing: %v", ts.form)
				}
			}
			if ts.form.Get("grant_type") != "authorization_code" {
				t.Fatalf("grant_type = %q", ts.form.Get("grant_type"))
			}
			if ts.form.Get("code") != "code-1" {
				t.Fatalf("code = %q", ts.form.Get("code"))
			}
			if ts.form.Get("code_verifier") != "verifier-value" {
				t.Fatalf("code_verifier = %q", ts.form.Get("code_verifier"))
			}
			if ts.form.Get("redirect_uri") != "https://panel.example/mcp/oauth/callback" {
				t.Fatalf("redirect_uri = %q", ts.form.Get("redirect_uri"))
			}
			if ts.form.Get("resource") != "https://mcp.example/mcp" {
				t.Fatalf("resource = %q", ts.form.Get("resource"))
			}
			// client_secret_basic identifies the client in the Basic credential
			// instead of the form; every other style posts the id in the body.
			if !tc.wantBasic && ts.form.Get("client_id") != "client-1" {
				t.Fatalf("client_id = %q", ts.form.Get("client_id"))
			}

			if tok.AccessToken != accessVal {
				t.Fatalf("accessToken = %q", tok.AccessToken)
			}
			if tok.TokenType != "Bearer" {
				t.Fatalf("tokenType = %q, want Bearer (lower-case bearer normalized)", tok.TokenType)
			}
			if tok.ExpiresIn != 3600 {
				t.Fatalf("expiresIn = %d, want 3600", tok.ExpiresIn)
			}
			if tok.ExpiresAtMs != nowMs+3600*1000 {
				t.Fatalf("expiresAtMs = %d, want host clock based %d", tok.ExpiresAtMs, nowMs+3600*1000)
			}
			if tok.Scope != "mcp.read" {
				t.Fatalf("scope = %q, want the provider scope", tok.Scope)
			}
			if tok.Issuer != "https://issuer.example" {
				t.Fatalf("issuer = %q, want the provider issuer", tok.Issuer)
			}
		})
	}
}

func TestRefreshInjectsResourceAndRotates(t *testing.T) {
	ts := newTokenServer(t, 200, fmt.Sprintf(
		`{"access_token":%q,"refresh_token":"sk-TESTONLY-refresh-2","token_type":"Bearer","expires_in":600}`, // privacy:allow — synthetic, not a credential
		accessVal))
	s := testService(ts.Client())
	tok, err := s.Refresh(context.Background(), RefreshRequest{
		TokenURL:     ts.URL + "/token",
		RefreshToken: refreshVal,
		ClientID:     "client-1",
		ClientSecret: secretVal,
		Resource:     "https://mcp.example/mcp",
	})
	if err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if ts.form.Get("grant_type") != "refresh_token" {
		t.Fatalf("grant_type = %q, want refresh_token", ts.form.Get("grant_type"))
	}
	if ts.form.Get("refresh_token") != refreshVal {
		t.Fatalf("refresh_token missing from the library-built form: %v", ts.form)
	}
	// x/oauth2 has no hook for extra refresh parameters; the adapter must still
	// keep RFC 8707 resource on the wire.
	if ts.form.Get("resource") != "https://mcp.example/mcp" {
		t.Fatalf("resource = %q, want the RFC 8707 resource on a refresh", ts.form.Get("resource"))
	}
	if ts.form.Get("client_secret") != secretVal {
		t.Fatalf("client_secret missing: %v", ts.form)
	}
	if tok.AccessToken != accessVal {
		t.Fatalf("accessToken = %q", tok.AccessToken)
	}
	if tok.RefreshToken != "sk-TESTONLY-refresh-2" { // privacy:allow — synthetic, not a credential
		t.Fatalf("refreshToken = %q, want the rotated value", tok.RefreshToken)
	}
	if tok.ExpiresAtMs != nowMs+600*1000 {
		t.Fatalf("expiresAtMs = %d, want %d", tok.ExpiresAtMs, nowMs+600*1000)
	}
}

func TestRefreshBasicAuthKeepsCredentialsInHeader(t *testing.T) {
	ts := newTokenServer(t, 200, `{"access_token":"a","token_type":"Bearer","expires_in":60}`)
	s := testService(ts.Client())
	if _, err := s.Refresh(context.Background(), RefreshRequest{
		TokenURL:     ts.URL + "/token",
		RefreshToken: refreshVal,
		ClientID:     "client-1",
		ClientSecret: secretVal,
		AuthMethod:   "client_secret_basic",
	}); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if !strings.HasPrefix(ts.auth, "Basic ") {
		t.Fatalf("Authorization = %q, want Basic", ts.auth)
	}
	if ts.form.Get("client_secret") != "" {
		t.Fatal("client_secret_basic must not leak the secret into the form")
	}
	if ts.form.Get("resource") != "" {
		t.Fatalf("resource = %q, want none when the caller sends none", ts.form.Get("resource"))
	}
}

func TestTokenErrorKeepsStatusAndCodeButNotBody(t *testing.T) {
	ts := newTokenServer(t, 400, `{"error":"invalid_grant","error_description":"`+secretVal+`"}`)
	s := testService(ts.Client())
	_, err := s.ExchangeCode(context.Background(), ExchangeRequest{
		TokenURL:     ts.URL + "/token",
		Code:         "code-1",
		RedirectURI:  "https://panel.example/cb",
		CodeVerifier: "verifier-value",
		ClientID:     "client-1",
		ClientSecret: secretVal,
	})
	if err == nil {
		t.Fatal("a 400 token response must fail")
	}
	msg := err.Error()
	if strings.Contains(msg, secretVal) || strings.Contains(msg, "error_description") {
		t.Fatalf("error echoes the response body: %q", msg)
	}
	var se *StatusError
	if !errors.As(err, &se) {
		t.Fatalf("error = %q, want a StatusError", msg)
	}
	if se.Status != 400 || se.Code != "invalid_grant" {
		t.Fatalf("status/code = %d/%q, want 400/invalid_grant", se.Status, se.Code)
	}
}

func TestRegisterClientMapsMetadataAndResponse(t *testing.T) {
	var got map[string]any
	var status int
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status++
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &got)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"client_id":"dcr-1","client_secret":"`+secretVal+`","token_endpoint_auth_method":"client_secret_basic"}`)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	reg, err := s.RegisterClient(context.Background(), RegistrationRequest{
		RegistrationURL: ts.URL + "/register",
		RedirectURI:     "https://panel.example/mcp/oauth/callback",
		ClientName:      "AgentFacade MCP OAuth",
		AuthMethod:      "none",
		GrantTypes:      []string{"authorization_code", "refresh_token"},
		ResponseTypes:   []string{"code"},
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if got["token_endpoint_auth_method"] != "none" {
		t.Fatalf("token_endpoint_auth_method = %v, want the caller's value", got["token_endpoint_auth_method"])
	}
	if redirects, _ := got["redirect_uris"].([]any); len(redirects) != 1 || redirects[0] != "https://panel.example/mcp/oauth/callback" {
		t.Fatalf("redirect_uris = %v", got["redirect_uris"])
	}
	if reg.ClientID != "dcr-1" || reg.ClientSecret != secretVal || reg.AuthMethod != "client_secret_basic" {
		t.Fatalf("registration = %+v", reg)
	}
	if status != 1 {
		t.Fatalf("registration requests = %d, want 1", status)
	}
}

func TestRegisterClientRejectsUnknownExtraMetadata(t *testing.T) {
	s := testService(&http.Client{})
	_, err := s.RegisterClient(context.Background(), RegistrationRequest{
		RegistrationURL: "https://auth.example/register",
		RedirectURI:     "https://panel.example/cb",
		ExtraMetadata:   map[string]string{"invented_field": "x"},
	})
	if !errors.Is(err, ErrUnsupportedMetadata) {
		t.Fatalf("err = %v, want ErrUnsupportedMetadata (never a silent drop)", err)
	}
}

func TestRegisterClientErrorCodeOnly(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(400)
		io.WriteString(w, `{"error":"invalid_redirect_uri","error_description":"`+secretVal+`"}`)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	_, err := s.RegisterClient(context.Background(), RegistrationRequest{
		RegistrationURL: ts.URL + "/register",
		RedirectURI:     "https://panel.example/cb",
	})
	if err == nil {
		t.Fatal("a rejected registration must fail")
	}
	if strings.Contains(err.Error(), secretVal) {
		t.Fatalf("error echoes the registration body: %q", err)
	}
	var se *StatusError
	if !errors.As(err, &se) || se.Code != "invalid_redirect_uri" {
		t.Fatalf("err = %v, want a StatusError with invalid_redirect_uri", err)
	}
}

// resourceServer serves a protected resource plus its RFC 9728 metadata.
type resourceServer struct {
	*httptest.Server
	requests  []string
	resDoc    func(resourceURL string) map[string]any
	challenge bool
}

func newResourceServer(t *testing.T, challenge bool, resDoc func(string) map[string]any) *resourceServer {
	t.Helper()
	rs := &resourceServer{challenge: challenge, resDoc: resDoc}
	rs.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rs.requests = append(rs.requests, r.URL.Path)
		if r.URL.Path == "/mcp" {
			if rs.challenge {
				w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+rs.URL+`/prm"`) // privacy:allow — synthetic header
				w.WriteHeader(401)
				io.WriteString(w, `{"error":"unauthorized"}`)
				return
			}
			w.WriteHeader(404)
			io.WriteString(w, `{"error":"not_found"}`)
			return
		}
		doc := rs.resDoc(rs.URL + "/mcp")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(doc)
	}))
	t.Cleanup(rs.Close)
	return rs
}

func TestDiscoverProtectedResourcePrefersChallenge(t *testing.T) {
	rs := newResourceServer(t, true, func(resourceURL string) map[string]any {
		return map[string]any{
			"resource":              resourceURL,
			"authorization_servers": []string{resourceURL + "/auth"},
			"scopes_supported":      []string{"mcp.read"},
		}
	})
	s := testService(rs.Client())
	got, err := s.DiscoverProtectedResource(context.Background(), rs.URL+"/mcp")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if got.URL != rs.URL+"/prm" {
		t.Fatalf("metadata url = %q, want the 401 challenge's resource_metadata URL", got.URL)
	}
	if got.Metadata["resource"] != rs.URL+"/mcp" {
		t.Fatalf("resource = %v", got.Metadata["resource"])
	}
	servers, _ := got.Metadata["authorization_servers"].([]any)
	if len(servers) != 1 || servers[0] != rs.URL+"/mcp/auth" {
		t.Fatalf("authorization_servers = %v", got.Metadata["authorization_servers"])
	}
	if want := []string{"/mcp", "/prm"}; !sameStrings(rs.requests, want) {
		t.Fatalf("requests = %v, want the challenge probe then the challenged document only", rs.requests)
	}
}

func TestDiscoverProtectedResourceWellKnownFallback(t *testing.T) {
	rs := newResourceServer(t, false, func(resourceURL string) map[string]any {
		return map[string]any{
			"resource":              resourceURL,
			"authorization_servers": []string{resourceURL + "/auth"},
		}
	})
	s := testService(rs.Client())
	got, err := s.DiscoverProtectedResource(context.Background(), rs.URL+"/mcp")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if got.URL != rs.URL+"/.well-known/oauth-protected-resource/mcp" {
		t.Fatalf("metadata url = %q, want the path-insertion well-known document", got.URL)
	}
	if got.Metadata["resource"] != rs.URL+"/mcp" {
		t.Fatalf("resource = %v", got.Metadata["resource"])
	}
	found := false
	for _, p := range rs.requests {
		if p == "/.well-known/oauth-protected-resource/mcp" {
			found = true
		}
		if p == "/prm" {
			t.Fatalf("requests = %v, must not touch a challenge document when there was no challenge", rs.requests)
		}
	}
	if !found {
		t.Fatalf("requests = %v, want the path-insertion well-known document", rs.requests)
	}
}

func TestDiscoverProtectedResourceMismatchIsDistinguishable(t *testing.T) {
	rs := newResourceServer(t, false, func(string) map[string]any {
		return map[string]any{
			"resource":              "https://other.example/mcp",
			"authorization_servers": []string{"https://other.example/auth"},
		}
	})
	s := testService(rs.Client())
	_, err := s.DiscoverProtectedResource(context.Background(), rs.URL+"/mcp")
	if !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("err = %v, want ErrResourceMismatch for a document minted for another resource", err)
	}
}

func TestDiscoverProtectedResourceUnavailable(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	_, err := s.DiscoverProtectedResource(context.Background(), ts.URL+"/mcp")
	if !errors.Is(err, ErrMetadataUnavailable) {
		t.Fatalf("err = %v, want ErrMetadataUnavailable when nothing answers", err)
	}
}

func TestDiscoverProtectedResourceSkipsCandidateWithoutAuthorizationServers(t *testing.T) {
	var serverURL string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/oauth-protected-resource/mcp":
			// RFC 9728 makes authorization_servers optional; this candidate
			// cannot drive a login, so discovery must try the root document.
			fmt.Fprintf(w, `{"resource":%q}`, serverURL+"/mcp")
		case "/.well-known/oauth-protected-resource":
			fmt.Fprintf(w, `{"resource":%q,"authorization_servers":[%q]}`, serverURL+"/mcp", serverURL+"/auth")
		default:
			w.WriteHeader(404)
		}
	}))
	defer ts.Close()
	serverURL = ts.URL
	s := testService(ts.Client())
	got, err := s.DiscoverProtectedResource(context.Background(), ts.URL+"/mcp")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if got.URL != ts.URL+"/.well-known/oauth-protected-resource" {
		t.Fatalf("metadata url = %q, want the root document after skipping the empty candidate", got.URL)
	}
	servers, _ := got.Metadata["authorization_servers"].([]any)
	if len(servers) != 1 || servers[0] != ts.URL+"/auth" {
		t.Fatalf("authorization_servers = %v", got.Metadata["authorization_servers"])
	}
}

// newAuthServer serves authorization server metadata at paths. The document is
// built from the live host, so its issuer names the server actually dialed: a
// fixed placeholder URL would describe a different authorization server.
func newAuthServer(t *testing.T, paths []string, doc func(host string) map[string]any) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, p := range paths {
			if r.URL.Path == p && doc != nil {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(doc(r.Host))
				return
			}
		}
		w.WriteHeader(404)
	}))
	t.Cleanup(ts.Close)
	return ts
}

func authDoc(issuer string) map[string]any {
	return map[string]any{
		"issuer":                           issuer,
		"authorization_endpoint":           issuer + "/authorize",
		"token_endpoint":                   issuer + "/token",
		"jwks_uri":                         issuer + "/jwks",
		"response_types_supported":         []string{"code"},
		"code_challenge_methods_supported": []string{"S256"},
	}
}

func TestDiscoverAuthorizationServerAppendedWellKnownForm(t *testing.T) {
	// MCP-era authorization servers publish the appended form
	// (issuer + /.well-known/oauth-authorization-server) instead of RFC 8414's
	// path-inserted one; discovery must reach either spelling.
	ts := newAuthServer(t, []string{"/auth/.well-known/oauth-authorization-server"}, func(host string) map[string]any {
		return authDoc("http://" + host + "/auth")
	})
	s := testService(ts.Client())
	got, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if got["issuer"] != ts.URL+"/auth" {
		t.Fatalf("issuer = %v", got["issuer"])
	}
	if got["token_endpoint"] != ts.URL+"/auth/token" {
		t.Fatalf("token_endpoint = %v", got["token_endpoint"])
	}
}

func TestDiscoverAuthorizationServerRejectsIssuerMismatch(t *testing.T) {
	ts := newAuthServer(t, []string{"/auth/.well-known/oauth-authorization-server"}, func(string) map[string]any {
		// The document is served by this server but claims a different issuer:
		// accepting it would let the token endpoint of a foreign issuer in.
		return authDoc("https://attacker.example")
	})
	s := testService(ts.Client())
	got, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if err == nil {
		t.Fatalf("metadata whose issuer does not match the discovery URL must be refused, got %v", got)
	}
	if !errors.Is(err, ErrMetadataUnavailable) {
		t.Fatalf("err = %v, want ErrMetadataUnavailable", err)
	}
	if got != nil {
		if ep, _ := got["token_endpoint"].(string); ep != "" {
			t.Fatalf("mismatched metadata leaked a token endpoint: %v", got)
		}
	}
}

func TestDiscoverAuthorizationServerUnavailable(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	_, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if !errors.Is(err, ErrMetadataUnavailable) {
		t.Fatalf("err = %v, want ErrMetadataUnavailable", err)
	}
}

// captureTransport records the last 2xx well-known body and URL, the way
// pluginrt feeds RawMetadata.
type captureTransport struct {
	base http.RoundTripper
	raw  []byte
	url  string
}

func (c *captureTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := c.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		return resp, err
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && strings.Contains(req.URL.Path, "/.well-known/") {
		body, rerr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if rerr != nil {
			return nil, rerr
		}
		c.raw = body
		c.url = req.URL.String()
		resp.Body = io.NopCloser(strings.NewReader(string(body)))
	}
	return resp, nil
}

func TestDiscoverAuthorizationServerKeepsHandoffExtension(t *testing.T) {
	ts := newAuthServer(t, []string{"/auth/.well-known/oauth-authorization-server"}, func(host string) map[string]any {
		doc := authDoc("http://" + host + "/auth")
		doc["authorization_handoff_endpoint"] = "http://" + host + "/auth/handoff"
		return doc
	})
	cap := &captureTransport{}
	s := New(Options{
		Client:      &http.Client{Transport: cap},
		Now:         func() time.Time { return time.UnixMilli(nowMs) },
		RawMetadata: func() ([]byte, string) { return cap.raw, cap.url },
	})
	got, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	// The SDK type does not model this field; dropping it would cost the login
	// the only completion path a browser-less gateway has.
	if got["authorization_handoff_endpoint"] != ts.URL+"/auth/handoff" {
		t.Fatalf("authorization_handoff_endpoint = %v, want the extension preserved", got["authorization_handoff_endpoint"])
	}
	if got["issuer"] != ts.URL+"/auth" {
		t.Fatalf("issuer = %v", got["issuer"])
	}
}

func TestDiscoverAuthorizationServerDropsUnusableHandoff(t *testing.T) {
	ts := newAuthServer(t, []string{"/auth/.well-known/oauth-authorization-server"}, func(host string) map[string]any {
		doc := authDoc("http://" + host + "/auth")
		doc["authorization_handoff_endpoint"] = "file:///etc/passwd"
		return doc
	})
	cap := &captureTransport{}
	s := New(Options{Client: &http.Client{Transport: cap}, RawMetadata: func() ([]byte, string) { return cap.raw, cap.url }})
	got, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if _, ok := got["authorization_handoff_endpoint"]; ok {
		t.Fatalf("non-http handoff endpoint must be dropped, got %v", got["authorization_handoff_endpoint"])
	}
}

func TestDiscoverAuthorizationServerDropsCrossOriginHandoff(t *testing.T) {
	ts := newAuthServer(t, []string{"/auth/.well-known/oauth-authorization-server"}, func(host string) map[string]any {
		doc := authDoc("http://" + host + "/auth")
		doc["authorization_handoff_endpoint"] = "https://other.example/auth/handoff"
		return doc
	})
	cap := &captureTransport{}
	s := New(Options{
		Client:      &http.Client{Transport: cap},
		RawMetadata: func() ([]byte, string) { return cap.raw, cap.url },
	})
	got, err := s.DiscoverAuthorizationServer(context.Background(), ts.URL+"/auth")
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if _, ok := got["authorization_handoff_endpoint"]; ok {
		t.Fatalf("cross-origin handoff endpoint must be dropped, got %v", got["authorization_handoff_endpoint"])
	}
}

func TestExchangeCodeRejectsUnknownAuthMethod(t *testing.T) {
	s := testService(&http.Client{})
	_, err := s.ExchangeCode(context.Background(), ExchangeRequest{
		TokenURL:     "https://auth.example/token",
		Code:         "code-1",
		RedirectURI:  "https://panel.example/cb",
		CodeVerifier: "verifier-value",
		ClientID:     "client-1",
		AuthMethod:   "private_key_jwt",
	})
	if !errors.Is(err, ErrConfig) {
		t.Fatalf("err = %v, want ErrConfig for an unsupported auth method", err)
	}
}

func TestNewRequiresClient(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("New without a client must panic instead of using http.DefaultClient")
		}
	}()
	New(Options{})
}

func TestRegisterClientAccepts201(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		io.WriteString(w, `{"client_id":"dcr-201","token_endpoint_auth_method":"none"}`)
	}))
	defer ts.Close()
	reg, err := testService(ts.Client()).RegisterClient(context.Background(), RegistrationRequest{
		RegistrationURL: ts.URL + "/register",
		RedirectURI:     "https://panel.example/cb",
	})
	if err != nil {
		t.Fatalf("register 201: %v", err)
	}
	if reg.ClientID != "dcr-201" {
		t.Fatalf("client id = %q", reg.ClientID)
	}
}

func TestAuthorizationURLIsBuiltByXoauth2(t *testing.T) {
	s := testService(&http.Client{})
	raw, err := s.AuthorizationURL(AuthorizationRequest{
		AuthorizationEndpoint: "https://auth.example/authorize",
		ClientID:              "client-1",
		RedirectURI:           "https://panel.example/mcp/oauth/callback",
		State:                 "state-1",
		CodeChallenge:         "challenge-1",
		Resource:              "https://mcp.example/mcp",
		Scope:                 "mcp.read",
		ExtraParams:           map[string]string{"prompt": "consent"},
	})
	if err != nil {
		t.Fatalf("authorization url: %v", err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("url: %v", err)
	}
	if u.Host != "auth.example" || u.Path != "/authorize" {
		t.Fatalf("endpoint = %s", u)
	}
	q := u.Query()
	for key, want := range map[string]string{
		"response_type":         "code",
		"client_id":             "client-1",
		"redirect_uri":          "https://panel.example/mcp/oauth/callback",
		"state":                 "state-1",
		"code_challenge":        "challenge-1",
		"code_challenge_method": "S256",
		"resource":              "https://mcp.example/mcp",
		"scope":                 "mcp.read",
		"prompt":                "consent",
	} {
		if q.Get(key) != want {
			t.Fatalf("%s = %q, want %q (query %v)", key, q.Get(key), want, q)
		}
	}
}

func TestAuthorizationURLRequiresChallengeAndEndpoint(t *testing.T) {
	s := testService(&http.Client{})
	if _, err := s.AuthorizationURL(AuthorizationRequest{ClientID: "c", AuthorizationEndpoint: "https://a.example/x"}); !errors.Is(err, ErrConfig) {
		t.Fatalf("err = %v, want ErrConfig for a missing code challenge", err)
	}
	if _, err := s.AuthorizationURL(AuthorizationRequest{ClientID: "c", CodeChallenge: "x", AuthorizationEndpoint: "/relative"}); !errors.Is(err, ErrConfig) {
		t.Fatalf("err = %v, want ErrConfig for a relative endpoint", err)
	}
}

func TestDeviceAuthorizeAndToken(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/device") {
			io.WriteString(w, `{"device_code":"dc-1","user_code":"uc-1","verification_uri":"https://auth.example/device","expires_in":600,"interval":5}`)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		form, _ := url.ParseQuery(string(raw))
		if form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:device_code" {
			w.WriteHeader(400)
			io.WriteString(w, `{"error":"invalid_grant"}`)
			return
		}
		io.WriteString(w, `{"access_token":"a","token_type":"Bearer","expires_in":300}`)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	auth, err := s.DeviceAuthorize(context.Background(), DeviceAuthorizeRequest{
		DeviceAuthorizationEndpoint: ts.URL + "/device",
		ClientID:                    "client-1",
	})
	if err != nil {
		t.Fatalf("device authorize: %v", err)
	}
	if auth.DeviceCode != "dc-1" || auth.UserCode != "uc-1" {
		t.Fatalf("device code pair = %+v", auth)
	}
	if auth.ExpiresAtMs <= nowMs {
		t.Fatalf("expiresAtMs = %d, want a host-clock expiry", auth.ExpiresAtMs)
	}
	tok, err := s.DeviceAccessToken(context.Background(), DeviceAccessTokenRequest{
		TokenURL:   ts.URL + "/token",
		DeviceCode: auth.DeviceCode,
		ClientID:   "client-1",
	})
	if err != nil {
		t.Fatalf("device token: %v", err)
	}
	if tok.AccessToken != "a" || tok.ExpiresAtMs != nowMs+300*1000 {
		t.Fatalf("token = %+v", tok)
	}
}

func TestDeviceAuthorizeAndPollExtrasHeadersAndSinglePoll(t *testing.T) {
	var deviceForm, tokenForm url.Values
	var deviceUA, tokenUA string
	polls := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/device") {
			deviceForm, _ = url.ParseQuery(string(raw))
			deviceUA = r.Header.Get("User-Agent")
			io.WriteString(w, `{"device_code":"dc-1","user_code":"uc-1","verification_uri":"https://auth.example/device","expires_in":600,"interval":5}`)
			return
		}
		polls++
		tokenForm, _ = url.ParseQuery(string(raw))
		tokenUA = r.Header.Get("User-Agent")
		if polls == 1 {
			w.WriteHeader(400)
			io.WriteString(w, `{"error":"authorization_pending"}`)
			return
		}
		io.WriteString(w, `{"access_token":"a","refresh_token":"r","token_type":"Bearer","expires_in":300,"org_id":"org-1","status":"approved"}`)
	}))
	defer ts.Close()
	s := testService(ts.Client())
	auth, err := s.DeviceAuthorize(context.Background(), DeviceAuthorizeRequest{
		DeviceAuthorizationEndpoint: ts.URL + "/device",
		ClientID:                    "client-1",
		Scope:                       "s1",
		ExtraParams:                 map[string]string{"audience": "aud-1", "code_challenge": "ch-1", "code_challenge_method": "S256"},
		Headers:                     map[string]string{"User-Agent": "vendor-cli"},
	})
	if err != nil {
		t.Fatalf("device authorize: %v", err)
	}
	if auth.ExpiresIn != 600 || auth.ExpiresAtMs != nowMs+600*1000 {
		t.Fatalf("expiry = %d/%d, want exact 600s on host clock", auth.ExpiresIn, auth.ExpiresAtMs)
	}
	if deviceUA != "vendor-cli" || deviceForm.Get("audience") != "aud-1" || deviceForm.Get("code_challenge") != "ch-1" || deviceForm.Get("code_challenge_method") != "S256" {
		t.Fatalf("device request = ua %q form %v", deviceUA, deviceForm)
	}
	started := time.Now()
	_, err = s.DeviceAccessToken(context.Background(), DeviceAccessTokenRequest{
		TokenURL:    ts.URL + "/token",
		DeviceCode:  "dc-1",
		ClientID:    "client-1",
		ExtraParams: map[string]string{"code_verifier": "verifier-1"},
		Headers:     map[string]string{"User-Agent": "vendor-cli"},
	})
	var se *StatusError
	if !errors.As(err, &se) || se.Status != 400 || se.Code != "authorization_pending" {
		t.Fatalf("first poll err = %v, want 400 authorization_pending", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("single poll waited %v; it must not loop or sleep", elapsed)
	}
	if tokenUA != "vendor-cli" || tokenForm.Get("code_verifier") != "verifier-1" || tokenForm.Get("device_code") != "dc-1" {
		t.Fatalf("token request = ua %q form %v", tokenUA, tokenForm)
	}
	tok, err := s.DeviceAccessToken(context.Background(), DeviceAccessTokenRequest{
		TokenURL:   ts.URL + "/token",
		DeviceCode: "dc-1",
		ClientID:   "client-1",
	})
	if err != nil {
		t.Fatalf("second poll: %v", err)
	}
	if tok.AccessToken != "a" || tok.RefreshToken != "r" || tok.ExpiresAtMs != nowMs+300*1000 {
		t.Fatalf("token = %+v", tok)
	}
	if tok.Extra["org_id"] != "org-1" || tok.Extra["status"] != "approved" {
		t.Fatalf("extra = %v, want provider extension fields", tok.Extra)
	}
}

func sameStrings(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}
