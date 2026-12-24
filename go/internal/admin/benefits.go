package admin

// benefits.go — the quota/benefit read face of AdminService (收尾单):
// GetBalance / GetBenefitStatus / RunBenefitNow.
//
// Semantics follow the TS faces:
//   - lib/admin/service/balance.ts — balanceScope (platform id → all
//     its accounts; account id → that one; blank → all), numeric rows
//     first, conclusion-only rows after (missing / unauthorized /
//     rate_limited / unknown still answered, never a bare zero row).
//   - lib/admin/service/quota-view.ts quotaMessage — the wire shape;
//     lib/platform/quota-state.ts quotaConclusionOf — state +
//     recoverAt + message from the health snapshot probe.
//   - lib/admin/service/benefits.ts — getBenefitStatus (only accounts
//     whose kind registers benefits; never-asked reads UNKNOWN),
//     runBenefitNow (runs once, flattens reports).
//   - lib/runtime/benefits.ts — platformHasBenefits (kind.benefits),
//     benefitUpstreams (enabled + hasBenefits, BENEFITS_DISABLED off).
//
// The Go health snapshot lives in the cache table's quota:<accountId> rows
// the quota sweeper writes (quota_refresh.go: quotaProbe probes, GetBalance's
// refresh trigger, main.go's periodic sweeper). Benefit outcomes live in this
// process's lastRun (TS keeps the same in-memory shape). Reads never probe an
// upstream (派单纪律 for the benefit/usage faces) — except RunBenefitNow, whose
// whole job is to run the check-in once through the plugin benefits hook
// (TS runOnce), which is exactly what TS does on this RPC.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// benefitsStore is the store face these RPCs forward to.
type benefitsStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
	SetCache(ctx context.Context, id, data string) error
	ListCacheByPrefix(ctx context.Context, prefix string) ([]store.CacheRow, error)
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	Cooldowns(ctx context.Context) (map[string]store.CooldownRow, error)
}

func (s *service) benefitsStoreOf() benefitsStore {
	st, ok := s.deps.Providers.(benefitsStore)
	if !ok {
		return nil
	}
	return st
}

// kindWordOfRow resolves the kind word from the row or its owning plugin
// manifest (no hardcoded preset table).
func (s *service) kindWordOfRow(row store.ProviderRow) string {
	return s.kindOfMergedRow(row.Platform, row.Kind)
}

// platformHasBenefits asks the resolved plugin's capabilities rather than a
// static kind map: any plugin exporting benefits participates.
func (s *service) platformHasBenefits(row store.ProviderRow) bool {
	if s.deps.Plugins == nil {
		return false
	}
	id := resolvePluginID(s.deps.Plugins, row, s.kindWordOfRow(row))
	if id == "" {
		return false
	}
	for _, c := range s.deps.Plugins.CapabilitiesOf(id) {
		if string(c) == "benefits" {
			return true
		}
	}
	return false
}

// ── benefit lastRun (in-memory, TS benefits.lastRun) ──

type benefitOutcome struct {
	Upstream          string   `json:"upstream"`
	Ok                bool     `json:"ok"`
	Credits           int32    `json:"credits"`
	Report            []string `json:"report"`
	At                string   `json:"at"`
	SignedIn          bool     `json:"signedIn"`
	NoDailyCheckin    bool     `json:"noDailyCheckin"`
	StatusUnavailable bool     `json:"statusUnavailable"`
}

var benefitLastRun = struct {
	mu       sync.Mutex
	outcomes []benefitOutcome
}{}

func setBenefitOutcomes(outcomes []benefitOutcome) {
	benefitLastRun.mu.Lock()
	defer benefitLastRun.mu.Unlock()
	benefitLastRun.outcomes = outcomes
}

func getBenefitOutcomes() []benefitOutcome {
	benefitLastRun.mu.Lock()
	defer benefitLastRun.mu.Unlock()
	return append([]benefitOutcome(nil), benefitLastRun.outcomes...)
}

// GetBenefitStatus reports the last run's outcomes per
// benefits-bearing account (TS getBenefitStatus).
func (s *service) GetBenefitStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetBenefitStatusRequest],
) (*connect.Response[adminv1.GetBenefitStatusResponse], error) {
	st := s.benefitsStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.GetBenefitStatusResponse{Benefits: []*adminv1.BenefitStatus{}}), nil
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	outcomes := getBenefitOutcomes()
	byUpstream := map[string]benefitOutcome{}
	for _, o := range outcomes {
		byUpstream[o.Upstream] = o
	}
	out := &adminv1.GetBenefitStatusResponse{Benefits: []*adminv1.BenefitStatus{}}
	for _, row := range rows {
		if !s.platformHasBenefits(row) {
			continue
		}
		outcome, ok := byUpstream[row.ID]
		if !ok {
			out.Benefits = append(out.Benefits, &adminv1.BenefitStatus{
				UpstreamId: row.Platform, AccountId: row.ID,
				Summary: "今日签到状态未知", Lines: []string{},
				CheckedAt: 0, Credits: 0, Ok: false,
				CheckinState: adminv1.CheckinState_CHECKIN_STATE_UNKNOWN,
			})
			continue
		}
		summary := benefitSummaryOf(outcome)
		state := benefitCheckinStateOf(outcome)
		var checkedAt int64
		if t, err := time.Parse(time.RFC3339, outcome.At); err == nil {
			checkedAt = t.UnixMilli()
		}
		out.Benefits = append(out.Benefits, &adminv1.BenefitStatus{
			UpstreamId: row.Platform, AccountId: row.ID,
			Summary: summary, Lines: append([]string(nil), outcome.Report...),
			CheckedAt: checkedAt, Credits: outcome.Credits, Ok: outcome.Ok,
			CheckinState: state,
		})
	}
	return connect.NewResponse(out), nil
}

// benefitSummaryOf is TS's six-answer summary (service/benefits.ts).
func benefitSummaryOf(o benefitOutcome) string {
	switch {
	case !o.Ok:
		return "签到未成功"
	case o.StatusUnavailable:
		return "今日签到状态未知"
	case o.NoDailyCheckin:
		return "今日无签到"
	case o.SignedIn && o.Credits > 0:
		return fmt.Sprintf("今日已签到 +%d", o.Credits)
	case o.SignedIn:
		return "今日已签到"
	default:
		return "今日尚未签到"
	}
}

func benefitCheckinStateOf(o benefitOutcome) adminv1.CheckinState {
	switch {
	case !o.Ok, o.StatusUnavailable:
		return adminv1.CheckinState_CHECKIN_STATE_UNKNOWN
	case o.NoDailyCheckin:
		return adminv1.CheckinState_CHECKIN_STATE_NOT_SIGNED
	case o.SignedIn:
		return adminv1.CheckinState_CHECKIN_STATE_SIGNED
	default:
		return adminv1.CheckinState_CHECKIN_STATE_NOT_SIGNED
	}
}

// RunBenefitNow runs one check-in round now (TS runOnce): every
// enabled benefits-bearing account through its plugin benefits hook.
// BENEFITS_DISABLED short-circuits to an empty round (TS
// benefitUpstreams returns []), which answers ok=false with no lines
// — TS answers ok = len>0 && every ok, so an empty round is false.
func (s *service) RunBenefitNow(
	ctx context.Context,
	req *connect.Request[adminv1.RunBenefitNowRequest],
) (*connect.Response[adminv1.RunBenefitNowResponse], error) {
	st := s.benefitsStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.RunBenefitNowResponse{Ok: false, Lines: []string{}}), nil
	}
	if err := s.runBenefitsRound(ctx); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	outcomes := getBenefitOutcomes()
	ok := len(outcomes) > 0
	for _, o := range outcomes {
		if !o.Ok {
			ok = false
		}
	}
	lines := []string{}
	for _, o := range outcomes {
		lines = append(lines, fmt.Sprintf("[%s] %s", o.Upstream, strings.Join(o.Report, "；")))
	}
	return connect.NewResponse(&adminv1.RunBenefitNowResponse{Ok: ok, Lines: lines}), nil
}

func (s *service) runOneBenefit(ctx context.Context, row store.ProviderRow) benefitOutcome {
	loadErr := benefitOutcome{
		Upstream: row.ID, Ok: false, Credits: 0,
		Report: []string{"未找到登录态"}, At: time.Now().UTC().Format(time.RFC3339),
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	pluginID := resolvePluginID(s.deps.Plugins, row, s.kindWordOfRow(row))
	if !ok || caller == nil || pluginID == "" {
		return loadErr
	}
	raw, err := caller.CallForAccount(s.callCtxForRow(ctx, row), pluginID, row.ID, "benefits", map[string]any{
		"accountId": row.ID, "id": row.ID,
	})
	if err != nil {
		return benefitOutcome{
			Upstream: row.ID, Ok: false, Credits: 0,
			Report: []string{scrubCredentialText(err.Error(), nil)}, At: time.Now().UTC().Format(time.RFC3339),
		}
	}
	var o benefitOutcome
	if err := json.Unmarshal(raw, &o); err != nil {
		return loadErr
	}
	if o.Upstream == "" {
		o.Upstream = row.ID
	}
	if o.At == "" {
		o.At = time.Now().UTC().Format(time.RFC3339)
	}
	return o
}

// runBenefitsRound is the shared check-in round behind RunBenefitNow
// and the periodic benefits step (TS runOnce): every enabled
// benefits-bearing account through its plugin benefits hook, outcomes
// recorded into lastRun. BENEFITS_DISABLED (env > DB > fallback via
// resolveSetting) short-circuits to an empty round; a plugin switched off
// through PLUGIN_CHECKIN:<id> contributes no accounts while other benefits
// plugins keep running. Returns an error
// only when the provider list cannot be read — per-account failures
// ride the outcomes (TS runBenefits per-account catch).
func (s *service) runBenefitsRound(ctx context.Context) error {
	st := s.benefitsStoreOf()
	if st == nil {
		return nil
	}
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_DISABLED"], configOverridesOf(ctx, st)); raw != "" {
		if b, ok := parseBoolValue(raw); ok && b {
			setBenefitOutcomes(nil)
			return nil
		}
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return err
	}
	outcomes := []benefitOutcome{}
	for _, row := range rows {
		if !row.Enabled || !s.platformHasBenefits(row) {
			continue
		}
		// 每个插件自己的签到开关（PLUGIN_CHECKIN:<id>，缺省 true）：关闭
		// 的插件名下账号不跑 benefits 钩子，别的 benefits 插件照跑。
		if pluginID := resolvePluginID(s.deps.Plugins, row, s.kindWordOfRow(row)); pluginID != "" &&
			!pluginCheckinEnabledOf(ctx, st, pluginID) {
			continue
		}
		outcomes = append(outcomes, s.runOneBenefit(ctx, row))
	}
	setBenefitOutcomes(outcomes)
	return nil
}

// ── GetBalance (read snapshot only) ──

// quotaProbeRow is the stored probe shape (TS QuotaProbe /
// QuotaView at the cache seam): numbers when the probe answered,
// state/message when it concluded without numbers.
type quotaProbeRow struct {
	Balance     *balanceSummaryJSON `json:"balance"`
	TokenPlan   *tokenPlanJSON      `json:"tokenPlan"`
	State       string              `json:"state"`
	RecoverAtMs int64               `json:"recoverAtMs"`
	Message     string              `json:"message"`
}

type balanceSummaryJSON struct {
	Available    float64          `json:"available"`
	Total        float64          `json:"total"`
	Used         float64          `json:"used"`
	Unit         string           `json:"unit"`
	Lots         []balanceLotJSON `json:"lots"`
	NextExpiryAt int64            `json:"nextExpiryAt"`
	Note         string           `json:"note"`
}

type balanceLotJSON struct {
	ID          string  `json:"id"`
	SourceLabel string  `json:"sourceLabel"`
	Remaining   float64 `json:"remaining"`
	ExpiresAt   int64   `json:"expiresAt"`
	Status      string  `json:"status"`
}
type tokenPlanJSON struct {
	Windows []tokenPlanWindowJSON `json:"windows"`
}

type tokenPlanWindowJSON struct {
	Label            string `json:"label"`
	Kind             string `json:"kind"`
	RemainingPercent int32  `json:"remainingPercent"`
	ResetsAt         int64  `json:"resetsAt"`
}

// balanceScopeOf is TS balanceScope: platform id → its accounts;
// account id → that one; blank → all.
func balanceScopeOf(st benefitsStore, rows []store.ProviderRow, wanted string) []store.ProviderRow {
	if wanted == "" {
		return rows
	}
	isPlatform := false
	for _, r := range rows {
		if r.Platform == wanted {
			isPlatform = true
			break
		}
	}
	if isPlatform {
		out := []store.ProviderRow{}
		for _, r := range rows {
			if r.Platform == wanted {
				out = append(out, r)
			}
		}
		return out
	}
	out := []store.ProviderRow{}
	for _, r := range rows {
		if r.ID == wanted {
			out = append(out, r)
		}
	}
	return out
}

// quotaCacheReader is the only store face quotaProbeOf needs; both
// benefitsStore and periodicStore satisfy it.
type quotaCacheReader interface {
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
}

func quotaProbeOf(ctx context.Context, st quotaCacheReader, accountID string) *quotaProbeRow {
	rec, found, err := st.GetCache(ctx, "quota:"+accountID)
	if err != nil || !found {
		return nil
	}
	var p quotaProbeRow
	if err := json.Unmarshal([]byte(rec.Data), &p); err != nil {
		return nil
	}
	return &p
}

// quotaMessageOf is TS quotaMessage (quota-view.ts): the stored probe row to
// the wire shape. RecoverAtMs goes through accountRecoveryAtMs (design §3.3):
// the plugin's own moment first, then the exhausted-window estimate, then the
// cooldown table — one number for the panel cell and the routing text.
func quotaMessageOf(row store.ProviderRow, probe *quotaProbeRow, cooldowns map[string]store.CooldownRow, nowMs int64) *adminv1.UpstreamQuota {
	out := &adminv1.UpstreamQuota{
		UpstreamId: row.Platform, AccountId: row.ID, AccountName: row.Alias,
	}
	if probe == nil {
		return out
	}
	out.QuotaState = probe.State
	out.RecoverAtMs = accountRecoveryAtMs(row.ID, probe, cooldowns, nowMs)
	out.Message = probe.Message
	if probe.Balance != nil {
		b := &adminv1.BalanceSummary{
			Available: probe.Balance.Available, Total: probe.Balance.Total, Used: probe.Balance.Used,
			Unit: probe.Balance.Unit, NextExpiryAt: probe.Balance.NextExpiryAt,
			Note: probe.Balance.Note,
		}
		for _, lot := range probe.Balance.Lots {
			b.Lots = append(b.Lots, &adminv1.BalanceLot{
				Id: lot.ID, SourceLabel: lot.SourceLabel,
				Remaining: lot.Remaining, ExpiresAt: lot.ExpiresAt, Status: lot.Status,
			})
		}
		out.Balance = b
	}
	if probe.TokenPlan != nil {
		tp := &adminv1.TokenPlan{}
		for _, w := range probe.TokenPlan.Windows {
			tp.Windows = append(tp.Windows, &adminv1.TokenPlanWindow{
				Label: w.Label, Kind: w.Kind,
				RemainingPercent: w.RemainingPercent, ResetsAt: w.ResetsAt,
			})
		}
		out.TokenPlan = tp
	}
	return out
}

// accountRecoveryAtMs is TS accountRecoveryAtMs (platform-state/state.ts):
// the three-level recovery moment for one account's quota probe, current time
// nowMs passed in (TS: now = Date.now()):
//
//  1. the plugin's own recoverAt (only >0 and >now — a past or missing
//     moment is not a recovery time);
//  2. the exhausted windows' resetsAt (remainingPercent==0 windows, the
//     latest resetsAt > now — TS exhaustedPlanWindowEndsAt: a window with room
//     left has an expiry boundary, not a recovery time);
//  3. the cooldown table's untilMs (cooldown end is when the account really
//     works again, > now);
//  4. none of the three: 0 (unknown — never fabricate a duration).
func accountRecoveryAtMs(accountID string, probe *quotaProbeRow, cooldowns map[string]store.CooldownRow, nowMs int64) int64 {
	if probe != nil && probe.RecoverAtMs > 0 && probe.RecoverAtMs > nowMs {
		return probe.RecoverAtMs
	}
	var windowEnd int64
	if probe != nil && probe.TokenPlan != nil {
		for _, w := range probe.TokenPlan.Windows {
			if w.RemainingPercent <= 0 && w.ResetsAt > nowMs && w.ResetsAt > windowEnd {
				windowEnd = w.ResetsAt
			}
		}
	}
	if windowEnd > 0 {
		return windowEnd
	}
	if cooldowns != nil {
		if cd, ok := cooldowns[accountID]; ok && cd.UntilMs > nowMs {
			return cd.UntilMs
		}
	}
	return 0
}

// quotaExhausted is design §3.3's generic out-of-credits judgement over one
// account's quota probe (the Go landing of TS's per-kind outOfCredits):
//
//   - state ∈ {no_quota, blocked} → exhausted (the plugin concluded it);
//   - tokenPlan present AND balance not positive (available <= 0 or nil) AND
//     any window remainingPercent <= 0 → exhausted (a token-plan window is a
//     hard gate: once one is spent the account cannot serve until it resets);
//   - balance present AND available <= 0 → exhausted (workbuddy/zcode empty
//     buckets, tokenrhythm wallet drained);
//   - everything else (including unknown/missing — "don't know" is not
//     "exhausted") → not exhausted.
func quotaExhausted(probe *quotaProbeRow) bool {
	if probe == nil {
		return false
	}
	switch probe.State {
	case "no_quota", "blocked":
		return true
	}
	if probe.TokenPlan != nil {
		balancePositive := probe.Balance != nil && probe.Balance.Available > 0
		anyWindowEmpty := false
		for _, w := range probe.TokenPlan.Windows {
			if w.RemainingPercent <= 0 {
				anyWindowEmpty = true
				break
			}
		}
		if !balancePositive && anyWindowEmpty {
			return true
		}
	}
	if probe.Balance != nil && probe.Balance.Available <= 0 {
		return true
	}
	return false
}

// quotaConclusionOf is TS quotaConclusionOf reduced to stored facts:
// a stored probe answers its state; without one, the store-computable
// conclusions are missing-credential (no inference slot) only. Other
// states (blocked/unauthorized/rate_limited/unknown) arrive through
// the probe row the snapshot sweeper writes — without it, this row
// reports no quota cell at all (TS: 没结论才不报).
func (s *service) quotaConclusionOf(ctx context.Context, st benefitsStore, row store.ProviderRow, probe *quotaProbeRow) *adminv1.UpstreamQuota {
	cooldowns, _ := st.Cooldowns(ctx)
	if probe != nil && (probe.Balance != nil || probe.TokenPlan != nil) {
		return quotaMessageOf(row, probe, cooldowns, time.Now().UnixMilli())
	}
	// No numbers: answer a conclusion row when one is computable.
	if probe != nil {
		return quotaMessageOf(row, probe, cooldowns, time.Now().UnixMilli())
	}
	// No numbers: answer a conclusion row when one is computable.
	if !s.accountHasInferenceCredential(ctx, row.ID) {
		// 没填凭据：六种结论里的一种，面板照状态说话。
		return &adminv1.UpstreamQuota{
			UpstreamId: row.Platform, AccountId: row.ID, AccountName: row.Alias,
			QuotaState: "missing", Message: "还没有保存凭据，先填凭据再查额度",
		}
	}
	return nil
}

// accountQuotaView reads one account's stored quota snapshot in the shape
// Account.quota and Upstream.accounts[] carry (TS listAccounts quota join):
// a stored probe always answers; without one, only the store-computable
// missing-credential conclusion is reported.
func (s *service) accountQuotaView(ctx context.Context, st benefitsStore, row store.ProviderRow) *adminv1.UpstreamQuota {
	probe := quotaProbeOf(ctx, st, row.ID)
	if probe == nil {
		return s.quotaConclusionOf(ctx, st, row, nil)
	}
	cooldowns, _ := st.Cooldowns(ctx)
	return quotaMessageOf(row, probe, cooldowns, time.Now().UnixMilli())
}

// GetBalance answers stored quota snapshots (TS getBalance): numeric rows
// first, conclusion-only rows after, scoped by upstreamId (platform id or
// account id). The refresh half of TS getBalance runs before the read:
// wanted non-empty refreshes just that scope, blank refreshes everything;
// force or a round older than FRESH_MIN_MS triggers it (TS
// freshHealthSnapshot / freshPlatformSnapshot), otherwise the snapshot
// is read as-is. The round is awaited (quota_refresh.go).
func (s *service) GetBalance(
	ctx context.Context,
	req *connect.Request[adminv1.GetBalanceRequest],
) (*connect.Response[adminv1.GetBalanceResponse], error) {
	st := s.benefitsStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.GetBalanceResponse{Quotas: []*adminv1.UpstreamQuota{}}), nil
	}
	all, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	wanted := strings.TrimSpace(req.Msg.GetUpstreamId())
	rows := balanceScopeOf(st, all, wanted)
	// Refresh half of TS getBalance (quota_refresh.go): awaited, so the
	// read below sees what this round just wrote.
	s.maybeRefreshQuotas(ctx, st, all, wanted, req.Msg.GetForce())
	quotas := []*adminv1.UpstreamQuota{}
	withNumbers := map[string]bool{}
	for _, row := range rows {
		probe := quotaProbeOf(ctx, st, row.ID)
		if probe != nil && (probe.Balance != nil || probe.TokenPlan != nil) {
			cooldowns, _ := st.Cooldowns(ctx)
			quotas = append(quotas, quotaMessageOf(row, probe, cooldowns, time.Now().UnixMilli()))
			withNumbers[row.ID] = true
		}
	}
	for _, row := range rows {
		if withNumbers[row.ID] {
			continue
		}
		probe := quotaProbeOf(ctx, st, row.ID)
		if answer := s.quotaConclusionOf(ctx, st, row, probe); answer != nil {
			quotas = append(quotas, answer)
		}
	}
	if quotas == nil {
		quotas = []*adminv1.UpstreamQuota{}
	}
	return connect.NewResponse(&adminv1.GetBalanceResponse{Quotas: quotas}), nil
}

// scrubCredentialText is defined in accounts.go; referenced here for
// the plugin error path (kept as a compile-time anchor).
var _ = errors.New
