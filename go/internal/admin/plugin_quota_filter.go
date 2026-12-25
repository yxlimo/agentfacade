package admin

import (
	"slices"
	"strings"

	"agentfacade/internal/pluginrt"
)

// canonicalPluginID trims a stored plugin id without rewriting retired ids
func canonicalPluginID(_ PluginLister, id string) string {
	return strings.TrimSpace(id)
}

// canonicalPluginIDs drops empty and duplicate ids while preserving stored order
func canonicalPluginIDs(_ PluginLister, ids []string) []string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		canonical := canonicalPluginID(nil, id)
		if canonical == "" || slices.Contains(out, canonical) {
			continue
		}
		out = append(out, canonical)
	}
	return out
}

// pluginStateOf returns the effective registry state of a loaded plugin
func pluginStateOf(lister PluginLister, id string) (pluginrt.State, bool) {
	if lister == nil || id == "" {
		return "", false
	}
	if st, ok := lister.PluginStateOf(id); ok {
		return st, true
	}
	for _, p := range lister.List() {
		if p.Manifest.ID == id {
			return p.State, true
		}
	}
	return "", false
}
