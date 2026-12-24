// aggregate_catalog.go — the root-route /v1/models read face over the
// published-model tables (TS aggregateCatalog, lib/router/catalog.ts).
//
// Reachability follows TS availability.serving: the target is enabled, its
// platform row exists with a registered kind, and the platform has an enabled
// account whose credential is usable (or unreadable — unknown counts as
// serving). Metadata follows aggregateCatalog: the model row's overrides win;
// otherwise the targets' platform catalog traits merge — context and output
// take the smallest promised number, reasoning is any-of, toolCall is all-of,
// efforts intersect (an empty list participates in the intersection and
// collapses it), modalities come whole from the first reporting target,
// billing becomes the OpenAI cost shape and only an explicit token price is
// emitted. Platform model overrides wrap the platform catalogue before the
// The effective catalog (effectivePlatformCatalogMeta) merges each target
// platform's row traits, plugin models() hook, common traits and manual
// overrides before the aggregate merge below reads them
package admin

import (
	"context"
	"log/slog"
	"sort"
	"strings"

	"agentfacade/internal/kinds"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// AggregateCatalogEntry is one published model's merged facts for the
// root /v1/models listing (TS AggregateEntry → openAIEntry/anthropicEntry).
type AggregateCatalogEntry struct {
	ID              string
	Display         string
	OwnedBy         string // first reachable target's platform (group)
	Created         int64  // epoch seconds; 0 = process start (renderer)
	Reasoning       bool
	ToolCall        bool
	ContextWindow   int64    // 0 = unknown
	MaxOutputTokens int64    // 0 = unknown
	Efforts         []string // nil = no known tiers (not "off only")
	ModalitiesIn    []string
	ModalitiesOut   []string
	Cost            map[string]any // TS costOf(billing); nil = unknown/absent
}

// catalogKindRegistered mirrors TS kindOf(kind) registration: dialect kinds,
// simulated-client presets and the open-platform kinds.
func catalogKindRegistered(kind string) bool {
	// Go platform rows may carry legacy gemini/vendor kinds; IsKnown accepts
	// them while IsRegistered stays the strict TS kindOf lookup.
	return kinds.IsKnown(kind)
}

// platformServing is TS availability.serving.length > 0: an enabled account
// whose inference credential is ok or unreadable (unknown counts as serving
// for reachability; missing/expired do not). The shared pipeline verdict
// keeps /v1/models reachability and routing in step.
func (s *service) platformServing(ctx context.Context, p store.PlatformRow, provs []store.ProviderRow) bool {
	if !catalogKindRegistered(p.Kind) {
		return false
	}
	var reader pipeline.AccountKeyReader
	if st, ok := s.deps.Providers.(accountStore); ok {
		reader = st
	}
	kind := p.Kind
	if strings.TrimSpace(kind) == "" {
		kind = openPlatformKindName
	}
	now := pipeline.NowMs()
	for _, row := range provs {
		if !row.Enabled {
			continue
		}
		v := pipeline.CredentialVerdictOf(ctx, reader, kind, row.ID, now)
		if v == "ok" || v == "unknown" {
			return true
		}
	}
	return false
}

// ListAggregateCatalog builds the root-route listing from the store. A
// store read failure logs and answers nil — the listing face never 500s
// the directory (same discipline as ListSeededModels).
func (s *service) ListAggregateCatalog(ctx context.Context) []AggregateCatalogEntry {
	st := s.platformStoreOf()
	if st == nil {
		return nil
	}
	models, err := st.ListAggregateModels(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 聚合模型读不到", "error", err.Error())
		return nil
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 平台行读不到（聚合目录）", "error", err.Error())
		return nil
	}
	provs, err := st.ListProviders(ctx)
	if err != nil {
		slog.Warn("[CATALOG] 账号行读不到（聚合目录）", "error", err.Error())
		return nil
	}
	byPlatformProvs := map[string][]store.ProviderRow{}
	for _, p := range provs {
		byPlatformProvs[p.Platform] = append(byPlatformProvs[p.Platform], p)
	}
	platByID := map[string]store.PlatformRow{}
	for _, p := range plats {
		platByID[p.RouteAddress] = p
	}
	serving := map[string]bool{}
	for id, p := range platByID {
		serving[id] = s.platformServing(ctx, p, byPlatformProvs[id])
	}
	// The merge reads each serving platform's effective catalog — the same
	// computed result ListModels returns (row traits, plugin models() hook,
	// common traits, then overrides) — so a plugin-kind platform with an
	// empty row still contributes its hook traits instead of looking traitless
	var ms modelsStore
	if v, ok := st.(modelsStore); ok {
		ms = v
	}
	catalogs := map[string][]catalogModel{}
	fetchedAts := map[string]int64{}
	for id, p := range platByID {
		if !serving[id] {
			continue
		}
		var acct []store.ProviderRow
		for _, row := range byPlatformProvs[id] {
			if row.Enabled {
				acct = []store.ProviderRow{row}
				break
			}
		}
		computed, fetchedAt, cerr := s.effectivePlatformCatalogMeta(ctx, ms, p, acct)
		if cerr != nil {
			slog.Warn("[CATALOG] 模型覆盖读不到（按平台不可用处理）", "platform", id, "error", cerr.Error())
			serving[id] = false
			continue
		}
		catalogs[id] = computed
		fetchedAts[id] = fetchedAt
	}
	graph := graphOf(models)
	out := []AggregateCatalogEntry{}
	for _, m := range models {
		if !m.Enabled {
			continue
		}
		if e, ok := aggregateEntryOf(m, serving, catalogs, fetchedAts, graph); ok {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// costMapOf is TS costOf(billing): only token-priced billing with an explicit
// input or output price emits cost; unknown sides stay absent.
func costMapOf(b *billingShape) map[string]any {
	if b == nil || b.Mode != "token" || b.Unknown {
		return nil
	}
	input, output, cacheRead := b.InputPerMillion, b.OutputPerMillion, b.CacheReadPerMillion
	if input == nil && output == nil {
		return nil
	}
	text := map[string]any{}
	inputSide := map[string]any{}
	if input != nil {
		inputSide["price"] = *input
	}
	if cacheRead != nil {
		inputSide["cache"] = map[string]any{"read": *cacheRead}
	}
	if len(inputSide) > 0 {
		text["input"] = inputSide
	}
	if output != nil {
		text["output"] = map[string]any{"price": *output}
	}
	return map[string]any{"text": text}
}

// catalogModelFor finds one upstream model in a platform's effective
// catalog: exact id first, then the trimmed case-folded match the loose
// traits map used to get, so stored ids differing only in case still merge
func catalogModelFor(models []catalogModel, upstream string) (catalogModel, bool) {
	for _, cm := range models {
		if cm.ID == upstream {
			return cm, true
		}
	}
	want := strings.ToLower(strings.TrimSpace(upstream))
	for _, cm := range models {
		if strings.ToLower(strings.TrimSpace(cm.ID)) == want {
			return cm, true
		}
	}
	return catalogModel{}, false
}

// aggregateEntryOf merges one model row over its reachable targets'
// effective catalog facts (row traits, plugin models() hook, common
// traits and overrides already merged by effectivePlatformCatalogMeta).
// ok=false when no target is reachable (TS targets.length === 0).
func aggregateEntryOf(m store.AggregateModelRow, serving map[string]bool, catalogs map[string][]catalogModel, fetchedAts map[string]int64, graph map[string]store.AggregateModelRow) (AggregateCatalogEntry, bool) {
	e := AggregateCatalogEntry{ID: m.ID, Display: m.DisplayName}
	if e.Display == "" {
		e.Display = m.ID
	}
	var contexts, outputs []float64
	var effortLists [][]string
	reasoningAny := false
	toolCallAll := true
	modalitiesTaken := false
	var billingChosen *billingShape

	for _, t := range leafTargetsOf(m, graph, map[string]bool{}) {
		if !serving[t.Group] {
			continue
		}
		// OwnedBy and Created follow the first reachable target even when
		// the effective catalog has no entry for its upstream model: the
		// model still publishes, with the missing trait reading false
		if e.OwnedBy == "" {
			e.OwnedBy = t.Group
		}
		if e.Created == 0 {
			e.Created = fetchedAts[t.Group] / 1000
		}
		cm, found := catalogModelFor(catalogs[t.Group], t.UpstreamModel)
		if !found {
			toolCallAll = false
			continue
		}
		if billingChosen == nil && cm.Billing != nil {
			billingChosen = cm.Billing
		}
		if cm.ContextWindow != nil && *cm.ContextWindow > 0 {
			contexts = append(contexts, float64(*cm.ContextWindow))
		}
		if cm.MaxOutputTokens != nil && *cm.MaxOutputTokens > 0 {
			outputs = append(outputs, float64(*cm.MaxOutputTokens))
		}
		if cm.Reasoning != nil && *cm.Reasoning {
			reasoningAny = true
		}
		// TS found.every(m => m.toolCall): a missing trait is falsy, so
		// all-of only stays true when every reachable target reports it.
		if cm.ToolCall == nil || !*cm.ToolCall {
			toolCallAll = false
		}
		// TS efforts filter: any reporting target's list (including an
		// empty list) takes part in the intersection. A non-nil list is
		// the effective catalog's "reported" marker here.
		if cm.EffortOptions != nil {
			effortLists = append(effortLists, cm.EffortOptions)
		}
		// TS modalities: the first target that reported a modalities
		// object supplies the whole object.
		if !modalitiesTaken && (cm.ModalitiesIn != nil || cm.ModalitiesOut != nil) {
			modalitiesTaken = true
			if len(cm.ModalitiesIn) > 0 {
				e.ModalitiesIn = cm.ModalitiesIn
			}
			if len(cm.ModalitiesOut) > 0 {
				e.ModalitiesOut = cm.ModalitiesOut
			}
		}
	}
	if e.OwnedBy == "" {
		return e, false
	}
	e.Cost = costMapOf(billingChosen)
	// 模型行覆盖优先，targets 合并语义兜底（aggregateCatalog）。
	if m.ContextWindow != nil && *m.ContextWindow > 0 {
		e.ContextWindow = *m.ContextWindow
	} else if len(contexts) > 0 {
		e.ContextWindow = int64(minNumber(contexts))
	}
	if m.MaxOutputTokens != nil && *m.MaxOutputTokens > 0 {
		e.MaxOutputTokens = *m.MaxOutputTokens
	} else if len(outputs) > 0 {
		e.MaxOutputTokens = int64(minNumber(outputs))
	}
	if m.Reasoning != nil {
		e.Reasoning = *m.Reasoning
	} else {
		e.Reasoning = reasoningAny
	}
	if m.ToolCall != nil {
		e.ToolCall = *m.ToolCall
	} else {
		e.ToolCall = toolCallAll
	}
	e.Efforts = publishedEfforts(m.Reasoning, m.EffortOptions, commonEfforts(effortLists))
	return e, true
}

func traitListOf(t modelTraits, key string) ([]string, bool) {
	switch arr := t[key].(type) {
	case []string:
		return arr, true
	case []any:
		out := []string{}
		for _, e := range arr {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out, true
	}
	return nil, false
}

func minNumber(vs []float64) float64 {
	m := vs[0]
	for _, v := range vs[1:] {
		if v < m {
			m = v
		}
	}
	return m
}

// commonEfforts is TS aggregateCatalog's reduce intersection: the tiers
// every reporting target supports (nil when none reported).
func commonEfforts(lists [][]string) []string {
	if len(lists) == 0 {
		return nil
	}
	cur := append([]string{}, lists[0]...)
	for _, nxt := range lists[1:] {
		keep := []string{}
		for _, v := range cur {
			for _, w := range nxt {
				if v == w {
					keep = append(keep, v)
					break
				}
			}
		}
		cur = keep
	}
	return cur
}

// publishedEfforts is TS publishedEfforts: a row saying reasoning=false
// publishes no tiers; empty row efforts inherit the targets' common
// tiers; every known tier list leads with "off" exactly once.
func publishedEfforts(rowReasoning *bool, rowEfforts, common []string) []string {
	if rowReasoning != nil && !*rowReasoning {
		return nil
	}
	tiers := rowEfforts
	if len(tiers) == 0 {
		tiers = common
	}
	if len(tiers) == 0 {
		return nil
	}
	out := []string{"off"}
	for _, t := range tiers {
		if t != "off" {
			out = append(out, t)
		}
	}
	return out
}
