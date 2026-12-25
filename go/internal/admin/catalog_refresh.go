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
	"agentfacade/internal/pluginrt"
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
	// catalogs is the host-owned per-platform in-memory model catalogue.
	// Plugin platforms keep their hook results here instead of writing
	// platform.models, so every read face and forward injection shares
	// one authoritative copy
	catalogs map[string]hostCatalogEntry
}

// hostCatalogEntry is one platform's host-owned catalogue snapshot
type hostCatalogEntry struct {
	models    []catalogModel
	fetchedAt int64 // epoch ms
}

func newCatalogPullState() *catalogPullState {
	return &catalogPullState{
		attempts: map[string]time.Time{},
		failed:   map[string]bool{},
		catalogs: map[string]hostCatalogEntry{},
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
	var models []catalogModel
	var msg string
	var ok bool
	if row.PluginID != "" || s.isPluginKind(row.Kind) {
		models, msg, ok = s.fetchPluginCatalogModels(ctx, st, row)
	} else {
		var ids []string
		var traits map[string]modelTraits
		ids, traits, msg, ok = s.fetchPlatformModels(ctx, st, row)
		if ok && len(ids) == 0 {
			// 空目录不盖掉能用的那份（TS fetchOpenPlatformModels 空清单当拉不到）。
			ok = false
			msg = "无法获取模型目录"
		}
		if ok {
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
			models = dialectCatalogModels(parsePlatformModels(string(raw)))
		}
	}
	if !ok {
		markFailed()
		return catalogOutcome{ok: false, message: msg}
	}
	if len(models) == 0 {
		markFailed()
		return catalogOutcome{ok: false, message: "无法获取模型目录"}
	}
	now := time.Now()
	stg.mu.Lock()
	stg.catalogs[id] = hostCatalogEntry{models: cloneCatalogModels(models), fetchedAt: now.UnixMilli()}
	stg.failed[id] = false
	stg.mu.Unlock()
	s.reseedCatalog(ctx, st)
	successMsg := fmt.Sprintf("已获取 %d 个模型", len(models))
	if msg != "" {
		// Partial per-account failures are folded into the success answer
		successMsg = msg
	}
	return catalogOutcome{ok: true, message: successMsg}
}

// catalogTTLOf resolves the automatic refresh TTL for one platform row. A
// plugin manifest may shorten or lengthen it per platform kind
func (s *service) catalogTTLOf(row store.PlatformRow) time.Duration {
	if row.PluginID != "" || s.isPluginKind(row.Kind) {
		if entry, _, ok := s.platformManifestEntry(row); ok && entry.ModelRefreshIntervalMs > 0 {
			return time.Duration(entry.ModelRefreshIntervalMs) * time.Millisecond
		}
	}
	return openPlatformCatalogTTL
}

// catalogStaleOf is TS openPlatformCatalogStale: now - fetchedAt >= TTL.
// An empty host catalogue has fetchedAt=0, so the first sweep always pulls
func (s *service) catalogStaleOf(row store.PlatformRow, now time.Time) bool {
	fetchedAt := parsePlatformModels(row.Models).FetchedAt
	if entry, ok := s.hostCatalogOf(row.RouteAddress); ok {
		fetchedAt = entry.fetchedAt
	}
	return now.UnixMilli()-fetchedAt >= s.catalogTTLOf(row).Milliseconds()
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
		if !s.catalogStaleOf(row, now) {
			continue
		}
		if out := s.pullPlatformCatalog(ctx, st, row, false); !out.ok {
			slog.Warn("[OPEN-PLATFORM] 目录没拉到", "platform", row.RouteAddress, "message", out.message)
		}
	}
}

// refreshStalePluginCatalogs pulls only plugin-owned platform rows, letting
// startup lifecycle fill the host catalogue without triggering open-platform
// upstream requests (the sweeper owns those)
func (s *service) refreshStalePluginCatalogs(ctx context.Context) {
	st := s.platformStoreOf()
	if st == nil {
		return
	}
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[PLUGIN] 目录平台行读不到，跳过自动拉", "error", err.Error())
		return
	}
	now := time.Now()
	for _, row := range rows {
		if row.PluginID == "" && !s.isPluginKind(row.Kind) {
			continue
		}
		if !s.catalogStaleOf(row, now) {
			continue
		}
		if out := s.pullPlatformCatalog(ctx, st, row, false); !out.ok {
			slog.Warn("[PLUGIN] 目录没拉到", "platform", row.RouteAddress, "message", out.message)
		}
	}
}

// hostCatalogOf returns a defensive copy of one platform's host-owned
// catalogue snapshot
func (s *service) hostCatalogOf(platformID string) (hostCatalogEntry, bool) {
	if s == nil {
		return hostCatalogEntry{}, false
	}
	s.catalogMu.Lock()
	stg := s.catalogState
	s.catalogMu.Unlock()
	if stg == nil {
		return hostCatalogEntry{}, false
	}
	stg.mu.Lock()
	entry, ok := stg.catalogs[platformID]
	stg.mu.Unlock()
	if !ok {
		return hostCatalogEntry{}, false
	}
	entry.models = cloneCatalogModels(entry.models)
	return entry, true
}

func (s *service) hostCatalogIDsOf(platformID string) []string {
	entry, ok := s.hostCatalogOf(platformID)
	if !ok {
		return []string{}
	}
	return catalogModelIDs(entry.models)
}

// catalogIDsForResponse reads one platform's current catalogue IDs after a
// refresh: the host memory cache for plugin platforms, the platform row for
// open platforms whose upstream pull writes back to the database
func (s *service) catalogIDsForResponse(ctx context.Context, st platformStore, row store.PlatformRow) []string {
	if row.PluginID != "" || s.isPluginKind(row.Kind) {
		return s.hostCatalogIDsOf(row.RouteAddress)
	}
	if fresh, found, err := st.GetPlatformFull(ctx, row.RouteAddress); err == nil && found {
		return append([]string(nil), parsePlatformModels(fresh.Models).Items...)
	}
	return append([]string(nil), parsePlatformModels(row.Models).Items...)
}

func cloneCatalogModels(models []catalogModel) []catalogModel {
	if models == nil {
		return nil
	}
	return append([]catalogModel(nil), models...)
}

// platformManifestEntry resolves the active plugin's manifest platform entry
// for one platform row, by owning plugin id first and by kind word second
func (s *service) platformManifestEntry(row store.PlatformRow) (pluginrt.PlatformEntry, string, bool) {
	if s == nil || s.deps.Plugins == nil {
		return pluginrt.PlatformEntry{}, "", false
	}
	kind := strings.ToLower(strings.TrimSpace(row.Kind))
	owner := strings.TrimSpace(row.PluginID)
	var fallback *pluginrt.Plugin
	for _, p := range s.deps.Plugins.List() {
		if owner != "" && p.Manifest.ID == owner {
			e, ok := p.Manifest.PlatformEntryForKind(kind)
			return e, p.Manifest.ID, ok
		}
		if kind != "" {
			if _, ok := p.Manifest.PlatformEntryForKind(kind); ok && fallback == nil {
				cp := p
				fallback = &cp
			}
		}
	}
	if fallback == nil {
		return pluginrt.PlatformEntry{}, "", false
	}
	if st, known := s.deps.Plugins.PluginStateOf(fallback.Manifest.ID); known && st != pluginrt.StateActive {
		return pluginrt.PlatformEntry{}, "", false
	}
	e, ok := fallback.Manifest.PlatformEntryForKind(kind)
	return e, fallback.Manifest.ID, ok
}

// manualRefreshDisabledOf reports whether the host must reject manual
// RefreshPlatformModels for this plugin platform. Open platforms always allow
// manual refresh
func (s *service) manualRefreshDisabledOf(row store.PlatformRow) bool {
	if row.PluginID == "" && !s.isPluginKind(row.Kind) {
		return false
	}
	if entry, _, ok := s.platformManifestEntry(row); ok && entry.ManualModelRefreshDisabled {
		return true
	}
	caller := s.pluginLifecycleCaller()
	return s.pluginForRowHook(row, store.ProviderRow{}, caller, "catalogRefresh") == ""
}

// fetchPluginCatalogModels drives one plugin platform's catalogRefresh hook,
// returning the full CatalogModel array the hook reports. Multiple enabled
// accounts are merged and deduplicated; with no enabled account the hook runs
// once with an empty accountRef so static or fallback catalogues still publish
func (s *service) fetchPluginCatalogModels(ctx context.Context, st platformStore, row store.PlatformRow) ([]catalogModel, string, bool) {
	caller := s.pluginLifecycleCaller()
	pluginID := s.pluginForRowHook(row, store.ProviderRow{}, caller, "catalogRefresh")
	if pluginID == "" {
		return nil, fmt.Sprintf("插件未导出 catalogRefresh，无法刷新 %s 的目录", row.RouteAddress), false
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, scrubCredentialText(fmt.Sprintf("无法获取模型目录：%s", err.Error()), nil), false
	}
	var accounts []store.ProviderRow
	for _, p := range providers {
		if p.Platform == row.RouteAddress && p.Enabled && p.PlatformEnabledOrDefault() {
			accounts = append(accounts, p)
		}
	}
	call := func(callCtx context.Context, acctID string, ref map[string]any) ([]catalogModel, error) {
		raw, err := caller.CallMulti(callCtx, pluginID, acctID, "catalogRefresh", ref, map[string]any{"force": true})
		if err != nil {
			return nil, err
		}
		return parseCatalogModelsJSON(raw), nil
	}
	if len(accounts) == 0 {
		callCtx := s.callCtxForRow(ctx, syntheticPluginCatalogRow(row))
		models, err := call(callCtx, "", map[string]any{})
		if err != nil {
			msg := scrubCredentialText(err.Error(), nil)
			return nil, "插件目录刷新失败：" + msg, false
		}
		if len(models) == 0 {
			return nil, "无法获取模型目录", false
		}
		return dedupeCatalogModels(models), "", true
	}
	var out []catalogModel
	seen := map[string]bool{}
	var failures []string
	for _, acct := range accounts {
		callCtx := s.callCtxForRow(ctx, acct)
		models, err := call(callCtx, acct.ID, accountRefOf(acct))
		if err != nil {
			msg := scrubCredentialText(err.Error(), nil)
			failures = append(failures, fmt.Sprintf("%s: %s", acct.ID, msg))
			slog.Warn("[PLUGIN] catalogRefresh failed", "plugin", pluginID, "account", acct.ID, "error", msg)
			continue
		}
		if len(models) == 0 {
			failures = append(failures, fmt.Sprintf("%s: 空目录", acct.ID))
			continue
		}
		for _, m := range models {
			key := strings.ToLower(m.ID)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, m)
		}
	}
	if len(out) == 0 {
		return nil, "插件目录刷新失败：" + strings.Join(failures, "；"), false
	}
	msg := fmt.Sprintf("已获取 %d 个模型", len(out))
	if len(failures) > 0 {
		msg = fmt.Sprintf("部分账号目录刷新失败：%s", strings.Join(failures, "；"))
	}
	return out, msg, true
}

func dedupeCatalogModels(models []catalogModel) []catalogModel {
	out := make([]catalogModel, 0, len(models))
	seen := map[string]bool{}
	for _, m := range models {
		key := strings.ToLower(m.ID)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, m)
	}
	return out
}

// parseCatalogModelsJSON decodes one catalogRefresh hook reply into the full
// CatalogModel shape, normalizing the two credits/billing spellings plugins
// use so every read face sees both
func parseCatalogModelsJSON(raw []byte) []catalogModel {
	var arr []struct {
		ID              string        `json:"id"`
		DisplayName     string        `json:"displayName"`
		ContextWindow   *int64        `json:"contextWindow"`
		MaxOutputTokens *int64        `json:"maxOutputTokens"`
		Reasoning       *bool         `json:"reasoning"`
		ToolCall        *bool         `json:"toolCall"`
		EffortOptions   []string      `json:"effortOptions"`
		Billing         *billingShape `json:"billing"`
		Credits         *float64      `json:"credits"`
		ModalitiesIn    []string      `json:"modalitiesInput"`
		ModalitiesOut   []string      `json:"modalitiesOutput"`
	}
	if err := json.Unmarshal(raw, &arr); err != nil {
		return nil
	}
	out := make([]catalogModel, 0, len(arr))
	for _, m := range arr {
		if m.ID == "" {
			continue
		}
		display := m.DisplayName
		if display == "" {
			display = m.ID
		}
		cm := catalogModel{
			ID: m.ID, DisplayName: display, ContextWindow: m.ContextWindow,
			MaxOutputTokens: m.MaxOutputTokens, Reasoning: m.Reasoning,
			ToolCall: m.ToolCall, EffortOptions: append([]string(nil), m.EffortOptions...),
			Billing: m.Billing, Credits: m.Credits,
		}
		// Plugins report a multiplier either as legacy top-level credits or
		// as billing.credits; publish both shapes so the panel billing row
		// is visible regardless of which one the plugin emitted
		if cm.Credits != nil && cm.Billing == nil {
			credits := *cm.Credits
			cm.Billing = &billingShape{Mode: "multiplier", Credits: &credits}
		}
		if cm.Billing != nil && cm.Credits == nil && cm.Billing.Credits != nil {
			credits := *cm.Billing.Credits
			cm.Credits = &credits
		}
		if m.EffortOptions != nil && cm.EffortOptions == nil {
			cm.EffortOptions = []string{}
		}
		if m.ModalitiesIn != nil {
			cm.ModalitiesIn = append([]string{}, m.ModalitiesIn...)
		}
		if m.ModalitiesOut != nil {
			cm.ModalitiesOut = append([]string{}, m.ModalitiesOut...)
		}
		out = append(out, cm)
	}
	return out
}

// HostCatalogModelOf resolves the host-owned catalog entry for the model a
// plugin forward is about to send, giving the plugin the complete CatalogModel
// and maxOutputTokens without reading its own memory
func (s *service) HostCatalogModelOf(ctx context.Context, pluginID, accountRef, model string) (json.RawMessage, *int64) {
	if s == nil || model == "" {
		return nil, nil
	}
	preferred := ""
	if st := s.platformStoreOf(); st != nil && accountRef != "" {
		if row, found, err := st.GetProvider(ctx, accountRef); err == nil && found {
			preferred = row.Platform
		}
	}
	s.catalogMu.Lock()
	stg := s.catalogState
	s.catalogMu.Unlock()
	if stg == nil {
		return nil, nil
	}
	stg.mu.Lock()
	snap := make(map[string]hostCatalogEntry, len(stg.catalogs))
	for k, v := range stg.catalogs {
		snap[k] = v
	}
	stg.mu.Unlock()
	marshal := func(m catalogModel) (json.RawMessage, *int64) {
		raw, err := json.Marshal(m)
		if err != nil {
			return nil, nil
		}
		return raw, m.MaxOutputTokens
	}
	if preferred != "" {
		if entry, ok := snap[preferred]; ok {
			if m, found := catalogModelFor(entry.models, model); found {
				return marshal(m)
			}
		}
	}
	keys := make([]string, 0, len(snap))
	for k := range snap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if m, found := catalogModelFor(snap[k].models, model); found {
			return marshal(m)
		}
	}
	return nil, nil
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
