package pipeline

import (
	"testing"
	"time"

	"agentfacade/internal/store"
)

// 2026-12-21 is a Monday, 2026-12-25 a Friday, 2026-12-26 a Saturday.
func atTime(weekday int, hour, min int) time.Time {
	base := time.Date(2026, 12, 21, hour, min, 0, 0, time.Local)
	for int(base.Weekday()) != weekday {
		base = base.AddDate(0, 0, 1)
	}
	return base
}

// TestScheduleActiveWindow pins the day window semantics: start inclusive,
// end exclusive, only on listed weekdays.
func TestScheduleActiveWindow(t *testing.T) {
	rule := store.AggregateScheduleRuleRow{Weekdays: []int{1, 2, 3, 4, 5}, Start: "09:00", End: "18:00"}
	cases := []struct {
		name string
		at   time.Time
		want bool
	}{
		{"monday before start", atTime(1, 8, 59), false},
		{"monday at start", atTime(1, 9, 0), true},
		{"wednesday midday", atTime(3, 12, 30), true},
		{"friday last minute", atTime(5, 17, 59), true},
		{"friday at end exclusive", atTime(5, 18, 0), false},
		{"saturday midday unlisted", atTime(6, 12, 0), false},
		{"sunday midday unlisted", atTime(0, 12, 0), false},
	}
	for _, c := range cases {
		if got := ScheduleRuleMatches(rule, c.at); got != c.want {
			t.Errorf("%s: active = %v, want %v", c.name, got, c.want)
		}
	}
}

// TestScheduleActiveOvernight pins the spill semantics: a 22:00-02:00 Friday
// rule is active Friday evening and Saturday early morning, and nowhere else.
func TestScheduleActiveOvernight(t *testing.T) {
	rule := store.AggregateScheduleRuleRow{Weekdays: []int{5}, Start: "22:00", End: "02:00"}
	cases := []struct {
		name string
		at   time.Time
		want bool
	}{
		{"friday evening", atTime(5, 22, 0), true},
		{"friday late", atTime(5, 23, 59), true},
		{"saturday spill 01:00", atTime(6, 1, 0), true},
		{"saturday spill last minute", atTime(6, 1, 59), true},
		{"saturday at end exclusive", atTime(6, 2, 0), false},
		{"saturday morning", atTime(6, 10, 0), false},
		{"thursday spill into friday morning is not listed", atTime(5, 1, 0), false},
		{"sunday early no spill", atTime(0, 1, 0), false},
	}
	for _, c := range cases {
		if got := ScheduleRuleMatches(rule, c.at); got != c.want {
			t.Errorf("%s: active = %v, want %v", c.name, got, c.want)
		}
	}
}

// TestValidateScheduleRule pins the save-time guard rails: strict HH:MM,
// start != end, weekdays within 0-7 with 7 folded to Sunday.
func TestValidateScheduleRule(t *testing.T) {
	valid := store.AggregateScheduleRuleRow{Weekdays: []int{0}, Start: "00:00", End: "23:59"}
	if problem := ValidateScheduleRule(valid); problem != "" {
		t.Fatalf("valid rule flagged: %s", problem)
	}
	if !ScheduleRuleMatches(valid, atTime(0, 12, 0)) {
		t.Fatal("weekday 0 must match Sunday")
	}
	// Empty weekday list means every day (proto contract).
	everyDay := store.AggregateScheduleRuleRow{Start: "00:00", End: "23:59"}
	if problem := ValidateScheduleRule(everyDay); problem != "" {
		t.Fatalf("empty-weekday rule flagged: %s", problem)
	}
	if !ScheduleRuleMatches(everyDay, atTime(3, 12, 0)) {
		t.Fatal("empty weekday list must match any day")
	}
	// A legacy stored 7 folds to Sunday at match time even though save rejects it.
	legacy := store.AggregateScheduleRuleRow{Weekdays: []int{7}, Start: "00:00", End: "23:59"}
	if !ScheduleRuleMatches(legacy, atTime(0, 12, 0)) {
		t.Fatal("stored weekday 7 must fold to Sunday at match time")
	}
	bad := []store.AggregateScheduleRuleRow{
		{Weekdays: []int{1}, Start: "9:00", End: "18:00"},
		{Weekdays: []int{1}, Start: "09:00", End: "24:00"},
		{Weekdays: []int{1}, Start: "09:00", End: "09:00"},
		{Weekdays: []int{8}, Start: "09:00", End: "18:00"},
		{Weekdays: []int{-1}, Start: "09:00", End: "18:00"},
		{Weekdays: []int{7}, Start: "09:00", End: "18:00"},
		{Weekdays: []int{1, 1}, Start: "09:00", End: "18:00"},
	}
	for i, r := range bad {
		if problem := ValidateScheduleRule(r); problem == "" {
			t.Errorf("bad rule %d (%+v) accepted, want rejection", i, r)
		}
	}
}

// TestSelectAvailableScheduleTargetSkipsUnavailable pins the B1 selection
// order: a matching rule whose target is unavailable (disabled direct
// target, or nested target whose child is disabled) is skipped in favour
// of the next matching rule and finally the fallback.
func TestSelectAvailableScheduleTargetSkipsUnavailable(t *testing.T) {
	now := atTime(1, 10, 0)
	disabledDirect := store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: false}
	disabledNestedTarget := store.AggregateTargetRow{TargetModel: "child-off", Weight: 10, Enabled: true}
	goodDay := store.AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}
	fallback := store.AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 10, Enabled: true}
	available := func(tg store.AggregateTargetRow) bool {
		if !tg.Enabled {
			return false
		}
		if tg.TargetModel != "" {
			return tg.TargetModel != "child-off"
		}
		return true
	}
	rules := []store.AggregateScheduleRuleRow{
		{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: disabledDirect},
		{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: disabledNestedTarget},
		{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: goodDay},
	}
	got, matched, ok := SelectAvailableScheduleTarget(rules, &fallback, now, available)
	if !ok || !matched || got.Group != "plat-day" || got.UpstreamModel != "up-day" {
		t.Fatalf("selection = %+v matched=%v ok=%v, want the third matching good target", got, matched, ok)
	}
	// Only unavailable matching rules left: the fallback carries the pick
	got, matched, ok = SelectAvailableScheduleTarget(rules[:2], &fallback, now, available)
	if !ok || matched || got.Group != "plat-night" {
		t.Fatalf("fallback selection = %+v matched=%v ok=%v, want plat-night fallback", got, matched, ok)
	}
	// Everything unavailable: nothing is selected
	offFallback := fallback
	offFallback.Enabled = false
	if _, _, ok := SelectAvailableScheduleTarget(rules[:2], &offFallback, now, available); ok {
		t.Fatal("all unavailable must select nothing")
	}
	// A nil availability predicate means every target is available
	got, _, ok = SelectAvailableScheduleTarget(rules, &fallback, now, nil)
	if !ok || got.Group != "plat-day" || got.Enabled {
		t.Fatalf("nil predicate selection = %+v ok=%v, want first matching rule as-is", got, ok)
	}
}
