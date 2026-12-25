package admin

import (
	"context"
	"errors"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// allProviderPoliciesForTest is the full optional-policy set every
// existing platform must offer (TS platformPolicies)
var allProviderPoliciesForTest = []adminv1.ProviderPolicy{
	adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE,
	adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK,
	adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST,
}

func assertUpstreamPolicy(t *testing.T, up *adminv1.Upstream, want adminv1.ProviderPolicy, wantAccounts int32) {
	t.Helper()
	if up == nil {
		t.Fatal("upstream missing from ListUpstreams")
	}
	if up.GetAccountCount() != wantAccounts {
		t.Fatalf("%s: accountCount = %d, want %d", up.GetId(), up.GetAccountCount(), wantAccounts)
	}
	if up.GetPolicy() != want {
		t.Fatalf("%s: policy = %v, want %v", up.GetId(), up.GetPolicy(), want)
	}
	got := up.GetPolicies()
	if len(got) != len(allProviderPoliciesForTest) {
		t.Fatalf("%s: policies = %v, want all three %v", up.GetId(), got, allProviderPoliciesForTest)
	}
	for i, wantP := range allProviderPoliciesForTest {
		if got[i] != wantP {
			t.Fatalf("%s: policies[%d] = %v, want %v (all %v)", up.GetId(), i, got[i], wantP, got)
		}
	}
}

// TestListUpstreamsCarriesPlatformPolicy pins the read projection of
// platform_policy: the stored word reaches Upstream.policy and every
// upstream carries all three optional policies so the panel can offer
// a choice on a multi-account platform instead of reporting none
func TestListUpstreamsCarriesPlatformPolicy(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now().UTC()

	seedAccount := func(id, platform string) {
		t.Helper()
		if err := st.UpsertProvider(ctx, store.ProviderRow{
			ID: id, Platform: platform, Kind: "openai",
			Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("insert account %s: %v", id, err)
		}
	}
	seedPlatform := func(route string) {
		t.Helper()
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: route, Label: route,
			BaseURL: "https://api.example.com/v1", Kind: "openai",
			Models: "[]", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("insert platform %s: %v", route, err)
		}
	}

	// Platform-row path with a stored fallback policy and two accounts
	seedPlatform("plat-fallback")
	seedAccount("fb-acc-1", "plat-fallback")
	seedAccount("fb-acc-2", "plat-fallback")
	if err := st.SetPlatformPolicy(ctx, "plat-fallback", "fallback"); err != nil {
		t.Fatalf("SetPlatformPolicy fallback: %v", err)
	}

	// Legacy account-only path (no platform row) with expiry_first
	seedAccount("exp-acc-1", "legacy-expiry")
	seedAccount("exp-acc-2", "legacy-expiry")
	if err := st.SetPlatformPolicy(ctx, "legacy-expiry", "expiry_first"); err != nil {
		t.Fatalf("SetPlatformPolicy expiry_first: %v", err)
	}

	// No policy row defaults to SINGLE
	seedPlatform("plat-default")
	seedAccount("def-acc-1", "plat-default")
	seedAccount("def-acc-2", "plat-default")

	// Unknown stored word displays as SINGLE and is not rewritten
	seedPlatform("plat-unknown")
	seedAccount("unk-acc-1", "plat-unknown")
	seedAccount("unk-acc-2", "plat-unknown")
	if err := st.SetPlatformPolicy(ctx, "plat-unknown", "weird_word"); err != nil {
		t.Fatalf("SetPlatformPolicy unknown: %v", err)
	}

	svc := NewService(Server{Providers: st})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	byID := map[string]*adminv1.Upstream{}
	for _, up := range resp.Msg.GetUpstreams() {
		byID[up.GetId()] = up
	}

	assertUpstreamPolicy(t, byID["plat-fallback"], adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK, 2)
	assertUpstreamPolicy(t, byID["legacy-expiry"], adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST, 2)
	assertUpstreamPolicy(t, byID["plat-default"], adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE, 2)
	assertUpstreamPolicy(t, byID["plat-unknown"], adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE, 2)

	// The unknown word must survive untouched in storage
	stored, err := st.GetPlatformPolicy(ctx, "plat-unknown")
	if err != nil {
		t.Fatalf("GetPlatformPolicy unknown: %v", err)
	}
	if stored != "weird_word" {
		t.Fatalf("unknown policy word must not be rewritten on read, stored = %q", stored)
	}
}

// errPolicyReader is a provider face whose policy read fails: the list
// must stay conservative (defaults) instead of breaking
type errPolicyReader struct {
	rows []store.ProviderRow
}

func (r errPolicyReader) ListProviders(ctx context.Context) ([]store.ProviderRow, error) {
	return r.rows, nil
}

func (r errPolicyReader) ListPlatformPolicies(ctx context.Context) (map[string]string, error) {
	return nil, errors.New("policy table unavailable")
}

// TestListUpstreamsPolicyReadErrorFallsBackToDefaults pins that a
// failing ListPlatformPolicies read keeps the upstream list working
// with the SINGLE default and the full optional-policy set
func TestListUpstreamsPolicyReadErrorFallsBackToDefaults(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	svc := NewService(Server{Providers: errPolicyReader{rows: []store.ProviderRow{
		{ID: "err-acc-1", Platform: "err-plat", Kind: "openai", Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now},
		{ID: "err-acc-2", Platform: "err-plat", Kind: "openai", Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now},
	}}})
	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams must not fail on a policy read error: %v", err)
	}
	if len(resp.Msg.GetUpstreams()) != 1 {
		t.Fatalf("upstreams = %d, want 1", len(resp.Msg.GetUpstreams()))
	}
	assertUpstreamPolicy(t, resp.Msg.GetUpstreams()[0], adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE, 2)
}
