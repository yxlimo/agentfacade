package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// newClockGateway mirrors newAggregateGateway but lets the test move the
// catalog clock so schedule windows can be hit deterministically.
func newClockGateway(t *testing.T, st *store.Store, base string, now func() time.Time) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st, Now: now}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func schedPost(t *testing.T, gwURL, model string) (int, []byte) {
	t.Helper()
	status, _, body := doReq(t, http.MethodPost, gwURL+"/v1/chat/completions",
		`{"model":"`+model+`","messages":[{"role":"user","content":"hi"}]}`, nil)
	return status, body
}

// TestScheduleModelRoutesByWeekdayWindow: a weekday 09-18 rule sends weekday
// traffic to the day platform and everything else to the fallback platform.
func TestScheduleModelRoutesByWeekdayWindow(t *testing.T) {
	upDay := aggChatFake(t, "day-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-day", upDay.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1, 2, 3, 4, 5}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local) // Monday
	gw := newClockGateway(t, st, upDay.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "day-ok") {
		t.Fatalf("monday 10:00 = %d (%s), want 200 day-ok", status, body)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("night upstream got %d requests inside the window, want 0", n)
	}

	// The schedule model is published from its rule targets (its stored
	// target list is empty), so it must appear in the model catalog.
	status, _, body = doReq(t, http.MethodGet, gw.URL+"/v1/models", "", nil)
	if status != http.StatusOK || !strings.Contains(string(body), `"id":"day-night"`) {
		t.Fatalf("GET /v1/models = %d (%s), want day-night listed", status, body)
	}

	now = time.Date(2026, 12, 21, 19, 0, 0, 0, time.Local) // Monday evening
	status, body = schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("monday 19:00 = %d (%s), want 200 night-ok (fallback)", status, body)
	}

	now = time.Date(2026, 12, 26, 10, 0, 0, 0, time.Local) // Saturday
	dayBefore := len(upDay.Requests())
	status, body = schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("saturday 10:00 = %d (%s), want 200 night-ok (fallback)", status, body)
	}
	if len(upDay.Requests()) != dayBefore {
		t.Fatal("day upstream got a request on Saturday, want fallback only")
	}
	if got := upNight.Requests()[len(upNight.Requests())-1].Body; !strings.Contains(got, `"model":"up-night"`) {
		t.Fatalf("fallback upstream body = %s, want rewritten up-night", got)
	}
}

// TestScheduleOvernightRuleSpillsToNextDay: a Friday 22:00-02:00 rule still
// owns Saturday 01:00, and releases at 02:00 sharp.
func TestScheduleOvernightRuleSpillsToNextDay(t *testing.T) {
	upDay := aggChatFake(t, "day-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-day", upDay.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "owl", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{5}, Start: "22:00", End: "02:00",
				Target: store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 25, 23, 0, 0, 0, time.Local) // Friday
	gw := newClockGateway(t, st, upDay.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "owl")
	if status != http.StatusOK || !strings.Contains(string(body), "day-ok") {
		t.Fatalf("friday 23:00 = %d (%s), want day-ok", status, body)
	}
	now = time.Date(2026, 12, 26, 1, 0, 0, 0, time.Local) // Saturday spill
	status, body = schedPost(t, gw.URL, "owl")
	if status != http.StatusOK || !strings.Contains(string(body), "day-ok") {
		t.Fatalf("saturday 01:00 spill = %d (%s), want day-ok", status, body)
	}
	now = time.Date(2026, 12, 26, 2, 0, 0, 0, time.Local) // window closed
	status, body = schedPost(t, gw.URL, "owl")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("saturday 02:00 = %d (%s), want night-ok fallback", status, body)
	}
}

// TestNestedModelRoutesThroughChildStrategy: the parent contributes only the
// child candidate; the child's own fallback order decides the platform, so
// disabling the child's first platform account moves traffic to its second.
func TestNestedModelRoutesThroughChildStrategy(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	upB := aggChatFake(t, "b-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-b", upB.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-pool", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-a", Weight: 10, Enabled: true},
			{Group: "plat-b", UpstreamModel: "up-b", Weight: 5, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "parent-alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{TargetModel: "child-pool", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, body := schedPost(t, gw.URL, "parent-alias")
	if status != http.StatusOK || !strings.Contains(string(body), "a-ok") {
		t.Fatalf("nested first pick = %d (%s), want 200 a-ok (child fallback head)", status, body)
	}
	if got := upA.Requests()[0].Body; !strings.Contains(got, `"model":"up-a"`) || strings.Contains(got, "parent-alias") {
		t.Fatalf("upstream body = %s, want rewritten leaf up-a without the parent alias", got)
	}

	// Disable plat-a's only account: the child fallback must degrade to plat-b.
	ctx := context.Background()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "plat-a-acct", Platform: "plat-a", Enabled: false, Weight: 10,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("disable provider: %v", err)
	}
	status, body = schedPost(t, gw.URL, "parent-alias")
	if status != http.StatusOK || !strings.Contains(string(body), "b-ok") {
		t.Fatalf("nested after plat-a down = %d (%s), want 200 b-ok (child fallback next)", status, body)
	}
	if n := len(upA.Requests()); n != 1 {
		t.Fatalf("plat-a upstream got %d requests, want still 1 (no account left)", n)
	}
}

// TestScheduleRuleTargetMayBeNestedModel: a schedule rule whose target names
// another published model routes through that model's own strategy.
func TestScheduleRuleTargetMayBeNestedModel(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-pool", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-a", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-pool", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local) // Monday
	gw := newClockGateway(t, st, upA.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "a-ok") {
		t.Fatalf("monday rule-to-nested = %d (%s), want 200 a-ok via child-pool", status, body)
	}
	now = time.Date(2026, 12, 21, 20, 0, 0, 0, time.Local)
	status, body = schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("monday evening = %d (%s), want night-ok fallback", status, body)
	}
}

// TestNestedCycleStoredDataFailsLoudly: rows written behind the admin face's
// back (a cycle) must surface a classified cycle error at resolve time, never
// a hang or a silent upstream hit.
func TestNestedCycleStoredDataFailsLoudly(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "cycle-a", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{TargetModel: "cycle-b", Weight: 10, Enabled: true}},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "cycle-b", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{TargetModel: "cycle-a", Weight: 10, Enabled: true}},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, body := schedPost(t, gw.URL, "cycle-a")
	if status != http.StatusInternalServerError {
		t.Fatalf("cyclic nested model = %d (%s), want 500 cycle error", status, body)
	}
	if !strings.Contains(string(body), "nested model cycle detected") {
		t.Fatalf("cycle error body = %s, want a cycle diagnosis", body)
	}
	if n := len(upA.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests for a cyclic model, want 0", n)
	}
}
