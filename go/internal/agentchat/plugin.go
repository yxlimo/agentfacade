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
}

func pluginSnapshotOf(p pluginrt.Plugin) PluginSnapshot {
	snap := PluginSnapshot{
		ID:    p.Manifest.ID,
		Label: p.Manifest.Label,
		State: string(p.State),
		Path:  p.Path,
		API:   p.Manifest.API,
		Kind:  p.Manifest.Kind,
		Login: p.Manifest.Login,
	}
	if p.Err != nil {
		snap.Error = p.Err.Error()
	}
	return snap
}

func (h HostPluginOps) List(_ context.Context) ([]PluginSnapshot, error) {
	if h.Host == nil {
		return nil, fmt.Errorf("plugin host is not configured")
	}
	plugins := h.Host.List()
	out := make([]PluginSnapshot, 0, len(plugins))
	for _, p := range plugins {
		out = append(out, pluginSnapshotOf(p))
	}
	return out, nil
}

// Reload swaps the recompiled plugin in only on success; on failure the old
// entry stays active and the error is returned as a tool failure.
func (h HostPluginOps) Reload(ctx context.Context, id string) (PluginSnapshot, error) {
	if h.Host == nil {
		return PluginSnapshot{}, fmt.Errorf("plugin host is not configured")
	}
	if err := h.Host.Reload(ctx, strings.TrimSpace(id)); err != nil {
		return PluginSnapshot{}, err
	}
	for _, p := range h.Host.List() {
		if p.Manifest.ID == id {
			return pluginSnapshotOf(p), nil
		}
	}
	return PluginSnapshot{}, fmt.Errorf("plugin %q not found after reload", id)
}
