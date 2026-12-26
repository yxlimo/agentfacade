// Master key generation, parsing, and on-disk loading for secretcrypto
// comments in this package explain why a choice was made rather than what
// the code does, and never carry key material or plaintext in errors

package secretcrypto

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// masterKeyLen is fixed at 32 bytes because every derived subkey and every
// per-record data key is an AES-256 key, so a shorter master would silently
// weaken the whole keyring below the advertised strength
const masterKeyLen = 32

// GenerateMasterKey returns 32 fresh random bytes suitable as a master key
func GenerateMasterKey() ([]byte, error) {
	key := make([]byte, masterKeyLen)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("secretcrypto: generate master key: %w", err)
	}
	return key, nil
}

// ParseMasterKey decodes base64-encoded key text after trimming surrounding
// whitespace and requires exactly 32 decoded bytes, because accepting other
// lengths would let a truncated or mistyped operator-supplied key silently
// share a keyring with a full-length one
func ParseMasterKey(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("secretcrypto: master key is empty")
	}
	// Standard padding is what LoadOrCreateMasterKeyFile writes and what
	// shell tooling such as `openssl rand -base64 32` emits, while the raw
	// and URL-safe alphabets cover hand-pasted values that lost padding in
	// transit, so all four are tried before rejecting the input
	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		decoded, err := enc.DecodeString(trimmed)
		if err != nil {
			continue
		}
		if len(decoded) != masterKeyLen {
			return nil, fmt.Errorf("secretcrypto: master key must decode to %d bytes", masterKeyLen)
		}
		return decoded, nil
	}
	return nil, errors.New("secretcrypto: master key is not valid base64")
}

// errMasterKeyFileEmpty marks a zero-length key file, which usually means a
// concurrent creator has opened the file with O_EXCL but has not written yet
// so the reader retries briefly instead of rejecting the winner's key
var errMasterKeyFileEmpty = errors.New("secretcrypto: master key file is empty")

// writeMasterKeyContent writes the encoded key to an already-created file
// through the descriptor that createMasterKeyFile opened with O_EXCL, because
// writing by path after creation would let a swapped path receive key material
func writeMasterKeyContent(file *os.File, content string) error {
	_, err := io.WriteString(file, content)
	return err
}

// LoadOrCreateMasterKeyFile reads the base64 master key at path, creating it
// with mode 0600 when missing so first boot needs no manual key step, and it
// refuses a file readable by group or others because on a shared host that
// mode would hand the master key to every local account
//
// An existing file is read first and only a missing file triggers key
// generation, because generating before checking existence would make a
// plain restart depend on the RNG for no reason
func LoadOrCreateMasterKeyFile(path string) ([]byte, error) {
	return loadOrCreateMasterKeyFile(path, GenerateMasterKey, writeMasterKeyContent)
}

// LoadMasterKeyFile reads an existing master key file without creating one,
// because rotation keeps previous key versions in sidecar files that must
// fail closed when absent instead of silently generating a fresh key that
// decrypts nothing
func LoadMasterKeyFile(path string) ([]byte, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("secretcrypto: master key file path is empty")
	}
	// A racing creator can leave a briefly empty file, so retry briefly
	// rather than reporting a corrupt key for a healthy first boot
	for attempt := 0; ; attempt++ {
		key, notExist, err := readExistingMasterKeyFile(path)
		if err == nil && !notExist {
			return key, nil
		}
		if errors.Is(err, errMasterKeyFileEmpty) && attempt < 100 {
			time.Sleep(10 * time.Millisecond)
			continue
		}
		if notExist {
			return nil, fmt.Errorf("secretcrypto: master key file %s does not exist", path)
		}
		return nil, err
	}
}

// loadOrCreateMasterKeyFile receives its RNG and writer as parameters so tests
// can prove existing-file reads skip generation and write failures clean up
// without any mutable package-level state in production code
func loadOrCreateMasterKeyFile(path string, generate func() ([]byte, error), write func(*os.File, string) error) ([]byte, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("secretcrypto: master key file path is empty")
	}
	// A racing creator can leave a briefly empty file or win the O_EXCL
	// create between our read and our create, so both outcomes loop back
	// to the read path under a bounded retry instead of returning a key
	// that disagrees with the file the winner wrote
	for attempt := 0; ; attempt++ {
		key, notExist, err := readExistingMasterKeyFile(path)
		if err == nil && !notExist {
			return key, nil
		}
		if errors.Is(err, errMasterKeyFileEmpty) {
			if attempt >= 100 {
				return nil, err
			}
			time.Sleep(10 * time.Millisecond)
			continue
		}
		if !notExist {
			return nil, err
		}
		key, err = generate()
		if err != nil {
			return nil, err
		}
		err = createMasterKeyFile(path, key, write)
		if err == nil {
			return key, nil
		}
		if errors.Is(err, fs.ErrExist) && attempt < 100 {
			continue
		}
		return nil, err
	}
}

// readExistingMasterKeyFile opens path once and validates the file through
// that same descriptor, because stat-then-read by name would let a swapped
// symlink or a permission change slip between the check and the read
// The returned bool reports a missing file separately so the caller creates
// the key only in that case, while every other failure is final
func readExistingMasterKeyFile(path string) ([]byte, bool, error) {
	// Lstat before opening rejects symlinks and non-regular files such as
	// FIFOs without ever opening them, because opening a FIFO read-only
	// would block until a writer appears and hang first boot
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, true, nil
		}
		return nil, false, fmt.Errorf("secretcrypto: stat master key file: %w", err)
	}
	if err := validateMasterKeyFileInfo(info); err != nil {
		return nil, false, err
	}
	file, err := openMasterKeyReadOnly(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, true, nil
		}
		return nil, false, fmt.Errorf("secretcrypto: open master key file: %w", err)
	}
	defer func() { _ = file.Close() }()
	// The descriptor check repeats the Lstat verdict on the file actually
	// opened, because the path could have been swapped in between and only
	// the descriptor identity proves the checks covered the bytes read
	info, err = file.Stat()
	if err != nil {
		return nil, false, fmt.Errorf("secretcrypto: stat master key file: %w", err)
	}
	if err := validateMasterKeyFileInfo(info); err != nil {
		return nil, false, err
	}
	// The read is bounded because a master key file holds 44 base64
	// characters plus whitespace and anything far larger is not a key file
	// worth buffering whole into memory
	data, err := io.ReadAll(io.LimitReader(file, 8192))
	if err != nil {
		return nil, false, fmt.Errorf("secretcrypto: read master key file: %w", err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return nil, false, errMasterKeyFileEmpty
	}
	key, err := ParseMasterKey(string(data))
	if err != nil {
		return nil, false, err
	}
	return key, false, nil
}

// validateMasterKeyFileInfo rejects directories, symlinks, FIFOs and other
// non-regular files plus any group or other permission bits, because the
// master key must come from exactly one owner-only plain file
func validateMasterKeyFileInfo(info fs.FileInfo) error {
	if info.Mode()&fs.ModeSymlink != 0 {
		return errors.New("secretcrypto: master key file path is a symlink")
	}
	if info.IsDir() {
		return errors.New("secretcrypto: master key file path is a directory")
	}
	if !info.Mode().IsRegular() {
		return errors.New("secretcrypto: master key file path is not a regular file")
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("secretcrypto: master key file permissions %04o are wider than 0600", perm)
	}
	return nil
}

// createMasterKeyFile writes key to a brand-new 0600 file and fsyncs the
// file and its parent directory, because without the directory sync a crash
// could lose the directory entry while the returned key lives only in RAM
// A failed write or close removes the file this call just created, because
// leaving an empty or truncated key file behind would poison every later
// boot with a parse error that no restart can heal
func createMasterKeyFile(path string, key []byte, write func(*os.File, string) error) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("secretcrypto: create master key file: %w", err)
	}
	encoded := base64.StdEncoding.EncodeToString(key) + "\n"
	if err := write(file, encoded); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return fmt.Errorf("secretcrypto: write master key file: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return fmt.Errorf("secretcrypto: sync master key file: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("secretcrypto: write master key file: %w", err)
	}
	if err := syncParentDir(filepath.Dir(path)); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("secretcrypto: sync master key directory: %w", err)
	}
	return nil
}
