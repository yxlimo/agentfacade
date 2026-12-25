package admin

// quota_refresh.go — 额度快照的数据面（收尾单「快照顺序」补齐）：
// quotaProbe 插件探测结果写进 cache 的 quota:<accountId> 行，GetBalance 的
// 刷新触发，main.go 的周期 sweeper。
//
// 语义照 TS：
//   - lib/runtime/health.ts refreshHealthSnapshot / refreshOne /
//     refreshPluginQuota：平台间、账号间并发；探测出错归 unknown 兜底，
//     不向上抛；对不上 quotaProbe 插件的账号不写（没人去问）。
//   - lib/admin/service/balance.ts getBalance：请求 upstream_id 非空只刷
//     该 scope（该平台下账号 / 该账号所在平台），为空刷全部；force 或距
//     上次刷新超过 FRESH_MIN_MS(5000ms) 才触发，否则直接读快照。
//   - lib/runtime/periodic.ts 的 snapshot 步：启动立即一轮，之后按
//     HEALTH_CACHE_MS（默认 300000ms）周期。
//
// 形状差异（有意偏离 TS）：TS 把整轮快照存内存一份（putHealthSnapshot），
// Go 按账号逐行写 cache（quota:<accountId>）——读取面 quotaProbeOf 已按行读；
// 行级写让路由层 expiryKeyOf（main.go）也能直接读同一行。
//
// 提交顺序（写入原子性）：整轮探测只在 healthRoundBuilder 里暂存快照行与
// 待写 cache 值；先一次性提交内存快照（全量替换 / 局部合并），再统一
// flush cache 行。单账号探测 panic 只跳过该账号（缺失 + 清旧 cache），不拖垮
// 整轮；整轮构建/提交中途 panic 时旧快照与旧 cache 都原样保留。

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// freshMinMs is TS health.ts FRESH_MIN_MS: two refreshes at least this far
// apart, so the panel does not hammer the upstreams.
const freshMinMs = 5 * time.Second

// quotaProbeConcurrency bounds how many account probes run at once (TS
// refreshes a platform's accounts concurrently). Accounts are few; this
// only stops one slow plugin from serializing the whole round.
const quotaProbeConcurrency = 8

// quotaKnownStates mirrors TS QUOTA_STATES (quota-state.ts): a stored probe
// whose state is not one of these reads as no answer, so the write seam
// refuses to store one (TS probeOf validates on read).
var quotaKnownStates = map[string]bool{
	"ok": true, "no_quota": true, "blocked": true, "unauthorized": true,
	"rate_limited": true, "missing": true, "unknown": true,
}

// hookChecker is the pluginrt face HasHook lives on (*pluginrt.Host
// satisfies it); PluginLister alone cannot answer export questions.
type hookChecker interface {
	HasHook(pluginID, hook string) bool
}

// quotaReply is the plugin quotaProbe return shape (TS QuotaProbe).
type quotaReply struct {
	State     string          `json:"state"`
	Views     []quotaViewJSON `json:"views"`
	RecoverAt *int64          `json:"recoverAt"`
	Message   string          `json:"message"`
}

// quotaViewJSON is one panel row of numbers (TS QuotaView): the first
// non-empty block fills the stored row's matching cell.
type quotaViewJSON struct {
	UpstreamID string              `json:"upstreamId"`
	AccountID  string              `json:"accountId"`
	Balance    *balanceSummaryJSON `json:"balance"`
	TokenPlan  *tokenPlanJSON      `json:"tokenPlan"`
}

// quotaRefresh remembers when each refresh scope last completed (TS
// healthRefreshedAt / platformRefreshedAt) and single-flights a round so
// concurrent callers share one probe round instead of each asking upstream
// (TS platformRefreshes / healthRefresh).
type quotaRefresh struct {
	mu        sync.Mutex
	lastFull  time.Time
	platforms map[string]time.Time
	inflight  map[string]chan struct{}
}

func newQuotaRefresh() *quotaRefresh {
	return &quotaRefresh{
		platforms: map[string]time.Time{},
		inflight:  map[string]chan struct{}{},
	}
}

// quotaRefreshOf lazily builds the state: service instances are also built
// directly in tests (plugins_test.go style), so nothing may assume a
// constructor ran.
func (s *service) quotaRefreshOf() *quotaRefresh {
	s.quotaMu.Lock()
	defer s.quotaMu.Unlock()
	if s.quotaState == nil {
		s.quotaState = newQuotaRefresh()
	}
	return s.quotaState
}

func (q *quotaRefresh) lastOf(scope string) (time.Time, bool) {
	if scope == "" {
		return q.lastFull, !q.lastFull.IsZero()
	}
	at, ok := q.platforms[scope]
	return at, ok
}

func (q *quotaRefresh) set(scope string, at time.Time) {
	if scope == "" {
		q.lastFull = at
		return
	}
	q.platforms[scope] = at
}

// fullRefreshing reports whether a whole-snapshot refresh (scope "") is in
// flight. Platform/account refreshes are partial and tracked under their own
// scope keys — they must not flip /health's refreshing flag (TS
// healthRefreshing() only reflects healthRefresh).
func (q *quotaRefresh) fullRefreshing() bool {
	_, ok := q.inflight[""]
	return ok
}

// refreshQuotas is the shared trigger (TS freshHealthSnapshot /
// freshPlatformSnapshot): force, or the last round is older than
// freshMinMs. scope "" refreshes everything (a full round); a platform id
// refreshes that platform's accounts (a partial round). Single-flight per
// scope: a caller arriving while a round is in flight waits instead of
// asking again.
//
// Snapshot atomicity: the round builds a partial snapshot off to the side
// (refreshQuotaRows → healthRoundBuilder) and commits it once under the
// snapshot lock. A full round replaces data+at together; a partial round
// merges only its scope rows and keeps every other row until the next full
// round. A failed/panicking round commits nothing, so the previous visible
// snapshot and its clock stay intact.
func (q *quotaRefresh) refreshQuotas(
	ctx context.Context,
	s *service,
	st benefitsStore,
	all []store.ProviderRow,
	scope string,
	force bool,
) {
	q.mu.Lock()
	last, seen := q.lastOf(scope)
	due := force || !seen || time.Since(last) >= freshMinMs
	q.mu.Unlock()
	if !due {
		return
	}
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return
	}
	rows := all
	if scope != "" {
		rows = balanceScopeOf(st, all, scope)
	}
	q.mu.Lock()
	if ch, ok := q.inflight[scope]; ok {
		q.mu.Unlock()
		<-ch
		return
	}
	ch := make(chan struct{})
	q.inflight[scope] = ch
	q.mu.Unlock()

	func() {
		defer func() {
			if r := recover(); r != nil {
				slog.Warn("quota refresh round panicked; previous snapshot kept", "scope", scope, "panic", fmt.Sprint(r))
			}
			q.mu.Lock()
			delete(q.inflight, scope)
			q.mu.Unlock()
			close(ch)
		}()
		platformRows := map[string]store.PlatformRow{}
		plats, err := st.ListPlatforms(ctx)
		if err != nil {
			slog.Warn("quota refresh: platform list failed; previous snapshot kept", "error", err.Error())
			return
		}
		for _, p := range plats {
			platformRows[p.RouteAddress] = p
		}
		partial, scopeRows := s.refreshQuotaRows(ctx, caller, s.deps.Plugins, rows, platformRows)
		at := time.Now()
		if scope == "" {
			s.commitFullSnapshot(partial, at)
		} else {
			s.commitPartialSnapshot(partial, scopeRows, at)
		}
		q.mu.Lock()
		q.set(scope, at)
		q.mu.Unlock()
		// Cache rows follow the snapshot commit: a round that panics before
		// this point leaves both the previous snapshot and the previous
		// cache untouched. flushQuotaCache recovers its own panics.
		s.flushQuotaCache(ctx, st, partial)
	}()
}

// refreshQuotaRows probes every account's quota plugin into a fresh partial
// snapshot builder (TS refreshHealthSnapshot's quota half). platformRows
// maps platform id → its platform row; a missing row means no plugin can
// match (TS openPlatformOf null → nobody asks). Per-account probe panics are
// contained to that account (missed: no snapshot row, stale cache cleared)
// and never abort the round; only a panic outside the per-account goroutine
// aborts the round (previous snapshot and cache kept).
func (s *service) refreshQuotaRows(
	ctx context.Context,
	caller pluginCaller,
	lister PluginLister,
	rows []store.ProviderRow,
	platformRows map[string]store.PlatformRow,
) (*healthRoundBuilder, []healthScopeRow) {
	partial := newHealthRoundBuilder()
	if len(rows) == 0 {
		return partial, nil
	}
	scopeRows := make([]healthScopeRow, 0, len(rows))
	// Probes run concurrently up to quotaProbeConcurrency: errgroup's
	// SetLimit blocks Go once the cap is reached, the same bound the old
	// buffered-channel semaphore gave. A task never returns an error — its
	// own recover folds a panic into missed — so Wait only joins the batch.
	var g errgroup.Group
	g.SetLimit(quotaProbeConcurrency)
	for _, row := range rows {
		row := row
		platform, ok := platformRows[row.Platform]
		if !ok {
			continue
		}
		kind := snapshotKindOf(platform, row)
		shape := healthShapeOfKind(lister, kind)
		if shape != "" {
			if healthPlugin := findVendorHealthPlugin(lister, row, kind); healthPlugin != "" {
				scopeRows = append(scopeRows, healthScopeRow{kind: kind, accountID: row.ID})
				g.Go(func() error {
					defer func() {
						if r := recover(); r != nil {
							partial.markMissed(row.ID)
							slog.Warn("vendor health probe panicked; account skipped", "account", row.ID, "kind", kind, "panic", fmt.Sprint(r))
						}
					}()
					value, err := s.callVendorHealth(ctx, caller, healthPlugin, row, platform)
					if err != nil {
						partial.markMissed(row.ID)
						slog.Warn("vendor health probe failed; account skipped", "account", row.ID, "kind", kind, "error", err.Error())
						return nil
					}
					derived := quotaProbeFromHealth(shape, value, regionWordOfKind(kind))
					if !partial.recordHealthRow(kind, row.ID, value, derived) {
						partial.markMissed(row.ID)
					}
					return nil
				})
				continue
			}
		}
		pluginBucket := kind == openPlatformKindName
		scopeRows = append(scopeRows, healthScopeRow{
			kind:         kind,
			accountID:    row.ID,
			pluginBucket: pluginBucket,
		})
		g.Go(func() error {
			defer func() {
				if r := recover(); r != nil {
					partial.markMissed(row.ID)
					slog.Warn("quota probe panicked; account skipped", "account", row.ID, "panic", fmt.Sprint(r))
				}
			}()
			pluginID, matched, out := s.probeAccountQuota(ctx, caller, lister, row, platform)
			if !matched {
				return nil
			}
			bucket := kind
			if pluginBucket {
				bucket = pluginID
			}
			if out == nil || !partial.recordQuota(pluginBucket, bucket, row.ID, out) {
				partial.markMissed(row.ID)
			}
			return nil
		})
	}
	_ = g.Wait() // tasks answer nil; a probe failure is already folded into missed
	return partial, scopeRows
}

// probeAccountQuota asks the account's platform's quotaProbe plugin once
// (TS refreshPluginQuota). matched=false means no plugin handles the
// platform's quota hook (nobody asked, nothing written). out=nil with
// matched=true means the plugin answered an unrecognized state (no usable
// row). A probe error or a rejecting plugin lands as the unknown fallback —
// it never propagates (TS: 插件不许 reject，真 reject 了当「问不到」).
func (s *service) probeAccountQuota(
	ctx context.Context,
	caller pluginCaller,
	lister PluginLister,
	row store.ProviderRow,
	platform store.PlatformRow,
) (string, bool, *quotaProbeRow) {
	for _, pid := range matchPlatformPlugins(lister, platform) {
		checker, ok := lister.(hookChecker)
		if !ok || !checker.HasHook(pid, "quotaProbe") {
			continue
		}
		raw, err := caller.CallForAccount(s.callCtxForRow(ctx, row), pid, row.ID, "quotaProbe", map[string]any{
			"accountId": row.ID,
			"id":        row.ID,
			"platform":  platform.RouteAddress,
			"baseUrl":   strings.TrimSpace(platform.BaseURL),
		})
		if err != nil {
			return pid, true, &quotaProbeRow{
				State:   "unknown",
				Message: fmt.Sprintf("额度插件执行时抛出异常：%s", err),
			}
		}
		return pid, true, parseQuotaReply(raw)
	}
	return "", false, nil
}

// parseQuotaReply maps the plugin's JSON answer onto the stored row:
// state/message straight through, recoverAt (null → 0), and the first
// non-empty view block fills the matching cell. A malformed answer is a
// plugin bug and lands as the unknown fallback like a thrown probe.
func parseQuotaReply(raw json.RawMessage) *quotaProbeRow {
	if len(raw) == 0 {
		return &quotaProbeRow{State: "unknown", Message: "额度插件执行时抛出异常：插件没答"}
	}
	var reply quotaReply
	if err := json.Unmarshal(raw, &reply); err != nil {
		return &quotaProbeRow{State: "unknown", Message: fmt.Sprintf("额度插件执行时抛出异常：%s", err)}
	}
	if !quotaKnownStates[reply.State] {
		// TS probeOf validates on read: an unrecognized state is no answer,
		// not an ok. Storing one would make the panel show a nameless row.
		return nil
	}
	row := &quotaProbeRow{State: reply.State, Message: reply.Message}
	if reply.RecoverAt != nil {
		row.RecoverAtMs = *reply.RecoverAt
	}
	for _, view := range reply.Views {
		if view.Balance == nil && view.TokenPlan == nil {
			continue
		}
		if view.Balance != nil {
			row.Balance = view.Balance
		}
		if view.TokenPlan != nil {
			row.TokenPlan = view.TokenPlan
		}
		break
	}
	return row
}

// quotaCacheKey is the cache-table id holding one account's quota snapshot
// (the health snapshot's per-account row; routing's expiryKeyOf and the
// admin balance read face read the same row).
func quotaCacheKey(accountID string) string { return "quota:" + accountID }

// flushQuotaCache persists the round's staged quota rows and clears the
// cache rows of accounts that were probed but produced no usable answer. It
// runs only after the snapshot commit, so a round that panics while
// building or committing never writes any new cache value. Store failures
// are logged per row and never abort the other rows or the committed
// snapshot.
func (s *service) flushQuotaCache(ctx context.Context, st benefitsStore, b *healthRoundBuilder) {
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("quota cache flush panicked", "panic", fmt.Sprint(r))
		}
	}()
	b.mu.Lock()
	rows := make(map[string]string, len(b.cacheRows))
	for id, data := range b.cacheRows {
		rows[id] = data
	}
	missed := make([]string, 0, len(b.missed))
	for id := range b.missed {
		missed = append(missed, id)
	}
	b.mu.Unlock()
	deleter, _ := st.(interface {
		DeleteCache(ctx context.Context, id string) (int, error)
	})
	for id, data := range rows {
		if err := st.SetCache(ctx, quotaCacheKey(id), data); err != nil {
			slog.Warn("quota snapshot write failed", "account", id, "error", err.Error())
		}
	}
	if deleter == nil {
		return
	}
	for _, id := range missed {
		if _, ok := rows[id]; ok {
			continue
		}
		if _, err := deleter.DeleteCache(ctx, quotaCacheKey(id)); err != nil {
			slog.Warn("quota snapshot cache clear failed", "account", id, "error", err.Error())
		}
	}
}

// platformKeyOfRows is TS platformKeyOf over the already-read rows: a
// platform id is itself; an account id maps to its platform; anything
// else passes through (no rows → nothing to refresh).
func platformKeyOfRows(rows []store.ProviderRow, id string) string {
	if id == "" {
		return ""
	}
	for _, r := range rows {
		if r.Platform == id {
			return id
		}
	}
	for _, r := range rows {
		if r.ID == id {
			return r.Platform
		}
	}
	return id
}

// maybeRefreshQuotas is TS getBalance's refresh half: wanted non-empty
// refreshes just that scope (its platform's accounts / that account's
// platform), blank refreshes everything; force or a round older than
// freshMinMs triggers it, otherwise the caller reads the snapshot as-is.
// The round is awaited — the panel reads what it just asked for.
func (s *service) maybeRefreshQuotas(ctx context.Context, st benefitsStore, all []store.ProviderRow, wanted string, force bool) {
	if st == nil {
		return
	}
	scope := wanted
	if wanted != "" {
		scope = platformKeyOfRows(all, wanted)
	}
	s.quotaRefreshOf().refreshQuotas(ctx, s, st, all, scope, force)
}

// matchedQuotaPlugin returns the quota plugin manifest serving baseURL
// (the same address match matchPlatformPlugins decides, normalized):
// ok=false when no plugin serves the address — that platform has no
// quota interface (TS quotaPluginForBaseUrl null).
func matchedQuotaPlugin(lister PluginLister, baseURL string) (pluginrt.QuotaManifest, bool) {
	if lister == nil {
		return pluginrt.QuotaManifest{}, false
	}
	for _, p := range lister.List() {
		// A disabled plugin's quota interface cannot serve any platform
		if st, ok := pluginStateOf(lister, p.Manifest.ID); ok && st != pluginrt.StateActive {
			continue
		}
		q := p.Manifest.Quota
		if q == nil {
			continue
		}
		for _, base := range q.BaseURLs {
			if baseURLMatches(baseURL, base) {
				return *q, true
			}
		}
	}
	return pluginrt.QuotaManifest{}, false
}

// platformQuotaOf merges one platform's accounts' quota snapshots into the
// platform-level quota row ListUpstreams carries (TS upstreamQuota:
// mergeQuotas over the accounts' views, conclusion from the first account
// that has one). Numbers merge per kind (TS mergeQuotas: sums, first
// currency/note, earliest nextExpiryAt), the conclusion is the first account
// whose probe answers a state. Returns nil when nobody has an answer (TS:
// quota stays undefined — the panel shows just the plugin label line).
func (s *service) platformQuotaOf(
	ctx context.Context,
	st benefitsStore,
	platformID string,
	accounts []store.ProviderRow,
) *adminv1.UpstreamQuota {
	var numbers *quotaProbeRow
	var conclusion *quotaProbeRow
	var firstWithNumbers *store.ProviderRow
	for i := range accounts {
		probe := quotaProbeOf(ctx, st, accounts[i].ID)
		if probe == nil {
			continue
		}
		if conclusion == nil && probe.State != "" {
			conclusion = probe
		}
		if probe.Balance == nil && probe.TokenPlan == nil {
			continue
		}
		if numbers == nil {
			numbers = &quotaProbeRow{}
			if firstWithNumbers == nil {
				firstWithNumbers = &accounts[i]
			}
		}
		mergeProbeRow(numbers, probe)
	}
	if numbers == nil && conclusion == nil {
		return nil
	}
	row := firstWithNumbers
	if row == nil {
		for i := range accounts {
			if probe := quotaProbeOf(ctx, st, accounts[i].ID); probe != nil {
				row = &accounts[i]
				break
			}
		}
	}
	if row == nil && len(accounts) > 0 {
		row = &accounts[0]
	}
	if numbers == nil {
		numbers = &quotaProbeRow{}
	}
	if conclusion != nil {
		numbers.State = conclusion.State
		numbers.Message = conclusion.Message
		numbers.RecoverAtMs = conclusion.RecoverAtMs
	}
	cooldowns, _ := st.Cooldowns(ctx)
	return quotaMessageOf(*row, numbers, cooldowns, time.Now().UnixMilli())
}

// mergeProbeRow folds one account's probe into the merged platform row
// (TS mergeQuotas: balance sums, lots concatenate, tokenPlan first
// non-nil wins).
func mergeProbeRow(dst, src *quotaProbeRow) {
	if src.Balance != nil {
		if dst.Balance == nil {
			dst.Balance = &balanceSummaryJSON{}
		}
		b, sb := dst.Balance, src.Balance
		b.Available += sb.Available
		b.Total += sb.Total
		b.Used += sb.Used
		if b.Unit == "" {
			b.Unit = sb.Unit
		}
		b.Lots = append(b.Lots, sb.Lots...)
		if sb.NextExpiryAt > 0 && (b.NextExpiryAt == 0 || sb.NextExpiryAt < b.NextExpiryAt) {
			b.NextExpiryAt = sb.NextExpiryAt
		}
		if b.Note == "" {
			b.Note = sb.Note
		}
	}
	if src.TokenPlan != nil && dst.TokenPlan == nil {
		dst.TokenPlan = src.TokenPlan
	}
}

// RefreshAllQuotas runs one full probe round now (TS refreshHealthSnapshot
// as the periodic snapshot step calls it). Individual probe failures are
// already folded into unknown snapshots; a store failure is logged.
func (s *service) RefreshAllQuotas(ctx context.Context) {
	st := s.benefitsStoreOf()
	if st == nil {
		return
	}
	all, err := st.ListProviders(ctx)
	if err != nil {
		slog.Warn("quota refresh: provider list failed", "error", err.Error())
		return
	}
	s.quotaRefreshOf().refreshQuotas(ctx, s, st, all, "", false)
}

// StartQuotaSweeper runs the periodic full refresh (TS periodic's snapshot
// step): one round right away, then every interval. Returns a stop
// function; the sweeper stops when ctx is done or stop is called.
func StartQuotaSweeper(ctx context.Context, svc *service, interval time.Duration) func() {
	if interval <= 0 {
		interval = 5 * time.Minute // TS HEALTH_CACHE_MS default
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		run := func() {
			rctx, cancelRun := context.WithTimeout(ctx, interval)
			defer cancelRun()
			svc.RefreshAllQuotas(rctx)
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
