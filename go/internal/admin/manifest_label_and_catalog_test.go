package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// catalogFakePlugins stands in for the plugin host on manifest, call-context
// and models-hook paths. It records the bound call context so tests can prove
// the synthetic no-account row carries the owning plugin's platform facts.
type catalogFakePlugins struct {
	manifests []pluginrt.Plugin
	replies   map[string]json.RawMessage
	calls     []catalogCall
}

type catalogCall struct {
	pluginID  string
	accountID string
	hook      string
	platform  *pluginrt.PlatformContext
	args      map[string]any
	force     bool
}

func (f *catalogFakePlugins) List() []pluginrt.Plugin { return f.manifests }

func (f *catalogFakePlugins) CapabilitiesOf(string) []pluginrt.Capability {
	return []pluginrt.Capability{pluginrt.CapModels}
}

func (f *catalogFakePlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	for _, p := range f.manifests {
		if p.Manifest.ID == id {
			return p.State, true
		}
	}
	return "", false
}

func (f *catalogFakePlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }

func (f *catalogFakePlugins) CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error) {
	cc, _ := pluginrt.CallContextFromContext(ctx)
	m, _ := args.(map[string]any)
	f.calls = append(f.calls, catalogCall{
		pluginID: pluginID, accountID: accountID, hook: hook,
		platform: cc.Platform, args: m,
	})
	if hook != "catalogRefresh" {
		return nil, fmt.Errorf("unexpected hook %q", hook)
	}
	return f.replies[pluginID], nil
}

func (f *catalogFakePlugins) HasHookPath(id, hook string) bool {
	return hook == "catalogRefresh"
}

func (f *catalogFakePlugins) CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	var m map[string]any
	if len(args) > 0 {
		m, _ = args[0].(map[string]any)
	}
	raw, err := f.CallForAccount(ctx, pluginID, accountID, hook, m)
	if opts, ok := args[1].(map[string]any); ok && len(f.calls) > 0 {
		f.calls[len(f.calls)-1].force = opts["force"] == true
	}
	return raw, err
}

// TestManifestTopLevelLabelDrivesDisplayLabelAndListPlugins pins that the
// plugin-level manifest label wins over the quota label, that an empty label
// falls back to quota label and then to empty (caller falls back to id), and
// that ListPlugins publishes DisplayLabel rather than a platform entry label.
func TestManifestTopLevelLabelDrivesDisplayLabelAndListPlugins(t *testing.T) {
	host := newSynthHost(t, []synthPluginSpec{
		{
			ID:    "wb-multi",
			Label: "WorkBuddy",
			Platforms: []pluginrt.PlatformEntry{
				{Kind: "workbuddy", DefaultBaseURL: "https://cn.example"},
				{Kind: "workbuddy-ai", DefaultBaseURL: "https://ai.example"},
			},
			Body: synthForwardBody,
		},
		{
			ID:    "quota-fallback",
			Kind:  "quotakind",
			Quota: &pluginrt.QuotaManifest{ID: "q", Label: "Quota Name"},
			Body:  synthQuotaBody,
		},
		{ID: "plain", Kind: "plainkind", Body: synthForwardBody},
	}, pluginrt.HostOptions{})

	labels := map[string]string{}
	for _, p := range host.List() {
		labels[p.Manifest.ID] = p.Manifest.DisplayLabel()
	}
	if labels["wb-multi"] != "WorkBuddy" {
		t.Fatalf("DisplayLabel(wb-multi) = %q, want WorkBuddy", labels["wb-multi"])
	}
	if labels["quota-fallback"] != "Quota Name" {
		t.Fatalf("DisplayLabel(quota-fallback) = %q, want Quota Name", labels["quota-fallback"])
	}
	if labels["plain"] != "" {
		t.Fatalf("DisplayLabel(plain) = %q, want empty", labels["plain"])
	}

	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	for _, p := range host.List() {
		mb, _ := json.Marshal(p.Manifest)
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: p.Manifest.ID, Source: "dir:" + p.Manifest.ID,
			State: "active", Manifest: string(mb), UpdatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("UpsertPluginRow %s: %v", p.Manifest.ID, err)
		}
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	plugins := listPlugins(t, svc)
	want := map[string]string{
		"wb-multi":       "WorkBuddy",
		"quota-fallback": "Quota Name",
		"plain":          "plain",
	}
	for id, label := range want {
		p := pluginByID(plugins, id)
		if p == nil {
			t.Fatalf("ListPlugins missing %s", id)
		}
		if p.GetLabel() != label {
			t.Fatalf("ListPlugins %s label = %q, want %q", id, p.GetLabel(), label)
		}
	}
}

// TestMultiPlatformKindLabelsUsePluginTopLevelLabel pins that kinds exposed
// by one multi-platform plugin all carry its top-level label, that AddPlatform
// defaults a plugin-kind row's label from it (while honoring an explicit
// request label), and that callCtxForRow falls back to it for an unlabeled row.
func TestMultiPlatformKindLabelsUsePluginTopLevelLabel(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	fake := &catalogFakePlugins{manifests: []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{
			ID: "workbuddy", Label: "WorkBuddy",
			Platforms: []pluginrt.PlatformEntry{
				{Kind: "workbuddy", InferWith: "session"},
				{Kind: "workbuddy-ai", InferWith: "session"},
			},
		},
		State: pluginrt.StateActive,
	}}}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}

	kindsResp, err := svc.ListPlatformKinds(ctx, connect.NewRequest(&adminv1.ListPlatformKindsRequest{}))
	if err != nil {
		t.Fatalf("ListPlatformKinds: %v", err)
	}
	byKind := map[string]string{}
	for _, k := range kindsResp.Msg.GetKinds() {
		byKind[k.GetKind()] = k.GetLabel()
	}
	for _, kind := range []string{"workbuddy", "workbuddy-ai"} {
		if byKind[kind] != "WorkBuddy" {
			t.Fatalf("ListPlatformKinds %s label = %q, want WorkBuddy", kind, byKind[kind])
		}
	}

	provResp, err := svc.ListProviderKinds(ctx, connect.NewRequest(&adminv1.ListProviderKindsRequest{}))
	if err != nil {
		t.Fatalf("ListProviderKinds: %v", err)
	}
	provByKind := map[string]string{}
	for _, k := range provResp.Msg.GetKinds() {
		provByKind[k.GetKind()] = k.GetLabel()
	}
	for _, kind := range []string{"workbuddy", "workbuddy-ai"} {
		if provByKind[kind] != "WorkBuddy" {
			t.Fatalf("ListProviderKinds %s label = %q, want WorkBuddy", kind, provByKind[kind])
		}
	}

	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "wb-cn", Kind: "workbuddy",
	})); err != nil {
		t.Fatalf("AddPlatform wb-cn: %v", err)
	}
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "wb-ai", Kind: "workbuddy-ai", Label: "国际区自定义",
	})); err != nil {
		t.Fatalf("AddPlatform wb-ai: %v", err)
	}
	for id, want := range map[string]string{"wb-cn": "WorkBuddy", "wb-ai": "国际区自定义"} {
		row, found, err := st.GetPlatformFull(ctx, id)
		if err != nil || !found {
			t.Fatalf("platform %s missing: found=%v err=%v", id, found, err)
		}
		if row.Label != want {
			t.Fatalf("AddPlatform %s label = %q, want %q", id, row.Label, want)
		}
	}

	cc, ok := pluginrt.CallContextFromContext(svc.callCtxForRow(ctx, store.ProviderRow{
		Platform: "wb-cn", Kind: "workbuddy", PluginID: "workbuddy", PluginIDs: []string{"workbuddy"},
	}))
	if !ok || cc.Platform == nil || cc.Platform.Label != "WorkBuddy" {
		t.Fatalf("callCtxForRow label fallback = %+v, want WorkBuddy", cc.Platform)
	}
}

// TestPluginCatalogRefreshHostCacheBillingAndNoAccountCatalog pins that one
// catalogRefresh hook fills the host memory catalogue with full CatalogModel
// facts (credits, billing, maxOutput, reasoning), that the read faces see it
// with zero accounts, that platform.models is untouched, and that an ordinary
// open platform without an enabled account still publishes nothing
func TestPluginCatalogRefreshHostCacheBillingAndNoAccountCatalog(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	pluginRow := store.PlatformRow{
		RouteAddress: "wb-row", Label: "WorkBuddy", Kind: "workbuddy",
		BaseURL: "https://copilot.tencent.com", PluginID: "workbuddy",
		PluginIDs: []string{"workbuddy"}, Enabled: true,
		Models: emptyModelsJSON(), CreatedAt: now, UpdatedAt: now,
	}
	openRow := store.PlatformRow{
		RouteAddress: "open-no-acct", Label: "Open", Kind: "api",
		BaseURL: "https://api.example/v1", Enabled: true,
		Models: emptyModelsJSON(), CreatedAt: now, UpdatedAt: now,
	}
	for _, row := range []store.PlatformRow{pluginRow, openRow} {
		if err := st.InsertPlatform(ctx, row); err != nil {
			t.Fatalf("InsertPlatform %s: %v", row.RouteAddress, err)
		}
	}
	fake := &catalogFakePlugins{
		manifests: []pluginrt.Plugin{{
			Manifest: pluginrt.Manifest{
				ID: "workbuddy", Label: "WorkBuddy",
				Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy", InferWith: "session"}},
			},
			State: pluginrt.StateActive,
		}},
		replies: map[string]json.RawMessage{
			"workbuddy": json.RawMessage(`[
				{"id":"m-credits","displayName":"Credits","credits":0.75,"contextWindow":200000,"maxOutputTokens":32768,"reasoning":true,"toolCall":true,"effortOptions":["off","high"],"modalitiesInput":["text"],"modalitiesOutput":["text"]},
				{"id":"m-billing","displayName":"Billing","billing":{"mode":"multiplier","credits":1.25},"maxOutputTokens":16384,"reasoning":false},
				{"id":"m-token","displayName":"Token","credits":2,"billing":{"mode":"token","inputPerMillion":1,"outputPerMillion":2},"maxOutputTokens":8192,"reasoning":true}
			]`),
		},
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}
	svc.RefreshStaleCatalogs(ctx)

	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "wb-row"}))
	if err != nil {
		t.Fatalf("ListModels wb-row: %v", err)
	}
	models := modelsResp.Msg.GetModels()
	if len(models) != 3 {
		t.Fatalf("ListModels wb-row returned %d models (%v), want 3", len(models), models)
	}
	for _, tc := range []struct {
		id      string
		credits float64
		mode    string
		bcred   *float64
		maxOut  int32
		reason  bool
		context int32
	}{
		{"m-credits", 0.75, "multiplier", floatPtr(0.75), 32768, true, 200000},
		{"m-billing", 1.25, "multiplier", floatPtr(1.25), 16384, false, 0},
		{"m-token", 2, "token", nil, 8192, true, 0},
	} {
		cm := findCatalogModel(t, models, tc.id)
		if cm.Credits == nil || cm.GetCredits() != tc.credits {
			t.Fatalf("%s credits = %v, want %v", tc.id, cm.Credits, tc.credits)
		}
		b := cm.GetBilling()
		if b == nil || b.GetMode() != tc.mode {
			t.Fatalf("%s billing = %+v, want mode %q", tc.id, b, tc.mode)
		}
		if tc.bcred == nil {
			if b.Credits != nil {
				t.Fatalf("%s billing.credits = %v, want nil", tc.id, b.GetCredits())
			}
		} else if b.Credits == nil || b.GetCredits() != *tc.bcred {
			t.Fatalf("%s billing.credits = %v, want %v", tc.id, b.Credits, *tc.bcred)
		}
		if cm.GetMaxOutputTokens() != tc.maxOut {
			t.Fatalf("%s maxOutputTokens = %d, want %d", tc.id, cm.GetMaxOutputTokens(), tc.maxOut)
		}
		if cm.GetReasoning() != tc.reason {
			t.Fatalf("%s reasoning = %v, want %v", tc.id, cm.GetReasoning(), tc.reason)
		}
		if cm.GetContextWindow() != tc.context {
			t.Fatalf("%s contextWindow = %d, want %d", tc.id, cm.GetContextWindow(), tc.context)
		}
	}

	// Refresh called catalogRefresh exactly once with an empty accountRef
	// and the platform row's identity; platform.models stays untouched
	if len(fake.calls) != 1 {
		t.Fatalf("catalogRefresh calls = %+v, want exactly 1", fake.calls)
	}
	last := fake.calls[0]
	if last.pluginID != "workbuddy" || last.accountID != "" || last.hook != "catalogRefresh" || !last.force {
		t.Fatalf("catalogRefresh call = %+v, want workbuddy/\"\"/catalogRefresh/force=true", last)
	}
	if last.platform == nil || last.platform.PlatformID != "wb-row" || last.platform.Kind != "workbuddy" ||
		last.platform.Label != "WorkBuddy" || !last.platform.Enabled {
		t.Fatalf("catalogRefresh platform context = %+v, want wb-row/workbuddy/WorkBuddy/enabled", last.platform)
	}
	entry, ok := svc.hostCatalogOf("wb-row")
	if !ok || entry.fetchedAt <= 0 || len(entry.models) != 3 {
		t.Fatalf("host catalogue cache = %+v ok=%v, want 3 models with fetchedAt", entry, ok)
	}
	stored, _, err := st.GetPlatformFull(ctx, "wb-row")
	if err != nil || stored.Models != emptyModelsJSON() {
		t.Fatalf("plugin refresh wrote platform.models = %q err=%v, want untouched []", stored.Models, err)
	}

	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	ups := map[string]*adminv1.Upstream{}
	for _, up := range upResp.Msg.GetUpstreams() {
		ups[up.GetId()] = up
	}
	if wb := ups["wb-row"]; wb == nil || wb.GetModelCount() != 3 || len(wb.GetModels()) != 3 {
		t.Fatalf("ListUpstreams wb-row = %+v, want 3 plugin models", wb)
	}
	if open := ups["open-no-acct"]; open == nil || open.GetModelCount() != 0 || len(open.GetModels()) != 0 {
		t.Fatalf("ListUpstreams open-no-acct = %+v, want 0 models without an enabled account", open)
	}

	count, err := svc.catalogModelCountForPlatform(ctx, st, pluginRow, nil)
	if err != nil || count != 3 {
		t.Fatalf("catalogModelCountForPlatform(pluginRow, nil) = %d/%v, want 3", count, err)
	}
	openCount, err := svc.catalogModelCountForPlatform(ctx, st, openRow, nil)
	if err != nil || openCount != 0 {
		t.Fatalf("catalogModelCountForPlatform(openRow, nil) = %d/%v, want 0", openCount, err)
	}

	groups, err := svc.catalogGroupsOf(ctx, st)
	if err != nil {
		t.Fatalf("catalogGroupsOf: %v", err)
	}
	if len(groups["wb-row"]) != 3 {
		t.Fatalf("catalogGroupsOf wb-row = %v, want 3 plugin models", groups["wb-row"])
	}
	if _, ok := groups["open-no-acct"]; ok {
		t.Fatalf("catalogGroupsOf published open platform without enabled account: %v", groups["open-no-acct"])
	}

	// Aggregate reachability stays account-driven: a published model targeting
	// the accountless plugin platform must not enter the root catalog.
	if err := st.SaveAggregateModel(ctx, aggModel("unreachable-no-acct", aggTarget("wb-row", "m-credits"))); err != nil {
		t.Fatalf("SaveAggregateModel: %v", err)
	}
	for _, e := range svc.ListAggregateCatalog(ctx) {
		if e.ID == "unreachable-no-acct" {
			t.Fatal("aggregate catalog published a model with no reachable enabled account")
		}
	}
}

// TestCatalogGroupsOfPluginPlatformWithAccount still uses the account row when
// one exists, so the no-account synthetic path does not displace account-bound
// plugin catalogRefresh calls.
func TestCatalogGroupsOfPluginPlatformWithAccount(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "wb-with-acct", Label: "WorkBuddy", Kind: "workbuddy",
		PluginID: "workbuddy", PluginIDs: []string{"workbuddy"}, Enabled: true,
		Models: emptyModelsJSON(), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "wb-acct", Platform: "wb-with-acct", Enabled: true,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	fake := &catalogFakePlugins{
		manifests: []pluginrt.Plugin{{
			Manifest: pluginrt.Manifest{
				ID: "workbuddy", Label: "WorkBuddy",
				Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy", InferWith: "session"}},
			},
			State: pluginrt.StateActive,
		}},
		replies: map[string]json.RawMessage{
			"workbuddy": json.RawMessage(`[{"id":"m-credits","credits":0.5}]`),
		},
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake}}
	svc.RefreshStaleCatalogs(ctx)
	groups, err := svc.catalogGroupsOf(ctx, st)
	if err != nil {
		t.Fatalf("catalogGroupsOf: %v", err)
	}
	if len(groups["wb-with-acct"]) != 1 {
		t.Fatalf("catalogGroupsOf wb-with-acct = %v, want 1 model", groups["wb-with-acct"])
	}
	if len(fake.calls) != 1 || fake.calls[0].accountID != "wb-acct" || fake.calls[0].hook != "catalogRefresh" {
		t.Fatalf("catalogRefresh calls = %+v, want one account-bound call for wb-acct", fake.calls)
	}
}
