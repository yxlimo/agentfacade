package admin

// provider_catalogue_sync_test.go pins the startup ordering fix: the
// provider catalogue sync runs only after plugin registration, its
// catalogue covers registered plugins in any state, and legacy config
// state naming a plugin provider migrates by plugin id. It also pins the
// lifecycle semantics for plugin provider rows: disabling or deleting a
// plugin keeps its row stored but invisible, and re-enabling the same
// plugin inherits the stored state.

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

func providerRowByIDRaw(t *testing.T, st *store.Store, id string) (store.WebToolProviderRow, bool) {
	t.Helper()
	rows, err := st.ListWebToolProviders(context.Background())
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	for _, r := range rows {
		if r.ID == id {
			return r, true
		}
	}
	return store.WebToolProviderRow{}, false
}

func seedLegacyPluginState(t *testing.T, st *store.Store) {
	t.Helper()
	ctx := context.Background()
	if err := st.SetConfigValue(ctx, webaccess.KeySearchProviders, "synth-search"); err != nil {
		t.Fatalf("seed legacy enabled list: %v", err)
	}
	if err := st.SetConfigValue(ctx, webaccess.ProviderAggregateConfigKey("synth-search"), "false"); err != nil {
		t.Fatalf("seed legacy aggregate flag: %v", err)
	}
}

// The legacy enabled list names only a plugin provider. The builtin seed
// alone must not sync or delete it (the plugin is not registered yet at
// that point in startup); the deferred complete sync after registration
// migrates it by plugin id, and activating the plugin keeps it.
func TestDeferredCatalogueSyncMigratesLegacyPluginState(t *testing.T) {
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthplugin", "synth-search", "Synth Search")}},
		caps:    map[string][]pluginrt.Capability{"synthplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{},
	}
	svc, st := seedSearchPluginSvc(t, stub)
	ctx := context.Background()
	seedLegacyPluginState(t, st)

	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	if _, present := configRowMap(t, st)[webaccess.KeySearchProviders]; !present {
		t.Fatal("builtin seed deleted the legacy enabled list before plugin registration")
	}
	if _, present := providerRowByIDRaw(t, st, "synth-search"); present {
		t.Fatal("builtin seed created a synth-search row before the deferred sync")
	}

	if err := svc.SeedWebToolProviderCatalogueAtStartup(ctx); err != nil {
		t.Fatalf("SeedWebToolProviderCatalogueAtStartup: %v", err)
	}
	row, found := providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate || row.SortOrder != 1 {
		t.Fatalf("synth-search row after deferred sync = %+v found=%v, want enabled order 1 aggregate false", row, found)
	}
	if exa, found := providerRowByIDRaw(t, st, "exa"); !found || exa.Enabled {
		t.Fatalf("exa row after legacy-plugin sync = %+v found=%v, want disabled (legacy list wins over defaults)", exa, found)
	}
	legacy := configRowMap(t, st)
	if _, present := legacy[webaccess.KeySearchProviders]; present {
		t.Fatalf("legacy enabled list row = %q, want deleted by the complete sync", legacy[webaccess.KeySearchProviders])
	}
	if _, present := legacy[webaccess.ProviderAggregateConfigKey("synth-search")]; present {
		t.Fatal("legacy aggregate row for synth-search must be deleted by the complete sync")
	}

	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synthplugin",
		State:    adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetPluginState ACTIVE: err=%v resp=%+v", err, resp.Msg)
	}
	row, found = providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate {
		t.Fatalf("synth-search row after plugin activation = %+v found=%v, want still enabled aggregate false", row, found)
	}
	provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search")
	if provider == nil || !provider.GetEnabled() || provider.GetAggregate() || provider.GetOrder() != 1 {
		t.Fatalf("synth-search in panel after activation = %+v, want enabled order 1 aggregate false", provider)
	}
}

// A plugin provider row survives the plugin being turned off (and even its
// plugin row being deleted) as stored-but-invisible state; re-enabling the
// same plugin inherits that state instead of reseeding defaults.
func TestPluginToggleKeepsProviderRowInheritedOnReenable(t *testing.T) {
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthplugin", "synth-search", "Synth Search")}},
		caps:    map[string][]pluginrt.Capability{"synthplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{"synthplugin": true},
	}
	svc, st := seedSearchPluginSvc(t, stub)
	ctx := context.Background()

	setWebToolProviderState(t, svc, "synth-search", boolPtr(true), boolPtr(false))
	row, found := providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate {
		t.Fatalf("synth-search row after enable = %+v found=%v, want enabled aggregate false", row, found)
	}

	offResp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synthplugin",
		State:    adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil || !offResp.Msg.GetOk() {
		t.Fatalf("SetPluginState OFF: err=%v resp=%+v", err, offResp.Msg)
	}
	row, found = providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate {
		t.Fatalf("synth-search row after plugin off = %+v found=%v, want the stored row retained", row, found)
	}
	if provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); provider != nil {
		t.Fatalf("synth-search visible in panel while its plugin is off: %+v", provider)
	}

	onResp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synthplugin",
		State:    adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil || !onResp.Msg.GetOk() {
		t.Fatalf("SetPluginState ACTIVE again: err=%v resp=%+v", err, onResp.Msg)
	}
	row, found = providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate {
		t.Fatalf("synth-search row after re-enable = %+v found=%v, want inherited enabled aggregate false", row, found)
	}
	provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search")
	if provider == nil || !provider.GetEnabled() || provider.GetAggregate() {
		t.Fatalf("synth-search in panel after re-enable = %+v, want inherited enabled aggregate false", provider)
	}

	// Deleting the plugin row entirely keeps the provider row stored but
	// takes it out of every catalogue view.
	if err := st.DeletePluginRow(ctx, "synthplugin"); err != nil {
		t.Fatalf("DeletePluginRow: %v", err)
	}
	svcWithoutPlugin := &service{deps: Server{Token: "test", Providers: st, Plugins: searchPluginStub{
		caps:   map[string][]pluginrt.Capability{},
		active: map[string]bool{},
	}}}
	if provider := webToolProviderByID(listWebToolProviders(t, svcWithoutPlugin), "synth-search"); provider != nil {
		t.Fatalf("synth-search visible after its plugin row was deleted: %+v", provider)
	}
	if _, found := providerRowByIDRaw(t, st, "synth-search"); !found {
		t.Fatal("synth-search provider row must survive plugin deletion as stored state")
	}
}

// The sync catalogue unions in registered plugin rows even when the host
// has no compiled entry for the plugin (a failed load, or a panel sync
// whose descriptors only carry active plugins). Without that union the
// legacy enabled list would filter the plugin id out as unknown and be
// deleted, losing the plugin's stored state.
func TestCatalogueSyncUnionsRegisteredPluginRowsWithoutHostEntry(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	manifestJSON, err := json.Marshal(synthSearchManifest("synthplugin", "synth-search", "Synth Search"))
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "synthplugin", Source: "test:synthplugin", State: "off",
		Manifest: string(manifestJSON), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("register plugin row: %v", err)
	}
	seedLegacyPluginState(t, st)

	if err := svc.SeedWebToolProviderCatalogueAtStartup(ctx); err != nil {
		t.Fatalf("SeedWebToolProviderCatalogueAtStartup: %v", err)
	}
	row, found := providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate || row.SortOrder != 1 {
		t.Fatalf("synth-search row after table-union sync = %+v found=%v, want enabled order 1 aggregate false", row, found)
	}
	if _, present := configRowMap(t, st)[webaccess.KeySearchProviders]; present {
		t.Fatal("legacy enabled list must be deleted only after the plugin state migrated")
	}
}
