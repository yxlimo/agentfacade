package admin

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// One enabled plugin backs many platform rows: enabling a plugin seeds
// nothing, AddPlatform writes plugin_id from the matched entry owner,
// and reconciliation (BackfillPlatformPluginIDs) restores attachments
// without ever dropping an off plugin's owner.

func addPluginRowViaAPI(t *testing.T, svc *service, ctx context.Context, id, kind string) {
	t.Helper()
	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: id, Kind: kind,
	})); err != nil {
		t.Fatalf("AddPlatform(%s kind %s): %v", id, kind, err)
	}
}

func TestOnePluginManyPlatformRows(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	setPluginActive(t, svc, "synth-region")
	setPluginActive(t, svc, "synth-alt")

	// Enabling seeds nothing: platform rows are user-created only.
	if _, found, err := st.GetPlatformFull(ctx, "synth-region-global"); err != nil || found {
		t.Fatalf("enabling must not seed platform rows: found=%v err=%v", found, err)
	}

	addPluginRowViaAPI(t, svc, ctx, "synth-region-global", "synthregion-global")
	addPluginRowViaAPI(t, svc, ctx, "synth-region-cn", "synthregion-cn")
	addPluginRowViaAPI(t, svc, ctx, "synth-alt-cn", "synthalt-cn")

	want := map[string]string{
		"synth-region-global": "synth-region",
		"synth-region-cn":     "synth-region",
		"synth-alt-cn":        "synth-alt",
	}
	for rowID, pid := range want {
		row, ok, err := st.GetPlatformFull(ctx, rowID)
		if err != nil || !ok {
			t.Fatalf("platform %s missing: ok=%v err=%v", rowID, ok, err)
		}
		if row.PluginID != pid {
			t.Fatalf("platform %s plugin_id = %q, want %q", rowID, row.PluginID, pid)
		}
		if !slices.Equal(row.PluginIDs, []string{pid}) {
			t.Fatalf("platform %s plugin_ids = %v, want [%s]", rowID, row.PluginIDs, pid)
		}
	}

	// Stale attachments get replaced, not appended to.
	if err := st.SetPlatformPluginIDs(ctx, "synth-alt-cn", []string{"bogus", "synth-region"}); err != nil {
		t.Fatalf("stale plugin_ids: %v", err)
	}
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}
	row, _, _ := st.GetPlatformFull(ctx, "synth-alt-cn")
	if !slices.Equal(row.PluginIDs, []string{"synth-alt"}) {
		t.Fatalf("reconciled synth-alt-cn plugin_ids = %v, want [synth-alt]", row.PluginIDs)
	}

	if got := resolvePluginID(host, store.ProviderRow{Platform: "synth-region-global", Kind: "synthregion-global", PluginID: "synth-region"}, "synthregion-global"); got != "synth-region" {
		t.Fatalf("resolvePluginID plugin_id match = %q, want synth-region", got)
	}
	if got := resolvePluginID(host, store.ProviderRow{Platform: "custom", Kind: "synthalt-cn", PluginIDs: []string{"synth-alt"}}, "synthalt-cn"); got != "synth-alt" {
		t.Fatalf("resolvePluginID attached-plugin match = %q, want synth-alt", got)
	}
}

func TestOffPluginPlatformRowKeepsOwnerAttachment(t *testing.T) {
	svc, host, st := seedPluginTable(t)
	ctx := context.Background()

	setPluginActive(t, svc, "synth-region")
	addPluginRowViaAPI(t, svc, ctx, "synth-region-global", "synthregion-global")
	addPluginRowViaAPI(t, svc, ctx, "synth-region-cn", "synthregion-cn")

	// Turn the plugin OFF; its rows stay in the DB with their owner id.
	resp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "synth-region",
		State:    adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil {
		t.Fatalf("停用 synth-region: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("停用 synth-region 应 ok，message=%q", resp.Msg.GetMessage())
	}

	// Reconciling while the owner is off must keep the attachment, not
	// collapse it to [] (the panel treats [] as a user-created row).
	if err := BackfillPlatformPluginIDs(ctx, st, host); err != nil {
		t.Fatalf("BackfillPlatformPluginIDs: %v", err)
	}

	for _, rowID := range []string{"synth-region-global", "synth-region-cn"} {
		row, ok, err := st.GetPlatformFull(ctx, rowID)
		if err != nil || !ok {
			t.Fatalf("platform %s missing: ok=%v err=%v", rowID, ok, err)
		}
		if row.PluginID != "synth-region" || !slices.Equal(row.PluginIDs, []string{"synth-region"}) {
			t.Fatalf("platform %s plugin_id/plugin_ids = %q/%v, want synth-region/[synth-region]", rowID, row.PluginID, row.PluginIDs)
		}
	}

	ups, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	offUp := (*adminv1.Upstream)(nil)
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() == "synth-region-global" {
			offUp = up
		}
	}
	if offUp == nil {
		t.Fatal("disabled synth-region platform row must stay in ListUpstreams so it survives plugin disable")
	}
	if !offUp.GetPluginRegistered() || !slices.Equal(offUp.GetPluginIds(), []string{"synth-region"}) {
		t.Fatalf("disabled synth-region platform facts = %v / registered=%v, want canonical [synth-region] registered=true",
			offUp.GetPluginIds(), offUp.GetPluginRegistered())
	}
	setPluginActive(t, svc, "synth-region")
	ups, err = svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams after enable: %v", err)
	}
	foundGlobal := false
	for _, up := range ups.Msg.GetUpstreams() {
		if up.GetId() != "synth-region-global" {
			continue
		}
		foundGlobal = true
		if !slices.Equal(up.GetPluginIds(), []string{"synth-region"}) {
			t.Fatalf("ListUpstreams synth-region-global plugin_ids = %v, want [synth-region]", up.GetPluginIds())
		}
	}
	if !foundGlobal {
		t.Fatal("ListUpstreams 缺 synth-region-global 行")
	}
	plugins := listPlugins(t, svc)
	if p := pluginByID(plugins, "synth-region"); p == nil || p.GetState() != adminv1.PluginState_PLUGIN_STATE_ACTIVE {
		t.Fatalf("synth-region 登记态应为 ACTIVE，实 %v", p)
	}
}
