package admin

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

func boolPtr(v bool) *bool { return &v }

// unsetSearchProvidersEnv removes the search-providers env var for the
// duration of a test and restores the prior state afterwards, because
// ListConfig treats even an empty env var as set while the provider
// resolution treats it as unset — a test for the fallback must control
// which of the two it is exercising
func unsetSearchProvidersEnv(t *testing.T) {
	t.Helper()
	key := webaccess.KeySearchProviders
	prior, had := os.LookupEnv(key)
	if err := os.Unsetenv(key); err != nil {
		t.Fatalf("unset %s: %v", key, err)
	}
	t.Cleanup(func() {
		if had {
			_ = os.Setenv(key, prior)
		} else {
			_ = os.Unsetenv(key)
		}
	})
}

func listWebToolProviders(t *testing.T, svc *service) []*adminv1.WebToolProvider {
	t.Helper()
	resp, err := svc.ListWebToolProviders(context.Background(), connect.NewRequest(&adminv1.ListWebToolProvidersRequest{}))
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	return resp.Msg.GetProviders()
}

func webToolProviderByID(providers []*adminv1.WebToolProvider, id string) *adminv1.WebToolProvider {
	for _, p := range providers {
		if p.GetId() == id {
			return p
		}
	}
	return nil
}

func setWebToolProviderState(t *testing.T, svc *service, id string, enabled, aggregate *bool) {
	t.Helper()
	resp, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: id, Enabled: enabled, Aggregate: aggregate,
	}))
	if err != nil {
		t.Fatalf("SetWebToolProviderState %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("SetWebToolProviderState %s not ok: %q", id, resp.Msg.GetMessage())
	}
}

func buddyErrorCode(t *testing.T, err error) (connect.Code, string) {
	t.Helper()
	var ce *connect.Error
	if !errors.As(err, &ce) {
		t.Fatalf("want connect error, got %T %v", err, err)
	}
	return ce.Code(), ce.Meta().Get(buddyErrorHeader)
}

func TestWebToolProvidersListEnableAggregateAndOrder(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()

	descriptors := webaccess.SearchProviderDescriptors()
	providers := listWebToolProviders(t, svc)
	if len(providers) != len(descriptors) {
		t.Fatalf("providers = %d, want catalog %d", len(providers), len(descriptors))
	}
	// A fresh install has nothing configured, so the zero-credential
	// duckduckgo default is the one enabled provider and lists first;
	// every other provider follows in catalog order, disabled
	ddg := providers[0]
	if ddg.GetId() != webaccess.DefaultSearchProvider || !ddg.GetEnabled() || ddg.GetOrder() != 1 || !ddg.GetAggregate() {
		t.Fatalf("first provider = %+v, want %s enabled order 1 aggregate true", ddg, webaccess.DefaultSearchProvider)
	}
	rest := providers[1:]
	di := 0
	for _, d := range descriptors {
		if d.ID == webaccess.DefaultSearchProvider {
			continue
		}
		if rest[di].GetId() != d.ID || rest[di].GetLabel() != d.Label {
			t.Fatalf("providers[%d] = %s/%s, want catalog %s/%s", di+1, rest[di].GetId(), rest[di].GetLabel(), d.ID, d.Label)
		}
		if rest[di].GetEnabled() || rest[di].GetOrder() != 0 || rest[di].GetAggregate() {
			t.Fatalf("providers[%d] (%s) should start disabled, got %+v", di+1, d.ID, rest[di])
		}
		di++
	}

	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	setWebToolProviderState(t, svc, "tavily", boolPtr(true), nil)
	providers = listWebToolProviders(t, svc)
	if providers[0].GetId() != "duckduckgo" || providers[0].GetOrder() != 1 || !providers[0].GetAggregate() {
		t.Fatalf("first provider = %+v, want duckduckgo order 1 aggregate true", providers[0])
	}
	if providers[1].GetId() != "brave" || providers[1].GetOrder() != 2 || !providers[1].GetAggregate() {
		t.Fatalf("second provider = %+v, want brave order 2 aggregate true", providers[1])
	}
	if providers[2].GetId() != "tavily" || providers[2].GetOrder() != 3 || len(providers[2].GetCapabilities()) == 0 {
		t.Fatalf("third provider = %+v, want tavily order 3 with capabilities", providers[2])
	}

	// Aggregation is its own switch on an enabled provider.
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(false))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 2 {
		t.Fatalf("brave after aggregate off = %+v, want enabled order 2 aggregate false", brave)
	}

	// Disabling removes the provider from the aggregation set, so a later
	// re-enable without an explicit aggregate value stays opted out.
	setWebToolProviderState(t, svc, "brave", boolPtr(false), nil)
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 0 {
		t.Fatalf("brave after disable = %+v, want disabled order 0 aggregate false", brave)
	}
	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 3 {
		t.Fatalf("brave after re-enable = %+v, want enabled order 3 aggregate still false", brave)
	}
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(true))
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetAggregate() {
		t.Fatalf("brave after explicit aggregate on = %+v, want aggregate true", brave)
	}

	// The Web 搜索源 config item resolves the same key, so it shows the
	// panel order without anyone editing it by hand.
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: WebToolsPluginID, Source: "test:web-tools", State: "active", Manifest: "{}", UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("登记 web-tools: %v", err)
	}
	item := configByKey(listConfigItems(t, svc))[webaccess.KeySearchProviders]
	if item == nil {
		t.Fatal("WEB_TOOLS_SEARCH_PROVIDERS missing from ListConfig")
	}
	if item.GetValue() != "duckduckgo,tavily,brave" {
		t.Fatalf("WEB_TOOLS_SEARCH_PROVIDERS = %q, want %q", item.GetValue(), "duckduckgo,tavily,brave")
	}
}

func TestWebToolProvidersEnvWinsOverDB(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	t.Setenv(webaccess.KeySearchProviders, "exa")
	t.Setenv(webaccess.ProviderAggregateConfigKey("exa"), "false")
	exa := webToolProviderByID(listWebToolProviders(t, svc), "exa")
	if exa == nil || !exa.GetEnabled() || exa.GetOrder() != 1 || exa.GetAggregate() {
		t.Fatalf("exa from env = %+v, want enabled order 1 aggregate false", exa)
	}
}

func TestSetWebToolProviderStateUnknownID(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	for _, id := range []string{"", "nope"} {
		_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
			Id: id, Enabled: boolPtr(true),
		}))
		if err == nil {
			t.Fatalf("id %q should fail", id)
		}
		code, buddy := buddyErrorCode(t, err)
		if code != connect.CodeInvalidArgument || buddy != codeWebToolProviderUnknown {
			t.Fatalf("id %q error = code %v buddy %q, want invalid argument + %s", id, code, buddy, codeWebToolProviderUnknown)
		}
	}
}

func TestSetWebToolProviderOrderValidation(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	for _, id := range []string{"brave", "tavily", "exa"} {
		setWebToolProviderState(t, svc, id, boolPtr(true), nil)
	}
	// The fresh duckduckgo default is part of the enabled set, so a valid
	// permutation must carry it too
	resp, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{
		Ids: []string{"exa", "brave", "tavily", "duckduckgo"},
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("valid order: err=%v resp=%+v", err, resp.Msg)
	}
	providers := listWebToolProviders(t, svc)
	if providers[0].GetId() != "exa" || providers[1].GetId() != "brave" || providers[2].GetId() != "tavily" || providers[3].GetId() != "duckduckgo" {
		t.Fatalf("order after reorder = %s,%s,%s,%s", providers[0].GetId(), providers[1].GetId(), providers[2].GetId(), providers[3].GetId())
	}

	invalid := map[string][]string{
		"duplicate": {"exa", "exa", "brave", "duckduckgo"},
		"missing":   {"exa", "brave"},
		"unknown":   {"exa", "brave", "nope", "duckduckgo"},
		"disabled":  {"exa", "brave", "tavily", "searxng"},
		"empty":     {},
		"blank":     {"exa", "", "tavily", "duckduckgo"},
	}
	for name, ids := range invalid {
		_, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{Ids: ids}))
		if err == nil {
			t.Fatalf("%s: order %v should fail", name, ids)
		}
		code, buddy := buddyErrorCode(t, err)
		if code != connect.CodeInvalidArgument || buddy != codeWebToolProviderOrderInvalid {
			t.Fatalf("%s: error = code %v buddy %q, want invalid argument + %s", name, code, buddy, codeWebToolProviderOrderInvalid)
		}
	}
	providers = listWebToolProviders(t, svc)
	if providers[0].GetId() != "exa" {
		t.Fatalf("failed orders must not change state, first = %s", providers[0].GetId())
	}
}

type failingConfigStore struct {
	*store.Store
}

func (failingConfigStore) SetConfigValue(context.Context, string, string) error {
	return errors.New("boom")
}

func TestWebToolProviderWriteFailed(t *testing.T) {
	_, st := seedConfigSvc(t)
	svc := &service{deps: Server{Token: "test", Providers: failingConfigStore{st}}}
	_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "tavily", Enabled: boolPtr(true),
	}))
	if err == nil {
		t.Fatal("write failure should error")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInternal || buddy != codeWebToolProviderWriteFailed {
		t.Fatalf("error = code %v buddy %q, want internal + %s", code, buddy, codeWebToolProviderWriteFailed)
	}
}

// The two optional fields are independent: setting only aggregate on a
// disabled provider stores the flag without enabling it, and setting
// neither field changes nothing.
func TestSetWebToolProviderStateAggregateOnlyAndNoop(t *testing.T) {
	svc, _ := seedConfigSvc(t)

	setWebToolProviderState(t, svc, "brave", nil, boolPtr(false))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetOrder() != 0 || brave.GetAggregate() {
		t.Fatalf("brave after aggregate-only off = %+v, want still disabled", brave)
	}
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(true))
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetAggregate() {
		t.Fatalf("brave after aggregate-only on while disabled = %+v, want still disabled and not aggregating", brave)
	}

	// Both fields in one request apply together.
	setWebToolProviderState(t, svc, "brave", boolPtr(true), boolPtr(true))
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || !brave.GetAggregate() || brave.GetOrder() != 2 {
		t.Fatalf("brave after enable+aggregate = %+v, want enabled order 2 aggregate true", brave)
	}

	// Neither field: a no-op that leaves enabled state and order untouched.
	setWebToolProviderState(t, svc, "brave", nil, nil)
	setWebToolProviderState(t, svc, "tavily", nil, nil)
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	tavily := webToolProviderByID(listWebToolProviders(t, svc), "tavily")
	if !brave.GetEnabled() || !brave.GetAggregate() || brave.GetOrder() != 2 {
		t.Fatalf("brave after noop = %+v, want unchanged", brave)
	}
	if tavily.GetEnabled() || tavily.GetOrder() != 0 {
		t.Fatalf("tavily after noop = %+v, want still disabled", tavily)
	}
}

// The aggregation keys are not projected into ListConfig, but SetConfig
// must still accept and clear every one of them: cleanup paths clear
// through SetConfig, and an unknown-key refusal there would silently
// leave the old flag behind.
func TestSetConfigAcceptsAggregateKeys(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	ctx := context.Background()
	setWebToolProviderState(t, svc, "tavily", boolPtr(true), nil)

	setConfig := func(key, value string, clear bool) bool {
		t.Helper()
		resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{
			Key: key, Value: value, Clear: clear,
		}))
		if err != nil {
			t.Fatalf("SetConfig %s: %v", key, err)
		}
		return resp.Msg.GetOk()
	}

	aggKey := webaccess.ProviderAggregateConfigKey("tavily")
	if !setConfig(aggKey, "false", false) {
		t.Fatalf("SetConfig %s=false should be accepted", aggKey)
	}
	if tavily := webToolProviderByID(listWebToolProviders(t, svc), "tavily"); tavily.GetAggregate() {
		t.Fatalf("tavily after SetConfig aggregate=false = %+v, want aggregate false", tavily)
	}
	if !setConfig(aggKey, "", true) {
		t.Fatalf("SetConfig clear %s should be accepted", aggKey)
	}
	if tavily := webToolProviderByID(listWebToolProviders(t, svc), "tavily"); !tavily.GetAggregate() {
		t.Fatalf("tavily after clear = %+v, want aggregate back to unset default true", tavily)
	}

	for _, d := range webaccess.SearchProviderDescriptors() {
		key := webaccess.ProviderAggregateConfigKey(d.ID)
		if !setConfig(key, "false", false) {
			t.Fatalf("SetConfig %s should be accepted", key)
		}
		if !setConfig(key, "", true) {
			t.Fatalf("SetConfig clear %s should be accepted", key)
		}
	}
	if setConfig("WEB_TOOLS_NOPE_AGGREGATE", "false", false) {
		t.Fatal("unknown aggregate key should be refused")
	}
}

// configRowMap reads the raw DB config rows so tests can assert what a
// write actually persisted instead of only what a later List resolves.
func configRowMap(t *testing.T, st *store.Store) map[string]string {
	t.Helper()
	rows, err := st.ListConfigRows(context.Background())
	if err != nil {
		t.Fatalf("ListConfigRows: %v", err)
	}
	out := make(map[string]string, len(rows))
	for _, r := range rows {
		out[r.Key] = r.Value
	}
	return out
}

// failingKeyConfigStore fails SetConfigValue for one key only, so a test can
// let the first write of a pair land and fail the second one.
type failingKeyConfigStore struct {
	*store.Store
	failKey string
}

func (f failingKeyConfigStore) SetConfigValue(ctx context.Context, key, value string) error {
	if key == f.failKey {
		return errors.New("boom")
	}
	return f.Store.SetConfigValue(ctx, key, value)
}

// A disable writes the enabled list first and the aggregate flag second.
// When the second write fails the first one must be rolled back, whether
// the original row existed (restore) or not (delete).
func TestWebToolProviderDisableRollsBackWhenAggregateWriteFails(t *testing.T) {
	svc, st := seedConfigSvc(t)
	setWebToolProviderState(t, svc, "brave", boolPtr(true), boolPtr(true))
	batchSvc := &service{deps: Server{Token: "test", Providers: failingKeyConfigStore{st, webaccess.ProviderAggregateConfigKey("brave")}}}
	_, err := batchSvc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Enabled: boolPtr(false),
	}))
	if err == nil {
		t.Fatal("second write failure should error")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInternal || buddy != codeWebToolProviderWriteFailed {
		t.Fatalf("error = code %v buddy %q, want internal + %s", code, buddy, codeWebToolProviderWriteFailed)
	}
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetOrder() != 2 || !brave.GetAggregate() {
		t.Fatalf("brave after rolled-back disable = %+v, want unchanged enabled order 2 aggregate true", brave)
	}
	rows := configRowMap(t, st)
	if rows[webaccess.KeySearchProviders] != "duckduckgo,brave" || rows[webaccess.ProviderAggregateConfigKey("brave")] != "true" {
		t.Fatalf("rows after rollback = %q / %q, want duckduckgo,brave / true", rows[webaccess.KeySearchProviders], rows[webaccess.ProviderAggregateConfigKey("brave")])
	}
}

func TestWebToolProviderEnableRollsBackWhenAggregateWriteFails(t *testing.T) {
	svc, st := seedConfigSvc(t)
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(false))
	batchSvc := &service{deps: Server{Token: "test", Providers: failingKeyConfigStore{st, webaccess.ProviderAggregateConfigKey("brave")}}}
	_, err := batchSvc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Enabled: boolPtr(true), Aggregate: boolPtr(true),
	}))
	if err == nil {
		t.Fatal("second write failure should error")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInternal || buddy != codeWebToolProviderWriteFailed {
		t.Fatalf("error = code %v buddy %q, want internal + %s", code, buddy, codeWebToolProviderWriteFailed)
	}
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetAggregate() {
		t.Fatalf("brave after rolled-back enable = %+v, want still disabled", brave)
	}
	rows := configRowMap(t, st)
	if _, present := rows[webaccess.KeySearchProviders]; present {
		t.Fatalf("enabled list row = %q, want absent after rollback delete", rows[webaccess.KeySearchProviders])
	}
	if rows[webaccess.ProviderAggregateConfigKey("brave")] != "false" {
		t.Fatalf("aggregate row = %q, want false (unchanged)", rows[webaccess.ProviderAggregateConfigKey("brave")])
	}
}

// An env-pinned key must refuse the write as ok=false with a named key,
// never a fake success, and must leave the DB rows untouched.
func TestWebToolProviderEnvPinnedListKeyRefusesWrites(t *testing.T) {
	svc, st := seedConfigSvc(t)
	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	setWebToolProviderState(t, svc, "tavily", boolPtr(true), nil)
	t.Setenv(webaccess.KeySearchProviders, "brave")
	wantMessage := webaccess.KeySearchProviders + " 被环境变量固定，无法修改"

	resp, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "tavily", Enabled: boolPtr(false),
	}))
	if err != nil {
		t.Fatalf("env-pinned SetState should be an ok=false response, got err %v", err)
	}
	if resp.Msg.GetOk() || resp.Msg.GetMessage() != wantMessage {
		t.Fatalf("env-pinned SetState = ok %v message %q, want false + %q", resp.Msg.GetOk(), resp.Msg.GetMessage(), wantMessage)
	}
	resp2, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{Ids: []string{"tavily", "brave"}}))
	if err != nil {
		t.Fatalf("env-pinned SetOrder should be an ok=false response, got err %v", err)
	}
	if resp2.Msg.GetOk() || resp2.Msg.GetMessage() != wantMessage {
		t.Fatalf("env-pinned SetOrder = ok %v message %q, want false + %q", resp2.Msg.GetOk(), resp2.Msg.GetMessage(), wantMessage)
	}
	rows := configRowMap(t, st)
	if rows[webaccess.KeySearchProviders] != "duckduckgo,brave,tavily" {
		t.Fatalf("enabled list row = %q, want duckduckgo,brave,tavily unchanged", rows[webaccess.KeySearchProviders])
	}
}

func TestWebToolProviderEnvPinnedAggregateKeyRefusesWrites(t *testing.T) {
	svc, st := seedConfigSvc(t)
	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	aggKey := webaccess.ProviderAggregateConfigKey("brave")
	t.Setenv(aggKey, "true")
	wantMessage := aggKey + " 被环境变量固定，无法修改"

	resp, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Aggregate: boolPtr(false),
	}))
	if err != nil {
		t.Fatalf("env-pinned aggregate SetState should be ok=false, got err %v", err)
	}
	if resp.Msg.GetOk() || resp.Msg.GetMessage() != wantMessage {
		t.Fatalf("env-pinned aggregate SetState = ok %v message %q, want false + %q", resp.Msg.GetOk(), resp.Msg.GetMessage(), wantMessage)
	}
	// A disable writes both keys, so a pinned aggregate key refuses the
	// whole request and the enabled list must not change either.
	resp2, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Enabled: boolPtr(false),
	}))
	if err != nil || resp2.Msg.GetOk() || resp2.Msg.GetMessage() != wantMessage {
		t.Fatalf("env-pinned disable = err %v resp %+v, want ok=false %q", err, resp2.Msg, wantMessage)
	}
	rows := configRowMap(t, st)
	if rows[webaccess.KeySearchProviders] != "duckduckgo,brave" {
		t.Fatalf("enabled list row = %q, want duckduckgo,brave unchanged", rows[webaccess.KeySearchProviders])
	}
	if _, present := rows[aggKey]; present {
		t.Fatalf("aggregate row = %q, want absent unchanged", rows[aggKey])
	}
}

// Unknown ids in a stored list are invisible to the panel: known providers
// keep contiguous orders, and the next write-back stores the canonical
// known-only string.
func TestWebToolProvidersUnknownIDsIgnoredAndSelfHealed(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	if err := st.SetConfigValue(ctx, webaccess.KeySearchProviders, "searxng,bogus,ollama"); err != nil {
		t.Fatalf("seed enabled list: %v", err)
	}
	providers := listWebToolProviders(t, svc)
	if got := webToolProviderByID(providers, "bogus"); got != nil {
		t.Fatalf("bogus provider returned: %+v", got)
	}
	searxng := webToolProviderByID(providers, "searxng")
	ollama := webToolProviderByID(providers, "ollama")
	if searxng == nil || !searxng.GetEnabled() || searxng.GetOrder() != 1 {
		t.Fatalf("searxng = %+v, want enabled order 1", searxng)
	}
	if ollama == nil || !ollama.GetEnabled() || ollama.GetOrder() != 2 {
		t.Fatalf("ollama = %+v, want enabled order 2 with no gap from bogus", ollama)
	}
	orders := []int32{}
	for _, p := range providers {
		if p.GetEnabled() {
			orders = append(orders, p.GetOrder())
		}
	}
	if len(orders) != 2 || orders[0] != 1 || orders[1] != 2 {
		t.Fatalf("enabled orders = %v, want contiguous [1 2]", orders)
	}

	resp, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{Ids: []string{"ollama", "searxng"}}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("known-only order with bogus in storage: err=%v resp=%+v", err, resp.Msg)
	}
	if got := configRowMap(t, st)[webaccess.KeySearchProviders]; got != "ollama,searxng" {
		t.Fatalf("enabled list after SetOrder = %q, want canonical ollama,searxng", got)
	}

	// A state write-back drops unknown ids the same way.
	if err := st.SetConfigValue(ctx, webaccess.KeySearchProviders, "searxng,bogus,ollama"); err != nil {
		t.Fatalf("reseed enabled list: %v", err)
	}
	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	if got := configRowMap(t, st)[webaccess.KeySearchProviders]; got != "searxng,ollama,brave" {
		t.Fatalf("enabled list after SetState = %q, want searxng,ollama,brave with bogus dropped", got)
	}
}

// Enabled=false and Aggregate=true in one request lands disable: the
// aggregate flag falls to false with the disable write.
func TestSetWebToolProviderStateDisableWinsOverAggregate(t *testing.T) {
	svc, st := seedConfigSvc(t)
	setWebToolProviderState(t, svc, "brave", boolPtr(true), boolPtr(true))
	setWebToolProviderState(t, svc, "brave", boolPtr(false), boolPtr(true))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetAggregate() {
		t.Fatalf("brave after disable+aggregate=true = %+v, want disabled aggregate false", brave)
	}
	rows := configRowMap(t, st)
	if rows[webaccess.ProviderAggregateConfigKey("brave")] != "false" {
		t.Fatalf("aggregate row = %q, want false (disable wins)", rows[webaccess.ProviderAggregateConfigKey("brave")])
	}
}

// A fresh install shows the duckduckgo default enabled, appending a new
// provider keeps it first, and disabling it writes an explicit empty
// row that disables every provider instead of resurrecting the default
func TestWebToolProvidersFreshDefaultAndDisableWritesEmptyRow(t *testing.T) {
	unsetSearchProvidersEnv(t)
	svc, st := seedConfigSvc(t)

	ddg := webToolProviderByID(listWebToolProviders(t, svc), "duckduckgo")
	if ddg == nil || !ddg.GetEnabled() || ddg.GetOrder() != 1 || !ddg.GetAggregate() {
		t.Fatalf("fresh duckduckgo = %+v, want enabled order 1 aggregate true", ddg)
	}
	if brave := webToolProviderByID(listWebToolProviders(t, svc), "brave"); brave.GetEnabled() {
		t.Fatalf("fresh brave = %+v, want disabled", brave)
	}

	// Enabling another provider appends it behind the default
	setWebToolProviderState(t, svc, "searxng", boolPtr(true), nil)
	if got := configRowMap(t, st)[webaccess.KeySearchProviders]; got != "duckduckgo,searxng" {
		t.Fatalf("enabled list after enabling searxng on fresh install = %q, want duckduckgo,searxng", got)
	}
	providers := listWebToolProviders(t, svc)
	if providers[0].GetId() != "duckduckgo" || providers[0].GetOrder() != 1 || providers[1].GetId() != "searxng" || providers[1].GetOrder() != 2 {
		t.Fatalf("order after fresh enable = %s(%d),%s(%d), want duckduckgo(1),searxng(2)", providers[0].GetId(), providers[0].GetOrder(), providers[1].GetId(), providers[1].GetOrder())
	}

	// Disabling the only default provider on a fresh install writes the
	// explicit empty row, and the list then shows nothing enabled
	svc2, st2 := seedConfigSvc(t)
	setWebToolProviderState(t, svc2, "duckduckgo", boolPtr(false), nil)
	row, present := configRowMap(t, st2)[webaccess.KeySearchProviders]
	if !present || row != "" {
		t.Fatalf("enabled list row after disabling the default = %q present=%v, want an explicit empty row", row, present)
	}
	for _, p := range listWebToolProviders(t, svc2) {
		if p.GetEnabled() || p.GetOrder() != 0 {
			t.Fatalf("provider %s after disabling the default = %+v, want disabled order 0", p.GetId(), p)
		}
	}
}

// An env var that is set but empty counts as unconfigured for provider
// resolution, so the duckduckgo default still applies on a fresh install
func TestWebToolProvidersEmptyEnvFallsBackToDefault(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	svc, _ := seedConfigSvc(t)
	ddg := webToolProviderByID(listWebToolProviders(t, svc), "duckduckgo")
	if ddg == nil || !ddg.GetEnabled() || ddg.GetOrder() != 1 {
		t.Fatalf("duckduckgo with empty env = %+v, want enabled order 1 via the default", ddg)
	}
}

// ListConfig shows the duckduckgo fallback while nothing is configured,
// an explicit empty override shows empty, and clearing the override
// returns to the fallback
func TestSearchProvidersConfigFallbackExplicitEmptyAndClear(t *testing.T) {
	unsetSearchProvidersEnv(t)
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	itemOf := func() *adminv1.ConfigItem {
		t.Helper()
		item := configByKey(listConfigItems(t, svc))[webaccess.KeySearchProviders]
		if item == nil {
			t.Fatal("WEB_TOOLS_SEARCH_PROVIDERS missing from ListConfig")
		}
		return item
	}

	fresh := itemOf()
	if fresh.GetValue() != "duckduckgo" || fresh.GetFallback() != "duckduckgo" {
		t.Fatalf("fresh search providers item = value %q fallback %q, want duckduckgo/duckduckgo", fresh.GetValue(), fresh.GetFallback())
	}
	if !strings.Contains(fresh.GetDescription(), "未设置时默认 DuckDuckGo") || !strings.Contains(fresh.GetDescription(), "空值表示不启用任何搜索源") {
		t.Fatalf("description = %q, want it to state the default and the empty-means-none rule", fresh.GetDescription())
	}

	resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{
		Key: webaccess.KeySearchProviders, Value: "",
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetConfig empty: err=%v resp=%+v", err, resp.Msg)
	}
	if got := itemOf().GetValue(); got != "" {
		t.Fatalf("explicit empty override value = %q, want empty", got)
	}

	resp, err = svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{
		Key: webaccess.KeySearchProviders, Clear: true,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetConfig clear: err=%v resp=%+v", err, resp.Msg)
	}
	if got := itemOf().GetValue(); got != "duckduckgo" {
		t.Fatalf("after clear value = %q, want the duckduckgo fallback again", got)
	}
}
