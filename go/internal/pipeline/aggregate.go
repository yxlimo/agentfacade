package pipeline

// aggregate.go — root-route error classification, platform availability and
// two-level selection helpers (TS lib/router/handle/entry.ts, lib/route/routes.ts,
// lib/route/availability.ts, lib/platform/platform-state.ts).

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/kinds"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// ModelError is a client-facing resolution/routing failure: status, error type,
type ModelError struct {
	Status  int
	Type    string
	Message string
	Hint    string
	// RetryAfterUntilMs, when > 0, is emitted as Retry-After (seconds from
	// now, at least 1) — TS withRetryAfter on cooling / out-of-credits errors.
	RetryAfterUntilMs int64
	UnwrapErr         error
}

func (e *ModelError) Error() string { return e.Message }
func (e *ModelError) Unwrap() error { return e.UnwrapErr }

func unknownModelError(model string) *ModelError {
	return &ModelError{
		Status:    404,
		Type:      "invalid_request_error",
		Message:   fmt.Sprintf("unknown model %q", model),
		Hint:      "根路由只服务面板里发布出来的模型。在面板里配置并保存后生效。",
		UnwrapErr: ErrUnknownModel,
	}
}

// PlatformPolicyReader reads the platform-level account policy table.
type PlatformPolicyReader interface {
	ListPlatformPolicies(ctx context.Context) (map[string]string, error)
}

// CacheReader reads one cache row (quota snapshots for expiry_first).
type CacheReader interface {
	GetCache(ctx context.Context, key string) (store.CacheRow, bool, error)
}

// CooldownLister lists account cooldown rows (platform cooling detection).
type CooldownLister interface {
	ListCooldowns(ctx context.Context) ([]store.CooldownRow, error)
}

func (c *Catalog) policyReader() PlatformPolicyReader {
	if c.Policies != nil {
		return c.Policies
	}
	if p, ok := c.Providers.(PlatformPolicyReader); ok {
		return p
	}
	return nil
}

func (c *Catalog) cacheReader() CacheReader {
	if c.Cache != nil {
		return c.Cache
	}
	if p, ok := c.Providers.(CacheReader); ok {
		return p
	}
	return nil
}

func (c *Catalog) cooldownLister() CooldownLister {
	if p, ok := c.Providers.(CooldownLister); ok {
		return p
	}
	return nil
}

// PlatformPolicyOf reads one platform's account policy (TS provider-policies,
// default single). Unknown policy words are errors, never implicit defaults.
func (c *Catalog) PlatformPolicyOf(ctx context.Context, platform string) (string, error) {
	r := c.policyReader()
	if r == nil {
		return "single", nil
	}
	m, err := r.ListPlatformPolicies(ctx)
	if err != nil {
		return "", fmt.Errorf("pipeline: platform policies: %w", err)
	}
	p := strings.TrimSpace(m[platform])
	if p == "" {
		p = "single"
	}
	switch p {
	case "single", "fallback", "expiry_first":
		return p, nil
	}
	return "", &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("unknown platform policy: %q", p)}
}

// AccountCandidates builds the account-level routing candidates of one
// aggregate target (IDs are account refs, weights are account weights).
func AccountCandidates(targets []Target) []routing.Candidate {
	out := make([]routing.Candidate, 0, len(targets))
	for _, t := range targets {
		id := t.AccountRef
		if id == "" {
			id = t.PluginID + "/" + t.AccountRef
		}
		out = append(out, routing.Candidate{ID: id, Weight: t.Weight, Payload: t})
	}
	return out
}

// SelectPlatformAccounts applies the platform-level account policy
// (single / fallback / expiry_first) to one aggregate target's account
// candidates (TS provider-selection + platform policy). Root strategy only
// orders targets; the account choice always lives here.
func SelectPlatformAccounts(ctx context.Context, c *Catalog, t Target, attempt func(Target) error) error {
	policy, err := c.PlatformPolicyOf(ctx, t.Group)
	if err != nil {
		return err
	}
	var sel routing.Selector
	switch policy {
	case "single":
		sel = routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}
	case "fallback":
		sel = routing.Selector{Order: routing.OrderFallback, Degrade: routing.PlatformAccountOnly, Affinity: routing.AffinityOff}
	case "expiry_first":
		sel = routing.Selector{Order: routing.OrderExpiry, Degrade: routing.PlatformNoBalanceOnly, Affinity: routing.AffinityOff, KeyProvider: c.ExpiryKeyOf, Pinned: c.ExpiryPinnedOf}
	default:
		return &ModelError{Status: 500, Type: "api_error", Message: "unknown platform policy: " + policy}
	}
	_, aerr := routing.Select(AccountCandidates(t.Accounts), sel, func(ac routing.Candidate) (struct{}, error) {
		at, _ := ac.Payload.(Target)
		if at.Label == "" {
			at.Label = t.Label
		}
		if err := attempt(at); err != nil {
			return struct{}{}, TagFailure(err)
		}
		return struct{}{}, nil
	})
	return aerr
}

// LabelEvent rewrites the client-visible model to the published alias
// (TS route.label = published name); upstream already received
// route.model = Target.UpstreamModel (upstream_model).
func LabelEvent(ev ir.Event, label string) ir.Event {
	if label != "" {
		ev.Model = label
	}
	return ev
}

// ApplyLabel is LabelEvent over a slice (non-stream responses).
func ApplyLabel(events []ir.Event, label string) []ir.Event {
	if label == "" {
		return events
	}
	for i := range events {
		events[i].Model = label
	}
	return events
}

// ExpiryKeyOf ranks one account candidate by its earliest expiring balance
// lot (TS orderByBalance: small = expires sooner = picked first). Unknown
// snapshots rank unknown (behind readable ones, never excluded). Only a probe
// whose State is "ok" carries a current balance: blocked/unauthorized rows may
// hold stale lots and must not influence expiry order (M3).
func (c *Catalog) ExpiryKeyOf(cand routing.Candidate) (float64, bool) {
	t, ok := cand.Payload.(Target)
	if !ok || t.AccountRef == "" {
		return 0, false
	}
	cr := c.cacheReader()
	if cr == nil {
		return 0, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	row, found, err := cr.GetCache(ctx, "quota:"+t.AccountRef)
	if err != nil || !found {
		return 0, false
	}
	var probe struct {
		State   string `json:"state"`
		Balance *struct {
			Lots []struct {
				ExpiresAt int64 `json:"expiresAt"`
			} `json:"lots"`
		} `json:"balance"`
	}
	if json.Unmarshal([]byte(row.Data), &probe) != nil || probe.Balance == nil || probe.State != "ok" {
		return 0, false
	}
	earliest := int64(0)
	for _, lot := range probe.Balance.Lots {
		if lot.ExpiresAt > 0 && (earliest == 0 || lot.ExpiresAt < earliest) {
			earliest = lot.ExpiresAt
		}
	}
	if earliest > 0 {
		return float64(earliest), true
	}
	const permanentExpirySentinel = int64(4102444800000) // 2100-01-01 UTC ms
	return float64(permanentExpirySentinel), true
}

// PinLister reads platform_pin rows (TS pins.ts pinned map persisted to
// the platform_pin table). *store.Store satisfies it.
type PinLister interface {
	ListPins(ctx context.Context) (map[string]string, error)
}

func (c *Catalog) pinLister() PinLister {
	if c.Pins != nil {
		return c.Pins
	}
	if p, ok := c.Providers.(PinLister); ok {
		return p
	}
	return nil
}

// PinnedAccountOf returns the platform's pinned account id ("" when none
// or unreadable).
func (c *Catalog) PinnedAccountOf(platform string) string {
	if c == nil || platform == "" {
		return ""
	}
	pl := c.pinLister()
	if pl == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pins, err := pl.ListPins(ctx)
	if err != nil {
		return ""
	}
	return pins[platform]
}

// ExpiryPinnedOf reports whether cand is the pinned account of its
// platform: TS orderByBalance's first tier (pinned first, if still in the
// candidate list).
func (c *Catalog) ExpiryPinnedOf(cand routing.Candidate) bool {
	t, ok := cand.Payload.(Target)
	if !ok {
		return false
	}
	account := t.AccountRef
	if account == "" {
		account = t.AccountID
	}
	platform := t.Group
	if platform == "" {
		platform = t.PlatformID
	}
	if account == "" || platform == "" {
		return false
	}
	return c.PinnedAccountOf(platform) == account
}

// ── platform availability (TS availability.ts / platform-state.ts) ──

const (
	stateReady             = "ready"
	stateNoAccount         = "no_account"
	stateAccountsOff       = "accounts_off"
	stateNoCredential      = "no_credential"
	stateCredentialExpired = "credential_expired"
	stateCredentialUnknown = "credential_unknown"
	stateOutOfCredits      = "out_of_credits"
	stateCooling           = "cooling"
	stateMissingPlatform   = "missing"
)

var stateText = map[string]string{
	stateNoAccount:         "没有账号",
	stateAccountsOff:       "账号都关着",
	stateNoCredential:      "没有可用凭据",
	stateCredentialExpired: "凭据过期了",
	stateCredentialUnknown: "凭据读不出来",
	stateOutOfCredits:      "额度用尽",
	stateCooling:           "账号都在冷却里",
	"queued":               "上游一直在排队",
	stateReady:             "就绪",
}

var stateRemedy = map[string]string{
	stateNoAccount:         "在面板的「平台」页新增一个账号并登录",
	stateAccountsOff:       "在面板的「平台」页启用一个账号",
	stateNoCredential:      "在面板的「平台」页填写 API Key 或登录",
	stateCredentialExpired: "等待自动刷新，或重新登录",
	stateCredentialUnknown: "看日志",
	stateOutOfCredits:      "等额度恢复",
	stateCooling:           "等冷却结束",
	"queued":               "改不了什么，等上游自己放行",
	stateReady:             "",
}

func kindRegistered(kind string) bool {
	// The kind taxonomy is open after the decoupling (the api kind plus
	// manifest entry kinds), so every stored kind word is registered;
	// concrete entry matching happens against loaded manifests instead.
	return true
}

// OverrideLister is the platform_model_override read face used by routing:
// user overrides extend the platform catalog (override-only models included).
type OverrideLister interface {
	ListOverrides(ctx context.Context, platformID string) ([]store.OverrideRow, error)
}

// platformCatalogIDs is the computed platform catalog id list used for
// availability: raw platform row models + override-only/user models +
// aggregate-target declared models. Empty means truly no catalog (503).
func platformCatalogIDs(plat store.PlatformRow, overrides []store.OverrideRow, declared []string) []string {
	out := []string{}
	seen := map[string]bool{}
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		out = append(out, id)
	}
	raw := strings.TrimSpace(plat.Models)
	if raw != "" {
		var obj struct {
			Items []string `json:"items"`
		}
		if err := json.Unmarshal([]byte(raw), &obj); err == nil {
			for _, id := range obj.Items {
				add(id)
			}
		} else {
			var arr []string
			if err := json.Unmarshal([]byte(raw), &arr); err == nil {
				for _, id := range arr {
					add(id)
				}
			}
		}
	}
	for _, o := range overrides {
		add(o.ModelID)
	}
	for _, id := range declared {
		add(id)
	}
	return out
}

// catalogIsEmpty reports whether the platform row has no usable model
// catalogue: an unset Models column (catalogue not fetched yet) and an
// explicit empty list are both "not ready" (TS !info.ids.size →
// catalogueNotReady 503); only a loaded non-empty list is serviceable.
func catalogIsEmpty(raw string) bool {
	return len(platformCatalogIDs(store.PlatformRow{Models: raw}, nil, nil)) == 0
}

type unreachablePlatform struct {
	platform string
	state    string
	untilMs  int64
}

func stampOf(untilMs int64) string {
	if untilMs <= 0 {
		return ""
	}
	return time.UnixMilli(untilMs).UTC().Format(time.RFC3339)
}

func publishedModelUnavailableError(modelID string, unreachable []unreachablePlatform) *ModelError {
	lines := make([]string, 0, len(unreachable))
	for _, u := range unreachable {
		when := ""
		if u.untilMs > 0 {
			when = "，最早 " + stampOf(u.untilMs) + " 恢复"
		}
		lines = append(lines, fmt.Sprintf("  %s：%s（%s）%s —— %s",
			u.platform, stateText[u.state], u.state, when, stateRemedy[u.state]))
	}
	return &ModelError{
		Status:  400,
		Type:    "invalid_request_error",
		Message: fmt.Sprintf("model %q has no usable upstream", modelID),
		Hint:    fmt.Sprintf("这个模型（%s）已发布，但它依赖的上游当前都不可用：\n%s", modelID, strings.Join(lines, "\n")),
	}
}

func catalogueNotReadyError(platforms []string) *ModelError {
	names := strings.Join(platforms, "、")
	return &ModelError{
		Status:  503,
		Type:    "api_error",
		Message: fmt.Sprintf("upstream catalogue not ready (%s)", names),
		Hint:    fmt.Sprintf("上游 %s 的模型目录尚未获取，请稍后重试。", names),
	}
}

func credentialFaultError(platform, state string, status int) *ModelError {
	typ := "api_error"
	if status == 400 {
		typ = "invalid_request_error"
	}
	if state == stateCredentialExpired {
		return &ModelError{
			Status:  status,
			Type:    typ,
			Message: fmt.Sprintf("platform %s has an expired credential", platform),
			Hint:    "这个平台的凭据过期了：等它自动刷新，或者重新登录",
		}
	}
	return &ModelError{
		Status:  status,
		Type:    typ,
		Message: fmt.Sprintf("platform %s has an unreadable credential", platform),
		Hint:    "这个平台的凭据读不出来：看日志",
	}
}

func platformWithoutAccountError(platform, state string) *ModelError {
	switch state {
	case stateNoCredential:
		return &ModelError{
			Status:  400,
			Type:    "invalid_request_error",
			Message: fmt.Sprintf("platform %s has no usable credential", platform),
			Hint:    "这个平台的账号都还没有可用凭据。在面板的「平台」页填 API Key 或者登录。",
		}
	case stateNoAccount:
		return &ModelError{
			Status:  400,
			Type:    "invalid_request_error",
			Message: fmt.Sprintf("platform %s has no account", platform),
			Hint:    "这个平台还没有账号。在面板的「平台」页给它加一个账号并登录。",
		}
	default: // accounts_off
		return &ModelError{
			Status:  400,
			Type:    "invalid_request_error",
			Message: fmt.Sprintf("platform %s has no account turned on", platform),
			Hint:    "这个平台的账号都关着。在面板的「平台」页打开一个账号。",
		}
	}
}

func platformStateError(platform, state string, untilMs int64) *ModelError {
	switch state {
	case stateOutOfCredits, stateCooling:
		return platformUnavailableError(platform, state, untilMs)
	case stateCredentialExpired:
		return credentialFaultError(platform, stateCredentialExpired, 400)
	case stateCredentialUnknown:
		return credentialFaultError(platform, stateCredentialUnknown, 503)
	case stateNoCredential, stateNoAccount, stateAccountsOff:
		return platformWithoutAccountError(platform, state)
	default:
		return &ModelError{Status: 503, Type: "api_error", Message: fmt.Sprintf("upstream %s is unavailable", platform)}
	}
}

func coolingMinutesUntil(untilMs int64) int64 {
	minutes := (untilMs - nowMs() + 59999) / 60000
	if minutes < 1 {
		minutes = 1
	}
	return minutes
}

// coolingError is TS coolingError: single-account cooling (all=false) says
// which account and that single will not switch; all=true is every account
// cooling. Retry-After carries untilMs.
func coolingError(accountID string, untilMs int64, all bool) *ModelError {
	when := stampOf(untilMs)
	me := &ModelError{Status: 503, Type: "api_error"}
	if all {
		me.Message = "every upstream account is cooling down"
		me.Hint = fmt.Sprintf("网关侧所有账号都处于冷却中，最早 %s 恢复（约 %d 分钟后）。到点自动重试。", when, coolingMinutesUntil(untilMs))
	} else {
		me.Message = "upstream account is cooling down"
		me.Hint = fmt.Sprintf("网关侧的账号 %s 处于冷却中，%s 恢复（约 %d 分钟后）。到点自动重试；如需其他账号接手，请把上游的生效策略改成「降级」。", accountID, when, coolingMinutesUntil(untilMs))
	}
	if untilMs > 0 {
		me.RetryAfterUntilMs = untilMs
	}
	return me
}

// spentError is TS spentError: every account out of credits (402 +
// usage_limit_error, Retry-After when recovery is known; null = no time).
func spentError(untilMs int64) *ModelError {
	me := &ModelError{Status: 402, Type: "usage_limit_error", Message: "every upstream account is out of credits"}
	if untilMs > 0 {
		me.Hint = fmt.Sprintf("网关侧所有账号的额度都已用尽，最早 %s 恢复（约 %d 分钟后）。到点自动重试；如需立即恢复，只能为该上游充值。", stampOf(untilMs), coolingMinutesUntil(untilMs))
		me.RetryAfterUntilMs = untilMs
	} else {
		me.Hint = "网关侧所有账号的额度都已用尽。额度恢复之前无法处理这个请求；可以充值或等待额度恢复。"
	}
	return me
}

// accountSpentError is TS accountSpentError: the single chosen account is out
// of credits (402, single will not switch to another account).
func accountSpentError(platform, accountID string, untilMs int64) *ModelError {
	reason := "能做的就是充值或者等额度；这个上游的生效策略是「单一」，不会换到别的账号。"
	me := &ModelError{Status: 402, Type: "usage_limit_error", Message: "upstream account is out of credits"}
	if untilMs > 0 {
		me.Hint = fmt.Sprintf("上游 %s 的账号 %s 的额度用尽了，最早 %s 恢复（约 %d 分钟后）。%s", platform, accountID, stampOf(untilMs), coolingMinutesUntil(untilMs), reason)
		me.RetryAfterUntilMs = untilMs
	} else {
		me.Hint = fmt.Sprintf("上游 %s 的账号 %s 的额度用尽了。%s", platform, accountID, reason)
	}
	return me
}

func platformUnavailableError(platform, state string, untilMs int64) *ModelError {
	if state == stateOutOfCredits {
		when := ""
		if untilMs > 0 {
			when = "，" + stampOf(untilMs) + " 恢复"
		}
		me := &ModelError{
			Status:  402,
			Type:    "usage_limit_error",
			Message: fmt.Sprintf("upstream %s is out of credits", platform),
			Hint:    fmt.Sprintf("上游 %s 的额度用尽%s。额度恢复之前无法处理这个请求；可以充值或等待额度恢复。", platform, when),
		}
		if untilMs > 0 {
			me.RetryAfterUntilMs = untilMs
		}
		return me
	}
	when := ""
	if untilMs > 0 {
		when = "，" + stampOf(untilMs) + " 再试"
	}
	me := &ModelError{
		Status:  503,
		Type:    "api_error",
		Message: fmt.Sprintf("upstream %s is cooling down", platform),
		Hint:    fmt.Sprintf("上游 %s 的账号处于冷却%s。到点自动重试。", platform, when),
	}
	if untilMs > 0 {
		me.RetryAfterUntilMs = untilMs
	}
	return me
}

// gatewayInternalError is a gateway fault (store read failure, ...): status
// 500 with the cause logged but never echoed to the client.
func gatewayInternalError(cause error) *ModelError {
	if cause != nil {
		slog.Error("pipeline: gateway internal error", "error", cause.Error())
	}
	return &ModelError{Status: 500, Type: "api_error", Message: "internal gateway error", UnwrapErr: cause}
}

// nowMs is the wall clock used for cooldown comparisons.
func nowMs() int64 { return time.Now().UnixMilli() }
