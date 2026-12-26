// Envelope encryption for stored secrets, binding every ciphertext to its
// purpose, record id, and field kind through authenticated associated data
// comments in this package explain why a choice was made rather than what
// the code does, and never carry key material or plaintext in errors

package secretcrypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
)

// Purpose names one isolated subkey derivation context, so compromising the
// storage of one kind of secret never exposes the key material of another
type Purpose string

const (
	PurposeProviderKey  Purpose = "provider_key"
	PurposeSession      Purpose = "session"
	PurposeAccountField Purpose = "account_field"
	PurposeGatewayKey   Purpose = "gateway_key"

	envelopeVersion = 1
	dekLen          = 32
	nonceLen        = 12
)

// Envelope is one self-describing encrypted secret, carrying every parameter
// Open needs because the database row must not depend on sideband metadata
// that could drift from the ciphertext
type Envelope struct {
	Version    int
	KeyVersion int
	Nonce      []byte
	WrappedDEK []byte
	DEKNonce   []byte
	Ciphertext []byte
}

// Keyring holds every master key version still trusted for reading, with
// exactly one of them marked current for writing so rotation can add a new
// key without orphaning ciphertext sealed under the previous one
type Keyring struct {
	currentVersion int
	keys           map[int][]byte
}

// NewKeyring validates that the current version exists and that every key is
// a full 32 bytes, because a partially specified keyring would otherwise
// fail far from the configuration mistake that caused it
func NewKeyring(currentVersion int, keys map[int][]byte) (*Keyring, error) {
	if len(keys) == 0 {
		return nil, errors.New("secretcrypto: keyring has no keys")
	}
	if currentVersion < 1 {
		return nil, fmt.Errorf("secretcrypto: current key version %d must be positive", currentVersion)
	}
	copied := make(map[int][]byte, len(keys))
	for version, key := range keys {
		// Every stored version must be positive because envelopes record
		// the key version they were sealed under and a zero or negative
		// entry could never be addressed unambiguously after rotation
		if version < 1 {
			return nil, fmt.Errorf("secretcrypto: key version %d must be positive", version)
		}
		if len(key) != masterKeyLen {
			return nil, fmt.Errorf("secretcrypto: key version %d must be %d bytes", version, masterKeyLen)
		}
		stored := make([]byte, len(key))
		copy(stored, key)
		copied[version] = stored
	}
	if _, ok := copied[currentVersion]; !ok {
		return nil, fmt.Errorf("secretcrypto: current key version %d is not in the keyring", currentVersion)
	}
	return &Keyring{currentVersion: currentVersion, keys: copied}, nil
}

// CurrentVersion returns the key version new envelopes are sealed under, so
// storage migration can tell current rows from rows awaiting rewrap after a
// rotation without sealing a probe value
func (k *Keyring) CurrentVersion() int {
	if k == nil {
		return 0
	}
	return k.currentVersion
}

// validateContext rejects unknown purposes and separator characters in id or
// kind, because the AAD joins those fields with a literal pipe and an
// embedded pipe would let two different records produce identical AAD
func validateContext(purpose Purpose, id, kind string) error {
	switch purpose {
	case PurposeProviderKey, PurposeSession, PurposeAccountField, PurposeGatewayKey:
	default:
		return fmt.Errorf("secretcrypto: unknown purpose %q", string(purpose))
	}
	// Empty id or kind would make the AAD claim a record and field that do
	// not exist, and two such records would share one AAD by construction
	if id == "" || kind == "" {
		return errors.New("secretcrypto: id and kind must not be empty")
	}
	if strings.ContainsAny(id, "|\n\r\x00") || strings.ContainsAny(kind, "|\n\r\x00") {
		return errors.New("secretcrypto: id and kind must not contain a separator or control character")
	}
	return nil
}

func dataAAD(purpose Purpose, id, kind string) []byte {
	return []byte(fmt.Sprintf("agentfacade/secrets/v1|%s|%s|%s", string(purpose), id, kind))
}

func wrapAAD(keyVersion int, purpose Purpose, id, kind string) []byte {
	return []byte(fmt.Sprintf("agentfacade/secrets/wrap/v1|%d|%s|%s|%s", keyVersion, string(purpose), id, kind))
}

// subkey derives the 32-byte purpose subkey from a master key with HKDF, so
// each purpose gets independent key material from one stored master secret
func subkey(masterKey []byte, purpose Purpose) ([]byte, error) {
	info := fmt.Sprintf("agentfacade/secrets/%s/v1", string(purpose))
	derived, err := hkdf.Key(sha256.New, masterKey, nil, info, dekLen)
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: derive %s subkey: %w", string(purpose), err)
	}
	return derived, nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: create cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: create GCM: %w", err)
	}
	return gcm, nil
}

func randomBytes(n int) ([]byte, error) {
	out := make([]byte, n)
	if _, err := rand.Read(out); err != nil {
		return nil, fmt.Errorf("secretcrypto: read randomness: %w", err)
	}
	return out, nil
}

// Seal encrypts plaintext under a fresh random data key and wraps that data
// key under the current purpose subkey, because a fresh data key per record
// limits the blast radius of any single key compromise to one secret
func (k *Keyring) Seal(purpose Purpose, id, kind string, plaintext []byte) (Envelope, error) {
	if k == nil {
		return Envelope{}, errors.New("secretcrypto: nil keyring")
	}
	if err := validateContext(purpose, id, kind); err != nil {
		return Envelope{}, err
	}
	master, ok := k.keys[k.currentVersion]
	if !ok {
		return Envelope{}, fmt.Errorf("secretcrypto: current key version %d is not in the keyring", k.currentVersion)
	}
	kek, err := subkey(master, purpose)
	if err != nil {
		return Envelope{}, err
	}
	defer clear(kek)

	dek, err := randomBytes(dekLen)
	if err != nil {
		return Envelope{}, err
	}
	defer clear(dek)

	nonce, err := randomBytes(nonceLen)
	if err != nil {
		return Envelope{}, err
	}
	dekNonce, err := randomBytes(nonceLen)
	if err != nil {
		return Envelope{}, err
	}

	dekGCM, err := newGCM(dek)
	if err != nil {
		return Envelope{}, err
	}
	// GCM Seal reads the plaintext without retaining it, so the caller slice
	// stays free to reuse its buffer after Seal returns
	ciphertext := dekGCM.Seal(nil, nonce, plaintext, dataAAD(purpose, id, kind))

	kekGCM, err := newGCM(kek)
	if err != nil {
		return Envelope{}, err
	}
	wrapped := kekGCM.Seal(nil, dekNonce, dek, wrapAAD(k.currentVersion, purpose, id, kind))

	return Envelope{
		Version:    envelopeVersion,
		KeyVersion: k.currentVersion,
		Nonce:      nonce,
		WrappedDEK: wrapped,
		DEKNonce:   dekNonce,
		Ciphertext: ciphertext,
	}, nil
}

// Open reverses Seal using the master key version recorded in the envelope
// and returns an error rather than partial plaintext on any mismatch,
// because releasing unverified bytes would let tampered rows leak into
// callers that treat a nil error as proof of authenticity
func (k *Keyring) Open(purpose Purpose, id, kind string, env Envelope) ([]byte, error) {
	if k == nil {
		return nil, errors.New("secretcrypto: nil keyring")
	}
	if err := validateContext(purpose, id, kind); err != nil {
		return nil, err
	}
	if env.Version != envelopeVersion {
		return nil, fmt.Errorf("secretcrypto: unsupported envelope version %d", env.Version)
	}
	master, ok := k.keys[env.KeyVersion]
	if !ok {
		return nil, fmt.Errorf("secretcrypto: key version %d is not in the keyring", env.KeyVersion)
	}
	if len(env.Nonce) != nonceLen {
		return nil, errors.New("secretcrypto: data nonce has the wrong length")
	}
	if len(env.DEKNonce) != nonceLen {
		return nil, errors.New("secretcrypto: DEK nonce has the wrong length")
	}
	kek, err := subkey(master, purpose)
	if err != nil {
		return nil, err
	}
	defer clear(kek)
	kekGCM, err := newGCM(kek)
	if err != nil {
		return nil, err
	}
	// A wrapped key that is not exactly one DEK plus its GCM tag can never
	// unwrap correctly, so reject it before involving the cipher at all
	if len(env.WrappedDEK) != dekLen+kekGCM.Overhead() {
		return nil, errors.New("secretcrypto: wrapped DEK has the wrong length")
	}
	dek, err := kekGCM.Open(nil, env.DEKNonce, env.WrappedDEK, wrapAAD(env.KeyVersion, purpose, id, kind))
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: unwrap data key: %w", err)
	}
	defer clear(dek)
	if len(dek) != dekLen {
		return nil, errors.New("secretcrypto: unwrapped data key has the wrong length")
	}
	dekGCM, err := newGCM(dek)
	if err != nil {
		return nil, err
	}
	plaintext, err := dekGCM.Open(nil, env.Nonce, env.Ciphertext, dataAAD(purpose, id, kind))
	if err != nil {
		return nil, fmt.Errorf("secretcrypto: decrypt secret: %w", err)
	}
	return plaintext, nil
}
