package pipeline

import (
	"testing"
	"time"

	"agentfacade/internal/store"
)

func schedResolver(models ...store.AggregateModelRow) *aggResolver {
	byID := map[string]store.AggregateModelRow{}
	for _, m := range models {
		byID[m.ID] = m
	}
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	return &aggResolver{
		c:          &Catalog{Now: func() time.Time { return now }},
		modelsByID: byID,
	}
}

// TestScheduleTargetAvailableRecursive pins R1 at the predicate: a nested
// schedule target is available only when the child model exists, is
// enabled, and has at least one config-reachable enabled leaf, recursing
// through nested and schedule children without looping on cycles.
func TestScheduleTargetAvailableRecursive(t *testing.T) {
	directOff := store.AggregateTargetRow{Group: "plat-a", UpstreamModel: "up-a", Enabled: false}
	directOn := store.AggregateTargetRow{Group: "plat-a", UpstreamModel: "up-a", Enabled: true}
	cases := []struct {
		name   string
		models []store.AggregateModelRow
		target store.AggregateTargetRow
		want   bool
	}{
		{
			name:   "direct enabled leaf",
			target: directOn,
			want:   true,
		},
		{
			name:   "direct disabled leaf",
			target: directOff,
			want:   false,
		},
		{
			name: "child all leaves disabled",
			models: []store.AggregateModelRow{
				{ID: "child", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{directOff}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   false,
		},
		{
			name: "child one live leaf behind disabled leaf",
			models: []store.AggregateModelRow{
				{ID: "child", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{directOff, directOn}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   true,
		},
		{
			name: "grandchild all leaves disabled",
			models: []store.AggregateModelRow{
				{ID: "grand", Enabled: true, Strategy: "single", Targets: []store.AggregateTargetRow{directOff}},
				{ID: "child", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{{TargetModel: "grand", Enabled: true}}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   false,
		},
		{
			name: "grandchild one live leaf",
			models: []store.AggregateModelRow{
				{ID: "grand", Enabled: true, Strategy: "single", Targets: []store.AggregateTargetRow{directOn}},
				{ID: "child", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{{TargetModel: "grand", Enabled: true}}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   true,
		},
		{
			name: "schedule child matching disabled fallback live",
			models: []store.AggregateModelRow{
				{ID: "child", Enabled: true, Strategy: "schedule",
					ScheduleRules:    []store.AggregateScheduleRuleRow{{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: directOff}},
					ScheduleFallback: &store.AggregateTargetRow{Group: "plat-b", UpstreamModel: "up-b", Enabled: true}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   true,
		},
		{
			name: "schedule child matching and fallback disabled",
			models: []store.AggregateModelRow{
				{ID: "child", Enabled: true, Strategy: "schedule",
					ScheduleRules:    []store.AggregateScheduleRuleRow{{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: directOff}},
					ScheduleFallback: &store.AggregateTargetRow{Group: "plat-b", UpstreamModel: "up-b", Enabled: false}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   false,
		},
		{
			name: "schedule child nested grandchild dead",
			models: []store.AggregateModelRow{
				{ID: "grand", Enabled: true, Strategy: "single", Targets: []store.AggregateTargetRow{directOff}},
				{ID: "child", Enabled: true, Strategy: "schedule",
					ScheduleRules: []store.AggregateScheduleRuleRow{{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: store.AggregateTargetRow{TargetModel: "grand", Enabled: true}}}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   false,
		},
		{
			name: "cycle child terminates unavailable",
			models: []store.AggregateModelRow{
				{ID: "a", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{{TargetModel: "b", Enabled: true}}},
				{ID: "b", Enabled: true, Strategy: "fallback", Targets: []store.AggregateTargetRow{{TargetModel: "a", Enabled: true}}},
			},
			target: store.AggregateTargetRow{TargetModel: "a", Enabled: true},
			want:   false,
		},
		{
			name: "disabled child model",
			models: []store.AggregateModelRow{
				{ID: "child", Enabled: false, Strategy: "single", Targets: []store.AggregateTargetRow{directOn}},
			},
			target: store.AggregateTargetRow{TargetModel: "child", Enabled: true},
			want:   false,
		},
		{
			name:   "missing child model",
			target: store.AggregateTargetRow{TargetModel: "ghost", Enabled: true},
			want:   false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := schedResolver(tc.models...)
			if got := r.scheduleTargetAvailable(tc.target); got != tc.want {
				t.Fatalf("scheduleTargetAvailable(%+v) = %v, want %v", tc.target, got, tc.want)
			}
		})
	}
}

// TestScheduleUnavailableDiagPicksCarrier pins R2: the diagnosis carrier
// must be a target that expands to a diagnosis, so a disabled direct
// fallback (or a disabled last matching rule) never swallows an enabled
// nested rule diagnosis, while an enabled fallback keeps priority.
func TestScheduleUnavailableDiagPicksCarrier(t *testing.T) {
	matching := func(target store.AggregateTargetRow) store.AggregateScheduleRuleRow {
		return store.AggregateScheduleRuleRow{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: target}
	}
	nestedOff := store.AggregateTargetRow{TargetModel: "child-off", Enabled: true}
	nestedOff2 := store.AggregateTargetRow{TargetModel: "child-off-2", Enabled: true}
	disabledDirect := store.AggregateTargetRow{Group: "plat-x", UpstreamModel: "up-x", Enabled: false}
	enabledDirect := store.AggregateTargetRow{Group: "plat-y", UpstreamModel: "up-y", Enabled: true}

	cases := []struct {
		name   string
		model  store.AggregateModelRow
		verify func(t *testing.T, diag store.AggregateTargetRow, found bool)
	}{
		{
			name: "disabled fallback falls back to matching nested rule",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleRules:    []store.AggregateScheduleRuleRow{matching(nestedOff)},
				ScheduleFallback: &store.AggregateTargetRow{Group: "plat-x", UpstreamModel: "up-x", Enabled: false}},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if !found || diag.TargetModel != "child-off" {
					t.Fatalf("diag = %+v found=%v, want child-off rule", diag, found)
				}
			},
		},
		{
			name: "disabled last matching direct yields to earlier nested rule",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleRules: []store.AggregateScheduleRuleRow{matching(nestedOff), matching(disabledDirect)}},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if !found || diag.TargetModel != "child-off" {
					t.Fatalf("diag = %+v found=%v, want child-off rule", diag, found)
				}
			},
		},
		{
			name: "enabled fallback keeps priority over matching rules",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleRules:    []store.AggregateScheduleRuleRow{matching(nestedOff)},
				ScheduleFallback: &nestedOff2},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if !found || diag.TargetModel != "child-off-2" {
					t.Fatalf("diag = %+v found=%v, want fallback child-off-2", diag, found)
				}
			},
		},
		{
			name: "disabled direct fallback alone has no carrier",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleFallback: &store.AggregateTargetRow{Group: "plat-x", UpstreamModel: "up-x", Enabled: false}},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if found {
					t.Fatalf("diag = %+v found=true, want no carrier", diag)
				}
			},
		},
		{
			name: "last matching enabled rule wins without fallback",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleRules: []store.AggregateScheduleRuleRow{matching(enabledDirect), matching(nestedOff)}},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if !found || diag.TargetModel != "child-off" {
					t.Fatalf("diag = %+v found=%v, want last matching child-off", diag, found)
				}
			},
		},
		{
			name: "disabled direct only matching rule has no carrier",
			model: store.AggregateModelRow{ID: "m", Strategy: "schedule",
				ScheduleRules: []store.AggregateScheduleRuleRow{matching(disabledDirect)}},
			verify: func(t *testing.T, diag store.AggregateTargetRow, found bool) {
				t.Helper()
				if found {
					t.Fatalf("diag = %+v found=true, want no carrier", diag)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := schedResolver()
			diag, found := r.scheduleUnavailableDiag(tc.model)
			tc.verify(t, diag, found)
		})
	}
}

// TestDeclaredByPlatformOfUsesEffectiveTargets pins the pipeline side of
// R3: disabled models never declare, schedule models declare through
// rules plus fallback only, and nested or disabled targets contribute
// nothing, not even an empty platform key
func TestDeclaredByPlatformOfUsesEffectiveTargets(t *testing.T) {
	models := []store.AggregateModelRow{
		{
			ID: "plain", Enabled: true, Strategy: "single",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Enabled: true},
				{Group: "plat-a", UpstreamModel: "m-plain-off", Enabled: false},
				{TargetModel: "plain", Enabled: true},
			},
		},
		{
			ID: "disabled-model", Enabled: false, Strategy: "single",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-disabled-model", Enabled: true},
			},
		},
		{
			ID: "sched", Enabled: true, Strategy: "schedule",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-stored-only", Enabled: true},
			},
			ScheduleRules: []store.AggregateScheduleRuleRow{
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{Group: "plat-sched", UpstreamModel: "m-rule", Enabled: true}},
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{TargetModel: "plain", Enabled: true}},
			},
			ScheduleFallback: &store.AggregateTargetRow{Group: "plat-sched", UpstreamModel: "m-fallback", Enabled: true},
		},
	}
	got := declaredByPlatformOf(models)
	if _, ok := got[""]; ok {
		t.Fatalf("declared has an empty platform key from nested targets: %v", got)
	}
	if ids := got["plat-a"]; len(ids) != 1 || ids[0] != "m-plain" {
		t.Fatalf("plat-a declared = %v, want [m-plain]", ids)
	}
	ids := got["plat-sched"]
	if len(ids) != 2 || ids[0] != "m-rule" || ids[1] != "m-fallback" {
		t.Fatalf("plat-sched declared = %v, want [m-rule m-fallback] in rule then fallback order", ids)
	}
}
