package admin

// login.go — the login face of AdminService (收尾单):
// ListCredentials / BeginLogin / GetLoginStatus / CancelLogin /
// LoginWithPassword / ExchangeLoginCode / ImportLoginToken /
// GetZcodeClaimStatus / ClaimZcodePlan.
//
// Semantics follow the TS login surface:
//   - lib/admin/login/sessions.ts — StoredLogin in the cache table
//     (login:<id>), beginLogin account resolution (account id wins,
//     else first account of the platform), getLoginStatus expiry,
//     cancelLogin wording, forgetLogins on account delete.
//   - lib/account/login-flow.ts — LoginFlow begin/poll/commit +
//     exchangeCode/importToken capabilities; plugin hooks dispatch
//     host-side only (派单 纪律).
//   - plugin-enable design §3.1 — the plugin-login layer: manifest.login +
//     a loginFlow export registers a platform's login; the admin face
//     resolves the account's platform plugin and dispatches begin / poll /
//     commit / submit / exchangeCode / importToken, never a per-kind list.
//   - lib/admin/login/exchange.ts — capability dispatch: no hook →
//     「这个平台不使用授权码/回填 token：<id>」.
//   - lib/admin/zcode-claim.ts — claim status/outcome shapes
//     (captcha config + offers; non-zcode account → fixed refusal).
//
// Hook reachability: plugin loginFlow hooks take positional arguments —
// begin(host, ctx), poll(host, ctx, ticket), commit(host, ctx, session),
// exchangeCode(host, ctx, code), importToken(host, ctx, token). They are
// dispatched through pluginrt.Host.CallMulti (host bound per call, nil first
// arg resolved through the module's bound host). GetLoginStatus drives one
// real poll round per call while the session is pending (TS's background
// pollLoop, panel-driven: no sleep, no goroutine); an approved round runs
// commit, writes the session secret (TS commit's writeSession force:true)
// and flips the stored login to approved. Failed/expired answers keep the
// plugin's own panel sentence.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"

	"github.com/MoeForge/moejs"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// loginStore is the store face the login RPCs forward to.
type loginStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
	ListCacheByPrefix(ctx context.Context, prefix string) ([]store.CacheRow, error)
	SetCache(ctx context.Context, id, data string) error
	DeleteCache(ctx context.Context, id string) (int, error)
}

func (s *service) loginStoreOf() loginStore {
	st, ok := s.deps.Providers.(loginStore)
	if !ok {
		return nil
	}
	return st
}

// ── stored login session (sessions.ts StoredLogin) ──

type storedLogin struct {
	LoginID          string         `json:"loginId"`
	UpstreamID       string         `json:"upstreamId"`
	AccountID        string         `json:"accountId"`
	Status           string         `json:"status"`
	Method           string         `json:"method"`
	AuthorizationURL string         `json:"authorizationUrl"`
	UserCode         string         `json:"userCode"`
	ExpiresAt        int64          `json:"expiresAt"`
	Message          string         `json:"message"`
	Username         string         `json:"username"`
	Poll             map[string]any `json:"poll"`
	CredentialID     string         `json:"credentialId"`
}

const loginCachePrefix = "login:"
const loginSessionTTLMs = 24 * 3600 * 1000

func loginCacheKey(loginID string) string { return loginCachePrefix + loginID }

func loadLogin(ctx context.Context, st loginStore, loginID string) (*storedLogin, error) {
	if loginID == "" {
		return nil, nil
	}
	rec, found, err := st.GetCache(ctx, loginCacheKey(loginID))
	if err != nil || !found {
		return nil, err
	}
	var sess storedLogin
	if err := json.Unmarshal([]byte(rec.Data), &sess); err != nil {
		return nil, nil
	}
	return &sess, nil
}

func saveLogin(ctx context.Context, st loginStore, sess *storedLogin) error {
	b, err := json.Marshal(sess)
	if err != nil {
		return err
	}
	return st.SetCache(ctx, loginCacheKey(sess.LoginID), string(b))
}

// cleanupLogins drops sessions older than the TTL (TS cleanupLogins).
func cleanupLogins(ctx context.Context, st loginStore) {
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, r := range rows {
		if now-r.At.UnixMilli() > loginSessionTTLMs {
			st.DeleteCache(ctx, r.ID)
		}
	}
}

// forgetLoginsOf closes and deletes every login session of one
// account (TS forgetLogins; Logout/DeleteAccount call it).
func (s *service) forgetLoginsOf(ctx context.Context, st loginStore, accountID string) {
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	for _, r := range rows {
		var sess storedLogin
		if err := json.Unmarshal([]byte(r.Data), &sess); err != nil {
			continue
		}
		if sess.AccountID != accountID {
			continue
		}
		if sess.Status == "pending" {
			sess.Status = "cancelled"
			sess.Message = "登录已取消。"
			saveLogin(ctx, st, &sess)
		}
		st.DeleteCache(ctx, r.ID)
	}
}

// accountForLogin is TS accountFor: account id wins; else the
// platform's first account; else nil.
func accountForLogin(rows []store.ProviderRow, upstreamID, accountID string) (store.ProviderRow, bool) {
	wanted := strings.TrimSpace(accountID)
	if wanted != "" {
		for _, r := range rows {
			if r.ID == wanted {
				return r, true
			}
		}
		return store.ProviderRow{}, false
	}
	platform := strings.TrimSpace(upstreamID)
	if platform == "" {
		return store.ProviderRow{}, false
	}
	for _, r := range rows {
		if r.Platform == platform {
			return r, true
		}
	}
	return store.ProviderRow{}, false
}

// loginPlugins returns the active plugins that export loginFlow. Per the
// plugin-enable design §3.1, manifest.login + a loginFlow export is the whole
// registration; the admin face must never keep a per-kind allowlist.
func (s *service) loginPlugins() []pluginrt.Plugin {
	if s.deps.Plugins == nil {
		return nil
	}
	var out []pluginrt.Plugin
	for _, p := range s.deps.Plugins.List() {
		id := strings.TrimSpace(p.Manifest.ID)
		if id == "" {
			continue
		}
		if p.State != "" && p.State != pluginrt.StateActive {
			continue
		}
		if st, ok := s.deps.Plugins.PluginStateOf(id); ok && st != pluginrt.StateActive {
			continue
		}
		hasLogin := false
		for _, c := range s.deps.Plugins.CapabilitiesOf(id) {
			if c == pluginrt.CapLogin {
				hasLogin = true
				break
			}
		}
		if hasLogin {
			out = append(out, p)
		}
	}
	return out
}

// loginPluginIDForRow resolves the login plugin for an account row. Platform
// rows carry plugin_ids (platform.plugin_ids); older/legacy rows may not, so
// fall back to matching the row's kind/platform against the plugin manifest.
func (s *service) loginPluginIDForRow(row store.ProviderRow) (string, bool) {
	plugins := s.loginPlugins()
	if len(plugins) == 0 {
		return "", false
	}
	inRow := map[string]bool{}
	for _, id := range row.PluginIDs {
		inRow[strings.TrimSpace(id)] = true
	}
	rowKind := strings.ToLower(strings.TrimSpace(row.Kind))
	rowPlatform := strings.ToLower(strings.TrimSpace(row.Platform))
	bestID, bestScore := "", -1
	for _, p := range plugins {
		id := strings.TrimSpace(p.Manifest.ID)
		score := 0
		if inRow[id] {
			score += 40
		}
		if rowKind != "" && (strings.EqualFold(id, rowKind) || strings.EqualFold(p.Manifest.Kind, rowKind)) {
			score += 30
		}
		if rowPlatform != "" && strings.EqualFold(id, rowPlatform) {
			score += 50
		}
		if score > bestScore {
			bestScore, bestID = score, id
		}
	}
	if bestID == "" || bestScore <= 0 {
		return "", false
	}
	return bestID, true
}

func (s *service) loginPluginManifestOf(id string) (pluginrt.Manifest, bool) {
	if s.deps.Plugins == nil {
		return pluginrt.Manifest{}, false
	}
	for _, p := range s.deps.Plugins.List() {
		if p.Manifest.ID == id {
			return p.Manifest, true
		}
	}
	return pluginrt.Manifest{}, false
}

// loginPluginForAccountRequest resolves a request that names an upstream and
// optional account to the platform's login plugin. Requests that only name a
// plugin id (legacy fixtures) fall through to the loaded login plugin itself.
func (s *service) loginPluginForAccountRequest(ctx context.Context, st loginStore, upstreamID, accountID string) (string, store.ProviderRow, bool) {
	rows, err := st.ListProviders(ctx)
	if err == nil {
		if row, ok := accountForLogin(rows, upstreamID, accountID); ok {
			if pid, ok := s.loginPluginIDForRow(row); ok {
				return pid, row, true
			}
			return "", row, true
		}
	}
	for _, p := range s.loginPlugins() {
		if p.Manifest.ID == upstreamID {
			return upstreamID, store.ProviderRow{}, false
		}
	}
	return "", store.ProviderRow{}, false
}

// loginErrorTextOf folds an error into panel wording (TS
// loginErrorText/errorText: hint（code） when both exist).
// loginErrorTextOf folds an error into panel wording. pluginrt wraps a
// rejected hook promise as `pluginrt: plugin "x" hook "y" rejected: <reason>`;
// the panel shows the plugin's own sentence, not the host wrapper. Empty
// errors answer the TS fallback sentence.
func loginErrorTextOf(err error) string {
	if err == nil {
		return "登录未成功。"
	}
	msg := strings.TrimSpace(err.Error())
	if msg == "" {
		return "登录未成功。"
	}
	if i := strings.LastIndex(msg, " rejected: "); i >= 0 {
		if rest := strings.TrimSpace(msg[i+len(" rejected: "):]); rest != "" {
			msg = rest
		}
	}
	return msg
}

// loginSessionMessage is TS loginSessionMessage. The credential cell
// resolves through the stored credential rows (credentialStatusOf).
func (s *service) loginSessionMessage(ctx context.Context, st loginStore, sess *storedLogin) *adminv1.LoginSession {
	out := &adminv1.LoginSession{
		LoginId: sess.LoginID, UpstreamId: sess.UpstreamID, AccountId: sess.AccountID,
		Status: sess.Status, Method: sess.Method,
		AuthorizationUrl: sess.AuthorizationURL, UserCode: sess.UserCode,
		ExpiresAt: sess.ExpiresAt, Message: sess.Message, Username: sess.Username,
	}
	if sess.CredentialID != "" {
		if cs := s.credentialStatusOf(ctx, st, sess.CredentialID); cs != nil {
			out.Credential = cs
		}
	}
	return out
}

// credentialStatusOf resolves one stored credential id to its panel
// status (TS credentialStatusMessage over listCredentials rows).
func (s *service) credentialStatusOf(ctx context.Context, st loginStore, credentialID string) *adminv1.CredentialStatus {
	rows, err := s.listCredentialRows(ctx, st, "")
	if err != nil {
		return nil
	}
	for _, r := range rows {
		if r.ID == credentialID {
			remaining := int64(0)
			if r.ExpiresAt > 0 {
				remaining = (r.ExpiresAt - time.Now().UnixMilli()) / 1000
				if remaining < 0 {
					remaining = 0
				}
			}
			warning := r.ExpiresAt > 0 && r.ExpiresAt-time.Now().UnixMilli() < 7*24*3600*1000
			return &adminv1.CredentialStatus{
				Kind: r.Kind, Status: credentialStateEnumOf(r.Status),
				Fingerprint: r.Fingerprint, ExpiresAt: r.ExpiresAt,
				RemainingSec: remaining, Warning: warning,
				Detail: r.Label, Generation: r.Generation,
			}
		}
	}
	return nil
}

func credentialStateEnumOf(word string) adminv1.CredentialState {
	switch word {
	case statusUsable:
		return adminv1.CredentialState_CREDENTIAL_STATE_USABLE
	case statusExpired:
		return adminv1.CredentialState_CREDENTIAL_STATE_EXPIRED
	case statusError:
		return adminv1.CredentialState_CREDENTIAL_STATE_ERROR
	case statusMissing:
		return adminv1.CredentialState_CREDENTIAL_STATE_MISSING
	default:
		return adminv1.CredentialState_CREDENTIAL_STATE_UNSPECIFIED
	}
}

// ── credential rows (accounts/views.ts listCredentials) ──

type credentialRow struct {
	ID          string
	AccountID   string
	Platform    string
	Kind        string
	Label       string
	Inference   bool
	Masked      string
	Fingerprint string
	Status      string
	Generation  int32
	ExpiresAt   int64
	LastOkAt    int64
	LastError   string
	UpdatedAt   int64
}

// listCredentialRows reads every slot of the given accounts (all
// accounts when accountID is "") through the accounts face reader.
func (s *service) listCredentialRows(ctx context.Context, st loginStore, accountID string) ([]credentialRow, error) {
	accountSt := s.accountStoreOf()
	if accountSt == nil {
		return nil, nil
	}
	var rows []store.ProviderRow
	if accountID != "" {
		row, found, err := accountSt.GetProvider(ctx, accountID)
		if err != nil {
			return nil, err
		}
		if found {
			rows = []store.ProviderRow{row}
		}
	} else {
		all, err := accountSt.ListProviders(ctx)
		if err != nil {
			return nil, err
		}
		rows = all
	}
	out := []credentialRow{}
	for _, row := range rows {
		creds, err := s.accountCredentials(ctx, accountSt, row)
		if err != nil {
			return nil, err
		}
		for _, c := range creds {
			out = append(out, credentialRow{
				ID: c.ID, AccountID: c.AccountID, Platform: c.Platform,
				Kind: c.Kind, Label: c.Label, Inference: c.Inference,
				Masked: maskOf(c.Value), Fingerprint: fingerprintOf(c.Value),
				Status: c.Status, Generation: int32(c.Generation),
				ExpiresAt: c.ExpiresAt, LastOkAt: c.LastOkAt,
				LastError: c.LastError, UpdatedAt: c.UpdatedAt,
			})
		}
	}
	return out, nil
}

func credentialRowToProto(r credentialRow) *adminv1.Credential {
	return &adminv1.Credential{
		Id: r.ID, AccountId: r.AccountID, UpstreamId: r.Platform,
		Kind: r.Kind, Label: r.Label, Inference: r.Inference, Masked: r.Masked,
		Fingerprint: r.Fingerprint, Status: r.Status,
		Generation: r.Generation, ExpiresAt: r.ExpiresAt,
		LastOkAt: r.LastOkAt, LastError: r.LastError, UpdatedAt: r.UpdatedAt,
	}
}

func (s *service) ListCredentials(
	ctx context.Context,
	req *connect.Request[adminv1.ListCredentialsRequest],
) (*connect.Response[adminv1.ListCredentialsResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.ListCredentialsResponse{Credentials: []*adminv1.Credential{}}), nil
	}
	rows, err := s.listCredentialRows(ctx, st, strings.TrimSpace(req.Msg.GetAccountId()))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	out := &adminv1.ListCredentialsResponse{Credentials: []*adminv1.Credential{}}
	for _, r := range rows {
		out.Credentials = append(out.Credentials, credentialRowToProto(r))
	}
	return connect.NewResponse(out), nil
}

// credentialMessageOf is TS credentialMessage(credentialId).
func (s *service) credentialMessageOf(ctx context.Context, st loginStore, credentialID string) *adminv1.Credential {
	if credentialID == "" {
		return nil
	}
	rows, err := s.listCredentialRows(ctx, st, "")
	if err != nil {
		return nil
	}
	for _, r := range rows {
		if r.ID == credentialID {
			return credentialRowToProto(r)
		}
	}
	return nil
}

// ── BeginLogin ──

type loginTicketWire struct {
	Method           string         `json:"method"`
	AuthorizationURL string         `json:"authorizationUrl"`
	UserCode         string         `json:"userCode"`
	ExpiresAtMs      int64          `json:"expiresAtMs"`
	Message          string         `json:"message"`
	State            map[string]any `json:"state"`
}

// BeginLogin starts one login window (TS beginLogin): resolve the
// account row, dispatch to the platform's login plugin loginFlow.begin,
// store the pending session. Platforms without a loginFlow plugin answer
// the no-login sentence; dialect platforms point at the API-key cell.
func (s *service) BeginLogin(
	ctx context.Context,
	req *connect.Request[adminv1.BeginLoginRequest],
) (*connect.Response[adminv1.BeginLoginResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	cleanupLogins(ctx, st)
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	accountID := strings.TrimSpace(req.Msg.GetAccountId())
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	row, found := accountForLogin(rows, upstreamID, accountID)
	if !found {
		msg := "这个平台还没有账号，请先在面板上新增一个。"
		if accountID != "" {
			msg = fmt.Sprintf("没有这个账号：%s。", accountID)
		}
		return connect.NewResponse(&adminv1.BeginLoginResponse{Ok: false, Message: msg}), nil
	}
	pluginID, hasLogin := s.loginPluginIDForRow(row)
	if !hasLogin {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok:      false,
			Message: fmt.Sprintf("这个上游没有登录方式：%s。这类平台用推理 Key，点账号那一行的「API Key」（有额度凭据时是「凭据」）把它填进去。", upstreamID),
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: loginErrorTextOf(fmt.Errorf("unknown upstream: 这个上游还没有登录的办法：%s", row.Platform)),
		}), nil
	}
	loginID := newLoginID()
	loginCtx := loginContextOf(loginContextFields{
		accountID: row.ID,
		platform:  row.Platform,
		kind:      s.kindWordOfRow(row),
		loginID:   loginID,
		serverURL: row.BaseURL,
		origin:    strings.TrimSpace(req.Header().Get("Origin")),
	})
	var raw json.RawMessage
	var callErr error
	if multi := s.loginMultiCaller(); multi != nil {
		// loginFlow.begin(host, ctx): positional args carry ctx (qoder's
		// begin reads ctx.accountId); the module host resolves from its
		// bound host object when the first arg is nil.
		raw, callErr = multi.CallMulti(ctx, pluginID, row.ID, "loginFlow.begin", nil, loginCtx)
	} else {
		raw, callErr = caller.CallForAccount(ctx, pluginID, row.ID, "loginFlow.begin", loginCtx)
	}
	if callErr != nil {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: loginErrorTextOf(callErr),
		}), nil
	}
	var ticket loginTicketWire
	if err := json.Unmarshal(raw, &ticket); err != nil || ticket.Method == "" {
		return connect.NewResponse(&adminv1.BeginLoginResponse{
			Ok: false, Message: "登录未成功。",
		}), nil
	}
	poll := map[string]any{"kind": pluginID}
	for k, v := range ticket.State {
		poll[k] = v
	}
	sess := &storedLogin{
		LoginID:          loginID,
		UpstreamID:       row.Platform,
		AccountID:        row.ID,
		Status:           "pending",
		Method:           ticket.Method,
		AuthorizationURL: ticket.AuthorizationURL,
		UserCode:         ticket.UserCode,
		ExpiresAt:        ticket.ExpiresAtMs,
		Message:          ticket.Message,
		Poll:             poll,
	}
	if err := saveLogin(ctx, st, sess); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.BeginLoginResponse{
		Session: s.loginSessionMessage(ctx, st, sess), Ok: true, Message: sess.Message,
	}), nil
}

func newLoginID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("login-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

// ── GetLoginStatus ──

// GetLoginStatus answers the stored session and, while it is pending, drives
// one real poll round (TS getLoginStatus + the background pollLoop,
// panel-driven: each status call asks the plugin's loginFlow.poll once; no
// sleep, no goroutine). Terminal results fold like TS pollLoop: approved runs
// loginFlow.commit, stores the session row and answers 登录完成。;
// failed/expired keep the plugin's own sentence.
func (s *service) GetLoginStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetLoginStatusRequest],
) (*connect.Response[adminv1.GetLoginStatusResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.GetLoginStatusResponse{Ok: false, Message: "未找到本次登录。"}), nil
	}
	sess, err := loadLogin(ctx, st, strings.TrimSpace(req.Msg.GetLoginId()))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if sess == nil {
		return connect.NewResponse(&adminv1.GetLoginStatusResponse{Ok: false, Message: "未找到本次登录。"}), nil
	}
	if sess.Status == "pending" {
		if sess.ExpiresAt > 0 && time.Now().UnixMilli() > sess.ExpiresAt {
			// TS getLoginStatus expiry wording.
			sess.Status = "expired"
			sess.Message = "登录窗口已过期，请重新发起登录。"
			if err := saveLogin(ctx, st, sess); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		} else {
			sess, err = s.pollLoginOnce(ctx, st, sess)
			if err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		}
	}
	return connect.NewResponse(&adminv1.GetLoginStatusResponse{
		Session: s.loginSessionMessage(ctx, st, sess), Ok: true, Message: sess.Message,
	}), nil
}

// loginHookMultiCaller is the positional-argument call face of the plugin
// host (*pluginrt.Host.CallMulti). A separate optional interface so the
// single-argument pluginCaller fakes elsewhere in admin tests stay valid.
type loginHookMultiCaller interface {
	CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error)
}

func (s *service) loginMultiCaller() loginHookMultiCaller {
	if s.deps.Plugins == nil {
		return nil
	}
	m, _ := s.deps.Plugins.(loginHookMultiCaller)
	return m
}

// loginContextOf is the context passed to every loginFlow hook.
// Besides the TS LoginContext identity fields (accountId/id/platform/kind/
// region), it carries the login session's loginId and the begin-returned
// state map as ctx.ticket so plugins can isolate concurrent logins and
// validate exchangeCode against the same ticket.
// loginContextFields is the loginFlow ctx before it becomes a plugin-visible
// map. A struct rather than positional strings because the MCP OAuth branch
// adds two fields (serverUrl/origin) that every other caller must leave empty.
type loginContextFields struct {
	accountID string
	platform  string
	kind      string
	region    string
	loginID   string
	ticket    map[string]any
	// serverURL is the MCP upstream base URL (design §5.3). The mcp-oauth
	// plugin discovers its protected-resource/authorization-server metadata
	// from it; non-MCP logins never set it.
	serverURL string
	// origin is the panel origin that started the login. The plugin derives
	// the public callback URL (origin + /mcp/oauth/callback) from it instead
	// of guessing from the gateway's own address.
	origin string
}

func loginContextOf(f loginContextFields) map[string]any {
	ctx := map[string]any{
		"accountId": f.accountID, "id": f.accountID,
		"platform": f.platform, "kind": f.kind, "region": f.region,
	}
	if f.loginID != "" {
		ctx["loginId"] = f.loginID
	}
	if len(f.ticket) > 0 {
		ctx["ticket"] = f.ticket
	}
	if f.serverURL != "" {
		ctx["serverUrl"] = f.serverURL
	}
	if f.origin != "" {
		ctx["origin"] = f.origin
	}
	return ctx
}

// loginTicketOf returns the begin return's state map (stored flattened in
// Poll beside the host marker "kind") so later loginFlow hooks can see the
// same ticket without re-reading plugin-private state.
func loginTicketOf(sess *storedLogin) map[string]any {
	if sess == nil || len(sess.Poll) == 0 {
		return nil
	}
	ticket := map[string]any{}
	for k, v := range sess.Poll {
		if k == "kind" {
			continue
		}
		ticket[k] = v
	}
	if len(ticket) == 0 {
		return nil
	}
	return ticket
}

// loginSessionForExchange resolves the login session that owns an
// exchangeCode call: explicit loginId when supplied (validated against the
// account), else the newest pending session of the account for older clients.
func loginSessionForExchange(ctx context.Context, st loginStore, accountID, loginID string) *storedLogin {
	if loginID != "" {
		sess, err := loadLogin(ctx, st, loginID)
		if err != nil || sess == nil {
			return nil
		}
		if accountID != "" && sess.AccountID != accountID {
			return nil
		}
		return sess
	}
	if accountID == "" {
		return nil
	}
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return nil
	}
	var best *storedLogin
	var bestAt time.Time
	for _, row := range rows {
		var sess storedLogin
		if err := json.Unmarshal([]byte(row.Data), &sess); err != nil {
			continue
		}
		if sess.AccountID != accountID || sess.Status != "pending" {
			continue
		}
		if best == nil || row.At.After(bestAt) {
			cp := sess
			best = &cp
			bestAt = row.At
		}
	}
	return best
}

// loginPollReply is loginFlow.poll's PollResult wire shape.
type loginPollReply struct {
	State   string          `json:"state"`
	Message string          `json:"message"`
	Session json.RawMessage `json:"session"`
}

// pollLoginOnce runs one poll round for a pending stored session and folds the
// result (TS runPoll: poll → approved? commit : failed/expired). A nil caller
// or a session without a poll marker leaves the session pending.
func (s *service) pollLoginOnce(ctx context.Context, st loginStore, sess *storedLogin) (*storedLogin, error) {
	multi := s.loginMultiCaller()
	if multi == nil || sess.Poll == nil {
		return sess, nil
	}
	pluginID, _ := sess.Poll["kind"].(string)
	pluginID = strings.TrimSpace(pluginID)
	if pluginID == "" {
		return sess, nil
	}
	// Only authorization-link flows (device/browser) are driven by polling;
	// password/token/code flows finish through their own submit/import RPC and
	// their plugins legitimately do not export loginFlow.poll.
	if sess.Method != "device" && sess.Method != "browser" {
		return sess, nil
	}
	// Rebuild the ticket state from the flattened poll row (TS runPoll spreads
	// poll.auth / poll.login / poll.state back into ticket.state). Every
	// plugin's state keys ride through unchanged; "kind" is the host marker.
	state := map[string]any{}
	for k, v := range sess.Poll {
		if k == "kind" {
			continue
		}
		state[k] = v
	}
	ticket := map[string]any{
		"method":           sess.Method,
		"authorizationUrl": sess.AuthorizationURL,
		"userCode":         sess.UserCode,
		"expiresAtMs":      sess.ExpiresAt,
		"message":          sess.Message,
		"state":            state,
	}
	raw, err := multi.CallMulti(ctx, pluginID, sess.AccountID, "loginFlow.poll",
		nil, loginContextOf(loginContextFields{
			accountID: sess.AccountID, platform: sess.UpstreamID, kind: pluginID,
			loginID: sess.LoginID, ticket: loginTicketOf(sess),
		}), ticket)
	if err != nil {
		// TS pollLoop catch: an upstream poll error marks the login failed
		// with the error's panel sentence.
		return s.finishLogin(ctx, st, sess, "failed", loginErrorTextOf(err), "")
	}
	var reply loginPollReply
	if err := json.Unmarshal(raw, &reply); err != nil {
		return s.finishLogin(ctx, st, sess, "failed", "登录未成功。", "")
	}
	switch reply.State {
	case "approved":
		return s.commitLogin(ctx, st, multi, pluginID, sess, reply.Session)
	case "failed":
		msg := strings.TrimSpace(reply.Message)
		if msg == "" {
			msg = "登录未成功。"
		}
		return s.finishLogin(ctx, st, sess, "failed", msg, "")
	case "expired":
		msg := strings.TrimSpace(reply.Message)
		if msg == "" {
			msg = "登录窗口过期了，请重新发起登录。"
		}
		return s.finishLogin(ctx, st, sess, "expired", msg, "")
	default:
		// pending (or slow_down folded by the plugin): still waiting.
		return sess, nil
	}
}

// commitLogin runs loginFlow.commit for an approved poll and persists the
// session row. TS commit calls saveSession (writeSession with force:true) into
// the secrets table; the plugin commit writes its own host.store copy, and
// this layer writes the secrets row ListCredentials/routing read.
func (s *service) commitLogin(ctx context.Context, st loginStore, multi loginHookMultiCaller, pluginID string, sess *storedLogin, session json.RawMessage) (*storedLogin, error) {
	if len(session) == 0 || string(session) == "null" {
		return s.finishLogin(ctx, st, sess, "failed", "登录未成功。", "")
	}
	raw, err := multi.CallMulti(ctx, pluginID, sess.AccountID, "loginFlow.commit",
		nil, loginContextOf(loginContextFields{
			accountID: sess.AccountID, platform: sess.UpstreamID, kind: pluginID,
			loginID: sess.LoginID, ticket: loginTicketOf(sess),
		}), session)
	if err != nil {
		return s.finishLogin(ctx, st, sess, "failed", loginErrorTextOf(err), "")
	}
	var credentialID string
	if err := json.Unmarshal(raw, &credentialID); err != nil || strings.TrimSpace(credentialID) == "" {
		return s.finishLogin(ctx, st, sess, "failed", "登录未成功。", "")
	}
	credentialID = strings.TrimSpace(credentialID)
	if acctSt := s.accountStoreOf(); acctSt != nil {
		if err := acctSt.UpsertSecret(ctx, credentialID, "session", string(session)); err != nil {
			return nil, err
		}
	}
	return s.finishLogin(ctx, st, sess, "approved", "登录完成。", credentialID)
}

// finishLogin writes the terminal status onto the stored session. TS pollLoop
// re-reads the row first and skips a session that was cancelled or deleted
// meanwhile (a cancelled window never saves a credential).
func (s *service) finishLogin(ctx context.Context, st loginStore, sess *storedLogin, status, message, credentialID string) (*storedLogin, error) {
	current, err := loadLogin(ctx, st, sess.LoginID)
	if err != nil {
		return nil, err
	}
	if current == nil {
		return sess, nil
	}
	if current.Status != "pending" {
		return current, nil
	}
	current.Status = status
	current.Message = message
	if credentialID != "" {
		current.CredentialID = credentialID
	}
	if err := saveLogin(ctx, st, current); err != nil {
		return nil, err
	}
	return current, nil
}

// ── CancelLogin ──

func (s *service) CancelLogin(
	ctx context.Context,
	req *connect.Request[adminv1.CancelLoginRequest],
) (*connect.Response[adminv1.CancelLoginResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	loginID := strings.TrimSpace(req.Msg.GetLoginId())
	sess, err := loadLogin(ctx, st, loginID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if sess == nil {
		return connect.NewResponse(&adminv1.CancelLoginResponse{
			Ok: false, Message: fmt.Sprintf("没有这次登录：%s", loginID),
		}), nil
	}
	if sess.Status != "pending" {
		return connect.NewResponse(&adminv1.CancelLoginResponse{
			Ok: false, Message: fmt.Sprintf("这次登录已结束（%s）。", sess.Status),
		}), nil
	}
	sess.Status = "cancelled"
	sess.Message = "登录已取消。"
	if err := saveLogin(ctx, st, sess); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.CancelLoginResponse{Ok: true, Message: "登录已取消。"}), nil
}

// ── LoginWithPassword ──

// LoginWithPassword dispatches to the platform's login plugin (design §3.1
// plugin-login layer): plugins whose manifest login is "password" register
// loginFlow.submit + commit; submit produces the result, commit is the only
// place it is stored. Pending begin windows close with the outcome.
func (s *service) LoginWithPassword(
	ctx context.Context,
	req *connect.Request[adminv1.LoginWithPasswordRequest],
) (*connect.Response[adminv1.LoginWithPasswordResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	row, found := accountForLogin(rows, strings.TrimSpace(req.Msg.GetUpstreamId()), strings.TrimSpace(req.Msg.GetAccountId()))
	if !found {
		acct := strings.TrimSpace(req.Msg.GetAccountId())
		msg := "这个平台还没有账号，请先在面板上新增一个。"
		if acct != "" {
			msg = fmt.Sprintf("没有这个账号：%s", acct)
		}
		return connect.NewResponse(&adminv1.LoginWithPasswordResponse{Ok: false, Message: msg}), nil
	}
	name := row.Alias
	if name == "" {
		name = row.ID
	}
	fail := func(message string) (*connect.Response[adminv1.LoginWithPasswordResponse], error) {
		s.closePendingLogins(ctx, st, row.ID, false, message, "")
		return connect.NewResponse(&adminv1.LoginWithPasswordResponse{
			Ok: false, Message: message,
			Account: accountToProto(row),
		}), nil
	}
	pluginID, hasLogin := s.loginPluginIDForRow(row)
	multi := s.loginMultiCaller()
	manifest, hasManifest := s.loginPluginManifestOf(pluginID)
	if !hasLogin || multi == nil || !hasManifest || manifest.Login != "password" {
		return fail(fmt.Sprintf("这个账号不支持账号密码登录：%s", name))
	}
	loginCtx := loginContextOf(loginContextFields{
		accountID: row.ID, platform: row.Platform, kind: s.kindWordOfRow(row),
		serverURL: row.BaseURL,
	})
	extra := map[string]string{"remember": fmt.Sprintf("%t", req.Msg.GetRemember())}
	if v := strings.TrimSpace(req.Msg.GetCaptchaVerifyParam()); v != "" {
		extra["captchaVerifyParam"] = v
	}
	if v := strings.TrimSpace(req.Msg.GetCaptchaSceneId()); v != "" {
		extra["captchaSceneId"] = v
	}
	if v := strings.TrimSpace(req.Msg.GetCaptchaPrefix()); v != "" {
		extra["captchaPrefix"] = v
	}
	submitInput := map[string]any{
		"username": req.Msg.GetUsername(),
		"password": req.Msg.GetPassword(),
		"extra":    extra,
	}
	submitted, err := multi.CallMulti(ctx, pluginID, row.ID, "loginFlow.submit", nil, loginCtx, submitInput)
	if err != nil {
		return fail(loginErrorTextOf(err))
	}
	rawCred, err := multi.CallMulti(ctx, pluginID, row.ID, "loginFlow.commit", nil, loginCtx, submitted)
	if err != nil {
		return fail(loginErrorTextOf(err))
	}
	var credentialID string
	if err := json.Unmarshal(rawCred, &credentialID); err != nil || strings.TrimSpace(credentialID) == "" {
		return fail("登录未成功。")
	}
	credentialID = strings.TrimSpace(credentialID)
	s.closePendingLogins(ctx, st, row.ID, true, "登录完成。", credentialID)
	return connect.NewResponse(&adminv1.LoginWithPasswordResponse{
		Ok: true, Message: "登录完成。",
		Account:    accountToProto(row),
		Credential: s.credentialMessageOf(ctx, st, credentialID),
	}), nil
}

// closePendingLogins is TS closePendingLogins (activity.ts).
func (s *service) closePendingLogins(ctx context.Context, st loginStore, accountID string, ok bool, message, credentialID string) {
	recs, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return
	}
	for _, r := range recs {
		var sess storedLogin
		if err := json.Unmarshal([]byte(r.Data), &sess); err != nil {
			continue
		}
		if sess.AccountID != accountID || sess.Status != "pending" {
			continue
		}
		if ok {
			sess.Status = "approved"
			sess.Message = "登录完成。"
			sess.CredentialID = credentialID
		} else {
			sess.Status = "failed"
			sess.Message = message
		}
		saveLogin(ctx, st, &sess)
	}
}

// ── ExchangeLoginCode / ImportLoginToken ──

type loginOutcomeWire struct {
	Ok           bool   `json:"ok"`
	Message      string `json:"message"`
	CredentialID string `json:"credentialId"`
	AccountID    string `json:"accountId"`
}

func (s *service) loginCapabilityOf(kind string) bool {
	if s.deps.Plugins == nil {
		return false
	}
	return s.hasPlugin(kind)
}

// loginHookMissing reports whether err is pluginrt's "this plugin does not
// export that hook" answer (moejs ErrHookNotFound / ErrNotCallable propagated
// through pluginrt's wrappers). TS checks flow?.exchangeCode / flow?.importToken
// before dispatch; the plugin host only reports member absence when the hook is
// resolved, so a missing hook rides back as this error.
func loginHookMissing(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, moejs.ErrHookNotFound) || errors.Is(err, moejs.ErrNotCallable) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "hook not found") || strings.Contains(msg, "not a function")
}

// ExchangeLoginCode dispatches by capability (TS exchange.ts): a plugin whose
// loginFlow exports exchangeCode runs it through CallMulti; a plugin without
// the hook answers 「这个平台不使用授权码：<id>」.
func (s *service) ExchangeLoginCode(
	ctx context.Context,
	req *connect.Request[adminv1.ExchangeLoginCodeRequest],
) (*connect.Response[adminv1.ExchangeLoginCodeResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	accountID := strings.TrimSpace(req.Msg.GetAccountId())
	code := strings.TrimSpace(req.Msg.GetCode())
	loginID := strings.TrimSpace(req.Msg.GetLoginId())
	noCap := func() *connect.Response[adminv1.ExchangeLoginCodeResponse] {
		return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{
			Ok: false, Message: fmt.Sprintf("这个平台不使用授权码：%s", upstreamID),
		})
	}
	multi := s.loginMultiCaller()
	pluginID, row, rowFound := s.loginPluginForAccountRequest(ctx, st, upstreamID, accountID)
	if multi == nil || pluginID == "" {
		return noCap(), nil
	}
	if code == "" {
		return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{Ok: false, Message: "缺少授权码。"}), nil
	}
	acctID := accountID
	ctxKind := pluginID
	if rowFound {
		acctID = row.ID
		ctxKind = s.kindWordOfRow(row)
	}
	sess := loginSessionForExchange(ctx, st, acctID, loginID)
	ctxLoginID := ""
	var ticket map[string]any
	if sess != nil {
		ctxLoginID = sess.LoginID
		ticket = loginTicketOf(sess)
	}
	raw, err := multi.CallMulti(ctx, pluginID, acctID, "loginFlow.exchangeCode",
		nil, loginContextOf(loginContextFields{
			accountID: acctID, platform: upstreamID, kind: ctxKind,
			loginID: ctxLoginID, ticket: ticket,
		}), code)
	if err != nil {
		if loginHookMissing(err) {
			return noCap(), nil
		}
		return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{Ok: false, Message: loginErrorTextOf(err)}), nil
	}
	var out loginOutcomeWire
	if err := json.Unmarshal(raw, &out); err != nil {
		return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{Ok: false, Message: "登录未成功。"}), nil
	}
	if acctID != "" {
		if out.Ok {
			s.closePendingLogins(ctx, st, acctID, true, "登录完成。", out.CredentialID)
		} else {
			s.closePendingLogins(ctx, st, acctID, false, out.Message, "")
		}
	}
	return connect.NewResponse(&adminv1.ExchangeLoginCodeResponse{
		Ok: out.Ok, Message: out.Message,
		Credential: s.credentialMessageOf(ctx, st, out.CredentialID),
	}), nil
}

func (s *service) ImportLoginToken(
	ctx context.Context,
	req *connect.Request[adminv1.ImportLoginTokenRequest],
) (*connect.Response[adminv1.ImportLoginTokenResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	accountID := strings.TrimSpace(req.Msg.GetAccountId())
	token := strings.TrimSpace(req.Msg.GetToken())
	noCap := func() *connect.Response[adminv1.ImportLoginTokenResponse] {
		return connect.NewResponse(&adminv1.ImportLoginTokenResponse{
			Ok: false, Message: fmt.Sprintf("这个平台不使用回填 token：%s", upstreamID),
		})
	}
	multi := s.loginMultiCaller()
	pluginID, row, rowFound := s.loginPluginForAccountRequest(ctx, st, upstreamID, accountID)
	if multi == nil || pluginID == "" {
		return noCap(), nil
	}
	if token == "" {
		return connect.NewResponse(&adminv1.ImportLoginTokenResponse{Ok: false, Message: "缺少 token。"}), nil
	}
	acctID := accountID
	ctxKind := pluginID
	if rowFound {
		acctID = row.ID
		ctxKind = s.kindWordOfRow(row)
	}
	raw, err := multi.CallMulti(ctx, pluginID, acctID, "loginFlow.importToken",
		nil, loginContextOf(loginContextFields{
			accountID: acctID, platform: upstreamID, kind: ctxKind,
		}), token)
	if err != nil {
		if loginHookMissing(err) {
			return noCap(), nil
		}
		return connect.NewResponse(&adminv1.ImportLoginTokenResponse{Ok: false, Message: loginErrorTextOf(err)}), nil
	}
	var out loginOutcomeWire
	if err := json.Unmarshal(raw, &out); err != nil {
		return connect.NewResponse(&adminv1.ImportLoginTokenResponse{Ok: false, Message: "登录未成功。"}), nil
	}
	if acctID != "" {
		if out.Ok {
			s.closePendingLogins(ctx, st, acctID, true, "登录完成。", out.CredentialID)
		} else {
			s.closePendingLogins(ctx, st, acctID, false, out.Message, "")
		}
	}
	return connect.NewResponse(&adminv1.ImportLoginTokenResponse{
		Ok: out.Ok, Message: out.Message,
		Credential: s.credentialMessageOf(ctx, st, out.CredentialID),
	}), nil
}

// ── ZCode claim ──

// zcodeAccountOf is TS isZcodeAccount: the row's kind is zcode.
func (s *service) zcodeAccountOf(row store.ProviderRow) bool {
	return strings.EqualFold(strings.TrimSpace(row.Kind), "zcode") ||
		s.kindWordOfRow(row) == "zcode"
}

// GetZcodeClaimStatus answers captcha config + offers. The offer
// source is the plugin's claim surface (TS fetchCaptchaConfig /
// fetchTouch go through lib/zcode/claim-manual.ts against the
// account's own logged-in session). Host-side this order exposes
// the dispatch: non-zcode accounts get the fixed refusal; zcode
// accounts without a reachable claim hook answer the no-session
// wording; with the hook, offers + captcha ride back.
func (s *service) GetZcodeClaimStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetZcodeClaimStatusRequest],
) (*connect.Response[adminv1.GetZcodeClaimStatusResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	providerID := strings.TrimSpace(req.Msg.GetProviderId())
	row, found, err := st.GetProvider(ctx, providerID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	emptyCaptcha := &adminv1.ZcodeCaptchaConfig{Present: false, Enabled: false}
	if !found || !s.zcodeAccountOf(row) {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "这个账号不是 zcode 账号，没有活动额度可领",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil || !s.hasPlugin("zcode") {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	raw, err := caller.CallForAccount(ctx, "zcode", row.ID, "fetchCaptchaConfig", map[string]any{
		"accountId": row.ID, "id": row.ID,
	})
	if err != nil {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	var wire struct {
		Ok      bool                        `json:"ok"`
		Message string                      `json:"message"`
		Captcha *adminv1.ZcodeCaptchaConfig `json:"captcha"`
		Offers  []struct {
			CampaignID     string `json:"campaignId"`
			PlanID         string `json:"planId"`
			Name           string `json:"name"`
			Priority       int32  `json:"priority"`
			AlreadyClaimed bool   `json:"alreadyClaimed"`
		} `json:"offers"`
		CaptchaAvailable bool `json:"captchaAvailable"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
			Ok: false, Message: "本地没有会话（这个账号没登录）",
			Captcha: emptyCaptcha, Offers: []*adminv1.ZcodeClaimOffer{}, CaptchaAvailable: false,
		}), nil
	}
	offers := []*adminv1.ZcodeClaimOffer{}
	for _, o := range wire.Offers {
		offers = append(offers, &adminv1.ZcodeClaimOffer{
			CampaignId: o.CampaignID, PlanId: o.PlanID, Name: o.Name,
			Priority: o.Priority, AlreadyClaimed: o.AlreadyClaimed,
		})
	}
	captcha := wire.Captcha
	if captcha == nil {
		captcha = emptyCaptcha
	}
	return connect.NewResponse(&adminv1.GetZcodeClaimStatusResponse{
		Ok: wire.Ok, Message: wire.Message, Captcha: captcha,
		Offers: offers, CaptchaAvailable: wire.CaptchaAvailable && captcha.GetPresent() && captcha.GetEnabled() && captcha.GetSceneId() != "",
	}), nil
}

func (s *service) ClaimZcodePlan(
	ctx context.Context,
	req *connect.Request[adminv1.ClaimZcodePlanRequest],
) (*connect.Response[adminv1.ClaimZcodePlanResponse], error) {
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	providerID := strings.TrimSpace(req.Msg.GetProviderId())
	row, found, err := st.GetProvider(ctx, providerID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	fail := func(message string) *connect.Response[adminv1.ClaimZcodePlanResponse] {
		return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
			Ok: false, Message: message, Outcome: adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED,
			PlanId: req.Msg.GetPlanId(), CampaignId: req.Msg.GetCampaignId(),
		})
	}
	if !found || !s.zcodeAccountOf(row) {
		return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
			Ok: false, Message: "这个账号不是 zcode 账号，没有活动额度可领",
			Outcome: adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED,
			PlanId:  req.Msg.GetPlanId(), CampaignId: req.Msg.GetCampaignId(),
		}), nil
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil || !s.hasPlugin("zcode") {
		return fail("本地没有会话（这个账号没登录）"), nil
	}
	raw, err := caller.CallForAccount(ctx, "zcode", row.ID, "claimManual", map[string]any{
		"accountId":          row.ID,
		"id":                 row.ID,
		"planId":             req.Msg.GetPlanId(),
		"campaignId":         req.Msg.GetCampaignId(),
		"captchaVerifyParam": req.Msg.GetCaptchaVerifyParam(),
		"captchaRegion":      req.Msg.GetCaptchaRegion(),
	})
	if err != nil {
		return fail("本地没有会话（这个账号没登录）"), nil
	}
	var wire struct {
		Ok              bool   `json:"ok"`
		Message         string `json:"message"`
		Outcome         string `json:"outcome"`
		Code            int32  `json:"code"`
		UpstreamMessage string `json:"upstreamMessage"`
		PlanID          string `json:"planId"`
		CampaignID      string `json:"campaignId"`
		PlanName        string `json:"planName"`
		EffectiveAtMs   int64  `json:"effectiveAtMs"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return fail("领取未成功"), nil
	}
	outcome := adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_FAILED
	switch wire.Outcome {
	case "claimed":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_CLAIMED
	case "already":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_ALREADY
	case "captcha_rejected":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_CAPTCHA_REJECTED
	case "no_offer":
		outcome = adminv1.ZcodeClaimOutcome_ZCODE_CLAIM_OUTCOME_NO_OFFER
	}
	return connect.NewResponse(&adminv1.ClaimZcodePlanResponse{
		Ok: wire.Ok, Message: wire.Message, Outcome: outcome,
		Code: wire.Code, UpstreamMessage: wire.UpstreamMessage,
		PlanId: wire.PlanID, CampaignId: wire.CampaignID, PlanName: wire.PlanName,
		EffectiveAtMs: wire.EffectiveAtMs,
	}), nil
}
