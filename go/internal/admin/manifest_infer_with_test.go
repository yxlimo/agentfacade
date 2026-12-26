package admin

import (
	"context"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

type manifestPluginLister struct {
	manifests []pluginrt.Manifest
}

func (l manifestPluginLister) List() []pluginrt.Plugin {
	out := make([]pluginrt.Plugin, 0, len(l.manifests))
	for _, m := range l.manifests {
		out = append(out, pluginrt.Plugin{Manifest: m, State: pluginrt.StateActive})
	}
	return out
}

func (l manifestPluginLister) CapabilitiesOf(string) []pluginrt.Capability { return nil }

func (l manifestPluginLister) PluginStateOf(string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}

func (l manifestPluginLister) SetPluginEnabled(context.Context, string, bool) error { return nil }

func seedManifestSessionPlatform(t *testing.T, st *store.Store, ctx context.Context, pluginID, kind string) string {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: pluginID, Label: pluginID, Kind: kind,
		PluginID: pluginID, PluginIDs: []string{pluginID},
		BaseURL: "https://" + pluginID + ".example/v1",
		Models:  `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform %s: %v", pluginID, err)
	}
	acctID := "acct-" + pluginID
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: acctID, Platform: pluginID, Alias: acctID, Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider %s: %v", acctID, err)
	}
	return acctID
}

func TestManifestSessionKindsListAccountsMatchPipeline(t *testing.T) {

	now := time.Now().UnixMilli()
	future := now + int64(time.Hour/time.Millisecond)
	past := now - int64(time.Hour/time.Millisecond)

	for _, tc := range []struct {
		pluginID, kind string
	}{
		{"qoder-cn", "qoder-cn"},
		{"workbuddy", "workbuddy-ai"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			st, c := openOrderTestStore(t)
			acctID := seedManifestSessionPlatform(t, st, c, tc.pluginID, tc.kind)
			manifests := []pluginrt.Manifest{{
				ID:        tc.pluginID,
				Platforms: []pluginrt.PlatformEntry{{Kind: tc.kind, InferWith: "session"}},
			}}
			svc := NewService(Server{Providers: st, Plugins: manifestPluginLister{manifests: manifests}})

			setSession := func(data string) {
				t.Helper()
				if data == "" {
					if _, err := st.DeleteSecret(c, "session:provider:"+acctID); err != nil {
						t.Fatalf("DeleteSecret: %v", err)
					}
					return
				}
				if err := st.UpsertSecret(c, "session:provider:"+acctID, "session", data); err != nil {
					t.Fatalf("UpsertSecret: %v", err)
				}
			}
			rows, err := st.ListProviders(c)
			if err != nil {
				t.Fatalf("ListProviders: %v", err)
			}
			form := pipeline.InferWithForRow(manifests, rows[0])
			if form != "session" {
				t.Fatalf("inferWith = %q, want session", form)
			}

			for _, state := range []struct {
				name, data, status, verdict string
			}{
				{"usable", fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, future), statusUsable, "ok"},
				{"missing", "", statusMissing, "missing"},
				{"expired", fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, past), statusExpired, "expired"},
			} {
				t.Run(state.name, func(t *testing.T) {
					setSession(state.data)
					resp, err := svc.ListAccounts(c, connect.NewRequest(&adminv1.ListAccountsRequest{}))
					if err != nil {
						t.Fatalf("ListAccounts: %v", err)
					}
					var acc *adminv1.Account
					for _, a := range resp.Msg.GetAccounts() {
						if a.GetId() == acctID {
							acc = a
							break
						}
					}
					if acc == nil {
						t.Fatalf("account %s missing from ListAccounts", acctID)
					}
					if acc.GetStatus() != state.status {
						t.Fatalf("ListAccounts status = %q, want %q (detail=%q)", acc.GetStatus(), state.status, acc.GetDetail())
					}
					verdict := pipeline.CredentialVerdictOf(c, st, form, acctID, now)
					if verdict != state.verdict {
						t.Fatalf("pipeline verdict = %q, want %q", verdict, state.verdict)
					}
					creds, err := svc.accountCredentials(c, st, rows[0])
					if err != nil {
						t.Fatalf("accountCredentials: %v", err)
					}
					if len(creds) != 1 || creds[0].Kind != "session" || !creds[0].Inference {
						t.Fatalf("credential slots = %+v, want one inference session slot", creds)
					}
				})
			}
		})
	}
}

func TestAPIKeyInferWithIgnoresOAuthSessionOnly(t *testing.T) {
	st, ctx := openOrderTestStore(t)
	now := time.Now()
	acctID := "acct-opencode"
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "og-plat", Label: "og-plat", Kind: "responses",
		BaseURL: "https://opencode.ai/inference/go/openai/v1",
		Models:  `{"items":["m"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: acctID, Platform: "og-plat", Alias: acctID, Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	manifests := []pluginrt.Manifest{{
		ID: "opencode-go",
		Quota: &pluginrt.QuotaManifest{
			BaseURLs:  []string{"https://opencode.ai/inference/go/openai/v1"},
			InferWith: "api_key",
		},
	}}
	svc := NewService(Server{Providers: st, Plugins: manifestPluginLister{manifests: manifests}})
	if err := st.UpsertSecret(ctx, "session:provider:"+acctID, "session", `{"accessToken":"oauth-tok"}`); err != nil {
		t.Fatalf("UpsertSecret: %v", err)
	}
	resp, err := svc.ListAccounts(ctx, connect.NewRequest(&adminv1.ListAccountsRequest{}))
	if err != nil {
		t.Fatalf("ListAccounts: %v", err)
	}
	if len(resp.Msg.GetAccounts()) != 1 || resp.Msg.GetAccounts()[0].GetStatus() != statusMissing {
		t.Fatalf("api_key account with only an OAuth session = %+v, want missing", resp.Msg.GetAccounts())
	}
}

func TestSetProviderKeysRejectsManifestSessionKinds(t *testing.T) {

	for _, tc := range []struct {
		pluginID, kind string
	}{
		{"qoder-cn", "qoder-cn"},
		{"workbuddy", "workbuddy-ai"},
	} {
		st, c := openOrderTestStore(t)
		acctID := seedManifestSessionPlatform(t, st, c, tc.pluginID, tc.kind)
		manifests := []pluginrt.Manifest{{
			ID:        tc.pluginID,
			Platforms: []pluginrt.PlatformEntry{{Kind: tc.kind, InferWith: "session"}},
		}}
		svc := NewService(Server{Providers: st, Plugins: manifestPluginLister{manifests: manifests}})
		_, err := svc.SetProviderKeys(c, connect.NewRequest(&adminv1.SetProviderKeysRequest{
			UpstreamId: acctID, Keys: []string{"not-a-real-credential"},
		}))
		if err == nil {
			t.Fatalf("%s SetProviderKeys should be rejected", tc.kind)
		}
		if connect.CodeOf(err) != connect.CodeFailedPrecondition {
			t.Fatalf("%s SetProviderKeys code = %v, want FailedPrecondition", tc.kind, connect.CodeOf(err))
		}
		if ce, ok := err.(*connect.Error); !ok || ce.Meta().Get(buddyErrorHeader) != codeAccountTakesNoKey {
			t.Fatalf("%s SetProviderKeys machine code = %v, want %s", tc.kind, err, codeAccountTakesNoKey)
		}
		if _, found, _ := st.GetSecret(c, "key:provider:"+acctID+":key"); found {
			t.Fatalf("%s SetProviderKeys must not write a key slot", tc.kind)
		}
	}
}

func TestAggregateCatalogReachabilityUsesManifestInferWith(t *testing.T) {

	now := time.Now()
	future := now.Add(time.Hour).UnixMilli()
	st, c := openOrderTestStore(t)
	qAcct := seedManifestSessionPlatform(t, st, c, "qoder-cn", "qoder-cn")
	wAcct := seedManifestSessionPlatform(t, st, c, "workbuddy", "workbuddy-ai")
	if err := st.SaveAggregateModel(c, store.AggregateModelRow{
		ID: "pub-qoder-cn", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "qoder-cn", UpstreamModel: "m", Weight: 10, Enabled: true}},
	}); err != nil {
		t.Fatalf("SaveAggregateModel qoder-cn: %v", err)
	}
	if err := st.SaveAggregateModel(c, store.AggregateModelRow{
		ID: "pub-workbuddy-ai", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "workbuddy", UpstreamModel: "m", Weight: 10, Enabled: true}},
	}); err != nil {
		t.Fatalf("SaveAggregateModel workbuddy-ai: %v", err)
	}
	manifests := []pluginrt.Manifest{
		{ID: "qoder-cn", Platforms: []pluginrt.PlatformEntry{{Kind: "qoder-cn", InferWith: "session"}}},
		{ID: "workbuddy", Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy-ai", InferWith: "session"}}},
	}
	svc := NewService(Server{Providers: st, Plugins: manifestPluginLister{manifests: manifests}})
	session := fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, future)
	for _, id := range []string{qAcct, wAcct} {
		if err := st.UpsertSecret(c, "session:provider:"+id, "session", session); err != nil {
			t.Fatalf("UpsertSecret %s: %v", id, err)
		}
	}
	ids := map[string]bool{}
	for _, e := range svc.ListAggregateCatalog(c) {
		ids[e.ID] = true
	}
	if !ids["pub-qoder-cn"] || !ids["pub-workbuddy-ai"] {
		t.Fatalf("aggregate catalog missing session-kind models: %v", ids)
	}
	for _, id := range []string{qAcct, wAcct} {
		if _, err := st.DeleteSecret(c, "session:provider:"+id); err != nil {
			t.Fatalf("DeleteSecret %s: %v", id, err)
		}
	}
	ids = map[string]bool{}
	for _, e := range svc.ListAggregateCatalog(c) {
		ids[e.ID] = true
	}
	if ids["pub-qoder-cn"] || ids["pub-workbuddy-ai"] {
		t.Fatalf("aggregate catalog still publishes models without session credentials: %v", ids)
	}
}
