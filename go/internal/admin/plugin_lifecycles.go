// plugin_lifecycles.go — host-side dispatch of plugin startup and catalogue
// refresh hooks. The plugin owns its in-memory catalogue and persists it
// through host.store; the host only drives the lifecycle and replays the
// published routing seed after a plugin refresh.
package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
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
		return
	}
	s.reseedCatalog(ctx, st)
}

// afterLoginForAccount synchronously dispatches startup.afterLogin after a
// successful login so the next ListModels already sees the refreshed
// catalogue. A missing hook, missing row, or hook error is WARN only: the
// credential is already saved and the login must not fail.
func (s *service) afterLoginForAccount(ctx context.Context, st loginStore, pluginID, accountID string, row store.ProviderRow) {
	if accountID == "" {
		return
	}
	caller := s.pluginLifecycleCaller()
	if caller == nil || !caller.HasHookPath(pluginID, "startup.afterLogin") {
		return
	}
	if row.ID == "" && st != nil {
		if r, found, err := st.GetProvider(ctx, accountID); err == nil && found {
			row = r
		}
	}
	if row.ID == "" || row.Platform == "" {
		return
	}
	callCtx := s.callCtxForRow(ctx, row)
	if _, err := caller.CallForAccount(callCtx, pluginID, row.ID, "startup.afterLogin", accountRefOf(row)); err != nil {
		slog.Warn("[PLUGIN] startup.afterLogin failed", "plugin", pluginID, "account", row.ID,
			"error", scrubCredentialText(err.Error(), nil))
		return
	}
	if pst := s.platformStoreOf(); pst != nil {
		s.reseedCatalog(ctx, pst)
	}
}

// refreshPluginPlatformModels is the manual RefreshPlatformModels branch for
// plugin-registered platforms. The plugin writes its own catalogue through
// host.store; platform.models is untouched (no open-platform pull round).
func (s *service) refreshPluginPlatformModels(ctx context.Context, st platformStore, row store.PlatformRow) (*connect.Response[adminv1.RefreshPlatformModelsResponse], error) {
	answer := func(ok bool, message string, ids []string) (*connect.Response[adminv1.RefreshPlatformModelsResponse], error) {
		return connect.NewResponse(&adminv1.RefreshPlatformModelsResponse{
			Ok: ok, Message: message, Models: ids,
		}), nil
	}
	caller := s.pluginLifecycleCaller()
	if caller == nil {
		return answer(false, "插件宿主未就绪，无法刷新目录", []string{})
	}
	pluginID := s.pluginForRowHook(row, store.ProviderRow{}, caller, "catalogRefresh")
	if pluginID == "" {
		return answer(false, fmt.Sprintf("插件未导出 catalogRefresh，无法刷新 %s 的目录", row.RouteAddress), []string{})
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return answer(false, scrubCredentialText(fmt.Sprintf("无法获取模型目录：%s", err.Error()), nil), []string{})
	}
	var accounts []store.ProviderRow
	for _, p := range providers {
		if p.Platform == row.RouteAddress && p.Enabled && p.PlatformEnabledOrDefault() {
			accounts = append(accounts, p)
		}
	}
	if len(accounts) == 0 {
		return answer(false, "这个平台没有启用的账号，无法刷新目录", []string{})
	}
	var ids []string
	seen := map[string]bool{}
	var failures []string
	succeeded := 0
	for _, acct := range accounts {
		callCtx := s.callCtxForRow(ctx, acct)
		if _, err := caller.CallMulti(callCtx, pluginID, acct.ID, "catalogRefresh",
			accountRefOf(acct), map[string]any{"force": true}); err != nil {
			msg := scrubCredentialText(err.Error(), nil)
			failures = append(failures, fmt.Sprintf("%s: %s", acct.ID, msg))
			slog.Warn("[PLUGIN] catalogRefresh failed", "plugin", pluginID, "account", acct.ID, "error", msg)
			continue
		}
		modelIDs, err := s.pluginAccountModelIDs(callCtx, caller, pluginID, acct, row)
		if err != nil {
			msg := scrubCredentialText(err.Error(), nil)
			failures = append(failures, fmt.Sprintf("%s: %s", acct.ID, msg))
			slog.Warn("[PLUGIN] models after catalogRefresh failed", "plugin", pluginID, "account", acct.ID, "error", msg)
			continue
		}
		succeeded++
		for _, id := range modelIDs {
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if ids == nil {
		ids = []string{}
	}
	if succeeded == 0 {
		return answer(false, "插件目录刷新失败："+strings.Join(failures, "；"), ids)
	}
	// Plugin models live in the plugin's own store, not platform.models:
	// replay the seeded Published targets so routing sees the fresh list.
	s.reseedCatalog(ctx, st)
	message := fmt.Sprintf("已刷新 %d 个模型", len(ids))
	if len(failures) > 0 {
		message = fmt.Sprintf("已刷新 %d 个账号，%d 个失败：%s", succeeded, len(failures), strings.Join(failures, "；"))
	}
	return answer(true, message, ids)
}

func (s *service) pluginAccountModelIDs(ctx context.Context, caller pluginLifecycleCaller, pluginID string, acct store.ProviderRow, plat store.PlatformRow) ([]string, error) {
	ref := map[string]any{
		"accountId": acct.ID, "id": acct.ID,
		"platform": plat.RouteAddress, "kind": s.kindWordOfRow(acct),
	}
	raw, err := caller.CallForAccount(ctx, pluginID, acct.ID, "models", ref)
	if err != nil {
		return nil, err
	}
	var arr []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &arr); err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(arr))
	for _, m := range arr {
		if m.ID != "" {
			ids = append(ids, m.ID)
		}
	}
	return ids, nil
}
