// Tests pin master key parsing strictness and the 0600 file contract that
// keeps a shared host from exposing the keyring root secret

package secretcrypto

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGenerateMasterKey(t *testing.T) {
	first, err := GenerateMasterKey()
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	if len(first) != 32 {
		t.Errorf("generated length = %d, want 32", len(first))
	}
	second, err := GenerateMasterKey()
	if err != nil {
		t.Fatalf("GenerateMasterKey second: %v", err)
	}
	if bytes.Equal(first, second) {
		t.Error("two generated master keys are identical")
	}
}

func TestParseMasterKeyAcceptsValidForms(t *testing.T) {
	key := bytes.Repeat([]byte{0x7a}, 32)
	padded := base64.StdEncoding.EncodeToString(key)
	cases := map[string]string{
		"padded std":        padded,
		"surrounding space": "  " + padded + "\n",
		"raw unpadded":      base64.RawStdEncoding.EncodeToString(key),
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

func TestParseMasterKeyRejectsInvalidForms(t *testing.T) {
	short := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x01}, 31))
	long := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x01}, 33))
	cases := map[string]string{
		"empty":       "",
		"only spaces": "   \n",
		"not base64":  "not!!base64!!",
		"31 byte key": short,
		"33 byte key": long,
		"truncated":   base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x01}, 32))[:20],
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseMasterKey(raw); err == nil {
				t.Error("ParseMasterKey succeeded, want error")
			}
		})
	}
}

func TestLoadOrCreateMasterKeyFileCreates0600AndPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	key, err := LoadOrCreateMasterKeyFile(path)
	if err != nil {
		t.Fatalf("LoadOrCreate first: %v", err)
	}
	if len(key) != 32 {
		t.Errorf("created key length = %d, want 32", len(key))
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat created file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("created file perm = %04o, want 0600", perm)
	}
	again, err := LoadOrCreateMasterKeyFile(path)
	if err != nil {
		t.Fatalf("LoadOrCreate second: %v", err)
	}
	if !bytes.Equal(again, key) {
		t.Error("second load returned a different key than creation")
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read created file: %v", err)
	}
	parsed, err := ParseMasterKey(string(content))
	if err != nil {
		t.Fatalf("parse file content: %v", err)
	}
	if !bytes.Equal(parsed, key) {
		t.Error("file content does not encode the returned key")
	}
}

func TestLoadOrCreateMasterKeyFileRejectsWidePermissions(t *testing.T) {
	for _, perm := range []os.FileMode{0o644, 0o640, 0o604} {
		t.Run(perm.String(), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "master.key")
			key := bytes.Repeat([]byte{0x33}, 32)
			content := base64.StdEncoding.EncodeToString(key) + "\n"
			if err := os.WriteFile(path, []byte(content), perm); err != nil {
				t.Fatalf("write fixture: %v", err)
			}
			// WriteFile is subject to umask, so force the exact mode the
			// rejection case is about before calling the loader
			if err := os.Chmod(path, perm); err != nil {
				t.Fatalf("chmod fixture: %v", err)
			}
			if _, err := LoadOrCreateMasterKeyFile(path); err == nil {
				t.Error("loader accepted a file wider than 0600, want error")
			}
		})
	}
}

func TestLoadOrCreateMasterKeyFileMissingDirectoryErrors(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "missing-dir", "master.key")
	if _, err := LoadOrCreateMasterKeyFile(path); err == nil {
		t.Fatal("loader succeeded with a missing parent directory, want error")
	}
	if _, err := os.Stat(filepath.Join(dir, "missing-dir")); !os.IsNotExist(err) {
		t.Errorf("loader created the missing directory, stat err = %v", err)
	}
}

func TestLoadOrCreateMasterKeyFileRejectsGarbageWithoutLeakingIt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	garbage := "garbage-not-base64-material"
	if err := os.WriteFile(path, []byte(garbage), 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatalf("chmod fixture: %v", err)
	}
	_, err := LoadOrCreateMasterKeyFile(path)
	if err == nil {
		t.Fatal("loader accepted garbage content, want error")
	}
	if strings.Contains(err.Error(), garbage) {
		t.Errorf("error leaks file content: %v", err)
	}
}
