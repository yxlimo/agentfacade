package admin

// provider_catalogue_sync_test.go pins the added-rows lifecycle for plugin
// providers: an active plugin's provider is a template only until the user
// adds it, plugin toggles never write provider rows, an added row survives
// its plugin being turned off or deleted as stored-but-invisible state,
// and re-enabling the plugin inherits that row. The one-time legacy
// config migration (including plugin ids named only by a legacy list) is
// covered at the store layer in TestLegacyConfigMigratesIntoAddedRows.

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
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

// A plugin provider row survives the plugin being turned off (and even its
// plugin row being deleted) as stored-but-invisible state; re-enabling the
// same plugin inherits that state instead of reseeding defaults. While the
// plugin is off the provider is in neither the added list nor the template
// catalogue, and toggling never creates a row by itself.
func TestPluginToggleKeepsProviderRowInheritedOnReenable(t *testing.T) {
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthplugin", "synth-search", "Synth Search")}},
		caps:    map[string][]pluginrt.Capability{"synthplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{"synthplugin": true},
	}
	svc, st := seedSearchPluginSvc(t, stub)
	ctx := context.Background()

	// Active but not added: template only, no row, not in the added list.
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search"); tpl == nil || tpl.GetLabel() != "Synth Search" {
		t.Fatalf("synth-search template while active = %+v, want present with label Synth Search", tpl)
	}
	if provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); provider != nil {
		t.Fatalf("synth-search listed before being added: %+v", provider)
	}
	if _, found := providerRowByIDRaw(t, st, "synth-search"); found {
		t.Fatal("synth-search row materialised before the user added it")
	}

	addWebToolProvider(t, svc, "synth-search")
	setWebToolProviderState(t, svc, "synth-search", nil, boolPtr(false))
	row, found := providerRowByIDRaw(t, st, "synth-search")
	if !found || !row.Enabled || row.Aggregate {
		t.Fatalf("synth-search row after add = %+v found=%v, want enabled aggregate false", row, found)
	}
	if provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); provider == nil || !provider.GetEnabled() || provider.GetOrder() != 7 {
		t.Fatalf("synth-search after add = %+v, want enabled order 7 behind the six defaults", provider)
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
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search"); tpl != nil {
		t.Fatalf("synth-search in templates while its plugin is off: %+v", tpl)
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
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svcWithoutPlugin), "synth-search"); tpl != nil {
		t.Fatalf("synth-search in templates after its plugin row was deleted: %+v", tpl)
	}
	if _, found := providerRowByIDRaw(t, st, "synth-search"); !found {
		t.Fatal("synth-search provider row must survive plugin deletion as stored state")
	}
}

// A registered plugin row with no active host entry contributes no template
// and no row, and the retained startup hook writes nothing for it. This is
// the off/failed-load shape: the catalogue is computed from what is active,
// never materialised into the table.
func TestRegisteredPluginWithoutHostEntryStaysOutOfCatalogue(t *testing.T) {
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

	if err := svc.SeedWebToolProviderCatalogueAtStartup(ctx); err != nil {
		t.Fatalf("SeedWebToolProviderCatalogueAtStartup: %v", err)
	}
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search"); tpl != nil {
		t.Fatalf("synth-search template without an active host entry: %+v", tpl)
	}
	if provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); provider != nil {
		t.Fatalf("synth-search listed without an active host entry: %+v", provider)
	}
	if _, found := providerRowByIDRaw(t, st, "synth-search"); found {
		t.Fatal("startup hook materialised a synth-search row for an inactive plugin")
	}
}
