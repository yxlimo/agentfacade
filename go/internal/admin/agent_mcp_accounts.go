package admin

import (
	"context"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

// AgentMCPAccountView is the model-visible projection of one MCP account.
// Credential values are never included; only the account's login state and
// expiry are shown so the chat model can decide whether to start OAuth.
type AgentMCPAccountView struct {
	ID               string `json:"id"`
	Platform         string `json:"platform"`
	Alias            string `json:"alias,omitempty"`
	Enabled          bool   `json:"enabled"`
	CredentialKind   string `json:"credentialKind,omitempty"`
	CredentialStatus string `json:"credentialStatus,omitempty"`
	ExpiresAtMs      int64  `json:"expiresAtMs,omitempty"`
	Detail           string `json:"detail,omitempty"`
}

// AgentLoginView is the model-visible projection of one login window. The
// authorization URL is intentionally included (the model must hand it to the
// user); authorization codes, state, PKCE values and tokens never enter this
// struct.
type AgentLoginView struct {
	OK                    bool   `json:"ok"`
	Message               string `json:"message,omitempty"`
	LoginID               string `json:"loginId,omitempty"`
	UpstreamID            string `json:"upstreamId,omitempty"`
	AccountID             string `json:"accountId,omitempty"`
	Status                string `json:"status,omitempty"`
	Method                string `json:"method,omitempty"`
	AuthorizationURL      string `json:"authorizationUrl,omitempty"`
	UserCode              string `json:"userCode,omitempty"`
	ExpiresAtMs           int64  `json:"expiresAtMs,omitempty"`
	CredentialKind        string `json:"credentialKind,omitempty"`
	CredentialStatus      string `json:"credentialStatus,omitempty"`
	CredentialExpiresAtMs int64  `json:"credentialExpiresAtMs,omitempty"`
}

func agentLoginViewFromProto(ok bool, message string, sess *adminv1.LoginSession) AgentLoginView {
	view := AgentLoginView{OK: ok, Message: message}
	if sess == nil {
		return view
	}
	view.LoginID = sess.GetLoginId()
	view.UpstreamID = sess.GetUpstreamId()
	view.AccountID = sess.GetAccountId()
	view.Status = sess.GetStatus()
	view.Method = sess.GetMethod()
	view.AuthorizationURL = sess.GetAuthorizationUrl()
	view.UserCode = sess.GetUserCode()
	view.ExpiresAtMs = sess.GetExpiresAt()
	if cred := sess.GetCredential(); cred != nil {
		view.CredentialKind = cred.GetKind()
		view.CredentialStatus = credentialStateNameOf(cred.GetStatus())
		view.CredentialExpiresAtMs = cred.GetExpiresAt()
	}
	return view
}

func credentialStateNameOf(state adminv1.CredentialState) string {
	switch state {
	case adminv1.CredentialState_CREDENTIAL_STATE_USABLE:
		return "usable"
	case adminv1.CredentialState_CREDENTIAL_STATE_EXPIRED:
		return "expired"
	case adminv1.CredentialState_CREDENTIAL_STATE_ERROR:
		return "error"
	case adminv1.CredentialState_CREDENTIAL_STATE_MISSING:
		return "missing"
	default:
		return ""
	}
}

// AgentListMcpAccounts lists accounts under one MCP server with their
// credential state. Only the session/api_key status and expiry are exposed.
func (s *service) AgentListMcpAccounts(ctx context.Context, serverID string) ([]AgentMCPAccountView, error) {
	accounts, err := s.ListAccounts(ctx, connect.NewRequest(&adminv1.ListAccountsRequest{}))
	if err != nil {
		return nil, err
	}
	credResp, err := s.ListCredentials(ctx, connect.NewRequest(&adminv1.ListCredentialsRequest{}))
	if err != nil {
		return nil, err
	}
	creds := map[string]*adminv1.Credential{}
	for _, c := range credResp.Msg.GetCredentials() {
		id := c.GetAccountId()
		existing := creds[id]
		if existing == nil {
			creds[id] = c
			continue
		}
		// Prefer the session credential for OAuth accounts, and a usable
		// credential over an expired/missing one for the same kind.
		better := c.GetKind() == "session" && existing.GetKind() != "session"
		if !better && c.GetKind() == existing.GetKind() &&
			c.GetStatus() == "usable" && existing.GetStatus() != "usable" {
			better = true
		}
		if better {
			creds[id] = c
		}
	}
	out := []AgentMCPAccountView{}
	for _, a := range accounts.Msg.GetAccounts() {
		if serverID != "" && a.GetPlatform() != serverID {
			continue
		}
		view := AgentMCPAccountView{
			ID:       a.GetId(),
			Platform: a.GetPlatform(),
			Alias:    a.GetAlias(),
			Enabled:  a.GetEnabled(),
		}
		if c := creds[a.GetId()]; c != nil {
			view.CredentialKind = c.GetKind()
			view.CredentialStatus = c.GetStatus()
			view.ExpiresAtMs = c.GetExpiresAt()
			view.Detail = c.GetLabel()
		} else {
			view.CredentialStatus = "missing"
		}
		out = append(out, view)
	}
	return out, nil
}

// AgentAddMcpAccount creates one account row under an MCP server.
func (s *service) AgentAddMcpAccount(ctx context.Context, serverID, alias string) (AgentMCPAccountView, error) {
	serverID = strings.TrimSpace(serverID)
	if serverID == "" {
		return AgentMCPAccountView{}, adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument, "mcp account requires serverId")
	}
	resp, err := s.AddAccount(ctx, connect.NewRequest(&adminv1.AddAccountRequest{
		Platform: serverID,
		Alias:    strings.TrimSpace(alias),
	}))
	if err != nil {
		return AgentMCPAccountView{}, err
	}
	id := resp.Msg.GetId()
	accounts, err := s.AgentListMcpAccounts(ctx, serverID)
	if err != nil {
		return AgentMCPAccountView{ID: id, Platform: serverID, Alias: strings.TrimSpace(alias), Enabled: true}, nil
	}
	for _, a := range accounts {
		if a.ID == id {
			return a, nil
		}
	}
	return AgentMCPAccountView{ID: id, Platform: serverID, Alias: strings.TrimSpace(alias), Enabled: true}, nil
}

// AgentBeginLogin starts one browser/OAuth login for an MCP account. origin
// is the panel origin from the chat request (may be empty for API clients).
func (s *service) AgentBeginLogin(ctx context.Context, upstreamID, accountID, origin string) (AgentLoginView, error) {
	req := connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: strings.TrimSpace(upstreamID),
		AccountId:  strings.TrimSpace(accountID),
	})
	if o := strings.TrimSpace(origin); o != "" {
		req.Header().Set("Origin", o)
	}
	resp, err := s.BeginLogin(ctx, req)
	if err != nil {
		return AgentLoginView{}, err
	}
	return agentLoginViewFromProto(resp.Msg.GetOk(), resp.Msg.GetMessage(), resp.Msg.GetSession()), nil
}

// AgentGetLoginStatus answers one login window and advances its poll once.
func (s *service) AgentGetLoginStatus(ctx context.Context, loginID string) (AgentLoginView, error) {
	resp, err := s.GetLoginStatus(ctx, connect.NewRequest(&adminv1.GetLoginStatusRequest{
		LoginId: strings.TrimSpace(loginID),
	}))
	if err != nil {
		return AgentLoginView{}, err
	}
	return agentLoginViewFromProto(resp.Msg.GetOk(), resp.Msg.GetMessage(), resp.Msg.GetSession()), nil
}

// AgentCancelLogin cancels a pending login window.
func (s *service) AgentCancelLogin(ctx context.Context, loginID string) (bool, string, error) {
	resp, err := s.CancelLogin(ctx, connect.NewRequest(&adminv1.CancelLoginRequest{
		LoginId: strings.TrimSpace(loginID),
	}))
	if err != nil {
		return false, "", err
	}
	return resp.Msg.GetOk(), resp.Msg.GetMessage(), nil
}
