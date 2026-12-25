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

// aggFakePlugins stands in for the plugin host on the catalogRefresh hook:
// each manifest id answers its own canned CatalogModel array, which the host
// stores in its in-memory catalogue on refresh
type aggFakePlugins struct {
	manifests    []pluginrt.Plugin
	replies      map[string]json.RawMessage
	refreshCount int
}

func (f *aggFakePlugins) List() []pluginrt.Plugin { return f.manifests }

func (f *aggFakePlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	return nil
}

func (f *aggFakePlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}

func (f *aggFakePlugins) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return nil
}

func (f *aggFakePlugins) HasHookPath(id, hook string) bool {
	return hook == "catalogRefresh"
}

func (f *aggFakePlugins) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	if hook != "catalogRefresh" {
		return nil, fmt.Errorf("unexpected hook %q", hook)
	}
	return f.replies[pluginID], nil
}

func (f *aggFakePlugins) CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	f.refreshCount++
	return f.CallForAccount(ctx, pluginID, accountID, hook, nil)
}

func seedAggPlatform(t *testing.T, st *store.Store, ctx context.Context, route, kind, models, acctID string, acctEnabled bool) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: route, Label: route, BaseURL: "https://" + route + ".example/v1",
		Models: models, Kind: kind, Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform %s: %v", route, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: acctID, Platform: route, Alias: acctID, Enabled: acctEnabled,
		Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider %s: %v", acctID, err)
	}
	if acctEnabled {
		// Session kinds (workbuddy and peers) judge the session secret, the
		// rest judge the api key secret — mirror the real credential shapes
		// so reachability sees a usable credential.
		secretID, data := "key:provider:"+acctID+":key", `{"apiKey":"t"}`
		switch kind {
		case "minimax", "qoder", "workbuddy", "zcode":
			secretID, data = "session:provider:"+acctID, `{"accessToken":"t"}`
		}
		if err := st.UpsertSecret(ctx, secretID, "key", data); err != nil {
			t.Fatalf("UpsertSecret %s: %v", acctID, err)
		}
	}
}

func aggModel(id string, targets ...store.AggregateTargetRow) store.AggregateModelRow {
	return store.AggregateModelRow{ID: id, Enabled: true, Strategy: "single", Targets: targets}
}

func aggTarget(group, upstream string) store.AggregateTargetRow {
	return store.AggregateTargetRow{Group: group, UpstreamModel: upstream, Weight: 10, Enabled: true}
}

// TestAggregateCatalogPluginKindToolCall pins the historian-shaped defect: a
// plugin-kind platform whose row models are empty publishes its traits only
// through the plugin models() hook, and the aggregate catalog must read
// those traits through the same effective catalog ListModels uses.
func TestAggregateCatalogPluginKindToolCall(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedAggPlatform(t, st, ctx, "workbuddy-cn", "workbuddy", "", "wb-acct", true)
	seedAggPlatform(t, st, ctx, "tokenrhythm-plat", "tokenrhythm",
		`{"items":["hist-mix","hist-missing"],"traits":{"hist-mix":{"toolCall":true,"contextWindow":128000},"hist-missing":{"contextWindow":64000}}}`,
		"tk-acct", true)
	seedAggPlatform(t, st, ctx, "workbuddy-false", "workbuddy", "", "wbfalse-acct", true)
	seedAggPlatform(t, st, ctx, "workbuddy-off", "workbuddy", "", "wboff-acct", false)

	for _, m := range []store.AggregateModelRow{
		aggModel("magic-context-historian", aggTarget("workbuddy-cn", "magic-context-historian")),
		aggModel("hist-mix", aggTarget("tokenrhythm-plat", "hist-mix"), aggTarget("workbuddy-cn", "hist-mix")),
		aggModel("hist-mix-false", aggTarget("tokenrhythm-plat", "hist-mix"), aggTarget("workbuddy-false", "hist-false")),
		aggModel("hist-mix-missing", aggTarget("tokenrhythm-plat", "hist-mix"), aggTarget("tokenrhythm-plat", "hist-missing")),
		aggModel("hist-off-model", aggTarget("workbuddy-off", "hist-off")),
		aggModel("hist-with-off", aggTarget("tokenrhythm-plat", "hist-mix"), aggTarget("workbuddy-off", "hist-off")),
	} {
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("SaveAggregateModel %s: %v", m.ID, err)
		}
	}

	plugins := &aggFakePlugins{
		manifests: []pluginrt.Plugin{
			{Manifest: pluginrt.Manifest{ID: "workbuddy-cn", Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy", InferWith: "session"}}}, State: pluginrt.StateActive},
			{Manifest: pluginrt.Manifest{ID: "workbuddy-false", Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy", InferWith: "session"}}}, State: pluginrt.StateActive},
			{Manifest: pluginrt.Manifest{ID: "workbuddy-off", Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy", InferWith: "session"}}}, State: pluginrt.StateActive},
		},
		replies: map[string]json.RawMessage{
			"workbuddy-cn": json.RawMessage(`[
				{"id":"magic-context-historian","toolCall":true,"reasoning":true,"contextWindow":200000,"maxOutputTokens":8192},
				{"id":"hist-mix","toolCall":true,"contextWindow":256000}
			]`),
			"workbuddy-false": json.RawMessage(`[{"id":"hist-false","toolCall":false,"contextWindow":32000}]`),
			"workbuddy-off":   json.RawMessage(`[{"id":"hist-off","toolCall":false,"contextWindow":16000}]`),
		},
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: plugins}}
	svc.RefreshStaleCatalogs(ctx)

	entries := svc.ListAggregateCatalog(ctx)
	byID := map[string]AggregateCatalogEntry{}
	for _, e := range entries {
		byID[e.ID] = e
	}

	// The plugin-only target is the sole reachable target: its hook traits
	// must reach the aggregate merge whole (toolCall and the numbers).
	hist, ok := byID["magic-context-historian"]
	if !ok {
		t.Fatalf("catalog missing magic-context-historian (entries=%+v)", entries)
	}
	if !hist.ToolCall {
		t.Fatalf("magic-context-historian ToolCall=false, want true from the plugin models() hook over an empty platform row")
	}
	if hist.ContextWindow != 200000 || hist.MaxOutputTokens != 8192 {
		t.Fatalf("magic-context-historian windows = %d/%d, want plugin hook 200000/8192", hist.ContextWindow, hist.MaxOutputTokens)
	}
	if !hist.Reasoning {
		t.Fatalf("magic-context-historian Reasoning=false, want true from the plugin hook")
	}

	exists, supportsTools, err := svc.AgentModelInfo(ctx, "magic-context-historian")
	if err != nil {
		t.Fatalf("AgentModelInfo: %v", err)
	}
	if !exists || !supportsTools {
		t.Fatalf("AgentModelInfo(magic-context-historian) = exists=%v supportsTools=%v, want true/true", exists, supportsTools)
	}

	// The public catalog face must agree: ListModels reads the same
	// effective catalog for the plugin-kind platform.
	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "workbuddy-cn"}))
	if err != nil {
		t.Fatalf("ListModels workbuddy-cn: %v", err)
	}
	found := false
	for _, m := range modelsResp.Msg.GetModels() {
		if m.GetId() == "magic-context-historian" {
			found = true
			if !m.GetToolCall() {
				t.Fatalf("ListModels magic-context-historian toolCall=false, want true (aggregate must match this face)")
			}
		}
	}
	if !found {
		t.Fatalf("ListModels workbuddy-cn missing magic-context-historian: %+v", modelsResp.Msg.GetModels())
	}

	// Mixed row-trait and plugin-hook targets that all report toolCall stay
	// true under the all-of merge.
	if e, ok := byID["hist-mix"]; !ok || !e.ToolCall {
		t.Fatalf("hist-mix = %+v ok=%v, want present with ToolCall=true (tokenrhythm row + plugin hook)", e, ok)
	}
	if e, ok := byID["hist-mix"]; ok && e.ContextWindow != 128000 {
		t.Fatalf("hist-mix ContextWindow=%d, want the smallest target window 128000", e.ContextWindow)
	}

	// An explicit false or a missing trait on any reachable target still
	// collapses the all-of merge: the fix must not widen into any-of.
	if e, ok := byID["hist-mix-false"]; !ok || e.ToolCall {
		t.Fatalf("hist-mix-false = %+v ok=%v, want present with ToolCall=false (one target says false)", e, ok)
	}
	if e, ok := byID["hist-mix-missing"]; !ok || e.ToolCall {
		t.Fatalf("hist-mix-missing = %+v ok=%v, want present with ToolCall=false (one target omits the trait)", e, ok)
	}

	// A disabled-account platform is unreachable: it publishes nothing on
	// its own, and its (false) trait must not veto a reachable target.
	if _, ok := byID["hist-off-model"]; ok {
		t.Fatalf("hist-off-model published through a disabled-account platform, want absent")
	}
	if e, ok := byID["hist-with-off"]; !ok || !e.ToolCall {
		t.Fatalf("hist-with-off = %+v ok=%v, want ToolCall=true with the unreachable target excluded from the merge", e, ok)
	}
}
