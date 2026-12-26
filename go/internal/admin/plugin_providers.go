package admin

// plugin_providers.go merges active plugin webSearch providers into the
// same catalogue the built-in providers use. The admin face reads the
// plugin host through an optional interface so test doubles that only
// implement the older PluginLister face keep working unchanged, while a
// real pluginrt.Host contributes its active search plugins here.

import (
	"strings"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/webaccess"
)

// webSearchPluginLister is the optional plugin-host face for search
// providers. *pluginrt.Host satisfies it.
type webSearchPluginLister interface {
	ActiveWebSearchPlugins() []pluginrt.WebSearchPlugin
}

// pluginWebSearchProviders returns the active plugin search providers in
// registry order, or nil when no host face can supply them.
func (s *service) pluginWebSearchProviders() []pluginrt.WebSearchPlugin {
	if s == nil || s.deps.Plugins == nil {
		return nil
	}
	lister, ok := s.deps.Plugins.(webSearchPluginLister)
	if !ok {
		return nil
	}
	return lister.ActiveWebSearchPlugins()
}

// allSearchProviderDescriptors is the full provider catalogue: built-ins
// in their declared order, then plugin providers in registry order. A
// plugin provider whose id collides with a built-in or an earlier plugin
// is dropped here, matching the dispatch lookup, because the panel must
// never offer a switch for a provider that cannot run.
func (s *service) allSearchProviderDescriptors() []webaccess.ProviderDescriptor {
	out := webaccess.SearchProviderDescriptors()
	seen := make(map[string]bool, len(out))
	for _, d := range out {
		seen[d.ID] = true
	}
	for _, wp := range s.pluginWebSearchProviders() {
		desc := webaccess.DescriptorFromWebSearchPlugin(wp)
		if desc.ID == "" || seen[desc.ID] {
			continue
		}
		seen[desc.ID] = true
		out = append(out, desc)
	}
	return out
}

// webSearchProviderConflict reports whether enabling this plugin would
// register a search provider id that is already taken, by a built-in
// provider or by another active webSearch plugin. The plugin itself is
// excluded so re-enabling an active plugin stays idempotent.
func (s *service) webSearchProviderConflict(pluginID string, manifest pluginrt.Manifest) (string, bool) {
	if len(manifest.WebProviders) == 0 {
		return "", false
	}
	builtin := map[string]bool{}
	for _, d := range webaccess.SearchProviderDescriptors() {
		builtin[d.ID] = true
	}
	providerID := ""
	for _, ws := range manifest.WebProviders {
		if builtin[ws.ID] {
			return ws.ID, true
		}
		providerID = ws.ID
	}
	if s.deps.Plugins == nil || providerID == "" {
		return providerID, false
	}
	ids := map[string]bool{}
	for _, ws := range manifest.WebProviders {
		ids[ws.ID] = true
	}
	for _, cand := range s.deps.Plugins.List() {
		if cand.Manifest.ID == pluginID || cand.State != pluginrt.StateActive {
			continue
		}
		conflict := ""
		for _, ws := range cand.Manifest.WebProviders {
			if ids[ws.ID] {
				conflict = ws.ID
				break
			}
		}
		if conflict == "" {
			continue
		}
		for _, c := range s.deps.Plugins.CapabilitiesOf(cand.Manifest.ID) {
			if c == pluginrt.CapWebSearch {
				return conflict, true
			}
		}
	}
	return providerID, false
}

// pluginSettingDefs projects every plugin-declared config field that the
// static catalogue does not already own, for ListConfig. Every loaded plugin
// manifest participates (not just web-search providers), and duplicate keys
// across plugins keep every declaring plugin as an owner, so a shared prefix
// (qoder / qoder-cn) shows while either owner is active. A key a built-in
// already declares stays with the built-in entry.
func (s *service) pluginSettingDefs() []settingDef {
	if s == nil || s.deps.Plugins == nil {
		return nil
	}
	var out []settingDef
	index := map[string]int{}
	for _, pl := range s.deps.Plugins.List() {
		pid := strings.TrimSpace(pl.Manifest.ID)
		if pid == "" {
			continue
		}
		if pl.State != "" && pl.State != pluginrt.StateActive {
			continue
		}
		for _, field := range pl.Manifest.ConfigFields {
			key := field.Key
			if key == "" {
				continue
			}
			if _, taken := userSettingByKey[key]; taken {
				continue
			}
			if idx, ok := index[key]; ok {
				found := false
				for _, id := range out[idx].PluginIDs {
					if id == pid {
						found = true
						break
					}
				}
				if !found {
					out[idx].PluginIDs = append(out[idx].PluginIDs, pid)
				}
				continue
			}
			label := field.Label
			if label == "" {
				label = key
			}
			fieldType := field.Type
			if fieldType == "" {
				fieldType = "string"
			}
			index[key] = len(out)
			out = append(out, settingDef{
				Key:         key,
				Type:        fieldType,
				Fallback:    field.Fallback,
				Label:       label,
				Description: field.Description,
				Hot:         true,
				Secret:      field.Secret,
				PluginIDs:   []string{pid},
				Unit:        field.Unit,
			})
		}
	}
	return out
}

func (s *service) pluginSettingDefForKey(key string) (settingDef, bool) {
	for _, def := range s.pluginSettingDefs() {
		if def.Key == key {
			return def, true
		}
	}
	return settingDef{}, false
}
