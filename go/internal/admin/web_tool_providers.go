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

// webToolProviderConfigValue resolves one key with the same precedence the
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

func (s *service) writeWebToolProviderConfig(ctx context.Context, st systemStore, key, value string) error {
	if err := st.SetConfigValue(ctx, key, value); err != nil {
		return adminErr(codeWebToolProviderWriteFailed, connect.CodeInternal, fmt.Sprintf("write %s failed: %v", key, err))
	}
	return nil
}

// aggregateSettingDefForKey recognizes the per-provider aggregation keys
// (WEB_TOOLS_<ID>_AGGREGATE) so SetConfig accepts and clears them even
// though they are not projected into ListConfig: the panel owns those
// flags through its switches, and anything that cleans up state through
// SetConfig must be able to clear every one of them instead of failing
// silently on an unknown key.
func aggregateSettingDefForKey(key string) (settingDef, bool) {
	for _, d := range webaccess.SearchProviderDescriptors() {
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
	enabled := parseWebToolProviderList(webToolProviderConfigValue(webaccess.KeySearchProviders, overrides))
	orderOf := make(map[string]int32, len(enabled))
	for i, id := range enabled {
		orderOf[id] = int32(i + 1)
	}
	descriptors := webaccess.SearchProviderDescriptors()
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
// re-enable does not silently resume aggregating.
func (s *service) SetWebToolProviderState(
	ctx context.Context,
	req *connect.Request[adminv1.SetWebToolProviderStateRequest],
) (*connect.Response[adminv1.SetWebToolProviderStateResponse], error) {
	id := strings.ToLower(strings.TrimSpace(req.Msg.GetId()))
	known := false
	for _, d := range webaccess.SearchProviderDescriptors() {
		if d.ID == id {
			known = true
			break
		}
	}
	if !known {
		return nil, adminErr(codeWebToolProviderUnknown, connect.CodeInvalidArgument, fmt.Sprintf("unknown web tool provider %q", id))
	}
	st, overrides, err := s.webToolProviderOverrides(ctx)
	if err != nil {
		return nil, err
	}
	enabled := parseWebToolProviderList(webToolProviderConfigValue(webaccess.KeySearchProviders, overrides))
	contains := false
	for _, e := range enabled {
		if e == id {
			contains = true
			break
		}
	}
	aggKey := webaccess.ProviderAggregateConfigKey(id)
	if req.Msg.Enabled != nil {
		if *req.Msg.Enabled && !contains {
			enabled = append(enabled, id)
		}
		if !*req.Msg.Enabled && contains {
			filtered := make([]string, 0, len(enabled)-1)
			for _, e := range enabled {
				if e != id {
					filtered = append(filtered, e)
				}
			}
			enabled = filtered
		}
		// The list write comes first so a failed write leaves the
		// aggregation flag untouched instead of half-applied.
		if err := s.writeWebToolProviderConfig(ctx, st, webaccess.KeySearchProviders, strings.Join(enabled, ",")); err != nil {
			return nil, err
		}
		if !*req.Msg.Enabled {
			if err := s.writeWebToolProviderConfig(ctx, st, aggKey, "false"); err != nil {
				return nil, err
			}
			return connect.NewResponse(&adminv1.SetWebToolProviderStateResponse{Ok: true, Message: "已保存"}), nil
		}
	}
	if req.Msg.Aggregate != nil {
		if err := s.writeWebToolProviderConfig(ctx, st, aggKey, strconv.FormatBool(*req.Msg.Aggregate)); err != nil {
			return nil, err
		}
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
	st, overrides, err := s.webToolProviderOverrides(ctx)
	if err != nil {
		return nil, err
	}
	enabled := parseWebToolProviderList(webToolProviderConfigValue(webaccess.KeySearchProviders, overrides))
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
	if err := s.writeWebToolProviderConfig(ctx, st, webaccess.KeySearchProviders, strings.Join(ids, ",")); err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.SetWebToolProviderOrderResponse{Ok: true, Message: "已保存"}), nil
}
