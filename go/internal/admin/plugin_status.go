package admin

import (
	"strings"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
)

// platformPluginKnownCapabilities mirrors the TS PlatformCapability list
// (lib/upstream/platform-plugin.ts) so the panel's plugin badge reads the same
// registered/missing words in both implementations.
var platformPluginKnownCapabilities = []string{
	"kind",
	"configGroups",
	"login",
	"quota",
	"forward",
	"catalogRefresh",
	"health",
	"credential",
	"startup",
	"job",
}

// pluginStatusOf builds the Upstream.plugin field for a platform that has a
// loaded plugin registered under that platform id. It is the Go counterpart of
// TS pluginViewOf/platformPluginOf: no manifest match means nil (the panel must
// not see a fabricated "all missing" status).
func (s *service) pluginStatusOf(platformID, pluginID string) *adminv1.PluginStatus {
	if s == nil || s.deps.Plugins == nil || platformID == "" {
		return nil
	}
	// The owning plugin resolves through the row's plugin_id first
	// (one plugin backs many rows); the platform-id-as-plugin-id match
	// keeps pre-decoupling rows working.
	wantID := pluginID
	if wantID == "" {
		wantID = platformID
	}
	wantID = strings.TrimSpace(wantID)
	var found *pluginrt.Plugin
	for _, pl := range s.deps.Plugins.List() {
		if pl.Manifest.ID == wantID {
			p := pl
			found = &p
			break
		}
	}
	if found == nil {
		return nil
	}

	got := map[string]bool{}
	m := found.Manifest
	if len(m.Platforms) > 0 {
		got["kind"] = true
	}
	if len(m.ConfigGroups) > 0 {
		got["configGroups"] = true
	}
	if m.LoginForKind("") != "" {
		got["login"] = true
	}
	for _, c := range s.deps.Plugins.CapabilitiesOf(wantID) {
		switch c {
		case pluginrt.CapForward:
			got["forward"] = true
		case pluginrt.CapQuota:
			got["quota"] = true
		case pluginrt.CapCredential:
			got["credential"] = true
		case pluginrt.CapLogin:
			got["login"] = true
		}
	}
	if hc, ok := s.deps.Plugins.(hookChecker); ok {
		if hc.HasHook(wantID, "catalogRefresh") {
			got["catalogRefresh"] = true
		}
		if hc.HasHook(wantID, "health") {
			got["health"] = true
		}
		if hc.HasHook(wantID, "jobs") {
			got["job"] = true
		}
		if hpc, ok := s.deps.Plugins.(interface {
			HasHookPath(pluginID, path string) bool
		}); ok {
			if hpc.HasHookPath(wantID, "startup.ensure") {
				got["startup"] = true
			}
		} else if hc.HasHook(wantID, "startup") {
			got["startup"] = true
		}
	}

	state := found.State
	if st, ok := s.deps.Plugins.PluginStateOf(wantID); ok {
		state = st
	}
	out := &adminv1.PluginStatus{
		Id:         wantID,
		Registered: []string{},
		Missing:    []string{},
		State:      pluginStateToProto(string(state)),
	}
	for _, name := range platformPluginKnownCapabilities {
		if got[name] {
			out.Registered = append(out.Registered, name)
		} else {
			out.Missing = append(out.Missing, name)
		}
	}
	if state == pluginrt.StateFailed && found.Err != nil {
		out.Why = found.Err.Error()
	}
	return out
}
