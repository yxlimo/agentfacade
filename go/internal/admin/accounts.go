package admin

// accounts.go — the account write face of AdminService (this order):
// AddAccount / UpdateProvider / SetAccountEnabled / DeleteAccount /
// ListAccounts / TestCredential / RefreshCredential / LogoutAccount /
// SetProviderKeys. Every other RPC still answers CodeUnimplemented via the
// embedded UnimplementedAdminServiceHandler.
//
// Semantics follow the TS account surface, in the order the TS layers
// apply them:
//
//   - lib/admin/service/accounts.ts + service/credentials.ts — the RPC
//     shapes (which fields ride along, Connect errors for the eight
//     no-ok/message methods, plain ok/message elsewhere).
//   - lib/platform/providers.ts — addAccount/updateProvider/delete rows.
//   - lib/admin/accounts/manage.ts — logoutAccount/deleteAccount:
//     forgetAccountRecords first (credentials + cooldown), row second.
//   - lib/admin/credentials.ts — setProviderKeys (key-only writes).
//   - lib/admin/accounts/credential.ts — testCredential/refreshCredential
//     dispatch (kind hook first, open-platform probe second).
//   - lib/platform/credentials.ts + lib/kinds/shared.ts — the credential
//     slots a panel row is read from.
//
// Credential discipline (hard rules, TS-shaped):
//
//   - Key-only writes: SetProviderKeys touches only the declared key
//     slots. Session rows and login ("account") rows are never read,
//     rewritten, or deleted by a key write — clearing a key is not a
//     logout. (credentials.ts: "只改 key 那几格：账号、密码、会话原样留着".)
//   - Thorough deletes: LogoutAccount/DeleteAccount remove the session
//     row, every key row below session:/key:/account: prefixes, and the
//     cooldown row. usage_event (request log + usage stats) is left
//     untouched — that residue is allowed to stay and is keyed by the
//     retired id, which NextAccountID never reissues.
//   - Scrubbed errors: TestCredential/RefreshCredential never return a
//     raw upstream/plugin error. Messages pass through scrubCredentialText,
//     which strips cookie material and any credential value read from the
//     store before the text reaches the panel (or a log line).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// accountStore is the store write face the RPCs below forward to. It is
// deliberately NOT folded into ProviderReader: the read face stays the
// minimal ListProviders contract the routing/pipeline wiring already
// satisfies, and the write face is asserted on demand (see accountStoreOf).
// *store.Store satisfies it.
type accountStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	UpsertProvider(ctx context.Context, r store.ProviderRow) error
	NextAccountID(ctx context.Context) (string, error)
	GetPlatform(ctx context.Context, id string) (store.PlatformRowLite, bool, error)
	ListPlatformIDs(ctx context.Context) ([]string, error)
	DeleteProviderRow(ctx context.Context, id string) (bool, error)
	DeleteProviderCredentials(ctx context.Context, id string) (int, error)
	DeleteCooldown(ctx context.Context, providerID string) error
	DeleteCache(ctx context.Context, id string) (int, error)
	ListCacheByPrefix(ctx context.Context, prefix string) ([]store.CacheRow, error)
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
	ListSecrets(ctx context.Context, prefix string) ([]store.SecretRow, error)
	UpsertSecret(ctx context.Context, id, kind, data string) error
	DeleteSecret(ctx context.Context, id string) (int, error)
}

// accountStoreOf returns the write face for s.deps.Providers, or nil when
// the injected reader cannot write (or no reader was injected). A nil face
// answers CodeUnimplemented — the same answer these RPCs gave before this
// order — never a half-write against a read-only reader.
func (s *service) accountStoreOf() accountStore {
	st, ok := s.deps.Providers.(accountStore)
	if !ok {
		return nil
	}
	return st
}

// ── machine codes (lib/admin/error-codes.ts) ──────────────────────────────

// buddyErrorHeader carries the machine code on a Connect error
// (ERROR_CODE_HEADER in 旧 TS 版/lib/core/result.ts).
const buddyErrorHeader = "buddy-error"

// Machine codes this face can raise, with the Connect codes
// ADMIN_ERRORS assigns them in TS.
const (
	codeAccountPlatformNotFound = "ACCOUNT_PLATFORM_NOT_FOUND" // NotFound
	codeAccountNotFound         = "ACCOUNT_NOT_FOUND"          // NotFound
	codeAccountKeyCountShort    = "ACCOUNT_KEY_COUNT_SHORT"    // FailedPrecondition
	codeAccountTakesNoKey       = "ACCOUNT_TAKES_NO_KEY"       // FailedPrecondition
)

// adminErr builds a Connect error the TS way (adminError): the message is
// for debugging (which id, what fact), the machine code travels in the
// buddy-error header for the panel's copy table.
func adminErr(codeName string, connectCode connect.Code, detail string) error {
	if detail == "" {
		detail = codeName
	}
	e := connect.NewError(connectCode, errors.New(detail))
	e.Meta().Set(buddyErrorHeader, codeName)
	return e
}

func notFoundErr(codeName, detail string) error {
	return adminErr(codeName, connect.CodeNotFound, detail)
}

// ── AddAccount ────────────────────────────────────────────────────────────

// AddAccount creates one account row under a platform (TS addAccount,
// providers.ts:191-228): the platform must be a preset template or an
// open-platform row, the id is the next never-reissued decimal, enabled
// starts on, and the weight slots below the platform's current minimum
// (minus 10, floored at 1). Failure is a Connect error
// (ACCOUNT_PLATFORM_NOT_FOUND), not an ok=false body — AddAccount is one
// of the eight methods whose response has no ok/message cells.
func (s *service) AddAccount(
	ctx context.Context,
	req *connect.Request[adminv1.AddAccountRequest],
) (*connect.Response[adminv1.AddAccountResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	platform := strings.TrimSpace(req.Msg.GetPlatform())
	_, isPlugin := s.manifestForPlatform(platform)
	var isOpen bool
	if !isPlugin {
		_, found, err := st.GetPlatform(ctx, platform)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		isOpen = found
	}
	if !isPlugin && !isOpen {
		// MCP accounts hang off an mcp_server route_address, not a model
		// platform row: accept the server route as a valid platform text
		if ml, ok := s.deps.Providers.(interface {
			GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
		}); ok {
			_, found, err := ml.GetMcpServer(ctx, platform)
			if err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
			isOpen = found
		}
	}
	if !isPlugin && !isOpen {
		known, err := s.knownPlatformIDs(ctx, st)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		return nil, notFoundErr(codeAccountPlatformNotFound,
			fmt.Sprintf("no platform %s, known: %s", emptyOr(platform, "(empty)"), strings.Join(known, ", ")))
	}

	// The new weight slots below the platform's current minimum; the alias stays
	// exactly what the caller sent (empty means unnamed and can be edited later).
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	lowest := 100
	for _, r := range rows {
		if r.Platform != platform {
			continue
		}
		if r.Weight < lowest {
			lowest = r.Weight
		}
	}
	alias := strings.TrimSpace(req.Msg.GetAlias())
	id, err := st.NextAccountID(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	weight := lowest - 10
	if weight < 1 {
		weight = 1
	}
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: id, Platform: platform, Alias: alias, Enabled: true, Weight: weight,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.AddAccountResponse{Id: id}), nil
}

// knownPlatformIDs is every platform id AddAccount accepts: loaded plugin
// manifest ids plus open-platform rows (TS allPlatforms()). No hardcoded
// preset table: a plugin loaded from any source contributes its manifest id.
func (s *service) knownPlatformIDs(ctx context.Context, st accountStore) ([]string, error) {
	var ids []string
	seen := map[string]bool{}
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	for _, m := range s.pluginManifests() {
		add(m.ID)
	}
	openIDs, err := st.ListPlatformIDs(ctx)
	if err != nil {
		return nil, err
	}
	for _, id := range openIDs {
		add(id)
	}
	if ml, ok := s.deps.Providers.(interface {
		ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	}); ok {
		servers, err := ml.ListMcpServers(ctx)
		if err != nil {
			return nil, err
		}
		for _, srv := range servers {
			add(srv.ID)
		}
	}
	return ids, nil
}

func emptyOr(s, alt string) string {
	if s == "" {
		return alt
	}
	return s
}

// ── UpdateProvider / SetAccountEnabled ────────────────────────────────────

// UpdateProvider patches alias/enabled/weight (TS updateProvider). Alias
// always rides along (proto3 string, no presence bit — the panel sends
// the current value or an explicit clear), enabled/weight only when set.
// Weight is clamped to [-10000, 10000]. A missing account is a plain
// ok=false body: this method still carries ok/message cells.
func (s *service) UpdateProvider(
	ctx context.Context,
	req *connect.Request[adminv1.UpdateProviderRequest],
) (*connect.Response[adminv1.UpdateProviderResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	res, err := s.updateProviderRow(ctx, st, id, req.Msg.GetAlias(), req.Msg.Enabled, req.Msg.Weight)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.UpdateProviderResponse{Ok: res.ok, Message: res.message}), nil
}

// accountPatchResult is updateProvider's {ok, message} verdict.
type accountPatchResult struct {
	ok      bool
	message string
}

// updateProviderRow is the shared patch core (TS updateProvider): read the
// row, fold the patch over it, write it back whole. enabled/weight are
// pointers so "not set" differs from "set to the zero value".
func (s *service) updateProviderRow(
	ctx context.Context,
	st accountStore,
	id, alias string,
	enabled *bool,
	weight *int32,
) (accountPatchResult, error) {
	row, found, err := st.GetProvider(ctx, id)
	if err != nil {
		return accountPatchResult{}, err
	}
	if !found {
		return accountPatchResult{ok: false, message: fmt.Sprintf("没有这个账号：%s", id)}, nil
	}
	row.Alias = strings.TrimSpace(alias)
	if enabled != nil {
		row.Enabled = *enabled
	}
	if weight != nil {
		row.Weight = clampWeight(int(*weight))
	}
	row.UpdatedAt = time.Now()
	if err := st.UpsertProvider(ctx, row); err != nil {
		return accountPatchResult{}, err
	}
	return accountPatchResult{ok: true, message: "已保存"}, nil
}

func clampWeight(w int) int {
	if w < -10000 {
		return -10000
	}
	if w > 10000 {
		return 10000
	}
	return w
}

// SetAccountEnabled flips one account's switch (TS setAccountEnabled via
// setProviderEnabled → updateProvider). Hot: the row is re-read per
// request, so the next forwarded request already sees the new value.
func (s *service) SetAccountEnabled(
	ctx context.Context,
	req *connect.Request[adminv1.SetAccountEnabledRequest],
) (*connect.Response[adminv1.SetAccountEnabledResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetAccountId())
	enabled := req.Msg.GetEnabled()
	// enabled always rides along here (a plain bool, not optional): the
	// patch sets alias to the row's current value so the always-present
	// alias cell cannot blank it.
	row, found, err := st.GetProvider(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return connect.NewResponse(&adminv1.SetAccountEnabledResponse{
			Ok: false, Message: fmt.Sprintf("没有这个账号：%s", id),
		}), nil
	}
	res, err := s.updateProviderRow(ctx, st, id, row.Alias, &enabled, nil)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	name := row.Alias
	if name == "" {
		name = id
	}
	verb := "启用"
	if !enabled {
		verb = "关闭"
	}
	return connect.NewResponse(&adminv1.SetAccountEnabledResponse{
		Ok: res.ok, Message: fmt.Sprintf("%s 已%s，已生效", name, verb),
	}), nil
}

// ── LogoutAccount / DeleteAccount (thorough delete) ───────────────────────

// forgetAccountRecords deletes everything an account carried except its
// provider row (TS forgetAccountRecords, manage.ts:50-72): every secret
// under the session:/key:/account: prefixes, the account-scoped plugin cache
// rows (cache id prefix "<id>:"), the login cache rows carrying the account
// id, the cooldown row, the account's derived quota cache row (quota:<id>),
// and the account's rows in the in-memory health snapshot
// (both the platform kind bucket and every plugin bucket — logout/delete is
// a thorough delete, so derived state must not linger or bleed into a later
// login). usage_event / request logs stay. Returns the number of secret
// rows removed.
func (s *service) forgetAccountRecords(ctx context.Context, st accountStore, id string) (int, error) {
	// Login sessions live in cache rows (login:<loginId>) whose payload
	// carries the account id, so they must be scanned here rather than
	// deleted by key. Doing it inside this shared helper keeps LogoutAccount
	// and DeleteAccount on one thorough-delete path.
	if lst := s.loginStoreOf(); lst != nil {
		s.forgetLoginsOf(ctx, lst, id)
	}
	removed, err := st.DeleteProviderCredentials(ctx, id)
	if err != nil {
		return removed, err
	}
	// pluginStore.Set mirrors secret-shaped plugin keys (`session:provider:*`,
	// `key:provider:*`) into an account-scoped cache row `<id>:<key>`, and Get
	// falls back to that cache when the secret row is gone. Leaving the cache
	// behind would resurrect a logged-out plugin session (the OAuth plugin
	// would keep reading its stale access_token), so every row under this
	// account's `id:` namespace goes. The trailing ':' keeps an account id that
	// is a prefix of another (`acct-1` vs `acct-10`) from touching it, and
	// platform-scoped cache rows (`catalog:*`, `quota:*`, `login:*`) never
	// share that prefix.
	cacheRows, err := st.ListCacheByPrefix(ctx, id+":")
	if err != nil {
		return removed, err
	}
	for _, row := range cacheRows {
		if _, err := st.DeleteCache(ctx, row.ID); err != nil {
			return removed, err
		}
	}
	// Credentials are gone, so the in-memory snapshot rows are already stale;
	// drop them now even if a later delete fails so a half-deleted account
	// never keeps stale quota numbers.
	s.forgetAccountSnapshotByID(id)
	// The quota snapshot cache row is derived state keyed by the account id.
	// A later login reuses the id, so it must not read the retired session's
	// quota. Other accounts' quota rows and platform-scoped catalog caches
	// stay untouched.
	if _, err := st.DeleteCache(ctx, quotaCacheKey(id)); err != nil {
		return removed, err
	}
	// Cooldown goes with the credentials: account ids are never reissued,
	// but a stale cooldown row would still misreport a same-platform
	// successor. TS logs-and-continues on a cooldown delete failure; the
	// Go face returns the error so the caller sees the partial delete
	// instead of a silent residue.
	if err := st.DeleteCooldown(ctx, id); err != nil {
		return removed, err
	}
	// response_session rows are derived state keyed by the account id: a
	// later login must not inherit the retired account's Responses sessions.
	// Optional assertion keeps minimal fake account stores compilable.
	if c, ok := st.(interface {
		DeleteResponseSessionsByAccount(context.Context, string) (int, error)
	}); ok {
		if _, err := c.DeleteResponseSessionsByAccount(ctx, id); err != nil {
			return removed, err
		}
	}
	return removed, nil
}

// LogoutAccount deletes one account's credentials and keeps the row
// (TS logoutAccount): next request, this account has no login state and
// the panel's login button comes back.
func (s *service) LogoutAccount(
	ctx context.Context,
	req *connect.Request[adminv1.LogoutAccountRequest],
) (*connect.Response[adminv1.LogoutAccountResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetAccountId())
	if id == "" {
		return connect.NewResponse(&adminv1.LogoutAccountResponse{Message: "需要提供账号 id"}), nil
	}
	if _, found, err := st.GetProvider(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if !found {
		return connect.NewResponse(&adminv1.LogoutAccountResponse{
			Message: fmt.Sprintf("没有这个账号：%s", id),
		}), nil
	}
	removed, err := s.forgetAccountRecords(ctx, st, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	msg := fmt.Sprintf("已注销，删除 %d 条凭据", removed)
	if removed == 0 {
		msg = "这个账号没有凭据"
	}
	return connect.NewResponse(&adminv1.LogoutAccountResponse{
		Ok: true, Message: msg, Removed: int32(removed),
	}), nil
}

// DeleteAccount removes the account entirely (TS deleteAccount): forget
// its credentials and cooldown, then delete the provider row. Request
// logs and usage stats stay — they are keyed by the retired id and
// NextAccountID never reissues it.
func (s *service) DeleteAccount(
	ctx context.Context,
	req *connect.Request[adminv1.DeleteAccountRequest],
) (*connect.Response[adminv1.DeleteAccountResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	if id == "" {
		return connect.NewResponse(&adminv1.DeleteAccountResponse{Message: "需要提供账号 id"}), nil
	}
	if _, found, err := st.GetProvider(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if !found {
		return connect.NewResponse(&adminv1.DeleteAccountResponse{
			Message: fmt.Sprintf("没有这个账号：%s", id),
		}), nil
	}
	removed, err := s.forgetAccountRecords(ctx, st, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if _, err := st.DeleteProviderRow(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	msg := "已删除"
	if removed > 0 {
		msg = fmt.Sprintf("已删除该账号及其 %d 条凭据", removed)
	}
	return connect.NewResponse(&adminv1.DeleteAccountResponse{Ok: true, Message: msg}), nil
}

// ── ListAccounts ──────────────────────────────────────────────────────────

// ListAccounts answers one Account per provider row (TS listAccounts +
// the service shard's quota join). Per-account facts (status,
// credential_count, detail) come from the credential slots below; the
// quota cell stays empty until the quota-snapshot order lands (TS reads
// it from the health snapshot, which the Go face does not have yet).
func (s *service) ListAccounts(
	ctx context.Context,
	req *connect.Request[adminv1.ListAccountsRequest],
) (*connect.Response[adminv1.ListAccountsResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		// Read-only wiring (no write face): fall back to the read face so
		// the list still answers, with credential facts at zero.
		if s.deps.Providers == nil {
			return connect.NewResponse(&adminv1.ListAccountsResponse{Accounts: []*adminv1.Account{}}), nil
		}
		rows, err := s.deps.Providers.ListProviders(ctx)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		out := &adminv1.ListAccountsResponse{Accounts: []*adminv1.Account{}}
		for _, r := range rows {
			out.Accounts = append(out.Accounts, accountToProto(r))
		}
		return connect.NewResponse(out), nil
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	out := &adminv1.ListAccountsResponse{Accounts: []*adminv1.Account{}}
	for _, r := range rows {
		acc := accountToProto(r)
		creds, err := s.accountCredentials(ctx, st, r)
		if err != nil {
			// TS marks a credential-read failure per account ("凭据读不出来")
			// instead of failing the whole page. A store error here is a
			// wedged DB, not a bad credential row — fail the call so the
			// panel sees a real error over an empty-looking account.
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		s.fillAccountCredentialFacts(acc, creds)
		if bst := s.benefitsStoreOf(); bst != nil {
			acc.Quota = s.accountQuotaView(ctx, bst, r)
		}
		out.Accounts = append(out.Accounts, acc)
	}
	return connect.NewResponse(out), nil
}

// ── credential slots (lib/kinds/shared.ts + lib/platform/credentials.ts) ──

// credentialSlot is one panel-visible credential position on an account:
// a secret row id, its form word, its panel label, and whether the
// inference path uses this form for the account's kind.
type credentialSlot struct {
	ID        string
	Form      string // session / api_key / cookie / login
	Label     string
	Inference bool
}

// inferWithOf resolves which form carries inference for a kind, from the
// plugin manifests the host scanned (Manifest.InferWith). Preset kinds
// whose plugins are not scanned fall back to the TS registry words.
func inferWithOf(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "minimax", "qoder", "workbuddy", "zcode":
		return "session"
	case "api", "sensenova", "intern-ai", "tokenrhythm", "qiniu", "xinghuo", "mcp":
		return "api_key"
	default:
		return ""
	}
}

// slotKey is the secrets-row suffix for a positional key field (TS
// providerSecretId(accountId, suffix)): "" is the session row.
func sessionSecretID(accountID string) string {
	return "session:provider:" + accountID
}

func keySecretID(accountID, suffix string) string {
	return "key:provider:" + accountID + ":" + suffix
}

// credentialView is one credential as the panel sees it: masked value,
// fingerprint, status word, and the session facts the slot carried.
type credentialView struct {
	ID         string
	AccountID  string
	Platform   string
	Kind       string // slot form word
	Label      string
	Inference  bool
	Value      string // raw secret value — never leaves the server
	Present    bool
	Status     string // usable / expired / missing (credentialStateText words)
	Generation int
	ExpiresAt  int64
	LastOkAt   int64
	LastError  string
	UpdatedAt  int64
}

// accountCredentials reads every declared slot of one account. Without a
// plugin registry on this face, the slot list is the fixed part of each
// kind's CredentialPlan:
//
//   - session kinds (minimax/qoder/workbuddy/zcode): the session row,
//     always listed (sessionSlot alwaysList).
//   - openai/anthropic/responses and the key-shaped open platforms
//     (qiniu/sensenova/intern-ai/tokenrhythm): the inference key row
//     (:key) plus one row per quota-plugin field the host registered for
//     the platform's base_url (always listed, form "cookie").
//
// A slot with no stored value is skipped, except always-listed slots
// (session rows, quota-plugin fields), matching TS credentialsOf.
//
// Deviation (recorded): plugin-specific slot readers (TokenRhythm's
// :account login row, Xinghuo's key stored at :account, SenseNova's
// session slot) are kind-module facts that live in plugins/**, outside
// this order's write scope. The generic shapes cover the open-platform
// write path this RPC face owns; per-kind readers land with the
// credential-view order.
func (s *service) accountCredentials(ctx context.Context, st accountStore, row store.ProviderRow) ([]credentialView, error) {
	kind := s.kindOfMergedRow(row.Platform, row.Kind)
	infer := s.inferWithForRow(row)
	if infer == "" {
		infer = inferWithOf(kind)
	}
	// An oauth-mode MCP server's accounts authenticate with the core
	// OAuth session only: projecting the api_key inference slot there
	// would tell the panel (and the agent account view) that a key can
	// log this account in, which the proxy would never send
	_, isMCPOAuth := mcpOAuthServerForPlatform(ctx, st, row.Platform)
	var slots []credentialSlot
	if isMCPOAuth {
		slots = []credentialSlot{{
			ID: sessionSecretID(row.ID), Form: "session", Label: "登录会话", Inference: true,
		}}
	} else {
		switch infer {
		case "session":
			slots = []credentialSlot{{
				ID: sessionSecretID(row.ID), Form: "session", Label: "登录会话", Inference: true,
			}}
			// Session kinds may also carry quota-plugin fields? TS says no:
			// their plans are sessionOnlyPlan (one session slot). Keep it so.
		case "api_key":
			slots = []credentialSlot{{
				ID: keySecretID(row.ID, "key"), Form: "api_key", Label: "推理 Key", Inference: true,
			}}
		}
	}
	if _, hasLogin := s.loginPluginIDForRow(row); hasLogin && infer != "session" && !isMCPOAuth {
		slots = append(slots, credentialSlot{
			ID: sessionSecretID(row.ID), Form: "session", Label: "登录会话",
		})
	}
	// Quota-plugin fields for open platforms ride along after the
	// inference key, in manifest order (openPlatformPlan.fieldSlots).
	// Oauth-mode MCP accounts carry exactly the session slot, so the
	// quota fields never join them
	if !isMCPOAuth {
		for _, f := range s.quotaFieldsOf(row) {
			slots = append(slots, credentialSlot{
				ID: keySecretID(row.ID, f.Name), Form: "cookie", Label: f.Label,
			})
		}
	}
	if len(slots) == 0 {
		return nil, nil
	}
	out := make([]credentialView, 0, len(slots))
	for _, slot := range slots {
		v, err := readSlot(ctx, st, row, slot)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// readSlot reads one slot's secret row and folds it into a credentialView.
// Present follows TS slot semantics: a session slot is present when its
// row exists; a value slot is present when its value is non-empty.
func readSlot(ctx context.Context, st accountStore, row store.ProviderRow, slot credentialSlot) (credentialView, error) {
	v := credentialView{
		ID: slot.ID, AccountID: row.ID, Platform: row.Platform,
		Kind: slot.Form, Label: slot.Label, Inference: slot.Inference,
		Status: statusMissing,
	}
	rec, found, err := st.GetSecret(ctx, slot.ID)
	if err != nil {
		return v, err
	}
	if !found {
		return v, nil
	}
	v.UpdatedAt = rec.UpdatedAt.UnixMilli()
	data := decodeJSONObject(rec.Data)
	if slot.Form == "session" {
		v.Present = true
		v.Value = firstString(data, "accessToken", "cookie", "token")
		v.Generation = int(firstInt64(data, "generation"))
		v.ExpiresAt = firstInt64(data, "expiresAtMs")
		v.LastOkAt = firstInt64(data, "refreshedAtMs", "obtainedAtMs", "loginAtMs")
		// An expired access token is still usable when a refresh token remains, because the proxy can recover the session by refreshing and clears it only when refresh fails
		if v.ExpiresAt > 0 && v.ExpiresAt <= time.Now().UnixMilli() && strings.TrimSpace(firstString(data, "refreshToken")) == "" {
			v.Status = statusExpired
		} else {
			v.Status = statusUsable
		}
		return v, nil
	}
	// api_key rows store {"apiKey": ...}; plugin-field rows store
	// {"value": ...} (lib/upstream/plugin-credentials.ts).
	if slot.Form == "api_key" {
		v.Value = strings.TrimSpace(firstString(data, "apiKey", "value"))
	} else {
		v.Value = strings.TrimSpace(firstString(data, "value", "apiKey"))
	}
	if v.Value != "" {
		v.Present = true
		v.Status = statusUsable
	}
	return v, nil
}

// status words (credentialStateText): the panel's account/credential
// status column is a string, not the CredentialState enum.
const (
	statusMissing = "missing"
	statusUsable  = "usable"
	statusExpired = "expired"
	statusError   = "error"
)

// fillAccountCredentialFacts folds one account's credential views into
// its Account cell (TS listAccounts): status follows the inference
// credential (first usable, else first inference row, else missing),
// credential_count counts every present row, detail is the
// accountDetail sentence shape.
func (s *service) fillAccountCredentialFacts(acc *adminv1.Account, creds []credentialView) {
	var inference []credentialView
	var usable *credentialView
	for i := range creds {
		if creds[i].Inference {
			inference = append(inference, creds[i])
		}
		if creds[i].Inference && creds[i].Status == statusUsable && usable == nil {
			usable = &creds[i]
		}
	}
	switch {
	case usable != nil:
		acc.Status = usable.Status
	case len(inference) > 0:
		acc.Status = inference[0].Status
	default:
		acc.Status = statusMissing
	}
	acc.CredentialCount = int32(len(creds))
	acc.Detail = s.accountDetail(acc, creds, inference, usable)
}

// accountDetail is TS accountDetail (views.ts:57-84) reduced to the slots
// this face reads: a usable inference credential is silent (whatever its
// kind), then a named unusable inference row, then the cookie-only and
// session-kind fallbacks.
func (s *service) accountDetail(acc *adminv1.Account, creds, inference []credentialView, usable *credentialView) string {
	if usable != nil {
		return ""
	}
	if len(inference) > 0 {
		return inference[0].Label + " " + inference[0].Status
	}
	for _, c := range creds {
		if c.Kind == "cookie" && c.Status == statusUsable {
			return "没有推理用的凭据（只有额度 Cookie）"
		}
	}
	if inferWithOf(s.kindOfAccount(acc)) == "session" {
		return "还没登录"
	}
	return "还没配推理 Key"
}

// kindOfAccount recovers the kind word for accountDetail's session-kind
// fallback from the loaded plugin manifest that owns the platform id.
func (s *service) kindOfAccount(acc *adminv1.Account) string {
	return s.kindOfMergedRow(acc.GetPlatform(), "")
}

// ── SetProviderKeys ───────────────────────────────────────────────────────

// quotaFieldDecl is one quota-plugin credential field as the host
// registered it (manifest Quota.Fields: name/label/secret).
type quotaFieldDecl struct {
	Name   string `json:"name"`
	Label  string `json:"label"`
	Secret bool   `json:"secret"`
}

// quotaFieldsOf returns the quota-plugin fields for one account's
// platform: the plugin whose BaseURLs contain the platform row's
// base_url (host-side quota fields; the same match ListPlugins fields use). A nil
// plugin lister, an unknown platform row, or a base_url no plugin serves
// yields no fields — the inference key stands alone, exactly as
// openPlatformPlan does without a platform row.
func (s *service) quotaFieldsOf(row store.ProviderRow) []quotaFieldDecl {
	rowBase := row.BaseURL
	if res, err := store.ResolvePlatformProtocol(row.PlatformRow(), ""); err == nil && res.BaseURL != "" {
		rowBase = res.BaseURL
	}
	if s.deps.Plugins == nil || rowBase == "" {
		return nil
	}
	}
	for _, p := range s.deps.Plugins.List() {
		q := p.Manifest.Quota
		if q == nil {
			continue
		}
		for _, base := range q.BaseURLs {
			if !baseURLMatches(rowBase, base) {
				continue
			}
			var out []quotaFieldDecl
			for _, raw := range q.Fields {
				var f quotaFieldDecl
				if err := json.Unmarshal(raw, &f); err != nil || strings.TrimSpace(f.Name) == "" {
					continue
				}
				out = append(out, f)
			}
			return out
		}
	}
	return nil
}

// noKeyKinds are the kinds whose CredentialPlan takes no key at all
// (sessionOnlyPlan; fields() == []). minimax is the one with a noKeyNote
// (credentials.ts: "只改 key 那几格" + shared.ts sessionOnlyPlan) — its
// rejection names the reason; the others report the generic fact.
var noKeyKinds = map[string]bool{
	"minimax":   true,
	"qoder":     true,
	"workbuddy": true,
	"zcode":     true,
}

// SetProviderKeys writes one account's key slots by position (TS
// setProviderKeys, credentials.ts:99-168): slot 0 is the inference key,
// slots 1..n are the platform's quota-plugin fields in manifest order.
// It is a key-only write — session and login rows are never touched.
// Rejections are Connect errors (ACCOUNT_NOT_FOUND /
// ACCOUNT_TAKES_NO_KEY / ACCOUNT_KEY_COUNT_SHORT); success answers the
// count of slots actually written (empty slots clear their row and do
// not count).
func (s *service) SetProviderKeys(
	ctx context.Context,
	req *connect.Request[adminv1.SetProviderKeysRequest],
) (*connect.Response[adminv1.SetProviderKeysResponse], error) {
	st := s.accountStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account write face not wired"))
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	keys := make([]string, 0, len(req.Msg.GetKeys()))
	for _, k := range req.Msg.GetKeys() {
		keys = append(keys, strings.TrimSpace(k))
	}

	row, found, err := st.GetProvider(ctx, upstreamID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	kind := ""
	infer := ""
	ownerID := upstreamID
	platformID := upstreamID
	if found {
		kind = s.kindOfMergedRow(row.Platform, row.Kind)
		infer = s.inferWithForRow(row)
		platformID = row.Platform
	} else {
		// Panel handed back a platform id (its first account's id
		// convention): resolve the kind through the loaded plugin manifest
		// or the platform row itself.
		if m, ok := s.manifestForPlatform(upstreamID); ok {
			kind, platformID = m.FirstKind(), m.ID
			infer = strings.ToLower(strings.TrimSpace(m.InferWithForKind(kind)))
		} else if prow, ok2, err2 := st.GetPlatform(ctx, upstreamID); err2 != nil {
			return nil, connect.NewError(connect.CodeInternal, err2)
		} else if ok2 {
			kind = strings.ToLower(strings.TrimSpace(prow.Kind))
			platformID = prow.RouteAddress
			row.BaseURL = prow.BaseURL
		} else if ml, ok3 := s.deps.Providers.(interface {
			GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
		}); ok3 {
			// An MCP server route is not a model platform row: resolve the
			// kind from the independent mcp_server table instead
			if srv, found3, err3 := ml.GetMcpServer(ctx, upstreamID); err3 != nil {
				return nil, connect.NewError(connect.CodeInternal, err3)
			} else if found3 {
				kind = "mcp"
				platformID = srv.ID
				row.BaseURL = srv.URL
			}
		}
	}
	if infer == "" {
		infer = inferWithOf(kind)
	}

	// Dynamic-field kinds (open platforms: inference key + plugin
	// fields) validate the slot count before writing anything — a short
	// array would silently clear the missing plugin slots.
	if infer == "api_key" {
		fields := s.quotaFieldsOf(row)
		if len(keys) < 1+len(fields) {
			names := []string{"推理 Key"}
			for _, f := range fields {
				names = append(names, f.Label)
			}
			return nil, adminErr(codeAccountKeyCountShort, connect.CodeFailedPrecondition,
				fmt.Sprintf("account %s takes %d keys (%s), got %d: nothing written",
					upstreamID, 1+len(fields), strings.Join(names, " + "), len(keys)))
		}
		count, err := s.writeKeySlots(ctx, st, ownerID, keys, fields)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		_ = platformID
		return connect.NewResponse(&adminv1.SetProviderKeysResponse{Count: int32(count)}), nil
	}

	if noKeyKinds[kind] || infer == "session" {
		note := ""
		if kind == "minimax" {
			note = "it logs in, there is no key to write"
		}
		detail := fmt.Sprintf("account %s is %s: it has no api key to write", upstreamID, kind)
		if note != "" {
			detail = fmt.Sprintf("account %s is %s: %s", upstreamID, kind, note)
		}
		return nil, adminErr(codeAccountTakesNoKey, connect.CodeFailedPrecondition, detail)
	}
	if !found {
		return nil, notFoundErr(codeAccountNotFound, fmt.Sprintf("no account %s", upstreamID))
	}
	return nil, adminErr(codeAccountTakesNoKey, connect.CodeFailedPrecondition,
		fmt.Sprintf("account %s is %s: it has no api key to write", upstreamID, kind))
}

// writeKeySlots writes the key-only slots positionally: slot 0 → the
// inference key row (:key, kind "key", {"apiKey": v}); slot i>0 → plugin
// field i-1's row (:<name>, kind "account", {"value": v}). An empty slot
// leaves that credential untouched (the panel cannot read back secrets, so
// submitting a blank field must mean "unchanged", never "delete"); to remove
// a credential the account itself is deleted. Returns slots written.
// Session/login rows are not touched.
func (s *service) writeKeySlots(
	ctx context.Context,
	st accountStore,
	accountID string,
	keys []string,
	fields []quotaFieldDecl,
) (int, error) {
	count := 0
	// Slot 0: inference key.
	if keys[0] != "" {
		if err := writeSecretValue(ctx, st, keySecretID(accountID, "key"), "key", "apiKey", keys[0]); err != nil {
			return count, err
		}
		count++
	}
	for i, f := range fields {
		v := ""
		if i+1 < len(keys) {
			v = keys[i+1]
		}
		if v != "" {
			if err := writeSecretValue(ctx, st, keySecretID(accountID, f.Name), "account", "value", v); err != nil {
				return count, err
			}
			count++
		}
	}
	return count, nil
}

// writeSecretValue sets one {"<field>": value} secret row. Empty values are
// ignored by the caller; this helper performs an upsert for a non-empty value.
func writeSecretValue(ctx context.Context, st accountStore, id, kind, field, value string) error {
	v := strings.TrimSpace(value)
	if v == "" {
		return nil
	}
	raw, err := json.Marshal(map[string]string{field: v})
	if err != nil {
		return err
	}
	return st.UpsertSecret(ctx, id, kind, string(raw))
}

// ── TestCredential / RefreshCredential ────────────────────────────────────

// pluginCaller is the pluginrt call face Test/Refresh forward to.
// *pluginrt.Host satisfies it (CallForAccount binds host.store to the
// account for the call).
type pluginCaller interface {
	CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error)
}

// credentialRef is a parsed credential id (TS parseCredentialId,
// credentials.ts:296-320): session:provider:<account> or
// key:provider:<account>:<suffix>, with an optional #derived tail.
type credentialRef struct {
	AccountID string
	Form      string // session / api_key / login
	Tenant    *int   // key-<n> suffixes only
	Derived   string
}

func parseCredentialID(raw string) (credentialRef, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return credentialRef{}, false
	}
	derived := ""
	if i := strings.IndexByte(s, '#'); i >= 0 {
		derived = s[i+1:]
		s = s[:i]
	}
	parts := strings.Split(s, ":")
	if len(parts) == 3 && parts[0] == "session" && parts[1] == "provider" && parts[2] != "" {
		return credentialRef{AccountID: parts[2], Form: "session", Derived: derived}, true
	}
	if len(parts) != 4 || parts[0] != "key" || parts[1] != "provider" || parts[2] == "" {
		return credentialRef{}, false
	}
	switch {
	case parts[3] == "account":
		return credentialRef{AccountID: parts[2], Form: "login", Derived: derived}, true
	case parts[3] == "key":
		return credentialRef{AccountID: parts[2], Form: "api_key", Derived: derived}, true
	default:
		if n, ok := parseTenantSuffix(parts[3]); ok {
			return credentialRef{AccountID: parts[2], Form: "api_key", Tenant: &n, Derived: derived}, true
		}
		return credentialRef{}, false
	}
}

func parseTenantSuffix(s string) (int, bool) {
	if !strings.HasPrefix(s, "key-") {
		return 0, false
	}
	rest := s[len("key-"):]
	if rest == "" {
		return 0, false
	}
	for _, c := range rest {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(rest)
	if err != nil {
		return 0, false
	}
	return n, true
}

// TestCredential probes one credential (TS testCredential). Dispatch:
// a plugin credential.test hook for the account's kind first; else (open
// platforms) the inference key is tested against the platform's model
// list and quota-field rows against the quota plugin's probe. The
// message always passes scrubCredentialText — a key or cookie value must
// never ride back in an error string.
func (s *service) TestCredential(
	ctx context.Context,
	req *connect.Request[adminv1.TestCredentialRequest],
) (*connect.Response[adminv1.TestCredentialResponse], error) {
	id := strings.TrimSpace(req.Msg.GetCredentialId())
	ok, msg := s.testCredential(ctx, id)
	return connect.NewResponse(&adminv1.TestCredentialResponse{
		Ok: ok, Message: msg, CheckedAt: time.Now().UnixMilli(),
	}), nil
}

func (s *service) testCredential(ctx context.Context, id string) (bool, string) {
	st := s.accountStoreOf()
	target, msg, ok := s.credentialTarget(ctx, st, id)
	if !ok {
		return false, msg
	}
	if res, handled, err := s.callPluginCredential(ctx, target, "test"); handled {
		if err != nil {
			return false, scrubCredentialText(err.Error(), target.values())
		}
		return res.Ok, scrubCredentialText(res.Message, target.values())
	}
	// No kind hook: open-platform shape (inference key / quota field).
	if target.row.Kind != "" && inferWithOf(target.row.Kind) == "api_key" {
		return s.testOpenPlatformCredential(ctx, st, target, id)
	}
	return false, fmt.Sprintf("这个账号不支持测试凭据：%s", target.row.ID)
}

// RefreshCredential refreshes one credential (TS refreshCredential):
// the kind's credential.refresh hook, called explicitly even when the
// platform recently refused the credential (the operator asked). Kinds
// without a refresh hook answer "unsupported" — session rotation is the
// timer's job, not this button's.
func (s *service) RefreshCredential(
	ctx context.Context,
	req *connect.Request[adminv1.RefreshCredentialRequest],
) (*connect.Response[adminv1.RefreshCredentialResponse], error) {
	id := strings.TrimSpace(req.Msg.GetCredentialId())
	ok, msg, generation := s.refreshCredential(ctx, id)
	return connect.NewResponse(&adminv1.RefreshCredentialResponse{
		Ok: ok, Message: msg, Generation: generation,
	}), nil
}

func (s *service) refreshCredential(ctx context.Context, id string) (bool, string, int32) {
	st := s.accountStoreOf()
	target, msg, ok := s.credentialTarget(ctx, st, id)
	if !ok {
		return false, msg, 0
	}
	if res, handled, err := s.callPluginCredential(ctx, target, "refresh"); handled {
		if err != nil {
			return false, scrubCredentialText(err.Error(), target.values()), 0
		}
		return res.Ok, scrubCredentialText(res.Message, target.values()), int32(res.Generation)
	}
	return false, fmt.Sprintf("这条凭据不支持刷新：%s", id), 0
}

// credentialTarget resolves a credential id to its account row (TS
// targetOf): unparseable id or missing account answers the TS sentences.
type credentialTarget struct {
	row               store.ProviderRow
	ref               credentialRef
	form              string
	secretDeadSession string   // the session secret id a dead-session mark would name
	storedValues      []string // every stored credential value, for scrubbing
}

func (s *service) credentialTarget(
	ctx context.Context,
	st accountStore,
	id string,
) (credentialTarget, string, bool) {
	if st == nil {
		return credentialTarget{}, "无法识别的凭据：" + id, false
	}
	ref, ok := parseCredentialID(id)
	if !ok {
		return credentialTarget{}, fmt.Sprintf("无法识别的凭据：%s", id), false
	}
	row, found, err := st.GetProvider(ctx, ref.AccountID)
	if err != nil {
		return credentialTarget{}, "凭据读不出来：看日志", false
	}
	if !found {
		return credentialTarget{}, fmt.Sprintf("没有这个账号：%s", ref.AccountID), false
	}
	if row.Kind == "" {
		row.Kind = s.kindOfMergedRow(row.Platform, "")
	}
	form := ref.Form
	if ref.Derived != "" {
		form = "api_key"
	}
	return credentialTarget{
		row: row, ref: ref, form: form,
		secretDeadSession: sessionSecretID(row.ID),
	}, "", true
}

// values returns every credential value stored for the target account —
// the scrub list for messages that leave this face.
func (t credentialTarget) values() []string {
	return t.storedValues
}

// callPluginCredential runs credential.<op> on the account's kind plugin
// when the host has one (plugin id = kind for the simulated-client
// plugins; platform id for open platforms is resolved by the caller
// shape in testOpenPlatformCredential). handled=false means "no hook":
// the caller falls through to its own dispatch.
func (s *service) callPluginCredential(
	ctx context.Context,
	target credentialTarget,
	op string,
) (pluginCredentialResult, bool, error) {
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return pluginCredentialResult{}, false, nil
	}
	pluginID := resolvePluginID(s.deps.Plugins, target.row, strings.ToLower(strings.TrimSpace(target.row.Kind)))
	if pluginID == "" {
		pluginID = target.row.Platform
	}
	found := false
	for _, p := range s.deps.Plugins.List() {
		if _, isEntry := p.Manifest.PlatformEntryForKind(pluginID); isEntry || p.Manifest.ID == pluginID {
			found = true
			break
		}
	}
	if !found {
		return pluginCredentialResult{}, false, nil
	}
	args := map[string]any{
		"accountId": target.row.ID,
		"id":        target.row.ID,
		"platform":  target.row.Platform,
		"kind":      target.row.Kind,
		"form":      target.form,
	}
	raw, err := caller.CallForAccount(s.callCtxForRow(ctx, target.row), pluginID, target.row.ID, "credential."+op, args)
	if err != nil {
		return pluginCredentialResult{}, true, err
	}
	var res pluginCredentialResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return pluginCredentialResult{}, true, fmt.Errorf("credential.%s answer: %w", op, err)
	}
	return res, true, nil
}

// pluginCredentialResult is the {ok, message, generation} shape every
// plugins/*/ credential hook returns (minimax/qoder/workbuddy verified).
type pluginCredentialResult struct {
	Ok         bool   `json:"ok"`
	Message    string `json:"message"`
	Generation int    `json:"generation"`
}

// testOpenPlatformCredential is the no-hook open-platform probe (TS
// testKeyOrQuotaCredential): the inference row asks the platform's model
// list with its key; a quota-field row asks the platform's quota plugin
// probe. Both paths scrub through scrubCredentialText at the boundary.
func (s *service) testOpenPlatformCredential(
	ctx context.Context,
	st accountStore,
	target credentialTarget,
	id string,
) (bool, string) {
	creds, err := s.accountCredentials(ctx, st, target.row)
	if err != nil {
		return false, "凭据读不出来：看日志"
	}
	var row *credentialView
	for i := range creds {
		if creds[i].ID == id {
			row = &creds[i]
			break
		}
	}
	if row == nil {
		return false, fmt.Sprintf("没有这条凭据：%s", id)
	}
	values := collectValues(creds)
	target.storedValues = values
	if row.Inference {
		return s.testInferenceKey(ctx, target, row)
	}
	return s.testQuotaCredential(ctx, target, row, values)
}

// fetchModelList asks an open platform for its model list with the
// inference key (TS fetchOpenPlatformModels): GET <base>/models with a
// Bearer key. Any transport or status failure is an error — the caller
// scrubs it before it can reach the panel. The body is never echoed.
// fetchModelList is the kind-less entry (Bearer): kept for callers
// with no platform kind at hand; kind-aware callers use
// fetchModelListKind （派单 item 4 分派面）。
func fetchModelList(ctx context.Context, base, key string) ([]string, error) {
	return fetchModelListKind(ctx, base, key, "")
}

func fetchModelListKind(ctx context.Context, base, key, kind string) ([]string, error) {
	fetched, err := fetchModelListDetailed(ctx, base, key, kind)
	if err != nil {
		return nil, err
	}
	return fetched.ids, nil
}

// testInferenceKey asks the platform for its model list with the stored
// key (TS testInferenceKey). No platform row / no base_url means the key's
// mere presence is all that can be confirmed — TS answers ok=true there.
func (s *service) testInferenceKey(
	ctx context.Context,
	target credentialTarget,
	row *credentialView,
) (bool, string) {
	key := strings.TrimSpace(row.Value)
	if key == "" {
		return false, "未配置推理 Key"
	}
	base := strings.TrimSpace(target.row.BaseURL)
	if base == "" {
		return true, "推理 Key 已配置（这个平台没有地址，问不到上游）"
	}
	models, err := fetchModelListKind(ctx, modelsURL(target.row.ModelsURL, base), key, target.row.Kind)
	if err != nil {
		return false, scrubCredentialText(
			"上游没有答模型清单：key 可能不对，也可能是这个平台没有 /models（细节看日志）", []string{key})
	}
	return true, fmt.Sprintf("可用，上游答了 %d 个模型", len(models))
}

// testQuotaCredential asks the platform's quota plugin probe once (TS
// testQuotaCredential). No plugin for the platform's base_url means
// there is no interface to ask.
func (s *service) testQuotaCredential(
	ctx context.Context,
	target credentialTarget,
	row *credentialView,
	values []string,
) (bool, string) {
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return false, "这个平台没有额度插件，这段凭据没有可以问的接口"
	}
	pluginID := ""
	for _, p := range s.deps.Plugins.List() {
		q := p.Manifest.Quota
		if q == nil {
			continue
		}
		for _, base := range q.BaseURLs {
			if baseURLMatches(rowPlatformBase(target.row), base) {
				pluginID = p.Manifest.ID
				break
			}
		}
		if pluginID != "" {
			break
		}
	}
	if pluginID == "" {
		return false, "这个平台没有额度插件，这段凭据没有可以问的接口"
	}
	raw, err := caller.CallForAccount(s.callCtxForRow(ctx, target.row), pluginID, target.row.ID, "quotaProbe", map[string]any{
		"accountId": target.row.ID,
		"id":        target.row.ID,
		"platform":  target.row.Platform,
		"baseUrl":   strings.TrimSpace(target.row.BaseURL),
	})
	if err != nil {
		return false, scrubCredentialText(err.Error(), values)
	}
	var probe struct {
		State   string `json:"state"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(raw, &probe)
	if probe.State == "ok" {
		if probe.Message != "" {
			return true, scrubCredentialText("可用，"+probe.Message, values)
		}
		return true, "可用"
	}
	msg := probe.Message
	if msg == "" {
		msg = fmt.Sprintf("额度接口没答上来（%s）", probe.State)
	}
	return false, scrubCredentialText(msg, values)
}

func rowPlatformBase(row store.ProviderRow) string {
	return strings.TrimSpace(row.BaseURL)
}

func collectValues(creds []credentialView) []string {
	var out []string
	for _, c := range creds {
		if c.Value != "" {
			out = append(out, c.Value)
		}
	}
	return out
}

// ── scrubbing (hard rule: no cookie/credential fragment in answers) ──────

// cookieishPatterns name the text shapes that carry credential material
// into an error string: a Cookie: header line, a bare cookie= pair, and
// the known secret-field words followed by a value. scrubCredentialText
// drops those spans; anything left is safe to show.
func scrubCredentialText(text string, storedValues []string) string {
	out := text
	// 1. Exact stored values (known-good list, longest first so a short
	//    value cannot leave the tail of a longer one behind).
	sorted := append([]string(nil), storedValues...)
	sortStringsByLenDesc(sorted)
	for _, v := range sorted {
		if v == "" {
			continue
		}
		out = strings.ReplaceAll(out, v, "[redacted]")
	}
	// 2. Cookie material by shape, whatever its source.
	out = scrubCookieSpans(out)
	return out
}

func sortStringsByLenDesc(ss []string) {
	for i := 0; i < len(ss); i++ {
		for j := i + 1; j < len(ss); j++ {
			if len(ss[j]) > len(ss[i]) {
				ss[i], ss[j] = ss[j], ss[i]
			}
		}
	}
}

// scrubCookieSpans removes cookie-bearing spans from free text: whole
// "cookie:" header lines, cookie=… pairs, and the credential field words
// followed by a value token. It is deliberately conservative — when in
// doubt it drops the token, never the surrounding sentence.
func scrubCookieSpans(text string) string {
	lower := strings.ToLower(text)
	var b strings.Builder
	i := 0
	for i < len(text) {
		// Word-boundary cookie marker?
		idx, markerLen, isValue := cookieMarkerAt(lower, i)
		if idx < 0 {
			b.WriteString(text[i:])
			break
		}
		_ = isValue
		b.WriteString(text[i:idx])
		b.WriteString("[redacted]")
		i = idx + markerLen
		// Skip the value token that follows the marker.
		i = skipValueToken(text, i)
	}
	return b.String()
}

// cookieMarkerAt finds the next cookie/credential marker at or after
// from. A marker is "cookie" used as a header/pair name, or one of the
// secret field words with a following '=' or ':' separator. Returns the
// marker start and the length through the separator (value excluded).
func cookieMarkerAt(lower string, from int) (int, int, bool) {
	best := -1
	bestLen := 0
	candidates := []string{"cookie", "set-cookie", "authorization", "x-api-key", "api_key", "apikey", "access_token", "refresh_token", "password", "passwd", "secret", "token"}
	for _, w := range candidates {
		search := from
		for {
			idx := strings.Index(lower[search:], w)
			if idx < 0 {
				break
			}
			pos := search + idx
			if pos > 0 && isWordChar(lower[pos-1]) {
				search = pos + len(w)
				continue
			}
			// Separator must follow (possibly after spaces): '=' or ':'.
			j := pos + len(w)
			for j < len(lower) && (lower[j] == ' ' || lower[j] == '\t') {
				j++
			}
			if j < len(lower) && (lower[j] == '=' || lower[j] == ':') {
				if best < 0 || pos < best {
					best, bestLen = pos, j+1-pos
				}
				break
			}
			search = pos + len(w)
		}
	}
	if best < 0 {
		return -1, 0, false
	}
	return best, bestLen, true
}

func isWordChar(c byte) bool {
	return c == '_' || c == '-' ||
		(c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

// skipValueToken advances past one value token: a quoted string, or the
// run up to whitespace / ';' / ',' (cookie pairs separate on ';').
func skipValueToken(text string, i int) int {
	for i < len(text) && (text[i] == ' ' || text[i] == '\t') {
		i++
	}
	if i >= len(text) {
		return i
	}
	if text[i] == '"' || text[i] == '\'' {
		q := text[i]
		i++
		for i < len(text) && text[i] != q {
			i++
		}
		if i < len(text) {
			i++
		}
		return i
	}
	for i < len(text) {
		c := text[i]
		if c == ' ' || c == '\t' || c == '\n' || c == ';' || c == ',' {
			break
		}
		i++
	}
	return i
}

// ── value helpers ─────────────────────────────────────────────────────────

// fingerprintOf is TS fingerprintOf (platform/credentials.ts): the first
// 12 hex chars of the SHA-256 of the value; empty value → empty.
func fingerprintOf(value string) string {
	if value == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])[:12]
}

// maskOf is TS maskOf → tokenFingerprint: first 10 chars + "…(len)".
func maskOf(value string) string {
	if value == "" {
		return ""
	}
	rs := []rune(value)
	if len(rs) > 10 {
		return string(rs[:10]) + "…(" + itoa(len(rs)) + ")"
	}
	return value + "…(" + itoa(len(rs)) + ")"
}

func itoa(n int) string {
	return fmt.Sprintf("%d", n)
}

// decodeJSONObject parses a secret row's JSON text into a loose map; a
// broken row (non-JSON, non-object) reads as an empty map — TS getSecret
// returns null for those, and every slot reader here treats null as
// "no facts".
func decodeJSONObject(data string) map[string]any {
	if strings.TrimSpace(data) == "" {
		return nil
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(data), &m); err != nil {
		return nil
	}
	return m
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}

func firstInt64(m map[string]any, keys ...string) int64 {
	for _, k := range keys {
		switch v := m[k].(type) {
		case float64:
			return int64(v)
		case string:
			var n int64
			if _, err := fmt.Sscan(v, &n); err == nil {
				return n
			}
		}
	}
	return 0
}
