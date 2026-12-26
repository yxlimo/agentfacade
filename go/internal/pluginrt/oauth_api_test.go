package pluginrt

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

// These tests drive host.oauth through a real moejs plugin call: the JS surface
// (promises, camelCase params/results), the sandboxed client and the host clock
// injection all matter, so a Go-only unit test would miss them.

const oauthTestNowMs = 1_700_000_000_000

// oauthProbePlugin exposes the whole host.oauth surface as one hook. It reads the
// runtime global `host` instead of taking it as a parameter, because that is what
// a real plugin does.
const oauthProbePlugin = `
export const manifest = { id: "oauthprobe", api: "^1", platforms: [{ kind: "oauthprobe", label: "OAuth Probe", allowedHosts: ["*"] }] };
export async function run(_ctx, input) {
  const out = {};
  // every member must hand back a thenable, not a plain value
  const pending = host.oauth.pkce();
  out.thenable = typeof pending.then === "function";
  out.pkce = await pending;
  if (input.discover) {
    const pr = await host.oauth.discoverProtectedResource({ serverUrl: input.serverUrl });
    out.resource = pr;
    const meta = await host.oauth.discoverAuthorizationServer({ issuer: input.issuer });
    out.meta = meta;
    out.authorizationUrl = await host.oauth.authorizationUrl({
      authorizationEndpoint: meta.authorization_endpoint,
      clientId: input.clientId || "dcr-1",
      redirectUri: input.redirectUri,
      state: input.state,
      codeChallenge: out.pkce.challenge,
      resource: pr.metadata.resource,
      scope: "mcp.read",
      extraParams: { prompt: "consent" },
    });
  }
  if (input.register) {
    out.registration = await host.oauth.registerClient({
      registrationUrl: input.registrationUrl,
      redirectUri: input.redirectUri,
      clientName: "AgentFacade MCP OAuth",
      authMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
    });
  }
  if (input.exchange) {
    try {
      out.token = await host.oauth.exchangeCode(input.exchange);
    } catch (e) {
      out.error = String((e && e.message) || e);
    }
  }
  if (input.refresh) {
    try {
      out.refreshed = await host.oauth.refresh(input.refresh);
    } catch (e) {
      out.refreshError = String((e && e.message) || e);
    }
  }
  return out;
}
`

// hostUnboundPlugin exercises the primitives a namespace addition must not
// disturb, next to the new one.
const hostUnboundPlugin = `
export const manifest = { id: "primitivesprobe", api: "^1", allowedHosts: ["127.0.0.1", "localhost"], configFields: [{ key: "CFG_KEY", label: "Cfg", type: "string" }] };
export async function run(_ctx, input) {
  const resp = await fetch(input.url);
  const fetched = { status: resp.status, body: await resp.text() };
  await host.store.account.set("k", { v: 1 });
  const stored = await host.store.account.get("k");
  const cfg = host.config.get("CFG_KEY");
  const digest = host.crypto.sha256("abc");
  const now = host.now();
  const pkce = await host.oauth.pkce();
  return { fetched, stored, cfg, digest, now, challenge: pkce.challenge, verifier: pkce.verifier };
}
`

// oauthFakeServer serves one MCP resource, its RFC 9728 metadata, an RFC 8414
// authorization server document (with the non-standard handoff extension) and a
// token endpoint that records the forms it receives.
type oauthFakeServer struct {
	*httptest.Server
	forms    []map[string]string
	auth     []string
	requests []string
}

func newOAuthFakeServer(t *testing.T) *oauthFakeServer {
	t.Helper()
	f := &oauthFakeServer{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.requests = append(f.requests, r.URL.Path)
		switch r.URL.Path {
		case "/mcp":
			w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+f.URL+`/prm"`) // privacy:allow — synthetic header
			w.WriteHeader(401)
			io.WriteString(w, `{"error":"unauthorized"}`)
		case "/prm":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"resource":%q,"authorization_servers":[%q],"scopes_supported":["mcp.read"]}`,
				f.URL+"/mcp", f.URL+"/auth")
		case "/auth/.well-known/oauth-authorization-server":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q,"registration_endpoint":%q,"jwks_uri":%q,"response_types_supported":["code"],"authorization_handoff_endpoint":%q}`,
				f.URL+"/auth", f.URL+"/auth/authorize", f.URL+"/auth/token",
				f.URL+"/auth/register", f.URL+"/auth/jwks", f.URL+"/auth/handoff")
		case "/auth/register":
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"client_id":"dcr-1","token_endpoint_auth_method":"none"}`)
		case "/auth/token":
			raw, _ := io.ReadAll(r.Body)
			values, _ := url.ParseQuery(string(raw))
			form := map[string]string{}
			for key := range values {
				form[key] = values.Get(key)
			}
			f.forms = append(f.forms, form)
			f.auth = append(f.auth, r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			if form["grant_type"] == "refresh_token" {
				io.WriteString(w, `{"access_token":"sk-TESTONLY-refreshed","refresh_token":"sk-TESTONLY-refresh-2","token_type":"Bearer","expires_in":600}`) // privacy:allow
				return
			}
			if form["code"] == "code-bad" {
				// The body carries a value that must never reach the plugin's
				// error text.
				w.WriteHeader(400)
				io.WriteString(w, `{"error":"invalid_grant","error_description":"sk-TESTONLY-leaked"}`) // privacy:allow
				return
			}
			io.WriteString(w, `{"access_token":"sk-TESTONLY-access","refresh_token":"sk-TESTONLY-refresh","token_type":"Bearer","expires_in":3600,"scope":"mcp.read"}`) // privacy:allow
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.Close)
	return f
}

// buildOAuthHost writes the probe plugin and returns a host with the requested
// sandbox switches and clock.
func buildOAuthHost(t *testing.T, source string, opts HostOptions) *Host {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	if opts.Now == nil {
		opts.Now = func() time.Time { return time.UnixMilli(oauthTestNowMs) }
	}
	h := NewHost([]string{dir}, opts)
	return h
}

func callProbe(t *testing.T, h *Host, hook string, args ...any) map[string]any {
	t.Helper()
	return callHook(t, h, "oauthprobe", hook, args...)
}

func callHook(t *testing.T, h *Host, pluginID, hook string, args ...any) map[string]any {
	t.Helper()
	var input any
	if len(args) > 0 {
		input = args[0]
	}
	raw, err := h.CallHook(context.Background(), pluginID, "", hook, input)
	if err != nil {
		for _, p := range h.List() {
			t.Logf("registered plugin %q state=%s path=%s err=%v", p.Manifest.ID, p.State, p.Path, p.Err)
		}
		t.Fatalf("%s/%s call: %v", pluginID, hook, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("%s/%s result is not an object: %v (%s)", pluginID, hook, err, raw)
	}
	return out
}

func TestHostOAuthPKCEIsAPromiseAndMatchesXoauth2(t *testing.T) {
	f := newOAuthFakeServer(t)
	h := buildOAuthHost(t, oauthProbePlugin, HostOptions{AllowInternal: true})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	out := callProbe(t, h, "run", map[string]any{"serverUrl": f.URL + "/mcp"})
	if out["thenable"] != true {
		t.Fatalf("host.oauth.pkce() must return a thenable, got %v", out["thenable"])
	}
	pkce, _ := out["pkce"].(map[string]any)
	verifier, _ := pkce["verifier"].(string)
	challenge, _ := pkce["challenge"].(string)
	if pkce["method"] != "S256" {
		t.Fatalf("method = %v, want S256", pkce["method"])
	}
	if len(verifier) < 43 {
		t.Fatalf("verifier too short: %d", len(verifier))
	}
	if want := oauth2.S256ChallengeFromVerifier(verifier); challenge != want {
		t.Fatalf("challenge = %q, want x/oauth2 S256 %q", challenge, want)
	}
}

func TestHostOAuthDiscoveryAuthorizationURLAndExchange(t *testing.T) {
	f := newOAuthFakeServer(t)
	h := buildOAuthHost(t, oauthProbePlugin, HostOptions{AllowInternal: true, Store: &memProbeStore{}})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	ctxArg := map[string]any{
		"discover":        true,
		"serverUrl":       f.URL + "/mcp",
		"issuer":          f.URL + "/auth",
		"redirectUri":     "https://panel.example/mcp/oauth/callback",
		"state":           "state-1",
		"register":        true,
		"registrationUrl": f.URL + "/auth/register",
		"exchange": map[string]any{
			"tokenUrl":     f.URL + "/auth/token",
			"code":         "code-1",
			"redirectUri":  "https://panel.example/mcp/oauth/callback",
			"codeVerifier": "verifier-value",
			"clientId":     "dcr-1",
			"resource":     f.URL + "/mcp",
		},
		"refresh": map[string]any{
			"tokenUrl":     f.URL + "/auth/token",
			"refreshToken": "sk-TESTONLY-refresh", // privacy:allow
			"clientId":     "dcr-1",
			"resource":     f.URL + "/mcp",
		},
	}
	out := callProbe(t, h, "run", ctxArg)

	resource, _ := out["resource"].(map[string]any)
	if resource["url"] != f.URL+"/prm" {
		t.Fatalf("protected resource metadata url = %v, want the 401 challenge URL", resource["url"])
	}
	if resource["metadata"].(map[string]any)["resource"] != f.URL+"/mcp" {
		t.Fatalf("resource = %v", resource["metadata"])
	}
	authMeta, _ := out["meta"].(map[string]any)
	if authMeta["token_endpoint"] != f.URL+"/auth/token" {
		t.Fatalf("token_endpoint = %v", authMeta["token_endpoint"])
	}
	// The SDK metadata type has no handoff field: the host must keep it from the
	// raw document or the login has no browser-less completion path.
	if authMeta["authorization_handoff_endpoint"] != f.URL+"/auth/handoff" {
		t.Fatalf("authorization_handoff_endpoint = %v, want the extension preserved", authMeta["authorization_handoff_endpoint"])
	}

	rawURL, _ := out["authorizationUrl"].(string)
	for _, want := range []string{
		"response_type=code",
		"client_id=dcr-1",
		"redirect_uri=https%3A%2F%2Fpanel.example%2Fmcp%2Foauth%2Fcallback",
		"code_challenge_method=S256",
		"state=state-1",
		"resource=" + urlEncode(f.URL+"/mcp"),
	} {
		if !strings.Contains(rawURL, want) {
			t.Fatalf("authorization url %q is missing %q", rawURL, want)
		}
	}

	registration, _ := out["registration"].(map[string]any)
	if registration["clientId"] != "dcr-1" {
		t.Fatalf("registered client = %v", registration)
	}

	exchange := f.forms[0]
	if exchange["grant_type"] != "authorization_code" || exchange["code"] != "code-1" {
		t.Fatalf("exchange form = %v", exchange)
	}
	if exchange["code_verifier"] != "verifier-value" {
		t.Fatalf("code_verifier = %q", exchange["code_verifier"])
	}
	if exchange["resource"] != f.URL+"/mcp" {
		t.Fatalf("resource = %q, want the RFC 8707 resource", exchange["resource"])
	}
	token, _ := out["token"].(map[string]any)
	if token["accessToken"] != "sk-TESTONLY-access" { // privacy:allow
		t.Fatalf("token = %v", token)
	}
	if token["expiresAtMs"] != float64(oauthTestNowMs+3600*1000) {
		t.Fatalf("expiresAtMs = %v, want the injected host clock base", token["expiresAtMs"])
	}

	refreshForm := f.forms[1]
	if refreshForm["grant_type"] != "refresh_token" {
		t.Fatalf("refresh form = %v", refreshForm)
	}
	// x/oauth2 has no public API for extra refresh parameters; the host adapter
	// must still keep the RFC 8707 resource on the wire.
	if refreshForm["resource"] != f.URL+"/mcp" {
		t.Fatalf("refresh resource = %q, want it injected into the library-built form", refreshForm["resource"])
	}
	refreshed, _ := out["refreshed"].(map[string]any)
	if refreshed["accessToken"] != "sk-TESTONLY-refreshed" { // privacy:allow
		t.Fatalf("refreshed = %v", refreshed)
	}
	if refreshed["refreshToken"] != "sk-TESTONLY-refresh-2" { // privacy:allow
		t.Fatalf("refresh rotation lost: %v", refreshed)
	}
	if refreshed["expiresAtMs"] != float64(oauthTestNowMs+600*1000) {
		t.Fatalf("refreshed expiresAtMs = %v", refreshed["expiresAtMs"])
	}
}

func TestHostOAuthTokenErrorDoesNotLeakTheResponseBody(t *testing.T) {
	f := newOAuthFakeServer(t)
	h := buildOAuthHost(t, oauthProbePlugin, HostOptions{AllowInternal: true})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	out := callProbe(t, h, "run", map[string]any{
		"exchange": map[string]any{
			"tokenUrl":     f.URL + "/auth/token",
			"code":         "code-bad",
			"redirectUri":  "https://panel.example/mcp/oauth/callback",
			"codeVerifier": "verifier-value",
			"clientId":     "dcr-1",
		},
	})
	msg, _ := out["error"].(string)
	if !strings.Contains(msg, "invalid_grant") {
		t.Fatalf("error = %q, want the OAuth error code", msg)
	}
	if strings.Contains(msg, "sk-TESTONLY-leaked") || strings.Contains(msg, "error_description") {
		t.Fatalf("error echoes the token response body: %q", msg)
	}
}

func TestHostOAuthRefusesTargetsOutsideTheSandbox(t *testing.T) {
	h := buildOAuthHost(t, oauthProbePlugin, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	// The plugin declares allowedHosts ["*"], so the manifest allowlist admits
	// everything; what must still refuse a loopback token endpoint is the SSRF
	// rule that AllowInternal (off here) gates.
	out := callProbe(t, h, "run", map[string]any{
		"exchange": map[string]any{
			"tokenUrl":     "http://127.0.0.1:9/token",
			"code":         "code-1",
			"redirectUri":  "https://panel.example/cb",
			"codeVerifier": "verifier-value",
			"clientId":     "c",
		},
	})
	msg, _ := out["error"].(string)
	if !strings.Contains(msg, "non-public address") {
		t.Fatalf("error = %q, want the SSRF refusal for a loopback token endpoint", msg)
	}
	// No dial may happen: a refused URL is a sandbox verdict, not a connection
	// failure, and an escape would show up as a dial error to the refused port.
	if strings.Contains(msg, "dial tcp") || strings.Contains(msg, "connection refused") {
		t.Fatalf("the request reached the network before the sandbox refused it: %q", msg)
	}
}

func TestHostOAuthRefusesHostsNotInTheManifestAllowlist(t *testing.T) {
	src := strings.Replace(oauthProbePlugin, `allowedHosts: ["*"]`, `allowedHosts: []`, 1)
	h := buildOAuthHost(t, src, HostOptions{AllowInternal: true})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	out := callProbe(t, h, "run", map[string]any{
		"exchange": map[string]any{
			// A public literal IP keeps the refusal in the allowlist branch: with
			// AllowInternal on, loopback/private targets are admitted even when
			// unlisted (the local-fake-upstream switch), so loopback would not
			// exercise this rule.
			"tokenUrl":     "http://192.0.2.10:9/token",
			"code":         "code-1",
			"redirectUri":  "https://panel.example/cb",
			"codeVerifier": "verifier-value",
			"clientId":     "c",
		},
	})
	msg, _ := out["error"].(string)
	if !strings.Contains(msg, "not in manifest allowedHosts") {
		t.Fatalf("error = %q, want the manifest allowlist refusal even with AllowInternal on", msg)
	}
}

// TestHostOAuthLeavesTheExistingPrimitivesIntact pins that adding the oauth
// namespace does not disturb the primitives plugins already rely on.
func TestHostOAuthLeavesTheExistingPrimitivesIntact(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(upstream.Close)
	cfgGet := func(context.Context, string, string) (json.RawMessage, error) {
		return json.RawMessage(`{"v":1}`), nil
	}
	h := buildOAuthHost(t, hostUnboundPlugin, HostOptions{
		AllowInternal: true,
		Store:         &memProbeStore{},
		ConfigGet:     cfgGet,
	})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	out := callHook(t, h, "primitivesprobe", "run", map[string]any{"url": upstream.URL + "/probe"})
	fetched, _ := out["fetched"].(map[string]any)
	if fetched["status"] != float64(200) {
		t.Fatalf("host.http.fetch status = %v, want 200 %v", fetched["status"], fetched)
	}
	stored, _ := out["stored"].(map[string]any)
	if stored["v"] != float64(1) {
		t.Fatalf("host.store round trip = %v", stored)
	}
	cfg, _ := out["cfg"].(map[string]any)
	if cfg["v"] != float64(1) {
		t.Fatalf("host.config.get = %v", cfg)
	}
	if out["digest"] != cryptoSHA256("abc") {
		t.Fatalf("host.crypto.sha256 = %v", out["digest"])
	}
	if out["now"] != float64(oauthTestNowMs) {
		t.Fatalf("host.now = %v, want the injected clock", out["now"])
	}
	verifier, _ := out["verifier"].(string)
	if out["challenge"] != oauth2.S256ChallengeFromVerifier(verifier) {
		t.Fatalf("host.oauth.pkce in the same call returned a mismatched pair")
	}
}

// memProbeStore is an in-memory StoreIface (plugin_store and secrets
// kept apart) so probe plugins' host.store calls behave like production
// instead of reading back null.
type memProbeStore struct {
	mu          sync.Mutex
	data        map[string]json.RawMessage
	secrets     map[string]json.RawMessage
	secretKinds map[string]string
}

func (s *memProbeStore) ns(pluginID, accountID, key string) string {
	if accountID == "" {
		accountID = "0"
	}
	return pluginID + "|" + accountID + "|" + key
}

func (s *memProbeStore) Get(_ context.Context, pluginID, accountID, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.data[s.ns(pluginID, accountID, key)]
	if len(v) == 0 {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *memProbeStore) Set(_ context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	s.mu.Lock()
	if s.data == nil {
		s.data = map[string]json.RawMessage{}
	}
	ns := s.ns(pluginID, accountID, key)
	next := v
	if updater != nil {
		cur := s.data[ns]
		if len(cur) == 0 {
			cur = json.RawMessage("null")
		}
		// The updater re-enters JS on this goroutine and nested store
		// calls may run before it returns, so the lock must not be held
		// across the callback or the nested read deadlocks
		s.mu.Unlock()
		computed, err := updater(cur)
		if err != nil {
			return nil, err
		}
		next = computed
		s.mu.Lock()
	}
	defer s.mu.Unlock()
	if len(next) == 0 {
		next = json.RawMessage("null")
	}
	s.data[ns] = append(json.RawMessage(nil), next...)
	return append(json.RawMessage(nil), next...), nil
}

func (s *memProbeStore) List(_ context.Context, pluginID, accountID, prefix string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	nsPrefix := s.ns(pluginID, accountID, "")
	out := []string{}
	for k := range s.data {
		if strings.HasPrefix(k, nsPrefix) {
			key := strings.TrimPrefix(k, nsPrefix)
			if strings.HasPrefix(key, prefix) {
				out = append(out, key)
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

func (s *memProbeStore) Delete(_ context.Context, pluginID, accountID, key string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ns := s.ns(pluginID, accountID, key)
	if _, ok := s.data[ns]; !ok {
		return false, nil
	}
	delete(s.data, ns)
	return true, nil
}

func (s *memProbeStore) SecretGet(_ context.Context, key string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.secrets[key]
	if len(v) == 0 {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (s *memProbeStore) SecretSet(_ context.Context, key, kind string, v json.RawMessage) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.secrets == nil {
		s.secrets = map[string]json.RawMessage{}
	}
	if len(v) == 0 || string(v) == "null" {
		delete(s.secrets, key)
		return json.RawMessage("null"), nil
	}
	s.secrets[key] = append(json.RawMessage(nil), v...)
	if s.secretKinds == nil {
		s.secretKinds = map[string]string{}
	}
	s.secretKinds[key] = kind
	return append(json.RawMessage(nil), v...), nil
}

func (s *memProbeStore) SecretDelete(_ context.Context, key string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.secrets[key]; !ok {
		return false, nil
	}
	delete(s.secrets, key)
	return true, nil
}

func urlEncode(s string) string {
	// url.Values.Encode would give the same spelling for these characters.
	replacer := strings.NewReplacer(":", "%3A", "/", "%2F")
	return replacer.Replace(s)
}
