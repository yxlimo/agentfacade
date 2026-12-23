package admin

// quota_concurrency_test.go — 额度探测并发面（errgroup + SetLimit 改写后）：
// 上限仍是 quotaProbeConcurrency（不会把整轮串行，也不超过上限），每个
// 账号都真的被探到一次。

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/store"
)

// probePoolProbe is a pluginCaller double that records probe overlap; the
// lister half is fakeQuotaPlugins (one matched quota plugin, HasHook true).
type probePoolProbe struct {
	fakeQuotaPlugins
	mu     sync.Mutex
	active int
	max    int
	probes int
	hold   time.Duration
}

func (p *probePoolProbe) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	p.mu.Lock()
	p.active++
	p.probes++
	if p.active > p.max {
		p.max = p.active
	}
	p.mu.Unlock()

	time.Sleep(p.hold)

	p.mu.Lock()
	p.active--
	p.mu.Unlock()
	return json.RawMessage(`{"state":"ok","message":"ok","views":[],"recoverAt":null}`), nil
}

func (p *probePoolProbe) stats() (probes, maxConcurrent int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.probes, p.max
}

func TestQuotaProbeConcurrencyIsBounded(t *testing.T) {
	const accounts = quotaProbeConcurrency + 6
	probe := &probePoolProbe{hold: 20 * time.Millisecond}
	now := time.Now()
	platform := store.PlatformRow{
		RouteAddress: "testquota", Label: "测试平台", BaseURL: "https://testquota.example/v1",
		Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}
	rows := make([]store.ProviderRow, 0, accounts)
	for i := 0; i < accounts; i++ {
		rows = append(rows, store.ProviderRow{
			ID: fmt.Sprintf("acct-%02d", i), Platform: "testquota", Alias: "a", Enabled: true, Weight: 1,
		})
	}

	svc := &service{}
	_, scopeRows := svc.refreshQuotaRows(context.Background(), probe,
		probe, rows, map[string]store.PlatformRow{"testquota": platform})

	if len(scopeRows) != accounts {
		t.Fatalf("scopeRows = %d, want %d", len(scopeRows), accounts)
	}
	probes, maxConcurrent := probe.stats()
	if probes != accounts {
		t.Fatalf("每个账号都该被探一次：probes=%d want %d", probes, accounts)
	}
	if maxConcurrent > quotaProbeConcurrency {
		t.Fatalf("并发 %d 超过上限 %d", maxConcurrent, quotaProbeConcurrency)
	}
	if maxConcurrent < 2 {
		t.Fatalf("整轮被串行化了：maxConcurrent=%d（上限 %d 应有并行）", maxConcurrent, quotaProbeConcurrency)
	}
}

func TestQuotaProbePanicIsContainedPerAccount(t *testing.T) {
	// 一个账号的探测 panic 只跳过该账号，整轮不 panic、其余账号照常落。
	probe := &panicOnAccountProbe{panicID: "acct-bad"}
	now := time.Now()
	platform := store.PlatformRow{
		RouteAddress: "testquota", Label: "测试平台", BaseURL: "https://testquota.example/v1",
		Kind: "openai", CreatedAt: now, UpdatedAt: now,
	}
	rows := []store.ProviderRow{
		{ID: "acct-bad", Platform: "testquota", Enabled: true, Weight: 1},
		{ID: "acct-good", Platform: "testquota", Enabled: true, Weight: 1},
	}
	svc := &service{}
	partial, scopeRows := svc.refreshQuotaRows(context.Background(), probe,
		probe, rows, map[string]store.PlatformRow{"testquota": platform})
	if len(scopeRows) != 2 {
		t.Fatalf("scopeRows = %d, want 2", len(scopeRows))
	}
	partial.mu.Lock()
	badMissed := partial.missed["acct-bad"]
	partial.mu.Unlock()
	if !badMissed {
		t.Fatal("panic 的账号应被记 missed（快照缺该行 + 清旧 cache）")
	}
	if probe.goodCalls != 1 {
		t.Fatalf("panic 不该拖垮整轮：acct-good 探测次数 = %d, want 1", probe.goodCalls)
	}
}

// panicOnAccountProbe throws for panicID and answers ok for everyone else.
type panicOnAccountProbe struct {
	fakeQuotaPlugins
	panicID   string
	goodCalls int
}

func (p *panicOnAccountProbe) CallForAccount(
	ctx context.Context, pluginID, accountID, hook string, args any,
) (json.RawMessage, error) {
	if accountID == p.panicID {
		panic("probe exploded")
	}
	p.goodCalls++
	return json.RawMessage(`{"state":"ok","message":"ok","views":[],"recoverAt":null}`), nil
}
