// Master key generation, parsing, and on-disk loading for secretcrypto
// comments in this package explain why a choice was made rather than what
// the code does, and never carry key material or plaintext in errors

package secretcrypto

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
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

// LoadOrCreateMasterKeyFile reads the base64 master key at path, creating it
// with mode 0600 when missing so first boot needs no manual key step, and it
// refuses a file readable by group or others because on a shared host that
// mode would hand the master key to every local account
func LoadOrCreateMasterKeyFile(path string) ([]byte, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("secretcrypto: master key file path is empty")
	}
	key, err := GenerateMasterKey()
	if err != nil {
		return nil, err
	}
	// O_EXCL closes the create-or-read race between two processes booting at
	// once, since the loser falls through to the read path instead of
	// overwriting the winner's freshly written key
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err == nil {
		encoded := base64.StdEncoding.EncodeToString(key) + "\n"
		if _, werr := file.WriteString(encoded); werr != nil {
			_ = file.Close()
			return nil, fmt.Errorf("secretcrypto: write master key file: %w", werr)
		}
		if cerr := file.Close(); cerr != nil {
			return nil, fmt.Errorf("secretcrypto: write master key file: %w", cerr)
		}
		return key, nil
	}
	if !errors.Is(err, fs.ErrExist) {
		// A missing parent directory lands here on purpose, because silently
		// creating directories would let a typo place the master key in an
		// unexpected location
		return nil, fmt.Errorf("secretcrypto: create master key file: %w", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: stat master key file: %w", err)
	}
	if info.IsDir() {
		return nil, errors.New("secretcrypto: master key file path is a directory")
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return nil, fmt.Errorf("secretcrypto: master key file permissions %04o are wider than 0600", perm)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: read master key file: %w", err)
	}
	return ParseMasterKey(string(data))
}
