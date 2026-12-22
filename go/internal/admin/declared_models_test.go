package admin

import (
	"context"
	"sort"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// seedDeclaredFixture writes aggregate models covering every declared
// caliber edge: a plain model, a disabled model, and a schedule model
// whose stored targets must be ignored in favour of rules plus fallback.
func seedDeclaredFixture(t *testing.T, st *store.Store, ctx context.Context) {
	t.Helper()
	now := time.Now()
	models := []store.AggregateModelRow{
		{
			ID: "plain", Enabled: true, Strategy: "single", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true},
				{Group: "plat-a", UpstreamModel: "m-plain-off", Weight: 10, Enabled: false},
				{TargetModel: "plain", Weight: 10, Enabled: true},
			},
		},
		{
			ID: "disabled-model", Enabled: false, Strategy: "single", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-disabled-model", Weight: 10, Enabled: true},
			},
		},
		{
			ID: "sched", Enabled: true, Strategy: "schedule", CreatedAt: now, UpdatedAt: now,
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
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("save %s: %v", m.ID, err)
		}
	}
}

func sortedStrings(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

// TestDeclaredModelsByPlatformUsesEffectiveTargets pins R3 on the admin
// face: declared models come from effective targets of enabled models
// only, direct targets only, schedule rules plus fallback, stored
// schedule targets ignored, nested targets contributing no empty key.
func TestDeclaredModelsByPlatformUsesEffectiveTargets(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedDeclaredFixture(t, st, ctx)

	svc := &service{deps: Server{Token: "test", Providers: st}}
	got, err := svc.declaredModelsByPlatform(ctx, st)
	if err != nil {
		t.Fatalf("declaredModelsByPlatform: %v", err)
	}
	if _, ok := got[""]; ok {
		t.Fatalf("declared has an empty platform key from nested targets: %v", got)
	}
	if ids := sortedStrings(got["plat-a"]); len(ids) != 1 || ids[0] != "m-plain" {
		t.Fatalf("plat-a declared = %v, want [m-plain] (disabled model, disabled target and stored schedule targets excluded)", ids)
	}
	if ids := sortedStrings(got["plat-sched"]); len(ids) != 2 || ids[0] != "m-fallback" || ids[1] != "m-rule" {
		t.Fatalf("plat-sched declared = %v, want [m-fallback m-rule] from schedule rules plus fallback", ids)
	}
}

// TestListSeededModelsIncludesEffectiveDeclared pins the downstream
// consumer of the same caliber: the seeded directory lists the schedule
// rule and fallback upstream ids, never the ignored stored target.
func TestListSeededModelsIncludesEffectiveDeclared(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedOrderPlatform(t, st, ctx, "plat-a", `{"items":[]}`, false)
	seedOrderPlatform(t, st, ctx, "plat-sched", `{"items":[]}`, false)
	seedDeclaredFixture(t, st, ctx)

	svc := NewService(Server{Token: "test", Providers: st})
	infos := svc.ListSeededModels(ctx)
	byID := map[string]PublishedModelInfo{}
	for _, in := range infos {
		byID[in.ID] = in
	}
	for _, want := range []string{"m-plain", "m-rule", "m-fallback"} {
		if _, ok := byID[want]; !ok {
			t.Fatalf("seeded models missing %q: %+v", want, infos)
		}
	}
	for _, unwanted := range []string{"m-stored-only", "m-disabled-model", "m-plain-off", "m-rule-off", ""} {
		if _, ok := byID[unwanted]; ok {
			t.Fatalf("seeded models contain %q which the effective caliber excludes: %+v", unwanted, infos)
		}
	}
	if got := byID["m-rule"].OwnedBy; got != "plat-sched" {
		t.Fatalf("m-rule owned_by = %q, want plat-sched", got)
	}
}

// TestSystemStatusPublishedCountUsesEffectiveTargets pins R4: the status
// counter walks effective targets, so a schedule model counts through
// its rules and fallback even with empty stored targets, while stored
// targets of a schedule model whose rules point nowhere never count.
func TestSystemStatusPublishedCountUsesEffectiveTargets(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	seedOrderPlatform(t, st, ctx, "plat-a", `{"items":["m-plain"]}`, false)
	now := time.Now()
	models := []store.AggregateModelRow{
		{ // counted through its schedule rule target on plat-a
			ID: "sched-counted", Enabled: true, Strategy: "schedule", CreatedAt: now, UpdatedAt: now,
			ScheduleRules: []store.AggregateScheduleRuleRow{
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true}},
			},
		},
		{ // stored target on plat-a must not count: rules point at a ghost platform
			ID: "sched-stored-only", Enabled: true, Strategy: "schedule", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true},
			},
			ScheduleRules: []store.AggregateScheduleRuleRow{
				{Weekdays: []int{1}, Start: "09:00", End: "18:00",
					Target: store.AggregateTargetRow{Group: "plat-ghost", UpstreamModel: "m-ghost", Weight: 10, Enabled: true}},
			},
		},
		{ // counted through a nested child leaf on plat-a
			ID: "parent-alias", Enabled: true, Strategy: "single", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{TargetModel: "plain-child", Weight: 10, Enabled: true},
			},
		},
		{
			ID: "plain-child", Enabled: true, Strategy: "single", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true},
			},
		},
		{ // disabled model never counts
			ID: "disabled-model", Enabled: false, Strategy: "single", CreatedAt: now, UpdatedAt: now,
			Targets: []store.AggregateTargetRow{
				{Group: "plat-a", UpstreamModel: "m-plain", Weight: 10, Enabled: true},
			},
		},
	}
	for _, m := range models {
		if err := st.SaveAggregateModel(ctx, m); err != nil {
			t.Fatalf("save %s: %v", m.ID, err)
		}
	}
	svc := NewService(Server{Token: "test", Providers: st})
	resp, err := svc.GetSystemStatus(ctx, connect.NewRequest(&adminv1.GetSystemStatusRequest{}))
	if err != nil {
		t.Fatalf("GetSystemStatus: %v", err)
	}
	// sched-counted + parent-alias + plain-child = 3
	if got := resp.Msg.GetPublishedModelCount(); got != 3 {
		t.Fatalf("published count = %d, want 3 (schedule rule, nested parent, plain child; stored-only schedule and disabled model excluded)", got)
	}
}
