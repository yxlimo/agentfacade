package httpapi

import (
	"context"

	"agentfacade/internal/pluginrt"
)

// inferWithFakePlugins exposes manifest declarations to both admin and
// pipeline without compiling JS plugins.
type inferWithFakePlugins struct {
	manifests []pluginrt.Manifest
}

func (f inferWithFakePlugins) List() []pluginrt.Plugin {
	out := make([]pluginrt.Plugin, 0, len(f.manifests))
	for _, m := range f.manifests {
		out = append(out, pluginrt.Plugin{Manifest: m, State: pluginrt.StateActive})
	}
	return out
}

func (f inferWithFakePlugins) Manifests() []pluginrt.Manifest { return f.manifests }

func (f inferWithFakePlugins) HasHook(string, string) bool { return false }

func (f inferWithFakePlugins) CapabilitiesOf(string) []pluginrt.Capability { return nil }

func (f inferWithFakePlugins) PluginStateOf(string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}

func (f inferWithFakePlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }
