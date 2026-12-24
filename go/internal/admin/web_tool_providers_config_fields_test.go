package admin

import (
	"connectrpc.com/connect"
	"context"
	"reflect"
	"testing"
	"time"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// The provider config_fields face projects the same setting definitions
// ListConfig answers, in descriptor order, for built-ins and active plugin
// providers alike; values still live in ListConfig / SetConfig
func TestWebToolProviderConfigFieldsProjection(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthplugin", "synth-search", "Synth Search")}},
		caps:    map[string][]pluginrt.Capability{"synthplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{"synthplugin": true},
	}
	svc, st := seedSearchPluginSvc(t, stub)
	if err := st.UpsertPluginRow(context.Background(), store.PluginRow{
		ID: WebToolsPluginID, Source: "test:web-tools", State: "active", Manifest: "{}", UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("register web-tools: %v", err)
	}

	items := configByKey(listConfigItems(t, svc))
	descriptors := svc.allSearchProviderDescriptors()
	defsByKey := webToolConfigDefsByKey(svc)

	wantFields := func(d webaccess.ProviderDescriptor) []*adminv1.WebToolProviderConfigField {
		var out []*adminv1.WebToolProviderConfigField
		for _, f := range d.Config {
			def, ok := defsByKey[f.Key]
			if !ok {
				continue
			}
			item := items[def.Key]
			if item == nil {
				t.Fatalf("ListConfig missing projected key %s for provider %s", def.Key, d.ID)
			}
			out = append(out, &adminv1.WebToolProviderConfigField{
				Key:         item.GetKey(),
				Label:       item.GetLabel(),
				Type:        fieldTypeFromConfigKind(item.GetKind()),
				Secret:      item.GetSecret(),
				Fallback:    item.GetFallback(),
				Description: item.GetDescription(),
			})
		}
		return out
	}

	// Templates cover built-ins and the active plugin provider, all with
	// config fields in descriptor order
	templates := listWebToolProviderTemplates(t, svc)
	if len(templates) != len(descriptors) {
		t.Fatalf("templates = %d, want %d", len(templates), len(descriptors))
	}
	for i, tpl := range templates {
		want := wantFields(descriptors[i])
		if !reflect.DeepEqual(tpl.GetConfigFields(), want) {
			t.Fatalf("template %s config_fields = %+v, want %+v", tpl.GetId(), tpl.GetConfigFields(), want)
		}
	}

	// Added rows (enabled and disabled) carry the same projection
	addWebToolProvider(t, svc, "brave")
	providers := listWebToolProviders(t, svc)
	byID := make(map[string]webaccess.ProviderDescriptor, len(descriptors))
	for _, d := range descriptors {
		byID[d.ID] = d
	}
	for _, p := range providers {
		want := wantFields(byID[p.GetId()])
		if !reflect.DeepEqual(p.GetConfigFields(), want) {
			t.Fatalf("provider %s config_fields = %+v, want %+v", p.GetId(), p.GetConfigFields(), want)
		}
	}

	// Specific secret / fallback / ordering facts must be pinned explicitly
	brave := webToolProviderByID(providers, "brave")
	if brave == nil || len(brave.GetConfigFields()) != 2 {
		t.Fatalf("brave config_fields = %+v, want the base URL and API KEY fields", brave.GetConfigFields())
	}
	bf := brave.GetConfigFields()[1]
	if bf.GetKey() != "WEB_TOOLS_BRAVE_API_KEY" || !bf.GetSecret() || bf.GetType() != "string" || bf.GetLabel() == "" || bf.GetDescription() == "" {
		t.Fatalf("brave field = %+v, want secret string key field with label and description", bf)
	}
	exa := webToolProviderByID(providers, "exa")
	if exa == nil || len(exa.GetConfigFields()) != 2 || exa.GetConfigFields()[0].GetKey() != "WEB_TOOLS_EXA_BASE_URL" ||
		exa.GetConfigFields()[0].GetFallback() == "" || exa.GetConfigFields()[1].GetKey() != "WEB_TOOLS_EXA_API_KEY" || !exa.GetConfigFields()[1].GetSecret() {
		t.Fatalf("exa config_fields = %+v, want base URL then secret API KEY", exa.GetConfigFields())
	}
	pluginTpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search")
	if pluginTpl == nil || len(pluginTpl.GetConfigFields()) != 2 {
		t.Fatalf("synth-search config_fields = %+v, want the two plugin fields", pluginTpl.GetConfigFields())
	}
	if pluginTpl.GetConfigFields()[0].GetKey() != "SYNTH_API_KEY" || !pluginTpl.GetConfigFields()[0].GetSecret() ||
		pluginTpl.GetConfigFields()[1].GetKey() != "SYNTH_BASE_URL" || pluginTpl.GetConfigFields()[1].GetSecret() {
		t.Fatalf("plugin config_fields = %+v, want secret key then plain base URL", pluginTpl.GetConfigFields())
	}

	// Repeated reads are order-stable
	again := listWebToolProviderTemplates(t, svc)
	if !reflect.DeepEqual(listWebToolProviderTemplates(t, svc), again) {
		t.Fatal("template config_fields order is not stable across reads")
	}
}

func fieldTypeFromConfigKind(kind adminv1.ConfigKind) string {
	switch kind {
	case adminv1.ConfigKind_CONFIG_KIND_NUMBER:
		return "number"
	case adminv1.ConfigKind_CONFIG_KIND_BOOLEAN:
		return "boolean"
	default:
		return "string"
	}
}

// A provider whose config field is disabled through plugin state is no longer
// in the active catalogue, so it must not leak config_fields either
func TestWebToolProviderConfigFieldsExcludeInactivePlugin(t *testing.T) {
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthoff", "synth-off-search", "Synth Off")}},
		caps:    map[string][]pluginrt.Capability{"synthoff": {pluginrt.CapWebSearch}},
		active:  map[string]bool{"synthoff": false},
	}
	svc, _ := seedSearchPluginSvc(t, stub)
	for _, tpl := range listWebToolProviderTemplates(t, svc) {
		if tpl.GetId() == "synth-off-search" {
			t.Fatal("inactive plugin provider appeared in templates")
		}
		for _, field := range tpl.GetConfigFields() {
			if field.GetKey() == "SYNTH_API_KEY" {
				t.Fatal("inactive plugin config field appeared in provider config_fields")
			}
		}
	}
	resp, err := svc.ListWebToolProviders(context.Background(), connect.NewRequest(&adminv1.ListWebToolProvidersRequest{}))
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	for _, p := range resp.Msg.GetProviders() {
		for _, field := range p.GetConfigFields() {
			if field.GetKey() == "SYNTH_API_KEY" {
				t.Fatal("inactive plugin config field appeared in added provider config_fields")
			}
		}
	}
}
