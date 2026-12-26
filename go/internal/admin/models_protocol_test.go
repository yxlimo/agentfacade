package admin

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// setupProtocolStore adds plat-proto (bases chat+responses, default chat)
// on top of the models fixture.
func setupProtocolStore(t *testing.T) *store.Store {
	t.Helper()
	st := setupModelsStore(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "plat-proto", Label: "Proto", Kind: "api",
		BaseURL:         "https://chat.example/v1",
		Bases:           map[string]string{"chat": "https://chat.example/v1", "responses": "https://responses.example/v1"},
		DefaultProtocol: "chat",
		CreatedAt:       now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert plat-proto: %v", err)
	}
	return st
}

func setOneOverride(t *testing.T, svc *service, platformID string, entry *adminv1.ModelOverride) {
	t.Helper()
	if _, err := svc.SetModelOverrides(context.Background(), connect.NewRequest(&adminv1.SetModelOverridesRequest{
		PlatformId: platformID, Overrides: []*adminv1.ModelOverride{entry},
	})); err != nil {
		t.Fatalf("SetModelOverrides(%s, %+v): %v", platformID, entry, err)
	}
}

func listOneOverride(t *testing.T, svc *service, platformID, modelID string) *adminv1.ModelOverride {
	t.Helper()
	list, err := svc.ListModelOverrides(context.Background(), connect.NewRequest(&adminv1.ListModelOverridesRequest{PlatformId: platformID}))
	if err != nil {
		t.Fatalf("ListModelOverrides: %v", err)
	}
	return findOverride(t, list.Msg.GetOverrides(), modelID)
}

// TestModelOverrideProtocolRoundTripTrimClearResolve pins the whole
// protocol chain: Set writes the trimmed protocol into the stored JSON,
// List reads it back, an empty protocol clears it, and the pipeline
// resolution entry point serves the override protocol with its own base
// and dialect while other models keep the platform default.
func TestModelOverrideProtocolRoundTripTrimClearResolve(t *testing.T) {
	st := setupProtocolStore(t)
	svc := &service{deps: Server{Token: "test", Providers: st}}
	ctx := context.Background()

	setOneOverride(t, svc, "plat-proto", &adminv1.ModelOverride{Id: "m1", Protocol: strPtr(" responses ")})

	got := listOneOverride(t, svc, "plat-proto", "m1")
	if got.Protocol == nil || got.GetProtocol() != "responses" {
		t.Fatalf("protocol round trip = %q (present=%v), want trimmed %q", got.GetProtocol(), got.Protocol != nil, "responses")
	}

	plat, found, err := st.GetPlatformFull(ctx, "plat-proto")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	rows, err := st.ListOverrides(ctx, "plat-proto")
	if err != nil {
		t.Fatalf("ListOverrides: %v", err)
	}
	if len(rows) != 1 || store.OverrideProtocolOf(rows[0].Data) != "responses" {
		t.Fatalf("stored override must carry JSON protocol for the pipeline and UpdatePlatform readers: %+v", rows)
	}
	res, err := store.ResolvePlatformProtocolForModel(plat, rows, "m1")
	if err != nil {
		t.Fatalf("ResolvePlatformProtocolForModel(m1): %v", err)
	}
	if res.Protocol != "responses" || res.BaseURL != "https://responses.example/v1" || res.Dialect != "responses" {
		t.Fatalf("m1 resolved = %+v, want responses protocol at its own base with responses dialect", res)
	}
	def, err := store.ResolvePlatformProtocolForModel(plat, rows, "other-model")
	if err != nil {
		t.Fatalf("ResolvePlatformProtocolForModel(other): %v", err)
	}
	if def.Protocol != "chat" || def.BaseURL != "https://chat.example/v1" || def.Dialect != "chat" {
		t.Fatalf("model without override resolved = %+v, want platform default chat", def)
	}

	// An explicitly empty protocol clears the stored one so the model
	// follows the platform default again.
	setOneOverride(t, svc, "plat-proto", &adminv1.ModelOverride{Id: "m1", Protocol: strPtr("")})
	got = listOneOverride(t, svc, "plat-proto", "m1")
	if got.Protocol != nil {
		t.Fatalf("empty protocol must clear the field, List shows %q", got.GetProtocol())
	}
	rows, err = st.ListOverrides(ctx, "plat-proto")
	if err != nil {
		t.Fatalf("ListOverrides after clear: %v", err)
	}
	if len(rows) != 1 || store.OverrideProtocolOf(rows[0].Data) != "" || strings.Contains(rows[0].Data, "protocol") {
		t.Fatalf("cleared override must not store a protocol field: %+v", rows)
	}
}

// TestModelOverrideProtocolInvalidRejected: a protocol the platform does
// not serve is refused with InvalidArgument and a dedicated machine code,
// whether the protocol is unknown to a bases-carrying platform, the
// platform row carries no bases, or the platform exists only as a plugin
// manifest. A bases-less plugin platform instead accepts known dialect keys, and a manifest platform without a protocol still accepts overrides.
func TestModelOverrideProtocolInvalidRejected(t *testing.T) {
	st := setupProtocolStore(t)
	svc := &service{deps: Server{Token: "test", Providers: st}}

	assertRejected := func(name string, s *service, platformID string, entry *adminv1.ModelOverride) {
		t.Run(name, func(t *testing.T) {
			_, err := s.SetModelOverrides(context.Background(), connect.NewRequest(&adminv1.SetModelOverridesRequest{
				PlatformId: platformID, Overrides: []*adminv1.ModelOverride{entry},
			}))
			if err == nil {
				t.Fatalf("SetModelOverrides accepted protocol %q on %s", entry.GetProtocol(), platformID)
			}
			if connect.CodeOf(err) != connect.CodeInvalidArgument {
				t.Fatalf("code = %v, want InvalidArgument (%v)", connect.CodeOf(err), err)
			}
			if got := billingInvalidCode(err); got != codeModelOverrideProtocolInvalid {
				t.Fatalf("machine code = %q, want %q", got, codeModelOverrideProtocolInvalid)
			}
		})
	}

	assertRejected("protocol not in bases", svc, "plat-proto",
		&adminv1.ModelOverride{Id: "m-bad", Protocol: strPtr("gemini")})
	assertRejected("platform row without bases", svc, "plat-1",
		&adminv1.ModelOverride{Id: "m-bad", Protocol: strPtr("chat")})

	manifestSvc := &service{deps: Server{Token: "test", Providers: st, Plugins: stubLister{
		plugins: []pluginrt.Plugin{{Manifest: pluginrt.Manifest{ID: "manifest-plat"}}},
	}}}
	assertRejected("manifest platform unknown dialect", manifestSvc, "manifest-plat",
		&adminv1.ModelOverride{Id: "m-bad", Protocol: strPtr("carrier-pigeon")})

	// The refused writes above must not have stored anything.
	list, err := svc.ListModelOverrides(context.Background(), connect.NewRequest(&adminv1.ListModelOverridesRequest{PlatformId: "plat-proto"}))
	if err != nil {
		t.Fatalf("ListModelOverrides: %v", err)
	}
	if len(list.Msg.GetOverrides()) != 0 {
		t.Fatalf("rejected protocol write stored rows: %+v", list.Msg.GetOverrides())
	}

	// The manifest path itself stays open for protocol-free overrides.
	setOneOverride(t, manifestSvc, "manifest-plat", &adminv1.ModelOverride{Id: "m-ok"})
	// A known dialect key is honored on a bases-less plugin platform.
	setOneOverride(t, manifestSvc, "manifest-plat", &adminv1.ModelOverride{Id: "m-dialect", Protocol: strPtr("responses")})
}

// TestModelOverrideProtocolBlocksBaseRemoval pins the UpdatePlatform side
// of the chain: deleting a base that an override protocol names is
// refused (PLATFORM_BASE_IN_USE) until the override stops naming it.
func TestModelOverrideProtocolBlocksBaseRemoval(t *testing.T) {
	st := setupProtocolStore(t)
	svc := &service{deps: Server{Token: "test", Providers: st}}
	ctx := context.Background()

	setOneOverride(t, svc, "plat-proto", &adminv1.ModelOverride{Id: "m1", Protocol: strPtr("responses")})

	plat, found, err := st.GetPlatformFull(ctx, "plat-proto")
	if err != nil || !found {
		t.Fatalf("GetPlatformFull: found=%v err=%v", found, err)
	}
	chatOnly := &adminv1.UpdatePlatformRequest{
		PrimaryId: plat.ID,
		Bases:     &adminv1.PlatformBases{Items: map[string]string{"chat": "https://chat.example/v1"}},
	}
	_, err = svc.UpdatePlatform(ctx, connect.NewRequest(chatOnly))
	if err == nil {
		t.Fatal("UpdatePlatform deleted a base still named by an override protocol")
	}
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("code = %v, want FailedPrecondition (%v)", connect.CodeOf(err), err)
	}
	if got := billingInvalidCode(err); got != codePlatformBaseInUse {
		t.Fatalf("machine code = %q, want %q", got, codePlatformBaseInUse)
	}
	after, _, err := st.GetPlatformFull(ctx, "plat-proto")
	if err != nil {
		t.Fatalf("GetPlatformFull after refused update: %v", err)
	}
	if _, ok := after.Bases["responses"]; !ok {
		t.Fatalf("refused base removal still changed bases: %v", after.Bases)
	}

	// Clearing the override protocol releases the base.
	setOneOverride(t, svc, "plat-proto", &adminv1.ModelOverride{Id: "m1"})
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(chatOnly)); err != nil {
		t.Fatalf("UpdatePlatform after clearing override protocol: %v", err)
	}
	after, _, err = st.GetPlatformFull(ctx, "plat-proto")
	if err != nil {
		t.Fatalf("GetPlatformFull after update: %v", err)
	}
	if _, ok := after.Bases["responses"]; ok {
		t.Fatalf("responses base should be gone after release: %v", after.Bases)
	}
}

// TestPluginPlatformDialectKeyResolution pins the bases-less plugin path:
// a plugin row (PluginID set, no bases) resolves its default dialect key
// and per-model dialect-key overrides at the row base, while an api row
// with a stray default key still errors as not-in-bases.
func TestPluginPlatformDialectKeyResolution(t *testing.T) {
	now := time.Now()
	pluginRow := store.PlatformRow{
		RouteAddress: "plat-plugin", Label: "Plug", Kind: "plugkind",
		PluginID: "plug-a", BaseURL: "https://plug.example/v1",
		DefaultProtocol: "anthropic",
		CreatedAt:       now, UpdatedAt: now,
	}
	res, err := store.ResolvePlatformProtocol(pluginRow, "")
	if err != nil {
		t.Fatalf("plugin default dialect resolve: %v", err)
	}
	if res.Dialect != "anthropic" || res.BaseURL != "https://plug.example/v1" {
		t.Fatalf("plugin default resolve = %+v, want anthropic at row base", res)
	}
	res, err = store.ResolvePlatformProtocol(pluginRow, "gemini")
	if err != nil {
		t.Fatalf("plugin override dialect resolve: %v", err)
	}
	if res.Dialect != "gemini" {
		t.Fatalf("plugin override resolve dialect = %q, want gemini", res.Dialect)
	}
	if _, err := store.ResolvePlatformProtocol(pluginRow, "carrier-pigeon"); err != nil {
		t.Fatalf("unknown dialect key must fall back to default, got err %v", err)
	} else if res2, _ := store.ResolvePlatformProtocol(pluginRow, "carrier-pigeon"); res2.Dialect != "anthropic" {
		t.Fatalf("unknown dialect key resolve = %+v, want anthropic default", res2)
	}
	apiRow := pluginRow
	apiRow.RouteAddress = "plat-api"
	apiRow.PluginID = ""
	if _, err := store.ResolvePlatformProtocol(apiRow, ""); err == nil {
		t.Fatal("api row default key outside bases must error")
	}
}
