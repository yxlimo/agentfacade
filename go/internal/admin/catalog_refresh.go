package admin

// catalog_refresh.go — 开放平台模型目录的自动拉触发面 + 发布目录播种。
//
// 语义照 TS lib/upstream/open-platform-catalog.ts 的
// refreshOpenPlatformCatalog / openPlatformCatalogStale 与
// lib/router/catalog-routes.ts 的 refreshOpenPlatformCatalogQuietly /
// bootstrap 的启动轮询：
//   - 目录过期（now - fetchedAt >= 30min，OPEN_PLATFORM_CATALOG_TTL_MS）
//     才拉；插件注册平台的目录由插件提供，跳过。
//   - 同平台同时只拉一轮（inFlight 去重，后来者跟着这一轮走）；拉不到
//     之后退避 5 分钟（FAILURE_BACKOFF_MS），手动 force 跳过退避。
//   - 这一轮从不向上抛：库开不了、写不回去都归一成一条 WARN 日志，
//     启动轮询失败不带走进程（TS bootstrap 的双保险）。
//
// 播种：平台行 models 解析出的 (platformId → 该行全部模型名）与每个
// 完整模型名都注册成 Published 条目，Target 走 pipeline.Catalog 的
// TargetsForProviders（与 Candidates 现行 providers 路径同一套
// UsePlugin 三判据与推理 key 读面，不另写一份）。写回后整体重播。
//
// 形状差异（有意偏离 TS）：TS 退避状态记序号分成功/失败先后；Go
// 只记最近一次尝试时刻 + 是否失败过——单飞保证同一平台尝试不重叠，
// 时刻比较足够。TS 的 /v1/models 顺手触发拉取（请求路径）未搬：
// 自动面是启动轮询 + 周期 sweeper，请求路径只读播种后的目录。

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// openPlatformCatalogTTL is TS OPEN_PLATFORM_CATALOG_TTL_MS: a
// catalogue older than this is worth re-asking the upstream for.
const openPlatformCatalogTTL = 30 * time.Minute

// catalogFailureBackoff is TS FAILURE_BACKOFF_MS: after a failed pull,
// the automatic face does not ask again for this long (a manual
// force refresh pierces it).
const catalogFailureBackoff = 5 * time.Minute

// catalogPullState is the process-local catalogue pull state (TS
// inFlight + catalogState): one round per platform (singleflight), each
// platform's last attempt moment and whether it failed.
type catalogPullState struct {
	mu sync.Mutex
	// sf is the per-platform single flight: a caller arriving while a pull
	// is in flight joins it (TS inFlight: 点两下不发两份) and is told the
	// round was already asked (see pullPlatformCatalog's joiner answer).
	sf       singleflight.Group
	attempts map[string]time.Time
	failed   map[string]bool
}

func newCatalogPullState() *catalogPullState {
	return &catalogPullState{
		attempts: map[string]time.Time{},
		failed:   map[string]bool{},
	}
}

// catalogPullOf lazily builds the state: service instances are also
// built directly in tests, so nothing may assume a constructor ran
// (same shape as quotaRefreshOf).
func (s *service) catalogPullOf() *catalogPullState {
	s.catalogMu.Lock()
	defer s.catalogMu.Unlock()
	if s.catalogState == nil {
		s.catalogState = newCatalogPullState()
	}
	return s.catalogState
}

// catalogOutcome is one pull's conclusion (TS CatalogOutcome).
type catalogOutcome struct {
	ok      bool
	message string
}

// catalogNotAskedAgain is the answer a caller gets when it did not lead the
// pull: a round for this platform is already in flight (it joined that one),
// or the last attempt failed inside the backoff window (TS
// 「刚刚查询过上游，暂不重复查询」).
const catalogNotAskedAgain = "刚刚查询过上游，暂不重复查询"

// pullPlatformCatalog pulls one platform's catalogue once, writes it back,
// and re-seeds the Published map (TS refreshOpenPlatformCatalog → runRefresh
// → syncPlatformModels). force pierces the failure backoff; the single flight
// still applies either way. It never errors: every failure is folded into the
// outcome (and a WARN log for the automatic faces).
func (s *service) pullPlatformCatalog(ctx context.Context, st platformStore, row store.PlatformRow, force bool) catalogOutcome {
	stg := s.catalogPullOf()
	id := row.RouteAddress

	stg.mu.Lock()
	if !force {
		if at, seen := stg.attempts[id]; seen && stg.failed[id] && time.Since(at) < catalogFailureBackoff {
			stg.mu.Unlock()
			return catalogOutcome{ok: false, message: catalogNotAskedAgain}
		}
	}
	stg.mu.Unlock()

	// One round per platform: a caller arriving while a pull is in flight
	// waits for that round instead of asking upstream twice. The caller
	// whose closure actually ran is this round's leader and answers with
	// the round's own outcome; a joiner keeps the historical "not asked
	// again" answer the sweep logs. (Result.Shared marks every caller once a
	// duplicate joined, the leader included, so it cannot tell them apart.)
	var led bool
	res := <-stg.sf.DoChan(id, func() (any, error) {
		led = true
		stg.mu.Lock()
		stg.attempts[id] = time.Now()
		stg.mu.Unlock()
		return s.pullCatalogRound(ctx, st, row), nil
	})
	if !led {
		return catalogOutcome{ok: false, message: catalogNotAskedAgain}
	}
	out, _ := res.Val.(catalogOutcome)
	return out
}

// pullCatalogRound is one platform's pull, run by the single flight's leader
// only. A panic (store/plugin/JSON — anything outside the folded error paths)
// is contained here and reported as a failed round, so neither the leader nor
// the joiners see it escape: the round as a whole never throws.
func (s *service) pullCatalogRound(ctx context.Context, st platformStore, row store.PlatformRow) (out catalogOutcome) {
	stg := s.catalogPullOf()
	id := row.RouteAddress
	markFailed := func() {
		stg.mu.Lock()
		stg.failed[id] = true
		stg.mu.Unlock()
	}
	defer func() {
		if r := recover(); r != nil {
			markFailed()
			slog.Warn("[OPEN-PLATFORM] 模型目录拉取异常", "platform", id, "panic", fmt.Sprint(r))
			out = catalogOutcome{ok: false, message: fmt.Sprintf("模型目录拉取异常：%v", r)}
		}
	}()
	ids, traits, msg, ok := s.fetchPlatformModels(ctx, st, row)
	if !ok {
		markFailed()
		return catalogOutcome{ok: false, message: msg}
	}
	if len(ids) == 0 {
		// 空目录不盖掉能用的那份（TS fetchOpenPlatformModels 空清单当拉不到）。
		markFailed()
		return catalogOutcome{ok: false, message: "无法获取模型目录"}
	}
	cur := parsePlatformModels(row.Models)
	merged := mergeModelTraits(cur.Traits, ids, traits)
	now := time.Now()
	next := platformModelsJSON{Items: ids, Traits: merged, FetchedAt: now.UnixMilli()}
	raw, _ := json.Marshal(next)
	updatedAt := now
	if slices.Equal(cur.Items, ids) && sameTraits(merged, cur.Traits) {
		updatedAt = row.UpdatedAt // 目录没变：updated_at 不动（手动面的原语义）
	}
	if err := st.UpdatePlatformModels(ctx, id, string(raw), updatedAt); err != nil {
		markFailed()
		slog.Warn("[OPEN-PLATFORM] 模型目录没写回", "platform", id, "error", err.Error())
		return catalogOutcome{ok: false, message: fmt.Sprintf("模型目录没写回：%s", err.Error())}
	}
	stg.mu.Lock()
	stg.failed[id] = false
	stg.mu.Unlock()
	s.reseedCatalog(ctx, st)
	return catalogOutcome{ok: true, message: fmt.Sprintf("已获取 %d 个模型", len(ids))}
}

// catalogStaleOf is TS openPlatformCatalogStale: now - fetchedAt >= TTL.
func catalogStaleOf(row store.PlatformRow, now time.Time) bool {
	fetchedAt := parsePlatformModels(row.Models).FetchedAt
	return now.UnixMilli()-fetchedAt >= openPlatformCatalogTTL.Milliseconds()
}

// RefreshStaleCatalogs runs one automatic catalogue round (TS
// bootstrap's startup sweep + catalog-routes' quiet refresh): every
// dialect-family platform row whose catalogue is stale and which has
// a usable inference key gets one pull. Individual failures are
// logged, never propagated — the round as a whole cannot fail the
// caller (TS「不 reject、双保险」).
func (s *service) RefreshStaleCatalogs(ctx context.Context) {
	st := s.platformStoreOf()
	if st == nil {
		return
	}
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[OPEN-PLATFORM] 目录平台行读不到，跳过自动拉", "error", err.Error())
		return
	}
	now := time.Now()
	for _, row := range rows {
		if s.isPluginKind(row.Kind) {
			continue
		}
		if !catalogStaleOf(row, now) {
			continue
		}
		if out := s.pullPlatformCatalog(ctx, st, row, false); !out.ok {
			slog.Warn("[OPEN-PLATFORM] 目录没拉到", "platform", row.RouteAddress, "message", out.message)
		}
	}
}

// ── 发布目录播种 ──

// CatalogSeeder is the Catalog face the seeder needs: target
// construction shared with Candidates. *pipeline.Catalog satisfies it.
type CatalogSeeder interface {
	TargetsForProviders(ctx context.Context, rows []store.ProviderRow) []pipeline.Target
	SetSeededPublished(m map[string][]pipeline.Target)
}

// declaredModelsByPlatform mirrors TS declaredModels: upstream model
// names explicitly declared by enabled aggregate targets per platform
// under the effective-target caliber, so schedule models declare
// through rules plus fallback and stored schedule targets never count
func (s *service) declaredModelsByPlatform(ctx context.Context, st modelsStore) (map[string][]string, error) {
	out := map[string][]string{}
	if st == nil {
		return out, nil
	}
	rows, err := st.ListAggregateModels(ctx)
	if err != nil {
		return nil, err
	}
	for _, m := range rows {
		if !m.Enabled {
			continue
		}
		for _, t := range effectiveTargetsOf(m) {
			if !t.Enabled || t.TargetModel != "" || t.Group == "" || t.UpstreamModel == "" {
				continue
			}
			out[t.Group] = appendUniqueModel(out[t.Group], t.UpstreamModel)
		}
	}
	return out, nil
}

// SeedPublishedCatalog keeps the historical signature for callers that only
// have row JSON; production reseed uses SeedPublishedCatalogWithIDs with the
// computed catalog (overrides + declared models included).
func SeedPublishedCatalog(ctx context.Context, rows []store.PlatformRow, providers []store.ProviderRow, seeder CatalogSeeder) map[string][]pipeline.Target {
	idsByPlatform := map[string][]string{}
	for _, row := range rows {
		idsByPlatform[row.RouteAddress] = parsePlatformModels(row.Models).Items
	}
	return SeedPublishedCatalogWithIDs(ctx, rows, providers, idsByPlatform, seeder)
}

// SeedPublishedCatalogWithIDs builds the seeded Published map from the
// computed per-platform model ids: each platform id and each full model name
// maps to that platform's enabled accounts' targets. A model name shared by
// two platforms accumulates both platforms' targets.
func SeedPublishedCatalogWithIDs(ctx context.Context, rows []store.PlatformRow, providers []store.ProviderRow, idsByPlatform map[string][]string, seeder CatalogSeeder) map[string][]pipeline.Target {
	byPlatform := map[string][]store.ProviderRow{}
	for _, p := range providers {
		byPlatform[p.Platform] = append(byPlatform[p.Platform], p)
	}
	out := map[string][]pipeline.Target{}
	for _, row := range rows {
		ids := idsByPlatform[row.RouteAddress]
		if len(ids) == 0 {
			continue
		}
		targets := seeder.TargetsForProviders(ctx, byPlatform[row.RouteAddress])
		if len(targets) == 0 {
			continue
		}
		out[row.RouteAddress] = append(out[row.RouteAddress], targets...)
		for _, id := range ids {
			if strings.TrimSpace(id) == "" {
				continue
			}
			out[id] = append(out[id], targets...)
		}
	}
	return out
}

// reseedCatalog rebuilds the seeded Published map from the store
// after a write-back and swaps it into the catalog whole.
func (s *service) reseedCatalog(ctx context.Context, st platformStore) {
	if s.deps.Catalog == nil {
		return
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[OPEN-PLATFORM] 目录播种：平台行读不到", "error", err.Error())
		return
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		slog.Warn("[OPEN-PLATFORM] 目录播种：账号行读不到", "error", err.Error())
		return
	}
	byPlatform := map[string][]store.ProviderRow{}
	for _, p := range providers {
		byPlatform[p.Platform] = append(byPlatform[p.Platform], p)
	}
	ms := s.modelsStoreOf()
	declared, derr := s.declaredModelsByPlatform(ctx, ms)
	if derr != nil {
		slog.Warn("[OPEN-PLATFORM] 目录播种：已发布目标读不到", "error", derr.Error())
		declared = map[string][]string{}
	}
	idsByPlatform := map[string][]string{}
	for _, row := range plats {
		var ids []string
		if ms != nil {
			models, merr := s.effectivePlatformCatalog(ctx, ms, row, byPlatform[row.RouteAddress])
			if merr != nil {
				slog.Warn("[OPEN-PLATFORM] 目录播种：模型覆盖读不到", "platform", row.RouteAddress, "error", merr.Error())
				models, _ = s.effectivePlatformCatalog(ctx, nil, row, byPlatform[row.RouteAddress])
			}
			ids = catalogModelIDs(models)
		} else {
			ids = parsePlatformModels(row.Models).Items
		}
		for _, id := range declared[row.RouteAddress] {
			ids = appendUniqueModel(ids, id)
		}
		idsByPlatform[row.RouteAddress] = ids
	}
	s.deps.Catalog.SetSeededPublished(SeedPublishedCatalogWithIDs(ctx, plats, providers, idsByPlatform, s.deps.Catalog))
}

// SeedCatalogAtStartup seeds the Published map from whatever the
// platform rows already hold (启动时一轮播种：库里已有的目录先挂上，
// 自动拉只是把它刷新）。Exported for cmd/server wiring; a store
// failure only logs.
func (s *service) SeedCatalogAtStartup(ctx context.Context) {
	if s.deps.Catalog == nil {
		return
	}
	st := s.platformStoreOf()
	if st == nil {
		return
	}
	s.reseedCatalog(ctx, st)
}

// ── /v1/models 数据面 ──

// PublishedModelInfo is one /v1/models entry's facts (TS catalog-entry
// 的 ModelFacts + id/displayName/ownedBy 口径）：不知道的格子不发。
type PublishedModelInfo struct {
	ID        string
	Display   string
	OwnedBy   string
	Created   int64 // epoch seconds; 0 = 进程启动时刻由 httpapi 补
	Traits    modelTraits
	HasTraits bool
}

// ModelsLister is the httpapi /v1/models read face: the seeded
// catalogue as model infos. nil ModelsLister on httpapi.Server keeps
// the honest empty list.
type ModelsLister interface {
	ListSeededModels(ctx context.Context) []PublishedModelInfo
}

// catalogModelTraitsOf projects one computed catalog model back to the
// loose trait map used by /v1/models.
func catalogModelTraitsOf(m catalogModel) modelTraits {
	t := modelTraits{}
	if m.ContextWindow != nil {
		t["contextWindow"] = float64(*m.ContextWindow)
	}
	if m.MaxOutputTokens != nil {
		t["maxOutputTokens"] = float64(*m.MaxOutputTokens)
	}
	if m.Reasoning != nil {
		t["reasoning"] = *m.Reasoning
	}
	if m.ToolCall != nil {
		t["toolCall"] = *m.ToolCall
	}
	if m.EffortOptions != nil {
		t["efforts"] = append([]string(nil), m.EffortOptions...)
	}
	if m.Credits != nil {
		t["credits"] = *m.Credits
	}
	return t
}

// ListSeededModels answers the seeded directory from the computed platform
// catalogs (row/plugin base + common traits when enabled + user overrides,
// plus declared aggregate target models): every model name, owned_by its
// platform id, with the computed traits.
func (s *service) ListSeededModels(ctx context.Context) []PublishedModelInfo {
	st := s.platformStoreOf()
	if st == nil {
		return nil
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[OPEN-PLATFORM] /v1/models 平台行读不到", "error", err.Error())
		return nil
	}
	ms := s.modelsStoreOf()
	declared, derr := s.declaredModelsByPlatform(ctx, ms)
	if derr != nil {
		slog.Warn("[OPEN-PLATFORM] /v1/models 已发布目标读不到", "error", derr.Error())
		declared = map[string][]string{}
	}
	byPlatform := map[string][]store.ProviderRow{}
	if ms != nil {
		if providers, perr := ms.ListProviders(ctx); perr == nil {
			for _, p := range providers {
				byPlatform[p.Platform] = append(byPlatform[p.Platform], p)
			}
		}
	}
	out := []PublishedModelInfo{}
	seen := map[string]bool{}
	for _, p := range plats {
		parsed := parsePlatformModels(p.Models)
		var models []catalogModel
		if ms != nil {
			computed, cerr := s.effectivePlatformCatalog(ctx, ms, p, byPlatform[p.RouteAddress])
			if cerr != nil {
				slog.Warn("[OPEN-PLATFORM] /v1/models 模型覆盖读不到", "platform", p.RouteAddress, "error", cerr.Error())
				computed, _ = s.effectivePlatformCatalog(ctx, nil, p, byPlatform[p.RouteAddress])
			}
			models = computed
		} else {
			models = dialectCatalogModels(parsed)
		}
		for _, m := range models {
			if m.ID == "" || seen[m.ID] {
				continue
			}
			seen[m.ID] = true
			info := PublishedModelInfo{ID: m.ID, Display: m.DisplayName, OwnedBy: p.RouteAddress, Created: parsed.FetchedAt / 1000}
			if info.Display == "" {
				info.Display = m.ID
			}
			if traits := catalogModelTraitsOf(m); len(traits) > 0 {
				info.Traits = traits
				info.HasTraits = true
			}
			out = append(out, info)
		}
		for _, id := range declared[p.RouteAddress] {
			id = strings.TrimSpace(id)
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			out = append(out, PublishedModelInfo{ID: id, Display: id, OwnedBy: p.RouteAddress, Created: parsed.FetchedAt / 1000})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// StartCatalogSweeper mirrors StartQuotaSweeper's assembly: one round
// right away (TS bootstrap 启动轮询）, then every interval. Returns a
// stop function; stops when ctx is done or stop is called.
func StartCatalogSweeper(ctx context.Context, svc *service, interval time.Duration) func() {
	if interval <= 0 {
		interval = 5 * time.Minute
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
			svc.RefreshStaleCatalogs(rctx)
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
