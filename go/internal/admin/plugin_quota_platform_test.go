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

// TestListUpstreamsFillsQuotaForPluginRegisteredPlatform pins the platform
// summary quota snapshot for a plugin-registered platform row (kind matching a
// plugin manifest, e.g. qoder-cn/workbuddy-cn). ListUpstreams previously
// skipped quota for every plugin kind, so the balance page's collapsed row
// stayed on 暂无额度数据 even after a quota snapshot had been probed.
func TestListUpstreamsFillsQuotaForPluginRegisteredPlatform(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	host := newSynthHost(t, []synthPluginSpec{{
		ID:    "synth-quota-plugin",
		Kind:  "synthquota",
		Label: "Synth Quota Plugin",
		Body:  synthQuotaBody,
	}}, pluginrt.HostOptions{})
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "synth-quota-plat", Label: "Synth Plugin Platform",
		BaseURL: "https://synth-plugin.example", Kind: "synthquota",
		Models: "[]", PluginIDs: []string{"synth-quota-plugin"},
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "sqp-acc", Platform: "synth-quota-plat", Kind: "synthquota",
		Alias: "Synth Account", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.SetCache(ctx, "quota:sqp-acc",
		`{"state":"ok","balance":{"available":42,"total":50,"used":8,"unit":"credits"}}`); err != nil {
		t.Fatalf("seed quota cache: %v", err)
	}

	svc := NewService(Server{Providers: st, Plugins: host})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	var up *adminv1.Upstream
	for _, item := range resp.Msg.GetUpstreams() {
		if item.GetId() == "synth-quota-plat" {
			up = item
			break
		}
	}
	if up == nil {
		t.Fatal("ListUpstreams did not return synth-quota-plat")
	}
	if up.GetQuota().GetBalance().GetAvailable() != 42 {
		t.Fatalf("platform quota available = %v, want 42", up.GetQuota().GetBalance().GetAvailable())
	}
}
