package oauth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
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
	// Extra carries provider extension fields (e.g. org_id, device status)
	// that the normalized fields above do not model. It never holds the
	// standard token fields.
	Extra map[string]any `json:"extra,omitempty"`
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
	Headers      map[string]string `json:"headers"`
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
	tok, err := cfg.Exchange(s.withHeaders(ctx, req.Headers), req.Code, opts...)
	if err != nil {
		return Token{}, tokenError("token exchange", err)
	}
	return s.tokenFrom(tok), nil
}

// RefreshRequest is one host.oauth.refresh call.
type RefreshRequest struct {
	TokenURL     string            `json:"tokenUrl"`
	RefreshToken string            `json:"refreshToken"`
	ClientID     string            `json:"clientId"`
	ClientSecret string            `json:"clientSecret"`
	AuthMethod   string            `json:"authMethod"`
	Resource     string            `json:"resource"`
	Headers      map[string]string `json:"headers"`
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
	ctx = withClient(ctx, s.refreshClient(endpoint.String(), req.Resource, req.Headers))
	tok, err := cfg.TokenSource(ctx, &oauth2.Token{RefreshToken: req.RefreshToken}).Token()
	if err != nil {
		return Token{}, tokenError("token refresh", err)
	}
	return s.tokenFrom(tok), nil
}

// refreshClient returns the service client with the resource-injecting round
// tripper on top, and keeps the client's redirect policy underneath.
func (s *Service) refreshClient(tokenURL, resource string, headers map[string]string) *http.Client {
	base := s.client
	out := *base
	transport := base.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	transport = &resourceTransport{base: transport, tokenURL: tokenURL, resource: resource}
	if len(headers) > 0 {
		transport = &headerTransport{base: transport, headers: headers}
	}
	out.Transport = transport
	return &out
}

// headerTransport applies plugin-supplied headers (User-Agent, Accept, vendor
// headers) to SDK-built OAuth requests. The SDKs otherwise use Go's defaults,
// which some vendor token endpoints reject.
type headerTransport struct {
	base    http.RoundTripper
	headers map[string]string
}

func (t *headerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	applyHeaders(req, t.headers)
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

func applyHeaders(req *http.Request, headers map[string]string) {
	for key, value := range headers {
		if strings.TrimSpace(key) == "" || strings.ContainsAny(key, "\r\n") || strings.ContainsAny(value, "\r\n") {
			continue
		}
		req.Header.Set(key, value)
	}
}

// withHeaders binds a copy of the service client with extra headers to the
// context x/oauth2 reads its HTTP client from.
func (s *Service) withHeaders(ctx context.Context, headers map[string]string) context.Context {
	if len(headers) == 0 {
		return s.xctx(ctx)
	}
	base := s.client.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	out := *s.client
	out.Transport = &headerTransport{base: base, headers: headers}
	return withClient(ctx, &out)
}

// withClient binds an HTTP client to the context x/oauth2 reads it from.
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
	DeviceAuthorizationEndpoint string            `json:"deviceAuthorizationEndpoint"`
	ClientID                    string            `json:"clientId"`
	Scope                       string            `json:"scope"`
	ExtraParams                 map[string]string `json:"extraParams"`
	Headers                     map[string]string `json:"headers"`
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
	for key, value := range req.ExtraParams {
		opts = append(opts, oauth2.SetAuthURLParam(key, value))
	}
	resp, err := cfg.DeviceAuth(s.withHeaders(ctx, req.Headers), opts...)
	if err != nil {
		return DeviceAuthorization{}, tokenError("device authorization", err)
	}
	out := DeviceAuthorization{
		DeviceCode:              resp.DeviceCode,
		UserCode:                resp.UserCode,
		VerificationURI:         resp.VerificationURI,
		VerificationURIComplete: resp.VerificationURIComplete,
		ExpiresIn:               int64(math.Round(time.Until(resp.Expiry).Seconds())),
		Interval:                resp.Interval,
	}
	if out.ExpiresIn > 0 {
		out.ExpiresAtMs = s.now().UnixMilli() + out.ExpiresIn*1000
	}
	return out, nil
}

// DeviceAccessTokenRequest is one host.oauth.deviceAccessToken call.
type DeviceAccessTokenRequest struct {
	TokenURL     string            `json:"tokenUrl"`
	DeviceCode   string            `json:"deviceCode"`
	ClientID     string            `json:"clientId"`
	ClientSecret string            `json:"clientSecret"`
	AuthMethod   string            `json:"authMethod"`
	ExtraParams  map[string]string `json:"extraParams"`
	Headers      map[string]string `json:"headers"`
}

// DeviceAccessToken polls the token endpoint once with the RFC 8628 device
// grant. x/oauth2's DeviceAccessToken loops internally and cannot return
// authorization_pending to a caller-driven poll, so the single request uses
// the same form/client-auth rules as the SDK and normalizes the response the
// same way tokenFrom does.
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
	form := url.Values{}
	form.Set("grant_type", "urn:ietf:params:oauth:grant-type:device_code")
	form.Set("device_code", req.DeviceCode)
	if req.ClientID != "" {
		form.Set("client_id", req.ClientID)
	}
	if style == oauth2.AuthStyleInParams && req.ClientSecret != "" {
		form.Set("client_secret", req.ClientSecret)
	}
	for key, value := range req.ExtraParams {
		form.Set(key, value)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), strings.NewReader(form.Encode()))
	if err != nil {
		return Token{}, fmt.Errorf("%w: device token request", ErrConfig)
	}
	httpReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	httpReq.Header.Set("Accept", "application/json")
	if style == oauth2.AuthStyleInHeader {
		httpReq.SetBasicAuth(url.QueryEscape(req.ClientID), url.QueryEscape(req.ClientSecret))
	}
	applyHeaders(httpReq, req.Headers)
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return Token{}, tokenError("device token", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Token{}, fmt.Errorf("oauth: device token failed: %w", scrub(err))
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return Token{}, &StatusError{
			Op:     "device token",
			Status: resp.StatusCode,
			Code:   errorCodeFromBody(body),
		}
	}
	return s.tokenFromJSON(body)
}

// errorCodeFromBody extracts only the OAuth error code; the body itself is
// never forwarded because token failures can echo sensitive parameters.
func errorCodeFromBody(body []byte) string {
	var obj map[string]any
	if json.Unmarshal(body, &obj) == nil {
		if code, ok := obj["error"].(string); ok {
			return code
		}
	}
	if vals, err := url.ParseQuery(string(body)); err == nil {
		return vals.Get("error")
	}
	return ""
}

// tokenFromJSON normalizes a JSON token response from the single device poll
// and keeps provider extension fields (org_id, non-standard status) in Extra.
func (s *Service) tokenFromJSON(body []byte) (Token, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var raw map[string]any
	if err := dec.Decode(&raw); err != nil {
		return Token{}, &StatusError{Op: "device token"}
	}
	if code, ok := raw["error"].(string); ok && code != "" {
		return Token{}, &StatusError{Op: "device token", Code: code}
	}
	out := Token{}
	extra := map[string]any{}
	for key, value := range raw {
		switch key {
		case "access_token":
			out.AccessToken, _ = value.(string)
		case "refresh_token":
			out.RefreshToken, _ = value.(string)
		case "token_type":
			out.TokenType, _ = value.(string)
		case "expires_in":
			out.ExpiresIn = jsonInt64(value)
		case "scope":
			out.Scope, _ = value.(string)
		case "issuer":
			out.Issuer, _ = value.(string)
		default:
			extra[key] = value
		}
	}
	if len(extra) > 0 {
		out.Extra = extra
	}
	if out.TokenType == "" && out.AccessToken != "" {
		out.TokenType = "Bearer"
	}
	if out.ExpiresIn > 0 {
		out.ExpiresAtMs = s.now().UnixMilli() + out.ExpiresIn*1000
	}
	return out, nil
}

func jsonInt64(value any) int64 {
	switch v := value.(type) {
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return i
		}
		if f, err := v.Float64(); err == nil {
			return int64(f)
		}
	case float64:
		return int64(v)
	case string:
		if i, err := strconv.ParseInt(v, 10, 64); err == nil {
			return i
		}
	}
	return 0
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
