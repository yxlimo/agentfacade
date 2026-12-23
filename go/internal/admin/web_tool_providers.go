package admin

// web_tool_providers.go — the panel face for web_search providers: which
// providers are enabled, whether they take part in the aggregated call and
// in which order. The state lives in the same config rows the dispatch
// reads (WEB_TOOLS_SEARCH_PROVIDERS and WEB_TOOLS_<ID>_AGGREGATE), so a
// panel change is hot: the next web_search call already sees it, and the
// Web 搜索源 config item shows the same list because it resolves the same
// key.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/webaccess"
)

// Machine codes for the WebToolProvider RPCs, carried in the buddy-error
// header like every other admin error code.
const (
	codeWebToolProviderUnknown      = "WEB_TOOL_PROVIDER_UNKNOWN"
	codeWebToolProviderOrderInvalid = "WEB_TOOL_PROVIDER_ORDER_INVALID"
	codeWebToolProviderWriteFailed  = "WEB_TOOL_PROVIDER_WRITE_FAILED"
)

// effectiveEnabledSearchProviderIDs resolves the enabled search
// providers with the same precedence the dispatch uses: a non-empty env
// value wins, then a DB row when one exists (even an empty one, the
// explicit opt-out), and only when nothing was ever configured does the
// zero-credential default apply. webToolProviderConfigValue folds an
// absent row and an empty row into the same "", which would hide the
// difference between "never configured" and "explicitly emptied"
func effectiveEnabledSearchProviderIDs(overrides map[string]string) []string {
	if v, ok := os.LookupEnv(webaccess.KeySearchProviders); ok && strings.TrimSpace(v) != "" {
		return parseWebToolProviderList(v)
	}
	if v, found := overrides[webaccess.KeySearchProviders]; found {
		return parseWebToolProviderList(v)
	}
	return []string{webaccess.DefaultSearchProvider}
}

// dispatch uses (env > DB > unset) so the list the panel shows is the list
// web_search runs. Empty env counts as unset, matching webaccess.
func webToolProviderConfigValue(key string, overrides map[string]string) string {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return overrides[key]
}

// parseWebToolProviderList parses a comma-separated provider list the same
// way the dispatch does: trimmed, lowercased, duplicates dropped.
func parseWebToolProviderList(raw string) []string {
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

func webToolProviderAggregate(overrides map[string]string, id string, enabled bool) bool {
	if !enabled {
		return false
	}
	raw := webToolProviderConfigValue(webaccess.ProviderAggregateConfigKey(id), overrides)
	if raw == "" {
		// Unset means an enabled provider participates, so pre-panel
		// configurations keep aggregating instead of going silent.
		return true
	}
	if v, ok := parseBoolValue(raw); ok {
		return v
	}
	return true
}

// webToolProviderOverrides loads the DB config rows once per RPC so every
// decision in that RPC reads the same snapshot.
func (s *service) webToolProviderOverrides(ctx context.Context) (systemStore, map[string]string, error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	rows, err := st.ListConfigRows(ctx)
	if err != nil {
		return nil, nil, connect.NewError(connect.CodeInternal, err)
	}
	overrides := make(map[string]string, len(rows))
	for _, r := range rows {
		overrides[r.Key] = r.Value
	}
	return st, overrides, nil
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

// filterKnownWebToolProviders drops ids outside the catalog while keeping
// order. Unknown ids come from hand-edited or legacy rows: they are never
// returned as providers and must not consume an order slot, so every enabled
// list passes through here before it is numbered or written back.
func filterKnownWebToolProviders(ids []string, descriptors []webaccess.ProviderDescriptor) []string {
	known := knownWebToolProviderIDs(descriptors)
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if known[id] {
			out = append(out, id)
		}
	}
	return out
}

// envPinnedWebToolProviderKey reports whether a key is fixed by a non-empty
// environment value. Empty env counts as unset, matching the dispatch
// precedence in webToolProviderConfigValue.
func envPinnedWebToolProviderKey(key string) (string, bool) {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return key, true
	}
	return "", false
}

type webToolProviderConfigWrite struct {
	key   string
	value string
}

// writeWebToolProviderConfigs applies writes in order and rolls back the
// earlier writes when a later one fails. Compensation restores the snapshot
// value captured before the request, or deletes the row when the key was
// absent, so a failed multi-key write never leaves its first write behind.
// The config rows are plain provider ids and booleans, but rollback logging
// still names only the key so no value can leak through this path.
func (s *service) writeWebToolProviderConfigs(ctx context.Context, st systemStore, overrides map[string]string, writes []webToolProviderConfigWrite) error {
	for i, w := range writes {
		if err := st.SetConfigValue(ctx, w.key, w.value); err != nil {
			for j := i - 1; j >= 0; j-- {
				restoreKey := writes[j].key
				if original, existed := overrides[restoreKey]; existed {
					if rerr := st.SetConfigValue(ctx, restoreKey, original); rerr != nil {
						slog.Warn("web tool provider config rollback failed", "key", restoreKey, "err", rerr)
					}
				} else if rerr := st.DeleteConfigValue(ctx, restoreKey); rerr != nil {
					slog.Warn("web tool provider config rollback failed", "key", restoreKey, "err", rerr)
				}
			}
			return adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("write %s failed: %v", w.key, err))
		}
	}
	return nil
}

// aggregateSettingDefForKey recognizes the per-provider aggregation keys
// (WEB_TOOLS_<ID>_AGGREGATE) so SetConfig accepts and clears them even
// though they are not projected into ListConfig: the panel owns those
// flags through its switches, and anything that cleans up state through
// SetConfig must be able to clear every one of them instead of failing
// silently on an unknown key.
func (s *service) aggregateSettingDefForKey(key string) (settingDef, bool) {
	for _, d := range s.allSearchProviderDescriptors() {
		if webaccess.ProviderAggregateConfigKey(d.ID) == key {
			return settingDef{
				Key:         key,
				Type:        "boolean",
				Fallback:    "true",
				Label:       d.Label + " 参与聚合",
				Description: d.Label + " 是否参与 web_search 聚合调用",
				Hot:         true,
			}, true
		}
	}
	return settingDef{}, false
}

// ListWebToolProviders returns every implemented search provider: enabled
// ones first in their configured order, then the rest in catalog order.
func (s *service) ListWebToolProviders(
	ctx context.Context,
	req *connect.Request[adminv1.ListWebToolProvidersRequest],
) (*connect.Response[adminv1.ListWebToolProvidersResponse], error) {
	_, overrides, err := s.webToolProviderOverrides(ctx)
	if err != nil {
		return nil, err
	}
	// Only catalog ids are numbered, so unknown ids in a stored list never
	// leave a gap: enabled orders are exactly 1..N over known providers.
	descriptors := s.allSearchProviderDescriptors()
	enabled := filterKnownWebToolProviders(effectiveEnabledSearchProviderIDs(overrides), descriptors)
	orderOf := make(map[string]int32, len(enabled))
	for i, id := range enabled {
		orderOf[id] = int32(i + 1)
	}
	out := &adminv1.ListWebToolProvidersResponse{Providers: []*adminv1.WebToolProvider{}}
	seen := map[string]bool{}
	appendProvider := func(d webaccess.ProviderDescriptor) {
		order, isEnabled := orderOf[d.ID]
		caps := make([]string, 0, len(d.Capabilities))
		for _, c := range d.Capabilities {
			caps = append(caps, string(c))
		}
		out.Providers = append(out.Providers, &adminv1.WebToolProvider{
			Id:           d.ID,
			Label:        d.Label,
			Capabilities: caps,
			Enabled:      isEnabled,
			Aggregate:    webToolProviderAggregate(overrides, d.ID, isEnabled),
			Order:        order,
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
// still lands the aggregate flag at false.
// The enabled list is rebuilt from catalog ids only, so a write-back also
// drops unknown ids a hand-edited row may carry instead of preserving them.
// When any key this request would write is fixed by the environment the
// request is refused as a whole with ok=false and nothing is written,
// because an env-fixed value would silently override the DB row anyway.
func (s *service) SetWebToolProviderState(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderStateRequest],
) (*connect.Response[adminv1.SetWebToolProviderStateResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	if !knownWebToolProviderIDs(s.allSearchProviderDescriptors())[id] {
		return nil, adminErr(codeWebToolProviderUnknown, connect.CodeInvalidArgument, fmt.Sprintf("unknown web tool provider %q", id))
	}
	st, overrides, err := s.webToolProviderOverrides(ctx)
	if err != nil {
		return nil, err
	}
	enabled := filterKnownWebToolProviders(effectiveEnabledSearchProviderIDs(overrides), s.allSearchProviderDescriptors())
	contains := false
	for _, e := range enabled {
		if e == id {
			contains = true
			break
		}
	}
	aggKey := webaccess.ProviderAggregateConfigKey(id)
	writes := make([]webToolProviderConfigWrite, 0, 2)
	if req.Msg.Enabled != nil {
		next := enabled
		if *req.Msg.Enabled && !contains {
			next = append(append([]string{}, enabled...), id)
		}
		if !*req.Msg.Enabled && contains {
			filtered := make([]string, 0, len(enabled)-1)
			for _, e := range enabled {
				if e != id {
					filtered = append(filtered, e)
				}
			}
			next = filtered
		}
		writes = append(writes, webToolProviderConfigWrite{key: webaccess.KeySearchProviders, value: strings.Join(next, ",")})
		if !*req.Msg.Enabled {
			// Disable priority: the aggregate flag falls to false even
			// when the same request asked for Aggregate=true.
			writes = append(writes, webToolProviderConfigWrite{key: aggKey, value: "false"})
		} else if req.Msg.Aggregate != nil {
			writes = append(writes, webToolProviderConfigWrite{key: aggKey, value: strconv.FormatBool(*req.Msg.Aggregate)})
		}
	} else if req.Msg.Aggregate != nil {
		writes = append(writes, webToolProviderConfigWrite{key: aggKey, value: strconv.FormatBool(*req.Msg.Aggregate)})
	}
	for _, w := range writes {
		if pinnedKey, pinned := envPinnedWebToolProviderKey(w.key); pinned {
			return connect.NewResponse(&adminv1.SetWebToolProviderStateResponse{
				Ok:      false,
				Message: fmt.Sprintf("%s 被环境变量固定，无法修改", pinnedKey),
			}), nil
		}
	}
	if err := s.writeWebToolProviderConfigs(ctx, st, overrides, writes); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderStateResponse{Ok: true, Message: "已保存"}), nil
}

// SetWebToolProviderOrder replaces the enabled order. The request must be
// an exact permutation of the currently enabled providers: every deviation
// (unknown, duplicate, missing, disabled or empty) is the same
// WEB_TOOL_PROVIDER_ORDER_INVALID error so the panel shows one reason. The
// current enabled set counts catalog ids only, so unknown ids in a stored
// list never make a known-only permutation look incomplete, and the
// write-back stores the canonical known-only string. When the providers
// key is fixed by the environment the request writes nothing and returns
// ok=false.
func (s *service) SetWebToolProviderOrder(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderOrderRequest],
) (*connect.Response[adminv1.SetWebToolProviderOrderResponse], error) {
	st, overrides, err := s.webToolProviderOverrides(ctx)
	if err != nil {
		return nil, err
	}
	if pinnedKey, pinned := envPinnedWebToolProviderKey(webaccess.KeySearchProviders); pinned {
		return connect.NewResponse(&adminv1.SetWebToolProviderOrderResponse{
			Ok:      false,
			Message: fmt.Sprintf("%s 被环境变量固定，无法修改", pinnedKey),
		}), nil
	}
	enabled := filterKnownWebToolProviders(effectiveEnabledSearchProviderIDs(overrides), s.allSearchProviderDescriptors())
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
	if err := s.writeWebToolProviderConfigs(ctx, st, overrides, []webToolProviderConfigWrite{
		{key: webaccess.KeySearchProviders, value: strings.Join(ids, ",")},
	}); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderOrderResponse{Ok: true, Message: "已保存"}), nil
}
