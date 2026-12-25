package admin

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/upstreamfailures"
)

func TestListUpstreamsFillsPluginStatus(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	lister := staticPluginLister{
		plugins: []pluginrt.Plugin{
			{
				Manifest: pluginrt.Manifest{ID: "qiniu"},
				State:    pluginrt.StateActive,
			},
			{
				Manifest: pluginrt.Manifest{ID: "qoder", Label: "Qoder", Platforms: []pluginrt.PlatformEntry{{Kind: "qoder", Login: "device"}}},
				State:    pluginrt.StateActive,
			},
		},
		caps: map[string][]pluginrt.Capability{
			"qiniu": {pluginrt.CapQuota},
			"qoder": {pluginrt.CapForward, pluginrt.CapQuota, pluginrt.CapLogin},
		},
	}
	for _, id := range []string{"qiniu", "qoder"} {
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: id, Label: id, Kind: "openai", Models: emptyModelsJSON(), Headers: "[]",
		}); err != nil {
			t.Fatalf("insert platform %s: %v", id, err)
		}
	}
	svc := NewService(Server{Providers: st, Plugins: lister})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range resp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}
	qiniu := byID["qiniu"]
	if qiniu == nil || qiniu.GetPlugin() == nil {
		t.Fatal("qiniu should carry plugin status")
	}
	if !slices.Contains(qiniu.GetPlugin().GetMissing(), "forward") {
		t.Fatalf("qiniu missing = %v, want forward", qiniu.GetPlugin().GetMissing())
	}
	if qiniu.GetPlugin().GetState() != adminv1.PluginState_PLUGIN_STATE_ACTIVE {
		t.Fatalf("qiniu plugin state = %v, want ACTIVE", qiniu.GetPlugin().GetState())
	}
	qoder := byID["qoder"]
	if qoder == nil || qoder.GetPlugin() == nil {
		t.Fatal("qoder should carry plugin status")
	}
	if slices.Contains(qoder.GetPlugin().GetMissing(), "forward") {
		t.Fatalf("qoder missing = %v, must not include forward", qoder.GetPlugin().GetMissing())
	}
}

type hookStatusPluginLister struct {
	staticPluginLister
	hooks map[string]map[string]bool
	paths map[string]map[string]bool
}

func (l hookStatusPluginLister) HasHook(pluginID, hook string) bool {
	return l.hooks[pluginID][hook]
}
func (l hookStatusPluginLister) HasHookPath(pluginID, path string) bool {
	return l.paths[pluginID][path]
}

func TestListUpstreamsPluginStatusReportsHookCapabilities(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	lister := hookStatusPluginLister{
		staticPluginLister: staticPluginLister{
			plugins: []pluginrt.Plugin{{
				Manifest: pluginrt.Manifest{ID: "hooked", Platforms: []pluginrt.PlatformEntry{{Kind: "hooked"}}},
				State:    pluginrt.StateActive,
			}},
		},
		hooks: map[string]map[string]bool{
			"hooked": {"catalogRefresh": true, "health": true, "jobs": true},
		},
		paths: map[string]map[string]bool{
			"hooked": {"startup.ensure": true},
		},
	}
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "hooked", Label: "Hooked", Kind: "hooked", PluginID: "hooked",
		PluginIDs: []string{"hooked"}, Enabled: true, Models: emptyModelsJSON(), Headers: "[]",
	}); err != nil {
		t.Fatalf("insert platform: %v", err)
	}
	svc := NewService(Server{Providers: st, Plugins: lister})
	up := listUpstreamByID(t, svc, ctx, "hooked")
	status := up.GetPlugin()
	if status == nil {
		t.Fatal("hooked platform missing plugin status")
	}
	for _, name := range []string{"catalogRefresh", "health", "job", "startup"} {
		if !slices.Contains(status.GetRegistered(), name) {
			t.Fatalf("registered = %v, want %q", status.GetRegistered(), name)
		}
		if slices.Contains(status.GetMissing(), name) {
			t.Fatalf("missing = %v, must not include %q", status.GetMissing(), name)
		}
	}
}

func TestListUpstreamsReportsQueuedState(t *testing.T) {
	t.Cleanup(upstreamfailures.Reset)
	svc, _, ctx := platformCoolingTestStore(t, "queue-platform", "queue-platform-a1")
	qu := "queue-platform"

	if got := listUpstreamByID(t, svc, ctx, qu).GetState(); got != adminv1.UpstreamState_UPSTREAM_STATE_READY {
		t.Fatalf("initial state = %v, want READY", got)
	}
	assertQueuedState := func(t *testing.T, queuedCount, okCount int) {
		t.Helper()
		upstreamfailures.Reset()
		for i := 0; i < queuedCount; i++ {
			upstreamfailures.NoteUpstreamFailure(qu, "queued", 0)
		}
		for i := 0; i < okCount; i++ {
			upstreamfailures.NoteUpstreamFailure(qu, "ok", 0)
		}
		got := listUpstreamByID(t, svc, ctx, qu).GetState()
		if queuedCount >= 2 && okCount == 0 {
			if got != adminv1.UpstreamState_UPSTREAM_STATE_QUEUED {
				t.Fatalf("state = %v, want QUEUED", got)
			}
			return
		}
		if got != adminv1.UpstreamState_UPSTREAM_STATE_READY {
			t.Fatalf("state = %v, want READY (queued=%d ok=%d)", got, queuedCount, okCount)
		}
	}
	t.Run("one queue stays ready", func(t *testing.T) { assertQueuedState(t, 1, 0) })
	t.Run("two queues become queued", func(t *testing.T) { assertQueuedState(t, 2, 0) })
	t.Run("an ok clears queued", func(t *testing.T) { assertQueuedState(t, 2, 1) })
}
