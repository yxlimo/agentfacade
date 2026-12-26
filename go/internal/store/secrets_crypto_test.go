package store

import (
	"bytes"
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/secretcrypto"
)

// fixedKey derives a deterministic 32-byte test master key from a seed byte
// so ciphertext assertions never depend on randomness they cannot name
func fixedKey(seed byte) []byte {
	key := make([]byte, 32)
	for i := range key {
		key[i] = seed + byte(i)
	}
	return key
}

func keyringOf(version int, keys map[int][]byte) *secretcrypto.Keyring {
	kr, err := secretcrypto.NewKeyring(version, keys)
	if err != nil {
		panic(err)
	}
	return kr
}

func openEncrypted(t *testing.T, dir string, kr *secretcrypto.Keyring) *Store {
	t.Helper()
	s, err := OpenWithKeyring(dir, kr)
	if err != nil {
		t.Fatalf("OpenWithKeyring: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	if err := s.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return s
}

func rawSecret(t *testing.T, s *Store, id string) rawSecretRow {
	t.Helper()
	raw, found, err := s.readRawSecret(context.Background(), id)
	if err != nil {
		t.Fatalf("readRawSecret(%q): %v", id, err)
	}
	if !found {
		t.Fatalf("secret row %q missing", id)
	}
	return raw
}

// TestSecretRoundTripCiphertextAtRest pins the core contract: writes seal
// before disk, the raw row holds neither plaintext nor a readable marker,
// and reads return the exact JSON the caller wrote
func TestSecretRoundTripCiphertextAtRest(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(1)}))
	const marker = "zz-marker-9f27c41e-do-not-store-plain"
	data := `{"apiKey":"` + marker + `"}`
	if err := s.SetSecret(ctx, "key:provider:acc1:key", "key", data); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	raw := rawSecret(t, s, "key:provider:acc1:key")
	if raw.EncVersion != 1 {
		t.Fatalf("enc_version = %d, want 1", raw.EncVersion)
	}
	if raw.KeyVersion != 1 {
		t.Fatalf("key_version = %d, want 1", raw.KeyVersion)
	}
	if strings.Contains(raw.Data, marker) {
		t.Fatal("raw data column contains the plaintext marker")
	}
	if len(raw.Nonce) != 12 || len(raw.DEKNonce) != 12 || len(raw.WrappedDEK) == 0 {
		t.Fatalf("envelope columns incomplete: nonce=%d dek_nonce=%d wrapped=%d", len(raw.Nonce), len(raw.DEKNonce), len(raw.WrappedDEK))
	}
	got, found, err := s.GetSecret(ctx, "key:provider:acc1:key")
	if err != nil || !found {
		t.Fatalf("GetSecret: found=%v err=%v", found, err)
	}
	if got.Data != data {
		t.Fatalf("GetSecret data = %q, want %q", got.Data, data)
	}
	if got.EncVersion != 1 || got.Kind != "key" {
		t.Fatalf("GetSecret metadata enc=%d kind=%q, want 1/key", got.EncVersion, got.Kind)
	}
}

// TestSecretRewriteChangesCiphertext pins per-write freshness: sealing the
// same plaintext twice must not produce the same stored bytes, because a
// repeated ciphertext would leak equality between two secret versions
func TestSecretRewriteChangesCiphertext(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(2)}))
	const data = `{"token":"same-plaintext"}`
	if err := s.SetSecret(ctx, "session:provider:acc9", "session", data); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	first := rawSecret(t, s, "session:provider:acc9")
	if err := s.SetSecret(ctx, "session:provider:acc9", "session", data); err != nil {
		t.Fatalf("SetSecret again: %v", err)
	}
	second := rawSecret(t, s, "session:provider:acc9")
	if first.Data == second.Data {
		t.Fatal("ciphertext identical across rewrites of the same plaintext")
	}
	if bytes.Equal(first.Nonce, second.Nonce) || bytes.Equal(first.WrappedDEK, second.WrappedDEK) {
		t.Fatal("nonce or wrapped DEK reused across rewrites")
	}
}

// TestSecretTamperingFailsClosed flips one byte at a time in the stored
// ciphertext, the data nonce, the wrapped DEK, and the AAD-bound kind, and
// swaps ciphertext between rows; every variant must fail to open because
// each field is authenticated by the envelope
func TestSecretTamperingFailsClosed(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(3)}))
	if err := s.SetSecret(ctx, "key:provider:acc1:key", "key", `{"apiKey":"victim"}`); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	if err := s.SetSecret(ctx, "key:provider:acc2:key", "key", `{"apiKey":"bystander"}`); err != nil {
		t.Fatalf("SetSecret bystander: %v", err)
	}
	orig := rawSecret(t, s, "key:provider:acc1:key")
	restore := func() {
		if _, err := s.db.ExecContext(ctx, `UPDATE secrets SET data=?, nonce=?, wrapped_dek=?, dek_nonce=?, kind=? WHERE id=?`,
			orig.Data, orig.Nonce, orig.WrappedDEK, orig.DEKNonce, orig.Kind, orig.ID); err != nil {
			t.Fatalf("restore: %v", err)
		}
	}
	mustFail := func(what string) {
		t.Helper()
		if _, _, err := s.GetSecret(ctx, orig.ID); err == nil {
			t.Fatalf("GetSecret succeeded after %s, want decryption failure", what)
		}
	}

	ct, err := base64.StdEncoding.DecodeString(orig.Data)
	if err != nil {
		t.Fatalf("decode stored ciphertext: %v", err)
	}
	ct[0] ^= 0xff
	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET data=? WHERE id=?", base64.StdEncoding.EncodeToString(ct), orig.ID); err != nil {
		t.Fatalf("tamper ciphertext: %v", err)
	}
	mustFail("ciphertext byte flip")
	restore()

	badNonce := bytes.Clone(orig.Nonce)
	badNonce[0] ^= 0xff
	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET nonce=? WHERE id=?", badNonce, orig.ID); err != nil {
		t.Fatalf("tamper nonce: %v", err)
	}
	mustFail("nonce byte flip")
	restore()

	badWrapped := bytes.Clone(orig.WrappedDEK)
	badWrapped[len(badWrapped)-1] ^= 0xff
	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET wrapped_dek=? WHERE id=?", badWrapped, orig.ID); err != nil {
		t.Fatalf("tamper wrapped_dek: %v", err)
	}
	mustFail("wrapped DEK byte flip")
	restore()

	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET kind='session' WHERE id=?", orig.ID); err != nil {
		t.Fatalf("tamper kind: %v", err)
	}
	mustFail("kind (AAD/purpose) swap")
	restore()

	other := rawSecret(t, s, "key:provider:acc2:key")
	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET data=?, nonce=?, wrapped_dek=?, dek_nonce=? WHERE id=?",
		other.Data, other.Nonce, other.WrappedDEK, other.DEKNonce, orig.ID); err != nil {
		t.Fatalf("swap envelope: %v", err)
	}
	mustFail("envelope copied from another row (AAD id binding)")
	restore()

	got, found, err := s.GetSecret(ctx, orig.ID)
	if err != nil || !found || got.Data != `{"apiKey":"victim"}` {
		t.Fatalf("GetSecret after restore: found=%v err=%v data=%q", found, err, got.Data)
	}
}

// TestSecretPurposeMapping pins the kind→purpose table and proves purpose
// isolation through the store: a row sealed as a session secret cannot be
// opened after its kind is rewritten to a provider key kind
func TestSecretPurposeMapping(t *testing.T) {
	cases := []struct {
		id, kind string
		want     secretcrypto.Purpose
	}{
		{"session:provider:a", "session", secretcrypto.PurposeSession},
		{"key:provider:a:key", "key", secretcrypto.PurposeProviderKey},
		{"account:a", "account", secretcrypto.PurposeAccountField},
		{"anything", "secret", secretcrypto.PurposeAccountField},
		{"anything", "", secretcrypto.PurposeAccountField},
		{"keys:clients", "gateway_key", secretcrypto.PurposeGatewayKey},
	}
	for _, tc := range cases {
		if got := purposeForSecret(tc.id, tc.kind); got != tc.want {
			t.Fatalf("purposeForSecret(%q,%q) = %q, want %q", tc.id, tc.kind, got, tc.want)
		}
	}

	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(4)}))
	for _, id := range []string{"session:provider:a", "key:provider:a:key", "account:a"} {
		kind := strings.SplitN(id, ":", 2)[0]
		if err := s.SetSecret(ctx, id, kind, `{"v":1}`); err != nil {
			t.Fatalf("SetSecret %s: %v", id, err)
		}
		if _, found, err := s.GetSecret(ctx, id); err != nil || !found {
			t.Fatalf("GetSecret %s: found=%v err=%v", id, found, err)
		}
	}
	// Cross-purpose: relabeling the session row as a key row changes both
	// the derived subkey and the AAD, so it must not open
	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET kind='key' WHERE id='session:provider:a'"); err != nil {
		t.Fatalf("relabel kind: %v", err)
	}
	if _, _, err := s.GetSecret(ctx, "session:provider:a"); err == nil {
		t.Fatal("session row opened under provider_key purpose after kind swap")
	}
}

// TestWrongMasterKeyFailsClosed proves a database sealed under one master
// key refuses to read under another instead of returning garbage plaintext
func TestWrongMasterKeyFailsClosed(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(5)}))
	if err := s.SetSecret(ctx, "key:provider:acc1:key", "key", `{"apiKey":"sealed"}`); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	wrong, err := OpenWithKeyring(dir, keyringOf(1, map[int][]byte{1: fixedKey(6)}))
	if err != nil {
		t.Fatalf("OpenWithKeyring wrong key: %v", err)
	}
	defer func() { _ = wrong.Close() }()
	if _, _, err := wrong.GetSecret(ctx, "key:provider:acc1:key"); err == nil {
		t.Fatal("GetSecret succeeded under the wrong master key")
	}
	// A ring whose current version differs from the row's must also refuse
	// to rewrap, because rewrapping needs to open the row with v1 first
	if err := wrong.Close(); err != nil {
		t.Fatalf("Close wrong: %v", err)
	}
	rewrap, err := OpenWithKeyring(dir, keyringOf(2, map[int][]byte{2: fixedKey(6)}))
	if err != nil {
		t.Fatalf("OpenWithKeyring rewrap: %v", err)
	}
	defer func() { _ = rewrap.Close() }()
	if _, err := rewrap.ReencryptSecrets(ctx); err == nil {
		t.Fatal("ReencryptSecrets succeeded under a ring missing the sealing version")
	}
}

// TestLegacyPlaintextMigration seeds pre-v6 plaintext rows the way an old
// database holds them, runs the migration, and proves the rows are sealed,
// the legacy gateway payload became a hash, and neither the database file
// nor the WAL still contains the plaintext markers after cleanup
func TestLegacyPlaintextMigration(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(7)}))
	const sessionMarker = "legacy-session-marker-51aa"
	const keyMarker = "legacy-key-marker-77bc"
	const gwMarker = "legacy-gateway-key-marker-03dd"
	legacy := []struct{ id, kind, data string }{
		{"session:provider:old1", "session", `{"token":"` + sessionMarker + `"}`},
		{"key:provider:old1:key", "key", `{"apiKey":"` + keyMarker + `"}`},
		{"keys:clients", "key", `{"keys":{"default":"` + gwMarker + `"}}`},
	}
	for _, row := range legacy {
		if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
			row.id, row.kind, row.data); err != nil {
			t.Fatalf("seed legacy %s: %v", row.id, err)
		}
	}

	changed, err := s.ReencryptSecrets(ctx)
	if err != nil {
		t.Fatalf("ReencryptSecrets: %v", err)
	}
	if changed != 3 {
		t.Fatalf("changed = %d, want 3 (2 secrets + gateway conversion)", changed)
	}
	for _, id := range []string{"session:provider:old1", "key:provider:old1:key"} {
		raw := rawSecret(t, s, id)
		if raw.EncVersion != 1 {
			t.Fatalf("%s enc_version = %d after migration, want 1", id, raw.EncVersion)
		}
	}
	if got, found, err := s.GetSecret(ctx, "session:provider:old1"); err != nil || !found || got.Data != legacy[0].data {
		t.Fatalf("migrated session data = %q found=%v err=%v", got.Data, found, err)
	}
	gw := rawSecret(t, s, "keys:clients")
	if gw.Kind != gatewayKeyKind {
		t.Fatalf("gateway kind after migration = %q, want %q", gw.Kind, gatewayKeyKind)
	}
	if !strings.Contains(gw.Data, "hmac-sha256:v1:") || strings.Contains(gw.Data, gwMarker) {
		t.Fatalf("gateway payload after migration = %s, want hash without plaintext", gw.Data)
	}
	ok, err := s.VerifyGatewayAPIKey(ctx, gwMarker)
	if err != nil || !ok {
		t.Fatalf("VerifyGatewayAPIKey(legacy key) = %v, %v; want true", ok, err)
	}

	for _, name := range []string{"agentfacade.db", "agentfacade.db-wal"} {
		content, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			t.Fatalf("read %s: %v", name, err)
		}
		for _, marker := range []string{sessionMarker, keyMarker, gwMarker} {
			if bytes.Contains(content, []byte(marker)) {
				t.Fatalf("%s still contains plaintext marker %q after VACUUM cleanup", name, marker)
			}
		}
	}
}

// TestSecretMigrationRollsBackOnFailure seeds one good and one unsealable
// legacy row (kind carries the AAD separator the envelope rejects), then
// proves the migration transaction leaves the good row exactly as it was
// instead of committing a half-encrypted table
func TestSecretMigrationRollsBackOnFailure(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(8)}))
	seed := func(id, kind, data string) {
		t.Helper()
		if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
			id, kind, data); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	seed("a-good-provider-key", "key", `{"apiKey":"good-plaintext"}`)
	seed("z-bad-kind", "bad|kind", `{"apiKey":"bad-plaintext"}`)

	if _, err := s.ReencryptSecrets(ctx); err == nil {
		t.Fatal("ReencryptSecrets succeeded with an unsealable row")
	}
	good := rawSecret(t, s, "a-good-provider-key")
	if good.EncVersion != 0 || good.Data != `{"apiKey":"good-plaintext"}` {
		t.Fatalf("good row after failed migration: enc=%d data=%q, want untouched plaintext", good.EncVersion, good.Data)
	}
	bad := rawSecret(t, s, "z-bad-kind")
	if bad.EncVersion != 0 || bad.Data != `{"apiKey":"bad-plaintext"}` {
		t.Fatalf("bad row after failed migration: enc=%d data=%q, want untouched plaintext", bad.EncVersion, bad.Data)
	}
}

// TestSecretRotationRewrap proves rows sealed under v1 rewrap to v2 when
// the keyring gains a new current version, and keep reading under v2 alone
func TestSecretRotationRewrap(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(9)}))
	if err := s.SetSecret(ctx, "key:provider:acc1:key", "key", `{"apiKey":"rotate-me"}`); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	if err := s.SetGatewayAPIKey(ctx, "oc-gateway-before-rotation"); err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	rotated := openEncrypted(t, dir, keyringOf(2, map[int][]byte{1: fixedKey(9), 2: fixedKey(10)}))
	raw := rawSecret(t, rotated, "key:provider:acc1:key")
	if raw.KeyVersion != 2 || raw.EncVersion != 1 {
		t.Fatalf("after rotation key_version=%d enc=%d, want 2/1", raw.KeyVersion, raw.EncVersion)
	}
	if got, found, err := rotated.GetSecret(ctx, "key:provider:acc1:key"); err != nil || !found || got.Data != `{"apiKey":"rotate-me"}` {
		t.Fatalf("rotated GetSecret: found=%v err=%v data=%q", found, err, got.Data)
	}
	// The v1 gateway hash still verifies while v1 stays in the ring
	if ok, err := rotated.VerifyGatewayAPIKey(ctx, "oc-gateway-before-rotation"); err != nil || !ok {
		t.Fatalf("VerifyGatewayAPIKey under v1+v2 ring = %v, %v", ok, err)
	}
	if err := rotated.Close(); err != nil {
		t.Fatalf("Close rotated: %v", err)
	}

	v2only := openEncrypted(t, dir, keyringOf(2, map[int][]byte{2: fixedKey(10)}))
	if got, found, err := v2only.GetSecret(ctx, "key:provider:acc1:key"); err != nil || !found || got.Data != `{"apiKey":"rotate-me"}` {
		t.Fatalf("v2-only GetSecret: found=%v err=%v data=%q", found, err, got.Data)
	}
}

// TestSecretLazyMigrationOnRead proves an unmigrated plaintext row heals
// itself on first read so a database that never ran the bulk migration
// still stops holding plaintext promptly
func TestSecretLazyMigrationOnRead(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(11)}))
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:lazy1", "account", `{"value":"lazy-plaintext"}`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	got, found, err := s.GetSecret(ctx, "account:lazy1")
	if err != nil || !found {
		t.Fatalf("GetSecret legacy: found=%v err=%v", found, err)
	}
	if got.Data != `{"value":"lazy-plaintext"}` || got.EncVersion != 1 {
		t.Fatalf("lazy read data=%q enc=%d, want plaintext with enc=1", got.Data, got.EncVersion)
	}
	raw := rawSecret(t, s, "account:lazy1")
	if raw.EncVersion != 1 || strings.Contains(raw.Data, "lazy-plaintext") {
		t.Fatalf("row after lazy migration: enc=%d data=%q", raw.EncVersion, raw.Data)
	}
}

// TestGatewayKeyStoreHashOnly exercises the store-level gateway surface:
// set stores only a hash, verify accepts the right key and rejects wrong,
// empty, and superseded keys
func TestGatewayKeyStoreHashOnly(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(12)}))
	if ok, err := s.VerifyGatewayAPIKey(ctx, "anything"); err != nil || ok {
		t.Fatalf("verify with no row = %v, %v; want false", ok, err)
	}
	if err := s.SetGatewayAPIKey(ctx, "oc-first-key"); err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}
	raw := rawSecret(t, s, "keys:clients")
	if raw.Kind != gatewayKeyKind || strings.Contains(raw.Data, "oc-first-key") {
		t.Fatalf("gateway row kind=%q data=%q, want hash-only gateway_key row", raw.Kind, raw.Data)
	}
	hashes, err := s.GatewayAPIKeyHashes(ctx)
	if err != nil || len(hashes) != 1 || !strings.HasPrefix(hashes[0], "hmac-sha256:v1:") {
		t.Fatalf("GatewayAPIKeyHashes = %v, %v", hashes, err)
	}
	for candidate, want := range map[string]bool{"oc-first-key": true, "oc-first-keX": false, "": false} {
		ok, err := s.VerifyGatewayAPIKey(ctx, candidate)
		if err != nil || ok != want {
			t.Fatalf("VerifyGatewayAPIKey(%q) = %v, %v; want %v", candidate, ok, err, want)
		}
	}
	if err := s.SetGatewayAPIKey(ctx, "oc-second-key"); err != nil {
		t.Fatalf("SetGatewayAPIKey replace: %v", err)
	}
	if ok, _ := s.VerifyGatewayAPIKey(ctx, "oc-first-key"); ok {
		t.Fatal("superseded gateway key still verifies after replacement")
	}
	if ok, _ := s.VerifyGatewayAPIKey(ctx, "oc-second-key"); !ok {
		t.Fatal("replacement gateway key does not verify")
	}
}

// TestOpenFailsClosedOnBadMasterKeyEnv proves a malformed
// FACADE_MASTER_KEY refuses Open instead of sealing under a generated
// fallback key nobody configured
func TestOpenFailsClosedOnBadMasterKeyEnv(t *testing.T) {
	t.Setenv("FACADE_MASTER_KEY", "!!!not-base64!!!")
	if _, err := Open(t.TempDir()); err == nil {
		t.Fatal("Open succeeded with a malformed FACADE_MASTER_KEY")
	}
}
