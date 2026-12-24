package admin

// web_tool_providers.go — the panel face for web_search providers: which
// providers are enabled, whether they take part in the aggregated call and
// in which order. All of that state lives in the web_tool_provider table;
// neither an environment variable nor a config key can override it, so a
// panel change is the change the next web_search call dispatches with.
//
// The catalogue is synced on every read and write: ids with no row yet get
// their seed (the six zero-credential defaults enabled, everything else
// disabled), and a legacy WEB_TOOLS_SEARCH_PROVIDERS /
// WEB_TOOLS_<ID>_AGGREGATE config row found at sync time migrates into the
// table and is deleted in the same transaction.
// Every sync catalogue unions in the webSearch ids of all registered
// plugin rows (active or off), so the legacy keys are only ever deleted by
// a sync that saw every registered plugin.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// Machine codes for the WebToolProvider RPCs, carried in the buddy-error
// header like every other admin error code.
const (
	codeWebToolProviderUnknown      = "WEB_TOOL_PROVIDER_UNKNOWN"
	codeWebToolProviderOrderInvalid = "WEB_TOOL_PROVIDER_ORDER_INVALID"
	codeWebToolProviderWriteFailed  = "WEB_TOOL_PROVIDER_WRITE_FAILED"
)

// webToolProviderSyncStore is the store face the catalogue sync and the
// state writes go through. *store.Store satisfies it directly.
type webToolProviderSyncStore interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
	ListPlugins(ctx context.Context) ([]store.PluginRow, error)
	SyncWebToolProviders(ctx context.Context, seeds []store.WebToolProviderSeed, legacyConfigKeys []string) ([]store.WebToolProviderRow, error)
	SetWebToolProviderStates(ctx context.Context, rows []store.WebToolProviderRow) error
}

// parseLegacyProviderList parses a legacy comma-separated provider list the
// same way the old dispatch did: trimmed, lowercased, duplicates dropped.
func parseLegacyProviderList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make([]string, 0)
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		name := strings.ToLower(strings.TrimSpace(part))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// syncWebToolProviderCatalogue seeds rows for catalogue ids that have none
// and migrates any legacy config-key state into the table, deleting the
// legacy rows in the same transaction. Existing rows are never overwritten,
// so a synced catalogue can be re-synced on every RPC safely.
func syncWebToolProviderCatalogue(ctx context.Context, st webToolProviderSyncStore, descriptors []webaccess.ProviderDescriptor) ([]store.WebToolProviderRow, error) {
	catalogueIDs := make([]string, 0, len(descriptors))
	for _, d := range descriptors {
		catalogueIDs = append(catalogueIDs, d.ID)
	}
	// The sync catalogue always unions in the webSearch provider ids of
	// every registered plugin row, active or off. That completeness is what
	// makes deleting the legacy config keys below safe: a legacy enabled
	// list naming a plugin provider migrates by its plugin id instead of
	// being filtered out as unknown and then deleted.
	pluginRows, err := st.ListPlugins(ctx)
	if err != nil {
		return nil, err
	}
	known := knownWebToolProviderIDs(descriptors)
	for _, row := range pluginRows {
		var manifest pluginrt.Manifest
		if err := json.Unmarshal([]byte(row.Manifest), &manifest); err != nil {
			continue
		}
		if manifest.WebSearch == nil || manifest.WebSearch.ID == "" || known[manifest.WebSearch.ID] {
			continue
		}
		known[manifest.WebSearch.ID] = true
		catalogueIDs = append(catalogueIDs, manifest.WebSearch.ID)
	}
	legacyRows, err := st.ListConfigRows(ctx)
	if err != nil {
		return nil, err
	}
	legacyValues := make(map[string]string, len(legacyRows))
	for _, r := range legacyRows {
		legacyValues[r.Key] = r.Value
	}
	legacyEnabledSet := false
	var legacyEnabled []string
	legacyKeys := []string{}
	if value, present := legacyValues[webaccess.KeySearchProviders]; present {
		legacyEnabledSet = true
		legacyEnabled = parseLegacyProviderList(value)
		legacyKeys = append(legacyKeys, webaccess.KeySearchProviders)
	}
	legacyAggregate := map[string]bool{}
	for _, id := range catalogueIDs {
		key := webaccess.ProviderAggregateConfigKey(id)
		value, present := legacyValues[key]
		if !present {
			continue
		}
		legacyKeys = append(legacyKeys, key)
		if parsed, ok := parseBoolValue(value); ok {
			legacyAggregate[id] = parsed
		} else {
			// An unparsable legacy flag meant "participates" under the old
			// reading, so the migration keeps that meaning.
			legacyAggregate[id] = true
		}
	}
	seeds := webaccess.SeedProviderStates(catalogueIDs, legacyEnabled, legacyEnabledSet, legacyAggregate)
	seedRows := make([]store.WebToolProviderSeed, 0, len(seeds))
	for _, seed := range seeds {
		seedRows = append(seedRows, store.WebToolProviderSeed{
			ID:        seed.ID,
			Enabled:   seed.Enabled,
			Aggregate: seed.Aggregate,
			SortOrder: seed.SortOrder,
		})
	}
	return st.SyncWebToolProviders(ctx, seedRows, legacyKeys)
}

// knownWebToolProviderIDs is the catalog id set, the only ids any enabled
// view or write-back may carry.
func knownWebToolProviderIDs(descriptors []webaccess.ProviderDescriptor) map[string]bool {
	known := make(map[string]bool)
	for _, d := range descriptors {
		known[d.ID] = true
	}
	return known
}

func (s *service) webToolProviderStoreOf() (webToolProviderSyncStore, error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	return st, nil
}

// syncedWebToolProviders syncs the current catalogue (built-ins plus active
// plugin providers) and returns the store, the synced rows and the
// descriptors they belong to.
func (s *service) syncedWebToolProviders(ctx context.Context) (webToolProviderSyncStore, []store.WebToolProviderRow, []webaccess.ProviderDescriptor, error) {
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return nil, nil, nil, err
	}
	descriptors := s.allSearchProviderDescriptors()
	rows, err := syncWebToolProviderCatalogue(ctx, st, descriptors)
	if err != nil {
		return nil, nil, nil, connect.NewError(connect.CodeInternal, err)
	}
	return st, rows, descriptors, nil
}

// syncCatalogueDescriptors is the full sync catalogue: built-ins, active
// plugin providers, and every other compiled plugin that declares a
// webSearch provider (off or failed included), so a first sync seeds rows
// for registered plugins too instead of only the currently active ones.
func (s *service) syncCatalogueDescriptors() []webaccess.ProviderDescriptor {
	out := s.allSearchProviderDescriptors()
	seen := make(map[string]bool, len(out))
	for _, d := range out {
		seen[d.ID] = true
	}
	if s.deps.Plugins != nil {
		for _, p := range s.deps.Plugins.List() {
			if p.Manifest.WebSearch == nil || p.Manifest.WebSearch.ID == "" || seen[p.Manifest.WebSearch.ID] {
				continue
			}
			seen[p.Manifest.WebSearch.ID] = true
			out = append(out, webaccess.ProviderDescriptor{ID: p.Manifest.WebSearch.ID, Label: p.Manifest.WebSearch.Label})
		}
	}
	return out
}

// SeedWebToolProviderCatalogueAtStartup runs the first complete provider
// catalogue sync. cmd/server calls it after the plugin scan and plugin-row
// registration, before serving: until it lands, dispatch reads an empty or
// legacy-only table and fails closed. Exported for cmd/server wiring; a
// missing store leaves the unwired-defaults mode untouched.
func (s *service) SeedWebToolProviderCatalogueAtStartup(ctx context.Context) error {
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return nil
	}
	_, err = syncWebToolProviderCatalogue(ctx, st, s.syncCatalogueDescriptors())
	return err
}

// syncWebToolProvidersAfterPluginChange re-syncs the catalogue after a
// plugin switch so a newly active plugin provider gets its row (and any
// not-yet-migrated legacy state) immediately, while a disabled plugin's row
// stays stored but invisible. A sync failure only logs: the plugin switch
// itself already landed and must not be reported as failed.
func (s *service) syncWebToolProvidersAfterPluginChange(ctx context.Context, pluginID string) {
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return
	}
	if _, err := syncWebToolProviderCatalogue(ctx, st, s.syncCatalogueDescriptors()); err != nil {
		slog.Warn("web tool provider catalogue sync after plugin state change failed", "plugin", pluginID, "error", err.Error())
	}
}

// webToolProviderStateByID indexes synced rows by id. Rows for ids outside
// the current catalogue stay stored but are invisible here, matching the
// dispatch lookup which can only call providers it knows.
func webToolProviderStateByID(rows []store.WebToolProviderRow, descriptors []webaccess.ProviderDescriptor) map[string]store.WebToolProviderRow {
	known := knownWebToolProviderIDs(descriptors)
	byID := make(map[string]store.WebToolProviderRow, len(rows))
	for _, r := range rows {
		if known[r.ID] {
			byID[r.ID] = r
		}
	}
	return byID
}

// enabledWebToolProviderIDs returns the enabled ids in stored dispatch
// order. A stored order of 0 sorts last so a hand-written row can never
// jump the queue ahead of explicitly ordered providers.
func enabledWebToolProviderIDs(byID map[string]store.WebToolProviderRow, descriptors []webaccess.ProviderDescriptor) []string {
	enabled := []store.WebToolProviderRow{}
	for _, d := range descriptors {
		if r, ok := byID[d.ID]; ok && r.Enabled {
			enabled = append(enabled, r)
		}
	}
	sort.SliceStable(enabled, func(i, j int) bool {
		a, b := enabled[i].SortOrder, enabled[j].SortOrder
		if a <= 0 {
			a = 1 << 30
		}
		if b <= 0 {
			b = 1 << 30
		}
		return a < b
	})
	out := make([]string, 0, len(enabled))
	for _, r := range enabled {
		out = append(out, r.ID)
	}
	return out
}

// buildWebToolProviderRows materialises the full catalogue state for a
// bulk write: enabled ids get contiguous orders 1..N in the given order,
// disabled ids get order 0 and keep their stored aggregate flag unless the
// caller already cleared it.
func buildWebToolProviderRows(byID map[string]store.WebToolProviderRow, descriptors []webaccess.ProviderDescriptor, enabled []string) []store.WebToolProviderRow {
	orderOf := map[string]int{}
	for i, id := range enabled {
		orderOf[id] = i + 1
	}
	rows := make([]store.WebToolProviderRow, 0, len(descriptors))
	for _, d := range descriptors {
		r := byID[d.ID]
		r.ID = d.ID
		if order, ok := orderOf[d.ID]; ok {
			r.Enabled = true
			r.SortOrder = order
		} else {
			r.Enabled = false
			r.SortOrder = 0
		}
		rows = append(rows, r)
	}
	return rows
}

func writeWebToolProviderStates(ctx context.Context, st webToolProviderSyncStore, rows []store.WebToolProviderRow) error {
	if err := st.SetWebToolProviderStates(ctx, rows); err != nil {
		return adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("write web tool provider state failed: %v", err))
	}
	return nil
}

// ListWebToolProviders returns every search provider in the current
// catalogue: enabled ones first in their stored order, then the rest in
// catalog order.
func (s *service) ListWebToolProviders(
	ctx context.Context,
	req *connect.Request[adminv1.ListWebToolProvidersRequest],
) (*connect.Response[adminv1.ListWebToolProvidersResponse], error) {
	_, rows, descriptors, err := s.syncedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	byID := webToolProviderStateByID(rows, descriptors)
	enabled := enabledWebToolProviderIDs(byID, descriptors)
	orderOf := map[string]int32{}
	for i, id := range enabled {
		orderOf[id] = int32(i + 1)
	}
	out := &adminv1.ListWebToolProvidersResponse{Providers: []*adminv1.WebToolProvider{}}
	seen := map[string]bool{}
	appendProvider := func(d webaccess.ProviderDescriptor) {
		order, isEnabled := orderOf[d.ID]
		state := byID[d.ID]
		caps := make([]string, 0, len(d.Capabilities))
		for _, c := range d.Capabilities {
			caps = append(caps, string(c))
		}
		out.Providers = append(out.Providers, &adminv1.WebToolProvider{
			Id:           d.ID,
			Label:        d.Label,
			Capabilities: caps,
			Enabled:      isEnabled,
			// A disabled provider never aggregates, whatever flag a
			// leftover row carries.
			Aggregate: isEnabled && state.Aggregate,
			Order:     order,
		})
		seen[d.ID] = true
	}
	for _, id := range enabled {
		for _, d := range descriptors {
			if d.ID == id && !seen[id] {
				appendProvider(d)
			}
		}
	}
	for _, d := range descriptors {
		if !seen[d.ID] {
			appendProvider(d)
		}
	}
	return connect.NewResponse(out), nil
}

// SetWebToolProviderState enables or disables one provider and/or changes
// its aggregation participation. Only fields present in the request change.
// Disabling also removes the provider from the aggregation set, so a later
// re-enable does not silently resume aggregating. Disabling wins over the
// aggregate field in the same request: Enabled=false with Aggregate=true
// still lands the aggregate flag at false. The enabled list is rebuilt from
// catalog ids only, and the whole catalogue state is written in one
// transaction.
func (s *service) SetWebToolProviderState(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderStateRequest],
) (*connect.Response[adminv1.SetWebToolProviderStateResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	if !knownWebToolProviderIDs(s.allSearchProviderDescriptors())[id] {
		return nil, adminErr(codeWebToolProviderUnknown, connect.CodeInvalidArgument, fmt.Sprintf("unknown web tool provider %q", id))
	}
	st, rows, descriptors, err := s.syncedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	byID := webToolProviderStateByID(rows, descriptors)
	enabled := enabledWebToolProviderIDs(byID, descriptors)
	contains := false
	for _, e := range enabled {
		if e == id {
			contains = true
			break
		}
	}
	target := byID[id]
	next := enabled
	if req.Msg.Enabled != nil {
		if *req.Msg.Enabled && !contains {
			next = append(append([]string{}, enabled...), id)
		}
		if !*req.Msg.Enabled {
			if contains {
				filtered := make([]string, 0, len(enabled)-1)
				for _, e := range enabled {
					if e != id {
						filtered = append(filtered, e)
					}
				}
				next = filtered
			}
			// Disable priority: the aggregate flag falls to false even
			// when the same request asked for Aggregate=true.
			target.Aggregate = false
		} else if req.Msg.Aggregate != nil {
			target.Aggregate = *req.Msg.Aggregate
		}
	} else if req.Msg.Aggregate != nil {
		target.Aggregate = *req.Msg.Aggregate
	}
	byID[id] = target
	if err := writeWebToolProviderStates(ctx, st, buildWebToolProviderRows(byID, descriptors, next)); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderStateResponse{Ok: true, Message: "已保存"}), nil
}

// SetWebToolProviderOrder replaces the enabled order. The request must be
// an exact permutation of the currently enabled providers: every deviation
// (unknown, duplicate, missing, disabled or empty) is the same
// WEB_TOOL_PROVIDER_ORDER_INVALID error so the panel shows one reason.
func (s *service) SetWebToolProviderOrder(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderOrderRequest],
) (*connect.Response[adminv1.SetWebToolProviderOrderResponse], error) {
	st, rows, descriptors, err := s.syncedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	byID := webToolProviderStateByID(rows, descriptors)
	enabled := enabledWebToolProviderIDs(byID, descriptors)
	ids := make([]string, 0, len(req.Msg.GetIds()))
	for _, raw := range req.Msg.GetIds() {
		ids = append(ids, strings.ToLower(strings.TrimSpace(raw)))
	}
	invalid := func(detail string) error {
		return adminErr(codeWebToolProviderOrderInvalid, connect.CodeInvalidArgument, detail)
	}
	if len(ids) == 0 {
		return nil, invalid("empty provider order")
	}
	if len(ids) != len(enabled) {
		return nil, invalid(fmt.Sprintf("provider order has %d entries, enabled providers are %d", len(ids), len(enabled)))
	}
	enabledSet := make(map[string]bool, len(enabled))
	for _, e := range enabled {
		enabledSet[e] = true
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] || !enabledSet[id] {
			return nil, invalid("provider order is not a permutation of the enabled providers")
		}
		seen[id] = true
	}
	if err := writeWebToolProviderStates(ctx, st, buildWebToolProviderRows(byID, descriptors, ids)); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderOrderResponse{Ok: true, Message: "已保存"}), nil
}
