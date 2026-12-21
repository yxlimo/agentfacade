package oauth

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

// Token is the normalized token result host.oauth hands to the plugin. Times are
// host-clock milliseconds so a plugin test with an injected clock sees
// deterministic values; a missing expires_in reads 0 (no expiry).
type Token struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken,omitempty"`
	TokenType    string `json:"tokenType"`
	ExpiresIn    int64  `json:"expiresIn"`
	ExpiresAtMs  int64  `json:"expiresAtMs"`
	Scope        string `json:"scope,omitempty"`
	Issuer       string `json:"issuer,omitempty"`
}

// ExchangeRequest is one host.oauth.exchangeCode call: the authorization code
// grant with all four RFC checks the flow needs (client auth, redirect URI, PKCE
// verifier, RFC 8707 resource).
type ExchangeRequest struct {
	TokenURL     string            `json:"tokenUrl"`
	Code         string            `json:"code"`
	RedirectURI  string            `json:"redirectUri"`
	CodeVerifier string            `json:"codeVerifier"`
	ClientID     string            `json:"clientId"`
	ClientSecret string            `json:"clientSecret"`
	AuthMethod   string            `json:"authMethod"`
	Resource     string            `json:"resource"`
	Scope        string            `json:"scope"`
	ExtraParams  map[string]string `json:"extraParams"`
}

// ExchangeCode redeems an authorization code through oauth2.Config.Exchange, so
// the form encoding, the PKCE verifier parameter, the client authentication style
// and the error decoding are the library's, not ours.
func (s *Service) ExchangeCode(ctx context.Context, req ExchangeRequest) (Token, error) {
	endpoint, err := parseAbsoluteURL(req.TokenURL)
	if err != nil {
		return Token{}, fmt.Errorf("%w: token url %q", ErrConfig, req.TokenURL)
	}
	if req.Code == "" {
		return Token{}, fmt.Errorf("%w: code required", ErrConfig)
	}
	if req.CodeVerifier == "" {
		return Token{}, fmt.Errorf("%w: code verifier required", ErrConfig)
	}
	style, err := authStyle(req.AuthMethod)
	if err != nil {
		return Token{}, err
	}
	cfg := &oauth2.Config{
		ClientID:     req.ClientID,
		ClientSecret: req.ClientSecret,
		RedirectURL:  req.RedirectURI,
		Endpoint: oauth2.Endpoint{
			TokenURL:  endpoint.String(),
			AuthStyle: style,
		},
	}
	opts := []oauth2.AuthCodeOption{oauth2.VerifierOption(req.CodeVerifier)}
	if req.Resource != "" {
		opts = append(opts, oauth2.SetAuthURLParam("resource", req.Resource))
	}
	if req.Scope != "" {
		opts = append(opts, oauth2.SetAuthURLParam("scope", req.Scope))
	}
	for key, value := range req.ExtraParams {
		opts = append(opts, oauth2.SetAuthURLParam(key, value))
	}
	tok, err := cfg.Exchange(s.xctx(ctx), req.Code, opts...)
	if err != nil {
		return Token{}, tokenError("token exchange", err)
	}
	return s.tokenFrom(tok), nil
}

// RefreshRequest is one host.oauth.refresh call.
type RefreshRequest struct {
	TokenURL     string `json:"tokenUrl"`
	RefreshToken string `json:"refreshToken"`
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	AuthMethod   string `json:"authMethod"`
	Resource     string `json:"resource"`
}

// Refresh runs a standard RFC 6749 §6 refresh through x/oauth2's TokenSource.
// x/oauth2 has no public way to add parameters to the refresh grant, so the
// RFC 8707 resource value is injected into the form the library already built by
// the round tripper below: the request shape, the client authentication style,
// the token decoding and the error handling all stay the library's.
func (s *Service) Refresh(ctx context.Context, req RefreshRequest) (Token, error) {
	endpoint, err := parseAbsoluteURL(req.TokenURL)
	if err != nil {
		return Token{}, fmt.Errorf("%w: token url %q", ErrConfig, req.TokenURL)
	}
	if req.RefreshToken == "" {
		return Token{}, fmt.Errorf("%w: refresh token required", ErrConfig)
	}
	style, err := authStyle(req.AuthMethod)
	if err != nil {
		return Token{}, err
	}
	cfg := &oauth2.Config{
		ClientID:     req.ClientID,
		ClientSecret: req.ClientSecret,
		Endpoint: oauth2.Endpoint{
			TokenURL:  endpoint.String(),
			AuthStyle: style,
		},
	}
	ctx = withClient(ctx, s.refreshClient(endpoint.String(), req.Resource))
	tok, err := cfg.TokenSource(ctx, &oauth2.Token{RefreshToken: req.RefreshToken}).Token()
	if err != nil {
		return Token{}, tokenError("token refresh", err)
	}
	return s.tokenFrom(tok), nil
}

// refreshClient returns the service client with the resource-injecting round
// tripper on top, and keeps the client's redirect policy underneath.
func (s *Service) refreshClient(tokenURL, resource string) *http.Client {
	base := s.client
	out := *base
	transport := base.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	out.Transport = &resourceTransport{base: transport, tokenURL: tokenURL, resource: resource}
	return &out
}

// withClient binds an HTTP client to the context x/oauth2 reads it from.
func withClient(ctx context.Context, c *http.Client) context.Context {
	return context.WithValue(ctx, oauth2.HTTPClient, c)
}

// xctx is the context every x/oauth2 call must run under. The library falls back
// to http.DefaultClient when the context carries no client, which would let an
// OAuth request escape the host's allowlist/SSRF sandbox entirely; binding the
// service client here is what keeps that traffic inside it.
func (s *Service) xctx(ctx context.Context) context.Context {
	return withClient(ctx, s.client)
}

// resourceTransport adds the RFC 8707 resource parameter to a refresh grant form.
// It only touches refresh_token requests aimed at the configured token endpoint,
// leaves every other request alone, and never rewrites the response.
type resourceTransport struct {
	base     http.RoundTripper
	tokenURL string
	resource string
}

func (t *resourceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if t.resource == "" || req.Method != http.MethodPost || !sameEndpoint(req.URL, t.tokenURL) {
		return t.base.RoundTrip(req)
	}
	const maxRefreshForm = 1 << 20
	form, err := io.ReadAll(io.LimitReader(req.Body, maxRefreshForm+1))
	if err != nil {
		req.Body.Close()
		return nil, err
	}
	req.Body.Close()
	if len(form) > maxRefreshForm {
		return nil, fmt.Errorf("oauth: refresh request form too large (>%d bytes)", maxRefreshForm)
	}
	values, err := url.ParseQuery(string(form))
	if err != nil {
		return nil, err
	}
	if values.Get("grant_type") != "refresh_token" || values.Get("resource") != "" {
		req.Body = io.NopCloser(bytes.NewReader(form))
		return t.base.RoundTrip(req)
	}
	values.Set("resource", t.resource)
	encoded := values.Encode()
	req.Body = io.NopCloser(strings.NewReader(encoded))
	req.ContentLength = int64(len(encoded))
	req.GetBody = func() (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader(encoded)), nil
	}
	return t.base.RoundTrip(req)
}

// sameEndpoint compares scheme, host and path of two URLs; the query is
// irrelevant because the token parameters live in the form.
func sameEndpoint(a *url.URL, raw string) bool {
	b, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return a.Scheme == b.Scheme && a.Host == b.Host && strings.TrimRight(a.Path, "/") == strings.TrimRight(b.Path, "/")
}

// --- device authorization (RFC 8628) ---

// DeviceAuthorizeRequest is one host.oauth.deviceAuthorize call.
type DeviceAuthorizeRequest struct {
	DeviceAuthorizationEndpoint string `json:"deviceAuthorizationEndpoint"`
	ClientID                    string `json:"clientId"`
	Scope                       string `json:"scope"`
}

// DeviceAuthorization is the code pair a device shows to the user.
type DeviceAuthorization struct {
	DeviceCode              string `json:"deviceCode"`
	UserCode                string `json:"userCode"`
	VerificationURI         string `json:"verificationUri"`
	VerificationURIComplete string `json:"verificationUriComplete,omitempty"`
	ExpiresIn               int64  `json:"expiresIn"`
	ExpiresAtMs             int64  `json:"expiresAtMs"`
	Interval                int64  `json:"interval"`
}

// DeviceAuthorize starts the device flow with oauth2.Config.DeviceAuth.
func (s *Service) DeviceAuthorize(ctx context.Context, req DeviceAuthorizeRequest) (DeviceAuthorization, error) {
	endpoint, err := parseAbsoluteURL(req.DeviceAuthorizationEndpoint)
	if err != nil {
		return DeviceAuthorization{}, fmt.Errorf("%w: device authorization endpoint %q", ErrConfig, req.DeviceAuthorizationEndpoint)
	}
	cfg := &oauth2.Config{
		ClientID: req.ClientID,
		Endpoint: oauth2.Endpoint{DeviceAuthURL: endpoint.String()},
	}
	opts := []oauth2.AuthCodeOption{}
	if req.Scope != "" {
		opts = append(opts, oauth2.SetAuthURLParam("scope", req.Scope))
	}
	resp, err := cfg.DeviceAuth(s.xctx(ctx), opts...)
	if err != nil {
		return DeviceAuthorization{}, tokenError("device authorization", err)
	}
	out := DeviceAuthorization{
		DeviceCode:              resp.DeviceCode,
		UserCode:                resp.UserCode,
		VerificationURI:         resp.VerificationURI,
		VerificationURIComplete: resp.VerificationURIComplete,
		ExpiresIn:               int64(time.Until(resp.Expiry).Seconds()),
		Interval:                resp.Interval,
	}
	if out.ExpiresIn > 0 {
		out.ExpiresAtMs = s.now().UnixMilli() + out.ExpiresIn*1000
	}
	return out, nil
}

// DeviceAccessTokenRequest is one host.oauth.deviceAccessToken call.
type DeviceAccessTokenRequest struct {
	TokenURL     string `json:"tokenUrl"`
	DeviceCode   string `json:"deviceCode"`
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	AuthMethod   string `json:"authMethod"`
}

// DeviceAccessToken polls the token endpoint once with oauth2's device grant.
func (s *Service) DeviceAccessToken(ctx context.Context, req DeviceAccessTokenRequest) (Token, error) {
	endpoint, err := parseAbsoluteURL(req.TokenURL)
	if err != nil {
		return Token{}, fmt.Errorf("%w: token url %q", ErrConfig, req.TokenURL)
	}
	if req.DeviceCode == "" {
		return Token{}, fmt.Errorf("%w: device code required", ErrConfig)
	}
	style, err := authStyle(req.AuthMethod)
	if err != nil {
		return Token{}, err
	}
	cfg := &oauth2.Config{
		ClientID:     req.ClientID,
		ClientSecret: req.ClientSecret,
		Endpoint: oauth2.Endpoint{
			TokenURL:  endpoint.String(),
			AuthStyle: style,
		},
	}
	tok, err := cfg.DeviceAccessToken(s.xctx(ctx), &oauth2.DeviceAuthResponse{DeviceCode: req.DeviceCode})
	if err != nil {
		return Token{}, tokenError("device token", err)
	}
	return s.tokenFrom(tok), nil
}

// --- token normalization ---

// tokenFrom lifts the x/oauth2 token into the camelCase shape plugins read and
// computes expiresAtMs on the host clock.
func (s *Service) tokenFrom(tok *oauth2.Token) Token {
	out := Token{
		AccessToken:  tok.AccessToken,
		RefreshToken: tok.RefreshToken,
		TokenType:    tok.Type(),
		ExpiresIn:    tok.ExpiresIn,
		Scope:        extraString(tok, "scope"),
		Issuer:       extraString(tok, "issuer"),
	}
	if out.ExpiresIn <= 0 && !tok.Expiry.IsZero() {
		// Some servers only make the expiry absolute; the remaining lifetime is
		// still derivable without trusting the local wall clock for the base.
		out.ExpiresIn = int64(time.Until(tok.Expiry).Seconds())
	}
	if out.ExpiresIn > 0 {
		out.ExpiresAtMs = s.now().UnixMilli() + out.ExpiresIn*1000
	}
	return out
}

// extraString reads a provider extension field (scope, issuer) that x/oauth2
// keeps in the raw token response.
func extraString(tok *oauth2.Token, key string) string {
	v, ok := tok.Extra(key).(string)
	if !ok {
		return ""
	}
	return v
}
