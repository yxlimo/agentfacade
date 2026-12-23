// mcp_oauth_core.go routes oauth-mode MCP servers through the gateway
// core OAuth flow (internal/mcpoauth) instead of a plugin: BeginLogin
// starts the browser window there, GetLoginStatus polls it back, and
// the credential projection shows only the session slot. The pending
// login keeps the flat "state"/"callback" poll fields the callback
// handler already writes, so the public callback route needs no change
package admin

import (
	"context"
	"errors"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/store"
)

// mcpOAuthCoreKind is the Poll["kind"] marker identifying a pending
// login the core OAuth flow owns; plugin logins carry their plugin id
// there instead, and pollLoginOnce forks on this value
const mcpOAuthCoreKind = "mcp-oauth-core"

// mcpServerGetter is the optional store face that resolves one MCP
// server row; *store.Store satisfies it and narrower test stores that
// lack it simply never route to the core flow
type mcpServerGetter interface {
	GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
}

// mcpOAuthServerForPlatform resolves the MCP server behind a platform
// id and reports whether it runs in oauth mode. An account row's
// Platform is its MCP server id, which is also the lookup key; any
// non-MCP platform misses the side table and stays on the plugin path
func mcpOAuthServerForPlatform(ctx context.Context, st any, platformID string) (store.McpServerRow, bool) {
	getter, ok := st.(mcpServerGetter)
	if !ok || getter == nil {
		return store.McpServerRow{}, false
	}
	row, found, err := getter.GetMcpServer(ctx, strings.TrimSpace(platformID))
	if err != nil || !found {
		return store.McpServerRow{}, false
	}
	if strings.TrimSpace(row.AuthMode) != "oauth" {
		return store.McpServerRow{}, false
	}
	return row, true
}

// beginMCPOAuthLogin starts one core OAuth login for an oauth-mode MCP
// account and stores the pending window. Its Ok=false answers mirror
// the plugin path's shape so the panel renders both the same way
func (s *service) beginMCPOAuthLogin(ctx context.Context, st loginStore, row store.ProviderRow, server store.McpServerRow, origin string) (*connect.Response[adminv1.BeginLoginResponse], error) {
	if s.deps.MCPOAuth == nil {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok:      false,
			Message: "这个上游没有登录方式：OAuth 登录还没有就绪，请重新发起登录。",
		}), nil
	}
	cleanupLogins(ctx, st)
	loginID := newLoginID()
	result, err := s.deps.MCPOAuth.Begin(ctx, mcpoauth.BeginRequest{
		AccountID:     row.ID,
		ServerURL:     server.URL,
		Origin:        origin,
		ClientProfile: server.OAuthClientProfile,
	})
	if err != nil {
		// mcpoauth failures are panel sentences by construction; any
		// other error shape collapses to the generic login sentence so
		// no discovery detail (or credential) can ride back
		var coreErr *mcpoauth.Error
		message := "登录未成功。"
		if errors.As(err, &coreErr) {
			message = coreErr.Message
		}
		return connect.NewResponse(&adminv1.BeginLoginResponse{Ok: false, Message: message}), nil
	}
	poll := result.State.TicketMap()
	if poll == nil {
		poll = map[string]any{}
	}
	poll["kind"] = mcpOAuthCoreKind
	sess := &storedLogin{
		LoginID:          loginID,
		UpstreamID:       row.Platform,
		AccountID:        row.ID,
		Status:           "pending",
		Method:           result.Method,
		AuthorizationURL: result.AuthorizationURL,
		ExpiresAt:        result.ExpiresAtMs,
		Message:          result.Message,
		Poll:             poll,
	}
	if err := saveLogin(ctx, st, sess); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.BeginLoginResponse{
		Session: s.loginSessionMessage(ctx, st, sess), Ok: true, Message: sess.Message,
	}), nil
}

// releaseMCPOAuthCallback retires a pending core login's temporary
// /callback route when the login ends outside Poll (cancel/forget); a
// plugin login's poll map has no active entry so the call is a no-op
func (s *service) releaseMCPOAuthCallback(sess *storedLogin) {
	if s.deps.MCPOAuth == nil || sess == nil {
		return
	}
	if state := mcpoauth.TicketFromMap(sess.Poll).State; state != "" {
		s.deps.MCPOAuth.ReleaseActiveCallback(state)
	}
}

// pollMCPOAuthLogin advances one core-owned pending login by one round:
// the stored callback (or the authorization handoff endpoint) decides,
// and an approved round writes the session secret the core owns
func (s *service) pollMCPOAuthLogin(ctx context.Context, st loginStore, sess *storedLogin) (*storedLogin, error) {
	if sess.Method != "device" && sess.Method != "browser" {
		return sess, nil
	}
	if s.deps.MCPOAuth == nil {
		return sess, nil
	}
	ticket := mcpoauth.TicketFromMap(sess.Poll)
	var callback *mcpoauth.Callback
	if raw, ok := sess.Poll["callback"].(map[string]any); ok && len(raw) > 0 {
		cb := mcpoauth.CallbackFromMap(raw)
		callback = &cb
	}
	result, err := s.deps.MCPOAuth.Poll(ctx, mcpoauth.PollRequest{
		AccountID: sess.AccountID,
		Ticket:    ticket,
		Callback:  callback,
	})
	if err != nil {
		return s.finishLogin(ctx, st, sess, "failed", loginErrorTextOf(err), "")
	}
	switch result.State {
	case "approved":
		if result.Session == nil {
			return s.finishLogin(ctx, st, sess, "failed", "登录未成功。", "")
		}
		// The session secret is the credential every later reader
		// (routing, proxy headers, panel) already understands
		if err := s.deps.MCPOAuth.SaveSession(ctx, sess.AccountID, *result.Session); err != nil {
			return s.finishLogin(ctx, st, sess, "failed", "登录未成功。", "")
		}
		return s.finishLogin(ctx, st, sess, "approved", "登录完成。", mcpoauth.SessionKey(sess.AccountID))
	case "failed":
		message := strings.TrimSpace(result.Message)
		if message == "" {
			message = "登录未成功。"
		}
		return s.finishLogin(ctx, st, sess, "failed", message, "")
	default:
		return sess, nil
	}
}
