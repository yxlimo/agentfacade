package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// host_catalog_test.go — host-owned catalogue takeover contract. The plugin
// only reports its catalogue through catalogRefresh; every read face reads the
// host memory cache, and platform.models is never written for plugin platforms

type hostCatalogCall struct {
	pluginID   string
	accountID  string
	hook       string
	platformID string
	force      bool
}

type hostCatalogPlugin struct {
	mu        sync.Mutex
	manifests []pluginrt.Plugin
	hasHook   bool
	reply     func(accountID string) (json.RawMessage, error)
	delay     time.Duration
	calls     []hostCatalogCall
}

func (f *hostCatalogPlugin) List() []pluginrt.Plugin {
	return f.manifests
}

func (f *hostCatalogPlugin) CapabilitiesOf(string) []pluginrt.Capability { return nil }

func (f *hostCatalogPlugin) PluginStateOf(id string) (pluginrt.State, bool) {
	for _, p := range f.manifests {
		if p.Manifest.ID == id {
			return p.State, true
		}
	}
	return "", false
}

func (f *hostCatalogPlugin) SetPluginEnabled(context.Context, string, bool) error { return nil }

func (f *hostCatalogPlugin) HasHookPath(id, hook string) bool {
	return f.hasHook && hook == "catalogRefresh"
}

func (f *hostCatalogPlugin) CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error) {
	return f.CallMulti(ctx, pluginID, accountID, hook, args)
}

func (f *hostCatalogPlugin) CallMulti(ctx context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	cc, _ := pluginrt.CallContextFromContext(ctx)
	pid := ""
	if cc.Platform != nil {
		pid = cc.Platform.PlatformID
	}
	force := false
	if len(args) > 1 {
		if opts, ok := args[1].(map[string]any); ok {
			force = opts["force"] == true
		}
	}
	f.mu.Lock()
	f.calls = append(f.calls, hostCatalogCall{
		pluginID: pluginID, accountID: accountID, hook: hook, platformID: pid, force: force,
	})
	reply, delay := f.reply, f.delay
	f.mu.Unlock()
	if hook != "catalogRefresh" {
		return nil, fmt.Errorf("retired hook %q must not be called", hook)
	}
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return reply(accountID)
}

func (f *hostCatalogPlugin) snapshot() []hostCatalogCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]hostCatalogCall(nil), f.calls...)
}

const hostCatalogReply = `[
  {"id":"host-a","displayName":"Host A","contextWindow":200000,"maxOutputTokens":65536,"reasoning":true,"toolCall":true,"effortOptions":["off","high"],"credits":1.5,"billing":{"mode":"multiplier","credits":1.5},"modalitiesInput":["text","image"],"modalitiesOutput":["text"]},
  {"id":"host-b","displayName":"Host B","maxOutputTokens":16384,"reasoning":false,"credits":0.5}
]`

func newHostCatalogFixture(t *testing.T, entry pluginrt.PlatformEntry, accountID string) (*service, *store.Store, *hostCatalogPlugin, *pipeline.Catalog) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "host-plat", Label: "Host Plat", Kind: "hostkind",
		PluginID: "host-plugin", PluginIDs: []string{"host-plugin"},
		Enabled: true, Models: emptyModelsJSON(), CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if accountID != "" {
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: accountID, Platform: "host-plat", Enabled: true, Weight: 1,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("UpsertProvider: %v", err)
		}
		raw, _ := json.Marshal(map[string]string{"apiKey": "sk-host-test"})
		if err := st.UpsertSecret(ctx, keySecretID(accountID, "key"), "key", string(raw)); err != nil {
			t.Fatalf("UpsertSecret: %v", err)
		}
	}
	fake := &hostCatalogPlugin{
		hasHook: true,
		manifests: []pluginrt.Plugin{{
			Manifest: pluginrt.Manifest{ID: "host-plugin", Label: "Host Plugin", Platforms: []pluginrt.PlatformEntry{entry}},
			State:    pluginrt.StateActive,
		}},
		reply: func(string) (json.RawMessage, error) { return json.RawMessage(hostCatalogReply), nil },
	}
	catalog := &pipeline.Catalog{Keys: st}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: fake, Catalog: catalog}}
	return svc, st, fake, catalog
}

func TestHostCatalogOneHookCallPerRefreshAndReadFacesUseCache(t *testing.T) {
	svc, st, fake, catalog := newHostCatalogFixture(t, pluginrt.PlatformEntry{Kind: "hostkind"}, "host-acct")
	ctx := context.Background()

	svc.RefreshStaleCatalogs(ctx)
	calls := fake.snapshot()
	if len(calls) != 1 || calls[0].hook != "catalogRefresh" || calls[0].accountID != "host-acct" ||
		calls[0].platformID != "host-plat" || !calls[0].force {
		t.Fatalf("automatic refresh calls = %+v, want one catalogRefresh with accountRef and force=true", calls)
	}
	entry, ok := svc.hostCatalogOf("host-plat")
	if !ok || entry.fetchedAt <= 0 || len(entry.models) != 2 {
		t.Fatalf("host catalogue = %+v ok=%v, want 2 models with fetchedAt", entry, ok)
	}

	// Every read face uses the host cache without calling the plugin
	modelsResp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "host-plat"}))
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(modelsResp.Msg.GetModels()) != 2 {
		t.Fatalf("ListModels = %+v, want 2 cached models", modelsResp.Msg.GetModels())
	}
	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	if len(upResp.Msg.GetUpstreams()) != 1 || upResp.Msg.GetUpstreams()[0].GetModelCount() != 2 ||
		upResp.Msg.GetUpstreams()[0].GetManualRefreshDisabled() {
		t.Fatalf("ListUpstreams = %+v, want 2 models and manual refresh enabled", upResp.Msg.GetUpstreams())
	}
	if infos := svc.ListSeededModels(ctx); len(infos) != 2 {
		t.Fatalf("ListSeededModels = %+v, want 2 cached models", infos)
	}
	if _, ok := catalog.SeededPublished()["host-a"]; !ok {
		t.Fatalf("catalog reseed missing host-a, got %v", keysOf(catalog.SeededPublished()))
	}
	if len(fake.snapshot()) != 1 {
		t.Fatalf("read faces called the plugin again: %+v", fake.snapshot())
	}
	plat, _, err := st.GetPlatformFull(ctx, "host-plat")
	if err != nil || plat.Models != emptyModelsJSON() {
		t.Fatalf("plugin refresh wrote platform.models = %q err=%v", plat.Models, err)
	}

	// Manual refresh goes through one shared forced round: exactly one hook call
	resp, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "host-plat"}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("manual refresh = %+v err=%v", resp, err)
	}
	if calls := fake.snapshot(); len(calls) != 2 || calls[1].hook != "catalogRefresh" || !calls[1].force {
		t.Fatalf("manual refresh calls = %+v, want one more catalogRefresh", calls)
	}
}

func TestHostCatalogConcurrentReadsAndRefreshesNeverDrop(t *testing.T) {
	svc, _, fake, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{Kind: "hostkind"}, "host-acct")
	fake.mu.Lock()
	fake.delay = 2 * time.Millisecond
	fake.mu.Unlock()
	ctx := context.Background()
	// Prime the host cache first; the assertion is that concurrent refreshes
	// never make an already-published catalogue disappear
	svc.RefreshStaleCatalogs(ctx)

	var wg sync.WaitGroup
	stop := make(chan struct{})
	timer := time.AfterFunc(120*time.Millisecond, func() { close(stop) })
	defer timer.Stop()
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				switch i % 4 {
				case 0:
					resp, err := svc.ListModels(ctx, connect.NewRequest(&adminv1.ListModelsRequest{UpstreamId: "host-plat"}))
					if err != nil {
						t.Errorf("ListModels: %v", err)
						return
					}
					if got := len(resp.Msg.GetModels()); got != 2 {
						t.Errorf("ListModels dropped to %d models during concurrent refresh", got)
						return
					}
				case 1:
					resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
					if err != nil {
						t.Errorf("ListUpstreams: %v", err)
						return
					}
					for _, up := range resp.Msg.GetUpstreams() {
						if up.GetId() == "host-plat" && up.GetModelCount() != 2 {
							t.Errorf("ListUpstreams modelCount dropped to %d", up.GetModelCount())
							return
						}
					}
				case 2:
					svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "host-plat"}))
				case 3:
					svc.RefreshStaleCatalogs(ctx)
					svc.HealthAccountSnapshot(ctx, "hostkind", "host-acct")
				}
			}
		}(i)
	}
	wg.Wait()
	for _, c := range fake.snapshot() {
		if c.hook != "catalogRefresh" {
			t.Fatalf("unexpected hook call during concurrency: %+v", c)
		}
	}
}

func TestHostCatalogManifestIntervalOverride(t *testing.T) {
	svc, st, fake, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{
		Kind: "hostkind", ModelRefreshIntervalMs: 60,
	}, "host-acct")
	ctx := context.Background()
	row, found, err := st.GetPlatformFull(ctx, "host-plat")
	if err != nil || !found {
		t.Fatalf("platform row: found=%v err=%v", found, err)
	}
	if got := svc.catalogTTLOf(row); got != 60*time.Millisecond {
		t.Fatalf("catalogTTLOf = %v, want 60ms", got)
	}
	svc.RefreshStaleCatalogs(ctx)
	if got := len(fake.snapshot()); got != 1 {
		t.Fatalf("first sweep calls = %d, want 1", got)
	}
	svc.RefreshStaleCatalogs(ctx)
	if got := len(fake.snapshot()); got != 1 {
		t.Fatalf("second sweep within custom TTL called hook %d times, want 1", got)
	}
	time.Sleep(70 * time.Millisecond)
	svc.RefreshStaleCatalogs(ctx)
	if got := len(fake.snapshot()); got != 2 {
		t.Fatalf("sweep after custom TTL calls = %d, want 2", got)
	}
}

func TestHostCatalogManualRefreshDisabled(t *testing.T) {
	svc, _, fake, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{
		Kind: "hostkind", ManualModelRefreshDisabled: true,
	}, "host-acct")
	ctx := context.Background()

	resp, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "host-plat"}))
	if err != nil || resp.Msg.GetOk() || !strings.Contains(resp.Msg.GetMessage(), "禁止手动刷新") {
		t.Fatalf("manual disabled refresh = %+v err=%v", resp, err)
	}
	if got := len(fake.snapshot()); got != 0 {
		t.Fatalf("manual disabled refresh called hook %d times, want 0", got)
	}
	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil || !upResp.Msg.GetUpstreams()[0].GetManualRefreshDisabled() {
		t.Fatalf("manual_refresh_disabled not set on upstream: %+v err=%v", upResp, err)
	}
	// Automatic refresh is still allowed; only the manual face is gated
	svc.RefreshStaleCatalogs(ctx)
	if got := len(fake.snapshot()); got != 1 {
		t.Fatalf("automatic refresh under manual disabled = %d calls, want 1", got)
	}
}

func TestHostCatalogPluginSingleflightBackoffAndCacheRetention(t *testing.T) {
	svc, st, fake, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{Kind: "hostkind"}, "host-acct")
	ctx := context.Background()
	row, found, err := st.GetPlatformFull(ctx, "host-plat")
	if err != nil || !found {
		t.Fatalf("platform row: found=%v err=%v", found, err)
	}

	var enter atomic.Int32
	release := make(chan struct{})
	var mode atomic.Int32 // 0 = block once, 1 = fail, 2 = succeed
	fake.mu.Lock()
	fake.reply = func(string) (json.RawMessage, error) {
		switch mode.Load() {
		case 0:
			if enter.Add(1) == 1 {
				<-release
			}
			return json.RawMessage(hostCatalogReply), nil
		case 1:
			return nil, fmt.Errorf("upstream catalog unavailable")
		default:
			return json.RawMessage(hostCatalogReply), nil
		}
	}
	fake.mu.Unlock()

	// Single flight: concurrent forced pulls run one hook round
	leader := make(chan catalogOutcome, 1)
	go func() { leader <- svc.pullPlatformCatalog(ctx, st, row, true) }()
	deadline := time.After(3 * time.Second)
	for enter.Load() == 0 {
		select {
		case <-deadline:
			t.Fatal("plugin catalogRefresh never entered")
		case <-time.After(time.Millisecond):
		}
	}
	joiner := make(chan catalogOutcome, 1)
	go func() { joiner <- svc.pullPlatformCatalog(ctx, st, row, true) }()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if out := <-leader; !out.ok {
		t.Fatalf("leader round = %+v, want ok", out)
	}
	if out := <-joiner; out.ok || out.message != catalogNotAskedAgain {
		t.Fatalf("joiner round = %+v, want not asked again", out)
	}
	if got := len(fake.snapshot()); got != 1 {
		t.Fatalf("single flight ran %d hook calls, want 1", got)
	}

	// Failure backoff: a failing automatic round blocks further automatic
	// rounds until the backoff expires; force pierces it and retains the old
	// cache when force itself fails
	mode.Store(1)
	svc.RefreshStaleCatalogs(ctx)
	before := len(fake.snapshot())
	svc.RefreshStaleCatalogs(ctx)
	if got := len(fake.snapshot()); got != before {
		t.Fatalf("backoff window called hook again: %d -> %d", before, got)
	}
	bad, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "host-plat"}))
	if err != nil || bad.Msg.GetOk() {
		t.Fatalf("forced failing refresh = %+v err=%v", bad, err)
	}
	if entry, ok := svc.hostCatalogOf("host-plat"); !ok || len(entry.models) != 2 {
		t.Fatalf("failed refresh dropped previous host cache: %+v ok=%v", entry, ok)
	}
	mode.Store(2)
	good, err := svc.RefreshPlatformModels(ctx, connect.NewRequest(&adminv1.RefreshPlatformModelsRequest{PlatformId: "host-plat"}))
	if err != nil || !good.Msg.GetOk() {
		t.Fatalf("forced succeeding refresh = %+v err=%v", good, err)
	}
}

func TestHostCatalogSweeperFirstRoundRefreshesEmptyCache(t *testing.T) {
	svc, _, fake, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{Kind: "hostkind"}, "host-acct")
	ctx, cancel := context.WithCancel(context.Background())
	stop := StartCatalogSweeper(ctx, svc, 50*time.Millisecond)
	deadline := time.Now().Add(3 * time.Second)
	for len(fake.snapshot()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	stop()
	if calls := fake.snapshot(); len(calls) == 0 || calls[0].hook != "catalogRefresh" {
		t.Fatalf("sweeper first round calls = %+v, want catalogRefresh on empty cache", calls)
	}
}

func TestHostCatalogModelOfInjectionFacts(t *testing.T) {
	svc, _, _, _ := newHostCatalogFixture(t, pluginrt.PlatformEntry{Kind: "hostkind"}, "host-acct")
	ctx := context.Background()
	svc.RefreshStaleCatalogs(ctx)

	raw, maxOutput := svc.HostCatalogModelOf(ctx, "host-plugin", "host-acct", "host-a")
	if len(raw) == 0 || maxOutput == nil || *maxOutput != 65536 {
		t.Fatalf("HostCatalogModelOf(host-a) = %s / %v, want full model and maxOutput 65536", raw, maxOutput)
	}
	var m struct {
		ID              string   `json:"id"`
		DisplayName     string   `json:"displayName"`
		ContextWindow   int64    `json:"contextWindow"`
		MaxOutputTokens int64    `json:"maxOutputTokens"`
		Reasoning       bool     `json:"reasoning"`
		ToolCall        bool     `json:"toolCall"`
		Credits         float64  `json:"credits"`
		ModalitiesIn    []string `json:"modalitiesInput"`
		ModalitiesOut   []string `json:"modalitiesOutput"`
		Billing         struct {
			Mode    string   `json:"mode"`
			Credits *float64 `json:"credits"`
		} `json:"billing"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal catalogModel: %v", err)
	}
	if m.ID != "host-a" || m.DisplayName != "Host A" || m.ContextWindow != 200000 ||
		m.MaxOutputTokens != 65536 || !m.Reasoning || !m.ToolCall || m.Credits != 1.5 ||
		m.Billing.Mode != "multiplier" || len(m.ModalitiesIn) != 2 || len(m.ModalitiesOut) != 1 {
		t.Fatalf("injected catalogModel = %+v, want full CatalogModel shape", m)
	}
	if raw, maxOutput := svc.HostCatalogModelOf(ctx, "host-plugin", "host-acct", "no-such-model"); len(raw) != 0 || maxOutput != nil {
		t.Fatalf("unknown model injection = %s / %v, want nil", raw, maxOutput)
	}
}
