package pipeline

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// manifestHooks exposes compiled-free manifests to Catalog for tests.
type manifestHooks struct {
	manifests []pluginrt.Manifest
}

func (h manifestHooks) Manifests() []pluginrt.Manifest { return h.manifests }

func (h manifestHooks) HasHook(string, string) bool { return false }

func testSessionManifest(id, kind string) pluginrt.Manifest {
	return pluginrt.Manifest{
		ID:        id,
		Platforms: []pluginrt.PlatformEntry{{Kind: kind, InferWith: InferWithSession}},
	}
}

type mapKeyReader map[string]string

func (r mapKeyReader) GetSecret(_ context.Context, id string) (store.SecretRow, bool, error) {
	data, ok := r[id]
	if !ok {
		return store.SecretRow{}, false, nil
	}
	return store.SecretRow{ID: id, Data: data}, true, nil
}

func TestCredentialVerdictOfFollowsManifestInferWith(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	future := now + int64(time.Hour/time.Millisecond)
	past := now - int64(time.Hour/time.Millisecond)

	for _, tc := range []struct {
		kind, form string
	}{
		{"qoder-cn", InferWithSession},
		{"workbuddy-ai", InferWithSession},
		{"qoder", InferWithSession},
		{"workbuddy", InferWithSession},
		{"minimax", InferWithSession},
		{"zcode", InferWithSession},
		{"acme-cloud", InferWithSession},
	} {
		manifests := []pluginrt.Manifest{testSessionManifest(tc.kind, tc.kind)}
		form := InferWithForRow(manifests, store.ProviderRow{ID: "a1", Platform: tc.kind, Kind: tc.kind})
		if form != tc.form {
			t.Fatalf("%s inferWith = %q, want %q", tc.kind, form, tc.form)
		}
		valid := mapKeyReader{"session:provider:a1": `{"accessToken":"tok","expiresAtMs":` + itoa64(future) + `}`}
		if got := CredentialVerdictOf(ctx, valid, form, "a1", now); got != verdictOK {
			t.Errorf("%s valid session verdict = %q, want ok", tc.kind, got)
		}
		missing := mapKeyReader{}
		if got := CredentialVerdictOf(ctx, missing, form, "a1", now); got != verdictMissing {
			t.Errorf("%s missing session verdict = %q, want missing", tc.kind, got)
		}
		expired := mapKeyReader{"session:provider:a1": `{"accessToken":"tok","expiresAtMs":` + itoa64(past) + `}`}
		if got := CredentialVerdictOf(ctx, expired, form, "a1", now); got != verdictExpired {
			t.Errorf("%s expired session verdict = %q, want expired", tc.kind, got)
		}
	}
}

func TestCredentialVerdictOfAPIKeyFormIgnoresSessionOnly(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	// opencode-go declares inferWith=api_key on its quota surface even though
	// it also stores an OAuth session row; a session-only account has no
	// inference credential.
	manifests := []pluginrt.Manifest{{
		ID: "opencode-go",
		Quota: &pluginrt.QuotaManifest{
			ID:        "opencode-go-console",
			BaseURLs:  []string{"https://opencode.ai/inference/go/openai/v1"},
			InferWith: InferWithAPIKey,
		},
	}}
	row := store.ProviderRow{
		ID: "og1", Platform: "og-platform", Kind: "responses",
		BaseURL: "https://opencode.ai/inference/go/openai/v1",
	}
	form := InferWithForRow(manifests, row)
	if form != InferWithAPIKey {
		t.Fatalf("opencode-go inferWith = %q, want api_key", form)
	}
	sessionOnly := mapKeyReader{
		"session:provider:og1": `{"accessToken":"oauth-tok","refreshToken":"r"}`,
	}
	if got := CredentialVerdictOf(ctx, sessionOnly, form, "og1", now); got != verdictMissing {
		t.Fatalf("api_key form with only a session = %q, want missing", got)
	}
	withKey := mapKeyReader{
		"session:provider:og1": `{"accessToken":"oauth-tok","refreshToken":"r"}`,
		"key:provider:og1:key": `{"apiKey":"sk-inf"}`,
	}
	if got := CredentialVerdictOf(ctx, withKey, form, "og1", now); got != verdictOK {
		t.Fatalf("api_key form with key and session = %q, want ok", got)
	}
}

func TestInferWithOfDefaultsWithoutManifest(t *testing.T) {
	if got := InferWithOf(nil, "qoder-cn", "qoder-cn", ""); got != InferWithAPIKey {
		t.Fatalf("unregistered qoder-cn with no manifest = %q, want api_key", got)
	}
	if got := InferWithOf(nil, "workbuddy-ai", "workbuddy-ai", ""); got != InferWithAPIKey {
		t.Fatalf("unregistered workbuddy-ai with no manifest = %q, want api_key", got)
	}
}

func TestTargetsForProvidersFollowsManifestInferWith(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	future := now + int64(time.Hour/time.Millisecond)
	past := now - int64(time.Hour/time.Millisecond)

	manifests := []pluginrt.Manifest{
		testSessionManifest("qoder-cn", "qoder-cn"),
		testSessionManifest("workbuddy", "workbuddy-ai"),
		{
			ID: "opencode-go",
			Quota: &pluginrt.QuotaManifest{
				BaseURLs:  []string{"https://opencode.ai/inference/go/openai/v1"},
				InferWith: InferWithAPIKey,
			},
		},
	}
	keys := mapKeyReader{
		"session:provider:q1":  `{"accessToken":"tok","expiresAtMs":` + itoa64(future) + `}`,
		"session:provider:q2":  `{"accessToken":"tok","expiresAtMs":` + itoa64(past) + `}`,
		"session:provider:wb1": `{"accessToken":"tok","expiresAtMs":` + itoa64(future) + `}`,
		"session:provider:og1": `{"accessToken":"oauth-tok"}`,
	}
	catalog := &Catalog{Hooks: manifestHooks{manifests: manifests}, Keys: keys}
	rows := []store.ProviderRow{
		{ID: "q1", Platform: "qoder-cn", Kind: "qoder-cn", Enabled: true, Weight: 10},
		{ID: "q2", Platform: "qoder-cn", Kind: "qoder-cn", Enabled: true, Weight: 9},
		{ID: "q3", Platform: "qoder-cn", Kind: "qoder-cn", Enabled: true, Weight: 8},
		{ID: "wb1", Platform: "workbuddy-ai", Kind: "workbuddy-ai", Enabled: true, Weight: 10},
		{ID: "og1", Platform: "og-platform", Kind: "responses", BaseURL: "https://opencode.ai/inference/go/openai/v1", Enabled: true, Weight: 10},
	}
	got := map[string]Target{}
	for _, target := range catalog.TargetsForProviders(ctx, rows) {
		got[target.AccountRef] = target
	}
	if _, ok := got["q1"]; !ok {
		t.Fatal("qoder-cn account with a live session must be a routing target")
	}
	if _, ok := got["q2"]; ok {
		t.Fatal("qoder-cn account with an expired session must not be a routing target")
	}
	if _, ok := got["q3"]; ok {
		t.Fatal("qoder-cn account with no session must not be a routing target")
	}
	if _, ok := got["wb1"]; !ok {
		t.Fatal("workbuddy-ai account with a live session must be a routing target")
	}
	if _, ok := got["og1"]; ok {
		t.Fatal("api_key-form account with only a session must not be a routing target")
	}
	if got["q1"].APIKey != "" {
		t.Fatal("session-form target must not carry a key-slot APIKey")
	}
}

func TestPlatformAvailabilityOfManifestSessionKind(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UnixMilli()
	future := now + int64(time.Hour/time.Millisecond)
	past := now - int64(time.Hour/time.Millisecond)

	plat := &store.PlatformRow{RouteAddress: "qoder-cn", Kind: "qoder-cn", Enabled: true}
	rows := []store.ProviderRow{{ID: "q1", Platform: "qoder-cn", Kind: "qoder-cn", Enabled: true, Weight: 10}}

	check := func(keys mapKeyReader, want string) {
		t.Helper()
		c := &Catalog{Hooks: manifestHooks{manifests: []pluginrt.Manifest{testSessionManifest("qoder-cn", "qoder-cn")}}, Keys: keys}
		av := c.platformAvailabilityOf(ctx, plat, rows, nil, now)
		if av.state != want {
			t.Fatalf("platformAvailabilityOf state = %q, want %q", av.state, want)
		}
	}
	check(mapKeyReader{"session:provider:q1": `{"accessToken":"tok","expiresAtMs":` + itoa64(future) + `}`}, stateReady)
	check(mapKeyReader{}, stateNoCredential)
	check(mapKeyReader{"session:provider:q1": `{"accessToken":"tok","expiresAtMs":` + itoa64(past) + `}`}, stateCredentialExpired)
}

func itoa64(v int64) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}
