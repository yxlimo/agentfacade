// Package mcpoauth is the gateway-core MCP OAuth 2.1 flow: protected
// resource discovery, authorization server discovery, client registration,
// PKCE, authorization URL building, code exchange, handoff polling and
// refresh rotation. The protocol mechanics stay in internal/oauth (the
// modelcontextprotocol/go-sdk and x/oauth2 adapters); this package owns
// only the login orchestration that used to live in the mcp-oauth plugin
// so an oauth MCP server needs no plugin at all
package mcpoauth

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/mcpoauth/profile"
	"agentfacade/internal/oauth"
	"agentfacade/internal/store"
)

// User-facing sentences, kept word-for-word from the plugin so the panel
// copy does not change when the flow moves into the core
const (
	msgMetadata       = "读取授权服务器元数据失败。"
	msgTokenFailed    = "换取令牌失败，请重新发起登录。"
	msgDenied         = "授权被拒绝或在浏览器里取消了。"
	msgGeneric        = "授权被拒绝或在浏览器里取消了。"
	msgResource       = "受保护资源声明的地址与目标 MCP 服务器不一致。"
	msgSandbox        = "该 OAuth 地址被宿主沙箱拒绝。"
	msgNoRegister     = "授权服务器没有可用的客户端注册方式，请在设置里配置 MCP_OAUTH_CLIENT_ID。"
	msgRegisterFailed = "动态客户端注册失败。"
	msgNoCallback     = "没有可用的回调地址：请从面板发起登录，或配置 MCP_OAUTH_REDIRECT_URI。"
	msgNoEndpoints    = "授权服务器元数据缺少授权或令牌端点。"
	msgNoServerURL    = "MCP 服务器没有配置上游地址，无法发起 OAuth 登录。"
	msgHandoffReject  = "授权服务拒绝了登录请求，请重新发起登录。"
	msgServerError    = "授权服务器返回了错误，请重新发起登录。"
)

// LoginWindowMs is how long one browser login stays valid
const LoginWindowMs = 10 * 60 * 1000

// expirySkewMs retires a token 30s early so clock drift never sends a
// token the upstream already considers dead
const expirySkewMs = 30 * 1000

// loopbackRedirectURI is the handoff-only fallback redirect URI. The port
// is explicit because some authorization servers refuse to match a
// portless localhost redirect URI against the value registered at DCR
const loopbackRedirectURI = "http://localhost:6450/mcp/oauth/callback"

// SessionKey is the secrets-row id of one account's OAuth session
func SessionKey(accountID string) string { return "session:provider:" + accountID }

// ClientCacheKey is the cache-row id of one account's client registration
// for one issuer; the account prefix keeps it inside the namespace the
// admin cleanup already sweeps on logout and mode switch
func ClientCacheKey(accountID, issuer string) string {
	return accountID + ":oauth:client:" + strings.TrimRight(issuer, "/")
}

// Store is the persistence face the core needs; *store.Store satisfies it
type Store interface {
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
	UpsertSecret(ctx context.Context, id, kind, data string) error
	DeleteSecret(ctx context.Context, id string) (int, error)
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
	SetCache(ctx context.Context, id, data string) error
	DeleteCache(ctx context.Context, id string) (int, error)
}

// ConfigLookup resolves one MCP_OAUTH_* key (env > DB config > unset is
// the caller's composition; a nil lookup falls back to the environment)
type ConfigLookup func(ctx context.Context, key string) string

// Options configures a Service
type Options struct {
	// Store persists sessions and client registrations; required for
	// Headers/Refresh and registration caching, tolerated nil by a pure
	// Begin against a preconfigured client (reads then miss)
	Store Store
	// Config resolves MCP_OAUTH_* keys; nil means environment only
	Config ConfigLookup
	// HTTPClient performs every OAuth HTTP request; nil means a client
	// with a 30s timeout. Tests inject the httptest server's client. The
	// client must reach the configured endpoints, so production passes
	// the ordinary transport: unlike plugin traffic there is no manifest
	// allowlist to bind, the endpoints come from discovery instead
	HTTPClient *http.Client
	// Now is the clock for expiry math and login windows; nil means time.Now
	Now func() time.Time
	// LoopbackRedirectURI is the explicit-port loopback fallback used when
	// the browser login carries no usable panel origin and no configured
	// redirect URI; empty means the package default on port 6450. The
	// wiring in cmd/server derives it from the listen port so the URI
	// registered at DCR matches the gateway that actually serves it
	LoopbackRedirectURI string
}

// Service is the core MCP OAuth flow. It is stateless apart from its
// options: each operation builds a fresh oauth.Service so the raw
// discovery capture oauth relies on for the handoff extension can never
// bleed across concurrent logins
type Service struct {
	store               Store
	config              ConfigLookup
	client              *http.Client
	now                 func() time.Time
	loopbackRedirectURI string
	// activeMu guards activeCallbacks, the in-memory table of pending
	// non-default profile logins whose fixed /callback route is live
	activeMu        sync.Mutex
	activeCallbacks map[string]activeCallback
}

// NewService builds a Service from opts
func NewService(opts Options) *Service {
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	cfg := opts.Config
	if cfg == nil {
		cfg = func(_ context.Context, key string) string { return os.Getenv(key) }
	}
	return &Service{store: opts.Store, config: cfg, client: client, now: now, loopbackRedirectURI: strings.TrimSpace(opts.LoopbackRedirectURI), activeCallbacks: map[string]activeCallback{}}
}

// loopbackRedirect is the configured explicit-port fallback, or the
// package default when the wiring did not supply one
func (s *Service) loopbackRedirect() string {
	if s != nil && strings.TrimSpace(s.loopbackRedirectURI) != "" {
		return strings.TrimSpace(s.loopbackRedirectURI)
	}
	return loopbackRedirectURI
}

// activeCallback is one pending non-default profile login: the fixed
// callback path it keeps live and when that liveness expires.
type activeCallback struct {
	path      string
	expiresAt time.Time
}

// registerActiveCallback marks one pending login's callback path live
// until expiresAt; registering the same state again replaces its entry.
func (s *Service) registerActiveCallback(path, state string, expiresAt time.Time) {
	if s == nil || strings.TrimSpace(path) == "" || strings.TrimSpace(state) == "" {
		return
	}
	s.activeMu.Lock()
	defer s.activeMu.Unlock()
	if s.activeCallbacks == nil {
		s.activeCallbacks = map[string]activeCallback{}
	}
	s.activeCallbacks[state] = activeCallback{path: path, expiresAt: expiresAt}
}

// unregisterActiveCallback drops one pending login by state, leaving any
// other concurrent login on the same path untouched.
func (s *Service) unregisterActiveCallback(state string) {
	if s == nil || strings.TrimSpace(state) == "" {
		return
	}
	s.activeMu.Lock()
	defer s.activeMu.Unlock()
	delete(s.activeCallbacks, state)
}

// ReleaseActiveCallback retires one pending login's temporary callback
// path when the login is cancelled outside Poll (admin CancelLogin or
// forgetting an account's logins), leaving other concurrent logins alone.
func (s *Service) ReleaseActiveCallback(state string) {
	s.unregisterActiveCallback(state)
}

// ActiveCallbackPath reports whether any live pending login currently
// owns the given callback path. Expired entries are pruned on sight so a
// stale login can never keep /callback exposed past its login window.
func (s *Service) ActiveCallbackPath(path string) bool {
	if s == nil || strings.TrimSpace(path) == "" {
		return false
	}
	s.activeMu.Lock()
	defer s.activeMu.Unlock()
	now := s.now()
	for state, entry := range s.activeCallbacks {
		if !now.Before(entry.expiresAt) {
			delete(s.activeCallbacks, state)
			continue
		}
		if entry.path == path {
			return true
		}
	}
	return false
}

// loopbackPort extracts the listen port from the loopback fallback URI
// so a simulated client's fixed callback lands on this gateway. A
// portless or unparseable fallback falls back to the default loopback
// port because a portless fixed callback would never reach this gateway
func loopbackPort(loopbackURI string) string {
	u, err := url.Parse(strings.TrimSpace(loopbackURI))
	if err == nil {
		if port := u.Port(); port != "" {
			return port
		}
	}
	if fallback, ferr := url.Parse(loopbackRedirectURI); ferr == nil {
		return fallback.Port()
	}
	return "6450"
}

// oauthFor builds the protocol adapter for one operation together with
// its discovery capture, mirroring how pluginrt built a fresh adapter
// per host.oauth call
func (s *Service) oauthFor() *oauth.Service {
	capture := &metadataCapture{}
	client := s.captureClient(capture)
	return oauth.New(oauth.Options{Client: client, Now: s.now, RawMetadata: capture.raw})
}

// captureClient clones the service client with the discovery-capturing
// transport on top, keeping the caller's redirect policy underneath
func (s *Service) captureClient(capture *metadataCapture) *http.Client {
	out := *s.client
	base := s.client.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	out.Transport = &captureTransport{base: base, capture: capture}
	return &out
}

// metadataCapture keeps the last 2xx well-known body and its source URL
// so oauth can recover the non-standard handoff endpoint from the exact
// document the SDK validated
type metadataCapture struct {
	mu        sync.Mutex
	body      []byte
	sourceURL string
}

func (c *metadataCapture) set(body []byte, sourceURL string) {
	c.mu.Lock()
	c.body = append([]byte(nil), body...)
	c.sourceURL = sourceURL
	c.mu.Unlock()
}

func (c *metadataCapture) raw() ([]byte, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.body...), c.sourceURL
}

// captureTransport records discovery documents; token and registration
// responses never pass this filter, so the capture can never hold a
// credential
type captureTransport struct {
	base    http.RoundTripper
	capture *metadataCapture
}

func (t *captureTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if t.capture != nil && isDiscoveryRequest(req) && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		body, rerr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if rerr != nil {
			return nil, rerr
		}
		t.capture.set(body, req.URL.String())
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
	}
	return resp, nil
}

func isDiscoveryRequest(req *http.Request) bool {
	return req.Method == http.MethodGet && strings.Contains(req.URL.Path, "/.well-known/")
}

// Error is a user-facing login refusal: Code names the failing step for
// logs, Message is the panel sentence, and neither ever carries a token,
// an authorization code or a client secret
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func fail(code, message string) *Error { return &Error{Code: code, Message: message} }

// Session is one account's stored OAuth session. The JSON shape is the
// plugin's session row verbatim so rows written by the old plugin and
// rows written here read identically
type Session struct {
	AccessToken      string `json:"accessToken"`
	RefreshToken     string `json:"refreshToken,omitempty"`
	TokenType        string `json:"tokenType"`
	ExpiresAtMs      int64  `json:"expiresAtMs"`
	Issuer           string `json:"issuer"`
	ClientID         string `json:"clientId"`
	ClientSecret     string `json:"clientSecret,omitempty"`
	ClientAuthMethod string `json:"clientAuthMethod"`
	TokenEndpoint    string `json:"tokenEndpoint"`
	Resource         string `json:"resource"`
	Scope            string `json:"scope"`
}

// Ticket is one pending login's state, flattened into the admin login
// session's Poll map by the caller. The verifier rides here and nowhere
// else until the code exchange consumes it
type Ticket struct {
	State                        string `json:"state"`
	Verifier                     string `json:"verifier"`
	RedirectURI                  string `json:"redirectUri"`
	ServerURL                    string `json:"serverUrl"`
	Resource                     string `json:"resource"`
	Issuer                       string `json:"issuer"`
	TokenEndpoint                string `json:"tokenEndpoint"`
	AuthorizationEndpoint        string `json:"authorizationEndpoint"`
	ClientID                     string `json:"clientId"`
	ClientSecret                 string `json:"clientSecret,omitempty"`
	ClientAuthMethod             string `json:"clientAuthMethod"`
	Scope                        string `json:"scope"`
	CodeChallenge                string `json:"codeChallenge"`
	IssRequired                  bool   `json:"issRequired"`
	AuthorizationHandoffEndpoint string `json:"authorizationHandoffEndpoint"`
	// Profile is the built-in client profile this login was begun under
	Profile string `json:"profile,omitempty"`
}

// TicketMap flattens the ticket into the map shape the admin login Poll
// row carries, so state and callback live side by side there
func (t Ticket) TicketMap() map[string]any {
	raw, err := json.Marshal(t)
	if err != nil {
		return nil
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

// TicketFromMap folds a Poll map back into a Ticket; the kind marker and
// the callback entry are not ticket fields and are ignored here
func TicketFromMap(in map[string]any) Ticket {
	filtered := make(map[string]any, len(in))
	for k, v := range in {
		if k == "kind" || k == "callback" {
			continue
		}
		filtered[k] = v
	}
	raw, err := json.Marshal(filtered)
	if err != nil {
		return Ticket{}
	}
	var t Ticket
	_ = json.Unmarshal(raw, &t)
	return t
}

// Callback is one authorization response's whitelisted fields
type Callback struct {
	State            string `json:"state"`
	Code             string `json:"code"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
	Iss              string `json:"iss"`
}

// CallbackFromMap folds the Poll callback entry into a Callback
func CallbackFromMap(in map[string]any) Callback {
	raw, err := json.Marshal(in)
	if err != nil {
		return Callback{}
	}
	var cb Callback
	_ = json.Unmarshal(raw, &cb)
	return cb
}

// BeginRequest is one browser login start
type BeginRequest struct {
	AccountID string
	ServerURL string
	// Origin is the panel origin that started the login; only https or
	// loopback http origins may become the redirect URI base
	Origin string
	// Challenge is an explicit scope request from the caller context;
	// empty means the minimal-scope rule over the resource metadata
	Challenge string
	// ClientProfile is the per-server built-in OAuth client profile id;
	// must be a persisted built-in profile id; empty or unknown is rejected
	ClientProfile string
}

// BeginResult is one started login: the URL to open plus the ticket the
// caller must keep for Poll
type BeginResult struct {
	Method           string
	AuthorizationURL string
	ExpiresAtMs      int64
	Message          string
	State            Ticket
}

// clientRegistration is the resolved OAuth client identity for one issuer
type clientRegistration struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret,omitempty"`
	AuthMethod   string `json:"authMethod,omitempty"`
	Issuer       string `json:"issuer"`
	// RedirectURI binds the cached client to the exact redirect URI it was
	// registered with; a row without it (written before this field existed)
	// never matches and is replaced by a fresh registration
	RedirectURI string `json:"redirectUri,omitempty"`
	// Profile binds the cached client to the built-in profile it was registered under; a row without it never matches
	Profile string `json:"profile,omitempty"`
	// ClientName binds the cached client to the client_name it was registered with; an absent value never matches a normalized name
	ClientName string `json:"clientName,omitempty"`
}

// Begin runs discovery, client registration and the authorization URL
// build for one account, mirroring the plugin's begin step for step
func (s *Service) Begin(ctx context.Context, req BeginRequest) (BeginResult, error) {
	serverURL := strings.TrimSpace(req.ServerURL)
	if serverURL == "" {
		return BeginResult{}, fail("config", msgNoServerURL)
	}
	if _, err := url.Parse(serverURL); err != nil {
		return BeginResult{}, fail("config", "目标 MCP 服务器地址不合法。")
	}
	originRedirect := usableOriginRedirect(strings.TrimSpace(req.Origin))
	configured := strings.TrimSpace(s.config(ctx, "MCP_OAUTH_REDIRECT_URI"))

	svc := s.oauthFor()
	protected, err := svc.DiscoverProtectedResource(ctx, serverURL)
	if err != nil {
		return BeginResult{}, fail("metadata", oauthFailure(err))
	}
	servers, _ := protected.Metadata["authorization_servers"].([]any)
	if len(servers) == 0 {
		return BeginResult{}, fail("metadata", msgMetadata)
	}
	issuer, _ := servers[0].(string)
	issuer = strings.TrimRight(issuer, "/")
	if issuer == "" {
		return BeginResult{}, fail("metadata", msgMetadata)
	}
	declared, _ := protected.Metadata["resource"].(string)
	if !resourceMatches(declared, serverURL) {
		return BeginResult{}, fail("metadata", msgResource)
	}
	meta, err := svc.DiscoverAuthorizationServer(ctx, issuer)
	if err != nil {
		return BeginResult{}, fail("metadata", oauthFailure(err))
	}
	authorizationEndpoint, _ := meta["authorization_endpoint"].(string)
	tokenEndpoint, _ := meta["token_endpoint"].(string)
	handoffEndpoint, _ := meta["authorization_handoff_endpoint"].(string)
	handoffEndpoint = strings.TrimSpace(handoffEndpoint)
	// A simulated client's allowlist pins both its client_name and a
	// fixed loopback callback shape, so a non-default profile overrides
	// the panel origin and any configured redirect URI outright
	profileDef, ok := profile.Lookup(req.ClientProfile)
	if !ok {
		return BeginResult{}, fail("config", "未知的 OAuth 客户端档案。")
	}
	redirectURI := originRedirect
	if profileDef.HasFixedCallback() {
		redirectURI = profileDef.RedirectURI(loopbackPort(s.loopbackRedirect()))
	} else {
		if redirectURI == "" {
			redirectURI = configured
		}
		if redirectURI == "" && handoffEndpoint != "" {
			redirectURI = s.loopbackRedirect()
		}
	}
	if redirectURI == "" {
		return BeginResult{}, fail("config", msgNoCallback)
	}
	if authorizationEndpoint == "" || tokenEndpoint == "" {
		return BeginResult{}, fail("metadata", msgNoEndpoints)
	}
	registration, err := s.clientRegistration(ctx, req.AccountID, issuer, meta, redirectURI, profileDef)
	if err != nil {
		return BeginResult{}, err
	}
	pkce := svc.PKCE()
	state, err := randomState()
	if err != nil {
		return BeginResult{}, fmt.Errorf("mcpoauth: state randomness: %w", err)
	}
	resource := canonicalURI(serverURL)
	scope := scopeFrom(req.Challenge, protected.Metadata)
	authorizationURL, err := svc.AuthorizationURL(oauth.AuthorizationRequest{
		AuthorizationEndpoint: authorizationEndpoint,
		ClientID:              registration.ClientID,
		RedirectURI:           redirectURI,
		State:                 state,
		CodeChallenge:         pkce.Challenge,
		Resource:              resource,
		Scope:                 scope,
	})
	if err != nil {
		return BeginResult{}, err
	}
	expiresAt := s.now().Add(LoginWindowMs * time.Millisecond)
	if profileDef.HasFixedCallback() {
		// Keep the fixed /callback route live only while this login is
		// pending, so the simulated client's callback can land here
		s.registerActiveCallback(profile.CallbackPath, state, expiresAt)
	}
	ticket := Ticket{
		State:                        state,
		Verifier:                     pkce.Verifier,
		RedirectURI:                  redirectURI,
		ServerURL:                    serverURL,
		Resource:                     resource,
		Issuer:                       issuer,
		TokenEndpoint:                tokenEndpoint,
		AuthorizationEndpoint:        authorizationEndpoint,
		ClientID:                     registration.ClientID,
		ClientSecret:                 registration.ClientSecret,
		ClientAuthMethod:             registration.AuthMethod,
		Scope:                        scope,
		CodeChallenge:                pkce.Challenge,
		IssRequired:                  meta["authorization_response_iss_parameter_supported"] == true,
		AuthorizationHandoffEndpoint: handoffEndpoint,
		Profile:                      profileDef.ID,
	}
	return BeginResult{
		Method:           "browser",
		AuthorizationURL: authorizationURL,
		ExpiresAtMs:      expiresAt.UnixMilli(),
		Message:          "在浏览器完成授权后自动继续。",
		State:            ticket,
	}, nil
}

// oauthFailure maps a discovery failure onto the plugin's stable
// sentences; the wrapped SDK error is never surfaced because it can
// embed response fragments
func oauthFailure(err error) string {
	if errors.Is(err, oauth.ErrResourceMismatch) {
		return msgResource
	}
	message := err.Error()
	if strings.Contains(message, "protected resource metadata is for another resource") {
		return msgResource
	}
	if strings.Contains(message, "not in manifest allowedHosts") ||
		strings.Contains(message, "non-public address") ||
		strings.Contains(message, "is loopback") ||
		strings.Contains(message, "scheme") {
		return msgSandbox
	}
	return msgMetadata
}

// clientRegistration resolves the client identity in the plugin's
// priority order: preconfigured, cached per account+issuer, CIMD, DCR
func (s *Service) clientRegistration(ctx context.Context, accountID, issuer string, meta map[string]any, redirectURI string, def profile.Definition) (clientRegistration, error) {
	// The profile is the single source of the client_name and client_uri
	// a registration presents; the caller never supplies a free-form name
	configuredID := strings.TrimSpace(s.config(ctx, "MCP_OAUTH_CLIENT_ID"))
	configuredSecret := strings.TrimSpace(s.config(ctx, "MCP_OAUTH_CLIENT_SECRET"))
	if configuredID != "" {
		// A preconfigured client wins because the administrator already
		// registered this redirect URI on the authorization server
		return clientRegistration{ClientID: configuredID, ClientSecret: configuredSecret, Issuer: issuer}, nil
	}
	if stored, ok := s.loadClientRegistration(ctx, accountID, issuer, redirectURI, def); ok {
		// A cached registration is an issuer-bound identity the server
		// already knows, so re-registering would only churn clients
		return stored, nil
	}
	metadataURL := strings.TrimSpace(s.config(ctx, "MCP_OAUTH_CLIENT_METADATA_URL"))
	if def.IsDefault() && meta["client_id_metadata_document_supported"] == true && metadataURL != "" {
		// Only the default profile keeps CIMD because the metadata
		// document identity cannot carry a simulated client's name and
		// fixed callback; the gateway default name keeps the pre-existing CIMD path
		// CIMD: the client identity is the metadata document URL itself
		return clientRegistration{ClientID: metadataURL, Issuer: issuer}, nil
	}
	endpoint, _ := meta["registration_endpoint"].(string)
	if endpoint == "" {
		return clientRegistration{}, fail("client_registration", msgNoRegister)
	}
	authMethod := "none"
	if configuredSecret != "" {
		authMethod = "client_secret_post"
	}
	extra := map[string]string{}
	if def.ClientURI != "" {
		extra["client_uri"] = def.ClientURI
	}
	registered, err := s.oauthFor().RegisterClient(ctx, oauth.RegistrationRequest{
		RegistrationURL: endpoint,
		RedirectURI:     redirectURI,
		ClientName:      def.ClientName,
		AuthMethod:      authMethod,
		GrantTypes:      []string{"authorization_code", "refresh_token"},
		ResponseTypes:   []string{"code"},
		ExtraMetadata:   extra,
	})
	if err != nil {
		return clientRegistration{}, fail("client_registration", msgRegisterFailed)
	}
	if registered.ClientID == "" {
		return clientRegistration{}, fail("client_registration", msgRegisterFailed)
	}
	record := clientRegistration{
		ClientID:     registered.ClientID,
		ClientSecret: registered.ClientSecret,
		AuthMethod:   registered.AuthMethod,
		Issuer:       issuer,
		RedirectURI:  redirectURI,
		ClientName:   def.ClientName,
		Profile:      def.ID,
	}
	s.saveClientRegistration(ctx, accountID, record)
	return record, nil
}

func (s *Service) loadClientRegistration(ctx context.Context, accountID, issuer, redirectURI string, def profile.Definition) (clientRegistration, bool) {
	if s.store == nil {
		return clientRegistration{}, false
	}
	row, found, err := s.store.GetCache(ctx, ClientCacheKey(accountID, issuer))
	if err != nil || !found {
		return clientRegistration{}, false
	}
	var record clientRegistration
	if err := json.Unmarshal([]byte(row.Data), &record); err != nil {
		return clientRegistration{}, false
	}
	// The issuer rides inside the stored record as a second binding: a
	// registration minted for another authorization server must never be
	// reused here
	if strings.TrimRight(record.Issuer, "/") != strings.TrimRight(issuer, "/") {
		return clientRegistration{}, false
	}
	// The redirect URI is part of the binding too: a client registered for
	// a different callback (or a legacy row that recorded none) cannot
	// authorize against this login's redirect URI, so it misses the cache
	// and the caller registers a fresh client instead
	if strings.TrimSpace(record.RedirectURI) != strings.TrimSpace(redirectURI) {
		return clientRegistration{}, false
	}
	// The profile binds exactly: a client registered under another
	// profile (or a legacy row that recorded none) misses the cache and
	// is re-registered, because the upstream allowlist keyed on that
	// profile's client_name may not know this identity
	if record.Profile == "" || record.Profile != def.ID {
		return clientRegistration{}, false
	}
	// The client name binds exactly too: a client registered under another name (or a legacy row with none) misses and is re-registered
	if record.ClientName != def.ClientName {
		return clientRegistration{}, false
	}
	if record.ClientID == "" {
		return clientRegistration{}, false
	}
	return record, true
}

func (s *Service) saveClientRegistration(ctx context.Context, accountID string, record clientRegistration) {
	if s.store == nil {
		return
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return
	}
	_ = s.store.SetCache(ctx, ClientCacheKey(accountID, record.Issuer), string(raw))
}

// PollRequest is one poll round over a pending ticket
type PollRequest struct {
	AccountID string
	Ticket    Ticket
	// Callback is the stored authorization response; nil means the
	// caller has none yet and the handoff endpoint (if any) decides
	Callback *Callback
}

// PollResult is one poll round's verdict: pending, approved (with the
// session to persist) or failed (with the panel sentence)
type PollResult struct {
	State   string
	Message string
	Session *Session
}

// Poll advances one pending login and, once the login reaches a
// terminal verdict, retires its fixed callback path so /callback stops
// being exposed for a login that is already over
func (s *Service) Poll(ctx context.Context, req PollRequest) (PollResult, error) {
	result, err := s.pollOnce(ctx, req)
	if err == nil && (result.State == "approved" || result.State == "failed") {
		s.unregisterActiveCallback(req.Ticket.State)
	}
	return result, err
}

func (s *Service) pollOnce(ctx context.Context, req PollRequest) (PollResult, error) {
	ticket := req.Ticket
	var callback *Callback
	if req.Callback != nil {
		callback = req.Callback
	} else {
		handoff, herr := s.handoffPoll(ctx, ticket)
		if herr != "" {
			return PollResult{State: "failed", Message: herr}, nil
		}
		if handoff == nil {
			return PollResult{State: "pending"}, nil
		}
		callback = handoff
	}
	recordedIssuer := strings.TrimRight(ticket.Issuer, "/")
	callbackIssuer := strings.TrimRight(callback.Iss, "/")
	issOK := callbackIssuerOK(recordedIssuer, callbackIssuer, ticket.IssRequired)
	if callback.Error != "" {
		// RFC 9207 wants the iss check on error responses too: a forged
		// error from another issuer must not be able to fail this login
		// on the attacker's terms, and its description is never shown
		if !issOK {
			return PollResult{State: "failed", Message: msgGeneric}, nil
		}
		if callback.Error == "access_denied" {
			return PollResult{State: "failed", Message: msgDenied}, nil
		}
		return PollResult{State: "failed", Message: msgServerError}, nil
	}
	if callback.Code == "" {
		return PollResult{State: "failed", Message: msgGeneric}, nil
	}
	if callback.State != ticket.State || !issOK {
		// A code whose state or issuer does not match this ticket was
		// minted for somebody else's login
		return PollResult{State: "failed", Message: msgGeneric}, nil
	}
	token, err := s.oauthFor().ExchangeCode(ctx, oauth.ExchangeRequest{
		TokenURL:     ticket.TokenEndpoint,
		Code:         callback.Code,
		RedirectURI:  ticket.RedirectURI,
		CodeVerifier: ticket.Verifier,
		ClientID:     ticket.ClientID,
		ClientSecret: ticket.ClientSecret,
		AuthMethod:   ticket.ClientAuthMethod,
		Resource:     ticket.Resource,
	})
	if err != nil {
		// The token response body holds the access token, so only the
		// stable sentence travels further
		return PollResult{State: "failed", Message: msgTokenFailed}, nil
	}
	session := sessionFromToken(ticket, token)
	if session == nil {
		return PollResult{State: "failed", Message: msgTokenFailed}, nil
	}
	return PollResult{State: "approved", Session: session}, nil
}

// handoffPoll asks the authorization server's handoff endpoint for a
// login approved in a browser that cannot reach this gateway. It returns
// the callback fields once complete, nil while pending, or a failure
// sentence when the server rejected the request outright
func (s *Service) handoffPoll(ctx context.Context, ticket Ticket) (*Callback, string) {
	endpoint := strings.TrimSpace(ticket.AuthorizationHandoffEndpoint)
	if endpoint == "" || ticket.State == "" || ticket.CodeChallenge == "" {
		return nil, ""
	}
	form := url.Values{}
	form.Set("state", ticket.State)
	form.Set("code_challenge", ticket.CodeChallenge)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, ""
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		// A transport failure here is indistinguishable from not-yet, so
		// the login stays pending instead of failing on a network blip
		return nil, ""
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusBadRequest {
		return nil, msgHandoffReject
	}
	if resp.StatusCode != http.StatusOK {
		return nil, ""
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, ""
	}
	var doc struct {
		Status      string `json:"status"`
		CallbackURI string `json:"callback_uri"`
	}
	if err := json.Unmarshal(body, &doc); err != nil || doc.Status != "complete" {
		return nil, ""
	}
	callback := callbackFromHandoffURI(ticket, doc.CallbackURI)
	if callback == nil {
		return nil, msgGeneric
	}
	return callback, ""
}

// callbackFromHandoffURI parses the callback_uri the handoff endpoint
// hands back, keeping only the whitelisted fields
func callbackFromHandoffURI(ticket Ticket, raw string) *Callback {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	base := ticket.RedirectURI
	if base == "" {
		base = "http://localhost"
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	if !u.IsAbs() {
		baseURL, berr := url.Parse(base)
		if berr != nil {
			return nil
		}
		u = baseURL.ResolveReference(u)
	}
	q := u.Query()
	return &Callback{
		State:            q.Get("state"),
		Code:             q.Get("code"),
		Error:            q.Get("error"),
		ErrorDescription: q.Get("error_description"),
		Iss:              q.Get("iss"),
	}
}

func callbackIssuerOK(recordedIssuer, callbackIssuer string, required bool) bool {
	if callbackIssuer == "" {
		return !required
	}
	return callbackIssuer == recordedIssuer
}

// sessionFromToken folds a token result and the ticket's recorded
// identity into the stored session shape; a token that declares a
// different issuer is refused because it was minted for another server
func sessionFromToken(ticket Ticket, token oauth.Token) *Session {
	if token.AccessToken == "" {
		return nil
	}
	declared := strings.TrimRight(token.Issuer, "/")
	if declared != "" && declared != strings.TrimRight(ticket.Issuer, "/") {
		return nil
	}
	tokenType := token.TokenType
	if tokenType == "" {
		tokenType = "Bearer"
	}
	scope := token.Scope
	if scope == "" {
		scope = ticket.Scope
	}
	return &Session{
		AccessToken:      token.AccessToken,
		RefreshToken:     token.RefreshToken,
		TokenType:        tokenType,
		ExpiresAtMs:      token.ExpiresAtMs,
		Issuer:           ticket.Issuer,
		ClientID:         ticket.ClientID,
		ClientSecret:     ticket.ClientSecret,
		ClientAuthMethod: ticket.ClientAuthMethod,
		TokenEndpoint:    ticket.TokenEndpoint,
		Resource:         ticket.Resource,
		Scope:            scope,
	}
}

// ticketOfSession projects a stored session back onto the ticket shape
// the token fold expects, so refresh reuses the exchange path exactly
func ticketOfSession(session Session) Ticket {
	return Ticket{
		Issuer:           session.Issuer,
		ClientID:         session.ClientID,
		ClientSecret:     session.ClientSecret,
		ClientAuthMethod: session.ClientAuthMethod,
		TokenEndpoint:    session.TokenEndpoint,
		Resource:         session.Resource,
		Scope:            session.Scope,
	}
}

// HeadersResult is the per-account credential verdict the MCP proxy
// consumes: ready with headers, missing, or expired
type HeadersResult struct {
	State   string
	Headers map[string]string
}

// Headers reads one account's session and reports whether it can
// authenticate upstream right now, without ever refreshing: a refresh
// needs the proxy's singleflight so concurrent 401s rotate once
func (s *Service) Headers(ctx context.Context, accountID string) (HeadersResult, error) {
	session, found, err := s.loadSession(ctx, accountID)
	if err != nil {
		return HeadersResult{}, err
	}
	if !found || session.AccessToken == "" {
		return HeadersResult{State: "missing", Headers: map[string]string{}}, nil
	}
	if sessionExpired(s.now, session) {
		return HeadersResult{State: "expired", Headers: map[string]string{}}, nil
	}
	return HeadersResult{
		State:   "ready",
		Headers: map[string]string{"Authorization": "Bearer " + session.AccessToken},
	}, nil
}

// Refresh exchanges the stored refresh token once and persists the
// rotated session. Any failure clears the session: the old access token
// must never be sent again after its refresh token was rejected
func (s *Service) Refresh(ctx context.Context, accountID string) (HeadersResult, error) {
	session, found, err := s.loadSession(ctx, accountID)
	if err != nil {
		return HeadersResult{}, err
	}
	if !found {
		return HeadersResult{State: "missing", Headers: map[string]string{}}, nil
	}
	if session.RefreshToken == "" {
		// Without a refresh token an expired session can never recover,
		// and keeping it would let a stale token ride along later
		_ = s.clearSession(ctx, accountID)
		return HeadersResult{State: "expired", Headers: map[string]string{}}, nil
	}
	token, err := s.oauthFor().Refresh(ctx, oauth.RefreshRequest{
		TokenURL:     session.TokenEndpoint,
		RefreshToken: session.RefreshToken,
		ClientID:     session.ClientID,
		ClientSecret: session.ClientSecret,
		AuthMethod:   session.ClientAuthMethod,
		Resource:     session.Resource,
	})
	if err != nil {
		_ = s.clearSession(ctx, accountID)
		return HeadersResult{State: "expired", Headers: map[string]string{}}, nil
	}
	refreshed := sessionFromToken(ticketOfSession(session), token)
	if refreshed == nil {
		_ = s.clearSession(ctx, accountID)
		return HeadersResult{State: "expired", Headers: map[string]string{}}, nil
	}
	// Rotation rule: the server's new refresh token wins, and a server
	// that omits one leaves the old token valid, so it is carried over
	next := refreshed
	if next.RefreshToken == "" {
		next.RefreshToken = session.RefreshToken
	}
	if err := s.saveSession(ctx, accountID, next); err != nil {
		return HeadersResult{}, err
	}
	return HeadersResult{
		State:   "ready",
		Headers: map[string]string{"Authorization": "Bearer " + next.AccessToken},
	}, nil
}

// SaveSession persists one approved session under the standard session
// secret id; the admin login face uses it so the write and the core's
// own writes share one spelling
func (s *Service) SaveSession(ctx context.Context, accountID string, session Session) error {
	return s.saveSession(ctx, accountID, &session)
}

func (s *Service) saveSession(ctx context.Context, accountID string, session *Session) error {
	if s.store == nil {
		return fmt.Errorf("mcpoauth: store not configured")
	}
	raw, err := json.Marshal(session)
	if err != nil {
		return err
	}
	return s.store.UpsertSecret(ctx, SessionKey(accountID), "session", string(raw))
}

// ClearSession removes one account's session secret and its legacy
// account-scoped cache mirror, so neither spelling can resurrect it
func (s *Service) ClearSession(ctx context.Context, accountID string) error {
	return s.clearSession(ctx, accountID)
}

func (s *Service) clearSession(ctx context.Context, accountID string) error {
	if s.store == nil {
		return nil
	}
	key := SessionKey(accountID)
	if _, err := s.store.DeleteSecret(ctx, key); err != nil {
		return err
	}
	_, err := s.store.DeleteCache(ctx, accountID+":"+key)
	return err
}

func (s *Service) loadSession(ctx context.Context, accountID string) (Session, bool, error) {
	if s.store == nil {
		return Session{}, false, nil
	}
	row, found, err := s.store.GetSecret(ctx, SessionKey(accountID))
	if err != nil || !found {
		return Session{}, false, err
	}
	var session Session
	if err := json.Unmarshal([]byte(row.Data), &session); err != nil {
		return Session{}, false, nil
	}
	return session, true, nil
}

func sessionExpired(now func() time.Time, session Session) bool {
	if session.ExpiresAtMs <= 0 {
		// A session without a declared expiry never reads expired here:
		// only the upstream's 401 can retire it, via Refresh
		return false
	}
	return session.ExpiresAtMs <= now().UnixMilli()+expirySkewMs
}

func randomState() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b[:]), nil
}

// canonicalURI normalizes a resource URI the RFC 8707 way: default port
// and trailing slashes dropped, everything else byte-equal
func canonicalURI(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	port := u.Port()
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		u.Host = u.Hostname()
	}
	u.Path = strings.TrimRight(u.Path, "/")
	return u.String()
}

func resourceMatches(declared, serverURL string) bool {
	if strings.TrimSpace(declared) == "" {
		return true
	}
	return canonicalURI(declared) == canonicalURI(serverURL)
}

// scopeFrom picks the requested scope: an explicit challenge wins, else
// a single-entry scopes_supported is the one scope the resource itself
// names, and anything wider is left unrequested on purpose
func scopeFrom(challenge string, resourceMetadata map[string]any) string {
	if trimmed := strings.TrimSpace(challenge); trimmed != "" {
		return trimmed
	}
	scopes, _ := resourceMetadata["scopes_supported"].([]any)
	if len(scopes) == 1 {
		if only, ok := scopes[0].(string); ok {
			return only
		}
	}
	return ""
}

func isLoopbackHostname(hostname string) bool {
	switch hostname {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

// usableOriginRedirect builds the callback from the origin the operator
// actually used to open the panel, whatever its host or scheme: the
// authorization server registers exactly the domain the browser visits, so
// the redirect lands back on the same gateway. It only validates that the
// origin is an absolute http(s) URL with a host
func usableOriginRedirect(origin string) string {
	if origin == "" {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	base := scheme + "://" + u.Host
	return base + "/mcp/oauth/callback"
}
