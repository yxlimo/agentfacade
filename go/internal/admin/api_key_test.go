package admin

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func newGatewayKeySvc(t *testing.T) (*service, *store.Store) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return &service{deps: Server{Token: "test", Providers: st}}, st
}

func getGatewayKey(t *testing.T, svc *service) string {
	t.Helper()
	resp, err := svc.GetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.GetGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GetGatewayAPIKey: %v", err)
	}
	return resp.Msg.GetApiKey()
}

func setGatewayKey(t *testing.T, svc *service, key string) (*connect.Response[adminv1.SetGatewayAPIKeyResponse], error) {
	t.Helper()
	return svc.SetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.SetGatewayAPIKeyRequest{ApiKey: key}))
}

func verifyGatewayKey(t *testing.T, st *store.Store, candidate string) bool {
	t.Helper()
	return VerifyGatewayAPIKey(context.Background(), st, candidate)
}

// TestGatewayAPIKeyRoundTrip pins the HMAC storage contract: the saved key
// verifies, the readout never returns plaintext, and the stored row holds
// only the hmac-sha256:v1 hash under kind=gateway_key
func TestGatewayAPIKeyRoundTrip(t *testing.T) {
	svc, st := newGatewayKeySvc(t)
	if got := getGatewayKey(t, svc); got != "" {
		t.Fatalf("GetGatewayAPIKey with no row = %q, want empty", got)
	}
	if resp, err := svc.GetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.GetGatewayAPIKeyRequest{})); err != nil || resp.Msg.GetConfigured() {
		t.Fatalf("GetGatewayAPIKey before set configured = %v, %v; want false", resp.Msg.GetConfigured(), err)
	}

	key := "oc-0123456789abcdef0123456789abcdef01234567"
	resp, err := setGatewayKey(t, svc, "  "+key+"  ")
	if err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatal("SetGatewayAPIKey ok = false, want true")
	}
	if got := getGatewayKey(t, svc); got != "" {
		t.Fatalf("GetGatewayAPIKey = %q, want empty (hash-only storage)", got)
	}
	if resp, err := svc.GetGatewayAPIKey(context.Background(), connect.NewRequest(&adminv1.GetGatewayAPIKeyRequest{})); err != nil || !resp.Msg.GetConfigured() {
		t.Fatalf("GetGatewayAPIKey after set configured = %v, %v; want true", resp.Msg.GetConfigured(), err)
	}
	if !verifyGatewayKey(t, st, key) {
		t.Fatal("VerifyGatewayAPIKey(saved key) = false, want true")
	}
	if verifyGatewayKey(t, st, key+"x") {
		t.Fatal("VerifyGatewayAPIKey(wrong key) = true, want false")
	}

	rec, found, err := st.GetSecret(context.Background(), gatewayKeysSecretID)
	if err != nil {
		t.Fatalf("GetSecret: %v", err)
	}
	if !found {
		t.Fatal("keys:clients secret row missing after SetGatewayAPIKey")
	}
	if rec.Kind != gatewayKeyKind {
		t.Fatalf("secret kind = %q, want %q", rec.Kind, gatewayKeyKind)
	}
	if strings.Contains(rec.Data, key) {
		t.Fatal("stored gateway payload contains the plaintext key")
	}
	if !strings.Contains(rec.Data, "hmac-sha256:v1:") {
		t.Fatalf("stored gateway payload = %s, want an hmac-sha256:v1 hash", rec.Data)
	}
}

func TestGatewayAPIKeyRejectsEmpty(t *testing.T) {
	svc, st := newGatewayKeySvc(t)
	for _, raw := range []string{"", "   \t\n"} {
		_, err := setGatewayKey(t, svc, raw)
		if err == nil {
			t.Fatalf("SetGatewayAPIKey(%q) succeeded, want invalid_argument", raw)
		}
		if got := connect.CodeOf(err); got != connect.CodeInvalidArgument {
			t.Fatalf("SetGatewayAPIKey(%q) code = %v, want invalid_argument", raw, got)
		}
		var ce *connect.Error
		if !errors.As(err, &ce) || ce.Message() != "API KEY 不能为空" {
			t.Fatalf("SetGatewayAPIKey(%q) message = %q, want API KEY 不能为空", raw, err.Error())
		}
	}
	if got := getGatewayKey(t, svc); got != "" {
		t.Fatalf("empty Set changed stored key readout to %q", got)
	}
	if verifyGatewayKey(t, st, "") {
		t.Fatal("VerifyGatewayAPIKey(empty) = true, want false")
	}
}

// TestGatewayAPIKeyLegacyReadCompatibility pins the transition: a legacy
// plaintext payload written through the secret API still verifies every
// named key until the store migration converts it to hashes, after which
// verification keeps working but the plaintext is gone from the row
func TestGatewayAPIKeyLegacyReadCompatibility(t *testing.T) {
	ctx := context.Background()
	svc, st := newGatewayKeySvc(t)
	cases := []struct {
		name string
		data string
		want []string
	}{
		{"default preferred", `{"keys":{"zeta":"kz","default":"kd","alpha":"ka"}}`, []string{"kd", "ka", "kz"}},
		{"sorted first fallback", `{"keys":{"zeta":"kz","alpha":"ka","beta":"kb"}}`, []string{"ka", "kb", "kz"}},
		{"single legacy", `{"keys":{"admin":"only"}}`, []string{"only"}},
		{"empty keys", `{"keys":{}}`, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := st.UpsertSecret(ctx, gatewayKeysSecretID, "key", tc.data); err != nil {
				t.Fatalf("UpsertSecret: %v", err)
			}
			if got := getGatewayKey(t, svc); got != "" {
				t.Fatalf("GetGatewayAPIKey = %q, want empty", got)
			}
			for _, want := range tc.want {
				if !verifyGatewayKey(t, st, want) {
					t.Fatalf("VerifyGatewayAPIKey(%q) = false for legacy payload %s", want, tc.data)
				}
			}
			if verifyGatewayKey(t, st, "not-a-stored-key") {
				t.Fatalf("VerifyGatewayAPIKey accepted a wrong key for payload %s", tc.data)
			}

			if _, err := st.ReencryptSecrets(ctx); err != nil {
				t.Fatalf("ReencryptSecrets: %v", err)
			}
			rec, found, err := st.GetSecret(ctx, gatewayKeysSecretID)
			if err != nil || !found {
				t.Fatalf("GetSecret after migration: found=%v err=%v", found, err)
			}
			if rec.Kind != gatewayKeyKind {
				t.Fatalf("kind after migration = %q, want %q", rec.Kind, gatewayKeyKind)
			}
			for _, want := range tc.want {
				if strings.Contains(rec.Data, want) {
					t.Fatalf("migrated payload still contains plaintext %q: %s", want, rec.Data)
				}
				if !verifyGatewayKey(t, st, want) {
					t.Fatalf("VerifyGatewayAPIKey(%q) = false after hash migration", want)
				}
			}
		})
	}
}

func TestGenerateGatewayAPIKeyFormatAndNoWrite(t *testing.T) {
	svc, st := newGatewayKeySvc(t)
	ctx := context.Background()
	const stored = "oc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if _, err := setGatewayKey(t, svc, stored); err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}

	resp, err := svc.GenerateGatewayAPIKey(ctx, connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey: %v", err)
	}
	got := resp.Msg.GetApiKey()
	if !regexp.MustCompile(`^oc-[0-9a-f]{40}$`).MatchString(got) {
		t.Fatalf("GenerateGatewayAPIKey = %q, want oc- + 40 lowercase hex", got)
	}
	if got == stored {
		t.Fatal("GenerateGatewayAPIKey returned the stored key; want a fresh random candidate")
	}
	if !verifyGatewayKey(t, st, stored) {
		t.Fatal("GenerateGatewayAPIKey changed the stored key")
	}
	resp2, err := svc.GenerateGatewayAPIKey(ctx, connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey second: %v", err)
	}
	if strings.TrimSpace(resp2.Msg.GetApiKey()) == "" || resp2.Msg.GetApiKey() == got {
		t.Fatalf("second generated key = %q, want a distinct value", resp2.Msg.GetApiKey())
	}
}
