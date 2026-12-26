package admin

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func saveModelRPC(t *testing.T, svc *service, m *adminv1.PublishedModel) error {
	t.Helper()
	_, err := svc.SavePublishedModel(context.Background(),
		connect.NewRequest(&adminv1.SavePublishedModelRequest{Model: m}))
	return err
}

// errCodeOf reads the machine code the admin face stamps into the
// buddy-error meta header (adminErr), which is how the panel tells
// MODEL_* codes apart.
func errCodeOf(err error) string {
	if ce, ok := err.(*connect.Error); ok {
		return ce.Meta().Get(buddyErrorHeader)
	}
	return ""
}

func directTarget(group, upstream string) *adminv1.PublishedTarget {
	return &adminv1.PublishedTarget{GroupName: group, UpstreamModel: upstream, Weight: 10, Enabled: true}
}

func nestedTarget(child string) *adminv1.PublishedTarget {
	return &adminv1.PublishedTarget{TargetModel: child, Weight: 10, Enabled: true}
}

func modelsSvc(st *store.Store) *service {
	return &service{deps: Server{Token: "test", Providers: st}}
}

// TestSaveScheduleModelValidation pins the schedule save contract: rules and
// a fallback are mandatory, times are strict HH:MM with start != end, and
// weekdays stay within 0-7.
func TestSaveScheduleModelValidation(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	rule := func(start, end string, days ...int32) *adminv1.ScheduleRule {
		return &adminv1.ScheduleRule{Weekdays: days, Start: start, End: end, Target: directTarget("plat-1", "glm-5.3")}
	}
	base := func() *adminv1.PublishedModel {
		return &adminv1.PublishedModel{
			Id: "dn", Enabled: true, Strategy: "schedule",
			ScheduleRules:    []*adminv1.ScheduleRule{rule("09:00", "18:00", 1, 2, 3, 4, 5)},
			ScheduleFallback: directTarget("plat-1", "glm-5.3"),
		}
	}

	if err := saveModelRPC(t, svc, base()); err != nil {
		t.Fatalf("valid schedule model rejected: %v", err)
	}

	cases := []struct {
		name     string
		mutate   func(m *adminv1.PublishedModel)
		wantCode string
	}{
		{"no rules", func(m *adminv1.PublishedModel) { m.ScheduleRules = nil }, "MODEL_SCHEDULE_INVALID"},
		{"no fallback", func(m *adminv1.PublishedModel) { m.ScheduleFallback = nil }, "MODEL_SCHEDULE_INVALID"},
		{"bad start format", func(m *adminv1.PublishedModel) { m.ScheduleRules = []*adminv1.ScheduleRule{rule("9am", "18:00", 1)} }, "MODEL_SCHEDULE_INVALID"},
		{"start equals end", func(m *adminv1.PublishedModel) { m.ScheduleRules = []*adminv1.ScheduleRule{rule("09:00", "09:00", 1)} }, "MODEL_SCHEDULE_INVALID"},
		{"weekday out of range", func(m *adminv1.PublishedModel) { m.ScheduleRules = []*adminv1.ScheduleRule{rule("09:00", "18:00", 8)} }, "MODEL_SCHEDULE_INVALID"},
		{"rule without target", func(m *adminv1.PublishedModel) {
			m.ScheduleRules = []*adminv1.ScheduleRule{{Weekdays: []int32{1}, Start: "09:00", End: "18:00"}}
		}, "MODEL_HAS_NO_TARGET"},
	}
	for _, c := range cases {
		m := base()
		c.mutate(m)
		err := saveModelRPC(t, svc, m)
		if err == nil {
			t.Errorf("%s: accepted, want %s rejection", c.name, c.wantCode)
			continue
		}
		if errCodeOf(err) != c.wantCode {
			t.Errorf("%s: error code = %q (%v), want %s", c.name, errCodeOf(err), err, c.wantCode)
		}
	}
}

// TestSaveScheduleModelRoundTrip pins the wire read-back: the schedule rules
// and fallback saved through RPC come back on ListPublishedModels intact.
func TestSaveScheduleModelRoundTrip(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	m := &adminv1.PublishedModel{
		Id: "dn", Enabled: true, Strategy: "schedule",
		ScheduleRules: []*adminv1.ScheduleRule{
			{Weekdays: []int32{1, 0}, Start: "22:00", End: "02:00", Target: nestedTarget("child-pool")},
		},
		ScheduleFallback: directTarget("plat-1", "glm-5.3"),
	}
	// The nested rule target needs the child to exist first.
	child := &adminv1.PublishedModel{Id: "child-pool", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{directTarget("plat-1", "glm-5.3")}}
	if err := saveModelRPC(t, svc, child); err != nil {
		t.Fatalf("save child: %v", err)
	}
	if err := saveModelRPC(t, svc, m); err != nil {
		t.Fatalf("save schedule model: %v", err)
	}

	resp, err := svc.ListPublishedModels(context.Background(), connect.NewRequest(&adminv1.ListPublishedModelsRequest{}))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	var found *adminv1.PublishedModel
	for _, pm := range resp.Msg.Models {
		if pm.Id == "dn" {
			found = pm
		}
	}
	if found == nil {
		t.Fatalf("dn missing from list: %v", resp.Msg.Models)
	}
	if found.Strategy != "schedule" {
		t.Fatalf("strategy = %q, want schedule", found.Strategy)
	}
	if len(found.ScheduleRules) != 1 {
		t.Fatalf("schedule rules = %v, want 1", found.ScheduleRules)
	}
	r := found.ScheduleRules[0]
	if r.Start != "22:00" || r.End != "02:00" || len(r.Weekdays) != 2 || r.Weekdays[0] != 1 || r.Weekdays[1] != 0 {
		t.Fatalf("rule read back = %+v, want [1 0] 22:00-02:00", r)
	}
	if r.Target.GetTargetModel() != "child-pool" {
		t.Fatalf("rule target = %+v, want nested child-pool", r.Target)
	}
	if found.ScheduleFallback.GetGroupName() != "plat-1" || found.ScheduleFallback.GetUpstreamModel() != "glm-5.3" {
		t.Fatalf("fallback read back = %+v, want plat-1/glm-5.3", found.ScheduleFallback)
	}
}

// TestSaveNestedModelValidation pins the nested save contract: the child must
// exist, self-reference and cycles are refused, and chains nest at most 8 deep.
func TestSaveNestedModelValidation(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)

	direct := &adminv1.PublishedModel{Id: "leaf", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{directTarget("plat-1", "glm-5.3")}}
	if err := saveModelRPC(t, svc, direct); err != nil {
		t.Fatalf("save leaf: %v", err)
	}

	// Unknown child is refused as a nested-shape error.
	unknown := &adminv1.PublishedModel{Id: "wrap", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget("ghost-child")}}
	if err := saveModelRPC(t, svc, unknown); err == nil || errCodeOf(err) != "MODEL_NESTED_INVALID" {
		t.Fatalf("unknown child error = %v, want MODEL_NESTED_INVALID", err)
	}

	// Self-reference is a cycle.
	self := &adminv1.PublishedModel{Id: "selfish", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget("selfish")}}
	if err := saveModelRPC(t, svc, self); err == nil || errCodeOf(err) != "MODEL_NESTED_CYCLE" {
		t.Fatalf("self reference error = %v, want MODEL_NESTED_CYCLE", err)
	}

	// A two-node cycle created by re-saving the leaf side is refused.
	if err := saveModelRPC(t, svc, &adminv1.PublishedModel{Id: "cyc-a", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget("leaf")}}); err != nil {
		t.Fatalf("save cyc-a: %v", err)
	}
	if err := saveModelRPC(t, svc, &adminv1.PublishedModel{Id: "cyc-b", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget("cyc-a")}}); err != nil {
		t.Fatalf("save cyc-b: %v", err)
	}
	loop := &adminv1.PublishedModel{Id: "leaf", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget("cyc-b")}}
	if err := saveModelRPC(t, svc, loop); err == nil || errCodeOf(err) != "MODEL_NESTED_CYCLE" {
		t.Fatalf("cycle-closing save error = %v, want MODEL_NESTED_CYCLE", err)
	}

	// Depth: chain-1 -> leaf is depth 1; chain-8 is depth 8 and saves;
	// chain-9 would be depth 9 and is refused.
	prev := "leaf"
	for i := 1; i <= 8; i++ {
		id := "chain-" + string(rune('0'+i))
		m := &adminv1.PublishedModel{Id: id, Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget(prev)}}
		if err := saveModelRPC(t, svc, m); err != nil {
			t.Fatalf("save %s (depth %d): %v", id, i, err)
		}
		prev = id
	}
	tooDeep := &adminv1.PublishedModel{Id: "chain-9", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{nestedTarget(prev)}}
	if err := saveModelRPC(t, svc, tooDeep); err == nil || errCodeOf(err) != "MODEL_NESTED_TOO_DEEP" {
		t.Fatalf("depth-9 save error = %v, want MODEL_NESTED_TOO_DEEP", err)
	}

	// A target mixing nested and direct shapes is refused.
	mixed := &adminv1.PublishedModel{Id: "mixed", Enabled: true, Strategy: "single", Targets: []*adminv1.PublishedTarget{
		{GroupName: "plat-1", UpstreamModel: "glm-5.3", TargetModel: "leaf", Enabled: true},
	}}
	if err := saveModelRPC(t, svc, mixed); err == nil || errCodeOf(err) != "MODEL_NESTED_INVALID" {
		t.Fatalf("mixed target error = %v, want MODEL_NESTED_INVALID", err)
	}
}

// TestSaveScheduleRejectsStoredTargets pins B3 at the save face: a
// schedule model carrying stored targets is refused, because routing
// reads only rules plus fallback and the read-back must agree with that.
func TestSaveScheduleRejectsStoredTargets(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	m := &adminv1.PublishedModel{
		Id: "dn", Enabled: true, Strategy: "schedule",
		Targets:          []*adminv1.PublishedTarget{directTarget("plat-1", "glm-5.3")},
		ScheduleRules:    []*adminv1.ScheduleRule{{Weekdays: []int32{1}, Start: "09:00", End: "18:00", Target: directTarget("plat-1", "glm-5.3")}},
		ScheduleFallback: directTarget("plat-1", "glm-5.3"),
	}
	err := saveModelRPC(t, svc, m)
	if err == nil || errCodeOf(err) != "MODEL_SCHEDULE_INVALID" {
		t.Fatalf("schedule with stored targets error = %v, want MODEL_SCHEDULE_INVALID", err)
	}
	resp, lerr := svc.ListPublishedModels(context.Background(), connect.NewRequest(&adminv1.ListPublishedModelsRequest{}))
	if lerr != nil {
		t.Fatalf("list: %v", lerr)
	}
	for _, pm := range resp.Msg.Models {
		if pm.Id == "dn" {
			t.Fatalf("rejected schedule model was stored anyway: %+v", pm)
		}
	}
}

// TestScheduleReadBackHidesStoredTargets pins B3 on the read face: a
// valid schedule model reads back with rules plus fallback and no
// stored target list, matching the routing rule.
func TestScheduleReadBackHidesStoredTargets(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	m := &adminv1.PublishedModel{
		Id: "dn", Enabled: true, Strategy: "schedule",
		ScheduleRules:    []*adminv1.ScheduleRule{{Weekdays: []int32{1}, Start: "09:00", End: "18:00", Target: directTarget("plat-1", "glm-5.3")}},
		ScheduleFallback: directTarget("plat-1", "glm-5.3"),
	}
	if err := saveModelRPC(t, svc, m); err != nil {
		t.Fatalf("save valid schedule model: %v", err)
	}
	// A legacy row written behind the admin face carries stored targets:
	// persisting them directly must not leak them into the wire read-back
	ctx := context.Background()
	legacy := store.AggregateModelRow{
		ID: "legacy-dn", Enabled: true, Strategy: "schedule",
		Targets:          []store.AggregateTargetRow{{Group: "plat-1", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}},
		ScheduleRules:    []store.AggregateScheduleRuleRow{{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: store.AggregateTargetRow{Group: "plat-1", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}}},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-1", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true},
	}
	if err := st.SaveAggregateModel(ctx, legacy); err != nil {
		t.Fatalf("save legacy schedule row: %v", err)
	}
	resp, err := svc.ListPublishedModels(ctx, connect.NewRequest(&adminv1.ListPublishedModelsRequest{}))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, pm := range resp.Msg.Models {
		if pm.Id != "dn" && pm.Id != "legacy-dn" {
			continue
		}
		if len(pm.Targets) != 0 {
			t.Fatalf("%s read back targets = %+v, want none for a schedule model", pm.Id, pm.Targets)
		}
		if len(pm.ScheduleRules) != 1 || pm.ScheduleFallback == nil {
			t.Fatalf("%s read back rules/fallback = %+v/%+v, want 1 rule plus fallback", pm.Id, pm.ScheduleRules, pm.ScheduleFallback)
		}
	}
}

// TestScheduleCatalogIgnoresStoredTargets pins B3 in the /v1/models
// catalog face: a legacy schedule row whose stored targets point at a
// serving platform but whose rules and fallback point nowhere must not
// be published through the stored targets.
func TestScheduleCatalogIgnoresStoredTargets(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	ctx := context.Background()
	legacy := store.AggregateModelRow{
		ID: "legacy-dn", Enabled: true, Strategy: "schedule",
		Targets:          []store.AggregateTargetRow{{Group: "plat-1", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}},
		ScheduleRules:    []store.AggregateScheduleRuleRow{{Weekdays: []int{1}, Start: "09:00", End: "18:00", Target: store.AggregateTargetRow{Group: "plat-ghost", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}}},
		ScheduleFallback: &store.AggregateTargetRow{Group: "plat-ghost", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true},
	}
	if err := st.SaveAggregateModel(ctx, legacy); err != nil {
		t.Fatalf("save legacy schedule row: %v", err)
	}
	for _, e := range svc.ListAggregateCatalog(ctx) {
		if e.ID == "legacy-dn" {
			t.Fatalf("catalog published a schedule model through ignored stored targets: %+v", e)
		}
	}
	// The published verdict on the admin face must agree with the catalog
	resp, err := svc.ListPublishedModels(ctx, connect.NewRequest(&adminv1.ListPublishedModelsRequest{}))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, pm := range resp.Msg.Models {
		if pm.Id == "legacy-dn" && pm.Published {
			t.Fatalf("admin face marks legacy schedule published through stored targets: %+v", pm)
		}
	}
}

// TestParentOfDisabledChildNotInCatalog pins B2 at the catalog face: a
// parent whose only child is disabled gets no entry, while the same
// parent over an enabled child is listed.
func TestParentOfDisabledChildNotInCatalog(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	ctx := context.Background()
	childOff := store.AggregateModelRow{
		ID: "child-off", Enabled: false, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "plat-1", UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}},
	}
	if err := st.SaveAggregateModel(ctx, childOff); err != nil {
		t.Fatalf("save disabled child: %v", err)
	}
	parent := store.AggregateModelRow{
		ID: "parent-alias", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{TargetModel: "child-off", Weight: 10, Enabled: true}},
	}
	if err := st.SaveAggregateModel(ctx, parent); err != nil {
		t.Fatalf("save parent: %v", err)
	}
	for _, e := range svc.ListAggregateCatalog(ctx) {
		if e.ID == "parent-alias" || e.ID == "child-off" {
			t.Fatalf("catalog lists a model over a disabled child: %+v", e)
		}
	}
	resp, err := svc.ListPublishedModels(ctx, connect.NewRequest(&adminv1.ListPublishedModelsRequest{}))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, pm := range resp.Msg.Models {
		if pm.Id == "parent-alias" && pm.Published {
			t.Fatalf("admin face publishes a parent whose only child is disabled: %+v", pm)
		}
	}
}

// TestSaveDirectTargetRequiresGroup pins S6: a direct target without a
// platform group is refused on every save path (plain target, schedule
// rule target and schedule fallback).
func TestSaveDirectTargetRequiresGroup(t *testing.T) {
	st := setupModelsStore(t)
	svc := modelsSvc(st)
	emptyGroup := func() *adminv1.PublishedTarget {
		return &adminv1.PublishedTarget{UpstreamModel: "glm-5.3", Weight: 10, Enabled: true}
	}
	cases := []struct {
		name  string
		model *adminv1.PublishedModel
	}{
		{"plain target", &adminv1.PublishedModel{
			Id: "m1", Enabled: true, Strategy: "single",
			Targets: []*adminv1.PublishedTarget{emptyGroup()},
		}},
		{"schedule rule target", &adminv1.PublishedModel{
			Id: "m2", Enabled: true, Strategy: "schedule",
			ScheduleRules:    []*adminv1.ScheduleRule{{Weekdays: []int32{1}, Start: "09:00", End: "18:00", Target: emptyGroup()}},
			ScheduleFallback: directTarget("plat-1", "glm-5.3"),
		}},
		{"schedule fallback", &adminv1.PublishedModel{
			Id: "m3", Enabled: true, Strategy: "schedule",
			ScheduleRules:    []*adminv1.ScheduleRule{{Weekdays: []int32{1}, Start: "09:00", End: "18:00", Target: directTarget("plat-1", "glm-5.3")}},
			ScheduleFallback: emptyGroup(),
		}},
	}
	for _, c := range cases {
		err := saveModelRPC(t, svc, c.model)
		if err == nil {
			t.Errorf("%s: empty-group direct target accepted, want rejection", c.name)
			continue
		}
		if errCodeOf(err) != "MODEL_HAS_NO_TARGET" {
			t.Errorf("%s: error code = %q (%v), want MODEL_HAS_NO_TARGET", c.name, errCodeOf(err), err)
		}
	}
}
