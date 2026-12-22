package mcp

// oauth.go is the MCP upstream OAuth branch (design §5.3): oauth-mode
// servers authenticate through the gateway-core OAuth flow
// (internal/mcpoauth), which owns discovery, sessions and refresh
// rotation. The proxy only walks the server's accounts in weight
// order, injects the headers the core returns for the first usable
// one, and on an upstream 401 refreshes once (singleflight per
// server+account) and retries the original request exactly once

import (
	"context"
	"strings"
	"sync"

	"agentfacade/internal/store"
)

// OAuthCallback is one authorization callback's query values. Only these
// fields are read off the query; token/error text never reaches a log
type OAuthCallback struct {
	State            string
	Code             string
	Error            string
	ErrorDescription string
	Iss              string
}

// oauthCredentialMissing is the -32031 answer for an oauth server whose
// accounts cannot authenticate right now; reason names which of the
// core's verdicts produced it
func oauthCredentialMissing(reason string) *proxyError {
	return &proxyError{
		status:  502,
		code:    codeMissingCredential,
		message: "mcp credential unavailable",
		data:    map[string]any{"reason": reason},
	}
}

// cleanHeaders drops empty and malformed names so a credential can never
// inject a header line break or a blank value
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

// usableHeaders reports whether a header set can authenticate an
// upstream request: at least one non-empty name and value
func usableHeaders(headers map[string]string) bool {
	for name, value := range headers {
		if strings.TrimSpace(name) != "" && strings.TrimSpace(value) != "" {
			return true
		}
	}
	return false
}

// refreshCall is one in-flight core refresh; waiters share its outcome so a
// burst of 401s consumes the refresh token exactly once (design §5.3 step 2)
type refreshCall struct {
	done    chan struct{}
	headers map[string]string
	ok      bool
}

// refreshFlights coalesces refreshes per server+account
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
	// other accounts' refreshes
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

// refresh performs (or joins) one core refresh for server+account. The
// core clears the stored session on failure, so a refused refresh can
// never fall back to resending the stale token
func (p *Proxy) refresh(ctx context.Context, srv store.McpServerRow, accountID string) (map[string]string, bool) {
	key := refreshKey(srv.ID, accountID)
	return p.flights.do(key, func() (map[string]string, bool) {
		if p.MCPOAuth == nil {
			return nil, false
		}
		result, err := p.MCPOAuth.Refresh(ctx, accountID)
		if err != nil {
			p.logger().Warn("mcp oauth refresh failed",
				"server", srv.ID, "account", accountID, "reason", "core_error")
			return nil, false
		}
		if result.State != "ready" || !usableHeaders(result.Headers) {
			reason := strings.TrimSpace(result.State)
			if reason == "" {
				reason = "expired"
			}
			p.logger().Warn("mcp oauth refresh failed",
				"server", srv.ID, "account", accountID, "reason", reason)
			return nil, false
		}
		return cleanHeaders(result.Headers), true
	})
}

// selectOAuthCredential walks the server's enabled accounts in the store's
// weight order and returns the first one whose core session authenticates
// An expired account gets one refresh attempt; a failed refresh leaves it
// expired (the core cleared its session) while other accounts are still
// tried so one dead login does not take the whole server down
func (p *Proxy) selectOAuthCredential(ctx context.Context, srv store.McpServerRow) (credential, *proxyError) {
	if p.MCPOAuth == nil {
		return credential{}, oauthCredentialMissing("missing_credential")
	}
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
		result, err := p.MCPOAuth.Headers(ctx, row.ID)
		if err != nil {
			p.logger().Warn("mcp oauth headers failed",
				"server", srv.ID, "account", row.ID, "reason", "core_error")
			continue
		}
		switch {
		case result.State == "ready" && usableHeaders(result.Headers):
			return credential{accountID: row.ID, oauth: true, headers: cleanHeaders(result.Headers)}, nil
		case result.State == "expired":
			headers, ok := p.refresh(ctx, srv, row.ID)
			if ok {
				return credential{accountID: row.ID, oauth: true, headers: headers}, nil
			}
			expired = true
		case result.State == "missing":
			// The account never logged in; it simply does not participate
		default:
			p.logger().Warn("mcp oauth headers failed",
				"server", srv.ID, "account", row.ID, "reason", "bad_reply")
		}
	}
	if expired {
		return credential{}, oauthCredentialMissing("oauth_expired")
	}
	return credential{}, oauthCredentialMissing("missing_credential")
}
