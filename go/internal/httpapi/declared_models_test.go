package httpapi

import (
	"context"
	"sort"
	"testing"

	"agentfacade/internal/store"
)

// TestDeclaredModelsByPlatformUsesEffectiveTargets pins R3 on the
// httpapi face: declared models come from effective targets of enabled
// models only, direct targets only, schedule rules plus fallback and
// never stored schedule targets.
func TestDeclaredModelsByPlatformUsesEffectiveTargets(t *testing.T) {
	st := openAggStore(t)
	ctx := context.Background()
	models := []store.AggregateModelRow{
		{
			ID: "plain", Enabled: true, Strategy: "single",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true},
				{Group: "plat-a", UpstreamModel: "m-plain-off", Weight: 10, Enabled: false},
				{TargetModel: "plain", Weight: 10, Enabled: true},
			},
		},
		{
			ID: "disabled-model", Enabled: false, Strategy: "single",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-disabled-model", Weight: 10, Enabled: true},
			},
		},
		{
			ID: "sched", Enabled: true, Strategy: "schedule",
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-stored-only", Weight: 10, Enabled: true},
			},
			ScheduleRules: []store.AggregateScheduleRuleRow{
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{Group: "plat-sched", UpstreamModel: "m-rule", Weight: 10, Enabled: true}},
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{Group: "plat-sched", UpstreamModel: "m-rule-off", Weight: 10, Enabled: false}},
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{TargetModel: "plain", Weight: 10, Enabled: true}},
			},
			ScheduleFallback: &store.AggregateTargetRow{Group: "plat-sched", UpstreamModel: "m-fallback", Weight: 10, Enabled: true},
		},
	}
	for _, m := range models {
		saveAggModel(t, st, m)
	}

	srv := &Server{Store: st}
	got, err := srv.declaredModelsByPlatform(ctx)
	if err != nil {
		t.Fatalf("declaredModelsByPlatform: %v", err)
	}
	if _, ok := got[""]; ok {
		t.Fatalf("declared has an empty platform key from nested targets: %v", got)
	}
	ids := append([]string(nil), got["plat-a"]...)
	sort.Strings(ids)
	if len(ids) != 1 || ids[0] != "m-plain" {
		t.Fatalf("plat-a declared = %v, want [m-plain]", ids)
	}
	ids = append([]string(nil), got["plat-sched"]...)
	sort.Strings(ids)
	if len(ids) != 2 || ids[0] != "m-fallback" || ids[1] != "m-rule" {
		t.Fatalf("plat-sched declared = %v, want [m-fallback m-rule]", ids)
	}
}
