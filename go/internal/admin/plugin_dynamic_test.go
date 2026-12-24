package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// staticPluginLister is a manifest-only plugin face: it proves the admin
// layer derives kinds, labels and login words from loaded manifest
// platform entries (any source) instead of a host-side table.
type staticPluginLister struct {
	plugins []pluginrt.Plugin
	caps    map[string][]pluginrt.Capability
}

func (l staticPluginLister) List() []pluginrt.Plugin { return l.plugins }

func (l staticPluginLister) CapabilitiesOf(id string) []pluginrt.Capability {
	return l.caps[id]
}

func (l staticPluginLister) PluginStateOf(id string) (pluginrt.State, bool) {
	for _, p := range l.plugins {
		if p.Manifest.ID == id {
			return p.State, true
		}
	}
	return "", false
}

func (l staticPluginLister) SetPluginEnabled(context.Context, string, bool) error { return nil }

func newDynamicTestService(t *testing.T) (*service, *store.Store, staticPluginLister) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	lister := staticPluginLister{
		plugins: []pluginrt.Plugin{{
			Manifest: pluginrt.Manifest{
				ID:      "git-demo",
				API:     "^1",
				Version: "1.2.3",
				Platforms: []pluginrt.PlatformEntry{{
					Kind:           "gitkind",
					Label:          "Git Demo",
					Login:          "browser",
					InferWith:      "session",
					Policies:       []string{"single", "fallback"},
					DefaultBaseURL: "https://git.example/v1",
					AllowedHosts:   []string{"git.example"},
				}},
			},
			State: pluginrt.StateActive,
		}},
		caps: map[string][]pluginrt.Capability{
			"git-demo": {pluginrt.CapForward, pluginrt.CapLogin},
		},
	}
	return &service{deps: Server{Providers: st, Plugins: lister}}, st, lister
}

func TestManifestDrivenPlatformResolve(t *testing.T) {
	svc, st, _ := newDynamicTestService(t)
	ctx := context.Background()

	if !svc.isPluginKind("gitkind") || svc.isPluginKind("otherkind") {
		t.Fatalf("isPluginKind must follow manifests only")
	}

	if got := resolvePluginID(svc.deps.Plugins, store.ProviderRow{Platform: "git-demo", Kind: "gitkind", PluginID: "git-demo"}, "gitkind"); got != "git-demo" {
		t.Fatalf("resolve by plugin_id = %q, want git-demo", got)
	}
	if got := resolvePluginID(svc.deps.Plugins, store.ProviderRow{Platform: "legacy-row", PluginIDs: []string{"git-demo"}, Kind: "openai"}, "openai"); got != "git-demo" {
		t.Fatalf("resolve by attached plugin_ids = %q, want git-demo", got)
	}
	if !pluginOwnsPlatformID(svc.deps.Plugins, "git-demo") || pluginOwnsPlatformID(svc.deps.Plugins, "ghost") {
		t.Fatalf("pluginOwnsPlatformID must follow manifests only")
	}

	// AddPlatform writes no seeded rows by itself, but a plugin-kind row
	// created through the API carries plugin_id and the entry defaults.
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "my-git", Label: "", Kind: "gitkind",
	})); err != nil {
		t.Fatalf("AddPlatform my-git: %v", err)
	}
	row, found, err := st.GetPlatformFull(ctx, "my-git")
	if err != nil || !found {
		t.Fatalf("my-git row missing: found=%v err=%v", found, err)
	}
	if row.Kind != "gitkind" || row.Label != "Git Demo" || row.PluginID != "git-demo" || row.BaseURL != "https://git.example/v1" {
		t.Fatalf("my-git row = kind %q label %q plugin_id %q base %q", row.Kind, row.Label, row.PluginID, row.BaseURL)
	}

	// Create-platform choices: exactly the api kind plus one entry per
	// enabled plugin platform — never dialect words as kinds.
	pk, err := svc.ListPlatformKinds(ctx, connect.NewRequest(&adminv1.ListPlatformKindsRequest{}))
	if err != nil {
		t.Fatalf("ListPlatformKinds: %v", err)
	}
	kinds := pk.Msg.GetKinds()
	if len(kinds) != 2 {
		t.Fatalf("ListPlatformKinds returned %d kinds (%v), want api + gitkind", len(kinds), kinds)
	}
	if kinds[0].GetKind() != "api" || kinds[0].GetCategory() != "open" || kinds[0].GetLabel() != "API 开放平台" {
		t.Fatalf("ListPlatformKinds[0] = %v, want api/open/API 开放平台", kinds[0])
	}
	if kinds[1].GetKind() != "gitkind" || kinds[1].GetCategory() != "plugin" || kinds[1].GetLabel() != "Git Demo" || kinds[1].GetDefaultBaseUrl() != "https://git.example/v1" {
		t.Fatalf("ListPlatformKinds[1] = %v, want gitkind/plugin with entry defaults", kinds[1])
	}
	for _, k := range kinds {
		if k.GetKind() == "openai" || k.GetKind() == "anthropic" || k.GetKind() == "responses" {
			t.Fatalf("dialect word %q must not be listed as a kind", k.GetKind())
		}
	}

	qk, err := svc.ListProviderKinds(ctx, connect.NewRequest(&adminv1.ListProviderKindsRequest{}))
	if err != nil {
		t.Fatalf("ListProviderKinds: %v", err)
	}
	var gotProv *adminv1.ProviderKind
	for _, k := range qk.Msg.GetKinds() {
		if k.GetKind() == "gitkind" {
			gotProv = k
		}
	}
	if gotProv == nil {
		t.Fatalf("ListProviderKinds missing manifest-driven kind gitkind")
	}
	if gotProv.GetLogin() != "browser" || gotProv.GetCredentialTitle() != "登录会话" {
		t.Fatalf("provider kind login/title = %q/%q", gotProv.GetLogin(), gotProv.GetCredentialTitle())
	}
	if len(gotProv.GetRegions()) != 0 {
		t.Fatalf("provider kind regions = %v, want none (region left the taxonomy)", gotProv.GetRegions())
	}
	if len(gotProv.GetPolicies()) != 2 {
		t.Fatalf("provider kind policies = %v, want single+fallback", gotProv.GetPolicies())
	}
}

func TestAddPlatformPluginKindRowsAreIndependent(t *testing.T) {
	svc, st, _ := newDynamicTestService(t)
	ctx := context.Background()

	// route_address is independent of the plugin kind: a row id that is
	// not the manifest id is accepted, and plugin_id is written from the
	// matched entry owner.
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "wrong-id", Label: "Wrong", Kind: "gitkind", BaseUrl: "https://ignored.example/v1",
	})); err != nil {
		t.Fatalf("AddPlatform wrong-id: %v", err)
	}
	row, found, err := st.GetPlatformFull(ctx, "wrong-id")
	if err != nil || !found {
		t.Fatalf("wrong-id row missing: found=%v err=%v", found, err)
	}
	if row.Kind != "gitkind" || row.PluginID != "git-demo" || row.BaseURL != "https://ignored.example/v1" {
		t.Fatalf("wrong-id row = kind %q plugin_id %q base %q", row.Kind, row.PluginID, row.BaseURL)
	}
	if !sameStringList(row.PluginIDs, []string{"git-demo"}) {
		t.Fatalf("wrong-id plugin_ids = %v, want [git-demo]", row.PluginIDs)
	}

	// One enabled plugin backs many rows: a second gitkind row with its
	// own id and base is accepted alongside the first.
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "git-demo", Label: "Git Demo", Kind: "gitkind", BaseUrl: "https://ignored.example/v1",
		ModelsUrl: "https://ignored.example/catalog",
	})); err != nil {
		t.Fatalf("AddPlatform git-demo: %v", err)
	}
	row, found, err = st.GetPlatformFull(ctx, "git-demo")
	if err != nil || !found {
		t.Fatalf("git-demo row missing: found=%v err=%v", found, err)
	}
	if row.Kind != "gitkind" || row.PluginID != "git-demo" {
		t.Fatalf("git-demo row = kind %q plugin_id %q", row.Kind, row.PluginID)
	}
}
