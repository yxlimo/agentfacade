// Package oauth adapts the OAuth SDKs the gateway already depends on to the
// host.oauth surface plugins call. It owns no OAuth protocol logic: RFC 9728
// protected resource metadata, RFC 8414 authorization server metadata, RFC 7591
// dynamic client registration, PKCE, the authorization URL and the token
// requests all come from github.com/modelcontextprotocol/go-sdk (oauthex, auth)
// and golang.org/x/oauth2. This layer only maps parameters and results between
// the JS surface and those packages, keeps non-standard extensions the SDK types
// do not model, and makes sure credentials never reach an error string.
//
// Every HTTP request goes through the *http.Client the caller supplies; in
// production that is pluginrt's allowlist/SSRF guarded client, so OAuth traffic
// obeys the same sandbox rules as host.http.fetch.
package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

// Options configures a Service.
type Options struct {
	// Client performs every HTTP request and is required. Production passes
	// pluginrt's allowlist/SSRF guarded client; nil is refused rather than
	// silently falling back to an unguarded http.DefaultClient.
	Client *http.Client
	// Now is the host clock used for expiresAtMs. nil means time.Now.
	Now func() time.Time
	// RawMetadata returns the body and source URL of the last 2xx discovery
	// document the client fetched. oauthex.AuthServerMeta does not model
	// non-standard extension fields (authorization_handoff_endpoint), so the
	// adapter reads that field back from the raw document instead of dropping
	// it. The source URL binds the extension to the document SDK validated.
	RawMetadata func() (body []byte, sourceURL string)
}

// Service is the Go side of host.oauth.
type Service struct {
	client *http.Client
	now    func() time.Time
	raw    func() ([]byte, string)
}

// New builds a Service. A nil HTTP client panics instead of silently falling
// back to http.DefaultClient: the OAuth SDKs must always run inside the plugin
// sandbox.
func New(opts Options) *Service {
	if opts.Client == nil {
		panic("oauth: Options.Client is required")
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	return &Service{client: opts.Client, now: now, raw: opts.RawMetadata}
}

// --- PKCE ---

// PKCE is the RFC 7636 S256 challenge pair the plugin keeps for one login.
// Nothing but the challenge value is stored between begin and poll; the verifier
// stays in the plugin's ticket state.
type PKCE struct {
	Verifier  string `json:"verifier"`
	Challenge string `json:"challenge"`
	Method    string `json:"method"`
}

// PKCE mints a verifier and its S256 challenge with x/oauth2's generator, so
// the plugin never hashes a verifier itself.
func (s *Service) PKCE() PKCE {
	verifier := oauth2.GenerateVerifier()
	return PKCE{
		Verifier:  verifier,
		Challenge: oauth2.S256ChallengeFromVerifier(verifier),
		Method:    "S256",
	}
}

// --- protected resource metadata (RFC 9728) ---

// ResourceDiscovery pairs the metadata document with the URL it was read from so
// the plugin can record which candidate answered.
type ResourceDiscovery struct {
	Metadata map[string]any `json:"metadata"`
	URL      string         `json:"url"`
}

// DiscoverProtectedResource reads RFC 9728 metadata for serverURL. It first
// probes the resource for a 401 with a resource_metadata challenge parameter (the
// RFC 9728 §5.1 way), then tries the path-insertion well-known document and the
// root document. Each candidate is verified by oauthex, which rejects documents
// whose resource does not match the target, so a metadata document minted for a
// different resource is never accepted here.
func (s *Service) DiscoverProtectedResource(ctx context.Context, serverURL string) (ResourceDiscovery, error) {
	target, err := parseAbsoluteURL(serverURL)
	if err != nil {
		return ResourceDiscovery{}, fmt.Errorf("%w: server url %q", ErrConfig, serverURL)
	}
	candidates := []string{}
	if challenged := s.resourceMetadataChallenge(ctx, target.String()); challenged != "" {
		candidates = append(candidates, challenged)
	}
	candidates = append(candidates, protectedResourceCandidates(target)...)

	var lastErr error
	for _, candidate := range candidates {
		md, gerr := oauthex.GetProtectedResourceMetadata(ctx, candidate, target.String(), s.client)
		if gerr == nil && md != nil {
			if len(md.AuthorizationServers) == 0 {
				lastErr = fmt.Errorf("oauth: protected resource metadata at %s lists no authorization servers", candidate)
				continue
			}
			out, merr := asMap(md)
			if merr != nil {
				return ResourceDiscovery{}, fmt.Errorf("oauth: protected resource metadata: %w", merr)
			}
			return ResourceDiscovery{Metadata: out, URL: candidate}, nil
		}
		if gerr != nil {
			// The SDK rejects unsafe URLs and mismatched resources through the
			// same error path, so a failed candidate is classified by re-reading
			// the document it served: only a document that parsed and declares a
			// different resource is reported as a mismatch the caller can act on.
			if s.declaresOtherResource(ctx, candidate, target.String()) {
				return ResourceDiscovery{}, fmt.Errorf("%w: %s", ErrResourceMismatch, candidate)
			}
			lastErr = gerr
		}
	}
	if lastErr == nil {
		return ResourceDiscovery{}, ErrMetadataUnavailable
	}
	return ResourceDiscovery{}, fmt.Errorf("%w: %w", ErrMetadataUnavailable, scrub(lastErr))
}

// resourceMetadataChallenge probes serverURL and reads the resource_metadata
// parameter out of a 401 WWW-Authenticate challenge (RFC 9728 §5.1). A resource
// that answers anything else simply carries no challenge hint.
func (s *Service) resourceMetadataChallenge(ctx context.Context, serverURL string) string {
	req, err := newGetRequest(ctx, serverURL, "application/json, text/event-stream")
	if err != nil {
		return ""
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	// The probe body is irrelevant and must not be read: a 401 challenge is all
	// this step wants, and reading an arbitrary upstream body is wasted work.
	if resp.StatusCode != respUnavailable {
		return ""
	}
	challenges, err := oauthex.ParseWWWAuthenticate(resp.Header.Values("WWW-Authenticate"))
	if err != nil {
		return ""
	}
	for _, ch := range challenges {
		if ch.Params == nil {
			continue
		}
		if raw := strings.TrimSpace(ch.Params["resource_metadata"]); raw != "" {
			if u, perr := parseAbsoluteURL(raw); perr == nil {
				return u.String()
			}
		}
	}
	return ""
}

// declaresOtherResource reports whether metadataURL serves a document whose
// resource field names a different resource than target. It only decides
// classification: the fetch above already went through oauthex.
func (s *Service) declaresOtherResource(ctx context.Context, metadataURL, target string) bool {
	req, err := newGetRequest(ctx, metadataURL, "application/json")
	if err != nil {
		return false
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false
	}
	var doc oauthex.ProtectedResourceMetadata
	if derr := json.NewDecoder(resp.Body).Decode(&doc); derr != nil {
		return false
	}
	if doc.Resource == "" {
		return false
	}
	return canonicalURI(doc.Resource) != canonicalURI(target)
}

// protectedResourceCandidates lists the RFC 9728 well-known documents for a
// resource: the path-insertion form first (it is the more specific one), then the
// root form, matching what MCP servers commonly publish.
func protectedResourceCandidates(u *url.URL) []string {
	origin := u.Scheme + "://" + u.Host
	path := strings.TrimRight(u.EscapedPath(), "/")
	if path == "" || path == "/" {
		return []string{origin + "/.well-known/oauth-protected-resource"}
	}
	return []string{
		origin + "/.well-known/oauth-protected-resource" + path,
		origin + "/.well-known/oauth-protected-resource",
	}
}

// --- authorization server metadata (RFC 8414) ---

// DiscoverAuthorizationServer reads RFC 8414 (with OIDC fallback) metadata for
// issuer through the SDK's standard discovery, which already validates the
// declared issuer and the metadata URLs. SDK discovery reports (nil, nil) when
// no standard well-known endpoint answers; that is the single case where the
// legacy "/issuer/.well-known/oauth-authorization-server" spelling is tried, for
// servers that only publish the MCP-era appended form.
func (s *Service) DiscoverAuthorizationServer(ctx context.Context, issuer string) (map[string]any, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(issuer), "/")
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty issuer", ErrConfig)
	}
	meta, err := auth.GetAuthServerMetadata(ctx, trimmed, s.client)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrMetadataUnavailable, scrub(err))
	}
	if meta == nil {
		legacy := trimmed + "/.well-known/oauth-authorization-server"
		meta, err = oauthex.GetAuthServerMeta(ctx, legacy, trimmed, s.client)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrMetadataUnavailable, scrub(err))
		}
		if meta == nil {
			return nil, ErrMetadataUnavailable
		}
	}
	out, merr := asMap(meta)
	if merr != nil {
		return nil, fmt.Errorf("oauth: authorization server metadata: %w", merr)
	}
	s.recoverHandoffEndpoint(out)
	return out, nil
}

// recoverHandoffEndpoint restores the non-standard authorization_handoff_endpoint
// extension from the raw document. The SDK type has no slot for it, and without
// it a browser that cannot reach this gateway has no way to complete the login.
func (s *Service) recoverHandoffEndpoint(metadata map[string]any) {
	if s.raw == nil {
		return
	}
	body, sourceURL := s.raw()
	if len(body) == 0 {
		return
	}
	issuerRaw, ok := metadata["issuer"].(string)
	if !ok || issuerRaw == "" {
		return
	}
	issuerURL, err := parseAbsoluteURL(issuerRaw)
	if err != nil {
		return
	}
	source, err := parseAbsoluteURL(sourceURL)
	if err != nil || !sameOrigin(source, issuerURL) {
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		return
	}
	raw, ok := doc["authorization_handoff_endpoint"].(string)
	if !ok || raw == "" {
		return
	}
	u, err := parseAbsoluteURL(raw)
	if err != nil {
		// An unusable handoff URL is dropped rather than surfaced: the plugin
		// would otherwise POST a login state to whatever the document claimed.
		return
	}
	if !sameOrigin(u, issuerURL) {
		// The extension is not part of the SDK-validated metadata; pin it to
		// the accepted issuer's origin so a different document cannot inject it.
		return
	}
	metadata["authorization_handoff_endpoint"] = raw
}

// --- dynamic client registration (RFC 7591) ---

// RegistrationRequest is one host.oauth.registerClient call.
type RegistrationRequest struct {
	RegistrationURL string            `json:"registrationUrl"`
	RedirectURI     string            `json:"redirectUri"`
	ClientName      string            `json:"clientName"`
	AuthMethod      string            `json:"authMethod"`
	GrantTypes      []string          `json:"grantTypes"`
	ResponseTypes   []string          `json:"responseTypes"`
	ExtraMetadata   map[string]string `json:"extraMetadata"`
}

// RegistrationResponse is the registered client identity the plugin caches under
// its oauth:client:<issuer> key.
type RegistrationResponse struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret,omitempty"`
	AuthMethod   string `json:"authMethod,omitempty"`
}

// RegisterClient registers a client through oauthex.RegisterClient. Extra
// metadata keys the SDK type does not model are refused instead of silently
// dropped, so a caller never believes it sent a field it did not.
func (s *Service) RegisterClient(ctx context.Context, req RegistrationRequest) (RegistrationResponse, error) {
	endpoint, err := parseAbsoluteURL(req.RegistrationURL)
	if err != nil {
		return RegistrationResponse{}, fmt.Errorf("%w: registration url %q", ErrConfig, req.RegistrationURL)
	}
	if req.RedirectURI == "" {
		return RegistrationResponse{}, fmt.Errorf("%w: redirect uri required", ErrConfig)
	}
	meta := &oauthex.ClientRegistrationMetadata{
		RedirectURIs:            []string{req.RedirectURI},
		TokenEndpointAuthMethod: req.AuthMethod,
		GrantTypes:              req.GrantTypes,
		ResponseTypes:           req.ResponseTypes,
		ClientName:              req.ClientName,
	}
	if err := applyExtraMetadata(meta, req.ExtraMetadata); err != nil {
		return RegistrationResponse{}, err
	}
	resp, err := oauthex.RegisterClient(ctx, endpoint.String(), meta, s.client)
	if err != nil {
		return RegistrationResponse{}, registrationError(err)
	}
	if resp == nil || resp.ClientID == "" {
		return RegistrationResponse{}, fmt.Errorf("oauth: client registration returned no client id")
	}
	return RegistrationResponse{
		ClientID:     resp.ClientID,
		ClientSecret: resp.ClientSecret,
		AuthMethod:   resp.TokenEndpointAuthMethod,
	}, nil
}

// applyExtraMetadata maps the optional extra metadata keys onto the fields
// oauthex models.
func applyExtraMetadata(meta *oauthex.ClientRegistrationMetadata, extra map[string]string) error {
	for key, value := range extra {
		switch key {
		case "scope":
			meta.Scope = value
		case "client_uri":
			meta.ClientURI = value
		case "logo_uri":
			meta.LogoURI = value
		case "tos_uri":
			meta.TOSURI = value
		case "policy_uri":
			meta.PolicyURI = value
		case "jwks_uri":
			meta.JWKSURI = value
		case "application_type":
			meta.ApplicationType = value
		case "software_id":
			meta.SoftwareID = value
		case "software_version":
			meta.SoftwareVersion = value
		default:
			return fmt.Errorf("%w: %q", ErrUnsupportedMetadata, key)
		}
	}
	return nil
}

// --- client authentication style ---

// authStyle maps an RFC 7591 token_endpoint_auth_method onto the x/oauth2
// client-authentication style. An empty method keeps the historical
// client_secret_post form; unknown methods are rejected instead of silently
// downgrading client_secret to the request body.
func authStyle(authMethod string) (oauth2.AuthStyle, error) {
	switch strings.ToLower(strings.TrimSpace(authMethod)) {
	case "", "client_secret_post", "none":
		return oauth2.AuthStyleInParams, nil
	case "client_secret_basic":
		return oauth2.AuthStyleInHeader, nil
	default:
		return oauth2.AuthStyleAutoDetect, fmt.Errorf("%w: unsupported token_endpoint_auth_method %q", ErrConfig, authMethod)
	}
}

// --- authorization URL ---

// AuthorizationRequest is one host.oauth.authorizationUrl call.
type AuthorizationRequest struct {
	AuthorizationEndpoint string            `json:"authorizationEndpoint"`
	ClientID              string            `json:"clientId"`
	RedirectURI           string            `json:"redirectUri"`
	State                 string            `json:"state"`
	CodeChallenge         string            `json:"codeChallenge"`
	CodeChallengeMethod   string            `json:"codeChallengeMethod"`
	ResponseType          string            `json:"responseType"`
	Resource              string            `json:"resource"`
	Scope                 string            `json:"scope"`
	ExtraParams           map[string]string `json:"extraParams"`
}

// AuthorizationURL builds the authorization code URL with oauth2.Config. The
// query is assembled by x/oauth2 (including its encoding of the PKCE and resource
// parameters) rather than by string concatenation here.
func (s *Service) AuthorizationURL(req AuthorizationRequest) (string, error) {
	endpoint, err := parseAbsoluteURL(req.AuthorizationEndpoint)
	if err != nil {
		return "", fmt.Errorf("%w: authorization endpoint %q", ErrConfig, req.AuthorizationEndpoint)
	}
	if strings.TrimSpace(req.ClientID) == "" {
		return "", fmt.Errorf("%w: client id required", ErrConfig)
	}
	if req.CodeChallenge == "" {
		return "", fmt.Errorf("%w: code challenge required", ErrConfig)
	}
	cfg := &oauth2.Config{
		ClientID:    req.ClientID,
		RedirectURL: req.RedirectURI,
		Endpoint:    oauth2.Endpoint{AuthURL: endpoint.String()},
	}
	method := req.CodeChallengeMethod
	if method == "" {
		method = "S256"
	}
	responseType := req.ResponseType
	if responseType == "" {
		responseType = "code"
	}
	opts := []oauth2.AuthCodeOption{
		oauth2.SetAuthURLParam("response_type", responseType),
		oauth2.SetAuthURLParam("code_challenge", req.CodeChallenge),
		oauth2.SetAuthURLParam("code_challenge_method", method),
	}
	if req.Resource != "" {
		opts = append(opts, oauth2.SetAuthURLParam("resource", req.Resource))
	}
	if req.Scope != "" {
		opts = append(opts, oauth2.SetAuthURLParam("scope", req.Scope))
	}
	opts = append(opts, extraAuthParams(req.ExtraParams)...)
	return cfg.AuthCodeURL(req.State, opts...), nil
}

func extraAuthParams(extra map[string]string) []oauth2.AuthCodeOption {
	out := make([]oauth2.AuthCodeOption, 0, len(extra))
	for key, value := range extra {
		out = append(out, oauth2.SetAuthURLParam(key, value))
	}
	return out
}

// --- helpers ---

func newGetRequest(ctx context.Context, rawURL, accept string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	return req, nil
}

// parseAbsoluteURL accepts only http(s) URLs with a host; every OAuth endpoint
// the plugin hands over must be fetchable, and a bare path would silently resolve
// against nothing.
func parseAbsoluteURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, err
	}
	if u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, errors.New("not an absolute http(s) url")
	}
	return u, nil
}

// sameOrigin reports whether two URLs share scheme and host (including port).
func sameOrigin(a, b *url.URL) bool {
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

// canonicalURI normalizes a resource URI the way RFC 8707 identifiers are
// compared here: default port and trailing slashes dropped, everything else
// byte-equal. It mirrors the plugin's resource identity comparison.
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

// asMap round-trips an SDK metadata struct so the plugin sees the RFC field names
// it reads (issuer, token_endpoint, authorization_servers, …).
func asMap(v any) (map[string]any, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}
