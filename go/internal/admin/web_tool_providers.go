package admin

// web_tool_providers.go — the panel face for web_search providers. Two
// different things live here and must not be conflated:
//
//   - The template catalogue: built-in providers plus the providers of
//     currently active plugins. Templates are not data. They are computed
//     from the registry on every read, they never land in the
//     web_tool_provider table, and a template with no stored row is simply
//     a provider the user has not added yet.
//   - Added rows: the web_tool_provider table. One row per added provider,
//     carrying that row's own enabled/aggregate/order state. A disabled
//     row stays in the list; only RemoveWebToolProvider deletes a row.
//
// Seeding and the legacy config-key migration happen exactly once inside
// store.Migrate (schema v2). Nothing on this face writes catalogue rows:
// plugin toggles and template changes never add or resurrect rows, and a
// state write only updates rows that already exist.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// Machine codes for the WebToolProvider RPCs, carried in the buddy-error
// header like every other admin error code.
const (
	codeWebToolProviderUnknown      = "WEB_TOOL_PROVIDER_UNKNOWN"
	codeWebToolProviderOrderInvalid = "WEB_TOOL_PROVIDER_ORDER_INVALID"
	codeWebToolProviderWriteFailed  = "WEB_TOOL_PROVIDER_WRITE_FAILED"
	codeWebToolProviderAlreadyAdded = "WEB_TOOL_PROVIDER_ALREADY_ADDED"
	codeWebToolProviderNotAdded     = "WEB_TOOL_PROVIDER_NOT_ADDED"
)

// webToolProviderStore is the store face the provider RPCs go through.
// *store.Store satisfies it directly.
type webToolProviderStore interface {
	ListWebToolProviders(ctx context.Context) ([]store.WebToolProviderRow, error)
	InsertWebToolProvider(ctx context.Context, id string) (bool, error)
	RemoveWebToolProvider(ctx context.Context, id string) (bool, error)
	SetWebToolProviderStates(ctx context.Context, rows []store.WebToolProviderRow) error
}

func (s *service) webToolProviderStoreOf() (webToolProviderStore, error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	return st, nil
}

// knownWebToolProviderIDs is the active template catalogue id set.
func knownWebToolProviderIDs(descriptors []webaccess.ProviderDescriptor) map[string]bool {
	known := make(map[string]bool)
	for _, d := range descriptors {
		known[d.ID] = true
	}
	return known
}

func providerCapabilities(d webaccess.ProviderDescriptor) []string {
	caps := make([]string, 0, len(d.Capabilities))
	for _, c := range d.Capabilities {
		caps = append(caps, string(c))
	}
	return caps
}

// providerConfigFields projects one descriptor's Config in declared order from
// the setting definitions ListConfig answers, so the provider dialog and the
// settings tab cannot disagree on key, label, type, secret, fallback or
// description
func providerConfigFields(d webaccess.ProviderDescriptor, defsByKey map[string]settingDef) []*adminv1.WebToolProviderConfigField {
	out := make([]*adminv1.WebToolProviderConfigField, 0, len(d.Config))
	for _, f := range d.Config {
		def, ok := defsByKey[f.Key]
		if !ok {
			continue
		}
		out = append(out, &adminv1.WebToolProviderConfigField{
			Key:         def.Key,
			Label:       def.Label,
			Type:        def.Type,
			Secret:      def.Secret || isSecretKey(def.Key),
			Fallback:    def.Fallback,
			Description: def.Description,
		})
	}
	return out
}

func webToolConfigDefsByKey(s *service) map[string]settingDef {
	defs := s.listConfigDefs()
	out := make(map[string]settingDef, len(defs))
	for _, def := range defs {
		out[def.Key] = def
	}
	return out
}

// SeedWebToolProviderCatalogueAtStartup is retained as the cmd/server
// startup hook after plugin scan and registration. It deliberately writes
// nothing: the one-time added-rows migration (fresh defaults, placeholder
// cleanup, legacy config) already ran inside store.Migrate, and plugin
// registration must never materialise catalogue rows. A missing store
// leaves the unwired-defaults mode untouched.
func (s *service) SeedWebToolProviderCatalogueAtStartup(ctx context.Context) error {
	if _, err := s.webToolProviderStoreOf(); err != nil {
		return nil
	}
	return nil
}

// addedWebToolProviders returns the store, the added rows that belong to
// the current active catalogue, and that catalogue's descriptors. Stored
// rows for ids outside the catalogue (a plugin that is off or gone) stay
// in the table untouched but invisible, exactly like dispatch, which can
// only call providers it knows.
func (s *service) addedWebToolProviders(ctx context.Context) (webToolProviderStore, map[string]store.WebToolProviderRow, []webaccess.ProviderDescriptor, error) {
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return nil, nil, nil, err
	}
	descriptors := s.allSearchProviderDescriptors()
	rows, err := st.ListWebToolProviders(ctx)
	if err != nil {
		return nil, nil, nil, connect.NewError(connect.CodeInternal, err)
	}
	known := knownWebToolProviderIDs(descriptors)
	byID := make(map[string]store.WebToolProviderRow, len(rows))
	for _, r := range rows {
		if known[r.ID] {
			byID[r.ID] = r
		}
	}
	return st, byID, descriptors, nil
}

// enabledWebToolProviderIDs returns the enabled added ids in stored
// dispatch order. A stored order of 0 sorts last so a hand-written row can
// never jump the queue ahead of explicitly ordered providers.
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

// buildAddedWebToolProviderRows materialises the write batch for a state
// change: exactly the already-added rows in byID, no more. Enabled ids get
// contiguous orders 1..N in the given order; every other added row is
// disabled with order 0 and keeps its stored aggregate flag unless the
// caller already cleared it on the target row. Template ids without a row
// are never in byID, so a state write can never resurrect them.
func buildAddedWebToolProviderRows(byID map[string]store.WebToolProviderRow, enabled []string) []store.WebToolProviderRow {
	orderOf := map[string]int{}
	for i, id := range enabled {
		orderOf[id] = i + 1
	}
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	rows := make([]store.WebToolProviderRow, 0, len(ids))
	for _, id := range ids {
		r := byID[id]
		if order, ok := orderOf[id]; ok {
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

func writeWebToolProviderStates(ctx context.Context, st webToolProviderStore, rows []store.WebToolProviderRow) error {
	if err := st.SetWebToolProviderStates(ctx, rows); err != nil {
		return adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("write web tool provider state failed: %v", err))
	}
	return nil
}

// ListWebToolProviders returns only the added providers: enabled rows
// first in their stored order, then disabled added rows by id. A template
// provider the user never added is not listed at all.
func (s *service) ListWebToolProviders(
	ctx context.Context,
	req *connect.Request[adminv1.ListWebToolProvidersRequest],
) (*connect.Response[adminv1.ListWebToolProvidersResponse], error) {
	_, byID, descriptors, err := s.addedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	defsByKey := webToolConfigDefsByKey(s)
	descriptorByID := make(map[string]webaccess.ProviderDescriptor, len(descriptors))
	for _, d := range descriptors {
		descriptorByID[d.ID] = d
	}
	enabled := enabledWebToolProviderIDs(byID, descriptors)
	enabledSet := make(map[string]bool, len(enabled))
	out := &adminv1.ListWebToolProvidersResponse{Providers: []*adminv1.WebToolProvider{}}
	for i, id := range enabled {
		enabledSet[id] = true
		d := descriptorByID[id]
		out.Providers = append(out.Providers, &adminv1.WebToolProvider{
			Id:           d.ID,
			Label:        d.Label,
			Capabilities: providerCapabilities(d),
			Enabled:      true,
			Aggregate:    byID[id].Aggregate,
			Order:        int32(i + 1),
			ConfigFields: providerConfigFields(d, defsByKey),
		})
	}
	disabled := make([]string, 0)
	for id := range byID {
		if !enabledSet[id] {
			disabled = append(disabled, id)
		}
	}
	sort.Strings(disabled)
	for _, id := range disabled {
		d := descriptorByID[id]
		out.Providers = append(out.Providers, &adminv1.WebToolProvider{
			Id:           d.ID,
			Label:        d.Label,
			Capabilities: providerCapabilities(d),
			Enabled:      false,
			// A disabled provider never aggregates, whatever flag its
			// stored row carries.
			Aggregate:    false,
			Order:        0,
			ConfigFields: providerConfigFields(d, defsByKey),
		})
	}
	return connect.NewResponse(out), nil
}

// ListWebToolProviderTemplates returns the whole active template catalogue
// (built-ins in their declared order, then active plugin providers). The
// table is not consulted: the panel subtracts the already-added ids
// itself.
func (s *service) ListWebToolProviderTemplates(
	ctx context.Context,
	req *connect.Request[adminv1.ListWebToolProviderTemplatesRequest],
) (*connect.Response[adminv1.ListWebToolProviderTemplatesResponse], error) {
	descriptors := s.allSearchProviderDescriptors()
	defsByKey := webToolConfigDefsByKey(s)
	out := &adminv1.ListWebToolProviderTemplatesResponse{Templates: []*adminv1.WebToolProviderTemplate{}}
	for _, d := range descriptors {
		out.Templates = append(out.Templates, &adminv1.WebToolProviderTemplate{
			Id:           d.ID,
			Label:        d.Label,
			Capabilities: providerCapabilities(d),
			ConfigFields: providerConfigFields(d, defsByKey),
		})
	}
	return connect.NewResponse(out), nil
}

// AddWebToolProvider adds one template provider as a stored row: enabled,
// aggregating, last in dispatch order. An id outside the active template
// catalogue is unknown; an id that already has a row is already added.
func (s *service) AddWebToolProvider(
	ctx context.Context,
	req *connect.Request[adminv1.AddWebToolProviderRequest],
) (*connect.Response[adminv1.AddWebToolProviderResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	if !knownWebToolProviderIDs(s.allSearchProviderDescriptors())[id] {
		return nil, adminErr(codeWebToolProviderUnknown, connect.CodeInvalidArgument, fmt.Sprintf("unknown web tool provider %q", id))
	}
	alreadyAdded, err := s.addWebToolProvider(ctx, id)
	if err != nil {
		return nil, err
	}
	if alreadyAdded {
		return nil, adminErr(codeWebToolProviderAlreadyAdded, connect.CodeInvalidArgument, fmt.Sprintf("web tool provider %q already added", id))
	}
	return connect.NewResponse(&adminv1.AddWebToolProviderResponse{Ok: true, Message: "已保存"}), nil
}

func (s *service) addWebToolProvider(ctx context.Context, id string) (bool, error) {
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return false, err
	}
	alreadyAdded, err := st.InsertWebToolProvider(ctx, id)
	if err != nil {
		return false, adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("add web tool provider failed: %v", err))
	}
	return alreadyAdded, nil
}

// RemoveWebToolProvider deletes the added row for one provider, returning
// it to the template catalogue, and renumbers the remaining enabled rows
// in the same transaction. A provider with no row is not added.
func (s *service) RemoveWebToolProvider(
	ctx context.Context,
	req *connect.Request[adminv1.RemoveWebToolProviderRequest],
) (*connect.Response[adminv1.RemoveWebToolProviderResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	st, err := s.webToolProviderStoreOf()
	if err != nil {
		return nil, err
	}
	removed, err := st.RemoveWebToolProvider(ctx, id)
	if err != nil {
		return nil, adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("remove web tool provider failed: %v", err))
	}
	if !removed {
		return nil, adminErr(codeWebToolProviderNotAdded, connect.CodeInvalidArgument, fmt.Sprintf("web tool provider %q is not added", id))
	}
	return connect.NewResponse(&adminv1.RemoveWebToolProviderResponse{Ok: true, Message: "已保存"}), nil
}

// SetWebToolProviderState enables or disables one added provider and/or
// changes its aggregation participation. Only fields present in the
// request change. Disabling also removes the provider from the aggregation
// set, so a later re-enable does not silently resume aggregating.
// Disabling wins over the aggregate field in the same request: Enabled=false
// with Aggregate=true still lands the aggregate flag at false. Only a row
// that is already added can be changed: a catalogue id without a row is
// not added, and an id outside the catalogue is unknown. The write batch
// covers added rows only, so it can never resurrect a template row or
// overwrite a removed one.
func (s *service) SetWebToolProviderState(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderStateRequest],
) (*connect.Response[adminv1.SetWebToolProviderStateResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	if !knownWebToolProviderIDs(s.allSearchProviderDescriptors())[id] {
		return nil, adminErr(codeWebToolProviderUnknown, connect.CodeInvalidArgument, fmt.Sprintf("unknown web tool provider %q", id))
	}
	st, byID, descriptors, err := s.addedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	target, added := byID[id]
	if !added {
		return nil, adminErr(codeWebToolProviderNotAdded, connect.CodeInvalidArgument, fmt.Sprintf("web tool provider %q is not added", id))
	}
	enabled := enabledWebToolProviderIDs(byID, descriptors)
	contains := false
	for _, e := range enabled {
		if e == id {
			contains = true
			break
		}
	}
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
	if err := writeWebToolProviderStates(ctx, st, buildAddedWebToolProviderRows(byID, next)); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderStateResponse{Ok: true, Message: "已保存"}), nil
}

// SetWebToolProviderOrder replaces the enabled order. The request must be
// an exact permutation of the currently enabled added providers: every
// deviation (unknown, duplicate, missing, disabled, not added or empty) is
// the same WEB_TOOL_PROVIDER_ORDER_INVALID error so the panel shows one
// reason. Disabled added rows keep their row and zero order.
func (s *service) SetWebToolProviderOrder(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderOrderRequest],
) (*connect.Response[adminv1.SetWebToolProviderOrderResponse], error) {
	st, byID, descriptors, err := s.addedWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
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
	if err := writeWebToolProviderStates(ctx, st, buildAddedWebToolProviderRows(byID, ids)); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderOrderResponse{Ok: true, Message: "已保存"}), nil
}

// webToolSecretValues gathers every stored secret config value so test search
// messages and result text can be scrubbed of credentials before reaching the
// panel
func (s *service) webToolSecretValues(ctx context.Context) []string {
	st := s.systemStoreOf()
	if st == nil {
		return nil
	}
	rows, err := st.ListConfigRows(ctx)
	if err != nil {
		return nil
	}
	defs := s.listConfigDefs()
	secretKeys := make(map[string]bool, len(defs))
	for _, def := range defs {
		if def.Secret || isSecretKey(def.Key) {
			secretKeys[def.Key] = true
		}
	}
	var out []string
	for _, row := range rows {
		if secretKeys[row.Key] && strings.TrimSpace(row.Value) != "" {
			out = append(out, row.Value)
		}
	}
	return out
}

// TestWebToolProvider runs one registered provider directly, bypassing the
// panel's enabled and aggregate switches so a configuration can be tested
// before enabling it. Unknown ids, empty queries and provider failures are
// reported as ok=false with a scrubbed message instead of a Connect error
func (s *service) TestWebToolProvider(
	ctx context.Context,
	req *connect.Request[adminv1.TestWebToolProviderRequest],
) (*connect.Response[adminv1.TestWebToolProviderResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	if !knownWebToolProviderIDs(s.allSearchProviderDescriptors())[id] {
		return connect.NewResponse(&adminv1.TestWebToolProviderResponse{
			Ok:      false,
			Message: "unknown web tool provider: " + id,
		}), nil
	}
	query := strings.TrimSpace(req.Msg.GetQuery())
	if query == "" {
		return connect.NewResponse(&adminv1.TestWebToolProviderResponse{
			Ok:      false,
			Message: "No query provided",
		}), nil
	}
	if s.deps.WebTools == nil {
		return connect.NewResponse(&adminv1.TestWebToolProviderResponse{
			Ok:      false,
			Message: "web search service is not wired",
		}), nil
	}
	values := s.webToolSecretValues(ctx)
	started := time.Now()
	res := s.deps.WebTools.SearchOneProvider(ctx, id, webaccess.SearchParams{
		Query:      query,
		NumResults: int(req.Msg.GetNumResults()),
	})
	elapsed := time.Since(started).Milliseconds()
	if res.IsError {
		return connect.NewResponse(&adminv1.TestWebToolProviderResponse{
			Ok:         false,
			Message:    scrubCredentialText(res.Error, values),
			DurationMs: elapsed,
		}), nil
	}
	text := ""
	if len(res.Content) > 0 {
		text = res.Content[0].Text
	}
	scrubbed := scrubCredentialText(text, values)
	var itemCount *int32
	if res.StructuredContent != nil && len(res.StructuredContent.Queries) > 0 {
		count := int32(len(res.StructuredContent.Queries[0].Results))
		itemCount = &count
	}
	return connect.NewResponse(&adminv1.TestWebToolProviderResponse{
		Ok:           true,
		Result:       scrubbed,
		DurationMs:   elapsed,
		ContentBytes: int64(len(scrubbed)),
		ItemCount:    itemCount,
	}), nil
}
