package admin

import (
	"context"
	"errors"
	"os"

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

func providerIDsOf(providers []*adminv1.WebToolProvider) []string {
	out := make([]string, 0, len(providers))
	for _, p := range providers {
		out = append(out, p.GetId())
	}
	return out
}

// webToolProviderRowByID reads the raw table row so tests can assert what a
// write actually persisted instead of only what a later List resolves.
func webToolProviderRowByID(t *testing.T, st *store.Store, id string) store.WebToolProviderRow {
	t.Helper()
	rows, err := st.ListWebToolProviders(context.Background())
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	for _, r := range rows {
		if r.ID == id {
			return r
		}
	}
	t.Fatalf("web_tool_provider row %q missing", id)
	return store.WebToolProviderRow{}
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

func addWebToolProvider(t *testing.T, svc *service, id string) {
	t.Helper()
	resp, err := svc.AddWebToolProvider(context.Background(), connect.NewRequest(&adminv1.AddWebToolProviderRequest{Id: id}))
	if err != nil {
		t.Fatalf("AddWebToolProvider %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("AddWebToolProvider %s not ok: %q", id, resp.Msg.GetMessage())
	}
}

func removeWebToolProvider(t *testing.T, svc *service, id string) {
	t.Helper()
	resp, err := svc.RemoveWebToolProvider(context.Background(), connect.NewRequest(&adminv1.RemoveWebToolProviderRequest{Id: id}))
	if err != nil {
		t.Fatalf("RemoveWebToolProvider %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("RemoveWebToolProvider %s not ok: %q", id, resp.Msg.GetMessage())
	}
}

func listWebToolProviderTemplates(t *testing.T, svc *service) []*adminv1.WebToolProviderTemplate {
	t.Helper()
	resp, err := svc.ListWebToolProviderTemplates(context.Background(), connect.NewRequest(&adminv1.ListWebToolProviderTemplatesRequest{}))
	if err != nil {
		t.Fatalf("ListWebToolProviderTemplates: %v", err)
	}
	return resp.Msg.GetTemplates()
}

func templateIDsOf(templates []*adminv1.WebToolProviderTemplate) []string {
	out := make([]string, 0, len(templates))
	for _, tpl := range templates {
		out = append(out, tpl.GetId())
	}
	return out
}

func webToolProviderTemplateByID(templates []*adminv1.WebToolProviderTemplate, id string) *adminv1.WebToolProviderTemplate {
	for _, tpl := range templates {
		if tpl.GetId() == id {
			return tpl
		}
	}
	return nil
}

// webToolProviderRowPresent reports whether a raw added row exists for id,
// without failing the test when it does not.
func webToolProviderRowPresent(t *testing.T, st *store.Store, id string) bool {
	t.Helper()
	rows, err := st.ListWebToolProviders(context.Background())
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	for _, r := range rows {
		if r.ID == id {
			return true
		}
	}
	return false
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
	// A fresh install lists only the six seeded added rows, enabled first
	// in their declared order. Every other template provider is absent
	// from the list (and from the table) until it is added.
	defaults := webaccess.DefaultEnabledSearchProvidersList()
	if len(providers) != len(defaults) {
		t.Fatalf("fresh providers = %d (%v), want only the %d added defaults", len(providers), providerIDsOf(providers), len(defaults))
	}
	for i, id := range defaults {
		p := providers[i]
		if p.GetId() != id || !p.GetEnabled() || p.GetOrder() != int32(i+1) || !p.GetAggregate() {
			t.Fatalf("fresh provider %d = %+v, want %s enabled order %d aggregate true", i, p, id, i+1)
		}
	}
	if webToolProviderRowPresent(t, st, "brave") {
		t.Fatal("brave template materialised as a row on a fresh install")
	}
	// The template catalogue carries the whole active catalogue in
	// descriptor order regardless of the table.
	templates := listWebToolProviderTemplates(t, svc)
	if len(templates) != len(descriptors) {
		t.Fatalf("templates = %d, want catalogue %d", len(templates), len(descriptors))
	}
	for i, d := range descriptors {
		if templates[i].GetId() != d.ID || templates[i].GetLabel() != d.Label {
			t.Fatalf("template %d = %s/%s, want catalogue %s/%s", i, templates[i].GetId(), templates[i].GetLabel(), d.ID, d.Label)
		}
	}

	addWebToolProvider(t, svc, "brave")
	addWebToolProvider(t, svc, "tavily")
	providers = listWebToolProviders(t, svc)
	if providers[0].GetId() != "exa" || providers[0].GetOrder() != 1 || !providers[0].GetAggregate() {
		t.Fatalf("first provider = %+v, want exa order 1 aggregate true", providers[0])
	}
	if providers[5].GetId() != "duckduckgo" || providers[5].GetOrder() != 6 || !providers[5].GetAggregate() {
		t.Fatalf("sixth provider = %+v, want duckduckgo order 6 aggregate true", providers[5])
	}
	if providers[6].GetId() != "brave" || providers[6].GetOrder() != 7 || !providers[6].GetAggregate() {
		t.Fatalf("seventh provider = %+v, want brave order 7 aggregate true", providers[6])
	}
	if providers[7].GetId() != "tavily" || providers[7].GetOrder() != 8 || len(providers[7].GetCapabilities()) == 0 {
		t.Fatalf("eighth provider = %+v, want tavily order 8 with capabilities", providers[7])
	}

	// Aggregation is its own switch on an enabled provider.
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(false))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 7 {
		t.Fatalf("brave after aggregate off = %+v, want enabled order 7 aggregate false", brave)
	}

	// Disabling removes the provider from the aggregation set, so a later
	// re-enable without an explicit aggregate value stays opted out. The
	// disabled row stays in the list.
	setWebToolProviderState(t, svc, "brave", boolPtr(false), nil)
	providers = listWebToolProviders(t, svc)
	brave = webToolProviderByID(providers, "brave")
	if brave == nil || brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 0 {
		t.Fatalf("brave after disable = %+v, want disabled order 0 aggregate false still listed", brave)
	}
	if providers[len(providers)-1].GetId() != "brave" {
		t.Fatalf("disabled brave should sort after enabled rows, list = %v", providerIDsOf(providers))
	}
	setWebToolProviderState(t, svc, "brave", boolPtr(true), nil)
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetAggregate() || brave.GetOrder() != 8 {
		t.Fatalf("brave after re-enable = %+v, want enabled order 8 aggregate still false", brave)
	}
	setWebToolProviderState(t, svc, "brave", nil, boolPtr(true))
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetAggregate() {
		t.Fatalf("brave after explicit aggregate on = %+v, want aggregate true", brave)
	}

	// Provider state is table-only state: ListConfig must not project
	// the old WEB_TOOLS_SEARCH_PROVIDERS key at all, and the panel order
	// above is what the table holds.
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: WebToolsPluginID, Source: "test:web-tools", State: "active", Manifest: "{}", UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("登记 web-tools: %v", err)
	}
	if item := configByKey(listConfigItems(t, svc))[webaccess.KeySearchProviders]; item != nil {
		t.Fatalf("WEB_TOOLS_SEARCH_PROVIDERS must not be projected, got %+v", item)
	}
	if row := webToolProviderRowByID(t, st, "brave"); !row.Enabled || row.SortOrder != 8 {
		t.Fatalf("brave table row = %+v, want enabled sort_order 8", row)
	}
}

func TestWebToolProvidersEnvDoesNotOverrideTable(t *testing.T) {
	svc, st := seedConfigSvc(t)
	t.Setenv(webaccess.KeySearchProviders, "tavily")
	t.Setenv(webaccess.ProviderAggregateConfigKey("exa"), "false")
	exa := webToolProviderByID(listWebToolProviders(t, svc), "exa")
	if exa == nil || !exa.GetEnabled() || exa.GetOrder() != 1 || !exa.GetAggregate() {
		t.Fatalf("exa with env set = %+v, want table default enabled order 1 aggregate true (env ignored)", exa)
	}
	if tavily := webToolProviderByID(listWebToolProviders(t, svc), "tavily"); tavily != nil {
		t.Fatalf("tavily = %+v, want not added (env list ignored)", tavily)
	}
	// Writes keep working with the env vars present: no env pinning exists.
	addWebToolProvider(t, svc, "tavily")
	if row := webToolProviderRowByID(t, st, "tavily"); !row.Enabled || row.SortOrder != 7 {
		t.Fatalf("tavily table row after add under env = %+v, want enabled sort_order 7", row)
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

// A catalogue id with no added row cannot be state-written into existence:
// SetState answers NOT_ADDED and writes no row. This is the write that the
// old upsert-based face silently accepted by resurrecting template rows.
func TestSetWebToolProviderStateNotAdded(t *testing.T) {
	svc, st := seedConfigSvc(t)
	_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Enabled: boolPtr(true),
	}))
	if err == nil {
		t.Fatal("SetState on a not-added provider should fail")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInvalidArgument || buddy != codeWebToolProviderNotAdded {
		t.Fatalf("error = code %v buddy %q, want invalid argument + %s", code, buddy, codeWebToolProviderNotAdded)
	}
	if webToolProviderRowPresent(t, st, "brave") {
		t.Fatal("SetState on a not-added provider resurrected a brave row")
	}
}

// Add validates against the active template catalogue, a second add of the
// same id is already-added, and Remove of a provider with no row (added
// or not, known or unknown) is not-added.
func TestAddAndRemoveWebToolProviderErrors(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()

	_, err := svc.AddWebToolProvider(ctx, connect.NewRequest(&adminv1.AddWebToolProviderRequest{Id: "nope"}))
	if err == nil {
		t.Fatal("add of an unknown id should fail")
	}
	if code, buddy := buddyErrorCode(t, err); code != connect.CodeInvalidArgument || buddy != codeWebToolProviderUnknown {
		t.Fatalf("add unknown error = code %v buddy %q, want invalid argument + %s", code, buddy, codeWebToolProviderUnknown)
	}

	addWebToolProvider(t, svc, "brave")
	_, err = svc.AddWebToolProvider(ctx, connect.NewRequest(&adminv1.AddWebToolProviderRequest{Id: "brave"}))
	if err == nil {
		t.Fatal("second add of brave should fail")
	}
	if code, buddy := buddyErrorCode(t, err); code != connect.CodeInvalidArgument || buddy != codeWebToolProviderAlreadyAdded {
		t.Fatalf("duplicate add error = code %v buddy %q, want invalid argument + %s", code, buddy, codeWebToolProviderAlreadyAdded)
	}
	if got := webToolProviderRowByID(t, st, "brave"); !got.Enabled || got.SortOrder != 7 {
		t.Fatalf("brave row after duplicate add = %+v, want unchanged enabled order 7", got)
	}

	for _, id := range []string{"tavily", "nope"} {
		_, err := svc.RemoveWebToolProvider(ctx, connect.NewRequest(&adminv1.RemoveWebToolProviderRequest{Id: id}))
		if err == nil {
			t.Fatalf("remove of %q (no row) should fail", id)
		}
		if code, buddy := buddyErrorCode(t, err); code != connect.CodeInvalidArgument || buddy != codeWebToolProviderNotAdded {
			t.Fatalf("remove %q error = code %v buddy %q, want invalid argument + %s", id, code, buddy, codeWebToolProviderNotAdded)
		}
	}
}

// Removing an added row returns the provider to the template catalogue
// only: the row is gone from List and table, the remaining enabled orders
// renumber contiguously, and a later SetState cannot resurrect it.
func TestRemoveWebToolProviderReturnsToTemplatesAndRenumbers(t *testing.T) {
	svc, st := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	addWebToolProvider(t, svc, "tavily")

	removeWebToolProvider(t, svc, "parallel-mcp")
	providers := listWebToolProviders(t, svc)
	want := []string{"exa", "keenable", "anysearch", "degoog", "duckduckgo", "brave", "tavily"}
	if got := providerIDsOf(providers); len(got) != len(want) {
		t.Fatalf("list after remove = %v, want %v", got, want)
	} else {
		for i, id := range want {
			if got[i] != id || providers[i].GetOrder() != int32(i+1) {
				t.Fatalf("list after remove = %v orders, want %v with orders 1..%d", got, want, len(want))
			}
		}
	}
	if webToolProviderRowPresent(t, st, "parallel-mcp") {
		t.Fatal("parallel-mcp row survived removal")
	}
	if tpl := webToolProviderTemplateByID(listWebToolProviderTemplates(t, svc), "parallel-mcp"); tpl == nil {
		t.Fatal("removed parallel-mcp missing from the template catalogue")
	}
	if got := webToolProviderRowByID(t, st, "brave"); !got.Enabled || got.SortOrder != 6 {
		t.Fatalf("brave row after renumber = %+v, want enabled sort_order 6", got)
	}

	// The removed provider is a plain template again: SetState refuses it
	// and writes nothing back.
	_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "parallel-mcp", Enabled: boolPtr(true),
	}))
	if err == nil {
		t.Fatal("SetState on a removed provider should fail")
	}
	if _, buddy := buddyErrorCode(t, err); buddy != codeWebToolProviderNotAdded {
		t.Fatalf("SetState after remove buddy = %q, want %s", buddy, codeWebToolProviderNotAdded)
	}
	if webToolProviderRowPresent(t, st, "parallel-mcp") {
		t.Fatal("SetState resurrected the removed parallel-mcp row")
	}

	// Re-adding appends at the end again.
	addWebToolProvider(t, svc, "parallel-mcp")
	providers = listWebToolProviders(t, svc)
	if last := providers[len(providers)-1]; last.GetId() != "parallel-mcp" || last.GetOrder() != 8 || !last.GetEnabled() || !last.GetAggregate() {
		t.Fatalf("re-added parallel-mcp = %+v, want enabled aggregate order 8 last", last)
	}
}
func TestSetWebToolProviderOrderValidation(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	addWebToolProvider(t, svc, "tavily")
	// The six fresh defaults are part of the enabled set alongside brave
	// and tavily, so a valid permutation must carry all eight
	valid := []string{"brave", "tavily", "exa", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"}
	resp, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{
		Ids: valid,
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("valid order: err=%v resp=%+v", err, resp.Msg)
	}
	providers := listWebToolProviders(t, svc)
	for i, want := range valid {
		if providers[i].GetId() != want {
			t.Fatalf("order after reorder = %v, want %v", providerIDsOf(providers[:len(valid)]), valid)
		}
	}

	invalid := map[string][]string{
		"duplicate": {"exa", "exa", "brave", "tavily", "parallel-mcp", "keenable", "anysearch", "degoog"},
		"missing":   {"exa", "brave"},
		"unknown":   {"exa", "brave", "tavily", "parallel-mcp", "keenable", "anysearch", "degoog", "nope"},
		"disabled":  {"exa", "brave", "tavily", "parallel-mcp", "keenable", "anysearch", "degoog", "searxng"},
		"not-added": {"exa", "brave", "tavily", "parallel-mcp", "keenable", "anysearch", "degoog", "ollama"},
		"empty":     {},
		"blank":     {"exa", "", "tavily", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"},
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
	if providers[0].GetId() != "brave" {
		t.Fatalf("failed orders must not change state, first = %s", providers[0].GetId())
	}
}

type failingConfigStore struct {
	*store.Store
}

func (failingConfigStore) SetWebToolProviderStates(context.Context, []store.WebToolProviderRow) error {
	return errors.New("boom")
}

func TestWebToolProviderWriteFailed(t *testing.T) {
	_, st := seedConfigSvc(t)
	svc := &service{deps: Server{Token: "test", Providers: failingConfigStore{st}}}
	_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "exa", Enabled: boolPtr(false),
	}))
	if err == nil {
		t.Fatal("write failure should error")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInternal || buddy != codeWebToolProviderWriteFailed {
		t.Fatalf("error = code %v buddy %q, want internal + %s", code, buddy, codeWebToolProviderWriteFailed)
	}
}

// The two optional fields are independent on an added row: setting only
// aggregate on a disabled added provider stores the flag without enabling
// it, setting neither field changes nothing, and a no-field call on a
// not-added provider is still refused rather than a silent no-op.
func TestSetWebToolProviderStateAggregateOnlyAndNoop(t *testing.T) {
	svc, st := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	setWebToolProviderState(t, svc, "brave", boolPtr(false), nil)

	setWebToolProviderState(t, svc, "brave", nil, boolPtr(true))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave == nil || brave.GetEnabled() || brave.GetOrder() != 0 || brave.GetAggregate() {
		t.Fatalf("brave after aggregate-only on while disabled = %+v, want still disabled and not aggregating in the list", brave)
	}
	if row := webToolProviderRowByID(t, st, "brave"); !row.Aggregate {
		t.Fatalf("brave table row after aggregate-only on = %+v, want the flag stored though the list hides it while disabled", row)
	}

	// Both fields in one request apply together.
	setWebToolProviderState(t, svc, "brave", boolPtr(true), boolPtr(true))
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || !brave.GetAggregate() || brave.GetOrder() != 7 {
		t.Fatalf("brave after enable+aggregate = %+v, want enabled order 7 aggregate true", brave)
	}

	// Neither field: a no-op that leaves enabled state and order untouched.
	setWebToolProviderState(t, svc, "brave", nil, nil)
	brave = webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || !brave.GetAggregate() || brave.GetOrder() != 7 {
		t.Fatalf("brave after noop = %+v, want unchanged", brave)
	}
	_, err := svc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{Id: "tavily"}))
	if err == nil {
		t.Fatal("noop SetState on a not-added provider should fail")
	}
	if _, buddy := buddyErrorCode(t, err); buddy != codeWebToolProviderNotAdded {
		t.Fatalf("noop on not-added buddy = %q, want %s", buddy, codeWebToolProviderNotAdded)
	}
}

// Provider state keys are not config keys any more: ListConfig does not
// project them and SetConfig must refuse them, so no caller can resurrect
// the pre-table state through the generic config face. Aggregate changes
// go through SetWebToolProviderState.
func TestSetConfigRefusesProviderStateKeys(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	addWebToolProvider(t, svc, "tavily")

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
	if setConfig(aggKey, "false", false) {
		t.Fatalf("SetConfig %s should be refused", aggKey)
	}
	if setConfig(aggKey, "", true) {
		t.Fatalf("SetConfig clear %s should be refused", aggKey)
	}
	if setConfig(webaccess.KeySearchProviders, "brave", false) {
		t.Fatal("SetConfig WEB_TOOLS_SEARCH_PROVIDERS should be refused")
	}
	for _, key := range []string{aggKey, webaccess.KeySearchProviders} {
		if _, present := configRowMap(t, st)[key]; present {
			t.Fatalf("config row %s = %q, want no legacy row written", key, configRowMap(t, st)[key])
		}
	}
	items := configByKey(listConfigItems(t, svc))
	if items[aggKey] != nil || items[webaccess.KeySearchProviders] != nil {
		t.Fatalf("provider state keys must not appear in ListConfig")
	}
	// The table state is untouched by the refused writes.
	if tavily := webToolProviderByID(listWebToolProviders(t, svc), "tavily"); !tavily.GetEnabled() || !tavily.GetAggregate() {
		t.Fatalf("tavily after refused SetConfig writes = %+v, want enabled aggregate true", tavily)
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

// A state write is one bulk transaction: when it fails, nothing in the
// table changes — no half-applied enable, disable or order rewrite.
func TestWebToolProviderWriteFailureChangesNothing(t *testing.T) {
	svc, st := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	failingSvc := &service{deps: Server{Token: "test", Providers: failingConfigStore{st}}}
	_, err := failingSvc.SetWebToolProviderState(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderStateRequest{
		Id: "brave", Enabled: boolPtr(false),
	}))
	if err == nil {
		t.Fatal("bulk write failure should error")
	}
	code, buddy := buddyErrorCode(t, err)
	if code != connect.CodeInternal || buddy != codeWebToolProviderWriteFailed {
		t.Fatalf("error = code %v buddy %q, want internal + %s", code, buddy, codeWebToolProviderWriteFailed)
	}
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if !brave.GetEnabled() || brave.GetOrder() != 7 || !brave.GetAggregate() {
		t.Fatalf("brave after failed disable = %+v, want unchanged enabled order 7 aggregate true", brave)
	}
	row := webToolProviderRowByID(t, st, "brave")
	if !row.Enabled || row.SortOrder != 7 || !row.Aggregate {
		t.Fatalf("brave table row after failed disable = %+v, want enabled order 7 aggregate true", row)
	}
}

// Env vars carry no provider state: with WEB_TOOLS_SEARCH_PROVIDERS and an
// aggregate key present in the environment, panel writes still land in the
// table and the legacy config keys stay absent.
func TestWebToolProviderWritesIgnoreEnv(t *testing.T) {
	svc, st := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	addWebToolProvider(t, svc, "tavily")
	t.Setenv(webaccess.KeySearchProviders, "brave")
	t.Setenv(webaccess.ProviderAggregateConfigKey("brave"), "false")

	setWebToolProviderState(t, svc, "tavily", boolPtr(false), nil)
	resp, err := svc.SetWebToolProviderOrder(context.Background(), connect.NewRequest(&adminv1.SetWebToolProviderOrderRequest{
		Ids: []string{"brave", "exa", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"},
	}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetOrder under env = err %v resp %+v, want ok", err, resp.Msg)
	}
	providers := listWebToolProviders(t, svc)
	if providers[0].GetId() != "brave" || providers[0].GetOrder() != 1 || !providers[0].GetAggregate() {
		t.Fatalf("first provider after env-era writes = %+v, want brave order 1 aggregate true (env aggregate ignored)", providers[0])
	}
	rows := configRowMap(t, st)
	if _, present := rows[webaccess.KeySearchProviders]; present {
		t.Fatalf("legacy enabled list row = %q, want absent", rows[webaccess.KeySearchProviders])
	}
	if _, present := rows[webaccess.ProviderAggregateConfigKey("brave")]; present {
		t.Fatalf("legacy aggregate row = %q, want absent", rows[webaccess.ProviderAggregateConfigKey("brave")])
	}
}

// Legacy config-key migration is covered at the store layer
// (TestLegacyConfigMigratesIntoAddedRows), because the one-time migration
// runs inside store.Migrate before any admin service exists. No admin read
// path replays it.

// Enabled=false and Aggregate=true in one request lands disable: the
// aggregate flag falls to false with the disable write.
func TestSetWebToolProviderStateDisableWinsOverAggregate(t *testing.T) {
	svc, st := seedConfigSvc(t)
	addWebToolProvider(t, svc, "brave")
	setWebToolProviderState(t, svc, "brave", boolPtr(false), boolPtr(true))
	brave := webToolProviderByID(listWebToolProviders(t, svc), "brave")
	if brave.GetEnabled() || brave.GetAggregate() {
		t.Fatalf("brave after disable+aggregate=true = %+v, want disabled aggregate false", brave)
	}
	if row := webToolProviderRowByID(t, st, "brave"); row.Enabled || row.Aggregate {
		t.Fatalf("brave table row = %+v, want disabled aggregate false (disable wins)", row)
	}
}

// A fresh install seeds the six zero-credential defaults enabled in the
// table, appending a new provider keeps them first, and disabling every
// provider sticks: the all-disabled table never resurrects the defaults.
func TestWebToolProvidersFreshDefaultsSeededAndDisableAllSticks(t *testing.T) {
	svc, st := seedConfigSvc(t)

	providers := listWebToolProviders(t, svc)
	for i, id := range webaccess.DefaultEnabledSearchProviders {
		p := providers[i]
		if p.GetId() != id || !p.GetEnabled() || p.GetOrder() != int32(i+1) || !p.GetAggregate() {
			t.Fatalf("fresh provider %d = %+v, want %s enabled order %d aggregate true", i, p, id, i+1)
		}
	}
	if brave := webToolProviderByID(providers, "brave"); brave != nil {
		t.Fatalf("fresh brave = %+v, want not added (absent from the list)", brave)
	}
	if row := webToolProviderRowByID(t, st, "exa"); !row.Enabled || row.SortOrder != 1 || !row.Aggregate {
		t.Fatalf("fresh exa table row = %+v, want enabled sort_order 1 aggregate true", row)
	}

	// Enabling another provider appends it behind the defaults
	addWebToolProvider(t, svc, "searxng")
	providers = listWebToolProviders(t, svc)
	if providers[5].GetId() != "duckduckgo" || providers[5].GetOrder() != 6 || providers[6].GetId() != "searxng" || providers[6].GetOrder() != 7 {
		t.Fatalf("order after fresh enable = %s(%d),%s(%d), want duckduckgo(6),searxng(7)", providers[5].GetId(), providers[5].GetOrder(), providers[6].GetId(), providers[6].GetOrder())
	}

	// Disabling every enabled provider leaves an all-disabled table; the
	// next sync must not resurrect the seeded defaults.
	svc2, st2 := seedConfigSvc(t)
	for _, id := range webaccess.DefaultEnabledSearchProviders {
		setWebToolProviderState(t, svc2, id, boolPtr(false), nil)
	}
	for _, p := range listWebToolProviders(t, svc2) {
		if p.GetEnabled() || p.GetOrder() != 0 {
			t.Fatalf("provider %s after disabling all defaults = %+v, want disabled order 0", p.GetId(), p)
		}
	}
	for _, r := range func() []store.WebToolProviderRow {
		rows, err := st2.ListWebToolProviders(context.Background())
		if err != nil {
			t.Fatalf("ListWebToolProviders: %v", err)
		}
		return rows
	}() {
		if r.Enabled {
			t.Fatalf("table row %s after disabling all = %+v, want disabled", r.ID, r)
		}
	}
	for _, p := range listWebToolProviders(t, svc2) {
		if p.GetEnabled() {
			t.Fatalf("provider %s resurrected on re-list = %+v, want still disabled", p.GetId(), p)
		}
	}
}

// An env var that is set but empty carries no provider state either: the
// table defaults apply unchanged.
func TestWebToolProvidersEmptyEnvStillUsesTableDefaults(t *testing.T) {
	t.Setenv(webaccess.KeySearchProviders, "")
	svc, _ := seedConfigSvc(t)
	ddg := webToolProviderByID(listWebToolProviders(t, svc), "duckduckgo")
	if ddg == nil || !ddg.GetEnabled() || ddg.GetOrder() != 6 {
		t.Fatalf("duckduckgo with empty env = %+v, want enabled order 6 via the table defaults", ddg)
	}
}

// The startup seed syncs the built-in catalogue into the table, and the
// old WEB_TOOLS_SEARCH_PROVIDERS key never appears in ListConfig nor
// accepts SetConfig writes.
func TestSearchProvidersKeyAbsentAfterStartupSeed(t *testing.T) {
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
	}
	// The retained startup hook runs after plugin scan and registration in
	// cmd/server and writes no provider rows; drive it directly here.
	if err := svc.SeedWebToolProviderCatalogueAtStartup(ctx); err != nil {
		t.Fatalf("SeedWebToolProviderCatalogueAtStartup: %v", err)
	}
	if item := configByKey(listConfigItems(t, svc))[webaccess.KeySearchProviders]; item != nil {
		t.Fatalf("WEB_TOOLS_SEARCH_PROVIDERS projected into ListConfig: %+v", item)
	}
	if row := webToolProviderRowByID(t, st, "exa"); !row.Enabled || row.SortOrder != 1 {
		t.Fatalf("exa table row after startup seed = %+v, want enabled sort_order 1", row)
	}
	resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{
		Key: webaccess.KeySearchProviders, Value: "",
	}))
	if err != nil {
		t.Fatalf("SetConfig search providers: %v", err)
	}
	if resp.Msg.GetOk() {
		t.Fatal("SetConfig WEB_TOOLS_SEARCH_PROVIDERS should be refused")
	}
	if _, present := configRowMap(t, st)[webaccess.KeySearchProviders]; present {
		t.Fatal("refused SetConfig must not write a legacy config row")
	}
}
