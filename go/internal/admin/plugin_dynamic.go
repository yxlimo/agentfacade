package admin

import (
	"strings"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// manifestForPlatform returns the loaded plugin manifest that owns a
// platform id (the manifest id itself). Platform rows created from a
// plugin manifest are named after it, regardless of where the plugin was
// loaded from (local dir or git checkout).
func (s *service) manifestForPlatform(platformID string) (pluginrt.Manifest, bool) {
	if s == nil || s.deps.Plugins == nil || platformID == "" {
		return pluginrt.Manifest{}, false
	}
	for _, p := range s.deps.Plugins.List() {
		if p.Manifest.ID == platformID {
			return p.Manifest, true
		}
	}
	return pluginrt.Manifest{}, false
}

func (s *service) manifestForPluginID(id string) (pluginrt.Manifest, bool) {
	return s.manifestForPlatform(id)
}

func (s *service) pluginManifests() []pluginrt.Manifest {
	if s == nil || s.deps.Plugins == nil {
		return nil
	}
	ps := s.deps.Plugins.List()
	out := make([]pluginrt.Manifest, 0, len(ps))
	for _, p := range ps {
		if p.Manifest.ID != "" {
			out = append(out, p.Manifest)
		}
	}
	return out
}

// kindOfMergedRow resolves the kind word for an account/platform row:
// row kind first, then the owning plugin manifest's kind. No static
// preset table.
func (s *service) kindOfMergedRow(platformID, rowKind string) string {
	if k := strings.ToLower(strings.TrimSpace(rowKind)); k != "" {
		return k
	}
	if m, ok := s.manifestForPlatform(platformID); ok {
		return strings.ToLower(strings.TrimSpace(m.Kind))
	}
	return ""
}

// inferWithForRow resolves a row's credential source from its owning plugin
// manifest (inferWith), falling back to the legacy kind table only when no
// plugin owns the row.
func (s *service) inferWithForRow(row store.ProviderRow) string {
	if m, ok := s.manifestForPlatform(row.Platform); ok {
		if v := strings.ToLower(strings.TrimSpace(m.InferWith)); v != "" {
			return v
		}
	}
	for _, id := range row.PluginIDs {
		if m, ok := s.manifestForPluginID(id); ok {
			if v := strings.ToLower(strings.TrimSpace(m.InferWith)); v != "" {
				return v
			}
		}
	}
	return ""
}

// isPluginKind reports whether a kind belongs to a loaded plugin manifest
// (any plugin source). The old hardcoded simulated-kind map is retired;
// built-in dialect kinds stay in creatableKinds.
func (s *service) isPluginKind(kind string) bool {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" {
		return false
	}
	for _, m := range s.pluginManifests() {
		if strings.ToLower(strings.TrimSpace(m.Kind)) == kind {
			return true
		}
	}
	return false
}

func (s *service) pluginsOfKind(kind string) []pluginrt.Manifest {
	kind = strings.ToLower(strings.TrimSpace(kind))
	var out []pluginrt.Manifest
	for _, m := range s.pluginManifests() {
		if strings.ToLower(strings.TrimSpace(m.Kind)) == kind {
			out = append(out, m)
		}
	}
	return out
}
