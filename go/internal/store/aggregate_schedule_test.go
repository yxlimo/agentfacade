package store

import (
	"context"
	"testing"
	"time"
)

// TestAggregateScheduleAndNestedRoundTrip pins the persisted shape: schedule
// rules and fallback ride the schedule_config column, nested targets carry
// target_model in their own column, and a plain model reads back with no
// schedule config at all.
func TestAggregateScheduleAndNestedRoundTrip(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	now := time.Now()

	sched := AggregateModelRow{
		ID: "day-night", DisplayName: "Day Night", Enabled: true, Strategy: "schedule",
		ScheduleRules: []AggregateScheduleRuleRow{
			{Weekdays: []int{1, 2, 3, 4, 5}, Start: "09:00", End: "18:00",
				Target: AggregateTargetRow{Group: "plat-day", UpstreamModel: "up-day", Weight: 10, Enabled: true}},
			{Weekdays: []int{6, 0}, Start: "22:00", End: "02:00",
				Target: AggregateTargetRow{TargetModel: "child-pool", Weight: 5, Enabled: true}},
		},
		ScheduleFallback: &AggregateTargetRow{Group: "plat-night", UpstreamModel: "up-night", Weight: 1, Enabled: true},
		CreatedAt:        now, UpdatedAt: now,
	}
	if err := s.SaveAggregateModel(ctx, sched); err != nil {
		t.Fatalf("save schedule model: %v", err)
	}
	nested := AggregateModelRow{
		ID: "parent", Enabled: true, Strategy: "single",
		Targets:   []AggregateTargetRow{{TargetModel: "child-pool", Weight: 3, Enabled: true}},
		CreatedAt: now, UpdatedAt: now,
	}
	if err := s.SaveAggregateModel(ctx, nested); err != nil {
		t.Fatalf("save nested model: %v", err)
	}

	got, found, err := s.GetAggregateModel(ctx, "day-night")
	if err != nil || !found {
		t.Fatalf("get schedule model: found=%v err=%v", found, err)
	}
	if got.Strategy != "schedule" {
		t.Fatalf("strategy = %q, want schedule", got.Strategy)
	}
	if len(got.ScheduleRules) != 2 {
		t.Fatalf("rules = %+v, want 2 rules", got.ScheduleRules)
	}
	r0 := got.ScheduleRules[0]
	if r0.Start != "09:00" || r0.End != "18:00" || len(r0.Weekdays) != 5 || r0.Weekdays[0] != 1 {
		t.Fatalf("rule0 = %+v, want Mon-Fri 09:00-18:00", r0)
	}
	if r0.Target.Group != "plat-day" || r0.Target.UpstreamModel != "up-day" || r0.Target.Weight != 10 || !r0.Target.Enabled {
		t.Fatalf("rule0 target = %+v, want plat-day/up-day w10 enabled", r0.Target)
	}
	r1 := got.ScheduleRules[1]
	if len(r1.Weekdays) != 2 || r1.Weekdays[0] != 6 || r1.Weekdays[1] != 0 {
		t.Fatalf("rule1 weekdays = %v, want [6 0]", r1.Weekdays)
	}
	if r1.Target.TargetModel != "child-pool" || r1.Target.Group != "" || r1.Target.UpstreamModel != "" {
		t.Fatalf("rule1 target = %+v, want nested child-pool with empty group/model", r1.Target)
	}
	if got.ScheduleFallback == nil || got.ScheduleFallback.Group != "plat-night" || got.ScheduleFallback.UpstreamModel != "up-night" {
		t.Fatalf("fallback = %+v, want plat-night/up-night", got.ScheduleFallback)
	}
	if len(got.Targets) != 0 {
		t.Fatalf("schedule model targets = %+v, want none stored", got.Targets)
	}

	gotParent, found, err := s.GetAggregateModel(ctx, "parent")
	if err != nil || !found {
		t.Fatalf("get parent: found=%v err=%v", found, err)
	}
	if len(gotParent.Targets) != 1 || gotParent.Targets[0].TargetModel != "child-pool" {
		t.Fatalf("parent targets = %+v, want one nested child-pool target", gotParent.Targets)
	}
	if gotParent.ScheduleRules != nil || gotParent.ScheduleFallback != nil {
		t.Fatalf("plain model must read back no schedule config, got rules=%+v fallback=%+v", gotParent.ScheduleRules, gotParent.ScheduleFallback)
	}

	// Re-saving without schedule config clears the stored column.
	sched.Strategy = "single"
	sched.ScheduleRules = nil
	sched.ScheduleFallback = nil
	sched.Targets = []AggregateTargetRow{{Group: "plat-day", UpstreamModel: "up-day", Enabled: true}}
	if err := s.SaveAggregateModel(ctx, sched); err != nil {
		t.Fatalf("re-save plain: %v", err)
	}
	got, found, err = s.GetAggregateModel(ctx, "day-night")
	if err != nil || !found {
		t.Fatalf("re-get: found=%v err=%v", found, err)
	}
	if got.ScheduleRules != nil || got.ScheduleFallback != nil {
		t.Fatalf("cleared schedule must stay cleared, got rules=%+v fallback=%+v", got.ScheduleRules, got.ScheduleFallback)
	}
	if len(got.Targets) != 1 || got.Targets[0].Group != "plat-day" {
		t.Fatalf("targets after re-save = %+v, want plat-day target", got.Targets)
	}
}
