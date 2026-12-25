// Package admin is the Go face of agentfacade.admin.v1.AdminService
// (proto/agentfacade/admin/v1/admin.proto): the Connect service the
// panel talks to. Message shapes come from the buf-generated code under
// go/gen (regenerate with `buf generate --template buf.gen.go.yaml`);
// this package wires the read faces (ListUpstreams, ListPlugins)
// plus the account write face (accounts.go: AddAccount / UpdateProvider /
// SetAccountEnabled / DeleteAccount / ListAccounts / TestCredential /
// RefreshCredential / LogoutAccount / SetProviderKeys) to that handler
// surface; the remaining RPCs stay connect.CodeUnimplemented via the
// generated UnimplementedAdminServiceHandler embedding (see handlers.go).
//
// Contract mapping to the dispatch brief: the brief named the two
// read RPCs ListProviders / ListPlugins with a
// `func NewServer(registy *connect.Registy, deps Server)`
// shape. The proto has no such RPCs or type (checked
// admin.proto's AdminService: 45 RPCs, no ListProviders/ListPlugins),
// and connect-go v1 has no connect.Registy (checked the v1.21.0
// module: registration is `adminconnect.NewAdminServiceHandler(svc)
// (path, handler)`; v2 replaces it with connect.Server +
// RegisterXHandler). The closest real counterparts — ListUpstreams
// (store read face → upstreams with their accounts) and
// ListPlugins (plugin table + pluginrt read face → quota plugins) — are what
// this order implements, for real. The shapes below therefore deviate
// from the brief's sketch: NewServer takes the deps struct and
// returns the (path, handler) pair the generated registation
// produces; callers mount handler at path.
package admin

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/gen/agentfacade/admin/v1/v1connect"
	"agentfacade/internal/httpauth"
	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/upstreamfailures"
	"agentfacade/internal/webaccess"
)

// ProviderReader is the store read face ListUpstreams forwards
// to. *store.Store satisfies it (ListProviders ordered platform,
// weight DESC, created_at, id — the TS listProviders order).
type ProviderReader interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// platformPolicyLister is the optional store read face behind
// Upstream.policy (*store.Store satisfies it), asserted on demand
// like the other faces so a reader without the policy table still
// lists platforms with defaults instead of failing
type platformPolicyLister interface {
	ListPlatformPolicies(ctx context.Context) (map[string]string, error)
}

// allProviderPolicies is the optional-policy set every existing
// platform offers (TS platformPolicies): the panel shows the
// choice whenever policies are non-empty, so narrowing per kind
// here would hide a working control behind a registry gap
var allProviderPolicies = []adminv1.ProviderPolicy{
	adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE,
	adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK,
	adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST,
}

// platformPoliciesOf reads every platform_policy row once for the
// ListUpstreams projection, returning nil when the reader is
// unwired or the read fails so callers fall back to defaults
// (policyEnumOf maps missing and unknown words to SINGLE without
// rewriting the stored row) instead of failing the whole list
func (s *service) platformPoliciesOf(ctx context.Context) map[string]string {
	lister, ok := s.deps.Providers.(platformPolicyLister)
	if !ok {
		return nil
	}
	policies, err := lister.ListPlatformPolicies(ctx)
	if err != nil {
		return nil
	}
	return policies
}

// PluginLister is the pluginrt face the plugin RPCs forward to.
// *pluginrt.Host satisfies it.
type PluginLister interface {
	List() []pluginrt.Plugin
	CapabilitiesOf(id string) []pluginrt.Capability
	PluginStateOf(id string) (pluginrt.State, bool)
	SetPluginEnabled(ctx context.Context, id string, enabled bool) error
}

// Server carries the minimal injected dependencies. Either field may
// be nil: the corresponding RPC then answers an empty list (never an
// error) — an unwired read face is "nothing to show", not a failure.
type Server struct {
	// Token is the panel token (TS lib/admin/token.ts: <dataDir>/admin-token,
	// 32 random bytes hex). Every AdminService Connect call must carry it in
	// the Authorization header (see authInterceptor). Empty means the caller
	// never wired a token: the interceptor then rejects every call
	// (fail-closed) rather than letting an unwired face open unauthenticated
	// — TS has no such state, adminToken() generates on demand, so there is
	// no "unconfigured ⇒ open" behavior to mirror.
	Token     string
	Providers ProviderReader
	Plugins   PluginLister
	// Catalog, when set, receives the seeded Published map after
	// every catalogue write-back (catalog_refresh.go). Nil → the
	// request path keeps resolving from the static fallback map and
	// fresh store rows only.
	Catalog CatalogSeeder
	// RestartHook, when set, replaces the process exit RestartSystem
	// performs after 500ms (tests / embedded runs that must not die).
	// Nil keeps TS behavior: os.Exit(0), container restarts the process.
	RestartHook func()
	// MCPOAuth is the gateway-core MCP OAuth flow (internal/mcpoauth):
	// oauth-mode MCP servers begin and poll logins through it instead of
	// a plugin, and approved logins land in the session secret row it
	// writes. Nil keeps those servers on the no-login-method answer
	// rather than guessing a plugin to ask
	MCPOAuth *mcpoauth.Service
	// WebTools runs one registered search provider directly for the admin
	// test dialog; nil keeps TestWebToolProvider answering an explicit error
	WebTools *webaccess.Service
}

// ServiceVersion is the gateway version GetSystemStatus reports. TS
// reads package.json at call time (serviceVersion); the Go binary
// stamps it at build time instead (ldflags -X), defaulting to empty —
// the panel shows what it gets. Deviation recorded: build-side owns
// stamping; this face never guesses.
var ServiceVersion string

func serviceVersion() string {
	return ServiceVersion
}

// NewServer builds the Connect handler for AdminService from deps and
// returns (path, handler): mount handler at path (the generated
// "/agentfacade.admin.v1.AdminService/") on the caller's mux — chi in
// cmd/server. opts are forwarded to the generated registation
// (interceptors), keeping the brief's registy-shaped slot open
// without inventing a type connect-go does not have.
// NewServer builds the Connect handler for AdminService from deps and
// returns (path, handler): mount handler at path (the generated
// "/agentfacade.admin.v1.AdminService/") on the caller's mux — chi in
// cmd/server. opts are forwarded to the generated registation
// (interceptors), keeping the brief's registy-shaped slot open
// without inventing a type connect-go does not have.
//
// The token check is installed here, ahead of any caller interceptor:
// TS checks the panel token before the handler runs (lib/runtime/
// console.ts connectMiddleware → checkAdminToken against the
// Authorization header), so no AdminService method is reachable
// without it. deps.Token empty fails closed (see Server.Token).
func NewServer(deps Server, opts ...connect.HandlerOption) (path string, handler http.Handler) {
	return NewServerForService(NewService(deps), opts...)
}

// NewService builds the service from deps. main.go owns the returned
// instance to run the periodic quota sweeper (quota_refresh.go); the
// handler assembly below keeps NewServer's (path, handler) shape.
func NewService(deps Server) *service {
	return &service{deps: deps}
}

// NewServerForService mounts an existing service. Same token interceptor
// discipline as NewServer.
func NewServerForService(svc *service, opts ...connect.HandlerOption) (path string, handler http.Handler) {
	opts = append([]connect.HandlerOption{connect.WithInterceptors(authInterceptor(svc.deps.Token))}, opts...)
	return v1connect.NewAdminServiceHandler(svc, opts...)
}

// authInterceptor rejects a unary call whose Authorization header does not
// carry the expected panel token, before the handler runs — TS
// lib/runtime/console.ts unauthorized(): 401 {"code":"unauthenticated",
// "message":"访问令牌不正确。"}. As a connect.CodeUnauthenticated error the
// Connect codec renders exactly that shape (HTTP 401, code unauthenticated).
// AdminService is unary-only, so no streaming wrap is needed.
func authInterceptor(expected string) connect.Interceptor {
	return connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			if !validAdminToken(req.Header().Get("Authorization"), expected) {
				return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("访问令牌不正确。"))
			}
			return next(ctx, req)
		}
	})
}

// validAdminToken is the panel token check on the Connect interceptor: the
// one shared rule lives in internal/httpauth (the /admin/_probe entry in
// internal/httpapi uses the same function), so a token spelling accepted at
// one admin surface is accepted at the other — "Bearer <token>" in any case
// or the bare token, never an empty expected token.
func validAdminToken(raw, expected string) bool {
	return httpauth.BearerMatches(raw, expected)
}

// service adapts Server to the generated AdminServiceHandler. The
// embedded UnimplementedAdminServiceHandler answers
// connect.CodeUnimplemented for every RPC this order does not
// implement (34 of 45); the methods in this file and accounts.go
// override it for real.
type service struct {
	v1connect.UnimplementedAdminServiceHandler
	deps Server
	// quotaMu/quotaState carry the refresh timestamps (quota_refresh.go);
	// lazily built because tests construct &service directly.
	quotaMu    sync.Mutex
	quotaState *quotaRefresh
	// healthMu/healthState carry the in-memory /health account snapshot
	// (health_snapshot.go), written by the quota refresh round and read by
	// /health; lazily built like quotaState.
	healthMu    sync.Mutex
	healthState *healthSnapshot
	// catalogMu/catalogState carry the model-catalogue pull state
	// (catalog_refresh.go): per-platform single-flight + failure
	// backoff; lazily built like quotaState.
	catalogMu    sync.Mutex
	catalogState *catalogPullState
}

var _ v1connect.AdminServiceHandler = (*service)(nil)

// ListUpstreams groups the provider rows by platform (store
// order preserved within a group) and answers one Upstream per
// platform with its accounts attached. Policy and Policies come
// from the platform_policy table via the optional policy lister
// below (a missing or failing reader keeps the SINGLE default and
// the full optional set so the list never breaks on this face);
// the remaining fields this slice cannot know
// (state, quota, credential summary, cooldown...) still follow the
// derivations in the final loop; the account rows' own facts
// (id/platform/alias/enabled/weight/created_at) are reported as
// stored. A nil reader answers an empty list; a store error answers
// connect.CodeInternal
func (s *service) ListUpstreams(
	ctx context.Context,
	req *connect.Request[adminv1.ListUpstreamsRequest],
) (*connect.Response[adminv1.ListUpstreamsResponse], error) {
	out := &adminv1.ListUpstreamsResponse{Upstreams: []*adminv1.Upstream{}}
	if s.deps.Providers == nil {
		return connect.NewResponse(out), nil
	}
	rows, err := s.deps.Providers.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	byPlatform := make(map[string]*adminv1.Upstream)
	platformRowsByID := make(map[string]store.PlatformRow)
	accountsByPlatform := make(map[string][]store.ProviderRow)
	acctSt := s.accountStoreOf()
	bst := s.benefitsStoreOf()
	credsByID := make(map[string][]credentialView)
	// 行集合是平台的数据源（TS listUpstreams: platformMessages），不是账号的：
	// 一个平台下没有账号也照样列出来，面板要在它下面「新增账号」。平台行先落，
	// 账号行随后挂上去；平台行不存在的（老行）回退由账号行带出的那几格。
	if bst != nil {
		if plats, perr := bst.ListPlatforms(ctx); perr == nil {
			for _, p := range plats {
				platformRowsByID[p.RouteAddress] = p
				models := parsePlatformModels(p.Models)
				up := &adminv1.Upstream{
					Id:                p.RouteAddress,
					PrimaryId:         p.ID,
					Label:             p.Label,
					Kind:              p.Kind,
					BaseUrl:           p.BaseURL,
					ModelsUrl:         p.ModelsURL,
					Models:            models.Items,
					ModelsFetchedAtMs: models.FetchedAt,
					TraitsFromCommon:  p.TraitsFromCommon,
					PluginIds:         canonicalPluginIDs(s.deps.Plugins, p.PluginIDs),
					PluginRegistered:  p.PluginID != "" || s.isPluginKind(p.Kind),
					Bases:             p.Bases,
					DefaultProtocol:   p.DefaultProtocol,
					Enabled:           p.Enabled,
					PlatformEnabled:   p.Enabled,
				}
				if p.PluginID == "" {
					for _, t := range parseStoredHeaders(p.Headers) {
						up.Headers = append(up.Headers, &adminv1.HeaderTemplate{Name: t.Name, Value: t.Value})
					}
				}
				byPlatform[p.RouteAddress] = up
				out.Upstreams = append(out.Upstreams, up)
			}
		}
	}
	for _, r := range rows {
		// MCP accounts hang off mcp_server rows, never model platforms:
		// they must not aggregate into an Upstream here, or the panel
		// platform list shows MCP servers as model platforms
		if r.IsMcp {
			continue
		}
		up, ok := byPlatform[r.Platform]
		if !ok {
			// 平台行不存在的老行：label 回退 platform id（TS platformMessage:
			// label ?? id），其余照平台行那份（JOIN 带出的三格）。
			label := r.Label
			if label == "" {
				label = r.Platform
			}
			up = &adminv1.Upstream{
				Id:               r.Platform,
				Label:            label,
				Kind:             r.Kind,
				BaseUrl:          r.BaseURL,
				ModelsUrl:        r.ModelsURL,
				PluginIds:        canonicalPluginIDs(s.deps.Plugins, r.PluginIDs),
				PluginRegistered: r.PluginID != "" || s.isPluginKind(r.Kind),
				Bases:            r.Bases,
				DefaultProtocol:  r.DefaultProtocol,
				PlatformEnabled:  r.PlatformEnabledOrDefault(),
				TraitsFromCommon: r.TraitsFromCommon,
			}
			if r.PluginID == "" {
				for _, t := range parseStoredHeaders(r.Headers) {
					up.Headers = append(up.Headers, &adminv1.HeaderTemplate{Name: t.Name, Value: t.Value})
				}
			}
			byPlatform[r.Platform] = up
			out.Upstreams = append(out.Upstreams, up)
		}
		up.Enabled = up.Enabled || r.Enabled
		up.HasEnabledAccount = up.HasEnabledAccount || r.Enabled
		up.AccountCount++
		if r.Enabled {
			up.EnabledAccounts++
		}
		acc := accountToProto(r)
		if acctSt != nil {
			creds, err := s.accountCredentials(ctx, acctSt, r)
			if err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
			s.fillAccountCredentialFacts(acc, creds)
			credsByID[r.ID] = creds
			if bst != nil {
				acc.Quota = s.accountQuotaView(ctx, bst, r)
			}
		}
		up.Accounts = append(up.Accounts, acc)
		accountsByPlatform[r.Platform] = append(accountsByPlatform[r.Platform], r)
	}
	// 各平台的额度结论（TS getUpstreamsViews 的 quota 那一格）：平台级
	// 合并一行，从各账号的 quota:<accountId> 快照读（quota_refresh.go）。
	// 额度面不看推理方言（kind）：kind=responses / anthropic 的行只要地址
	// 命中插件声明照样填额度结论；插件注册的平台行跳过——它们没有额度接口，
	// 额度面留零。
	nowMs := time.Now().UnixMilli()
	cooldowns := map[string]store.CooldownRow{}
	if bst != nil {
		if rows, err := bst.Cooldowns(ctx); err == nil {
			for id, cd := range rows {
				// Cooldown expiry is lazy (TS coolingAccounts): a row past
				// untilMs is no longer a cooldown nor a recovery candidate.
				if cd.UntilMs > nowMs {
					cooldowns[id] = cd
				}
			}
		}
	}
	policies := s.platformPoliciesOf(ctx)
	for _, up := range out.Upstreams {
		if bst != nil {
			// 插件注册的平台（qoder-cn / workbuddy 等）同样有额度快照：额度面按
			// 账号的 quotaProbe 写入 cache，这里统一合并成平台行摘要。
			up.Quota = s.platformQuotaOf(ctx, bst, up.Id, accountsByPlatform[up.Id])
		}
		if platformRowsByID[up.Id].PluginID == "" {
			if q, ok := matchedQuotaPlugin(s.deps.Plugins, up.BaseUrl); ok {
				up.QuotaPluginId = q.ID
				up.QuotaPluginLabel = q.Label
				for _, raw := range q.Fields {
					up.QuotaPluginFields = append(up.QuotaPluginFields, quotaFieldToProto(raw))
				}
			}
		}
		if ms := s.modelsStoreOf(); ms != nil {
			plat, ok := platformRowsByID[up.Id]
			if !ok {
				plat = store.PlatformRow{ID: up.PrimaryId, RouteAddress: up.Id, Kind: up.Kind, Models: emptyModelsJSON()}
			}
			models, err := s.effectivePlatformCatalog(ctx, ms, plat, accountsByPlatform[up.Id])
			if err == nil {
				up.Models = catalogModelIDs(models)
				up.ModelCount = int32(len(models))
			}
		}
		up.ManualRefreshDisabled = s.manualRefreshDisabledOf(platformRowsByID[up.Id])
		up.State = upstreamStateOfAccounts(ctx, bst, up.Id, accountsByPlatform[up.Id], credsByID, cooldowns, nowMs)
		up.Plugin = s.pluginStatusOf(up.Id, platformRowsByID[up.Id].PluginID)
		up.Policy = policyEnumOf(policies[up.Id])
		up.Policies = append([]adminv1.ProviderPolicy(nil), allProviderPolicies...)
		cooling := platformCoolingOf(ctx, bst, accountsByPlatform[up.Id], cooldowns, nowMs)
		up.CooldownUntilMs = cooling.CooldownUntilMs
		up.CooldownReason = cooling.CooldownReason
		up.RecoversAtMs = cooling.RecoversAtMs
		up.EnabledAccounts = cooling.EnabledAccounts
		up.CoolingAccounts = cooling.CoolingAccounts
		up.ExhaustedAccounts = cooling.ExhaustedAccounts
		up.CreditsRecoverAtMs = cooling.CreditsRecoverAtMs
	}
	return connect.NewResponse(out), nil
}

// upstreamStateOfAccounts derives the platform state from its account rows and
// the same facts the panel reads: inference credential status, stored quota
// snapshot and cooldowns. It mirrors TS platform-state judgment for the facts
// available on this face.
func upstreamStateOfAccounts(
	ctx context.Context,
	bst benefitsStore,
	platformID string,
	rows []store.ProviderRow,
	credsByID map[string][]credentialView,
	cooldowns map[string]store.CooldownRow,
	nowMs int64,
) adminv1.UpstreamState {
	if len(rows) == 0 {
		return adminv1.UpstreamState_UPSTREAM_STATE_NO_CREDENTIAL
	}
	on := make([]store.ProviderRow, 0, len(rows))
	for _, r := range rows {
		if r.Enabled {
			on = append(on, r)
		}
	}
	if len(on) == 0 {
		return adminv1.UpstreamState_UPSTREAM_STATE_DISABLED
	}
	usableCount := 0
	expired, errored := false, false
	allSpent := true
	allCooling := true
	for _, r := range on {
		hasUsable := false
		for _, c := range credsByID[r.ID] {
			if !c.Inference {
				continue
			}
			switch c.Status {
			case statusUsable:
				hasUsable = true
			case statusExpired:
				expired = true
			case statusError:
				errored = true
			}
		}
		if !hasUsable {
			continue
		}
		usableCount++
		spent := false
		if bst != nil {
			spent = quotaExhausted(quotaProbeOf(ctx, bst, r.ID))
		}
		if !spent {
			allSpent = false
		}
		if _, cooling := cooldowns[r.ID]; !cooling {
			allCooling = false
		}
	}
	if usableCount == 0 {
		if errored {
			return adminv1.UpstreamState_UPSTREAM_STATE_CREDENTIAL_REJECTED
		}
		if expired {
			return adminv1.UpstreamState_UPSTREAM_STATE_CREDENTIAL_EXPIRED
		}
		return adminv1.UpstreamState_UPSTREAM_STATE_NO_CREDENTIAL
	}
	if allSpent {
		return adminv1.UpstreamState_UPSTREAM_STATE_OUT_OF_CREDITS
	}
	if allCooling {
		return adminv1.UpstreamState_UPSTREAM_STATE_COOLING
	}
	if upstreamfailures.QueuedEveryTime(platformID, nowMs) {
		return adminv1.UpstreamState_UPSTREAM_STATE_QUEUED
	}
	return adminv1.UpstreamState_UPSTREAM_STATE_READY
}

// platformCoolingSummary carries the platform-level recovery facts the panel
// reads (TS platformCooling in lib/admin/upstream-state.ts).
type platformCoolingSummary struct {
	CooldownUntilMs    int64
	CooldownReason     string
	RecoversAtMs       int64
	EnabledAccounts    int32
	CoolingAccounts    int32
	ExhaustedAccounts  int32
	CreditsRecoverAtMs int64
}

// platformCoolingOf derives the platform-level cooling/recovery facts from the
// same account rows, quota probes and active cooldowns the state judgement
// uses. It mirrors TS platformCooling:
//
//   - cooldownUntilMs is the earliest active cooldown across all accounts
//     (enabled or not), with its reason; 0 when none is active;
//   - counts cover enabled accounts only;
//   - an exhausted account's credit recovery is the plugin's recoverAt first,
//     else the latest spent tokenPlan window resetsAt (both > now), never the
//     cooldown table; creditsRecoverAtMs is the earliest such moment, 0 unknown;
//   - recoversAtMs is the earliest recovery candidate across enabled unusable
//     accounts (cooldown end / credit recovery), and 0 when any enabled
//     account can serve now or no candidate exists.
func platformCoolingOf(
	ctx context.Context,
	bst benefitsStore,
	rows []store.ProviderRow,
	cooldowns map[string]store.CooldownRow,
	nowMs int64,
) platformCoolingSummary {
	var out platformCoolingSummary
	for _, row := range rows {
		cd, ok := cooldowns[row.ID]
		if !ok || cd.UntilMs <= nowMs {
			continue
		}
		if out.CooldownUntilMs == 0 || cd.UntilMs < out.CooldownUntilMs {
			out.CooldownUntilMs = cd.UntilMs
			out.CooldownReason = cd.Reason
		}
	}

	canServeNow := false
	foundRecovery := false
	for _, row := range rows {
		if !row.Enabled {
			continue
		}
		out.EnabledAccounts++
		var probe *quotaProbeRow
		if bst != nil {
			probe = quotaProbeOf(ctx, bst, row.ID)
		}
		exhausted := quotaExhausted(probe)
		cd, cooling := cooldowns[row.ID]
		cooling = cooling && cd.UntilMs > nowMs
		if cooling {
			out.CoolingAccounts++
		}

		var creditEndsAt int64
		if exhausted {
			// Plugin moment first, then latest spent tokenPlan window; the
			// cooldown table is deliberately not a credit-recovery candidate.
			creditEndsAt = accountRecoveryAtMs(row.ID, probe, nil, nowMs)
			out.ExhaustedAccounts++
			if creditEndsAt > 0 && (out.CreditsRecoverAtMs == 0 || creditEndsAt < out.CreditsRecoverAtMs) {
				out.CreditsRecoverAtMs = creditEndsAt
			}
		}

		var candidates []int64
		if cooling {
			candidates = append(candidates, cd.UntilMs)
		}
		if creditEndsAt > 0 {
			candidates = append(candidates, creditEndsAt)
		}
		if len(candidates) == 0 {
			if exhausted {
				// Exhausted with no known recovery: unusable, but not a
				// recoverable candidate and certainly not usable now.
				continue
			}
			canServeNow = true
			continue
		}
		for _, at := range candidates {
			if !foundRecovery || at < out.RecoversAtMs {
				out.RecoversAtMs = at
				foundRecovery = true
			}
		}
	}
	if canServeNow {
		out.RecoversAtMs = 0
	}
	return out
}
