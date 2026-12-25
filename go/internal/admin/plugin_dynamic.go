package admin

import (
	"context"
	"strings"

	"agentfacade/internal/pipeline"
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
// row kind first, then the owning plugin manifest's first entry kind.
func (s *service) kindOfMergedRow(platformID, rowKind string) string {
	if k := strings.ToLower(strings.TrimSpace(rowKind)); k != "" {
		return k
	}
	if m, ok := s.manifestForPlatform(platformID); ok {
		return m.FirstKind()
	}
	return ""
}

// inferWithForRow resolves a row's credential source from its owning
// plugin: the platform entry matching the row kind first, then the
// manifest-level fallbacks. Defaults to api_key when no manifest declares one.
func (s *service) inferWithForRow(row store.ProviderRow) string {
	return pipeline.InferWithForRow(s.pluginManifests(), row)
}

// inferWithOfKind resolves the inference credential form for a bare kind word
// from scanned manifests (used where no account row is at hand).
func (s *service) inferWithOfKind(kind string) string {
	return pipeline.InferWithOf(s.pluginManifests(), "", kind, "")
}

// isPluginKind reports whether a kind belongs to a loaded plugin
// manifest's platforms[] entries (any plugin source).
func (s *service) isPluginKind(kind string) bool {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" {
		return false
	}
	for _, m := range s.pluginManifests() {
		if _, ok := m.PlatformEntryForKind(kind); ok {
			return true
		}
	}
	return false
}

// pluginsOfKind returns the manifests declaring a platforms[] entry for
// kind.
func (s *service) pluginsOfKind(kind string) []pluginrt.Manifest {
	kind = strings.ToLower(strings.TrimSpace(kind))
	var out []pluginrt.Manifest
	for _, m := range s.pluginManifests() {
		if _, ok := m.PlatformEntryForKind(kind); ok {
			out = append(out, m)
		}
	}
	return out
}

// enabledPlatformEntry finds the platforms[] entry for kind declared by
// an enabled (active-state) plugin, with its owning plugin id. A kind
// no enabled plugin declares cannot create a platform row.
func (s *service) enabledPlatformEntry(kind string) (pluginrt.PlatformEntry, string, bool) {
	if s == nil || s.deps.Plugins == nil {
		return pluginrt.PlatformEntry{}, "", false
	}
	for _, p := range s.deps.Plugins.List() {
		entry, ok := p.Manifest.PlatformEntryForKind(kind)
		if !ok {
			continue
		}
		if st, known := s.deps.Plugins.PluginStateOf(p.Manifest.ID); known && st != pluginrt.StateActive {
			continue
		}
		return entry, p.Manifest.ID, true
	}
	return pluginrt.PlatformEntry{}, "", false
}

// callCtxForRow binds one account row's call context (account +
// platform) for plugin hooks: runtime pool bucketing, the narrowed
// fetch allowlist and host.platform() all read it.
func (s *service) callCtxForRow(ctx context.Context, row store.ProviderRow) context.Context {
	base := row.BaseURL
	if res, err := store.ResolvePlatformProtocol(row.PlatformRow(), ""); err == nil && res.BaseURL != "" {
		base = res.BaseURL
	}
	pc := &pluginrt.PlatformContext{
		PlatformID: row.Platform,
		Kind:       row.Kind,
		Label:      row.Label,
		BaseURL:    base,
		Enabled:    row.PlatformEnabledOrDefault(),
	}
	ownerID := strings.TrimSpace(row.PluginID)
	if ownerID == "" && len(row.PluginIDs) > 0 {
		ownerID = row.PluginIDs[0]
	}
	if ownerID != "" {
		if m, ok := s.manifestForPluginID(ownerID); ok {
			if pc.Label == "" {
				pc.Label = m.DisplayLabel()
			}
			if e, found := m.PlatformEntryForKind(row.Kind); found {
				pc.AllowedHosts = append([]string(nil), e.AllowedHosts...)
			}
		}
	}
	return pluginrt.WithCall(ctx, pluginrt.CallContext{
		Account:  &pluginrt.AccountRef{ID: row.ID},
		Platform: pc,
	})
}
