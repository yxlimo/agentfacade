package mcp

// oauth.go is the MCP upstream OAuth branch (design §5.3): the proxy passes a
// server URL, an account and a WWW-Authenticate challenge to a plugin that
// exports mcpAuthHeaders/mcpAuthRefresh, and injects only the headers that
// plugin returns. No OAuth parameter is parsed or invented here — the gateway
// core must stay free of vendor flows.

import (
	"context"
	"encoding/json"
	"strings"
	"sync"

	"agentfacade/internal/store"
)

// OAuthCallback is one authorization callback's query values. Only these
// fields are read off the query; token/error text never reaches a log.
type OAuthCallback struct {
	State            string
	Code             string
	Error            string
	ErrorDescription string
	Iss            string
}

// AuthPlugins is the plugin face the oauth branch needs. A separate interface
// (not *pluginrt.Host) so the proxy keeps compiling without the plugin runtime
// in tests that only exercise api_key.
type AuthPlugins interface {
	// McpAuthPluginIDs lists active plugins exporting mcpAuthHeaders.
	McpAuthPluginIDs() []string
	// CallMulti dispatches one hook with positional JS arguments; accountID
	// binds host.store to that account.
	CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error)
}

// authResult is the plugin's mcpAuthHeaders/mcpAuthRefresh reply.
type authResult struct {
	state   string
	headers map[string]string
}

// authState words the plugin contract defines.
const (
	authStateReady   = "ready"
	authStateMissing = "missing"
	authStateExpired = "expired"
)

// authResultOf parses the reply shape. A wrong shape is reported as an error
// so the caller logs the reason instead of sending an unauthenticated request.
func authResultOf(raw json.RawMessage) (authResult, error) {
	var wire struct {
		State   string            `json:"state"`
		Headers map[string]string `json:"headers"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return authResult{}, err
	}
	return authResult{state: strings.TrimSpace(wire.State), headers: wire.Headers}, nil
}

// usable reports whether the reply can authenticate an upstream request:
// ready state and at least one non-empty header.
func (r authResult) usable() bool {
	if r.state != authStateReady {
		return false
	}
	for name, value := range r.headers {
		if strings.TrimSpace(name) != "" && strings.TrimSpace(value) != "" {
			return true
		}
	}
	return false
}

// cleanHeaders drops empty and malformed names so a plugin cannot inject a
// header line break or a blank value.
func cleanHeaders(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for name, value := range in {
		name = strings.TrimSpace(name)
		if name == "" || strings.ContainsAny(name, "\r\n:") {
			continue
		}
		if value == "" {
			out[name] = value
			continue
		}
		if strings.ContainsAny(value, "\r\n") {
			continue
		}
		out[name] = value
	}
	return out
}

// authPluginFor resolves the plugin that authenticates this server: the first
// of the server's own plugin ids with the mcp_auth capability, else the only
// active mcp_auth plugin in the registry. Anything else is ambiguous and must
// not guess (two auth plugins would silently pick whichever sorted first).
func (p *Proxy) authPluginFor(srv store.McpServerRow) (string, *proxyError) {
	if p.Plugins == nil {
		return "", authPluginMissing()
	}
	available := p.Plugins.McpAuthPluginIDs()
	if len(available) == 0 {
		return "", authPluginMissing()
	}
	has := make(map[string]bool, len(available))
	for _, id := range available {
		has[id] = true
	}
	for _, id := range srv.PluginIDs {
		if has[strings.TrimSpace(id)] {
			return strings.TrimSpace(id), nil
		}
	}
	if len(available) == 1 {
		return available[0], nil
	}
	return "", authPluginMissing()
}

func authPluginMissing() *proxyError {
	return &proxyError{
		status:  502,
		code:    codeMissingCredential,
		message: "mcp credential unavailable",
		data:    map[string]any{"reason": "missing_auth_plugin"},
	}
}

func oauthCredentialMissing(reason string) *proxyError {
	return &proxyError{
		status:  502,
		code:    codeMissingCredential,
		message: "mcp credential unavailable",
		data:    map[string]any{"reason": reason},
	}
}

// oauthContext is the ctx handed to mcpAuthHeaders/mcpAuthRefresh.
func oauthContext(srv store.McpServerRow, accountID string) map[string]any {
	return map[string]any{
		"serverId":  srv.ID,
		"serverUrl": srv.URL,
		"accountId": accountID,
	}
}

// authHeadersOf asks the plugin for one account's headers. It returns the
// parsed reply and never logs header values.
func (p *Proxy) authHeadersOf(ctx context.Context, pluginID string, srv store.McpServerRow, accountID string) (authResult, error) {
	raw, err := p.Plugins.CallMulti(ctx, pluginID, accountID, "mcpAuthHeaders", nil, oauthContext(srv, accountID))
	if err != nil {
		return authResult{}, err
	}
	return authResultOf(raw)
}

// refreshCall is one in-flight mcpAuthRefresh; waiters share its outcome so a
// burst of 401s consumes the refresh token exactly once (design §5.3 step 2).
type refreshCall struct {
	done    chan struct{}
	headers map[string]string
	ok      bool
}

// refreshFlights coalesces mcpAuthRefresh per server+account.
type refreshFlights struct {
	mu    sync.Mutex
	calls map[string]*refreshCall
}

func (f *refreshFlights) do(key string, run func() (map[string]string, bool)) (map[string]string, bool) {
	f.mu.Lock()
	if f.calls == nil {
		f.calls = map[string]*refreshCall{}
	}
	if call, ok := f.calls[key]; ok {
		f.mu.Unlock()
		<-call.done
		return call.headers, call.ok
	}
	call := &refreshCall{done: make(chan struct{})}
	f.calls[key] = call
	f.mu.Unlock()

	// The refresh runs outside the lock: a slow token endpoint must not block
	// other accounts' refreshes.
	call.headers, call.ok = run()

	f.mu.Lock()
	delete(f.calls, key)
	f.mu.Unlock()
	close(call.done)
	return call.headers, call.ok
}

func refreshKey(serverID, accountID string) string {
	return serverID + "\x00" + accountID
}

// refresh performs (or joins) one mcpAuthRefresh for server+account.
func (p *Proxy) refresh(ctx context.Context, pluginID string, srv store.McpServerRow, accountID, wwwAuthenticate string) (map[string]string, bool) {
	key := refreshKey(srv.ID, accountID)
	return p.flights.do(key, func() (map[string]string, bool) {
		challenge := map[string]any{
			"status":          401,
			"wwwAuthenticate": wwwAuthenticate,
		}
		raw, err := p.Plugins.CallMulti(ctx, pluginID, accountID, "mcpAuthRefresh", nil, oauthContext(srv, accountID), challenge)
		if err != nil {
			p.logger().Warn("mcp oauth refresh failed",
				"server", srv.ID, "account", accountID, "plugin", pluginID, "reason", "hook_error")
			return nil, false
		}
		result, err := authResultOf(raw)
		if err != nil {
			p.logger().Warn("mcp oauth refresh failed",
				"server", srv.ID, "account", accountID, "plugin", pluginID, "reason", "bad_reply")
			return nil, false
		}
		if !result.usable() {
			p.logger().Warn("mcp oauth refresh failed",
				"server", srv.ID, "account", accountID, "plugin", pluginID, "reason", result.state)
			return nil, false
		}
		return cleanHeaders(result.headers), true
	})
}

// selectOAuthCredential walks the server's enabled accounts in the store's
// weight order and returns the first one whose plugin headers authenticate.
// A refresh that fails leaves that account expired; other accounts are still
// tried so one expired login does not take the whole server down.
func (p *Proxy) selectOAuthCredential(ctx context.Context, srv store.McpServerRow, pluginID string) (credential, *proxyError) {
	if p.Store == nil {
		return credential{}, oauthCredentialMissing("missing_credential")
	}
	rows, err := p.Store.ListProviders(ctx)
	if err != nil {
		return credential{}, &proxyError{
			status:  500,
			code:    codeInternalError,
			message: "mcp account read failed",
		}
	}
	expired := false
	for _, row := range rows {
		if row.Platform != srv.ID || !row.Enabled {
			continue
		}
		result, err := p.authHeadersOf(ctx, pluginID, srv, row.ID)
		if err != nil {
			p.logger().Warn("mcp oauth headers failed",
				"server", srv.ID, "account", row.ID, "plugin", pluginID, "reason", "hook_error")
			continue
		}
		switch {
		case result.state == authStateReady && result.usable():
			return credential{accountID: row.ID, oauth: true, headers: cleanHeaders(result.headers)}, nil
		case result.state == authStateExpired:
			headers, ok := p.refresh(ctx, pluginID, srv, row.ID, "")
			if ok {
				return credential{accountID: row.ID, oauth: true, headers: headers}, nil
			}
			expired = true
		case result.state == authStateMissing:
			// The account never logged in; it simply does not participate.
		default:
			p.logger().Warn("mcp oauth headers failed",
				"server", srv.ID, "account", row.ID, "plugin", pluginID, "reason", "bad_reply")
		}
	}
	if expired {
		return credential{}, oauthCredentialMissing("oauth_expired")
	}
	return credential{}, oauthCredentialMissing("missing_credential")
}

