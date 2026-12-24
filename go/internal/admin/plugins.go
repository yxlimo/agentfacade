package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// pluginStore is the store face the plugin RPCs forward to. *store.Store
// satisfies it. pluginStoreOf asserts it from deps.Providers on demand,
// same shape as accountStoreOf: an unwired face answers unimplemented,
// never a half-write.
// PluginStore is the store face SeedPluginPlatforms stamps preset rows
// through at startup assembly. *store.Store satisfies it.
type PluginStore = pluginStore

type pluginStore interface {
	ListPlugins(ctx context.Context) ([]store.PluginRow, error)
	GetPluginRow(ctx context.Context, id string) (store.PluginRow, bool, error)
	UpsertPluginRow(ctx context.Context, r store.PluginRow) error
	SetPluginRowState(ctx context.Context, id, state string) error
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	InsertPlatform(ctx context.Context, r store.PlatformRow) error
	ClaimPlatformPlugin(ctx context.Context, platformID, pluginID string) error
	SetPlatformPluginIDs(ctx context.Context, platformID string, pluginIDs []string) error
	DeletePluginRow(ctx context.Context, id string) error
	// 签到开关的持久面：PLUGIN_CHECKIN:<pluginID> 一行 "true"/"false"。
	GetConfigValue(ctx context.Context, key string) (string, bool, error)
	SetConfigValue(ctx context.Context, key, value string) error
}

func (s *service) pluginStoreOf() pluginStore {
	st, ok := s.deps.Providers.(pluginStore)
	if !ok {
		return nil
	}
	return st
}

// pluginCheckinConfigKeyPrefix namespaces the per-plugin check-in switch in
// the config table: PLUGIN_CHECKIN:<pluginID> holds "true" or "false".
const pluginCheckinConfigKeyPrefix = "PLUGIN_CHECKIN:"

func pluginCheckinConfigKey(pluginID string) string {
	return pluginCheckinConfigKeyPrefix + pluginID
}

// configValueReader is the config-table read face the switch needs;
// *store.Store satisfies it. Kept narrow so the benefits round can use it
// without widening its own store interface.
type configValueReader interface {
	GetConfigValue(ctx context.Context, key string) (string, bool, error)
}

// pluginCheckinEnabledOf reads one plugin's persisted switch. Missing row,
// unreadable store, or an unparseable value all mean enabled: check-in is on
// by default and only an explicit "false" turns it off.
func pluginCheckinEnabledOf(ctx context.Context, st any, pluginID string) bool {
	r, ok := st.(configValueReader)
	if !ok || pluginID == "" {
		return true
	}
	raw, found, err := r.GetConfigValue(ctx, pluginCheckinConfigKey(pluginID))
	if err != nil || !found {
		return true
	}
	if b, ok := parseBoolValue(raw); ok {
		return b
	}
	return true
}

// capabilityToProto maps one normalized pluginrt capability onto the
// contract enum. The export-name -> capability mapping itself lives in
// pluginrt (capabilitiesOf); unknown words are dropped.
func capabilityToProto(c pluginrt.Capability) (adminv1.PluginCapability, bool) {
	switch c {
	case pluginrt.CapForward:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_FORWARD, true
	case pluginrt.CapQuota:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_QUOTA, true
	case pluginrt.CapCredential:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_CREDENTIAL, true
	case pluginrt.CapLogin:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_LOGIN, true
	case pluginrt.CapModels:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_MODELS, true
	case pluginrt.CapBenefits:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_BENEFITS, true
	case pluginrt.CapMcpTransform:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_MCP_TRANSFORM, true
	case pluginrt.CapWebSearch:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_WEB_SEARCH, true
	case pluginrt.CapActions:
		return adminv1.PluginCapability_PLUGIN_CAPABILITY_ACTIONS, true
	}
	return adminv1.PluginCapability_PLUGIN_CAPABILITY_UNSPECIFIED, false
}

// pluginStateToProto maps a registry/table state word onto the contract
// enum. Unknown words read UNSPECIFIED (the panel then treats the plugin
// as absent rather than guessing).
func pluginStateToProto(w string) adminv1.PluginState {
	switch pluginrt.State(w) {
	case pluginrt.StateActive:
		return adminv1.PluginState_PLUGIN_STATE_ACTIVE
	case pluginrt.StateOff:
		return adminv1.PluginState_PLUGIN_STATE_OFF
	case pluginrt.StateFailed:
		return adminv1.PluginState_PLUGIN_STATE_FAILED
	case pluginrt.StatePending:
		return adminv1.PluginState_PLUGIN_STATE_PENDING
	}
	return adminv1.PluginState_PLUGIN_STATE_UNSPECIFIED
}

// pluginToProto assembles one Plugin message: the table row is the
// state truth; label/capabilities/fields come from the Host's compiled
// manifest face; platforms are computed live from platform.plugin_ids.
func (s *service) pluginToProto(ctx context.Context, row store.PluginRow, platforms []store.PlatformRow) *adminv1.Plugin {
	p := &adminv1.Plugin{
		Id:    row.ID,
		State: pluginStateToProto(row.State),
		// 签到开关按 config 表的持久值现算（缺省 true，重启仍生效）。
		CheckinEnabled: pluginCheckinEnabledOf(ctx, s.deps.Providers, row.ID),
		Builtin:        IsBuiltinPluginRow(row),
	}
	label := row.ID
	if s.deps.Plugins != nil {
		for _, cand := range s.deps.Plugins.List() {
			if cand.Manifest.ID != row.ID {
				continue
			}
			if cand.Manifest.Label != "" {
				label = cand.Manifest.Label
			}
			if st, ok := s.deps.Plugins.PluginStateOf(row.ID); ok {
				// The registry word is the live one: a failed compile
				// reads FAILED even though the table still says off.
				p.State = pluginStateToProto(string(st))
			}
			for _, c := range s.deps.Plugins.CapabilitiesOf(row.ID) {
				if pc, ok := capabilityToProto(c); ok {
					p.Capabilities = append(p.Capabilities, pc)
				}
			}
			if cand.Manifest.Quota != nil {
				for _, raw := range cand.Manifest.Quota.Fields {
					if f := quotaFieldToProto(raw); f != nil {
						p.Fields = append(p.Fields, f)
					}
				}
			}
			for _, a := range cand.Manifest.Actions {
				p.Actions = append(p.Actions, &adminv1.PluginAction{Id: a.ID, Label: a.Label})
			}
			break
		}
	}
	if label == "" {
		label = row.ID
	}
	// Fall back to the stored manifest's label when the Host has no
	// entry (plugin dir vanished, DB row outlived it).
	if p.Label == "" {
		var m struct {
			Label string `json:"label"`
		}
		if row.Manifest != "" && json.Unmarshal([]byte(row.Manifest), &m) == nil && m.Label != "" {
			label = m.Label
		}
	}
	p.Label = label
	for _, pr := range platforms {
		if !slices.Contains(pr.PluginIDs, row.ID) {
			continue
		}
		p.Platforms = append(p.Platforms, &adminv1.PluginPlatform{
			PlatformId: pr.RouteAddress,
			Label:      pr.Label,
			BaseUrl:    pr.BaseURL,
		})
	}
	return p
}

// ListPlugins answers every registered plugin (plugin table rows),
// off and failed included: state from the table, capabilities/fields
// from the Host face, platforms computed from platform.plugin_ids.
// A nil store face answers an empty list (unwired = nothing to show);
// a store error answers CodeInternal.
func (s *service) ListPlugins(
	ctx context.Context,
	req *connect.Request[adminv1.ListPluginsRequest],
) (*connect.Response[adminv1.ListPluginsResponse], error) {
	out := &adminv1.ListPluginsResponse{Plugins: []*adminv1.Plugin{}}
	st := s.pluginStoreOf()
	if st == nil {
		return connect.NewResponse(out), nil
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	platforms, err := st.ListPlatforms(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	for _, row := range rows {
		out.Plugins = append(out.Plugins, s.pluginToProto(ctx, row, platforms))
	}
	return connect.NewResponse(out), nil
}

// SeedPluginPlatforms plants a FORWARD plugin's platform row from its
// manifest (design §2.3): id/label/kind/region come from the plugin itself,
// so a plugin loaded from any source (local directory or git) seeds its own
// platform without a host-side preset/kind table. A row that already exists
// is claimed, never duplicated. Pure-quota plugins own no rows and callers
// do not invoke this.
func SeedPluginPlatforms(ctx context.Context, st PluginStore, m pluginrt.Manifest) error {
	pluginID := strings.TrimSpace(m.ID)
	if pluginID == "" {
		return nil
	}
	row, found, err := st.GetPlatformFull(ctx, pluginID)
	if err != nil {
		return fmt.Errorf("admin: seed platform %s: %w", pluginID, err)
	}
	if found {
		if !slices.Contains(row.PluginIDs, pluginID) {
			if err := st.ClaimPlatformPlugin(ctx, pluginID, pluginID); err != nil {
				return err
			}
		}
		return nil
	}
	label := strings.TrimSpace(m.Label)
	if label == "" {
		label = pluginID
	}
	region := ""
	if len(m.Regions) > 0 {
		region = strings.TrimSpace(m.Regions[0])
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: pluginID, Label: label, BaseURL: "", Models: emptyModelsJSON(),
		TraitsFromCommon: true, Kind: strings.TrimSpace(m.Kind), Region: region,
		Headers: "[]", CreatedAt: now, UpdatedAt: now, PluginIDs: []string{pluginID},
	}); err != nil {
		return fmt.Errorf("admin: seed platform %s: %w", pluginID, err)
	}
	return nil
}

// SetPluginState is the one switch face (design §2.3):
//   - ACTIVE: seed (FORWARD plugins only) -> flip the registry ->
//     write state=active. A failed compile answers ok=false with the
//     verbatim error and the table does not move.
//   - OFF: write state=off -> take the plugin off the registry.
//
// Callers setting FAILED/PENDING/UNSPECIFIED get ok=false: those states
// are observations, not instructions.
func (s *service) SetPluginState(
	ctx context.Context,
	req *connect.Request[adminv1.SetPluginStateRequest],
) (*connect.Response[adminv1.SetPluginStateResponse], error) {
	st := s.pluginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetPluginId())
	row, found, err := st.GetPluginRow(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return connect.NewResponse(&adminv1.SetPluginStateResponse{
			Ok:      false,
			Message: fmt.Sprintf("plugin %s is not registered", emptyOr(id, "(empty)")),
		}), nil
	}
	target := req.Msg.GetState()
	if target == adminv1.PluginState_PLUGIN_STATE_OFF && IsBuiltinPluginRow(row) {
		return connect.NewResponse(&adminv1.SetPluginStateResponse{
			Ok:      false,
			Message: fmt.Sprintf("plugin %s is built in and cannot be disabled", row.ID),
			Plugin:  s.pluginToProto(ctx, row, nil),
		}), nil
	}
	switch target {
	case adminv1.PluginState_PLUGIN_STATE_ACTIVE:
		// Seed first (cheap, idempotent), then compile+flip, then write.
		// The manifest is the truth for the seeded row: no host-side preset
		// table (a git or locally loaded plugin seeds by its own manifest).
		var manifest pluginrt.Manifest
		if s.deps.Plugins != nil {
			for _, cand := range s.deps.Plugins.List() {
				if cand.Manifest.ID == id {
					manifest = cand.Manifest
					break
				}
			}
		}
		if manifest.ID == "" {
			// Fall back to the stored manifest (Host entry may be failed).
			_ = json.Unmarshal([]byte(row.Manifest), &manifest)
		}
		// A webSearch provider id that collides with a built-in or another
		// active plugin must never be enabled: the directory would carry two
		// meanings for one configured id. The row stays off and the reason
		// names both ids so the panel can show why the switch refused.
		if providerID, conflict := s.webSearchProviderConflict(id, manifest); conflict {
			slog.Warn("plugin web-search provider conflict on enable", "plugin", id, "provider", providerID)
			return connect.NewResponse(&adminv1.SetPluginStateResponse{
				Ok:      false,
				Message: fmt.Sprintf("插件 %s 的搜索 provider %s 冲突：provider id %s 已被占用，与已有 provider 冲突", id, providerID, providerID),
				Plugin:  s.pluginToProto(ctx, row, nil),
			}), nil
		}
		hasForward := false
		if s.deps.Plugins != nil {
			for _, c := range s.deps.Plugins.CapabilitiesOf(id) {
				if c == pluginrt.CapForward {
					hasForward = true
					break
				}
			}
		}
		if hasForward {
			if manifest.ID == "" {
				manifest.ID = id
			}
			if err := SeedPluginPlatforms(ctx, st, manifest); err != nil {
				return connect.NewResponse(&adminv1.SetPluginStateResponse{
					Ok:      false,
					Message: err.Error(),
					Plugin:  s.pluginToProto(ctx, row, nil),
				}), nil
			}
		}
		if s.deps.Plugins != nil {
			if err := s.deps.Plugins.SetPluginEnabled(ctx, id, true); err != nil {
				return connect.NewResponse(&adminv1.SetPluginStateResponse{
					Ok:      false,
					Message: err.Error(),
					Plugin:  s.pluginToProto(ctx, row, nil),
				}), nil
			}
		}
		if err := st.SetPluginRowState(ctx, id, string(pluginrt.StateActive)); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		row.State = "active"
		// 写时机②（倒挂）：登记态已翻为 active 后扫一遍现有 platform
		// 行，把命中的插件 id 补进 plugin_ids（matchPlatformPlugins
		// 一处判定；只认 ACTIVE 插件）。
		if err := backfillPlatformPluginIDs(ctx, st, s.deps.Plugins); err != nil {
			return connect.NewResponse(&adminv1.SetPluginStateResponse{
				Ok:      false,
				Message: err.Error(),
				Plugin:  s.pluginToProto(ctx, row, nil),
			}), nil
		}
	case adminv1.PluginState_PLUGIN_STATE_OFF:
		if err := st.SetPluginRowState(ctx, id, string(pluginrt.StateOff)); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		if s.deps.Plugins != nil {
			if err := s.deps.Plugins.SetPluginEnabled(ctx, id, false); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		}
		row.State = "off"
	default:
		return connect.NewResponse(&adminv1.SetPluginStateResponse{
			Ok:      false,
			Message: fmt.Sprintf("state %v is not a switch target (only ACTIVE/OFF)", target),
			Plugin:  s.pluginToProto(ctx, row, nil),
		}), nil
	}
	// The switch landed in the plugin table; sync the provider catalogue so
	// a webSearch plugin's provider row exists (or stays stored-but-invisible
	// when turned off) before the panel or dispatch reads it.
	s.syncWebToolProvidersAfterPluginChange(ctx, id)
	platforms, _ := st.ListPlatforms(ctx)
	return connect.NewResponse(&adminv1.SetPluginStateResponse{
		Ok:     true,
		Plugin: s.pluginToProto(ctx, row, platforms),
	}), nil
}

// pluginHasBenefitsCapability reports whether the loaded plugin exports the
// benefits hook, and whether the host could answer at all. unknown=false means
// the host is not wired or has no compile result for the id (the caller cannot
// gate on it), true means the capability set was readable.
func (s *service) pluginHasBenefitsCapability(id string) (has, known bool) {
	if s.deps.Plugins == nil || id == "" {
		return false, false
	}
	caps := s.deps.Plugins.CapabilitiesOf(id)
	if len(caps) == 0 {
		return false, false
	}
	for _, c := range caps {
		if c == pluginrt.CapBenefits {
			return true, true
		}
	}
	return false, true
}

// SetPluginCheckinEnabled is the per-plugin check-in switch (problem.md:
// 签到移到插件页、有签到功能的插件要有是否开启签到的选项). The switch is
// persisted per plugin in the config table (PLUGIN_CHECKIN:<pluginID>) so a
// restart keeps it; the periodic round and RunBenefitNow both read it before
// dispatching an account's benefits hook.
//
// Only a registered plugin that really exports the benefits hook is accepted:
// toggling a forward/quota-only plugin would be a switch that does nothing.
// When the host cannot report capabilities (not wired, or no compile result
// for the id), the row's existence is the only check — never a fabricated
// rejection.
func (s *service) SetPluginCheckinEnabled(
	ctx context.Context,
	req *connect.Request[adminv1.SetPluginCheckinEnabledRequest],
) (*connect.Response[adminv1.SetPluginCheckinEnabledResponse], error) {
	st := s.pluginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetPluginId())
	if id == "" {
		return connect.NewResponse(&adminv1.SetPluginCheckinEnabledResponse{
			Ok:      false,
			Message: "plugin id is empty",
		}), nil
	}
	row, found, err := st.GetPluginRow(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return connect.NewResponse(&adminv1.SetPluginCheckinEnabledResponse{
			Ok:      false,
			Message: fmt.Sprintf("plugin %s is not registered", id),
		}), nil
	}
	if has, known := s.pluginHasBenefitsCapability(id); known && !has {
		return connect.NewResponse(&adminv1.SetPluginCheckinEnabledResponse{
			Ok:      false,
			Message: fmt.Sprintf("plugin %s has no BENEFITS capability; the check-in switch does not apply", id),
			Plugin:  s.pluginToProto(ctx, row, nil),
		}), nil
	}
	value := "true"
	if !req.Msg.GetEnabled() {
		value = "false"
	}
	if err := st.SetConfigValue(ctx, pluginCheckinConfigKey(id), value); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	platforms, _ := st.ListPlatforms(ctx)
	return connect.NewResponse(&adminv1.SetPluginCheckinEnabledResponse{
		Ok:     true,
		Plugin: s.pluginToProto(ctx, row, platforms),
	}), nil
}
