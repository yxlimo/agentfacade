package admin

// derived_state_test.go — 复审修复回归：
//   ① LogoutAccount/DeleteAccount 清掉账号的持久派生缓存（quota:<id>、
//      login:<id>）且不误伤其他账号或平台级缓存；
//   ② 额度刷新整轮先提交快照再统一写 cache：单账号 panic 只跳过该账号，
//      其他账号快照与 cache 照常提交；整轮 panic 时旧快照与旧 cache 都在；
//      刷新进行中读者看到的仍是旧快照与旧 cache。

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func assertCacheAbsent(t *testing.T, st *store.Store, ctx context.Context, id string) {
	t.Helper()
	if _, found, err := st.GetCache(ctx, id); err != nil {
		t.Fatalf("GetCache(%s): %v", id, err)
	} else if found {
		t.Fatalf("cache row %s still present, want deleted", id)
	}
}

func assertQuotaMessage(t *testing.T, st *store.Store, ctx context.Context, accountID, want string) {
	t.Helper()
	probe := quotaProbeOf(ctx, st, accountID)
	if probe == nil {
		t.Fatalf("quota cache row for %s missing", accountID)
	}
	if probe.Message != want {
		t.Fatalf("quota cache row for %s message = %q, want %q", accountID, probe.Message, want)
	}
}

func TestLogoutDeleteClearDerivedCaches(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "qoder", "qoder", "https://qoder.example/v1")
	for _, id := range []string{"q1", "q2", "q3"} {
		addSnapAccount(t, st, ctx, id, "qoder")
	}
	for id, msg := range map[string]string{"q1": "old-q1", "q2": "old-q2", "q3": "old-q3"} {
		if err := st.SetCache(ctx, quotaCacheKey(id), fmt.Sprintf(`{"state":"ok","message":%q}`, msg)); err != nil {
			t.Fatalf("seed quota cache %s: %v", id, err)
		}
	}
	seedLogin := func(loginID, accountID string) {
		raw, err := json.Marshal(storedLogin{
			LoginID: loginID, AccountID: accountID, UpstreamID: "qoder", Status: "pending",
		})
		if err != nil {
			t.Fatalf("marshal login %s: %v", loginID, err)
		}
		if err := st.SetCache(ctx, loginCacheKey(loginID), string(raw)); err != nil {
			t.Fatalf("seed login cache %s: %v", loginID, err)
		}
	}
	seedLogin("l1", "q1")
	seedLogin("l2", "q2")
	seedLogin("l3", "q3")
	// Platform-scoped catalog cache is not account-derived and must survive.
	if err := st.SetCache(ctx, "catalog:qoder", `{"items":["m1"]}`); err != nil {
		t.Fatalf("seed platform cache: %v", err)
	}
	if err := st.UpsertSecret(ctx, sessionSecretID("q1"), "session", `{"accessToken":"t"}`); err != nil {
		t.Fatalf("seed q1 credential: %v", err)
	}
	svc := NewService(Server{Providers: st})

	if _, err := svc.LogoutAccount(ctx, connect.NewRequest(&adminv1.LogoutAccountRequest{AccountId: "q1"})); err != nil {
		t.Fatalf("LogoutAccount: %v", err)
	}
	assertCacheAbsent(t, st, ctx, quotaCacheKey("q1"))
	assertCacheAbsent(t, st, ctx, loginCacheKey("l1"))
	assertQuotaMessage(t, st, ctx, "q2", "old-q2")
	if _, found, _ := st.GetCache(ctx, loginCacheKey("l2")); !found {
		t.Fatal("q2 login cache row must survive q1 logout")
	}
	if _, found, _ := st.GetCache(ctx, "catalog:qoder"); !found {
		t.Fatal("platform-scoped catalog cache must survive account logout")
	}
	// Re-login under the same id writes a fresh session but must not read the
	// retired session's quota snapshot.
	if err := st.UpsertSecret(ctx, sessionSecretID("q1"), "session", `{"accessToken":"t2"}`); err != nil {
		t.Fatalf("re-seed q1 credential: %v", err)
	}
	if probe := quotaProbeOf(ctx, st, "q1"); probe != nil {
		t.Fatalf("re-login with the same id read retired quota cache: %+v", probe)
	}

	if _, err := svc.DeleteAccount(ctx, connect.NewRequest(&adminv1.DeleteAccountRequest{Id: "q3"})); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	assertCacheAbsent(t, st, ctx, quotaCacheKey("q3"))
	assertCacheAbsent(t, st, ctx, loginCacheKey("l3"))
	assertQuotaMessage(t, st, ctx, "q2", "old-q2")
	if _, found, _ := st.GetCache(ctx, loginCacheKey("l2")); !found {
		t.Fatal("q2 login cache row must survive q3 delete")
	}
}

func TestQuotaRefreshPerAccountPanicKeepsOthersCommit(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "snap", "openai", "https://snap.example/v1")
	addSnapAccount(t, st, ctx, "bad", "snap")
	addSnapAccount(t, st, ctx, "good", "snap")
	fake := &snapTestPlugins{id: "plug-panic", bases: []string{"https://snap.example/v1"}}
	svc := NewService(Server{Providers: st, Plugins: fake})

	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r1-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)
	at1, _ := svc.HealthSnapshotMeta(ctx)
	if probe := quotaProbeOf(ctx, st, "bad"); probe == nil || probe.Message != "r1-bad" {
		t.Fatalf("r1 bad cache = %+v, want r1-bad", probe)
	}

	// Snapshot timestamps have millisecond resolution; avoid same-ms flake.
	time.Sleep(2 * time.Millisecond)
	resetSnapFullGate(svc)
	fake.setRespond(func(id string) (string, error) {
		if id == "bad" {
			panic("probe boom")
		}
		return `{"state":"ok","message":"r2-good","views":[]}`, nil
	})
	svc.RefreshAllQuotas(ctx)

	if _, ok := svc.HealthAccountSnapshot(ctx, "openai", "bad"); ok {
		t.Fatal("panicking account must be skipped (no snapshot row)")
	}
	if got := snapRowOf(t, svc, ctx, "openai", "good")["message"]; got != "r2-good" {
		t.Fatalf("other account snapshot = %v, want r2-good", got)
	}
	if probe := quotaProbeOf(ctx, st, "bad"); probe != nil {
		t.Fatalf("panicking account cache must be cleared, got %+v", probe)
	}
	if probe := quotaProbeOf(ctx, st, "good"); probe == nil || probe.Message != "r2-good" {
		t.Fatalf("other account cache = %+v, want r2-good", probe)
	}
	at2, _ := svc.HealthSnapshotMeta(ctx)
	if at2 <= at1 {
		t.Fatalf("after partial-panic round at = %d, want > %d", at2, at1)
	}
}

// panicListPlatformsStore lets a test make the whole refresh round panic
// between ListProviders and the builder commit.
type panicListPlatformsStore struct {
	*store.Store
	panicList bool
}

func (p *panicListPlatformsStore) ListPlatforms(ctx context.Context) ([]store.PlatformRow, error) {
	if p.panicList {
		panic("platform list boom")
	}
	return p.Store.ListPlatforms(ctx)
}

func TestQuotaRefreshWholeRoundPanicKeepsSnapshotAndCache(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "snap", "openai", "https://snap.example/v1")
	addSnapAccount(t, st, ctx, "a1", "snap")
	wrap := &panicListPlatformsStore{Store: st}
	fake := &snapTestPlugins{id: "plug-round-panic", bases: []string{"https://snap.example/v1"}}
	svc := NewService(Server{Providers: wrap, Plugins: fake})

	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r1-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)
	at1, _ := svc.HealthSnapshotMeta(ctx)
	if probe := quotaProbeOf(ctx, st, "a1"); probe == nil || probe.Message != "r1-a1" {
		t.Fatalf("r1 cache = %+v, want r1-a1", probe)
	}

	resetSnapFullGate(svc)
	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r2-%s","views":[]}`, id), nil
	})
	wrap.panicList = true
	svc.RefreshAllQuotas(ctx)

	if got := snapRowOf(t, svc, ctx, "openai", "a1")["message"]; got != "r1-a1" {
		t.Fatalf("after whole-round panic snapshot = %v, want r1-a1", got)
	}
	if probe := quotaProbeOf(ctx, st, "a1"); probe == nil || probe.Message != "r1-a1" {
		t.Fatalf("after whole-round panic cache = %+v, want r1-a1 (no new cache written)", probe)
	}
	at2, refreshing := svc.HealthSnapshotMeta(ctx)
	if at2 != at1 {
		t.Fatalf("after whole-round panic at = %d, want unchanged %d", at2, at1)
	}
	if refreshing {
		t.Fatal("after panicked round refreshing = true, want false")
	}
}

func TestQuotaRefreshCacheWrittenOnlyAfterCommit(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedSnapPlatform(t, st, ctx, "snap", "openai", "https://snap.example/v1")
	addSnapAccount(t, st, ctx, "fast", "snap")
	addSnapAccount(t, st, ctx, "slow", "snap")
	fake := &snapTestPlugins{id: "plug-atomic", bases: []string{"https://snap.example/v1"}}
	svc := NewService(Server{Providers: st, Plugins: fake})

	fake.setRespond(func(id string) (string, error) {
		return fmt.Sprintf(`{"state":"ok","message":"r1-%s","views":[]}`, id), nil
	})
	svc.RefreshAllQuotas(ctx)

	resetSnapFullGate(svc)
	starts := make(chan string, 4)
	slowRelease := make(chan struct{})
	fake.setBlock(starts, nil)
	fake.setRespond(func(id string) (string, error) {
		if id == "slow" {
			<-slowRelease
		}
		return fmt.Sprintf(`{"state":"ok","message":"r2-%s","views":[]}`, id), nil
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		svc.RefreshAllQuotas(ctx)
	}()
	for i := 0; i < 2; i++ {
		select {
		case <-starts:
		case <-time.After(3 * time.Second):
			t.Fatal("round2 probe never started")
		}
	}
	// fast already answered while slow is still in flight: its new cache row
	// must not be written until the whole round commits its snapshot.
	time.Sleep(100 * time.Millisecond)
	if got := snapRowOf(t, svc, ctx, "openai", "fast")["message"]; got != "r1-fast" {
		t.Fatalf("in-flight snapshot fast = %v, want r1-fast", got)
	}
	if probe := quotaProbeOf(ctx, st, "fast"); probe == nil || probe.Message != "r1-fast" {
		t.Fatalf("in-flight cache fast = %+v, want r1-fast (cache must wait for snapshot commit)", probe)
	}
	close(slowRelease)
	waitSnapDone(t, done)
	for _, id := range []string{"fast", "slow"} {
		if got := snapRowOf(t, svc, ctx, "openai", id)["message"]; got != "r2-"+id {
			t.Fatalf("after commit %s snapshot = %v, want r2-%s", id, got, id)
		}
		if probe := quotaProbeOf(ctx, st, id); probe == nil || probe.Message != "r2-"+id {
			t.Fatalf("after commit %s cache = %+v, want r2-%s", id, probe, id)
		}
	}
}
