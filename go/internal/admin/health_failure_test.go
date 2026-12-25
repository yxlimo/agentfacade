package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// failingHealthPlugins is a deterministic plugin lister for the vendor-health
// dispatch path: manifest kind matches the platform kind so findVendorHealthPlugin
// selects it, and the health call fails/panics per account. The host contract
// under test is per-account isolation (one failure never blocks its siblings).
type failingHealthPlugins struct {
	respond func(accountID string) (string, error)
	mu      sync.Mutex
	calls   int
}

func (f *failingHealthPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{ID: "synth-health", Label: "Synth Health", HealthShape: "minimax", Platforms: []pluginrt.PlatformEntry{{Kind: "minimax"}}},
		State:    pluginrt.StateActive,
	}}
}
func (f *failingHealthPlugins) CapabilitiesOf(string) []pluginrt.Capability { return nil }
func (f *failingHealthPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, id == "synth-health"
}
func (f *failingHealthPlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }
func (f *failingHealthPlugins) HasHook(pluginID, hook string) bool {
	return pluginID == "synth-health" && hook == "health"
}
func (f *failingHealthPlugins) CallForAccount(_ context.Context, pluginID, accountID, hook string, _ any) (json.RawMessage, error) {
	f.mu.Lock()
	f.calls++
	respond := f.respond
	f.mu.Unlock()
	if hook != "health" || pluginID != "synth-health" {
		return nil, fmt.Errorf("unexpected hook %s/%s", pluginID, hook)
	}
	raw, err := respond(accountID)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(raw), nil
}

func TestHealthFailureClearsSnapshotAndCache(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "health-plat", Label: "Health", Kind: "minimax", Models: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	addSnapAccount(t, st, ctx, "h-err", "health-plat")
	addSnapAccount(t, st, ctx, "h-panic", "health-plat")
	addSnapAccount(t, st, ctx, "h-ok", "health-plat")
	if err := st.SetCache(ctx, "quota:h-err", `{"state":"ok","message":"stale"}`); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	if err := st.SetCache(ctx, "quota:h-panic", `{"state":"ok","message":"stale"}`); err != nil {
		t.Fatalf("seed cache: %v", err)
	}
	fake := &failingHealthPlugins{respond: func(accountID string) (string, error) {
		switch accountID {
		case "h-err":
			return "", fmt.Errorf("upstream down")
		case "h-panic":
			panic("health boom")
		}
		return `{"balance":null,"tokenPlan":null,"balanceProbe":{"state":"missing","at":1},"tokenPlanProbe":{"state":"missing","at":1},"credits":null,"points":{"amount":null,"at":1},"creditFallbackEnabled":{"enabled":null,"at":1}}`, nil
	}}
	svc := NewService(Server{Token: "test", Providers: st, Plugins: fake})
	svc.RefreshAllQuotas(ctx)

	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "h-err"); ok {
		t.Fatal("h-err snapshot row must be absent (null) after hook failure")
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "h-panic"); ok {
		t.Fatal("h-panic snapshot row must be absent (null) after hook panic")
	}
	if p := quotaProbeOf(ctx, st, "h-err"); p != nil {
		t.Fatalf("h-err stale quota cache must be cleared, got %+v", p)
	}
	if p := quotaProbeOf(ctx, st, "h-panic"); p != nil {
		t.Fatalf("h-panic stale quota cache must be cleared, got %+v", p)
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "minimax", "h-ok"); !ok {
		t.Fatal("h-ok row must commit even when siblings fail")
	}
}
