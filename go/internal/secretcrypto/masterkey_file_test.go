// Tests pin the on-disk master key contract from the review pass, namely
// that an existing file is authoritative, that creation is exclusive and
// cleaned up on failure, and that concurrent creators converge on one key

package secretcrypto

import (
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func writeMasterKeyFixture(t *testing.T, path string, key []byte, perm os.FileMode) {
	t.Helper()
	content := base64.StdEncoding.EncodeToString(key) + "\n"
	if err := os.WriteFile(path, []byte(content), perm); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	if err := os.Chmod(path, perm); err != nil {
		t.Fatalf("chmod fixture: %v", err)
	}
}

func TestParseMasterKeyAcceptsURLSafeForms(t *testing.T) {
	// The leading bytes force both URL-only alphabet characters into the
	// encoding, because a key whose encodings coincide would not prove
	// the URL-safe alphabets are actually tried
	key := []byte{0xf8, 0x00, 0x00, 0xfb, 0xff, 0xfe}
	for len(key) < 32 {
		key = append(key, 0xfb, 0xff, 0xfe)
	}
	key = key[:32]
	urlPadded := base64.URLEncoding.EncodeToString(key)
	if !strings.ContainsAny(urlPadded, "-_") {
		t.Fatalf("fixture %q contains no URL-safe alphabet character", urlPadded)
	}
	cases := map[string]string{
		"url padded": base64.URLEncoding.EncodeToString(key),
		"url raw":    base64.RawURLEncoding.EncodeToString(key),
		"std padded": base64.StdEncoding.EncodeToString(key),
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := ParseMasterKey(raw)
			if err != nil {
				t.Fatalf("ParseMasterKey: %v", err)
			}
			if !bytes.Equal(got, key) {
				t.Errorf("parsed key differs from encoded key")
			}
		})
	}
}

func TestLoadOrCreateMasterKeyFileRejectsDirectoryAndEmptyPath(t *testing.T) {
	if _, err := LoadOrCreateMasterKeyFile(""); err == nil {
		t.Error("loader accepted an empty path, want error")
	}
	if _, err := LoadOrCreateMasterKeyFile("   "); err == nil {
		t.Error("loader accepted a whitespace-only path, want error")
	}
	dir := t.TempDir()
	if _, err := LoadOrCreateMasterKeyFile(dir); err == nil {
		t.Error("loader accepted a directory path, want error")
	}
}

func TestLoadOrCreateMasterKeyFileReads0400File(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	key := bytes.Repeat([]byte{0x44}, 32)
	writeMasterKeyFixture(t, path, key, 0o400)
	got, err := LoadOrCreateMasterKeyFile(path)
	if err != nil {
		t.Fatalf("LoadOrCreate with 0400 file: %v", err)
	}
	if !bytes.Equal(got, key) {
		t.Error("0400 file load returned a different key")
	}
}

func TestLoadOrCreateMasterKeyFileExistingDoesNotDependOnRNG(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	key := bytes.Repeat([]byte{0x55}, 32)
	writeMasterKeyFixture(t, path, key, 0o600)

	// A failing generator proves an existing file never depends on the RNG
	// because any generation attempt would surface its error and be counted
	generateCalls := 0
	failingGenerate := func() ([]byte, error) {
		generateCalls++
		return nil, errors.New("injected rng failure")
	}

	got, err := loadOrCreateMasterKeyFile(path, failingGenerate, writeMasterKeyContent)
	if err != nil {
		t.Fatalf("loading an existing file depended on the RNG: %v", err)
	}
	if !bytes.Equal(got, key) {
		t.Error("existing file load returned a different key under failing RNG")
	}
	if generateCalls != 0 {
		t.Errorf("existing file load called the generator %d times, want 0", generateCalls)
	}

	// The same failing RNG must still block creation of a missing file
	// without leaving a partial file behind for the next boot to choke on
	missing := filepath.Join(t.TempDir(), "master.key")
	if _, err := loadOrCreateMasterKeyFile(missing, failingGenerate, writeMasterKeyContent); err == nil {
		t.Fatal("creation succeeded with a failing RNG, want error")
	}
	if generateCalls != 1 {
		t.Errorf("missing file creation called the generator %d times, want 1", generateCalls)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Errorf("failed generation left a file behind, stat err = %v", err)
	}
}

func TestLoadOrCreateMasterKeyFileWriteFailureCleansUp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	// A failing writer proves the partial file is cleaned up because the
	// injected error can only surface after the exclusive create succeeds
	failingWrite := func(file *os.File, content string) error {
		return errors.New("injected write failure")
	}

	if _, err := loadOrCreateMasterKeyFile(path, GenerateMasterKey, failingWrite); err == nil {
		t.Fatal("loader succeeded despite the injected write failure")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("write failure left a partial key file behind, stat err = %v", err)
	}
}

// TestLoadMasterKeyFileRefusesMissingAndEmpty pins the fail-closed sidecar
// read: an empty path, a missing file, and a zero-length file all refuse
// instead of yielding a key, because rotation sidecars must never degrade
// into a freshly generated key that decrypts nothing
func TestLoadMasterKeyFileRefusesMissingAndEmpty(t *testing.T) {
	if _, err := LoadMasterKeyFile(""); err == nil {
		t.Fatal("LoadMasterKeyFile accepted an empty path, want error")
	}
	if _, err := LoadMasterKeyFile("   "); err == nil {
		t.Fatal("LoadMasterKeyFile accepted a whitespace-only path, want error")
	}
	missing := filepath.Join(t.TempDir(), "master.key.v9")
	if _, err := LoadMasterKeyFile(missing); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing sidecar err = %v, want does-not-exist refusal", err)
	}
	empty := filepath.Join(t.TempDir(), "master.key.v9")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatalf("seed empty sidecar: %v", err)
	}
	if _, err := LoadMasterKeyFile(empty); err == nil || !strings.Contains(err.Error(), "empty") {
		t.Fatalf("empty sidecar err = %v, want empty-file refusal", err)
	}
}

func TestLoadOrCreateMasterKeyFileConcurrentCreatorsConverge(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	const workers = 8
	start := make(chan struct{})
	results := make(chan []byte, workers)
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			key, err := LoadOrCreateMasterKeyFile(path)
			if err != nil {
				errs <- err
				return
			}
			results <- key
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	close(errs)
	for err := range errs {
		t.Errorf("concurrent loader failed: %v", err)
	}
	var first []byte
	count := 0
	for key := range results {
		count++
		if first == nil {
			first = key
			continue
		}
		if !bytes.Equal(key, first) {
			t.Error("concurrent creators returned different keys")
		}
	}
	if count != workers {
		t.Fatalf("only %d of %d concurrent loaders returned a key", count, workers)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read converged file: %v", err)
	}
	parsed, err := ParseMasterKey(string(content))
	if err != nil {
		t.Fatalf("parse converged file: %v", err)
	}
	if !bytes.Equal(parsed, first) {
		t.Error("file content does not match the converged key")
	}
}
