package agentchat

import (
	"context"
	"fmt"
	"strings"

	"agentfacade/internal/pluginrt"
)

// HostPluginOps adapts pluginrt.Host to the agent chat plugin tools.
type HostPluginOps struct {
	Host *pluginrt.Host
	// PluginSource resolves a plugin's registered source (its git remote
	// for downloaded plugins) for plugin_list; nil leaves Source empty
	// because the host registry itself does not carry sources.
	PluginSource func(ctx context.Context, pluginID string) string
}

func pluginSnapshotOf(p pluginrt.Plugin) PluginSnapshot {
	snap := PluginSnapshot{
		ID:    p.Manifest.ID,
		Label: p.Manifest.DisplayLabel(),
		State: string(p.State),
		Path:  p.Path,
		API:   p.Manifest.API,
		Kind:  p.Manifest.FirstKind(),
		Login: p.Manifest.LoginForKind(""),
	}
	if p.Err != nil {
		snap.Error = p.Err.Error()
	}
	return snap
}

func (h HostPluginOps) List(ctx context.Context) ([]PluginSnapshot, error) {
	if h.Host == nil {
		return nil, fmt.Errorf("plugin host is not configured")
	}
	plugins := h.Host.List()
	out := make([]PluginSnapshot, 0, len(plugins))
	for _, p := range plugins {
		snap := pluginSnapshotOf(p)
		if h.PluginSource != nil {
			snap.Source = h.PluginSource(ctx, snap.ID)
		}
		out = append(out, snap)
	}
	return out, nil
}

// Reload recompiles the plugin from disk. pluginrt replaces the registry entry
// even when the reload fails, so the plugin is failed afterwards and not
// "still active": the error goes back to the caller as the tool failure and
// plugin_list reports the new state
func (h HostPluginOps) Reload(ctx context.Context, id string) (PluginSnapshot, error) {
	if h.Host == nil {
		return PluginSnapshot{}, fmt.Errorf("plugin host is not configured")
	}
	id = strings.TrimSpace(id)
	if err := h.Host.Reload(ctx, id); err != nil {
		return PluginSnapshot{}, err
	}
	for _, p := range h.Host.List() {
		if p.Manifest.ID == id {
			snap := pluginSnapshotOf(p)
			if h.PluginSource != nil {
				snap.Source = h.PluginSource(ctx, snap.ID)
			}
			return snap, nil
		}
	}
	return PluginSnapshot{}, fmt.Errorf("plugin %q not found after reload", id)
}
