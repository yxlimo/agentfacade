package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// TestDisabledPluginPlatformStaysRegisteredAndHidden pins that disabling a
// plugin keeps its platform rows in ListUpstreams with plugin_registered=true
// so the panel can hide them instead of treating them as user-created rows;
// open platform rows stay unregistered
func TestDisabledPluginPlatformStaysRegisteredAndHidden(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	states := map[string]pluginrt.State{"workbuddy": pluginrt.StateOff}
	host := newSynthHost(t, []synthPluginSpec{{
		ID: "workbuddy", Kind: "workbuddy-ai", Label: "WorkBuddy（国际区）",
		Body:         synthQuotaBody,
		ConfigGroups: []map[string]string{{"prefix": "WORKBUDDY_", "group": "workbuddy"}},
		Quota: &pluginrt.QuotaManifest{
			ID: "workbuddy", Label: "WorkBuddy", BaseURLs: []string{"https://www.workbuddy.ai"},
		},
	}}, pluginrt.HostOptions{PluginStates: states})
	now := time.Now().UTC()

	// Platform row owned by the disabled plugin via explicit plugin_id
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "workbuddy-intl", Label: "WorkBuddy（国际区）",
		BaseURL: "https://www.workbuddy.ai", Kind: "workbuddy-ai",
		Models: "[]", PluginID: "workbuddy", PluginIDs: []string{"workbuddy"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert workbuddy platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "wb-intl-acc", Platform: "workbuddy-intl", Kind: "workbuddy-ai",
		Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	// A user-created open platform and an active plugin's platform must stay
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "open-row", Label: "Open",
		BaseURL: "https://open.example", Kind: "openai",
		Models: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert open platform: %v", err)
	}
	st.SetCache(ctx, "quota:wb-intl-acc", `{"state":"ok","balance":{"available":42,"total":50,"used":8,"unit":"credits"}}`)

	svc := NewService(Server{Providers: st, Plugins: host})
	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range upResp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}
	wb, ok := byID["workbuddy-intl"]
	if !ok {
		t.Fatal("disabled workbuddy international platform must remain in ListUpstreams so the row survives plugin disable")
	}
	if len(wb.GetPluginIds()) != 1 || wb.GetPluginIds()[0] != "workbuddy" || !wb.GetPluginRegistered() {
		t.Fatalf("disabled workbuddy plugin facts = %v / registered=%v, want [workbuddy] registered=true (the panel hides it while the plugin is OFF)",
			wb.GetPluginIds(), wb.GetPluginRegistered())
	}
	openRow, ok := byID["open-row"]
	if !ok {
		t.Fatal("user-created open platform must remain visible")
	}
	if openRow.GetPluginRegistered() {
		t.Fatal("user-created open platform must not be marked plugin registered")
	}
	if len(openRow.GetPluginIds()) != 0 {
		t.Fatalf("user-created open platform plugin_ids = %v, want empty", openRow.GetPluginIds())
	}
	if q, ok := matchedQuotaPlugin(host, "https://www.workbuddy.ai"); ok {
		t.Fatalf("disabled plugin still claims quota interface: %+v", q)
	}
	kindsResp, err := svc.ListPlatformKinds(ctx, connect.NewRequest(&adminv1.ListPlatformKindsRequest{}))
	if err != nil {
		t.Fatalf("ListPlatformKinds: %v", err)
	}
	for _, k := range kindsResp.Msg.GetKinds() {
		if k.GetKind() == "workbuddy-ai" {
			t.Fatal("disabled workbuddy still offers its platform kind")
		}
	}
	cfgResp, err := svc.ListConfig(ctx, connect.NewRequest(&adminv1.ListConfigRequest{}))
	if err != nil {
		t.Fatalf("ListConfig: %v", err)
	}
	for _, item := range cfgResp.Msg.GetItems() {
		if item.GetPluginId() == "workbuddy" {
			t.Fatalf("disabled workbuddy config item leaked: %s", item.GetKey())
		}
	}

	// Startup backfill keeps the explicit owner id on the disabled row
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}
	plat, found, err := st.GetPlatformFull(ctx, "workbuddy-intl")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	if len(plat.PluginIDs) != 1 || plat.PluginIDs[0] != "workbuddy" {
		t.Fatalf("backfilled plugin_ids = %v, want [workbuddy]", plat.PluginIDs)
	}

	// Enabling the plugin restores the row, canonical ids and quota interface
	states["workbuddy"] = pluginrt.StateActive
	host.ApplyTableStates(states)
	if q, ok := matchedQuotaPlugin(host, "https://www.workbuddy.ai"); !ok || q.ID != "workbuddy" {
		t.Fatalf("matchedQuotaPlugin after enable = %+v / %v, host=%+v", q, ok, host.List())
	}
	upResp, err = svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams after enable: %v", err)
	}
	byID = map[string]*adminv1.Upstream{}
	for _, up := range upResp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}
	up := byID["workbuddy-intl"]
	if up == nil {
		t.Fatal("enabled workbuddy international platform missing from ListUpstreams")
	}
	if len(up.GetPluginIds()) != 1 || up.GetPluginIds()[0] != "workbuddy" || !up.GetPluginRegistered() {
		t.Fatalf("enabled platform plugin facts = %v / registered=%v", up.GetPluginIds(), up.GetPluginRegistered())
	}
	if up.GetPlugin().GetId() != "workbuddy" || up.GetQuota().GetBalance().GetAvailable() != 42 {
		t.Fatalf("enabled platform plugin/quota facts = %q / %+v", up.GetPlugin().GetId(), up.GetQuota())
	}
	owners, gatewayFixed := configPluginIDsOf(host, "WORKBUDDY_REFRESH_BUFFER_MS")
	if gatewayFixed || len(owners) != 1 || owners[0] != "workbuddy" {
		t.Fatalf("WORKBUDDY_ config owners = %v / gatewayFixed=%v, want [workbuddy]/false", owners, gatewayFixed)
	}
}

// TestActivePluginPlatformNotHiddenByDisabledSibling pins that a platform
// attached to both an active and a disabled plugin stays visible
func TestActivePluginPlatformNotHiddenByDisabledSibling(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	host := newSynthHost(t, []synthPluginSpec{
		{ID: "active-one", Kind: "kind-one", Body: synthQuotaBody},
		{ID: "off-one", Kind: "kind-two", Body: synthQuotaBody},
	}, pluginrt.HostOptions{PluginStates: map[string]pluginrt.State{
		"active-one": pluginrt.StateActive,
		"off-one":    pluginrt.StateOff,
	}})
	now := time.Now().UTC()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "shared-plat", Label: "Shared",
		BaseURL: "https://shared.example", Kind: "kind-one",
		Models: "[]", PluginIDs: []string{"active-one", "off-one"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	svc := NewService(Server{Providers: st, Plugins: host})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	if len(resp.Msg.GetUpstreams()) != 1 || resp.Msg.GetUpstreams()[0].GetId() != "shared-plat" {
		t.Fatalf("ListUpstreams = %+v, want shared-plat visible", resp.Msg.GetUpstreams())
	}
}
