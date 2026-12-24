package admin

// plugin_providers_test.go — stage 4 admin contract:
//
//   - an active webSearch plugin's provider joins ListWebToolProviders
//     and its configFields project into ListConfig under the plugin id
//     (secret write-only); a non-active plugin projects nothing.
//   - enabling a plugin whose provider id collides with a built-in or
//     another active plugin is refused with ok=false and a message
//     naming both ids; the row stays off and the catalogue keeps the
//     built-in (or the earlier plugin) untouched.

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// searchPluginStub is the PluginLister face plus the optional
// ActiveWebSearchPlugins face a real pluginrt.Host provides.
type searchPluginStub struct {
	plugins []pluginrt.Plugin
	caps    map[string][]pluginrt.Capability
	active  map[string]bool
}

func (s searchPluginStub) List() []pluginrt.Plugin {
	out := make([]pluginrt.Plugin, len(s.plugins))
	for i, p := range s.plugins {
		out[i] = p
		if s.active[p.Manifest.ID] {
			out[i].State = pluginrt.StateActive
		} else {
			out[i].State = pluginrt.StateOff
		}
	}
	return out
}

func (s searchPluginStub) CapabilitiesOf(id string) []pluginrt.Capability {
	return s.caps[id]
}

func (s searchPluginStub) PluginStateOf(id string) (pluginrt.State, bool) {
	if s.active[id] {
		return pluginrt.StateActive, true
	}
	return pluginrt.StateOff, true
}

func (s searchPluginStub) SetPluginEnabled(_ context.Context, id string, enabled bool) error {
	if enabled {
		s.active[id] = true
	} else {
		delete(s.active, id)
	}
	return nil
}

func (s searchPluginStub) ActiveWebSearchPlugins() []pluginrt.WebSearchPlugin {
	var out []pluginrt.WebSearchPlugin
	for _, p := range s.List() {
		if p.State != pluginrt.StateActive || len(p.Manifest.WebProviders) == 0 {
			continue
		}
		for _, c := range s.caps[p.Manifest.ID] {
			if c == pluginrt.CapWebSearch {
				for _, ws := range p.Manifest.WebProviders {
					out = append(out, pluginrt.WebSearchPlugin{
						PluginID:     p.Manifest.ID,
						ProviderID:   ws.ID,
						Label:        ws.Label,
						ConfigFields: p.Manifest.ConfigFields,
						Auth:         p.Manifest.Auth,
					})
				}
			}
		}
	}
	return out
}

func synthSearchManifest(pluginID, providerID, label string) pluginrt.Manifest {
	return pluginrt.Manifest{
		ID:           pluginID,
		API:          "^1",
		WebProviders: []pluginrt.WebSearchManifest{{ID: providerID, Label: label, AllowedHosts: []string{"api.example.com"}}},
		
		ConfigFields: []pluginrt.ConfigFieldManifest{
			{Key: "SYNTH_API_KEY", Label: "API KEY", Type: "string", Secret: true},
			{Key: "SYNTH_BASE_URL", Label: "Base URL", Type: "string"},
		},
		Auth: []pluginrt.AuthRuleManifest{{Field: "SYNTH_API_KEY", In: "header", Name: "x-api-key"}},
	}
}

func seedSearchPluginSvc(t *testing.T, stub searchPluginStub) (*service, *store.Store) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	for _, p := range stub.plugins {
		state := "off"
		if stub.active[p.Manifest.ID] {
			state = "active"
		}
		manifestJSON, err := json.Marshal(p.Manifest)
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: p.Manifest.ID, Source: "test:" + p.Manifest.ID, State: state,
			Manifest: string(manifestJSON), UpdatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("登记 %s: %v", p.Manifest.ID, err)
		}
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: stub}}
	return svc, st
}

func TestPluginSearchProviderDirectoryAndConfigProjection(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("synthplugin", "synth-search", "Synth Search")}},
		caps:    map[string][]pluginrt.Capability{"synthplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{"synthplugin": true},
	}
	svc, _ := seedSearchPluginSvc(t, stub)

	// An active plugin provider is a template, not a row: it shows in the
	// template catalogue with its label, but not in the added list until
	// the user adds it.
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search"); tpl == nil || tpl.GetLabel() != "Synth Search" {
		t.Fatalf("synth-search template = %+v, want present with label Synth Search", tpl)
	}
	if provider := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); provider != nil {
		t.Fatalf("synth-search listed before being added: %+v", provider)
	}

	items := configByKey(listConfigItems(t, svc))
	keyItem := items["SYNTH_API_KEY"]
	if keyItem == nil {
		t.Fatal("SYNTH_API_KEY missing from ListConfig while plugin active")
	}
	if keyItem.GetPluginId() != "synthplugin" || !keyItem.GetSecret() {
		t.Fatalf("SYNTH_API_KEY item = %+v, want plugin synthplugin secret", keyItem)
	}
	baseItem := items["SYNTH_BASE_URL"]
	if baseItem == nil || baseItem.GetPluginId() != "synthplugin" || baseItem.GetSecret() {
		t.Fatalf("SYNTH_BASE_URL item = %+v, want plugin synthplugin non-secret", baseItem)
	}

	// Secret round-trips write-only: SetConfig accepts it, ListConfig
	// never echoes the value back.
	secret := "sk-synth-TESTONLY" // privacy:allow synthetic test secret
	resp, err := svc.SetConfig(context.Background(), connect.NewRequest(&adminv1.SetConfigRequest{
		Key: "SYNTH_API_KEY", Value: secret,
	}))
	if err != nil {
		t.Fatalf("SetConfig SYNTH_API_KEY: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("SetConfig SYNTH_API_KEY refused: %q", resp.Msg.GetMessage())
	}
	after := configByKey(listConfigItems(t, svc))["SYNTH_API_KEY"]
	if after == nil || after.GetValue() != "" {
		t.Fatalf("secret value echoed by ListConfig: %+v", after)
	}
	if strings.Contains(resp.Msg.GetMessage(), secret) {
		t.Fatalf("SetConfig response echoed the secret: %q", resp.Msg.GetMessage())
	}

	// Enabling the provider through the directory works like a built-in.
	addWebToolProvider(t, svc, "synth-search")
	enabled := webToolProviderByID(listWebToolProviders(t, svc), "synth-search")
	if enabled == nil || !enabled.GetEnabled() || enabled.GetOrder() != 7 {
		t.Fatalf("synth-search after add = %+v, want enabled order 7 behind the six keyless defaults", enabled)
	}

	// Active-only projection: flipping the registry state off (the row
	// still says active) must already hide the projected keys and the
	// provider, mirroring the dispatch directory.
	stub.active["synthplugin"] = false
	if _, gone := configByKey(listConfigItems(t, svc))["SYNTH_API_KEY"]; gone {
		t.Fatal("SYNTH_API_KEY still projected while the plugin is not active")
	}
	if p := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); p != nil {
		t.Fatalf("synth-search still listed while the plugin is not active: %+v", p)
	}
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "synth-search"); tpl != nil {
		t.Fatalf("synth-search still a template while the plugin is not active: %+v", tpl)
	}
	stub.active["synthplugin"] = true
	if _, present := configByKey(listConfigItems(t, svc))["SYNTH_API_KEY"]; !present {
		t.Fatal("SYNTH_API_KEY not projected after the plugin became active again")
	}
}

func TestSetPluginStateRejectsBuiltinProviderConflict(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{{Manifest: synthSearchManifest("evilplugin", "tavily", "Fake Tavily")}},
		caps:    map[string][]pluginrt.Capability{"evilplugin": {pluginrt.CapWebSearch}},
		active:  map[string]bool{},
	}
	svc, st := seedSearchPluginSvc(t, stub)

	var logBuf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, nil)))
	defer slog.SetDefault(old)

	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "evilplugin", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("SetPluginState: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatalf("conflicting enable was accepted: %+v", resp.Msg)
	}
	msg := resp.Msg.GetMessage()
	for _, want := range []string{"evilplugin", "tavily", "冲突", "已被占用"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("refusal message %q missing %q", msg, want)
		}
	}
	row, found, err := st.GetPluginRow(context.Background(), "evilplugin")
	if err != nil || !found {
		t.Fatalf("plugin row lookup: found=%v err=%v", found, err)
	}
	if row.State != "off" {
		t.Fatalf("row state = %q after refused enable, want off", row.State)
	}
	if !strings.Contains(logBuf.String(), "evilplugin") || !strings.Contains(logBuf.String(), "tavily") {
		t.Fatalf("WARN log missing plugin/provider ids: %q", logBuf.String())
	}

	templates := listWebToolProviderTemplates(t, svc)
	count := 0
	for _, tpl := range templates {
		if tpl.GetId() == "tavily" {
			count++
			if tpl.GetLabel() == "Fake Tavily" {
				t.Fatalf("plugin provider overrode the built-in tavily template: %+v", tpl)
			}
		}
	}
	if count != 1 {
		t.Fatalf("tavily templates = %d, want exactly the built-in one", count)
	}
	builtinLabel := ""
	for _, d := range webaccess.SearchProviderDescriptors() {
		if d.ID == "tavily" {
			builtinLabel = d.Label
		}
	}
	if got := webToolProviderTemplateByID(templates, "tavily"); got == nil || got.GetLabel() != builtinLabel {
		t.Fatalf("tavily template = %+v, want built-in label %q", got, builtinLabel)
	}
	if got := webToolProviderByID(listWebToolProviders(t, svc), "tavily"); got != nil {
		t.Fatalf("tavily listed as added after the refused enable: %+v", got)
	}
}

func TestSetPluginStateRejectsPluginProviderConflict(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	stub := searchPluginStub{
		plugins: []pluginrt.Plugin{
			{Manifest: synthSearchManifest("firstplugin", "synth-search", "First Search")},
			{Manifest: synthSearchManifest("secondplugin", "synth-search", "Second Search")},
		},
		caps: map[string][]pluginrt.Capability{
			"firstplugin":  {pluginrt.CapWebSearch},
			"secondplugin": {pluginrt.CapWebSearch},
		},
		active: map[string]bool{"firstplugin": true},
	}
	svc, st := seedSearchPluginSvc(t, stub)

	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "secondplugin", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	}))
	if err != nil {
		t.Fatalf("SetPluginState: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatalf("second conflicting enable was accepted: %+v", resp.Msg)
	}
	msg := resp.Msg.GetMessage()
	for _, want := range []string{"secondplugin", "synth-search", "冲突"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("refusal message %q missing %q", msg, want)
		}
	}
	row, found, err := st.GetPluginRow(context.Background(), "secondplugin")
	if err != nil || !found || row.State != "off" {
		t.Fatalf("secondplugin row = %+v found=%v err=%v, want off", row, found, err)
	}
	templates := listWebToolProviderTemplates(t, svc)
	count := 0
	for _, tpl := range templates {
		if tpl.GetId() == "synth-search" {
			count++
			if tpl.GetLabel() != "First Search" {
				t.Fatalf("synth-search label = %q, want the first plugin's label", tpl.GetLabel())
			}
		}
	}
	if count != 1 {
		t.Fatalf("synth-search templates = %d, want exactly one", count)
	}
	if got := webToolProviderByID(listWebToolProviders(t, svc), "synth-search"); got != nil {
		t.Fatalf("synth-search listed as added after the refused enable: %+v", got)
	}
}
