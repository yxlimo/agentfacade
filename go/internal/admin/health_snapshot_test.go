package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// snapTestPlugins is a deterministic quotaProbe plugin: respond produces the
// JSON answer per account, starts/release let a test hold a round in flight.
type snapTestPlugins struct {
	mu      sync.Mutex
	id      string
	bases   []string
	respond func(accountID string) (string, error)
	starts  chan string
	release chan struct{}
	calls   int
}

func (f *snapTestPlugins) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		Manifest: pluginrt.Manifest{
			ID:    f.id,
			Quota: &pluginrt.QuotaManifest{ID: f.id, BaseURLs: f.bases},
		},
		State: pluginrt.StateActive,
	}}
}
func (f *snapTestPlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	return []pluginrt.Capability{pluginrt.CapQuota}
}
func (f *snapTestPlugins) PluginStateOf(id string) (pluginrt.State, bool) {
	return pluginrt.StateActive, id == f.id
}
func (f *snapTestPlugins) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	return nil
}
func (f *snapTestPlugins) HasHook(pluginID, hook string) bool {
	return pluginID == f.id && hook == "quotaProbe"
}
func (f *snapTestPlugins) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	f.mu.Lock()
	f.calls++
	respond := f.respond
	starts := f.starts
	release := f.release
	f.mu.Unlock()
	if starts != nil {
		select {
		case starts <- accountID:
		default:
		}
	}
	if release != nil {
		<-release
	}
	if respond == nil {
		return json.RawMessage(`{"state":"ok","message":"ok","views":[]}`), nil
	}
	raw, err := respond(accountID)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(raw), nil
}

func (f *snapTestPlugins) setRespond(fn func(accountID string) (string, error)) {
	f.mu.Lock()
	f.respond = fn
	f.mu.Unlock()
}

func (f *snapTestPlugins) setBlock(starts chan string, release chan struct{}) {
	f.mu.Lock()
	f.starts = starts
	f.release = release
	f.mu.Unlock()
}

func seedSnapPlatform(t *testing.T, st *store.Store, ctx context.Context, platID, kind, baseURL string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: baseURL, Kind: kind, Models: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platID, err)
	}
}

func addSnapAccount(t *testing.T, st *store.Store, ctx context.Context, accountID, platID string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platID, Alias: accountID, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func snapRowOf(t *testing.T, svc *service, ctx context.Context, kind, accountID string) map[string]any {
	t.Helper()
	raw, ok := svc.HealthAccountSnapshot(ctx, kind, accountID)
	if !ok {
		t.Fatalf("snapshot missing for %s/%s", kind, accountID)
	}
	row, ok := raw.(map[string]any)
	if !ok {
		t.Fatalf("snapshot %s/%s is %T, want object", kind, accountID, raw)
	}
	return row
}

func resetSnapFullGate(svc *service) {
	q := svc.quotaRefreshOf()
	q.mu.Lock()
	q.lastFull = time.Time{}
	q.mu.Unlock()
}

func waitSnapDone(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("refresh round did not finish")
	}
}

func TestHealthSnapshotFullRoundAtomicAndMissing(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "snap", "openai", "https://snap.example/v1")
	addSnapAccount(t, st, ctx, "a1", "snap")
	addSnapAccount(t, st, ctx, "a2", "snap")
	fake := &snapTestPlugins{id: "plug-snap", bases: []string{"https://snap.example/v1"}}
	svc := NewService(Server{Providers: st, Plugins: fake})

	if at0, refreshing0 := svc.HealthSnapshotMeta(ctx); at0 != 0 || refreshing0 {
		t.Fatalf("before any round meta = %d/%v, want 0/false", at0, refreshing0)
	}

	// Round 1 commits an initial complete snapshot.
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r1-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "r1-a1" {
		t.Fatalf("round1 a1 message = %v", got)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a2")["message"]; got != "r1-a2" {
		t.Fatalf("round1 a2 message = %v", got)
	}
	at1, refreshing := svc.HealthSnapshotMeta(ctx)
	if at1 == 0 || refreshing {
		t.Fatalf("after round1 meta = %d/%v, want nonzero/false", at1, refreshing)
	}
	// Snapshot timestamps have millisecond resolution; let the clock tick so
	// the next round cannot land in the same millisecond on fast hosts.
	time.Sleep(2 * time.Millisecond)

	// Round 2 held in flight: readers must still see the complete round 1
	// snapshot AND its old at, while meta reports refreshing=true.
	resetSnapFullGate(svc)
	starts := make(chan string, 4)
	release := make(chan struct{})
	fake.setBlock(starts, release)
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r2-%s","views":[]}`, id), nil
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.RefreshAllQuotas(ctx)
	}()
	select {
	case <-starts:
	case <-time.After(3 * time.Second):
		t.Fatal("round2 probe never started")
	}
	atMid, refreshingMid := svc.HealthSnapshotMeta(ctx)
	if !refreshingMid {
		t.Fatal("during full round refreshing = false, want true")
	}
	if atMid != at1 {
		t.Fatalf("during full round at = %d, want previous round at %d", atMid, at1)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "r1-a1" {
		t.Fatalf("during round2 a1 message = %v, want round1 value (no half-updated snapshot)", got)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a2")["message"]; got != "r1-a2" {
		t.Fatalf("during round2 a2 message = %v, want round1 value (no premature null)", got)
	}
	close(release)
	waitSnapDone(t, done)
	fake.setBlock(nil, nil)
	at2, refreshingAfter := svc.HealthSnapshotMeta(ctx)
	if refreshingAfter {
		t.Fatal("after full round refreshing = true, want false")
	}
	if at2 <= at1 {
		t.Fatalf("after round2 at = %d, want > %d", at2, at1)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "r2-a1" {
		t.Fatalf("round2 a1 message = %v", got)
	}

	// Round 3: a2 answers an unrecognized state (parseQuotaReply → nil ⇒ not
	// stored). A full round replaces the snapshot, so a2 is absent (null).
	resetSnapFullGate(svc)
	fake.setRespond(func(id string) (string, error) {
		if id == "a2" {
			return `{"state":"bogus","views":[]}`, nil
		}
		return fmt.Sprintf(`{"state":"ok","message":"r3-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "r3-a1" {
		t.Fatalf("round3 a1 message = %v", got)
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "openai", "a2"); ok {
		t.Fatal("a2 must be absent after full round that did not get a row for it")
	}
	at3, _ := svc.HealthSnapshotMeta(ctx)

	time.Sleep(2 * time.Millisecond)
	// Round 4: a1's probe panics. Only a1 is skipped (no snapshot row, stale
	// cache cleared); a2 still commits and the round clock advances.
	resetSnapFullGate(svc)
	fake.setRespond(func(id string) (string, error) {
		if id == "a1" {
			panic("probe boom")
		}
		return `{"state":"ok","message":"r4-a2","views":[]}`, nil
	})
	svc.RefreshAllQuotas(ctx)
	if _, ok := svc.HealthAccountSnapshot(ctx, "openai", "a1"); ok {
		t.Fatal("after a1 probe panic, a1 must be absent (skipped account)")
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a2")["message"]; got != "r4-a2" {
		t.Fatalf("after a1 probe panic, a2 message = %v, want r4-a2 (other accounts still commit)", got)
	}
	at4, _ := svc.HealthSnapshotMeta(ctx)
	if at4 <= at3 {
		t.Fatalf("after partial-panic round at = %d, want > %d", at4, at3)
	}
}

func TestHealthSnapshotPartialRefreshKeepsOtherRows(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "p1", "openai", "https://p1.example/v1")
	seedSnapPlatform(t, st, ctx, "p2", "openai", "https://p2.example/v1")
	addSnapAccount(t, st, ctx, "a1", "p1")
	addSnapAccount(t, st, ctx, "a1b", "p1")
	addSnapAccount(t, st, ctx, "a2", "p2")
	fake := &snapTestPlugins{
		id:    "plug-part",
		bases: []string{"https://p1.example/v1", "https://p2.example/v1"},
	}
	svc := NewService(Server{Providers: st, Plugins: fake})

	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"full-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)
	for _, id := range []string{"a1", "a1b", "a2"} {
		if got := snapRowOf(t, svc, ctx, "openai", id)["message"]; got != "full-"+id {
			t.Fatalf("initial %s message = %v", id, got)
		}
	}
	all, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("list providers: %v", err)
	}

	// Partial platform round (p1), held in flight: refreshing must stay false
	// (only full rounds flip it) and the visible snapshot stays old until the
	// round commits.
	starts := make(chan string, 4)
	release := make(chan struct{})
	fake.setBlock(starts, release)
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"part-%s","views":[]}`, id), nil
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.maybeRefreshQuotas(ctx, st, all, "p1", true)
	}()
	select {
	case <-starts:
	case <-time.After(3 * time.Second):
		t.Fatal("partial probe never started")
	}
	if _, refreshing := svc.HealthSnapshotMeta(ctx); refreshing {
		t.Fatal("during partial platform refresh refreshing = true, want false (TS healthRefreshing only full round)")
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "full-a1" {
		t.Fatalf("during partial round a1 message = %v, want old full-a1", got)
	}
	close(release)
	waitSnapDone(t, done)
	fake.setBlock(nil, nil)
	if _, refreshing := svc.HealthSnapshotMeta(ctx); refreshing {
		t.Fatal("after partial round refreshing = true, want false")
	}
	// p1 rows updated; p2 (out of scope) keeps its previous round row.
	for _, id := range []string{"a1", "a1b"} {
		if got := snapRowOf(t, svc, ctx, "openai", id)["message"]; got != "part-"+id {
			t.Fatalf("after partial p1 %s message = %v", id, got)
		}
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a2")["message"]; got != "full-a2" {
		t.Fatalf("after partial p1, out-of-scope a2 message = %v, want full-a2 retained", got)
	}

	// Scope narrowed to one account (a1b): the sibling account a1 in the same
	// platform is not probed this round and must keep its previous row until
	// the next full round.
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"acct-%s","views":[]}`, id), nil
	})
	svc.quotaRefreshOf().refreshQuotas(ctx, svc, st, all, "a1b", true)
	if got := snapRowOf(t, svc, ctx, "openai", "a1b")["message"]; got != "acct-a1b" {
		t.Fatalf("after account partial a1b message = %v", got)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "part-a1" {
		t.Fatalf("after account partial, unprobed sibling a1 = %v, want part-a1 retained", got)
	}
	if got := snapRowOf(t, svc, ctx, "openai", "a2")["message"]; got != "full-a2" {
		t.Fatalf("after account partial, other platform a2 = %v, want full-a2 retained", got)
	}
}

func TestLogoutAndDeleteClearHealthSnapshot(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "qoder", "qoder", "https://qoder.example/v1")
	addSnapAccount(t, st, ctx, "q1", "qoder")
	addSnapAccount(t, st, ctx, "q2", "qoder")
	addSnapAccount(t, st, ctx, "q3", "qoder")
	svc := NewService(Server{Providers: st})

	svc.putAccountSnapshot("qoder", "q1", &quotaProbeRow{State: "ok", Message: "s1"})
	svc.putAccountSnapshot("qoder", "q2", &quotaProbeRow{State: "ok", Message: "s2"})
	svc.putAccountSnapshot("qoder", "q3", &quotaProbeRow{State: "ok", Message: "s3"})
	svc.putPluginAccountSnapshot("plugq", "q1", &quotaProbeRow{State: "ok", Message: "p1"})

	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "q1"); !ok {
		t.Fatal("q1 snapshot not seeded")
	}
	if _, ok := svc.HealthPluginSnapshot(ctx, "plugq", "q1"); !ok {
		t.Fatal("q1 plugin-bucket snapshot not seeded")
	}

	if _, err := svc.LogoutAccount(ctx, connect.NewRequest(&adminv1.LogoutAccountRequest{AccountId: "q1"})); err != nil {
		t.Fatalf("LogoutAccount: %v", err)
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "q1"); ok {
		t.Fatal("q1 snapshot still present after logout")
	}
	if _, ok := svc.HealthPluginSnapshot(ctx, "plugq", "q1"); ok {
		t.Fatal("q1 plugin-bucket snapshot still present after logout")
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "q2"); !ok {
		t.Fatal("q2 snapshot must survive q1 logout")
	}

	if _, err := svc.DeleteAccount(ctx, connect.NewRequest(&adminv1.DeleteAccountRequest{Id: "q3"})); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "q3"); ok {
		t.Fatal("q3 snapshot still present after delete")
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "q2"); !ok {
		t.Fatal("q2 snapshot must survive q3 delete")
	}
}

func TestHealthSnapshotBucketsOpenVsVendor(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "openp", "openai", "https://bucket.example/v1")
	addSnapAccount(t, st, ctx, "oa1", "openp")
	seedSnapPlatform(t, st, ctx, "vendor", "qoder", "https://bucket.example/v1")
	addSnapAccount(t, st, ctx, "vq1", "vendor")
	fake := &snapTestPlugins{id: "plug-bucket", bases: []string{"https://bucket.example/v1"}}
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"probe-%s","views":[]}`, id), nil
	})
	svc := NewService(Server{Providers: st, Plugins: fake})
	svc.RefreshAllQuotas(ctx)

	// Open-platform row: plugins[pluginID][accountID] per TS.
	if _, ok := svc.HealthPluginSnapshot(ctx, "plug-bucket", "oa1"); !ok {
		t.Fatal("open-platform row must land in plugins[pluginID][accountID]")
	}
	if _, ok := svc.HealthAccountSnapshot(ctx, "openai", "oa1"); !ok {
		t.Fatal("HealthAccountSnapshot(openai, oa1) must resolve the plugin bucket row")
	}
	// Vendor-kind row: platforms[kind][accountID]; it must not leak into the
	// plugin bucket.
	if _, ok := svc.HealthAccountSnapshot(ctx, "qoder", "vq1"); !ok {
		t.Fatal("vendor-kind row must be readable from platforms[kind][accountID]")
	}
	if _, ok := svc.HealthPluginSnapshot(ctx, "plug-bucket", "vq1"); ok {
		t.Fatal("vendor-kind row must not be stored in the plugin bucket")
	}

	hs := svc.healthSnapshotOf()
	hs.mu.Lock()
	_, openInPlatforms := hs.platforms["openai"]["oa1"]
	_, vendorInPlatforms := hs.platforms["qoder"]["vq1"]
	_, openInPlugins := hs.plugins["plug-bucket"]["oa1"]
	_, vendorInPlugins := hs.plugins["plug-bucket"]["vq1"]
	hs.mu.Unlock()
	if openInPlatforms {
		t.Fatal("open-platform row leaked into platforms[openai]")
	}
	if !openInPlugins {
		t.Fatal("open-platform row missing from plugins[plug-bucket]")
	}
	if !vendorInPlatforms {
		t.Fatal("vendor-kind row missing from platforms[qoder]")
	}
	if vendorInPlugins {
		t.Fatal("vendor-kind row leaked into plugins[plug-bucket]")
	}
}
