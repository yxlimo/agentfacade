package config

import (
	"encoding/base64"
	"os"
	"path/filepath"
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

// TestLoadParsesMasterKeyEnv pins that Load surfaces the master key fields
// (and refuses a malformed version) so server startup fails at config time
func TestLoadParsesMasterKeyEnv(t *testing.T) {
	cleanEnv(t)
	t.Setenv("FACADE_MASTER_KEY", b64(testMasterKey(26)))
	t.Setenv("FACADE_MASTER_KEY_VERSION", "3")
	t.Setenv("FACADE_MASTER_KEY_V1", b64(testMasterKey(27)))
	got, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.MasterKey != b64(testMasterKey(26)) {
		t.Fatalf("MasterKey field = %q, want the env value", got.MasterKey)
	}
	if got.MasterKeyVersion != 3 {
		t.Fatalf("MasterKeyVersion = %d, want 3", got.MasterKeyVersion)
	}
	if got.MasterKeyOldVersions[1] != b64(testMasterKey(27)) {
		t.Fatalf("MasterKeyOldVersions = %v, want v1 from env", got.MasterKeyOldVersions)
	}
	t.Setenv("FACADE_MASTER_KEY_VERSION", "bogus")
	if _, err := Load(); err == nil {
		t.Fatal("Load succeeded with a malformed FACADE_MASTER_KEY_VERSION")
	}
}
