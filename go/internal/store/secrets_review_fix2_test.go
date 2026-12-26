// Tests for the secrets-encryption review fixes: pending-cleanup recovery
// after an interrupted migration, the narrowed gateway_key bypass,
// transaction-local migration reads, empty or malformed legacy gateway
// payloads, and aligned lazy migration between GetSecret and ListSecrets
package store

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"agentfacade/internal/secretcrypto"
)

func assertNoMarkerOnDisk(t *testing.T, dir string, markers ...string) {
	t.Helper()
	for _, name := range []string{"agentfacade.db", "agentfacade.db-wal"} {
		content, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			t.Fatalf("read %s: %v", name, err)
		}
		for _, marker := range markers {
			if bytes.Contains(content, []byte(marker)) {
				t.Fatalf("%s still contains plaintext marker %q", name, marker)
			}
		}
	}
}

func pendingMarkerPresent(t *testing.T, s *Store) bool {
	t.Helper()
	pending, err := pendingCleanupPending(context.Background(), s.db)
	if err != nil {
		t.Fatalf("pendingCleanupPending: %v", err)
	}
	return pending
}

// TestPendingCleanupRunsAfterInterruptedMigration simulates a crash after
// the migration commit but before its VACUUM cleanup: the rows are already
// sealed so the next startup rewrites nothing, yet the recorded pending
// marker must still drive the cleanup and then clear
func TestPendingCleanupRunsAfterInterruptedMigration(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(31)}))
	const marker = "pending-cleanup-marker-8c21"
	if _, err := s.db.ExecContext(ctx, "PRAGMA secure_delete = OFF"); err != nil {
		t.Fatalf("secure_delete off: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:pending1", "account", `{"value":"`+marker+`"}`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	// The migration commit lands, sealed rows and marker together, which is
	// exactly the durable state a crash before VACUUM would leave behind
	if err := s.SetSecret(ctx, "account:pending1", "account", `{"value":"sealed-now"}`); err != nil {
		t.Fatalf("seal row: %v", err)
	}
	if err := setPendingCleanup(ctx, s.db); err != nil {
		t.Fatalf("set pending marker: %v", err)
	}
	if !pendingMarkerPresent(t, s) {
		t.Fatal("pending marker missing before simulated interruption")
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(31)}))
	if pendingMarkerPresent(t, reopened) {
		t.Fatal("pending marker survived a startup whose migration changed no rows, want cleanup even at changed=0")
	}
	assertNoMarkerOnDisk(t, dir, marker)
	got, found, err := reopened.GetSecret(ctx, "account:pending1")
	if err != nil || !found || got.Data != `{"value":"sealed-now"}` {
		t.Fatalf("GetSecret after recovery: found=%v err=%v data=%q", found, err, got.Data)
	}
	changed, err := reopened.ReencryptSecrets(ctx)
	if err != nil || changed != 0 {
		t.Fatalf("repeat ReencryptSecrets = %d, %v; want 0, nil", changed, err)
	}
	if pendingMarkerPresent(t, reopened) {
		t.Fatal("pending marker set by a no-change repeat migration")
	}
}

// TestLazyMigrationRunsPendingCleanup proves the lazy read path runs the
// full post-commit cleanup instead of leaving retired plaintext in the
// file with no debt recorded, because a lazy-only database would otherwise
// never VACUUM at all
func TestLazyMigrationRunsPendingCleanup(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(32)}))
	const marker = "lazy-cleanup-marker-41d7"
	if _, err := s.db.ExecContext(ctx, "PRAGMA secure_delete = OFF"); err != nil {
		t.Fatalf("secure_delete off: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:lazy-clean", "account", `{"value":"`+marker+`"}`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	got, found, err := s.GetSecret(ctx, "account:lazy-clean")
	if err != nil || !found || got.EncVersion != 1 {
		t.Fatalf("lazy GetSecret: found=%v err=%v enc=%d", found, err, got.EncVersion)
	}
	if pendingMarkerPresent(t, s) {
		t.Fatal("lazy migration left its pending-cleanup marker behind")
	}
	assertNoMarkerOnDisk(t, dir, marker)
}

// TestGatewayKeyKindBypassNarrowed pins that only the exact gateway row may
// store an unsealed payload: another id with the gateway_key kind is
// refused on write and sealed as an ordinary secret on migration, while
// the real gateway row keeps working through its HMAC form
func TestGatewayKeyKindBypassNarrowed(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(33)}))

	if err := s.SetSecret(ctx, "account:impostor", gatewayKeyKind, `{"token":"plain-credential"}`); err == nil {
		t.Fatal("SetSecret accepted gateway_key kind for a non-gateway id, want refusal")
	}
	if _, found, err := s.GetSecret(ctx, "account:impostor"); err != nil || found {
		t.Fatalf("refused gateway_kind write left a row: found=%v err=%v", found, err)
	}
	if got := purposeForSecret("account:impostor", gatewayKeyKind); got == secretcrypto.PurposeGatewayKey {
		t.Fatal("non-gateway id with gateway_key kind still maps to the gateway purpose")
	}

	// A legacy row already carrying the kind under another id migrates as
	// an ordinary sealed secret instead of being skipped as a hash row
	const marker = "stray-gateway-kind-marker-90be"
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:stray", gatewayKeyKind, `{"token":"`+marker+`"}`); err != nil {
		t.Fatalf("seed stray gateway kind row: %v", err)
	}
	stale := rawSecret(t, s, "account:stray")
	if isGatewayHashRow(stale) {
		t.Fatal("stray gateway_kind row classified as the gateway hash row")
	}
	if _, err := s.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets stray row: %v", err)
	}
	raw := rawSecret(t, s, "account:stray")
	if raw.EncVersion != 1 || strings.Contains(raw.Data, marker) {
		t.Fatalf("stray row after migration: enc=%d data=%q, want sealed ordinary secret", raw.EncVersion, raw.Data)
	}
	got, found, err := s.GetSecret(ctx, "account:stray")
	if err != nil || !found || got.Data != `{"token":"`+marker+`"}` {
		t.Fatalf("stray row read back: found=%v err=%v data=%q", found, err, got.Data)
	}

	if err := s.SetGatewayAPIKey(ctx, "oc-legit-gateway-key"); err != nil {
		t.Fatalf("SetGatewayAPIKey: %v", err)
	}
	gw := rawSecret(t, s, gatewayKeysSecretID)
	if gw.Kind != gatewayKeyKind || !strings.Contains(gw.Data, "hmac-sha256:v1:") {
		t.Fatalf("gateway row after narrowing: kind=%q data=%q, want hash payload", gw.Kind, gw.Data)
	}
	if ok, err := s.VerifyGatewayAPIKey(ctx, "oc-legit-gateway-key"); err != nil || !ok {
		t.Fatalf("VerifyGatewayAPIKey legit key = %v, %v; want true", ok, err)
	}
}

// TestWriteSecretRowsRereadsInsideTransaction is the deterministic
// stale-snapshot proof: a snapshot taken before a concurrent SetSecret
// must not overwrite the newer value when the rewrite re-reads inside its
// own transaction
func TestWriteSecretRowsRereadsInsideTransaction(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(34)}))
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:race", "account", `{"v":"old-snapshot"}`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	stale := rawSecret(t, s, "account:race")
	if err := s.SetSecret(ctx, "account:race", "account", `{"v":"newer-write"}`); err != nil {
		t.Fatalf("concurrent SetSecret: %v", err)
	}
	if err := s.writeSecretRows(ctx, []rawSecretRow{stale}); err != nil {
		t.Fatalf("writeSecretRows with stale snapshot: %v", err)
	}
	got, found, err := s.GetSecret(ctx, "account:race")
	if err != nil || !found || got.Data != `{"v":"newer-write"}` {
		t.Fatalf("row after stale rewrite: found=%v err=%v data=%q, want the newer write preserved", found, err, got.Data)
	}
}

// TestReencryptConcurrentSetSecretNoLostUpdate runs a real concurrent
// writer against the bulk migration and requires the newer write to
// survive whichever side of the transaction it lands on
func TestReencryptConcurrentSetSecretNoLostUpdate(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(35)}))
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:concurrent", "account", `{"v":"legacy"}`); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	setErr := make(chan error, 1)
	go func() {
		defer wg.Done()
		<-start
		setErr <- s.SetSecret(ctx, "account:concurrent", "account", `{"v":"concurrent-new"}`)
	}()
	close(start)
	if _, err := s.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets concurrent: %v", err)
	}
	wg.Wait()
	if err := <-setErr; err != nil {
		t.Fatalf("concurrent SetSecret: %v", err)
	}
	got, found, err := s.GetSecret(ctx, "account:concurrent")
	if err != nil || !found || got.Data != `{"v":"concurrent-new"}` {
		t.Fatalf("row after concurrent migration: found=%v err=%v data=%q, want concurrent write", found, err, got.Data)
	}
}

// TestEmptyAndMalformedGatewayPayloadsMigrate proves one empty or garbage
// historical gateway value cannot block the rest of the migration, and
// that such values are dropped instead of being hashed into credentials
func TestEmptyAndMalformedGatewayPayloadsMigrate(t *testing.T) {
	cases := []struct {
		name    string
		payload string
	}{
		{"empty string", ""},
		{"empty object", "{}"},
		{"empty keys map", `{"keys":{}}`},
		{"null keys", `{"keys":null}`},
		{"empty value", `{"keys":{"default":""}}`},
		{"blank value", `{"keys":{"default":"   "}}`},
		{"unparseable object", `{not json`},
		{"array payload", `["x"]`},
		{"wrong typed value", `{"keys":{"default":123}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(36)}))
			if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
				gatewayKeysSecretID, "key", tc.payload); err != nil {
				t.Fatalf("seed gateway payload: %v", err)
			}
			if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
				"account:bycatch", "account", `{"v":"must-migrate"}`); err != nil {
				t.Fatalf("seed bystander secret: %v", err)
			}
			if _, err := s.ReencryptSecrets(ctx); err != nil {
				t.Fatalf("ReencryptSecrets with payload %q: %v", tc.payload, err)
			}
			raw := rawSecret(t, s, "account:bycatch")
			if raw.EncVersion != 1 {
				t.Fatalf("bystander secret enc=%d after migration, want sealed", raw.EncVersion)
			}
			gw := rawSecret(t, s, gatewayKeysSecretID)
			if gw.Kind != gatewayKeyKind {
				t.Fatalf("gateway kind = %q, want %q", gw.Kind, gatewayKeyKind)
			}
			hashes, err := s.GatewayAPIKeyHashes(ctx)
			if err != nil || len(hashes) != 0 {
				t.Fatalf("GatewayAPIKeyHashes = %v, %v; want none for payload %q", hashes, err, tc.payload)
			}
			for _, candidate := range []string{tc.payload, "anything", "{}"} {
				if candidate == "" {
					continue
				}
				if ok, err := s.VerifyGatewayAPIKey(ctx, candidate); err != nil || ok {
					t.Fatalf("VerifyGatewayAPIKey(%q) = %v, %v; want false for dropped payload %q", candidate, ok, err, tc.payload)
				}
			}
		})
	}
}

// TestGatewayPayloadMixedEmptyAndBareValues pins the two remaining legacy
// spellings: a map holding one empty and one real value keeps only the
// real one, and a bare non-JSON string still migrates to a verifiable
// hash of exactly that string
func TestGatewayPayloadMixedEmptyAndBareValues(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(37)}))
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		gatewayKeysSecretID, "key", `{"keys":{"empty":"","real":"oc-real-key"}}`); err != nil {
		t.Fatalf("seed mixed gateway payload: %v", err)
	}
	if _, err := s.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets mixed payload: %v", err)
	}
	if ok, _ := s.VerifyGatewayAPIKey(ctx, "oc-real-key"); !ok {
		t.Fatal("real value in mixed payload does not verify after migration")
	}
	hashes, err := s.GatewayAPIKeyHashes(ctx)
	if err != nil || len(hashes) != 1 {
		t.Fatalf("hashes after mixed migration = %v, %v; want exactly the real one", hashes, err)
	}

	s2 := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(38)}))
	if _, err := s2.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		gatewayKeysSecretID, "key", `oc-bare-legacy-key`); err != nil {
		t.Fatalf("seed bare gateway payload: %v", err)
	}
	if _, err := s2.ReencryptSecrets(ctx); err != nil {
		t.Fatalf("ReencryptSecrets bare payload: %v", err)
	}
	if ok, _ := s2.VerifyGatewayAPIKey(ctx, "oc-bare-legacy-key"); !ok {
		t.Fatal("bare legacy gateway value does not verify after migration")
	}
}

// TestGetListLazyAlignmentAndBadKindSelfHeal pins the shared read-face
// contract: both faces attempt the same lazy seal, a row whose kind cannot
// be sealed yet still reads back as legacy plaintext instead of failing
// the whole read, and repairing the kind lets the next read migrate it
// Empty plaintext reads as absent through both faces
func TestGetListLazyAlignmentAndBadKindSelfHeal(t *testing.T) {
	ctx := context.Background()
	s := openEncrypted(t, t.TempDir(), keyringOf(1, map[int][]byte{1: fixedKey(39)}))
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:badkind", "bad|kind", `{"v":"bad-kind-plain"}`); err != nil {
		t.Fatalf("seed bad kind row: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version) VALUES (?, ?, ?, 1700000000000, 0, 1)`,
		"account:goodlegacy", "account", `{"v":"good-plain"}`); err != nil {
		t.Fatalf("seed good legacy row: %v", err)
	}

	got, found, err := s.GetSecret(ctx, "account:badkind")
	if err != nil || !found || got.Data != `{"v":"bad-kind-plain"}` || got.EncVersion != 0 {
		t.Fatalf("GetSecret bad kind: found=%v err=%v data=%q enc=%d, want fail-open legacy read", found, err, got.Data, got.EncVersion)
	}
	rows, err := s.ListSecrets(ctx, "account:")
	if err != nil {
		t.Fatalf("ListSecrets with bad kind row: %v", err)
	}
	byID := map[string]SecretRow{}
	for _, row := range rows {
		byID[row.ID] = row
	}
	bad, ok := byID["account:badkind"]
	if !ok || bad.Data != `{"v":"bad-kind-plain"}` || bad.EncVersion != 0 {
		t.Fatalf("ListSecrets bad kind row = %+v ok=%v, want fail-open legacy row matching GetSecret", bad, ok)
	}
	good, ok := byID["account:goodlegacy"]
	if !ok || good.EncVersion != 1 {
		t.Fatalf("ListSecrets good legacy row = %+v ok=%v, want lazily sealed enc=1 like GetSecret", good, ok)
	}
	if raw := rawSecret(t, s, "account:badkind"); raw.EncVersion != 0 {
		t.Fatalf("bad kind row enc=%d after failed lazy seals, want still legacy", raw.EncVersion)
	}

	if _, err := s.db.ExecContext(ctx, "UPDATE secrets SET kind='key' WHERE id='account:badkind'"); err != nil {
		t.Fatalf("repair kind: %v", err)
	}
	got, found, err = s.GetSecret(ctx, "account:badkind")
	if err != nil || !found || got.EncVersion != 1 || got.Data != `{"v":"bad-kind-plain"}` {
		t.Fatalf("GetSecret after kind repair: found=%v err=%v enc=%d data=%q, want healed sealed row", found, err, got.EncVersion, got.Data)
	}

	if err := s.SetSecret(ctx, "account:empty", "account", ""); err != nil {
		t.Fatalf("SetSecret empty: %v", err)
	}
	if _, found, err := s.GetSecret(ctx, "account:empty"); err != nil || found {
		t.Fatalf("GetSecret empty plaintext: found=%v err=%v, want absent", found, err)
	}
	rows, err = s.ListSecrets(ctx, "account:")
	if err != nil {
		t.Fatalf("ListSecrets after empty set: %v", err)
	}
	for _, row := range rows {
		if row.ID == "account:empty" {
			t.Fatal("ListSecrets surfaced the empty plaintext row GetSecret reports as absent")
		}
	}
}

// TestRotationMissingOldVersionLeavesRowsUntouched proves a rewrap under a
// ring that lacks the sealing version fails without partially rewriting
// the row, because a half-rotated row could lose its only readable copy
func TestRotationMissingOldVersionLeavesRowsUntouched(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := openEncrypted(t, dir, keyringOf(1, map[int][]byte{1: fixedKey(40)}))
	if err := s.SetSecret(ctx, "key:provider:acc1:key", "key", `{"apiKey":"v1-sealed"}`); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	before := rawSecret(t, s, "key:provider:acc1:key")
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	v2only, err := OpenWithKeyring(dir, keyringOf(2, map[int][]byte{2: fixedKey(41)}))
	if err != nil {
		t.Fatalf("OpenWithKeyring v2 only: %v", err)
	}
	defer func() { _ = v2only.Close() }()
	if _, err := v2only.ReencryptSecrets(ctx); err == nil {
		t.Fatal("ReencryptSecrets succeeded under a ring missing the sealing version")
	}
	after := rawSecret(t, v2only, "key:provider:acc1:key")
	if after.EncVersion != before.EncVersion || after.KeyVersion != before.KeyVersion || after.Data != before.Data {
		t.Fatalf("row changed by failed rotation: before kv=%d data=%q after kv=%d data=%q", before.KeyVersion, before.Data, after.KeyVersion, after.Data)
	}
}
