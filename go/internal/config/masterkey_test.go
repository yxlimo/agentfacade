package config

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/secretcrypto"
)

func testMasterKey(seed byte) []byte {
	key := make([]byte, 32)
	for i := range key {
		key[i] = seed + byte(i)
	}
	return key
}

func b64(key []byte) string { return base64.StdEncoding.EncodeToString(key) }

// TestSecretKeyringEnvPrecedence pins that FACADE_MASTER_KEY wins over the
// data-dir file and needs no file on disk, because an explicit environment
// key is how operators rotate without touching the data directory
func TestSecretKeyringEnvPrecedence(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(21)))
	t.Setenv("FACADE_MASTER_KEY_VERSION", "")
	t.Setenv("FACADE_MASTER_KEY_V1", "")
	kr, err := LoadSecretKeyring(dir)
	if err != nil {
		t.Fatalf("LoadSecretKeyring: %v", err)
	}
	want, err := secretcrypto.NewKeyring(1, map[int][]byte{1: testMasterKey(21)})
	if err != nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	if got, w := kr.HashGatewayKey("probe"), want.HashGatewayKey("probe"); got != w {
		t.Fatalf("env keyring hash = %q, want %q", got, w)
	}
	if _, err := os.Stat(filepath.Join(dir, "master.key")); !os.IsNotExist(err) {
		t.Fatalf("master.key exists under env key: stat err = %v", err)
	}
}

// TestSecretKeyringFileCreateAndReuse pins first-boot generation: a missing
// master.key is created 0600 and the same bytes come back on the next load
func TestSecretKeyringFileCreateAndReuse(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("FACADE_MASTER_KEY", "")
	t.Setenv("FACADE_MASTER_KEY_VERSION", "")
	t.Setenv("FACADE_MASTER_KEY_V1", "")
	first, err := LoadSecretKeyring(dir)
	if err != nil {
		t.Fatalf("first LoadSecretKeyring: %v", err)
	}
	info, err := os.Stat(filepath.Join(dir, "master.key"))
	if err != nil {
		t.Fatalf("master.key stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("master.key perm = %04o, want 0600", perm)
	}
	second, err := LoadSecretKeyring(dir)
	if err != nil {
		t.Fatalf("second LoadSecretKeyring: %v", err)
	}
	if first.HashGatewayKey("probe") != second.HashGatewayKey("probe") {
		t.Fatal("reloaded file keyring differs from the generated one")
	}
}

// TestSecretKeyringFailsClosed pins three refusal shapes: a malformed
// environment key, a malformed version, and a world-readable master.key
// file must all error instead of falling back to a generated key
func TestSecretKeyringFailsClosed(t *testing.T) {
	t.Run("malformed env key", func(t *testing.T) {
		t.Setenv("FACADE_MASTER_KEY", "!!!not-base64!!!")
		if _, err := LoadSecretKeyring(t.TempDir()); err == nil {
			t.Fatal("LoadSecretKeyring succeeded with malformed FACADE_MASTER_KEY")
		}
	})
	t.Run("malformed version", func(t *testing.T) {
		t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(22)))
		t.Setenv("FACADE_MASTER_KEY_VERSION", "zero")
		if _, err := LoadSecretKeyring(t.TempDir()); err == nil {
			t.Fatal("LoadSecretKeyring succeeded with malformed FACADE_MASTER_KEY_VERSION")
		}
	})
	t.Run("wide master.key permissions", func(t *testing.T) {
		t.Setenv("FACADE_MASTER_KEY", "")
		t.Setenv("FACADE_MASTER_KEY_VERSION", "")
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "master.key"), []byte(b64(testMasterKey(23))+"\n"), 0o644); err != nil {
			t.Fatalf("seed wide master.key: %v", err)
		}
		if _, err := LoadSecretKeyring(dir); err == nil {
			t.Fatal("LoadSecretKeyring succeeded with a 0644 master.key")
		}
	})
}

// TestSecretKeyringRotationVersions pins multi-version loading from both
// FACADE_MASTER_KEY_V<n> and master.key.v<n> sidecars: hashes sealed under
// the old version keep verifying beside the new current key
func TestSecretKeyringRotationVersions(t *testing.T) {
	oldRing, err := secretcrypto.NewKeyring(1, map[int][]byte{1: testMasterKey(24)})
	if err != nil {
		t.Fatalf("old ring: %v", err)
	}
	oldHash := oldRing.HashGatewayKey("rotate-probe")

	t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(25)))
	t.Setenv("FACADE_MASTER_KEY_VERSION", "2")
	t.Setenv("FACADE_MASTER_KEY_V1", b64(testMasterKey(24)))
	kr, err := LoadSecretKeyring(t.TempDir())
	if err != nil {
		t.Fatalf("LoadSecretKeyring rotation (env): %v", err)
	}
	if kr.CurrentVersion() != 2 {
		t.Fatalf("CurrentVersion = %d, want 2", kr.CurrentVersion())
	}
	if !kr.VerifyGatewayKey("rotate-probe", oldHash) {
		t.Fatal("v1 hash does not verify under the v1+v2 env ring")
	}
	newRing, err := secretcrypto.NewKeyring(2, map[int][]byte{2: testMasterKey(25)})
	if err != nil {
		t.Fatalf("new ring: %v", err)
	}
	if kr.HashGatewayKey("rotate-probe") != newRing.HashGatewayKey("rotate-probe") {
		t.Fatal("current-version hash is not sealed under v2")
	}

	// Same story through sidecar files with a file-based current key
	dir := t.TempDir()
	t.Setenv("FACADE_MASTER_KEY", "")
	t.Setenv("FACADE_MASTER_KEY_VERSION", "2")
	t.Setenv("FACADE_MASTER_KEY_V1", "")
	if err := os.WriteFile(filepath.Join(dir, "master.key"), []byte(b64(testMasterKey(25))+"\n"), 0o600); err != nil {
		t.Fatalf("seed master.key: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "master.key.v1"), []byte(b64(testMasterKey(24))+"\n"), 0o600); err != nil {
		t.Fatalf("seed master.key.v1: %v", err)
	}
	fileRing, err := LoadSecretKeyring(dir)
	if err != nil {
		t.Fatalf("LoadSecretKeyring rotation (files): %v", err)
	}
	if !fileRing.VerifyGatewayKey("rotate-probe", oldHash) {
		t.Fatal("v1 hash does not verify under the v1+v2 file ring")
	}
}

// TestLoadIgnoresMasterKeyEnv pins the single-source rule: Config.Load no
// longer parses the master key environment at all, so a malformed rotation
// setting cannot be silently clamped or dropped by a second parser that
// production never consults
// LoadSecretKeyring is the only validator, and it must refuse the same
// malformed version Load now ignores, because omitting the production
// resolver is exactly how a mistyped version would seal under the wrong
// key version instead of failing startup
func TestLoadIgnoresMasterKeyEnv(t *testing.T) {
	cleanEnv(t)
	t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(26)))
	t.Setenv("FACADE_MASTER_KEY_VERSION", "3")
	t.Setenv("FACADE_MASTER_KEY_V1", b64(testMasterKey(27)))
	if _, err := Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	t.Setenv("FACADE_MASTER_KEY_VERSION", "bogus")
	if _, err := Load(); err != nil {
		t.Fatalf("Load with bogus master version: %v", err)
	}
	if _, err := LoadSecretKeyring(t.TempDir()); err == nil {
		t.Fatal("LoadSecretKeyring succeeded with a malformed FACADE_MASTER_KEY_VERSION")
	}
	t.Setenv("FACADE_MASTER_KEY_VERSION", "0")
	if _, err := LoadSecretKeyring(t.TempDir()); err == nil {
		t.Fatal("LoadSecretKeyring succeeded with FACADE_MASTER_KEY_VERSION=0, want refusal instead of clamp to 1")
	}
}

// TestLoadSecretKeyringMalformedOldVersionNames pins that a non-empty
// FACADE_MASTER_KEY_V<n> variable with a malformed suffix or a version
// below 1 fails startup naming the variable, because silently skipping it
// would orphan every secret sealed under the version the operator thinks
// is loaded
func TestLoadSecretKeyringMalformedOldVersionNames(t *testing.T) {
	cases := []struct {
		name string
		env  string
	}{
		{"version zero", "FACADE_MASTER_KEY_V0"},
		{"version negative", "FACADE_MASTER_KEY_V-1"},
		{"alphabetic suffix", "FACADE_MASTER_KEY_Vabc"},
		{"empty suffix", "FACADE_MASTER_KEY_V"},
		{"overflow version", "FACADE_MASTER_KEY_V99999999999999999999"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(51)))
			t.Setenv("FACADE_MASTER_KEY_VERSION", "")
			t.Setenv("FACADE_MASTER_KEY_V1", "")
			t.Setenv(tc.env, b64(testMasterKey(52)))
			_, err := LoadSecretKeyring(t.TempDir())
			if err == nil {
				t.Fatalf("LoadSecretKeyring succeeded with malformed %s, want refusal", tc.env)
			}
			if !strings.Contains(err.Error(), tc.env) {
				t.Fatalf("error %q does not name %s", err, tc.env)
			}
		})
	}
}

// TestLoadSecretKeyringSidecarConflicts pins the sidecar semantics: a
// master.key.v<n> file naming any loaded version, current included, must
// carry the same key or startup refuses, because two different keys for
// one version means one of them orphans the rows sealed under the other
// A v0 sidecar is refused outright because no envelope can address it
func TestLoadSecretKeyringSidecarConflicts(t *testing.T) {
	writeSidecar := func(t *testing.T, dir, name string, key []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(b64(key)+"\n"), 0o600); err != nil {
			t.Fatalf("seed %s: %v", name, err)
		}
	}
	t.Run("current version sidecar conflict", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_MASTER_KEY", "")
		t.Setenv("FACADE_MASTER_KEY_VERSION", "2")
		t.Setenv("FACADE_MASTER_KEY_V1", "")
		t.Setenv("FACADE_MASTER_KEY_V2", "")
		writeSidecar(t, dir, "master.key", testMasterKey(61))
		writeSidecar(t, dir, "master.key.v2", testMasterKey(62))
		if _, err := LoadSecretKeyring(dir); err == nil || !strings.Contains(err.Error(), "conflicting keys for version 2") {
			t.Fatalf("conflicting current sidecar err = %v, want version 2 conflict", err)
		}
	})
	t.Run("current version sidecar agreeing dedupes", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_MASTER_KEY", "")
		t.Setenv("FACADE_MASTER_KEY_VERSION", "2")
		t.Setenv("FACADE_MASTER_KEY_V1", "")
		t.Setenv("FACADE_MASTER_KEY_V2", "")
		writeSidecar(t, dir, "master.key", testMasterKey(61))
		writeSidecar(t, dir, "master.key.v2", testMasterKey(61))
		kr, err := LoadSecretKeyring(dir)
		if err != nil {
			t.Fatalf("agreeing current sidecar: %v", err)
		}
		if kr.CurrentVersion() != 2 {
			t.Fatalf("CurrentVersion = %d, want 2", kr.CurrentVersion())
		}
	})
	t.Run("env and sidecar old version conflict", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(63)))
		t.Setenv("FACADE_MASTER_KEY_VERSION", "2")
		t.Setenv("FACADE_MASTER_KEY_V1", b64(testMasterKey(64)))
		t.Setenv("FACADE_MASTER_KEY_V2", "")
		writeSidecar(t, dir, "master.key.v1", testMasterKey(65))
		if _, err := LoadSecretKeyring(dir); err == nil || !strings.Contains(err.Error(), "conflicting keys for version 1") {
			t.Fatalf("env/sidecar conflict err = %v, want version 1 conflict", err)
		}
	})
	t.Run("v0 sidecar refused", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(66)))
		t.Setenv("FACADE_MASTER_KEY_VERSION", "")
		t.Setenv("FACADE_MASTER_KEY_V1", "")
		t.Setenv("FACADE_MASTER_KEY_V2", "")
		writeSidecar(t, dir, "master.key.v0", testMasterKey(67))
		if _, err := LoadSecretKeyring(dir); err == nil || !strings.Contains(err.Error(), "master.key.v0") {
			t.Fatalf("v0 sidecar err = %v, want refusal naming the file", err)
		}
	})
}

// TestBuildSecretKeyringRejectsVersionBelowOne pins that a manually built
// version of 0 or negative is refused instead of being clamped to 1,
// because clamping would seal new rows under a version nobody configured
func TestBuildSecretKeyringRejectsVersionBelowOne(t *testing.T) {
	for _, version := range []int{0, -1} {
		if _, err := buildSecretKeyring(t.TempDir(), b64(testMasterKey(71)), version, nil); err == nil {
			t.Fatalf("buildSecretKeyring version %d succeeded, want refusal", version)
		}
	}
	if _, err := buildSecretKeyring(t.TempDir(), b64(testMasterKey(71)), 0, map[int]string{0: b64(testMasterKey(72))}); err == nil {
		t.Fatal("buildSecretKeyring accepted an old-version map keyed by 0, want refusal")
	}
}
