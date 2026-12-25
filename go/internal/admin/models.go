package admin

// models.go — the published-model + catalog face of AdminService (收尾单):
// ListPublishedModels / SavePublishedModel / DeletePublishedModel /
// ListModelOverrides / SetModelOverrides / DeleteModelOverride / ListModels.
//
// Semantics follow the TS model surface:
//   - lib/admin/models/published.ts — publishedModels (view computation:
//     published/unpublishedReason, stored-vs-effective metadata, target
//     blockers/current, usage counters), savePublishedModel (validation
//     order + weight sort + duplicate-target guard + unlisted note),
//     deletePublishedModel.
//   - lib/admin/models/blockers.ts — unpublishedReason / targetBlocker /
//     currentTargetKey / platformStateOf (reduced to the facts this face
//     can compute from the store: platform exists? enabled accounts?
//     usable credential? cooldown? — health-snapshot facts stay opaque
//     until the snapshot order lands, recorded as deviation).
//   - lib/admin/models/catalog.ts — catalogModels over catalogGroups.
//   - lib/catalog/model-overrides.ts — readRow/writeRow/checkRow/
//     upsert/delete + billing validation (catalog-billing.ts).
//   - lib/catalog/aggregate.ts — stored shapes (store layer owns SQL).
//
// 扩展点（方案 §5.1，派单纪律）: Save 时目标绑定目标引用——effort/account
// 修饰格与嵌套上限（maxNest=8、防环静默跳过）只落结构注释：本单的 targets
// 是直走映射（group+upstreamModel+weight+enabled），嵌套展开逻辑留待
// catalog 解析单。见 nestedTargetNote。
//
//   const maxNest = 8 // 目标引用嵌套深度上限；超深/成环的引用静默跳过，
//                     // 不报错、不留半份绑定（§5.1 扩展点条）。
//   type targetRef struct { Group string; UpstreamModel string }
//   // effort/account 修饰落点: targetRef.Effort / targetRef.Account
//   // （本单不落字段，只在此记形状，避免后来人另发明一格。）

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ── machine codes ──

const (
	codeModelNotGiven                = "MODEL_NOT_GIVEN"                 // InvalidArgument
	codeModelIDMissing               = "MODEL_ID_MISSING"                // InvalidArgument
	codeModelIDDuplicate             = "MODEL_ID_DUPLICATE"              // InvalidArgument
	codeModelHasNoTarget             = "MODEL_HAS_NO_TARGET"             // InvalidArgument
	codeModelMissingUpstream         = "MODEL_MISSING_UPSTREAM"          // InvalidArgument
	codeModelDuplicateTarget         = "MODEL_DUPLICATE_TARGET"          // InvalidArgument
	codeModelNumberInvalid           = "MODEL_NUMBER_INVALID"            // InvalidArgument
	codeModelNumberOutOfRange        = "MODEL_NUMBER_OUT_OF_RANGE"       // InvalidArgument
	codeModelCreditsInvalid          = "MODEL_CREDITS_INVALID"           // InvalidArgument
	codeModelBillingInvalid          = "MODEL_BILLING_INVALID"           // InvalidArgument
	codeOverrideListInvalid          = "MODEL_OVERRIDE_LIST_INVALID"     // InvalidArgument
	codeOverrideEntryInvalid         = "MODEL_OVERRIDE_ENTRY_INVALID"    // InvalidArgument
	codeModelOverrideProtocolInvalid = "MODEL_OVERRIDE_PROTOCOL_INVALID" // InvalidArgument
	codeOverrideWriteFailed          = "MODEL_OVERRIDE_WRITE_FAILED"     // Internal
	codeOverrideNotFound             = "MODEL_OVERRIDE_NOT_FOUND"        // NotFound
	codeModelScheduleInvalid         = "MODEL_SCHEDULE_INVALID"          // InvalidArgument
	codeModelNestedInvalid           = "MODEL_NESTED_INVALID"            // InvalidArgument
	codeModelNestedCycle             = "MODEL_NESTED_CYCLE"              // InvalidArgument
	codeModelNestedTooDeep           = "MODEL_NESTED_TOO_DEEP"           // InvalidArgument
)

const int32Max = 2147483647

// modelsStore is the store face the model RPCs forward to.
type modelsStore interface {
	ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
	GetAggregateModel(ctx context.Context, id string) (store.AggregateModelRow, bool, error)
	SaveAggregateModel(ctx context.Context, m store.AggregateModelRow) error
	DeleteAggregateModel(ctx context.Context, id string) error
	ListAggregateUsage(ctx context.Context) ([]store.AggregateUsageRow, error)
	ListOverrides(ctx context.Context, platformID string) ([]store.OverrideRow, error)
	UpsertOverrides(ctx context.Context, platformID string, rows []store.OverrideRow) error
	DeleteOverride(ctx context.Context, platformID, modelID string) (int, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	Cooldowns(ctx context.Context) (map[string]store.CooldownRow, error)
}

func (s *service) modelsStoreOf() modelsStore {
	st, ok := s.deps.Providers.(modelsStore)
	if !ok {
		return nil
	}
	return st
}

// ── catalog groups (upstreams/catalog.ts catalogGroups) ──

// catalogModel is one catalog entry as the panel maps it (TS
// CatalogModelView): id/displayName/context/maxOutput/reasoning/
// toolCall/effects + credits/billing presence.
type catalogModel struct {
	ID              string
	DisplayName     string
	ContextWindow   *int64
	MaxOutputTokens *int64
	Reasoning       *bool
	ToolCall        *bool
	EffortOptions   []string
	Credits         *float64
	Billing         *billingShape
	ModalitiesIn    []string
	ModalitiesOut   []string
}

// billingShape is the loose billing carrier (TS ModelBilling): mode +
// optional prices. Multipliers stay raw factors.
type billingShape struct {
	Mode                     string
	Unit                     string
	Currency                 string
	InputPerMillion          *float64
	OutputPerMillion         *float64
	CacheReadPerMillion      *float64
	CacheRetentionPerMillion *float64
	Credits                  *float64
	Multipliers              []float64
	Unknown                  bool
	Overridden               bool
}

// effectivePlatformCatalog computes the platform's model catalog in the
// fixed precedence order (no source switching by caller):
//
//  1. 人工元数据 override（整体最外层：字段覆盖 + 新增模型追加在后）
//  2. 平台行的源目录与 traits（上游报告 / 插件 models 钩子；只给已知字段）
//  3. 代码表（Go 侧当前没有开放平台代码表；模拟端由插件 models 钩子给出）
//  4. 共性表（仅当平台行 TraitsFromCommon 打开：只补前几层都没说的字段）
//     → 最小形状（只有 id/displayName）
//
// All backend faces (ListModels, ListUpstreams.models/modelCount, /health,
// routing/seeding) must read THIS computed result, not raw platform row JSON.
func (s *service) effectivePlatformCatalogMeta(
	ctx context.Context,
	st modelsStore,
	plat store.PlatformRow,
	accounts []store.ProviderRow,
) ([]catalogModel, int64, error) {
	kind := strings.ToLower(strings.TrimSpace(plat.Kind))
	if kind == "" && len(accounts) > 0 {
		kind = s.credentialKindOf(accounts[0])
	}
	parsed := parsePlatformModels(plat.Models)
	rowBase := dialectCatalogModels(parsed)
	base := rowBase
	if kind != "" && s.isPluginKind(kind) {
		catalogRow := syntheticPluginCatalogRow(plat)
		if len(accounts) > 0 {
			catalogRow = accounts[0]
		}
		base = mergeModelCatalogs(rowBase, s.pluginCatalogModels(ctx, kind, catalogRow))
	}
	if plat.TraitsFromCommon {
		for i := range base {
			applyCommonTraitsToModel(&base[i], base[i].ID)
		}
	}
	var overrides []overrideFields
	if st != nil {
		var err error
		overrides, err = s.readOverrides(ctx, st, plat.RouteAddress)
		if err != nil {
			return nil, 0, err
		}
	}
	return applyCatalogOverrides(base, overrides), parsed.FetchedAt, nil
}

// syntheticPluginCatalogRow builds the account-shaped row passed to a plugin's
// models hook when a plugin-kind platform has no accounts yet. The catalog is
// a property of the plugin and platform row, not of any credential; ID stays
// empty so no account scope is implied.
func syntheticPluginCatalogRow(plat store.PlatformRow) store.ProviderRow {
	return store.ProviderRow{
		Platform:         plat.RouteAddress,
		Kind:             plat.Kind,
		BaseURL:          plat.BaseURL,
		Label:            plat.Label,
		Headers:          plat.Headers,
		TraitsFromCommon: plat.TraitsFromCommon,
		PluginIDs:        append([]string(nil), plat.PluginIDs...),
		ModelsURL:        plat.ModelsURL,
		PluginID:         plat.PluginID,
		Bases:            plat.Bases,
		DefaultProtocol:  plat.DefaultProtocol,
		PlatformEnabled:  plat.Enabled,
	}
}

// pluginCatalogWithoutAccounts reports whether an enabled plugin-kind platform
// publishes its models() catalog even with no enabled account. Ordinary open
// platforms still require an enabled account.
func (s *service) pluginCatalogWithoutAccounts(plat store.PlatformRow) bool {
	return plat.Enabled && s.isPluginKind(plat.Kind)
}

// effectivePlatformCatalog is effectivePlatformCatalogMeta without the
// row fetched-at timestamp, for callers that only need the merged models
func (s *service) effectivePlatformCatalog(
	ctx context.Context,
	st modelsStore,
	plat store.PlatformRow,
	accounts []store.ProviderRow,
) ([]catalogModel, error) {
	models, _, err := s.effectivePlatformCatalogMeta(ctx, st, plat, accounts)
	return models, err
}

func catalogModelIDs(models []catalogModel) []string {
	out := make([]string, 0, len(models))
	for _, m := range models {
		if strings.TrimSpace(m.ID) != "" {
			out = append(out, m.ID)
		}
	}
	return out
}

// mergeModelCatalogs overlays plugin models onto the row-derived base:
// same-id plugin entries replace the base entry, plugin-only entries append.
func mergeModelCatalogs(base, overlay []catalogModel) []catalogModel {
	out := append([]catalogModel(nil), base...)
	idx := map[string]int{}
	for i, m := range out {
		idx[strings.ToLower(m.ID)] = i
	}
	for _, m := range overlay {
		key := strings.ToLower(m.ID)
		if i, ok := idx[key]; ok {
			out[i] = m
			continue
		}
		idx[key] = len(out)
		out = append(out, m)
	}
	return out
}

func (s *service) catalogGroupsOf(ctx context.Context, st modelsStore) (map[string][]catalogModel, error) {
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return nil, err
	}
	byID := map[string]store.PlatformRow{}
	for _, p := range platforms {
		byID[p.RouteAddress] = p
	}
	// first enabled account per platform (TS seen-set + enabled skip).
	firstAccount := map[string]store.ProviderRow{}
	order := []string{}
	for _, row := range providers {
		if !row.Enabled {
			continue
		}
		if _, ok := firstAccount[row.Platform]; ok {
			continue
		}
		prow, ok := byID[row.Platform]
		if !ok {
			continue // platform row gone: its models go nowhere (TS comment)
		}
		_ = prow
		firstAccount[row.Platform] = row
		order = append(order, row.Platform)
	}
	// Enabled plugin-kind platforms publish their models() catalog even
	// before an account exists; ordinary open platforms stay gated on an
	// enabled account above.
	for _, plat := range platforms {
		if _, ok := firstAccount[plat.RouteAddress]; ok {
			continue
		}
		if !s.pluginCatalogWithoutAccounts(plat) {
			continue
		}
		order = append(order, plat.RouteAddress)
	}
	out := map[string][]catalogModel{}
	for _, platform := range order {
		var accounts []store.ProviderRow
		if a, ok := firstAccount[platform]; ok {
			accounts = append(accounts, a)
		}
		models, err := s.effectivePlatformCatalog(ctx, st, byID[platform], accounts)
		if err != nil {
			return nil, err
		}
		if len(models) == 0 {
			continue
		}
		out[platform] = models
	}
	return out, nil
}

// catalogModelCountForPlatform is TS upstreamModelCount: the platform's
// computed catalog (kind models + overrides) for its first account. Used by
// ListUpstreams.modelCount so the panel's model counter and ListModels agree.
func (s *service) catalogModelCountForPlatform(ctx context.Context, st modelsStore, plat store.PlatformRow, accounts []store.ProviderRow) (int, error) {
	if len(accounts) == 0 && !s.pluginCatalogWithoutAccounts(plat) {
		return 0, nil
	}
	models, err := s.effectivePlatformCatalog(ctx, st, plat, accounts)
	if err != nil {
		return 0, err
	}
	return len(models), nil
}

// pluginCatalogModels calls the kind plugin's models hook (TS
// kind.models(row)). No hook / no plugin → empty (the platform simply
// publishes nothing through this face yet).
func (s *service) pluginCatalogModels(ctx context.Context, kind string, row store.ProviderRow) []catalogModel {
	caller, ok := s.deps.Plugins.(pluginCaller)
	if !ok || caller == nil {
		return nil
	}
	pluginID := resolvePluginID(s.deps.Plugins, row, kind)
	if pluginID == "" {
		return nil
	}
	raw, err := caller.CallForAccount(s.callCtxForRow(ctx, row), pluginID, row.ID, "models", map[string]any{
		"accountId": row.ID, "id": row.ID, "platform": row.Platform, "kind": kind,
	})
	if err != nil {
		return nil
	}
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
		// is visible regardless of which one the plugin emitted.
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

func (s *service) hasPlugin(id string) bool {
	if s.deps.Plugins == nil {
		return false
	}
	for _, p := range s.deps.Plugins.List() {
		if func() bool { _, ok := p.Manifest.PlatformEntryForKind(id); return ok }() || p.Manifest.ID == id {
			return true
		}
	}
	return false
}

// dialectCatalogModels reads the stored platform catalog (items +
// reported traits) into catalog models (TS open-platform kind
// models(): traits fields present only when upstream reported them).
func dialectCatalogModels(cat platformModelsJSON) []catalogModel {
	out := make([]catalogModel, 0, len(cat.Items))
	for _, id := range cat.Items {
		m := catalogModel{ID: id, DisplayName: id}
		if t, ok := cat.Traits[id]; ok {
			if v, ok := traitNumberVal(t["contextWindow"]); ok {
				iv := int64(v)
				m.ContextWindow = &iv
			}
			if v, ok := traitNumberVal(t["maxOutputTokens"]); ok {
				iv := int64(v)
				m.MaxOutputTokens = &iv
			}
			if v, ok := t["reasoning"].(bool); ok {
				b := v
				m.Reasoning = &b
			}
			if v, ok := t["toolCall"].(bool); ok {
				b := v
				m.ToolCall = &b
			}
			if v, ok := t["efforts"].([]any); ok {
				// An empty list is a written trait, not an absent one: keep
				// it non-nil so it still takes part in effort intersections
				// instead of looking unreported
				m.EffortOptions = []string{}
				for _, e := range v {
					if str, ok := e.(string); ok {
						m.EffortOptions = append(m.EffortOptions, str)
					}
				}
			}
			if in, ok := traitListOf(t, "modalitiesInput"); ok {
				m.ModalitiesIn = append([]string{}, in...)
			}
			if out, ok := traitListOf(t, "modalitiesOutput"); ok {
				m.ModalitiesOut = append([]string{}, out...)
			}
			if v, ok := traitNumberVal(t["credits"]); ok {
				f := v
				m.Credits = &f
			}
			if b := billingFromTraits(t); b != nil {
				m.Billing = b
			}
		}
		out = append(out, m)
	}
	return out
}

func traitNumberVal(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if n < 0 {
			return 0, false
		}
		return n, true
	case string:
		var f float64
		if _, err := fmt.Sscan(n, &f); err == nil && f >= 0 {
			return f, true
		}
	}
	return 0, false
}

func billingFromTraits(t modelTraits) *billingShape {
	raw, ok := t["billing"].(map[string]any)
	if !ok {
		return nil
	}
	b := &billingShape{}
	if s, ok := raw["mode"].(string); ok {
		b.Mode = s
	}
	if s, ok := raw["unit"].(string); ok {
		b.Unit = s
	}
	if s, ok := raw["currency"].(string); ok {
		b.Currency = s
	}
	num := func(key string) *float64 {
		if v, ok := raw[key].(float64); ok {
			f := v
			return &f
		}
		return nil
	}
	b.InputPerMillion = num("inputPerMillion")
	b.OutputPerMillion = num("outputPerMillion")
	b.CacheReadPerMillion = num("cacheReadPerMillion")
	b.CacheRetentionPerMillion = num("cacheRetentionPerMillion")
	if b.CacheRetentionPerMillion == nil {
		b.CacheRetentionPerMillion = num("cache_retention_per_million")
	}
	b.Credits = num("credits")
	if arr, ok := raw["multipliers"].([]any); ok {
		for _, e := range arr {
			if m, ok := e.(map[string]any); ok {
				if f, ok := m["factor"].(float64); ok {
					b.Multipliers = append(b.Multipliers, f)
				}
			} else if f, ok := e.(float64); ok {
				b.Multipliers = append(b.Multipliers, f)
			}
		}
	}
	if v, ok := raw["unknown"].(bool); ok {
		b.Unknown = v
	}
	if v, ok := raw["overridden"].(bool); ok {
		b.Overridden = v
	}
	return b
}

// ── overrides (TS readRow/writeRow/checkRow) ──

// overrideFields is TS ModelOverrideRow at the JSON seam: presence is
// the semantics (missing key = not written). Go maps keep that.
type overrideFields map[string]any

// readOverrideRows parses stored rows the TS readRow way: broken JSON
// → skipped; wrong-typed fields → treated as not written.
func readOverrideRows(rows []store.OverrideRow) []overrideFields {
	out := []overrideFields{}
	for _, r := range rows {
		if f := readOverrideRow(r.ModelID, r.Data); f != nil {
			out = append(out, f)
		}
	}
	return out
}

func readOverrideRow(id, data string) overrideFields {
	var raw map[string]any
	if err := json.Unmarshal([]byte(data), &raw); err != nil || raw == nil {
		return nil
	}
	out := overrideFields{"id": id}
	text := func(key string) string {
		if v, ok := raw[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		return ""
	}
	has := func(key string) bool { _, ok := raw[key]; return ok }
	if v := text("displayName"); v != "" {
		out["displayName"] = v
	}
	if v := text("protocol"); v != "" {
		out["protocol"] = v
	}
	if has("contextWindow") {
		if v, ok := raw["contextWindow"].(float64); ok {
			out["contextWindow"] = v
		}
	}
	if has("maxOutputTokens") {
		if v, ok := raw["maxOutputTokens"].(float64); ok {
			out["maxOutputTokens"] = v
		}
	}
	if v, ok := raw["reasoning"].(bool); ok {
		out["reasoning"] = v
	}
	if v, ok := raw["toolCall"].(bool); ok {
		out["toolCall"] = v
	}
	if arr, ok := raw["effortOptions"].([]any); ok {
		levels := []string{}
		for _, e := range arr {
			levels = append(levels, fmt.Sprintf("%v", e))
		}
		out["effortOptions"] = levels
	}
	if has("credits") {
		if v, ok := raw["credits"].(float64); ok {
			out["credits"] = v
		}
	}
	mode := text("billingMode")
	if mode == "none" || mode == "token" || mode == "multiplier" {
		out["billingMode"] = mode
	}
	currency := strings.ToUpper(text("billingCurrency"))
	if currency == "CNY" || currency == "USD" || currency == "CREDITS" {
		out["billingCurrency"] = currency
	}
	for _, key := range []string{
		"billingInputPerMillion", "billingOutputPerMillion",
		"billingCacheReadPerMillion", "billingCacheRetentionPerMillion",
		"billingMultiplier",
	} {
		if v, ok := raw[key].(float64); ok {
			out[key] = v
		}
	}
	return cleanOverrideRow(out)
}

// cleanOverrideRow is TS cleanRow, adjusted for the panel's new billing
// contract: a person may fill multiplier, token prices, cache readings and
// currency together, so every billing cell present is kept. A missing
// billing_mode is inferred from the cells instead of dropping them.
func cleanOverrideRow(row overrideFields) overrideFields {
	out := overrideFields{"id": row["id"]}
	if v, ok := row["displayName"].(string); ok && strings.TrimSpace(v) != "" {
		out["displayName"] = strings.TrimSpace(v)
	}
	// An empty or blank protocol means follow the platform default, so it
	// must not be written into the row at all
	if v, ok := row["protocol"].(string); ok && strings.TrimSpace(v) != "" {
		out["protocol"] = strings.TrimSpace(v)
	}
	for _, k := range []string{"contextWindow", "maxOutputTokens", "reasoning", "toolCall", "effortOptions", "credits"} {
		if v, ok := row[k]; ok {
			out[k] = v
		}
	}
	mode, _ := row["billingMode"].(string)
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = inferBillingMode(row)
	}
	if mode != "" {
		out["billingMode"] = mode
	}
	if v, ok := row["billingCurrency"].(string); ok && strings.TrimSpace(v) != "" {
		out["billingCurrency"] = strings.ToUpper(strings.TrimSpace(v))
	}
	for _, k := range []string{
		"billingInputPerMillion", "billingOutputPerMillion",
		"billingCacheReadPerMillion", "billingCacheRetentionPerMillion",
		"billingMultiplier",
	} {
		if v, ok := row[k]; ok && v != nil {
			out[k] = v
		}
	}
	return out
}

// inferBillingMode is the no-mode fallback: token prices/currency/cache
// retention say token billing; otherwise a multiplier says multiplier billing.
func inferBillingMode(row overrideFields) string {
	for _, k := range []string{
		"billingCurrency", "billingInputPerMillion", "billingOutputPerMillion",
		"billingCacheReadPerMillion", "billingCacheRetentionPerMillion",
	} {
		v, ok := row[k]
		if !ok || v == nil {
			continue
		}
		if s, isString := v.(string); isString && strings.TrimSpace(s) == "" {
			continue
		}
		return "token"
	}
	if v, ok := row["billingMultiplier"]; ok && v != nil {
		return "multiplier"
	}
	return ""
}

// writeOverrideRow is TS writeRow: only written fields, id on the column.
func writeOverrideRow(row overrideFields) string {
	out := map[string]any{}
	for k, v := range row {
		if k == "id" || v == nil {
			continue
		}
		out[k] = v
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func (s *service) readOverrides(ctx context.Context, st modelsStore, platformID string) ([]overrideFields, error) {
	rows, err := st.ListOverrides(ctx, platformID)
	if err != nil {
		return nil, err
	}
	return readOverrideRows(rows), nil
}

// applyCatalogOverrides is TS mergeModelOverrides over the read side:
// override fields replace written-with fields; models only the
// override names are appended (minimal shape + stated fields).
func applyCatalogOverrides(base []catalogModel, overrides []overrideFields) []catalogModel {
	if len(overrides) == 0 {
		return append([]catalogModel(nil), base...)
	}
	byID := map[string]overrideFields{}
	for _, o := range overrides {
		id, _ := o["id"].(string)
		byID[strings.ToLower(id)] = o
	}
	out := []catalogModel{}
	known := map[string]bool{}
	for _, m := range base {
		known[strings.ToLower(m.ID)] = true
		if o, ok := byID[strings.ToLower(m.ID)]; ok {
			out = append(out, withOverrideCatalog(m, o))
		} else {
			out = append(out, m)
		}
	}
	for _, o := range overrides {
		id, _ := o["id"].(string)
		if id == "" || known[strings.ToLower(id)] {
			continue
		}
		out = append(out, catalogFromOverride(o, id))
	}
	return out
}

func withOverrideCatalog(base catalogModel, o overrideFields) catalogModel {
	m := base
	if v, ok := o["displayName"].(string); ok {
		m.DisplayName = v
	}
	if v, ok := o["contextWindow"].(float64); ok {
		iv := int64(v)
		m.ContextWindow = &iv
	}
	if v, ok := o["maxOutputTokens"].(float64); ok {
		iv := int64(v)
		m.MaxOutputTokens = &iv
	}
	if v, ok := o["reasoning"].(bool); ok {
		b := v
		m.Reasoning = &b
	}
	if v, ok := o["toolCall"].(bool); ok {
		b := v
		m.ToolCall = &b
	}
	if arr, ok := o["effortOptions"].([]string); ok {
		m.EffortOptions = append([]string{}, arr...)
	}
	if v, ok := o["credits"].(float64); ok {
		f := v
		m.Credits = &f
	}
	if b := billingFromOverrideFields(o); b != nil {
		m.Billing = b
	}
	return m
}

func catalogFromOverride(o overrideFields, id string) catalogModel {
	display := id
	if v, ok := o["displayName"].(string); ok {
		display = v
	}
	m := catalogModel{ID: id, DisplayName: display}
	if v, ok := o["contextWindow"].(float64); ok {
		iv := int64(v)
		m.ContextWindow = &iv
	}
	if v, ok := o["maxOutputTokens"].(float64); ok {
		iv := int64(v)
		m.MaxOutputTokens = &iv
	}
	if v, ok := o["reasoning"].(bool); ok {
		b := v
		m.Reasoning = &b
	}
	if v, ok := o["toolCall"].(bool); ok {
		b := v
		m.ToolCall = &b
	}
	if arr, ok := o["effortOptions"].([]string); ok {
		m.EffortOptions = append([]string{}, arr...)
	}
	if v, ok := o["credits"].(float64); ok {
		f := v
		m.Credits = &f
	}
	m.Billing = billingFromOverrideFields(o)
	return m
}

// billingFromOverrideFields is the override-side billing shape. Missing
// billing_mode is inferred (token cells first, then multiplier); explicit
// mode is respected, including "none" = not charged. Every present cell is
// carried, so simultaneous price and multiplier fields are not dropped.
func billingFromOverrideFields(o overrideFields) *billingShape {
	if o == nil {
		return nil
	}
	mode, _ := o["billingMode"].(string)
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = inferBillingMode(o)
	}
	if mode == "" {
		return nil
	}
	switch mode {
	case "none", "token", "multiplier":
	default:
		return nil
	}
	b := &billingShape{Mode: mode, Overridden: true}
	if c, ok := o["billingCurrency"].(string); ok {
		b.Currency = strings.ToUpper(strings.TrimSpace(c))
	}
	num := func(key string) *float64 {
		switch v := o[key].(type) {
		case float64:
			f := v
			return &f
		case int64:
			f := float64(v)
			return &f
		}
		return nil
	}
	b.InputPerMillion = num("billingInputPerMillion")
	b.OutputPerMillion = num("billingOutputPerMillion")
	b.CacheReadPerMillion = num("billingCacheReadPerMillion")
	b.CacheRetentionPerMillion = num("billingCacheRetentionPerMillion")
	b.Credits = num("billingMultiplier")
	return b
}

// ── checkRow validation (model-overrides.ts) ──

func checkOverrideRow(position int, row overrideFields, seen map[string]int, bases map[string]string) (overrideFields, error) {
	written, _ := row["id"].(string)
	modelID := strings.TrimSpace(written)
	if written == "" {
		return nil, modelErr(codeModelIDMissing, connect.CodeInvalidArgument,
			fmt.Sprintf("entry %d has no model id", position))
	}
	if modelID == "" {
		return nil, modelErr(codeModelIDMissing, connect.CodeInvalidArgument,
			fmt.Sprintf("entry %d has a blank model id", position))
	}
	folded := strings.ToLower(modelID)
	if earlier, ok := seen[folded]; ok {
		return nil, modelErr(codeModelIDDuplicate, connect.CodeInvalidArgument,
			fmt.Sprintf("entry %d and entry %d are the same model id (case only): %s", position, earlier, modelID))
	}
	for _, field := range []string{"contextWindow", "maxOutputTokens"} {
		if v, present := row[field]; present {
			f, ok := v.(float64)
			if !ok || f != float64(int64(f)) {
				return nil, modelErr(codeModelNumberInvalid, connect.CodeInvalidArgument,
					fmt.Sprintf("entry %d %s is not an integer: %v", position, field, v))
			}
			if f < 0 || f > int32Max {
				return nil, modelErr(codeModelNumberOutOfRange, connect.CodeInvalidArgument,
					fmt.Sprintf("entry %d %s is out of 0..%d: %v", position, field, int32Max, v))
			}
		}
	}
	if v, present := row["credits"]; present {
		f, ok := v.(float64)
		if !ok || f < 0 {
			return nil, modelErr(codeModelCreditsInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("entry %d credits is not a non-negative number: %v", position, v))
		}
	}
	// A written protocol must name a base the platform actually serves,
	// otherwise resolution would silently fall back to the platform
	// default and the override would look applied while doing nothing
	if v, present := row["protocol"]; present {
		proto, isText := v.(string)
		if !isText {
			return nil, modelErr(codeModelOverrideProtocolInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("entry %d protocol is not text: %v", position, v))
		}
		if proto = strings.TrimSpace(proto); proto != "" {
			if len(bases) == 0 {
				return nil, modelErr(codeModelOverrideProtocolInvalid, connect.CodeInvalidArgument,
					fmt.Sprintf("entry %d protocol %q cannot be honored: the platform has no protocol bases", position, proto))
			}
			if _, ok := bases[proto]; !ok {
				return nil, modelErr(codeModelOverrideProtocolInvalid, connect.CodeInvalidArgument,
					fmt.Sprintf("entry %d protocol %q is not one of the platform bases", position, proto))
			}
		}
	}
	if problem := billingOverrideProblem(row); problem != "" {
		return nil, modelErr(codeModelBillingInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("entry %d %s", position, problem))
	}
	seen[folded] = position
	cleaned := overrideFields{"id": modelID}
	for k, v := range row {
		if k != "id" {
			cleaned[k] = v
		}
	}
	return cleanOverrideRow(cleaned), nil
}

func billingOverrideProblem(o overrideFields) string {
	if mode, ok := o["billingMode"].(string); ok && mode != "" {
		if mode != "none" && mode != "token" && mode != "multiplier" {
			return fmt.Sprintf("billing mode is not one of none/token/multiplier: %s", mode)
		}
	}
	if cur, ok := o["billingCurrency"].(string); ok && cur != "" {
		c := strings.ToUpper(strings.TrimSpace(cur))
		if c != "CNY" && c != "USD" && c != "CREDITS" {
			return fmt.Sprintf("billing currency is not CNY/USD/CREDITS: %s", cur)
		}
	}
	for _, field := range []string{
		"billingInputPerMillion", "billingOutputPerMillion",
		"billingCacheReadPerMillion", "billingCacheRetentionPerMillion",
		"billingMultiplier",
	} {
		if v, present := o[field]; present {
			f, ok := v.(float64)
			if !ok || f < 0 {
				return fmt.Sprintf("billing %s is not a non-negative number: %v", field, v)
			}
		}
	}
	return ""
}

func modelErr(codeName string, cc connect.Code, detail string) error {
	return adminErr(codeName, cc, detail)
}

// overrideMessageToRow is TS modelOverrideRow (service/model-view.ts):
// presence-preserved conversion from the wire message.
func overrideMessageToRow(msg *adminv1.ModelOverride) overrideFields {
	if msg == nil {
		return overrideFields{"id": ""}
	}
	row := overrideFields{"id": msg.GetId()}
	if msg.DisplayName != nil {
		row["displayName"] = *msg.DisplayName
	}
	if msg.ContextWindow != nil {
		row["contextWindow"] = float64(*msg.ContextWindow)
	}
	if msg.MaxOutputTokens != nil {
		row["maxOutputTokens"] = float64(*msg.MaxOutputTokens)
	}
	if msg.Reasoning != nil {
		row["reasoning"] = *msg.Reasoning
	}
	if msg.ToolCall != nil {
		row["toolCall"] = *msg.ToolCall
	}
	if msg.EffortOptions != nil {
		row["effortOptions"] = append([]string(nil), msg.EffortOptions.GetLevels()...)
	}
	if msg.Credits != nil {
		row["credits"] = *msg.Credits
	}
	if msg.BillingMode != nil {
		row["billingMode"] = *msg.BillingMode
	}
	if msg.BillingCurrency != nil {
		row["billingCurrency"] = *msg.BillingCurrency
	}
	if msg.BillingInputPerMillion != nil {
		row["billingInputPerMillion"] = *msg.BillingInputPerMillion
	}
	if msg.BillingOutputPerMillion != nil {
		row["billingOutputPerMillion"] = *msg.BillingOutputPerMillion
	}
	if msg.BillingCacheReadPerMillion != nil {
		row["billingCacheReadPerMillion"] = *msg.BillingCacheReadPerMillion
	}
	if msg.BillingCacheRetentionPerMillion != nil {
		row["billingCacheRetentionPerMillion"] = *msg.BillingCacheRetentionPerMillion
	}
	if msg.BillingMultiplier != nil {
		row["billingMultiplier"] = *msg.BillingMultiplier
	}
	if msg.Protocol != nil {
		row["protocol"] = *msg.Protocol
	}
	return row
}

// overrideRowToMessage is TS modelOverrideMessage.
func overrideRowToMessage(row overrideFields) *adminv1.ModelOverride {
	id, _ := row["id"].(string)
	out := &adminv1.ModelOverride{Id: id}
	if v, ok := row["displayName"].(string); ok {
		out.DisplayName = &v
	}
	if v, ok := row["contextWindow"].(float64); ok {
		iv := int32(v)
		out.ContextWindow = &iv
	}
	if v, ok := row["maxOutputTokens"].(float64); ok {
		iv := int32(v)
		out.MaxOutputTokens = &iv
	}
	if v, ok := row["reasoning"].(bool); ok {
		out.Reasoning = &v
	}
	if v, ok := row["toolCall"].(bool); ok {
		out.ToolCall = &v
	}
	if arr, ok := row["effortOptions"].([]string); ok {
		out.EffortOptions = &adminv1.EffortList{Levels: append([]string(nil), arr...)}
	}
	if v, ok := row["credits"].(float64); ok {
		out.Credits = &v
	}
	if v, ok := row["billingMode"].(string); ok {
		out.BillingMode = &v
	}
	if v, ok := row["billingCurrency"].(string); ok {
		out.BillingCurrency = &v
	}
	if v, ok := row["billingInputPerMillion"].(float64); ok {
		out.BillingInputPerMillion = &v
	}
	if v, ok := row["billingOutputPerMillion"].(float64); ok {
		out.BillingOutputPerMillion = &v
	}
	if v, ok := row["billingCacheReadPerMillion"].(float64); ok {
		out.BillingCacheReadPerMillion = &v
	}
	if v, ok := row["billingCacheRetentionPerMillion"].(float64); ok {
		out.BillingCacheRetentionPerMillion = &v
	}
	if v, ok := row["billingMultiplier"].(float64); ok {
		out.BillingMultiplier = &v
	}
	if v, ok := row["protocol"].(string); ok {
		out.Protocol = &v
	}
	return out
}

func billingToProto(b *billingShape) *adminv1.ModelBilling {
	if b == nil {
		return nil
	}
	out := &adminv1.ModelBilling{
		Mode: b.Mode, Currency: b.Currency, Unknown: b.Unknown, Overridden: b.Overridden,
		Multipliers: append([]float64(nil), b.Multipliers...),
	}
	if b.InputPerMillion != nil {
		out.InputPerMillion = b.InputPerMillion
	}
	if b.OutputPerMillion != nil {
		out.OutputPerMillion = b.OutputPerMillion
	}
	if b.CacheReadPerMillion != nil {
		out.CacheReadPerMillion = b.CacheReadPerMillion
	}
	if b.CacheRetentionPerMillion != nil {
		out.CacheRetentionPerMillion = b.CacheRetentionPerMillion
	}
	if b.Credits != nil {
		out.Credits = b.Credits
	}
	return out
}

// billingFromProto converts the wire billing shape back to the internal one.
// Exists so every field (including the cache-retention cell) survives a
// proto round trip instead of only surviving proto generation.
func billingFromProto(p *adminv1.ModelBilling) *billingShape {
	if p == nil {
		return nil
	}
	return &billingShape{
		Mode:                     p.GetMode(),
		Currency:                 p.GetCurrency(),
		InputPerMillion:          p.InputPerMillion,
		OutputPerMillion:         p.OutputPerMillion,
		CacheReadPerMillion:      p.CacheReadPerMillion,
		CacheRetentionPerMillion: p.CacheRetentionPerMillion,
		Credits:                  p.Credits,
		Multipliers:              append([]float64(nil), p.GetMultipliers()...),
		Unknown:                  p.GetUnknown(),
		Overridden:               p.GetOverridden(),
	}
}

// ── platform availability (blockers reduced) ──

// groupAvailability is the store-computable part of TS
// PlatformAvailability: does the platform have accounts, are any
// enabled, does any enabled account carry a usable inference
// credential, is anyone cooling. Health-snapshot subtleties
// (credential rejected/expired/queued/logging-in) need the snapshot
// order and stay UNKNOWN here — recorded deviation.
type groupAvailability struct {
	Exists       bool
	HasEnabled   bool
	HasCred      bool
	OutOfCredits bool
	Cooling      map[string]store.CooldownRow
	Rows         []store.ProviderRow
}

func (g groupAvailability) usable() bool {
	return g.Exists && g.HasEnabled && g.HasCred && !g.OutOfCredits
}

func (s *service) availabilityOf(platform string, providers []store.ProviderRow, platforms map[string]store.PlatformRow, cooldowns map[string]store.CooldownRow, credOf func(string) bool, exhaustedOf func(string) bool) groupAvailability {
	_, exists := platforms[platform]
	// Plugin-declared platforms exist as code even without a row (their
	// manifest is loaded from any source). A group is a platform when its
	// row exists OR a loaded plugin manifest owns the id.
	if !exists && pluginOwnsPlatformID(s.deps.Plugins, platform) {
		exists = true
	}
	g := groupAvailability{Exists: exists, Cooling: cooldowns}
	for _, r := range providers {
		if r.Platform != platform {
			continue
		}
		g.Rows = append(g.Rows, r)
		if !r.Enabled {
			continue
		}
		g.HasEnabled = true
		if credOf != nil && credOf(r.ID) {
			g.HasCred = true
		}
	}
	// OutOfCredits: at least one enabled account AND every enabled account
	// reports quota exhausted (design §3.3) — HasCred stays true (the
	// credential is fine, the balance is not), usable() flips.
	if g.HasEnabled && g.HasCred && exhaustedOf != nil {
		allExhausted := true
		for _, r := range g.Rows {
			if !r.Enabled {
				continue
			}
			if !exhaustedOf(r.ID) {
				allExhausted = false
				break
			}
		}
		g.OutOfCredits = allExhausted
	}
	return g
}

// targetBlockerOf is TS targetBlocker reduced to store facts:
// unknown group / no account rows or all off → UPSTREAM_DISABLED;
// enabled but no credential → NO_CREDENTIAL; else usable.
func targetBlockerOf(t store.AggregateTargetRow, av groupAvailability) adminv1.UnpublishedReason {
	if !av.Exists {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UPSTREAM_DISABLED
	}
	if len(av.Rows) == 0 || !av.HasEnabled {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UPSTREAM_DISABLED
	}
	if !av.HasCred {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_NO_CREDENTIAL
	}
	return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED
}

// effectiveTargetsOf lists the targets a model can actually route to
// under the same rule routing uses: a schedule model routes only through
// its rules and fallback, so stored group targets never count here
func effectiveTargetsOf(m store.AggregateModelRow) []store.AggregateTargetRow {
	if m.Strategy == "schedule" {
		out := []store.AggregateTargetRow{}
		for _, r := range m.ScheduleRules {
			out = append(out, r.Target)
		}
		if m.ScheduleFallback != nil {
			out = append(out, *m.ScheduleFallback)
		}
		return out
	}
	return append([]store.AggregateTargetRow(nil), m.Targets...)
}

func graphOf(models []store.AggregateModelRow) map[string]store.AggregateModelRow {
	graph := make(map[string]store.AggregateModelRow, len(models))
	for _, m := range models {
		graph[m.ID] = m
	}
	return graph
}

func targetRowKey(t store.AggregateTargetRow) string {
	if t.TargetModel != "" {
		return "@model\x00" + t.TargetModel
	}
	return targetKeyOf(t.Group, t.UpstreamModel)
}

// leafTargetsOf expands nested and schedule targets down to direct
// platform targets, cutting cycles and missing or disabled children silently: this
// is a display/read model, routing has its own loud cycle error.
func leafTargetsOf(m store.AggregateModelRow, graph map[string]store.AggregateModelRow, visited map[string]bool) []store.AggregateTargetRow {
	if visited[m.ID] {
		return nil
	}
	visited[m.ID] = true
	var out []store.AggregateTargetRow
	for _, t := range effectiveTargetsOf(m) {
		if !t.Enabled {
			continue
		}
		if t.TargetModel == "" {
			out = append(out, t)
			continue
		}
		child, ok := graph[t.TargetModel]
		if !ok || !child.Enabled {
			continue
		}
		out = append(out, leafTargetsOf(child, graph, visited)...)
	}
	return out
}

// targetBlockerOfRow is targetBlockerOf extended over nested targets: a
// nested target is blocked exactly when its child has no usable target,
// and the child's first blocker explains why.
func targetBlockerOfRow(t store.AggregateTargetRow, availOf func(string) groupAvailability, graph map[string]store.AggregateModelRow, visited map[string]bool) adminv1.UnpublishedReason {
	if t.TargetModel == "" {
		return targetBlockerOf(t, availOf(t.Group))
	}
	if visited[t.TargetModel] {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UPSTREAM_DISABLED
	}
	child, ok := graph[t.TargetModel]
	if !ok || !child.Enabled {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UPSTREAM_DISABLED
	}
	visited[t.TargetModel] = true
	defer delete(visited, t.TargetModel)
	return unpublishedReasonOf(child, availOf, graph, visited)
}

func modelHasUsableTarget(m store.AggregateModelRow, availOf func(string) groupAvailability, graph map[string]store.AggregateModelRow, visited map[string]bool) bool {
	for _, t := range effectiveTargetsOf(m) {
		if !t.Enabled {
			continue
		}
		if t.TargetModel != "" {
			if visited[t.TargetModel] {
				continue
			}
			child, ok := graph[t.TargetModel]
			if !ok || !child.Enabled {
				continue
			}
			visited[t.TargetModel] = true
			usable := modelHasUsableTarget(child, availOf, graph, visited)
			delete(visited, t.TargetModel)
			if usable {
				return true
			}
			continue
		}
		av := availOf(t.Group)
		if targetBlockerOf(t, av) == adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED && av.usable() {
			return true
		}
	}
	return false
}
func unpublishedReasonOf(m store.AggregateModelRow, availOf func(string) groupAvailability, graph map[string]store.AggregateModelRow, visited map[string]bool) adminv1.UnpublishedReason {
	if visited == nil {
		visited = map[string]bool{m.ID: true}
	}
	if !m.Enabled {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_DISABLED
	}
	effective := effectiveTargetsOf(m)
	if len(effective) == 0 {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_NO_TARGET
	}
	var first adminv1.UnpublishedReason = adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED
	anyEnabled := false
	for _, t := range effective {
		if !t.Enabled {
			continue
		}
		anyEnabled = true
		b := targetBlockerOfRow(t, availOf, graph, visited)
		if b == adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED {
			// A nested target whose child exists but has no usable leaf
			// reports the child's blocker through targetBlockerOfRow, so
			// UNSPECIFIED here means a direct target passed the blocker
			// facts; the usable() half (credits/cooling) is the caller's
			// published verdict in the TS shape too.
			return adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED
		}
		if first == adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED {
			first = b
		}
	}
	if !anyEnabled {
		return adminv1.UnpublishedReason_UNPUBLISHED_REASON_TARGET_DISABLED
	}
	return first
}
func targetKeyOf(group, upstreamModel string) string {
	return group + "\x00" + upstreamModel
}

func currentTargetKeyOf(m store.AggregateModelRow, availOf func(string) groupAvailability, graph map[string]store.AggregateModelRow) string {
	type cand struct {
		key    string
		weight int64
	}
	var cands []cand
	for _, t := range effectiveTargetsOf(m) {
		if !t.Enabled {
			continue
		}
		if t.TargetModel != "" {
			child, ok := graph[t.TargetModel]
			if !ok || !child.Enabled {
				continue
			}
			if !modelHasUsableTarget(child, availOf, graph, map[string]bool{m.ID: true}) {
				continue
			}
			cands = append(cands, cand{targetRowKey(t), t.Weight})
			continue
		}
		av := availOf(t.Group)
		if targetBlockerOf(t, av) != adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED {
			continue
		}
		if !av.usable() {
			continue
		}
		cands = append(cands, cand{targetKeyOf(t.Group, t.UpstreamModel), t.Weight})
	}
	if len(cands) == 0 {
		return ""
	}
	sort.SliceStable(cands, func(i, j int) bool { return cands[i].weight > cands[j].weight })
	return cands[0].key
}

// effectiveMetadata computes the inherited view (TS publishedModels
// effective): stored value wins; effort falls back by length; the rest
// by presence over the targets' catalog facts (min context/maxOutput,
// reasoning/toolCall only when every target agrees true... TS
// aggregateCatalog semantics: min for numbers, AND for bools, union
// intersect for efforts).
func effectiveMetadata(m store.AggregateModelRow, groups map[string][]catalogModel, graph map[string]store.AggregateModelRow) *adminv1.ModelMetadata {
	eff := &adminv1.ModelMetadata{}
	var cw, mo *int64
	var reasoning, toolCall *bool
	efforts := []string(nil)
	seenAny := false
	for _, t := range leafTargetsOf(m, graph, map[string]bool{}) {
		for _, cm := range groups[t.Group] {
			if cm.ID != t.UpstreamModel {
				continue
			}
			seenAny = true
			if cm.ContextWindow != nil {
				if cw == nil || *cm.ContextWindow < *cw {
					v := *cm.ContextWindow
					cw = &v
				}
			}
			if cm.MaxOutputTokens != nil {
				if mo == nil || *cm.MaxOutputTokens < *mo {
					v := *cm.MaxOutputTokens
					mo = &v
				}
			}
			if cm.Reasoning != nil {
				if reasoning == nil {
					b := *cm.Reasoning
					reasoning = &b
				} else {
					*reasoning = *reasoning && *cm.Reasoning
				}
			}
			if cm.ToolCall != nil {
				if toolCall == nil {
					b := *cm.ToolCall
					toolCall = &b
				} else {
					*toolCall = *toolCall && *cm.ToolCall
				}
			}
			efforts = intersectStrings(efforts, cm.EffortOptions, seenAny)
			break
		}
	}
	if m.ContextWindow != nil {
		v := int32(*m.ContextWindow)
		eff.ContextWindow = &v
	} else if cw != nil {
		v := int32(*cw)
		eff.ContextWindow = &v
	}
	if m.MaxOutputTokens != nil {
		v := int32(*m.MaxOutputTokens)
		eff.MaxOutputTokens = &v
	} else if mo != nil {
		v := int32(*mo)
		eff.MaxOutputTokens = &v
	}
	if m.Reasoning != nil {
		eff.Reasoning = m.Reasoning
	} else if reasoning != nil {
		eff.Reasoning = reasoning
	}
	if m.ToolCall != nil {
		eff.ToolCall = m.ToolCall
	} else if toolCall != nil {
		eff.ToolCall = toolCall
	}
	if len(m.EffortOptions) > 0 {
		eff.EffortOptions = append([]string(nil), m.EffortOptions...)
	} else {
		eff.EffortOptions = append([]string(nil), efforts...)
	}
	return eff
}

func intersectStrings(a, b []string, first bool) []string {
	if a == nil && first {
		// first target seeds; subsequent intersect.
	}
	if a == nil {
		return append([]string(nil), b...)
	}
	set := map[string]bool{}
	for _, s := range b {
		set[s] = true
	}
	out := []string{}
	for _, s := range a {
		if set[s] {
			out = append(out, s)
		}
	}
	return out
}

// publishedToProto is TS publishedModels().map(...) per model.
func (s *service) publishedToProto(ctx context.Context, st modelsStore, m store.AggregateModelRow, groups map[string][]catalogModel, usage []store.AggregateUsageRow, availOf func(string) groupAvailability, graph map[string]store.AggregateModelRow) *adminv1.PublishedModel {
	if graph == nil {
		graph = map[string]store.AggregateModelRow{m.ID: m}
	}
	reason := unpublishedReasonOf(m, availOf, graph, nil)
	published := reason == adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED
	current := currentTargetKeyOf(m, availOf, graph)
	out := &adminv1.PublishedModel{
		Id: m.ID, DisplayName: m.DisplayName, Enabled: m.Enabled,
		Published:     published,
		Strategy:      m.Strategy,
		EffortOptions: append([]string(nil), m.EffortOptions...),
		UpdatedAt:     m.UpdatedAt.UnixMilli(),
		Effective:     effectiveMetadata(m, groups, graph),
	}
	if !published {
		r := reason
		out.UnpublishedReason = &r
	}
	if m.ContextWindow != nil {
		v := int32(*m.ContextWindow)
		out.ContextWindow = &v
	}
	if m.MaxOutputTokens != nil {
		v := int32(*m.MaxOutputTokens)
		out.MaxOutputTokens = &v
	}
	if m.Reasoning != nil {
		out.Reasoning = m.Reasoning
	}
	if m.ToolCall != nil {
		out.ToolCall = m.ToolCall
	}
	usageByKey := map[string]store.AggregateUsageRow{}
	for _, u := range usage {
		usageByKey[u.ModelID+"\x00"+u.Group+"\x00"+u.UpstreamModel] = u
	}
	// Schedule models expose only their rules and fallback on the wire,
	// matching what routing consults, so legacy stored targets stay hidden
	protoTargets := m.Targets
	if m.Strategy == "schedule" {
		protoTargets = nil
	}
	for _, t := range protoTargets {
		pt := &adminv1.PublishedTarget{
			GroupName: t.Group, UpstreamModel: t.UpstreamModel, TargetModel: t.TargetModel,
			Weight: int32(t.Weight), Enabled: t.Enabled,
		}
		if t.TargetModel != "" {
			// Nested usage is recorded under the top model id against the
			// leaf platform target, so sum the child's leaves back up.
			if child, ok := graph[t.TargetModel]; ok {
				for _, leaf := range leafTargetsOf(child, graph, map[string]bool{m.ID: true}) {
					if u, ok := usageByKey[m.ID+"\x00"+leaf.Group+"\x00"+leaf.UpstreamModel]; ok {
						pt.Requests += u.Requests
						pt.Failed += u.Failed
					}
				}
			}
		} else if u, ok := usageByKey[m.ID+"\x00"+t.Group+"\x00"+t.UpstreamModel]; ok {
			pt.Requests = u.Requests
			pt.Failed = u.Failed
		}
		pt.Current = t.Enabled && current == targetRowKey(t)
		var av groupAvailability
		var base adminv1.UnpublishedReason
		if t.TargetModel != "" {
			base = targetBlockerOfRow(t, availOf, graph, map[string]bool{m.ID: true})
			blocked := t.Enabled && base != adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED
			if child, ok := graph[t.TargetModel]; ok && t.Enabled && !blocked {
				blocked = !modelHasUsableTarget(child, availOf, graph, map[string]bool{m.ID: true})
			}
			pt.Blocked = blocked
			if blocked {
				switch base {
				case adminv1.UnpublishedReason_UNPUBLISHED_REASON_NO_CREDENTIAL:
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_NO_CREDENTIAL
				case adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED:
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_UNKNOWN
				default:
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_UPSTREAM_DISABLED
				}
			}
			out.Targets = append(out.Targets, pt)
			continue
		}
		av = availOf(t.Group)
		base = targetBlockerOf(t, av)
		blocked := t.Enabled && (base != adminv1.UnpublishedReason_UNPUBLISHED_REASON_UNSPECIFIED || !av.usable())
		pt.Blocked = blocked
		if blocked {
			switch base {
			case adminv1.UnpublishedReason_UNPUBLISHED_REASON_UPSTREAM_DISABLED:
				pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_UPSTREAM_DISABLED
			case adminv1.UnpublishedReason_UNPUBLISHED_REASON_NO_CREDENTIAL:
				pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_NO_CREDENTIAL
			default:
				// 额度用尽不摘模型（TS targetBlocker：那是「现在接不了」，
				// 不是「没有这个模型」）——走 TargetBlocker 的额度用尽档。
				if av.OutOfCredits {
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_OUT_OF_CREDITS
				} else {
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_UNKNOWN
				}
			}
			// Cooling facts when every account of the group is cooling:
			// recoversAt is the earliest cooldown end (TS platformCooling
			// reduced). When someone is usable the platform layer is fine.
			if !av.usable() && len(av.Rows) > 0 {
				earliest := int64(0)
				allCooling := true
				reasonWord := ""
				for _, r := range av.Rows {
					if !r.Enabled {
						continue
					}
					cd, ok := av.Cooling[r.ID]
					if !ok || cd.UntilMs <= 0 {
						allCooling = false
						break
					}
					if earliest == 0 || cd.UntilMs < earliest {
						earliest = cd.UntilMs
					}
					reasonWord = cd.Reason
				}
				if allCooling && earliest > 0 {
					pt.Blocker = adminv1.TargetBlocker_TARGET_BLOCKER_COOLING
					pt.BlockerReason = reasonWord
					pt.RecoversAtMs = earliest
				}
			}
		}
		out.Targets = append(out.Targets, pt)
	}
	for _, r := range m.ScheduleRules {
		rule := &adminv1.ScheduleRule{Start: r.Start, End: r.End, Target: &adminv1.PublishedTarget{
			GroupName: r.Target.Group, UpstreamModel: r.Target.UpstreamModel, TargetModel: r.Target.TargetModel,
			Weight: int32(r.Target.Weight), Enabled: r.Target.Enabled,
		}}
		for _, d := range r.Weekdays {
			rule.Weekdays = append(rule.Weekdays, int32(d))
		}
		out.ScheduleRules = append(out.ScheduleRules, rule)
	}
	if m.ScheduleFallback != nil {
		out.ScheduleFallback = &adminv1.PublishedTarget{
			GroupName: m.ScheduleFallback.Group, UpstreamModel: m.ScheduleFallback.UpstreamModel, TargetModel: m.ScheduleFallback.TargetModel,
			Weight: int32(m.ScheduleFallback.Weight), Enabled: m.ScheduleFallback.Enabled,
		}
	}
	return out
}

// availabilityResolver answers groupAvailability with a credential
// probe: any enabled account carrying an inference credential counts
// (TS usable rows need a credential that can infer). Quota snapshots
// (quota:<accountId> rows) feed the out-of-credits judgement (design ﾧ3.3).
func (s *service) availabilityResolver(ctx context.Context, st modelsStore) (func(string) groupAvailability, error) {
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return nil, err
	}
	byID := map[string]store.PlatformRow{}
	for _, p := range platforms {
		byID[p.RouteAddress] = p
	}
	cooldowns, err := st.Cooldowns(ctx)
	if err != nil {
		return nil, err
	}
	credCache := map[string]bool{}
	credOf := func(accountID string) bool {
		if v, ok := credCache[accountID]; ok {
			return v
		}
		v := s.accountHasInferenceCredential(ctx, accountID)
		credCache[accountID] = v
		return v
	}
	// quotaExhaustedOf reads one account's quota snapshot (design ﾧ3.3):
	// no snapshot = "don't know" = not exhausted.
	quotaReader, _ := st.(benefitsStore)
	exhaustedOf := func(accountID string) bool {
		if quotaReader == nil {
			return false
		}
		return quotaExhausted(quotaProbeOf(ctx, quotaReader, accountID))
	}
	cache := map[string]groupAvailability{}
	return func(platform string) groupAvailability {
		if g, ok := cache[platform]; ok {
			return g
		}
		g := s.availabilityOf(platform, providers, byID, cooldowns, credOf, exhaustedOf)
		cache[platform] = g
		return g
	}, nil
}

// accountHasInferenceCredential reports whether the account carries a
// present inference slot (session present / api_key non-empty).
func (s *service) accountHasInferenceCredential(ctx context.Context, accountID string) bool {
	st := s.accountStoreOf()
	if st == nil {
		return false
	}
	row, found, err := st.GetProvider(ctx, accountID)
	if err != nil || !found {
		return false
	}
	creds, err := s.accountCredentials(ctx, st, row)
	if err != nil {
		return false
	}
	for _, c := range creds {
		if c.Inference && c.Present {
			return true
		}
	}
	return false
}

// ── ListPublishedModels ──

func (s *service) ListPublishedModels(
	ctx context.Context,
	req *connect.Request[adminv1.ListPublishedModelsRequest],
) (*connect.Response[adminv1.ListPublishedModelsResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	models, err := st.ListAggregateModels(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	groups, err := s.catalogGroupsOf(ctx, st)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	usage, err := st.ListAggregateUsage(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	availOf, err := s.availabilityResolver(ctx, st)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	out := &adminv1.ListPublishedModelsResponse{Models: []*adminv1.PublishedModel{}}
	graph := graphOf(models)
	for _, m := range models {
		out.Models = append(out.Models, s.publishedToProto(ctx, st, m, groups, usage, availOf, graph))
	}
	return connect.NewResponse(out), nil
}

// ── SavePublishedModel ──

// nestedTargetNote: a target may now name another published model
// (target_model) instead of a platform group. Save rejects unknown
// children, self-references, cycles and chains deeper than maxNest;
// pipeline expansion enforces the same bound at resolve time. Direct
// targets keep the plain group+upstreamModel mapping.
const (
	maxNest         = 8
	nestedRefStates = "nested targets expand in pipeline; save validates the graph"
)

// publishedTargetRow validates one wire target's shape and converts it:
// a nested target names a published model and must not also carry a
// platform group or upstream model, a direct target needs an upstream
// model. The caller adds position/weight ordering context.
func publishedTargetRow(id string, pos int, t *adminv1.PublishedTarget) (store.AggregateTargetRow, error) {
	if t == nil {
		return store.AggregateTargetRow{}, modelErr(codeModelHasNoTarget, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s target %d is missing", id, pos))
	}
	nested := strings.TrimSpace(t.GetTargetModel())
	if nested != "" {
		if strings.TrimSpace(t.GetGroupName()) != "" || strings.TrimSpace(t.GetUpstreamModel()) != "" {
			return store.AggregateTargetRow{}, modelErr(codeModelNestedInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("model %s target %d (%s) is nested and must not carry a platform group or upstream model", id, pos, nested))
		}
		return store.AggregateTargetRow{TargetModel: nested, Weight: int64(t.GetWeight()), Position: int64(pos - 1), Enabled: t.GetEnabled()}, nil
	}
	group := strings.TrimSpace(t.GetGroupName())
	if group == "" {
		// An empty group would collide on the legacy target key and then
		// be skipped silently at resolve time, so refuse it at save time
		return store.AggregateTargetRow{}, modelErr(codeModelHasNoTarget, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s target %d has no platform group", id, pos))
	}
	up := strings.TrimSpace(t.GetUpstreamModel())
	if up == "" {
		return store.AggregateTargetRow{}, modelErr(codeModelMissingUpstream, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s target %d (%s) has no upstream model", id, pos, group))
	}
	return store.AggregateTargetRow{Group: group, UpstreamModel: up, Weight: int64(t.GetWeight()), Position: int64(pos - 1), Enabled: t.GetEnabled()}, nil
}

// validateNestedGraph checks every nested reference of the proposed model
// against the catalogue with the proposal itself overlaid: unknown child
// and self-reference first, then cycle and depth over the whole graph so
// a cycle created two hops downstream is still refused at save time.
func validateNestedGraph(id string, proposed store.AggregateModelRow, existing []store.AggregateModelRow) error {
	existingGraph := graphOf(existing)
	graph := graphOf(existing)
	graph[id] = proposed
	for _, t := range effectiveTargetsOf(proposed) {
		if t.TargetModel == "" {
			continue
		}
		if t.TargetModel == id {
			return modelErr(codeModelNestedCycle, connect.CodeInvalidArgument,
				fmt.Sprintf("model %s must not target itself", id))
		}
		if _, ok := existingGraph[t.TargetModel]; !ok {
			return modelErr(codeModelNestedInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("model %s targets unknown nested model %s", id, t.TargetModel))
		}
	}
	var depthOf func(mid string, path map[string]bool) (int, bool)
	depthOf = func(mid string, path map[string]bool) (int, bool) {
		if path[mid] {
			return 0, true
		}
		m, ok := graph[mid]
		if !ok {
			return 0, false
		}
		path[mid] = true
		defer delete(path, mid)
		best := 0
		for _, t := range effectiveTargetsOf(m) {
			if t.TargetModel == "" {
				continue
			}
			d, cycle := depthOf(t.TargetModel, path)
			if cycle {
				return 0, true
			}
			if d+1 > best {
				best = d + 1
			}
		}
		return best, false
	}
	depth, cycle := depthOf(id, map[string]bool{})
	if cycle {
		return modelErr(codeModelNestedCycle, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s is part of a nested target cycle", id))
	}
	if depth > maxNest {
		return modelErr(codeModelNestedTooDeep, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s nests %d levels deep, over the limit %d", id, depth, maxNest))
	}
	return nil
}

func (s *service) SavePublishedModel(
	ctx context.Context,
	req *connect.Request[adminv1.SavePublishedModelRequest],
) (*connect.Response[adminv1.SavePublishedModelResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	model := req.Msg.GetModel()
	if model == nil {
		return nil, modelErr(codeModelNotGiven, connect.CodeInvalidArgument, "request has no model")
	}
	id := strings.TrimSpace(model.GetId())
	if id == "" {
		return nil, modelErr(codeModelIDMissing, connect.CodeInvalidArgument, "model id is empty")
	}
	strategy := model.GetStrategy()
	if strategy != "fallback" && strategy != "balance" && strategy != "schedule" {
		strategy = "single"
	}
	targetsIn := model.GetTargets()
	if strategy == "schedule" && len(targetsIn) > 0 {
		// Schedule routing reads only rules plus fallback, so a stored
		// target list would silently disagree with the wire read-back
		return nil, modelErr(codeModelScheduleInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s uses schedule and must not carry stored targets", id))
	}
	if len(targetsIn) == 0 && strategy != "schedule" {
		return nil, modelErr(codeModelHasNoTarget, connect.CodeInvalidArgument,
			fmt.Sprintf("model %s has no target", id))
	}
	sorted := append([]*adminv1.PublishedTarget(nil), targetsIn...)
	sort.SliceStable(sorted, func(i, j int) bool {
		return sorted[i].GetWeight() > sorted[j].GetWeight()
	})
	targets := make([]store.AggregateTargetRow, 0, len(sorted))
	for i, t := range sorted {
		row, terr := publishedTargetRow(id, i+1, t)
		if terr != nil {
			return nil, terr
		}
		// TS: enabled defaults true (target.enabled !== false); on the
		// wire a plain bool cannot differ from false, so the panel's
		// stored-row read-back already carries the real value. wire
		// false is taken as disabled.
		targets = append(targets, row)
	}
	counts := map[string]int{}
	for _, t := range targets {
		counts[targetRowKey(t)]++
	}
	for _, t := range targets {
		k := targetRowKey(t)
		if counts[k] >= 2 {
			return nil, modelErr(codeModelDuplicateTarget, connect.CodeInvalidArgument,
				fmt.Sprintf("duplicate target %s/%s (appears %d times)", t.Group, t.UpstreamModel, counts[k]))
		}
	}
	var scheduleRules []store.AggregateScheduleRuleRow
	var scheduleFallback *store.AggregateTargetRow
	if strategy == "schedule" {
		rulesIn := model.GetScheduleRules()
		if len(rulesIn) == 0 {
			return nil, modelErr(codeModelScheduleInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("model %s uses schedule but has no schedule rules", id))
		}
		if model.GetScheduleFallback() == nil {
			return nil, modelErr(codeModelScheduleInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("model %s uses schedule but has no fallback target", id))
		}
		for i, r := range rulesIn {
			var weekdays []int
			for _, d := range r.GetWeekdays() {
				weekdays = append(weekdays, int(d))
			}
			rule := store.AggregateScheduleRuleRow{Weekdays: weekdays, Start: strings.TrimSpace(r.GetStart()), End: strings.TrimSpace(r.GetEnd())}
			if problem := pipeline.ValidateScheduleRule(rule); problem != "" {
				return nil, modelErr(codeModelScheduleInvalid, connect.CodeInvalidArgument,
					fmt.Sprintf("model %s schedule rule %d: %s", id, i+1, problem))
			}
			targetRow, terr := publishedTargetRow(id, i+1, r.GetTarget())
			if terr != nil {
				return nil, terr
			}
			rule.Target = targetRow
			scheduleRules = append(scheduleRules, rule)
		}
		fallbackRow, terr := publishedTargetRow(id, 0, model.GetScheduleFallback())
		if terr != nil {
			return nil, terr
		}
		scheduleFallback = &fallbackRow
	}
	// Unlisted-in-catalog targets are saved as given (TS decision:
	// the catalog is not a complete service list); the reply notes them.
	groups, _ := s.catalogGroupsOf(ctx, st)
	var unlisted []string
	for _, t := range targets {
		gmodels, ok := groups[t.Group]
		if !ok || len(gmodels) == 0 {
			continue
		}
		found := false
		for _, cm := range gmodels {
			if strings.EqualFold(cm.ID, t.UpstreamModel) {
				found = true
				break
			}
		}
		if !found {
			unlisted = append(unlisted, t.Group+"/"+t.UpstreamModel)
		}
	}
	row := store.AggregateModelRow{
		ID: id, DisplayName: firstNonEmpty(model.GetDisplayName(), id),
		Enabled: model.GetEnabled(), Strategy: strategy, Targets: targets,
	}
	if model.ContextWindow != nil && *model.ContextWindow != 0 {
		v := int64(*model.ContextWindow)
		row.ContextWindow = &v
	}
	if model.MaxOutputTokens != nil && *model.MaxOutputTokens != 0 {
		v := int64(*model.MaxOutputTokens)
		row.MaxOutputTokens = &v
	}
	if model.Reasoning != nil {
		row.Reasoning = model.Reasoning
	}
	if model.ToolCall != nil {
		row.ToolCall = model.ToolCall
	}
	if len(model.GetEffortOptions()) > 0 {
		row.EffortOptions = append([]string(nil), model.GetEffortOptions()...)
	}
	row.ScheduleRules = scheduleRules
	row.ScheduleFallback = scheduleFallback
	existingModels, lerr := st.ListAggregateModels(ctx)
	if lerr != nil {
		return nil, connect.NewError(connect.CodeInternal, lerr)
	}
	if err := validateNestedGraph(id, row, existingModels); err != nil {
		return nil, err
	}
	if err := st.SaveAggregateModel(ctx, row); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	_ = unlisted // note rides the log in TS; the wire has no message cell here
	return connect.NewResponse(&adminv1.SavePublishedModelResponse{Id: id}), nil
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

// ── DeletePublishedModel ──

func (s *service) DeletePublishedModel(
	ctx context.Context,
	req *connect.Request[adminv1.DeletePublishedModelRequest],
) (*connect.Response[adminv1.DeletePublishedModelResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	if _, found, err := st.GetAggregateModel(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if !found {
		return connect.NewResponse(&adminv1.DeletePublishedModelResponse{
			Ok: false, Message: fmt.Sprintf("没有这个模型：%s", id),
		}), nil
	}
	if err := st.DeleteAggregateModel(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.DeletePublishedModelResponse{
		Ok: true, Message: fmt.Sprintf("已删除 %s", id),
	}), nil
}

// ── ListModels ──

func (s *service) ListModels(
	ctx context.Context,
	req *connect.Request[adminv1.ListModelsRequest],
) (*connect.Response[adminv1.ListModelsResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	groups, err := s.catalogGroupsOf(ctx, st)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	out := &adminv1.ListModelsResponse{Models: []*adminv1.CatalogModel{}}
	platformOrder := []string{}
	for platform := range groups {
		platformOrder = append(platformOrder, platform)
	}
	sort.Strings(platformOrder)
	for _, platform := range platformOrder {
		if upstreamID != "" && platform != upstreamID {
			continue
		}
		for _, m := range groups[platform] {
			cm := &adminv1.CatalogModel{Id: m.ID, DisplayName: m.DisplayName}
			if m.ContextWindow != nil {
				cm.ContextWindow = int32(*m.ContextWindow)
			}
			if m.MaxOutputTokens != nil {
				cm.MaxOutputTokens = int32(*m.MaxOutputTokens)
			}
			if m.Reasoning != nil {
				cm.Reasoning = *m.Reasoning
			}
			if m.ToolCall != nil {
				cm.ToolCall = *m.ToolCall
			}
			cm.EffortOptions = append([]string(nil), m.EffortOptions...)
			if m.Credits != nil {
				cm.Credits = m.Credits
			}
			if b := billingToProto(m.Billing); b != nil {
				cm.Billing = b
			}
			out.Models = append(out.Models, cm)
		}
	}
	return connect.NewResponse(out), nil
}

// ── Model overrides RPCs ──

func (s *service) ListModelOverrides(
	ctx context.Context,
	req *connect.Request[adminv1.ListModelOverridesRequest],
) (*connect.Response[adminv1.ListModelOverridesResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return connect.NewResponse(&adminv1.ListModelOverridesResponse{Overrides: []*adminv1.ModelOverride{}}), nil
	}
	platformID := strings.TrimSpace(req.Msg.GetPlatformId())
	out := &adminv1.ListModelOverridesResponse{Overrides: []*adminv1.ModelOverride{}}
	if platformID == "" {
		return connect.NewResponse(out), nil
	}
	rows, err := s.readOverrides(ctx, st, platformID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	for _, r := range rows {
		out.Overrides = append(out.Overrides, overrideRowToMessage(r))
	}
	return connect.NewResponse(out), nil
}

func (s *service) SetModelOverrides(
	ctx context.Context,
	req *connect.Request[adminv1.SetModelOverridesRequest],
) (*connect.Response[adminv1.SetModelOverridesResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	platformID := strings.TrimSpace(req.Msg.GetPlatformId())
	if platformID == "" {
		return nil, modelErr(codePlatformIDMissing, connect.CodeInvalidArgument, "platform id is empty")
	}
	plat, found, err := st.GetPlatformFull(ctx, platformID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		if _, ok := s.manifestForPlatform(platformID); !ok {
			return nil, modelErr(codePlatformNotFound, connect.CodeNotFound,
				fmt.Sprintf("no platform %s", platformID))
		}
	}
	// A manifest platform has no platform row and therefore no bases, so a
	// written protocol there is rejected by checkOverrideRow just like a
	// platform row whose bases are empty
	bases := map[string]string{}
	for proto := range plat.Bases {
		bases[strings.TrimSpace(proto)] = plat.Bases[proto]
	}
	seen := map[string]int{}
	rows := make([]store.OverrideRow, 0, len(req.Msg.GetOverrides()))
	for i, msg := range req.Msg.GetOverrides() {
		cleaned, err := checkOverrideRow(i+1, overrideMessageToRow(msg), seen, bases)
		if err != nil {
			return nil, err
		}
		id, _ := cleaned["id"].(string)
		rows = append(rows, store.OverrideRow{PlatformID: platformID, ModelID: id, Data: writeOverrideRow(cleaned)})
	}
	if err := st.UpsertOverrides(ctx, platformID, rows); err != nil {
		return nil, modelErr(codeOverrideWriteFailed, connect.CodeInternal,
			fmt.Sprintf("write overrides of %s failed: %s", platformID, err.Error()))
	}
	return connect.NewResponse(&adminv1.SetModelOverridesResponse{}), nil
}

func (s *service) DeleteModelOverride(
	ctx context.Context,
	req *connect.Request[adminv1.DeleteModelOverrideRequest],
) (*connect.Response[adminv1.DeleteModelOverrideResponse], error) {
	st := s.modelsStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: model face not wired"))
	}
	platformID := strings.TrimSpace(req.Msg.GetPlatformId())
	if platformID == "" {
		return nil, modelErr(codePlatformIDMissing, connect.CodeInvalidArgument, "platform id is empty")
	}
	modelID := strings.TrimSpace(req.Msg.GetModelId())
	if modelID == "" {
		return nil, modelErr(codeModelIDMissing, connect.CodeInvalidArgument, "model id is empty")
	}
	if _, found, err := st.GetPlatformFull(ctx, platformID); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if !found {
		if _, ok := s.manifestForPlatform(platformID); !ok {
			return nil, modelErr(codePlatformNotFound, connect.CodeNotFound,
				fmt.Sprintf("no platform %s", platformID))
		}
	}
	n, err := st.DeleteOverride(ctx, platformID, modelID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if n == 0 {
		return nil, modelErr(codeOverrideNotFound, connect.CodeNotFound,
			fmt.Sprintf("platform %s has no override for %s", platformID, modelID))
	}
	return connect.NewResponse(&adminv1.DeleteModelOverrideResponse{}), nil
}

// modelsRPCsAnchor keeps the unused constants referenced (vet).
var (
	_ = maxNest
	_ = nestedRefStates
)
