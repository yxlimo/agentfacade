package pipeline

import (
	"net/url"
	"strings"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// InferWithSession and InferWithAPIKey are the inference credential forms a
// plugin manifest may declare through platforms[].inferWith or quota.inferWith.
const (
	InferWithSession = "session"
	InferWithAPIKey  = "api_key"
)

// InferWithOf resolves the inference credential form for one account or kind
// from the scanned plugin manifests alone. ownerID is the owning plugin id when
// known (platform.plugin_id, platform.plugin_ids[0], or the platform id), kind
// is the row's kind word, and baseURL lets a quota-only plugin's inferWith
// attach to its platform row when no plugin id is associated yet. An api_key
// default keeps synthetic rows without any manifest usable.
func InferWithOf(manifests []pluginrt.Manifest, ownerID, kind, baseURL string) string {
	kind = strings.ToLower(strings.TrimSpace(kind))
	ownerID = strings.TrimSpace(ownerID)
	baseURL = strings.TrimSpace(baseURL)

	if ownerID != "" {
		for _, m := range manifests {
			if strings.TrimSpace(m.ID) != ownerID {
				continue
			}
			if v := normalizeInferWith(m.InferWithForKind(kind)); v != "" {
				return v
			}
		}
	}
	if kind != "" {
		for _, m := range manifests {
			if _, ok := m.PlatformEntryForKind(kind); !ok {
				continue
			}
			if v := normalizeInferWith(m.InferWithForKind(kind)); v != "" {
				return v
			}
		}
	}
	if baseURL != "" {
		for _, m := range manifests {
			if m.Quota == nil {
				continue
			}
			v := normalizeInferWith(m.Quota.InferWith)
			if v == "" {
				continue
			}
			for _, declared := range m.Quota.BaseURLs {
				if BaseURLMatches(baseURL, declared) {
					return v
				}
			}
		}
	}
	return InferWithAPIKey
}

// InferWithForRow resolves one account row's inference credential form from
// the manifests the catalog can see. Both routing reachability and admin's
// credential slots call this same resolution so no kind name list can drift.
func InferWithForRow(manifests []pluginrt.Manifest, row store.ProviderRow) string {
	ownerID := strings.TrimSpace(row.PluginID)
	if ownerID == "" && len(row.PluginIDs) > 0 {
		ownerID = strings.TrimSpace(row.PluginIDs[0])
	}
	if ownerID == "" {
		ownerID = strings.TrimSpace(row.Platform)
	}
	base := strings.TrimSpace(row.BaseURL)
	if res, err := store.ResolvePlatformProtocol(row.PlatformRow(), ""); err == nil && res.BaseURL != "" {
		base = res.BaseURL
	}
	return InferWithOf(manifests, ownerID, row.Kind, base)
}

// ManifestsOf returns the scanned manifests exposed by a plugin host, or nil
// when the catalog has no manifest source (synthetic rows default to api_key).
func ManifestsOf(hooks any) []pluginrt.Manifest {
	switch v := hooks.(type) {
	case interface{ Manifests() []pluginrt.Manifest }:
		return v.Manifests()
	case interface{ List() []pluginrt.Plugin }:
		ps := v.List()
		out := make([]pluginrt.Manifest, 0, len(ps))
		for _, p := range ps {
			out = append(out, p.Manifest)
		}
		return out
	}
	return nil
}

func normalizeInferWith(v string) string {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == InferWithSession || v == InferWithAPIKey {
		return v
	}
	return ""
}

// BaseURLMatches compares two platform base URLs after scheme+host and
// trailing-slash normalization. Address equality is the single comparison
// shared by quota-plugin attachment and credential-form resolution.
func BaseURLMatches(rowBase, declared string) bool {
	a := strings.TrimSpace(rowBase)
	b := strings.TrimSpace(declared)
	if a == "" || b == "" {
		return false
	}
	au, aerr := url.Parse(a)
	bu, berr := url.Parse(b)
	if aerr != nil || berr != nil || au.Scheme == "" || bu.Scheme == "" {
		return a == b
	}
	norm := func(u *url.URL) string {
		p := u.Path
		if len(p) > 1 {
			p = strings.TrimRight(p, "/")
		}
		return p
	}
	return au.Scheme+"://"+au.Host == bu.Scheme+"://"+bu.Host && norm(au) == norm(bu)
}
