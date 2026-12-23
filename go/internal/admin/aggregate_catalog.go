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
// merge (TS applyModelOverrides).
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

// overrideLister is the optional store read face for platform_model_override.
type overrideLister interface {
	ListOverrides(ctx context.Context, platformID string) ([]store.OverrideRow, error)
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
		kind = "openai"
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
	overridesByPlat := map[string]map[string]overrideFields{}
	if ol, ok := st.(overrideLister); ok {
		for id := range platByID {
			rows, oerr := ol.ListOverrides(ctx, id)
			if oerr != nil {
				slog.Warn("[CATALOG] 模型覆盖读不到（按平台不可用处理）", "platform", id, "error", oerr.Error())
				serving[id] = false
				continue
			}
			parsed := readOverrideRows(rows)
			if len(parsed) == 0 {
				continue
			}
			m := map[string]overrideFields{}
			for _, o := range parsed {
				if oid, _ := o["id"].(string); oid != "" {
					m[strings.ToLower(oid)] = o
				}
			}
			overridesByPlat[id] = m
		}
	}
	graph := graphOf(models)
	out := []AggregateCatalogEntry{}
	for _, m := range models {
		if !m.Enabled {
			continue
		}
		if e, ok := aggregateEntryOf(m, serving, platByID, overridesByPlat, graph); ok {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func traitsFor(traits map[string]modelTraits, model string) modelTraits {
	if tr, ok := traits[model]; ok {
		return tr
	}
	want := strings.ToLower(strings.TrimSpace(model))
	for k, tr := range traits {
		if strings.ToLower(strings.TrimSpace(k)) == want {
			return tr
		}
	}
	return nil
}

// overrideBillingOf keeps the aggregate-catalog seam on the same billing
// conversion as the override surface: inferred modes and every price cell
// (including cache retention) must agree between the two reads.
func overrideBillingOf(o overrideFields) *billingShape {
	return billingFromOverrideFields(o)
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

// aggregateEntryOf merges one model row over its reachable targets'
// platform catalog traits (with platform_model_override merged in).
// ok=false when no target is reachable (TS targets.length === 0).
func aggregateEntryOf(m store.AggregateModelRow, serving map[string]bool, platByID map[string]store.PlatformRow, overridesByPlat map[string]map[string]overrideFields, graph map[string]store.AggregateModelRow) (AggregateCatalogEntry, bool) {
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
	parsedCache := map[string]platformModelsJSON{}

	for _, t := range leafTargetsOf(m, graph, map[string]bool{}) {
		if !serving[t.Group] {
			continue
		}
		plat, exists := platByID[t.Group]
		if !exists {
			continue
		}
		if e.OwnedBy == "" {
			e.OwnedBy = t.Group
		}
		parsed, ok := parsedCache[t.Group]
		if !ok {
			parsed = parsePlatformModels(plat.Models)
			parsedCache[t.Group] = parsed
		}
		if e.Created == 0 {
			e.Created = parsed.FetchedAt / 1000
		}
		traits := traitsFor(parsed.Traits, t.UpstreamModel)
		if traits != nil {
			cp := modelTraits{}
			for k, v := range traits {
				cp[k] = v
			}
			traits = cp
		} else {
			traits = modelTraits{}
		}
		if plat.TraitsFromCommon {
			// 第 4 层共性表：只补前几层（行 traits/代码表）都没说的字段，
			// 随后第 1 层人工 override 仍在下面最后覆盖。
			applyCommonTraitsToTraits(traits, t.UpstreamModel)
		}
		var ov overrideFields
		if om := overridesByPlat[t.Group]; om != nil {
			ov = om[strings.ToLower(strings.TrimSpace(t.UpstreamModel))]
		}
		if ov != nil {
			for _, k := range []string{"contextWindow", "maxOutputTokens", "reasoning", "toolCall", "effortOptions"} {
				if v, ok := ov[k]; ok {
					if k == "effortOptions" {
						traits["efforts"] = v
					} else {
						traits[k] = v
					}
				}
			}
			if ob := overrideBillingOf(ov); ob != nil && billingChosen == nil {
				billingChosen = ob
			}
		}
		if billingChosen == nil && traits["billing"] != nil {
			if b := billingFromTraits(traits); b != nil {
				billingChosen = b
			}
		}
		if v, ok := traitNumOf(traits, "contextWindow"); ok && v > 0 {
			contexts = append(contexts, v)
		}
		if v, ok := traitNumOf(traits, "maxOutputTokens"); ok && v > 0 {
			outputs = append(outputs, v)
		}
		if v, ok := traitBoolOf(traits, "reasoning"); ok && v {
			reasoningAny = true
		}
		// TS found.every(m => m.toolCall): a missing trait is falsy, so
		// all-of only stays true when every reachable target reports it.
		if v, ok := traitBoolOf(traits, "toolCall"); !ok || !v {
			toolCallAll = false
		}
		// TS efforts filter: any reporting target's list (including an empty
		// list) takes part in the intersection.
		if v, ok := traitListOf(traits, "efforts"); ok {
			effortLists = append(effortLists, v)
		}
		// TS modalities: the first target that reported a modalities object
		// supplies the whole object.
		if !modalitiesTaken {
			in, hasIn := traitListOf(traits, "modalitiesInput")
			out, hasOut := traitListOf(traits, "modalitiesOutput")
			if hasIn || hasOut {
				modalitiesTaken = true
				if hasIn && len(in) > 0 {
					e.ModalitiesIn = in
				}
				if hasOut && len(out) > 0 {
					e.ModalitiesOut = out
				}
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

func traitNumOf(t modelTraits, key string) (float64, bool) {
	switch n := t[key].(type) {
	case float64:
		return n, true
	case int64:
		return float64(n), true
	case int:
		return float64(n), true
	}
	return 0, false
}

func traitBoolOf(t modelTraits, key string) (bool, bool) {
	v, ok := t[key].(bool)
	return v, ok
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
