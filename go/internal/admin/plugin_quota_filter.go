package admin

import (
	"slices"
	"strings"

	"agentfacade/internal/pluginrt"
)

// retiredPluginAliases maps plugin ids retired by a manifest merge onto the
// current manifest id. Old platform rows keep the retired ids in plugin_ids,
// so without canonicalizing them a disabled merged plugin's rows look like
// user-created rows to both the backend and the panel
var retiredPluginAliases = map[string]string{
	"workbuddy-cn":     "workbuddy",
	"workbuddy-global": "workbuddy",
}

// canonicalPluginID resolves a stored plugin id to the loaded manifest id
func canonicalPluginID(lister PluginLister, id string) string {
	id = strings.TrimSpace(id)
	if next, ok := retiredPluginAliases[id]; ok {
		id = next
	}
	if lister == nil || id == "" {
		return id
	}
	for _, p := range lister.List() {
		if p.Manifest.ID == id {
			return id
		}
	}
	return id
}

// canonicalPluginIDs rewrites retired aliases and drops duplicates while
// preserving stored order
func canonicalPluginIDs(lister PluginLister, ids []string) []string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		canonical := canonicalPluginID(lister, id)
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

// hasLoadedPlugin reports whether any stored plugin id resolves to a loaded
// plugin, so platformRows with legacy plugin ids are marked registered
func hasLoadedPlugin(lister PluginLister, ids []string) bool {
	for _, id := range canonicalPluginIDs(lister, ids) {
		if _, ok := pluginStateOf(lister, id); ok {
			return true
		}
	}
	return false
}

// disabledPluginOwned reports whether a platform belongs only to disabled
// plugins. A platform owned by an active plugin or with no loaded plugin
// attached (user-created open platform) is never hidden
func disabledPluginOwned(lister PluginLister, pluginIDs []string, pluginID string) bool {
	ids := canonicalPluginIDs(lister, pluginIDs)
	if owner := canonicalPluginID(lister, pluginID); owner != "" && !slices.Contains(ids, owner) {
		ids = append(ids, owner)
	}
	found := false
	for _, id := range ids {
		st, ok := pluginStateOf(lister, id)
		if !ok {
			continue
		}
		found = true
		if st == pluginrt.StateActive {
			return false
		}
	}
	return found
}
