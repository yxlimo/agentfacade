package admin

import (
	"strings"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// resolvePluginID picks the concrete plugin for an account row. The platform
// row's own id and attached plugin_ids are authoritative (they come from the
// plugin manifest or user configuration); the kind fallback is only for legacy
// rows that carry no plugin association. This keeps plugins whose manifest
// kind is empty (or differs from an existing platform row's dialect kind)
// resolvable without any hardcoded kind table.
func resolvePluginID(lister PluginLister, row store.ProviderRow, kind string) string {
	if lister == nil {
		return ""
	}
	plugins := lister.List()
	for _, p := range plugins {
		if p.Manifest.ID != "" && p.Manifest.ID == row.Platform {
			return p.Manifest.ID
		}
	}
	for _, id := range row.PluginIDs {
		for _, p := range plugins {
			if p.Manifest.ID == id {
				return p.Manifest.ID
			}
		}
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" {
		return ""
	}
	var matching []pluginrt.Plugin
	for _, p := range plugins {
		if p.Manifest.ID == "" {
			continue
		}
		if func() bool { _, ok := p.Manifest.PlatformEntryForKind(kind); return ok }() {
			matching = append(matching, p)
		}
	}
	for _, p := range matching {
		if st, ok := lister.PluginStateOf(p.Manifest.ID); ok && st == pluginrt.StateActive {
			return p.Manifest.ID
		}
	}
	if len(matching) > 0 {
		return matching[0].Manifest.ID
	}
	return ""
}
