package admin

// periodic.go — periodic 五步定时面（补齐单）：TS lib/runtime/periodic.ts
// 的 Go 面。quota sweeper（quota_refresh.go 的 StartQuotaSweeper）已迁
// snapshot 步；本文件补其余四步的触发面，并把五步装进同一条 60s tick
// 的 due/done 账本里（TS lastStep / STEP_INTERVAL_MS 同构）:
//
//	1. refresh  令牌快到期就换：每 tick 检查每个带 refresh 能力的登录态，
//	             临期（各 kind 的 REFRESH_BUFFER_MS）就调插件 refreshSession
//	             钩子换一次。请求路径的被动刷新不在本面（TS 纪律：只有
//	             定时器换，请求只会在真过期时报错）。
//	2. benefits 今天没签到就签到：BENEFITS_INTERVAL_MS 节奏调 benefits
//	             runOnce 等价面（runBenefitsRound，RunBenefitNow 共用同一份
//	             实现）。平台侧幂等（问两次答已领）。
//	3. claim    各平台自己的定时活：TS 的 PlatformPeriodicJob 在 Go 插件面
//	             是模块导出的 jobs 数组（plugins/zcode/index.js 的
//	             jobs[{id:"claim", intervalMs, run(accountRef)}]，间隔
//	             ZCODE_CLAIM_INTERVAL_MS=30min）。host 逐账号调 jobs.run。
//	4. scan     余额该扫就扫；扫完按策略把 expiry_first 平台的账号钉住
//	             （pins.ts pinNextAccount：balance-order 序的第一个）。
//	             未到扫描节奏的 tick 只补「还没钉住」的平台（策略刚改成
//	             expiry_first 时下一 tick 就得能用上）。
//	5. cooldown 过期冷却行清掉（5min 步），只让表干净，判定本身惰性。
//
// snapshot 步（第 5 步读状态）留在 StartQuotaSweeper——行为已交付，本单
// 不动它；本 runner 的 tick 不调 RefreshAllQuotas。
//
// 每步独立 due/done：一步失败只记结构化日志（noteFailure 同文案去重），
// 不带走其余步；整轮 single-flight（令牌是一次性的，两轮同时换同一个
// 会话会被平台当成重放）。PERIODIC_ENABLED 关时整轮什么都不做（装配点
// 在 main.go 启动时读一次，同 TS periodicEnabled）。
//
// 形状差异（有意偏离 TS，仅落盘）：TS 的钉住状态是进程内 Map（pins.ts），
// Go 落 platform_pin 表（store.SetPin/GetPin）——派单要求落盘，重启后
// routing 仍能读到上次的钉。balanceOrderOf 仍按 TS orderByBalance 的
// 三段序（pinned 第一、会过期的按到期时刻、无到期时间的保持调用方序）。
//
// 缺口（如实列明，不在本单发明）：
//   - minimax 插件没有 refreshSession 导出（只有 credential.refresh 的
//     只读状态面），其账号的临期检查只打日志、不换令牌（代码内
//     refreshGapNotes 登记缺口面）。qoder/workbuddy 有 refreshSession
//     导出（plugins/*/index.js），直接接。
//   - zcode 插件的 jobs.run 已接；其余平台没有 jobs 导出就贡献零个
//     活（TS 纪律：没有的平台不贡献）。

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/store"
)

// periodicTickInterval is TS periodic.ts INTERVAL_MS: the timer wakes
// once a minute and does whatever is due.
const periodicTickInterval = 60 * time.Second

// Step intervals (TS STEP_INTERVAL_MS + per-kind constants).
const (
	// benefitsStepInterval is TS BENEFITS_INTERVAL_MS default
	// (benefits.ts configNumber("BENEFITS_INTERVAL_MS", 60*60*1000)).
	benefitsStepInterval = time.Hour
	// scanStepInterval / cooldownStepInterval are TS 5*60_000.
	scanStepInterval     = 5 * time.Minute
	cooldownStepInterval = 5 * time.Minute
	// claimStepInterval is TS ZCODE_CLAIM_INTERVAL_MS default
	// (auto-claim.ts configNumber("ZCODE_CLAIM_INTERVAL_MS", 30*60_000)).
	claimStepInterval = 30 * time.Minute
)

// refreshBufferByKind is each kind's REFRESH_BUFFER_MS (TS:
//
//	minimax   oauth/endpoints.ts  configNumber("MINIMAX_REFRESH_BUFFER_MS", 5*60*1000)
//	qoder     auth/endpoints.ts   configNumber("QODER_REFRESH_BUFFER_MS", 24h)
//	workbuddy auth/shared.ts      configNumber("WORKBUDDY_REFRESH_BUFFER_MS", 24h)
//
// no session within the buffer of expiry is due for a proactive swap).
// envOverride: MINIMAX_REFRESH_BUFFER_MS / QODER_REFRESH_BUFFER_MS /
// WORKBUDDY_REFRESH_BUFFER_MS (ms) win when set, TS configNumber order.
var refreshBufferByKind = map[string]struct {
	def     time.Duration
	envKeys []string
}{
	"minimax":   {def: 5 * time.Minute, envKeys: []string{"MINIMAX_REFRESH_BUFFER_MS"}},
	"qoder":     {def: 24 * time.Hour, envKeys: []string{"QODER_REFRESH_BUFFER_MS"}},
	"workbuddy": {def: 24 * time.Hour, envKeys: []string{"WORKBUDDY_REFRESH_BUFFER_MS"}},
}

// refreshBufferOf resolves one kind's buffer: env > default.
func refreshBufferOf(kind string) (time.Duration, bool) {
	k := strings.ToLower(strings.TrimSpace(kind))
	family := ""
	switch {
	case k == "minimax":
		family = "minimax"
	case k == "qoder" || strings.HasPrefix(k, "qoder-"):
		family = "qoder"
	case k == "workbuddy" || strings.HasPrefix(k, "workbuddy-"):
		family = "workbuddy"
	default:
		return 0, false
	}
	entry := refreshBufferByKind[family]
	for _, key := range entry.envKeys {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
				return time.Duration(n) * time.Millisecond, true
			}
		}
	}
	return entry.def, true
}

// periodicStore is the store face the periodic steps forward to. The
// concrete *store.Store satisfies it; tests seed through the same
// concrete API.
type periodicStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
	SetSecret(ctx context.Context, id, kind, data string) error
	GetCache(ctx context.Context, id string) (store.CacheRow, bool, error)
	SetPlatformPolicy(ctx context.Context, platform, policy string) error
	GetPlatformPolicy(ctx context.Context, platform string) (string, error)
	SetPin(ctx context.Context, platform, accountID string) error
	GetPin(ctx context.Context, platform string) (string, bool, error)
	DeletePin(ctx context.Context, platform string) error
	SweepExpiredCooldowns(ctx context.Context, nowMs int64) (int, error)
	Cooldowns(ctx context.Context) (map[string]store.CooldownRow, error)
}

func (s *service) periodicStoreOf() periodicStore {
	st, ok := s.deps.Providers.(periodicStore)
	if !ok {
		return nil
	}
	return st
}

// periodicOptions carries the step intervals. Zero fields take the TS
// defaults (benefits 1h / claim 30min / scan 5min / cooldown 5min).
// Tests pass small intervals to exercise due/done without waiting.
// PeriodicOptions is the exported assembly shape StartPeriodic takes
// (main.go only sets the cadence overrides; zero fields take the TS
// defaults inside newPeriodicRunner).
type PeriodicOptions struct {
	BenefitsInterval time.Duration
	ClaimInterval    time.Duration
	ScanInterval     time.Duration
	CooldownInterval time.Duration
}

func (o PeriodicOptions) toInternal() periodicOptions {
	return periodicOptions{
		benefitsInterval: o.BenefitsInterval,
		claimInterval:    o.ClaimInterval,
		scanInterval:     o.ScanInterval,
		cooldownInterval: o.CooldownInterval,
	}
}

type periodicOptions struct {
	benefitsInterval time.Duration
	claimInterval    time.Duration
	scanInterval     time.Duration
	cooldownInterval time.Duration
}

func (o periodicOptions) withDefaults() periodicOptions {
	if o.benefitsInterval <= 0 {
		o.benefitsInterval = benefitsStepInterval
	}
	if o.claimInterval <= 0 {
		o.claimInterval = claimStepInterval
	}
	if o.scanInterval <= 0 {
		o.scanInterval = scanStepInterval
	}
	if o.cooldownInterval <= 0 {
		o.cooldownInterval = cooldownStepInterval
	}
	return o
}

// periodicRunner is TS periodic.ts's bookkeeping (lastStep /
// lastFailure / running) over the service's faces.
type periodicRunner struct {
	svc  *service
	opts periodicOptions

	mu       sync.Mutex
	lastStep map[string]time.Time
	failures map[string]string
	running  bool
}

func newPeriodicRunner(svc *service, opts periodicOptions) *periodicRunner {
	return &periodicRunner{
		svc:      svc,
		opts:     opts.withDefaults(),
		lastStep: map[string]time.Time{},
		failures: map[string]string{},
	}
}

// due mirrors TS due(step, intervalMs): never ran, or the interval has
// elapsed since the last done.
func (p *periodicRunner) due(step string, interval time.Duration) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	last, ok := p.lastStep[step]
	if !ok {
		return true
	}
	return time.Since(last) >= interval
}

func (p *periodicRunner) done(step string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lastStep[step] = time.Now()
}

// noteFailure mirrors TS noteFailure: same message for the same step
// id is not printed twice.
func (p *periodicRunner) noteFailure(id, message string) {
	p.mu.Lock()
	if p.failures[id] == message {
		p.mu.Unlock()
		return
	}
	p.failures[id] = message
	p.mu.Unlock()
	slog.Warn("[PERIODIC] " + id + ": " + message)
}

func (p *periodicRunner) clearFailure(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.failures, id)
}

// tick runs one round of whatever is due (TS runPeriodicOnce + runOnce).
// Single-flight: an overlapping tick returns immediately — two rounds
// swapping the same session's one-shot refresh token reads as replay.
func (p *periodicRunner) tick(ctx context.Context) {
	p.mu.Lock()
	if p.running {
		p.mu.Unlock()
		return
	}
	p.running = true
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.running = false
		p.mu.Unlock()
	}()

	// 1. 令牌快到期就换（每 tick 都查：判断只是读一次库）。
	p.refreshStep(ctx)

	// 2. 今天没签到就签到（benefits 节奏）。
	if p.due("benefits", p.opts.benefitsInterval) {
		if err := p.svc.runBenefitsRound(ctx); err != nil {
			p.noteFailure("benefits", err.Error())
		} else {
			p.done("benefits")
			p.clearFailure("benefits")
		}
	}

	// 3. 各平台自己的定时活（领取半小时一次，节奏由插件 jobs 声明、
	// 这里的 claimInterval 是同一份默认值的宿主侧闸——插件 intervalMs
	// 不可经 CallForAccount 的 JSON 回读面取到，见 pluginJobsOf）。
	if p.due("claim", p.opts.claimInterval) {
		if err := p.claimStep(ctx); err != nil {
			p.noteFailure("claim", err.Error())
		} else {
			p.done("claim")
			p.clearFailure("claim")
		}
	}

	// 4. 扫余额后钉号（scan 节奏；未到的 tick 只补未钉的平台）。
	p.repinIfDue(ctx)

	// 5. 清掉过期的冷却行（cooldown 节奏）。
	if p.due("cooldown", p.opts.cooldownInterval) {
		if err := p.cooldownStep(ctx); err != nil {
			p.noteFailure("cooldown", err.Error())
		} else {
			p.done("cooldown")
			p.clearFailure("cooldown")
		}
	}
}

// ── Step 1: proactive token refresh ──────────────────────────────────

// refreshGapNotes registers kinds whose plugin has no refreshSession
// export (minimax): the near-expiry check still runs and logs, but no
// token swap can happen until the plugin grows the hook. Reported as a
// gap, not worked around with an invented protocol.
var refreshGapNotes = map[string]string{
	"minimax": "minimax 插件没有 refreshSession 导出（只有 credential.refresh 只读状态面）：临期只记日志，不换令牌",
}

// refreshStep checks every enabled account whose kind carries a
// refresh buffer: a session inside the buffer is due — the plugin's
// refreshSession hook swaps it (qoder/workbuddy export it; the hook
// itself re-checks the buffer, TS refreshSessionFlow step 3). One
// account's failure never blocks the next (TS runOnce per-provider
// try/catch).
func (p *periodicRunner) refreshStep(ctx context.Context) {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		p.noteFailure("refresh", err.Error())
		return
	}
	now := time.Now().UnixMilli()
	for _, row := range rows {
		if !row.Enabled {
			continue
		}
		kind := p.svc.kindWordOfRow(row)
		pluginID := resolvePluginID(p.svc.deps.Plugins, row, kind)
		caller, isCaller := p.svc.deps.Plugins.(pluginCaller)
		checker, isChecker := p.svc.deps.Plugins.(hookChecker)
		hasRefreshHook := isCaller && caller != nil && isChecker && checker.HasHook(pluginID, "refreshSession")
		buffer, hasBuffer := refreshBufferOf(kind)
		if !hasRefreshHook && !hasBuffer {
			continue // neither a refresh hook nor a known buffer
		}
		if !hasBuffer {
			buffer = 24 * time.Hour
		}
		expiresAtMs, hasSession, serr := sessionExpiresAtMs(ctx, st, row.ID)
		if serr != nil {
			p.noteFailure(row.ID+":refresh", serr.Error())
			continue
		}
		if !hasSession {
			continue // nothing to swap; login faces own that
		}
		if expiresAtMs-now > buffer.Milliseconds() {
			continue // 没到临期不换：令牌是一次性的
		}
		// 临期：能换的换（钩子面存在时），不能换的只记缺口。
		if !hasRefreshHook {
			if note, gap := refreshGapNotes[kind]; gap {
				p.noteFailure(row.ID+":refresh", note)
			} else {
				p.noteFailure(row.ID+":refresh", "临期但插件没有 refreshSession 钩子面，不换令牌")
			}
			continue
		}
		raw, err := caller.CallForAccount(p.svc.callCtxForRow(ctx, row), pluginID, row.ID, "refreshSession", map[string]any{
			"accountId": row.ID,
			"id":        row.ID,
			"platform":  row.Platform,
		})
		if err != nil {
			p.noteFailure(row.ID+":refresh", err.Error())
			continue
		}
		// The hook returns the (possibly new) session record; persist
		// only when it actually changed (unchanged = not near expiry
		// from the plugin's own reading, or a swap that landed equal).
		if len(raw) > 0 && string(raw) != "null" {
			if err := st.SetSecret(ctx, sessionSecretID(row.ID), "session", string(raw)); err != nil {
				p.noteFailure(row.ID+":refresh", err.Error())
				continue
			}
			slog.Info("[PERIODIC] token refreshed", "account", row.ID, "kind", kind)
		}
		p.clearFailure(row.ID + ":refresh")
	}
}

// sessionExpiresAtMs reads one account's session secret expiry
// (expiresAtMs field). hasSession=false when there is no session row
// with a readable expiresAtMs — the step then has nothing to swap.
func sessionExpiresAtMs(ctx context.Context, st periodicStore, accountID string) (int64, bool, error) {
	rec, found, err := st.GetSecret(ctx, sessionSecretID(accountID))
	if err != nil {
		return 0, false, err
	}
	if !found {
		return 0, false, nil
	}
	var probe struct {
		ExpiresAtMs int64 `json:"expiresAtMs"`
	}
	if err := json.Unmarshal([]byte(rec.Data), &probe); err != nil {
		return 0, false, fmt.Errorf("session %s unreadable: %w", accountID, err)
	}
	if probe.ExpiresAtMs == 0 {
		return 0, false, nil
	}
	return probe.ExpiresAtMs, true, nil
}

// ── Step 3: platform periodic jobs (ZCode claim) ────────────────────

// pluginJob is one exported jobs[] entry's host-side view: the hook
// name is the dotted path pluginrt dispatches ("jobs.run" resolves the
// jobs array's run member — the same dotted dispatch credential.test
// uses). intervalMs cannot be read back through the JSON call face
// (the array itself is not a hook result), so the host-side
// claimInterval (TS ZCODE_CLAIM_INTERVAL_MS default, env-overridable
// through resolveSetting in main.go's assembly) gates the step; the
// plugin repeats its own declaration (plugins/zcode/index.js
// CLAIM_INTERVAL_MS) inside run().
type pluginJob struct {
	pluginID string
	hook     string
	jobID    string
}

// pluginJobsOf lists the periodic jobs the loaded plugins declare.
// Discovery face: a plugin contributes jobs when its module exports
// `jobs` (TS PlatformPeriodicJob registration; Go plugins carry the
// same shape as an exported array). The host face has no
// jobs-introspection call, so discovery is by export presence via
// HasHook("jobs") — the run dispatch itself goes through the dotted
// hook "jobs.run".
func (p *periodicRunner) pluginJobsOf() []pluginJob {
	lister := p.svc.deps.Plugins
	if lister == nil {
		return nil
	}
	checker, ok := lister.(hookChecker)
	if !ok {
		return nil
	}
	var jobs []pluginJob
	seen := map[string]bool{}
	for _, pl := range lister.List() {
		id := pl.Manifest.ID
		if id == "" || seen[id] {
			continue
		}
		// The claim job is zcode-shaped (TS: only zcode registers a
		// periodic job today). Dispatch is by the plugin's own jobs
		// export, not by a host-side branch naming the platform.
		if !checker.HasHook(id, "jobs") {
			continue
		}
		seen[id] = true
		jobs = append(jobs, pluginJob{pluginID: id, hook: "jobs.run", jobID: "claim"})
	}
	return jobs
}

// claimStep runs every declared periodic job once per account of the
// job's plugin (TS runZcodeAutoClaim: 名下每个 zcode 账号各来一次，
// 一个账号失败不挡住别的). The plugin-side switch (ZCODE_AUTO_CLAIM)
// decides whether anything is sent at all — the host does not
// second-guess it.
func (p *periodicRunner) claimStep(ctx context.Context) error {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return nil
	}
	jobs := p.pluginJobsOf()
	if len(jobs) == 0 {
		return nil
	}
	caller, ok := p.svc.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return nil
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		for _, row := range rows {
			if !row.Enabled || resolvePluginID(p.svc.deps.Plugins, row, p.svc.kindWordOfRow(row)) != job.pluginID {
				continue
			}
			if _, err := caller.CallForAccount(p.svc.callCtxForRow(ctx, row), job.pluginID, row.ID, job.hook, map[string]any{
				"accountId": row.ID,
				"id":        row.ID,
				"platform":  row.Platform,
			}); err != nil {
				p.noteFailure(job.jobID+":"+row.ID, err.Error())
				continue
			}
			p.clearFailure(job.jobID + ":" + row.ID)
		}
	}
	return nil
}

// ── Step 4: balance scan → pin ──────────────────────────────────────

// repinIfDue mirrors TS repinBalancedPlatformsIfDue: on the scan
// rhythm, re-pin from the fresh snapshots; in between, only platforms
// that have no pin yet get one (a policy flipped to expiry_first takes
// effect next tick, not at the next scan — and a router-side pin made
// because the pinned account ran dry is never overridden off-rhythm).
func (p *periodicRunner) repinIfDue(ctx context.Context) {
	if !p.due("scan", p.opts.scanInterval) {
		p.repinBalancedPlatforms(ctx, false)
		return
	}
	p.done("scan")
	p.repinBalancedPlatforms(ctx, true)
}

func (p *periodicRunner) repinBalancedPlatforms(ctx context.Context, force bool) {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		p.noteFailure("scan", err.Error())
		return
	}
	byPlatform := map[string][]string{}
	for _, row := range rows {
		if !row.Enabled {
			continue
		}
		byPlatform[row.Platform] = append(byPlatform[row.Platform], row.ID)
	}
	for platform, ids := range byPlatform {
		policy, err := st.GetPlatformPolicy(ctx, platform)
		if err != nil {
			p.noteFailure(platform+":scan", err.Error())
			continue
		}
		if policy != "expiry_first" {
			continue
		}
		if !force {
			if pinned, _, err := st.GetPin(ctx, platform); err == nil && pinned != "" {
				continue
			}
		}
		if _, err := p.pinNextAccount(ctx, platform, ids); err != nil {
			p.noteFailure(platform+":scan", err.Error())
			continue
		}
		p.clearFailure(platform + ":scan")
	}
}

// pinNextAccount picks the earliest-expiring account (TS
// pinNextAccount over orderByBalance with pinned=null) and persists
// it. orderByBalance never returns empty for a non-empty list, so nil
// here means the caller passed no accounts — the pin is forgotten
// (TS's null branch).
// pinNextAccount picks the earliest-expiring account by ordering
// WITHOUT the current pin (TS pinNextAccount: orderByBalance(ids,
// reader, null)) and persists it. An empty list forgets the pin
// (TS's null branch).
func (p *periodicRunner) pinNextAccount(ctx context.Context, platform string, accountIDs []string) (string, error) {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return "", fmt.Errorf("periodic: store not wired")
	}
	ordered := orderByBalance(ctx, st, accountIDs, "")
	next := ""
	if len(ordered) > 0 {
		next = ordered[0]
	}
	if next == "" {
		if err := st.DeletePin(ctx, platform); err != nil {
			return "", err
		}
		return "", nil
	}
	if err := st.SetPin(ctx, platform, next); err != nil {
		return "", err
	}
	return next, nil
}

// pinnedAccountOf is TS pinnedAccountOf over the persisted pin;
// "" when nothing is pinned for the platform.
func (p *periodicRunner) pinnedAccountOf(ctx context.Context, platform string) string {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return ""
	}
	pinned, found, err := st.GetPin(ctx, platform)
	if err != nil || !found {
		return ""
	}
	return pinned
}

// balanceOrderOf is TS balanceOrderOf: orderByBalance with the
// platform's pin folded in (pins.ts). Balances come from the quota
// snapshots the sweeper wrote (quota:<accountId> cache rows) — the
// same rows readFromSnapshot reads in TS.
func (p *periodicRunner) balanceOrderOf(ctx context.Context, platform string, accountIDs []string) []string {
	return orderByBalance(ctx, p.svc.periodicStoreOf(), accountIDs, p.pinnedAccountOf(ctx, platform))
}

// balanceOrderOfWithPin is the pure ordering core (TS orderByBalance
// in balance-order.ts): the pinned account first (when still in the
// list), then expiring balances earliest-first, then everything else
// in caller order. Unknown balance never excludes anyone.
// balanceOrderOfWithPin is the pure ordering core (TS orderByBalance
// in balance-order.ts): the pinned account first (when still in the
// list), then expiring balances earliest-first, then everything else
// in caller order. Unknown balance never excludes anyone.
func balanceOrderOfWithPin(ctx context.Context, st periodicStore, accountIDs []string, pinnedID string) []string {
	type scored struct {
		id       string
		index    int
		expiring bool
		expires  int64
	}
	items := make([]scored, len(accountIDs))
	for i, id := range accountIDs {
		expires, expiring := balanceExpiryOf(ctx, st, id)
		items[i] = scored{id: id, index: i, expiring: expiring, expires: expires}
	}
	sort.SliceStable(items, func(a, b int) bool {
		ai, bi := items[a], items[b]
		aPinned := ai.id == pinnedID
		bPinned := bi.id == pinnedID
		if aPinned != bPinned {
			return aPinned
		}
		if ai.expiring && bi.expiring {
			if ai.expires != bi.expires {
				return ai.expires < bi.expires
			}
			return ai.index < bi.index
		}
		if ai.expiring != bi.expiring {
			return ai.expiring
		}
		return ai.index < bi.index
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.id
	}
	return out
}

// orderByBalance is balanceOrderOfWithPin under its TS name (the
// runner method balanceOrderOf wraps it with the platform's pin).
func orderByBalance(ctx context.Context, st periodicStore, accountIDs []string, pinnedID string) []string {
	return balanceOrderOfWithPin(ctx, st, accountIDs, pinnedID)
}

// balanceExpiryOf reads one account's earliest expiring grant moment
// from its quota snapshot (TS balanceOf: the first balance view's
// lots, earliest expiresAt > 0; no expiring lot → reaching the
// far-future sentinel, i.e. principal, which ranks last among
// readables). expiring=false means "unknown / nothing expiring":
// caller order decides.
// quotaProbeOfStore reads one account's quota:<accountId> cache row
// through the periodic store's own GetCache leg (quotaProbeOf takes
// the wider benefitsStore; the periodic face only needs the read).
func quotaProbeOfStore(ctx context.Context, st periodicStore, accountID string) *quotaProbeRow {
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
func balanceExpiryOf(ctx context.Context, st periodicStore, accountID string) (int64, bool) {
	if st == nil {
		return 0, false
	}
	probe := quotaProbeOfStore(ctx, st, accountID)
	if probe == nil || probe.State != "ok" || probe.Balance == nil {
		return 0, false
	}
	var earliest int64
	for _, lot := range probe.Balance.Lots {
		if lot.ExpiresAt > 0 && (earliest == 0 || lot.ExpiresAt < earliest) {
			earliest = lot.ExpiresAt
		}
	}
	if earliest == 0 {
		return 0, false
	}
	return earliest, true
}

// Routing read face note (TS orderByBalance leg 1, pinned first):
// the selector key in main.go (expiryKeyOf) reads quota snapshots
// directly; pipeline.Target carries no platform field, so the pin
// leg cannot be consulted there today — the pin's read face is
// balanceOrderOf above (same comparator, pinned leg first). Wiring
// the pin into the selector key is a Target-shape change owned by the
// routing seam, recorded here as an unlanded shape reserve rather
// than faked with a new field in this order.
// ── Step 5: cooldown sweep ──────────────────────────────────────────

func (p *periodicRunner) cooldownStep(ctx context.Context) error {
	st := p.svc.periodicStoreOf()
	if st == nil {
		return nil
	}
	swept, err := st.SweepExpiredCooldowns(ctx, time.Now().UnixMilli())
	if err != nil {
		return err
	}
	if swept > 0 {
		slog.Info("[PERIODIC] swept expired cooldowns", "count", swept)
	}
	return nil
}

// ── Assembly: StartPeriodic ─────────────────────────────────────────

// StartPeriodic starts the periodic runner (TS startPeriodic): one
// round right away, then a tick every 60s. Returns a stop function;
// the runner stops when ctx is done or stop is called.
func StartPeriodic(ctx context.Context, svc *service, opts PeriodicOptions) func() {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	runner := newPeriodicRunner(svc, opts.toInternal())
	go func() {
		defer close(done)
		ticker := time.NewTicker(periodicTickInterval)
		defer ticker.Stop()
		run := func() {
			rctx, cancelRun := context.WithTimeout(ctx, 2*time.Minute)
			defer cancelRun()
			runner.tick(rctx)
		}
		run() // TS startPeriodic: the first round runs right away
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				run()
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// Compile-time guards: the faces above must stay the ones the steps
// actually use (a silent signature drift would stop a step cold).
var (
	_ periodicStore = (*store.Store)(nil)
	_               = strings.TrimSpace
)
