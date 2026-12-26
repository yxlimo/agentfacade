// Tests for the review #87 minors: malformed legacy gateway payloads,
// hash-shape-driven gateway migration, the unmigrated-schema contract, and
// overflowing master key sidecar names
package store

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// seedLegacySecret inserts an unmigrated row using the pre-encryption shape
func seedLegacySecret(t *testing.T, s *Store, id, kind, data string) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(),
		`INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		id, kind, data); err != nil {
		t.Fatalf("seed legacy secret %s: %v", id, err)
	}
}

// TestDecodeGatewayKeyValuesRejectsJSONScalars pins that only quoted strings
// and bare non-JSON strings survive decoding: bare null, booleans, and numbers
// are malformed payloads, not credentials that migration may hash
func TestDecodeGatewayKeyValuesRejectsJSONScalars(t *testing.T) {
	cases := []struct {
		name    string
		payload string
		want    map[string]string
	}{
		{"empty", "", map[string]string{}},
		{"empty object", "{}", map[string]string{}},
		{"null keys", `{"keys":null}`, map[string]string{}},
		{"json array", `["oc-key"]`, map[string]string{}},
		{"json empty string", `""`, map[string]string{}},
		{"json null", "null", map[string]string{}},
		{"json integer", "123", map[string]string{}},
		{"json float", "12.5", map[string]string{}},
		{"json true", "true", map[string]string{}},
		{"json false", "false", map[string]string{}},
		{"json quoted key", `"oc-quoted-key"`, map[string]string{"default": "oc-quoted-key"}},
		{"bare legacy key", "oc-bare-legacy-key", map[string]string{"default": "oc-bare-legacy-key"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := decodeGatewayKeyValues(tc.payload)
			if len(got) != len(tc.want) {
				t.Fatalf("decodeGatewayKeyValues(%q) = %v, want %v", tc.payload, got, tc.want)
			}
			for name, want := range tc.want {
				if got[name] != want {
					t.Fatalf("decodeGatewayKeyValues(%q)[%q] = %q, want %q", tc.payload, name, got[name], want)
				}
			}
		})
	}
}

// TestGatewayLegacyScalarAndQuotedPayloads proves malformed JSON scalars
// never produce a working key while quoted and bare legacy strings still
// migrate to exactly one verifiable hash, and the cleanup still rewrites
// bystander rows
func TestGatewayLegacyScalarAndQuotedPayloads(t *testing.T) {
	cases := []struct {
		name       string
		payload    string
		wantKey    string
		candidates []string
	}{
		{"json empty string", `""`, "", []string{"\"\"", "anything"}},
		{"json whitespace string", `"   "`, "", []string{"anything"}},
		{"bare null", "null", "", []string{"null", "anything"}},
		{"bare integer", "123", "", []string{"123", "anything"}},
		{"bare float", "12.5", "", []string{"12.5", "anything"}},
		{"bare true", "true", "", []string{"true", "anything"}},
		{"bare false", "false", "", []string{"false", "anything"}},
		{"json quoted key", `"oc-quoted-key"`, "oc-quoted-key", []string{"oc-quoted-key", "oc-quoted"}},
		{"bare legacy key", "oc-bare-legacy-key", "oc-bare-legacy-key", []string{"oc-bare-legacy-key", "oc-bare"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(42)}))
			seedLegacySecret(t, s, gatewayKeysSecretID, "key", tc.payload)
			seedLegacySecret(t, s, "account:bycatch", "account", `{"v":"must-seal"}`)

			if _, err := s.ReencryptSecrets(ctx); err != nil {
				t.Fatalf("ReencryptSecrets payload %q: %v", tc.payload, err)
			}
			if raw := rawSecret(t, s, "account:bycatch"); raw.EncVersion != 1 {
				t.Fatalf("bystander enc=%d, want sealed", raw.EncVersion)
			}
			gw := rawSecret(t, s, gatewayKeysSecretID)
			if gw.Kind != gatewayKeyKind {
				t.Fatalf("gateway kind = %q, want %q", gw.Kind, gatewayKeyKind)
			}
			hashes, err := s.GatewayAPIKeyHashes(ctx)
			if err != nil {
				t.Fatalf("GatewayAPIKeyHashes: %v", err)
			}
			wantCount := 0
			if tc.wantKey != "" {
				wantCount = 1
			}
			if len(hashes) != wantCount {
				t.Fatalf("hashes = %v, want %d hash(es) for payload %q", hashes, wantCount, tc.payload)
			}
			for _, candidate := range tc.candidates {
				want := tc.wantKey != "" && candidate == tc.wantKey
				ok, err := s.VerifyGatewayAPIKey(ctx, candidate)
				if err != nil || ok != want {
					t.Fatalf("VerifyGatewayAPIKey(%q) = %v, %v; want %v for payload %q", candidate, ok, err, want, tc.payload)
				}
			}
			if tc.wantKey == "" && strings.Contains(gw.Data, strings.TrimSpace(tc.payload)) && strings.TrimSpace(tc.payload) != "" {
				t.Fatalf("gateway row kept malformed payload in %q", gw.Data)
			}
			if tc.wantKey != "" && strings.Contains(gw.Data, tc.wantKey) {
				t.Fatalf("gateway row kept plaintext %q in %q", tc.wantKey, gw.Data)
			}
		})
	}
}

// TestGatewayHashRowMigratesByValueShape pins that a row already marked
// gateway_key is not blindly skipped: valid hashes stay, legacy plaintext
// values are re-hashed, and malformed or unnamed entries are dropped
func TestGatewayHashRowMigratesByValueShape(t *testing.T) {
	ctx := context.Background()
	kr := keyringOf(1, map[int][]byte{1: fixedKey(43)})
	s := openEncrypted(t, t.TempDir(), kr)
	existingHash := kr.HashGatewayKey("oc-existing-hash")
	payload := `{"keys":{"valid":"` + existingHash + `","plain":"oc-plain-in-hash-row","":"oc-unnamed","blank":"   ","badhash":"hmac-sha256:v1:deadbeef"}}`
	seedLegacySecret(t, s, gatewayKeysSecretID, gatewayKeyKind, payload)

	if _, err := s.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets gateway kind row: %v", err)
	}
	gw := rawSecret(t, s, gatewayKeysSecretID)
	for _, unwanted := range []string{"oc-plain-in-hash-row", "oc-unnamed", "deadbeef"} {
		if strings.Contains(gw.Data, unwanted) {
			t.Fatalf("gateway row still carries %q in %q", unwanted, gw.Data)
		}
	}
	hashes, err := s.GatewayAPIKeyHashes(ctx)
	if err != nil || len(hashes) != 2 {
		t.Fatalf("GatewayAPIKeyHashes = %v, %v; want 2 hashes", hashes, err)
	}
	for candidate, want := range map[string]bool{
		"oc-existing-hash":        true,
		"oc-plain-in-hash-row":    true,
		"oc-unnamed":              false,
		"hmac-sha256:v1:deadbeef": false,
		"anything":                false,
	} {
		ok, err := s.VerifyGatewayAPIKey(ctx, candidate)
		if err != nil || ok != want {
			t.Fatalf("VerifyGatewayAPIKey(%q) = %v, %v; want %v", candidate, ok, err, want)
		}
	}
	changed, err := s.ReencryptSecrets(ctx)
	if err != nil || changed != 0 {
		t.Fatalf("repeat ReencryptSecrets = %d, %v; want 0, nil", changed, err)
	}

	// A well-formed hash-only gateway_key row is left untouched
	s2 := openEncrypted(t, t.TempDir(), kr)
	clean := `{"keys":{"default":"` + existingHash + `"}}`
	seedLegacySecret(t, s2, gatewayKeysSecretID, gatewayKeyKind, clean)
	changed, err = s2.ReencryptSecrets(ctx)
	if err != nil || changed != 0 {
		t.Fatalf("hash-only gateway row ReencryptSecrets = %d, %v; want 0, nil", changed, err)
	}
	if got := rawSecret(t, s2, gatewayKeysSecretID).Data; got != clean {
		t.Fatalf("hash-only gateway row rewritten to %q, want unchanged", got)
	}
}

// TestGatewayEmptyNameNeverAuthenticates pins that an unnamed or blank-name
// entry is not a credential on the verify and inspection faces either before
// or after migration, matching the migration rule that drops such entries
func TestGatewayEmptyNameNeverAuthenticates(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(44)}))
	seedLegacySecret(t, s, gatewayKeysSecretID, "key", `{"keys":{"":"oc-real","  ":"oc-blank-name","default":"oc-good"}}`)

	check := func(stage string) {
		t.Helper()
		for candidate, want := range map[string]bool{
			"oc-real":       false,
			"oc-blank-name": false,
			"oc-good":       true,
		} {
			ok, err := s.VerifyGatewayAPIKey(ctx, candidate)
			if err != nil || ok != want {
				t.Fatalf("%s VerifyGatewayAPIKey(%q) = %v, %v; want %v", stage, candidate, ok, err, want)
			}
		}
		hashes, err := s.GatewayAPIKeyHashes(ctx)
		if err != nil || len(hashes) != 1 {
			t.Fatalf("%s GatewayAPIKeyHashes = %v, %v; want exactly one hash", stage, hashes, err)
		}
	}
	check("before migration")
	if _, err := s.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets: %v", err)
	}
	check("after migration")
	gw := rawSecret(t, s, gatewayKeysSecretID)
	if strings.Contains(gw.Data, "oc-real") || strings.Contains(gw.Data, "oc-blank-name") {
		t.Fatalf("gateway row kept unnamed plaintext in %q", gw.Data)
	}
}

// TestReencryptSecretsRequiresMigratedSchema pins the bare-database contract:
// the cleanup marker lives in the config table created by Migrate, so calling
// ReencryptSecrets on an unmigrated database fails closed instead of silently
// reporting success with an unrecorded cleanup debt
func TestReencryptSecretsRequiresMigratedSchema(t *testing.T) {
	ctx := context.Background()
	kr := keyringOf(1, map[int][]byte{1: fixedKey(45)})

	t.Run("bare database", func(t *testing.T) {
		dir := t.TempDir()
		s, err := OpenWithKeyring(dir, kr)
		if err != nil {
			t.Fatalf("OpenWithKeyring: %v", err)
		}
		defer func() { _ = s.Close() }()
		if _, err := s.ReencryptSecrets(ctx); err == nil || !strings.Contains(err.Error(), "no such table") {
			t.Fatalf("ReencryptSecrets on bare db = %v, want a missing-table failure", err)
		}
	})

	t.Run("secrets without config marker table", func(t *testing.T) {
		dir := t.TempDir()
		s, err := OpenWithKeyring(dir, kr)
		if err != nil {
			t.Fatalf("OpenWithKeyring: %v", err)
		}
		defer func() { _ = s.Close() }()
		if _, err := s.db.ExecContext(ctx, `CREATE TABLE secrets (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL,
			updated_at INTEGER NOT NULL, enc_version INTEGER NOT NULL DEFAULT 0,
			key_version INTEGER NOT NULL DEFAULT 1, nonce BLOB, wrapped_dek BLOB, dek_nonce BLOB)`); err != nil {
			t.Fatalf("create legacy secrets table: %v", err)
		}
		const marker = "unmigrated-no-config-73e1"
		seedLegacySecret(t, s, "account:unmigrated", "account", `{"v":"`+marker+`"}`)

		if _, err := s.ReencryptSecrets(ctx); err == nil || !strings.Contains(err.Error(), "config") {
			t.Fatalf("ReencryptSecrets without config table = %v, want a config-table failure", err)
		}
		raw := rawSecret(t, s, "account:unmigrated")
		if raw.EncVersion != 0 || !strings.Contains(raw.Data, marker) {
			t.Fatalf("failed migration rewrote row: enc=%d data=%q", raw.EncVersion, raw.Data)
		}
	})
}

// TestLoadKeyringRefusesOverflowingSidecarFilename pins the sidecar-side
// counterpart of the env overflow case: a master.key.v<n> filename whose
// version exceeds int range must fail closed naming the file instead of being
// ignored as an unrelated file
func TestLoadKeyringRefusesOverflowingSidecarFilename(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FACADE_MASTER_KEY", "")
	t.Setenv("FACADE_MASTER_KEY_VERSION", "")
	t.Setenv("FACADE_MASTER_KEY_V1", "")
	const name = "master.key.v99999999999999999999"
	if err := os.WriteFile(filepath.Join(dir, name), []byte(base64.StdEncoding.EncodeToString(fixedKey(90))+"\n"), 0o600); err != nil {
		t.Fatalf("seed overflowing sidecar %s: %v", name, err)
	}
	if _, err := LoadKeyring(dir); err == nil || !strings.Contains(err.Error(), name) {
		t.Fatalf("LoadKeyring with %s = %v, want refusal naming the sidecar", name, err)
	}
}
