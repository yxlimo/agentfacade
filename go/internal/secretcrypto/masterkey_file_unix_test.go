//go:build unix

// Tests for the symlink and FIFO rejection paths that only exist on unix,
// because following a symlink or opening a FIFO would both break the
// single owner-only regular file contract for the master key

package secretcrypto

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestLoadOrCreateMasterKeyFileRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.key")
	key := bytes.Repeat([]byte{0x66}, 32)
	writeMasterKeyFixture(t, target, key, 0o600)
	link := filepath.Join(dir, "master.key")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("symlink fixture: %v", err)
	}
	_, err := LoadOrCreateMasterKeyFile(link)
	if err == nil {
		t.Fatal("loader followed a symlink to a valid key file, want error")
	}
	if !strings.Contains(err.Error(), "symlink") {
		t.Errorf("symlink rejection error = %v, want a symlink explanation", err)
	}
}

func TestLoadOrCreateMasterKeyFileRejectsFIFOWithoutBlocking(t *testing.T) {
	path := filepath.Join(t.TempDir(), "master.key")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skipf("environment cannot create a FIFO: %v", err)
	}
	// The loader runs behind a timeout because a regression that opens
	// the FIFO read-only would hang the test binary forever instead of
	// failing, and a leaked blocked goroutine is the lesser evil
	done := make(chan error, 1)
	go func() {
		_, err := LoadOrCreateMasterKeyFile(path)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("loader accepted a FIFO as a master key file, want error")
		}
		if !strings.Contains(err.Error(), "not a regular file") {
			t.Errorf("FIFO rejection error = %v, want a non-regular-file explanation", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("loader blocked on a FIFO instead of rejecting it")
	}
}
