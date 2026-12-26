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

// TestScheduleDisabledRuleTargetFallsBack pins B1 for a direct target: a
// matching rule whose target is disabled must not dead-end the model, the
// request falls through to the schedule fallback instead.
func TestScheduleDisabledRuleTargetFallsBack(t *testing.T) {
	upDay := aggChatFake(t, "day-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-day", upDay.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1, 2, 3, 4, 5}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: false}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upDay.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("disabled rule target = %d (%s), want 200 night-ok (fallback)", status, body)
	}
	if n := len(upDay.Requests()); n != 0 {
		t.Fatalf("disabled day upstream got %d requests, want 0", n)
	}
}

// TestScheduleDisabledNestedChildFallsToNextRule pins B1 for a nested
// target: the rule points at a disabled child model, so selection must
// continue to the next matching rule instead of failing on the child.
func TestScheduleDisabledNestedChildFallsToNextRule(t *testing.T) {
	upDay := aggChatFake(t, "day-ok")
	upChild := aggChatFake(t, "child-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-day", upDay.URL(), 10)
	seedAggPlatform(t, st, "plat-child", upChild.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-child", UpstreamModel: "up-child", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-off", Weight: 10, Enabled: true}},
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upDay.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "day-ok") {
		t.Fatalf("disabled nested rule target = %d (%s), want 200 day-ok (next matching rule)", status, body)
	}
	if n := len(upChild.Requests()); n != 0 {
		t.Fatalf("disabled child upstream got %d requests, want 0", n)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("fallback upstream got %d requests, want 0 (second rule carried)", n)
	}
}

// TestScheduleAllTargetsUnavailableKeepsDiagnosis pins the B1 tail: when
// every matching rule and the fallback are unavailable, the existing
// nested-unavailable diagnosis surfaces instead of a silent 404.
func TestScheduleAllTargetsUnavailableKeepsDiagnosis(t *testing.T) {
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-off", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{TargetModel: "child-off", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upNight.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusBadRequest {
		t.Fatalf("all-unavailable schedule = %d (%s), want 400 nested-unavailable diagnosis", status, body)
	}
	if !strings.Contains(string(body), "child-off") {
		t.Fatalf("all-unavailable body = %s, want the disabled child named", body)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("upstream got %d requests, want 0", n)
	}
}

// TestParentOfDisabledChildIsNotPublished pins B2 through the real
// /v1/models listing plus the route: a parent whose only nested child is
// disabled must neither be listed nor routed to the child's platform.
func TestParentOfDisabledChildIsNotPublished(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-a", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "parent-alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{TargetModel: "child-off", Weight: 10, Enabled: true},
		},
	})
	gw := newAggregateGateway(t, st, upA.URL())

	status, body := schedPost(t, gw.URL, "parent-alias")
	if status == http.StatusOK {
		t.Fatalf("parent of disabled child routed = %d (%s), want failure without upstream hit", status, body)
	}
	if n := len(upA.Requests()); n != 0 {
		t.Fatalf("disabled child upstream got %d requests, want 0", n)
	}
	status, _, body = doReq(t, http.MethodGet, gw.URL+"/v1/models", "", nil)
	// An empty catalogue answers 404, so the pin is absence from the
	// body rather than one fixed status
	if strings.Contains(string(body), "parent-alias") {
		t.Fatalf("GET /v1/models lists a parent whose only child is disabled: %s", body)
	}
	if strings.Contains(string(body), "child-off") {
		t.Fatalf("GET /v1/models lists the disabled child itself: %s", body)
	}
}

// TestNestedPreLeafFailureWritesNoStaticUsage pins S8: a nested target
// that fails before any leaf platform is reached must not leave a static
// usage_event row behind.
func TestNestedPreLeafFailureWritesNoStaticUsage(t *testing.T) {
	upA := aggChatFake(t, "a-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", upA.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "up-a", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "parent-alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{TargetModel: "child-off", Weight: 10, Enabled: true},
		},
	})
	rec := &captureUsage{}
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: upA.URL(), Dialect: dialect.DialectChat}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
		Usage:           rec,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	status, body := schedPost(t, gw.URL, "parent-alias")
	if status == http.StatusOK {
		t.Fatalf("parent of disabled child routed = %d (%s), want failure", status, body)
	}
	rec.mu.Lock()
	defer rec.mu.Unlock()
	for _, row := range rec.rows {
		if strings.HasPrefix(row.ProviderID, "static") {
			t.Fatalf("pre-leaf nested failure left a static usage row: %+v", row)
		}
	}
	if len(rec.rows) != 0 {
		t.Fatalf("pre-leaf nested failure left usage rows %+v, want none (no leaf was reached)", rec.rows)
	}
	if len(rec.aggs) != 0 {
		t.Fatalf("pre-leaf nested failure left aggregate usage %+v, want none", rec.aggs)
	}
}

// TestScheduleNestedChildAllLeavesDisabledFallsToNextRule pins R1: the
// first matching rule points at an enabled child whose every leaf target
// is disabled, so selection must continue to the next matching rule
// instead of dead-ending inside the child expansion.
func TestScheduleNestedChildAllLeavesDisabledFallsToNextRule(t *testing.T) {
	upChild := aggChatFake(t, "child-ok")
	upDay := aggChatFake(t, "day-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-child", upChild.URL(), 10)
	seedAggPlatform(t, st, "plat-day", upDay.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-dead", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-child", UpstreamModel: "up-child", Weight: 10, Enabled: false},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-dead", Weight: 10, Enabled: true}},
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upDay.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "day-ok") {
		t.Fatalf("dead-leaf child first rule = %d (%s), want 200 day-ok (second matching rule)", status, body)
	}
	if n := len(upChild.Requests()); n != 0 {
		t.Fatalf("dead child upstream got %d requests, want 0", n)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("fallback upstream got %d requests, want 0 (second rule carried)", n)
	}
}

// TestScheduleNestedScheduleChildAllUnavailableFallsToFallback pins R1 for
// a schedule child: its matching rule and fallback are both disabled
// leaves, so the parent schedule must fall through to its own fallback.
func TestScheduleNestedScheduleChildAllUnavailableFallsToFallback(t *testing.T) {
	upChild := aggChatFake(t, "child-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-child", upChild.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	// Both the matching rule leaf and the fallback leaf of the child
	// schedule are disabled, so no child candidate can carry traffic
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-sched", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{Group: "plat-child", UpstreamModel: "up-child", Weight: 10, Enabled: false}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-child", UpstreamModel: "up-child", Weight: 10, Enabled: false},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-sched", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upNight.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "night-ok") {
		t.Fatalf("dead schedule child first rule = %d (%s), want 200 night-ok (parent fallback)", status, body)
	}
	if n := len(upChild.Requests()); n != 0 {
		t.Fatalf("dead schedule child upstream got %d requests, want 0", n)
	}
}

// TestScheduleNestedChildWithOneLiveLeafIsChosen pins the positive side
// of R1: a child whose first leaf is disabled but a later leaf is enabled
// still carries the parent rule, so reachability is existential not
// first-leaf-wins.
func TestScheduleNestedChildWithOneLiveLeafIsChosen(t *testing.T) {
	upChild := aggChatFake(t, "child-ok")
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-child", upChild.URL(), 10)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-mixed", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: false},
			{Group: "plat-child", UpstreamModel: "up-child", Weight: 5, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-mixed", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upChild.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusOK || !strings.Contains(string(body), "child-ok") {
		t.Fatalf("child with one live leaf = %d (%s), want 200 child-ok", status, body)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("fallback upstream got %d requests, want 0 (child carried)", n)
	}
}

// TestScheduleDisabledFallbackDoesNotSwallowRuleDiagnosis pins R2: when
// every candidate is unavailable and the fallback target itself is a
// disabled direct target, the diagnosis must come from the last matching
// rule (a nested disabled child keeps its name), not from the disabled
// fallback which expands to nothing.
func TestScheduleDisabledFallbackDoesNotSwallowRuleDiagnosis(t *testing.T) {
	upNight := aggChatFake(t, "night-ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-night", upNight.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true},
		},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "day-night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []store.AggregateScheduleRuleRow{
			{Weekdays: []int{1}, Start: "09:00", End: "18:00",
				Target: store.AggregateTargetRow{TargetModel: "child-off", Weight: 10, Enabled: true}},
		},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: false},
	})
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	gw := newClockGateway(t, st, upNight.URL(), func() time.Time { return now })

	status, body := schedPost(t, gw.URL, "day-night")
	if status != http.StatusBadRequest {
		t.Fatalf("disabled fallback schedule = %d (%s), want 400 nested-unavailable diagnosis", status, body)
	}
	if !strings.Contains(string(body), "child-off") {
		t.Fatalf("body = %s, want the matching rule's disabled child named", body)
	}
	if n := len(upNight.Requests()); n != 0 {
		t.Fatalf("night upstream got %d requests, want 0", n)
	}
}
