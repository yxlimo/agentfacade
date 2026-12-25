// plugin_lifecycles.go — host-side dispatch of plugin startup hooks and
// host-owned catalogue pulls. The plugin reports its catalogue through
// catalogRefresh; the host keeps it in memory and replays the published
// routing seed after a refresh
package admin

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// pluginLifecycleCaller is the pluginrt.Host face used by lifecycle and
// catalogue-refresh dispatch. *pluginrt.Host satisfies it.
type pluginLifecycleCaller interface {
	CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error)
	CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error)
	HasHookPath(pluginID, hook string) bool
	PluginStateOf(id string) (pluginrt.State, bool)
}

func (s *service) pluginLifecycleCaller() pluginLifecycleCaller {
	if s == nil || s.deps.Plugins == nil {
		return nil
	}
	c, _ := s.deps.Plugins.(pluginLifecycleCaller)
	return c
}

func accountRefOf(row store.ProviderRow) map[string]any {
	return map[string]any{"accountId": row.ID, "id": row.ID}
}

// pluginForRowHook finds the active plugin owning row that exports hook.
// Platform/account plugin associations are authoritative first; loaded
// manifests declaring the row's platform id or kind backstop rows whose
// plugin_ids have not been backfilled yet.
func (s *service) pluginForRowHook(plat store.PlatformRow, row store.ProviderRow, caller pluginLifecycleCaller, hook string) string {
	if s == nil || caller == nil {
		return ""
	}
	seen := map[string]bool{}
	var candidates []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		candidates = append(candidates, id)
	}
	add(plat.PluginID)
	add(row.PluginID)
	for _, id := range plat.PluginIDs {
		add(id)
	}
	for _, id := range row.PluginIDs {
		add(id)
	}
	kind := strings.ToLower(strings.TrimSpace(row.Kind))
	if kind == "" {
		kind = strings.ToLower(strings.TrimSpace(plat.Kind))
	}
	for _, p := range s.deps.Plugins.List() {
		id := p.Manifest.ID
		if id == "" {
			continue
		}
		if id == plat.RouteAddress || id == row.Platform {
			add(id)
		}
		if kind != "" {
			if _, ok := p.Manifest.PlatformEntryForKind(kind); ok {
				add(id)
			}
		}
	}
	for _, id := range candidates {
		if state, ok := caller.PluginStateOf(id); !ok || state != pluginrt.StateActive {
			continue
		}
		if caller.HasHookPath(id, hook) {
			return id
		}
	}
	return ""
}

// StartPluginLifecycles launches the startup lifecycle sweep in the
// background (TS bootstrap). Hydration can wait for a login approval, so it
// must never hold up ListenAndServe; ctx bounds the goroutine.
func (s *service) StartPluginLifecycles(ctx context.Context) {
	if s == nil {
		return
	}
	go s.RunPluginStartup(ctx)
}

// RunPluginStartup sweeps enabled platform rows and their enabled accounts,
// dispatching startup.ensure → startup.describe (diagnostic) →
// startup.afterLogin for active plugins that export startup.ensure. Every
// failure is logged and skipped so one account never blocks the others.
func (s *service) RunPluginStartup(ctx context.Context) {
	caller := s.pluginLifecycleCaller()
	st := s.platformStoreOf()
	if caller == nil || st == nil {
		return
	}
	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		slog.Warn("[PLUGIN] startup platforms read failed", "error", err.Error())
		return
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		slog.Warn("[PLUGIN] startup accounts read failed", "error", err.Error())
		return
	}
	byPlatform := map[string][]store.ProviderRow{}
	for _, p := range providers {
		if p.IsMcp {
			continue
		}
		byPlatform[p.Platform] = append(byPlatform[p.Platform], p)
	}
	var wg sync.WaitGroup
	for _, plat := range plats {
		if ctx.Err() != nil {
			wg.Wait()
			return
		}
		if !plat.Enabled {
			continue
		}
		for _, row := range byPlatform[plat.RouteAddress] {
			if ctx.Err() != nil {
				wg.Wait()
				return
			}
			if !row.Enabled || !row.PlatformEnabledOrDefault() {
				continue
			}
			pluginID := s.pluginForRowHook(plat, row, caller, "startup.ensure")
			if pluginID == "" {
				continue
			}
			wg.Add(1)
			go func(pluginID string, row store.ProviderRow) {
				defer wg.Done()
				s.runAccountStartup(ctx, st, caller, pluginID, row)
			}(pluginID, row)
		}
	}
	wg.Wait()
	s.refreshStalePluginCatalogs(ctx)
}

func (s *service) runAccountStartup(ctx context.Context, st platformStore, caller pluginLifecycleCaller, pluginID string, row store.ProviderRow) {
	callCtx := s.callCtxForRow(ctx, row)
	ref := accountRefOf(row)
	if _, err := caller.CallForAccount(callCtx, pluginID, row.ID, "startup.ensure", ref); err != nil {
		slog.Warn("[PLUGIN] startup.ensure failed", "plugin", pluginID, "account", row.ID,
			"error", scrubCredentialText(err.Error(), nil))
		return
	}
	if caller.HasHookPath(pluginID, "startup.describe") {
		if _, err := caller.CallForAccount(callCtx, pluginID, row.ID, "startup.describe", ref); err != nil {
			slog.Warn("[PLUGIN] startup.describe failed", "plugin", pluginID, "account", row.ID,
				"error", scrubCredentialText(err.Error(), nil))
		}
	}
	if !caller.HasHookPath(pluginID, "startup.afterLogin") {
		return
	}
	if _, err := caller.CallForAccount(callCtx, pluginID, row.ID, "startup.afterLogin", ref); err != nil {
		slog.Warn("[PLUGIN] startup.afterLogin failed", "plugin", pluginID, "account", row.ID,
			"error", scrubCredentialText(err.Error(), nil))
	}
}

// afterLoginForAccount dispatches non-catalog startup.afterLogin duties and
// pulls the platform's host-owned catalogue right after a successful login so
// the next ListModels already sees the fresh models. The host owns the pull;
// plugin startup.afterLogin no longer fetches catalogues. A missing hook, row
// or platform and any hook/pull failure is WARN only: the credential is already
// saved and the login must not fail
func (s *service) afterLoginForAccount(ctx context.Context, st loginStore, pluginID, accountID string, row store.ProviderRow) {
	if accountID == "" && row.Platform == "" {
		return
	}
	if row.ID == "" && st != nil && accountID != "" {
		if r, found, err := st.GetProvider(ctx, accountID); err == nil && found {
			row = r
		}
	}
	caller := s.pluginLifecycleCaller()
	if caller != nil && row.ID != "" && caller.HasHookPath(pluginID, "startup.afterLogin") {
		callCtx := s.callCtxForRow(ctx, row)
		if _, err := caller.CallForAccount(callCtx, pluginID, row.ID, "startup.afterLogin", accountRefOf(row)); err != nil {
			slog.Warn("[PLUGIN] startup.afterLogin failed", "plugin", pluginID, "account", row.ID,
				"error", scrubCredentialText(err.Error(), nil))
		}
	}
	pst := s.platformStoreOf()
	if pst == nil {
		return
	}
	platformID := row.Platform
	if platformID == "" && st != nil && accountID != "" {
		if r, found, err := st.GetProvider(ctx, accountID); err == nil && found {
			platformID = r.Platform
		}
	}
	if platformID == "" {
		return
	}
	plat, found, err := pst.GetPlatformFull(ctx, platformID)
	if err != nil || !found {
		return
	}
	if out := s.pullPlatformCatalog(ctx, pst, plat, true); !out.ok {
		slog.Warn("[PLUGIN] after-login catalog refresh failed", "platform", platformID, "message", out.message)
	}
}
