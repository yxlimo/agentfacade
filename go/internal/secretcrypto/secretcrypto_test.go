// Tests pin the envelope contract downstream wiring depends on, including
// randomized keys observable only by unwrapping with a known master key

package secretcrypto

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func mustKeyring(t *testing.T, current int, seeds map[int]byte) *Keyring {
	t.Helper()
	keys := make(map[int][]byte, len(seeds))
	for version, seed := range seeds {
		keys[version] = bytes.Repeat([]byte{seed}, masterKeyLen)
	}
	ring, err := NewKeyring(current, keys)
	if err != nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	return ring
}

func cloneEnvelope(env Envelope) Envelope {
	dup := func(in []byte) []byte {
		out := make([]byte, len(in))
		copy(out, in)
		return out
	}
	return Envelope{
		Version:    env.Version,
		KeyVersion: env.KeyVersion,
		Nonce:      dup(env.Nonce),
		WrappedDEK: dup(env.WrappedDEK),
		DEKNonce:   dup(env.DEKNonce),
		Ciphertext: dup(env.Ciphertext),
	}
}

func flip(b []byte) []byte {
	out := make([]byte, len(b))
	copy(out, b)
	if len(out) > 0 {
		out[0] ^= 0xff
	}
	return out
}

// unwrapDEKForTest unwraps the data key with a known master key so tests can
// observe per-record DEK randomness that ciphertext differences alone would
// mask through the randomized wrapping nonce
func unwrapDEKForTest(t *testing.T, master []byte, purpose Purpose, id, kind string, env Envelope) []byte {
	t.Helper()
	kek, err := subkey(master, purpose)
	if err != nil {
		t.Fatalf("subkey: %v", err)
	}
	block, err := aes.NewCipher(kek)
	if err != nil {
		t.Fatalf("aes: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	dek, err := gcm.Open(nil, env.DEKNonce, env.WrappedDEK, wrapAAD(env.KeyVersion, purpose, id, kind))
	if err != nil {
		t.Fatalf("unwrap: %v", err)
	}
	return dek
}

func TestSealOpenRoundTripAllPurposes(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	purposes := []Purpose{PurposeProviderKey, PurposeSession, PurposeAccountField, PurposeGatewayKey}
	plaintext := []byte("test plaintext alpha")
	for _, purpose := range purposes {
		t.Run(string(purpose), func(t *testing.T) {
			env, err := ring.Seal(purpose, "record-1", "api_key", plaintext)
			if err != nil {
				t.Fatalf("Seal: %v", err)
			}
			if env.Version != 1 {
				t.Errorf("Version = %d, want 1", env.Version)
			}
			if env.KeyVersion != 1 {
				t.Errorf("KeyVersion = %d, want 1", env.KeyVersion)
			}
			if len(env.Nonce) != 12 || len(env.DEKNonce) != 12 {
				t.Errorf("nonce lengths = %d/%d, want 12/12", len(env.Nonce), len(env.DEKNonce))
			}
			if len(env.WrappedDEK) != 48 {
				t.Errorf("WrappedDEK length = %d, want 48 (32-byte DEK plus GCM tag)", len(env.WrappedDEK))
			}
			if len(env.Ciphertext) != len(plaintext)+16 {
				t.Errorf("Ciphertext length = %d, want plaintext plus 16-byte GCM tag", len(env.Ciphertext))
			}
			got, err := ring.Open(purpose, "record-1", "api_key", env)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if !bytes.Equal(got, plaintext) {
				t.Errorf("round-trip = %q, want %q", got, plaintext)
			}
		})
	}
}

func TestSealOpenEmptyPlaintext(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	env, err := ring.Seal(PurposeSession, "record-1", "token", nil)
	if err != nil {
		t.Fatalf("Seal empty: %v", err)
	}
	got, err := ring.Open(PurposeSession, "record-1", "token", env)
	if err != nil {
		t.Fatalf("Open empty: %v", err)
	}
	if len(got) != 0 {
		t.Errorf("round-trip empty = %q, want empty", got)
	}
}

func TestSealUsesFreshRandomness(t *testing.T) {
	master := bytes.Repeat([]byte{0x11}, masterKeyLen)
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	plaintext := []byte("same plaintext twice")
	first, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", plaintext)
	if err != nil {
		t.Fatalf("Seal first: %v", err)
	}
	second, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", plaintext)
	if err != nil {
		t.Fatalf("Seal second: %v", err)
	}
	if bytes.Equal(first.Nonce, second.Nonce) {
		t.Error("two seals share a data nonce")
	}
	if bytes.Equal(first.DEKNonce, second.DEKNonce) {
		t.Error("two seals share a DEK nonce")
	}
	if bytes.Equal(first.WrappedDEK, second.WrappedDEK) {
		t.Error("two seals share a wrapped DEK")
	}
	if bytes.Equal(first.Ciphertext, second.Ciphertext) {
		t.Error("two seals share a ciphertext")
	}
	// Ciphertext differences could be produced by the random nonces alone
	// even with a fixed DEK, so the unwrapped data keys themselves must
	// differ between the two seals
	firstDEK := unwrapDEKForTest(t, master, PurposeProviderKey, "record-1", "api_key", first)
	secondDEK := unwrapDEKForTest(t, master, PurposeProviderKey, "record-1", "api_key", second)
	if len(firstDEK) != 32 {
		t.Errorf("unwrapped DEK length = %d, want 32", len(firstDEK))
	}
	if bytes.Equal(firstDEK, secondDEK) {
		t.Error("two seals share the same data key")
	}
}

func TestOpenRejectsTamperedEnvelope(t *testing.T) {
	ring := mustKeyring(t, 2, map[int]byte{1: 0x11, 2: 0x22})
	base, err := ring.Seal(PurposeAccountField, "record-1", "refresh_token", []byte("field secret"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	cases := []struct {
		name   string
		mutate func(env *Envelope)
	}{
		{"ciphertext bit flip", func(env *Envelope) { env.Ciphertext = flip(env.Ciphertext) }},
		{"nonce bit flip", func(env *Envelope) { env.Nonce = flip(env.Nonce) }},
		{"wrapped dek bit flip", func(env *Envelope) { env.WrappedDEK = flip(env.WrappedDEK) }},
		{"dek nonce bit flip", func(env *Envelope) { env.DEKNonce = flip(env.DEKNonce) }},
		{"key version switched to other known version", func(env *Envelope) { env.KeyVersion = 1 }},
		{"key version missing", func(env *Envelope) { env.KeyVersion = 99 }},
		{"envelope version zero", func(env *Envelope) { env.Version = 0 }},
		{"envelope version two", func(env *Envelope) { env.Version = 2 }},
		{"nonce truncated", func(env *Envelope) { env.Nonce = env.Nonce[:8] }},
		{"dek nonce truncated", func(env *Envelope) { env.DEKNonce = env.DEKNonce[:8] }},
		{"wrapped dek truncated", func(env *Envelope) { env.WrappedDEK = env.WrappedDEK[:20] }},
		{"ciphertext truncated", func(env *Envelope) { env.Ciphertext = env.Ciphertext[:len(env.Ciphertext)-1] }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := cloneEnvelope(base)
			tc.mutate(&env)
			got, err := ring.Open(PurposeAccountField, "record-1", "refresh_token", env)
			if err == nil {
				t.Fatalf("Open succeeded with %q, want error", got)
			}
			if got != nil {
				t.Errorf("Open returned %q alongside error, want no plaintext", got)
			}
		})
	}
}

func TestOpenBindsPurposeIDAndKind(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	env, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("bound secret"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	cases := []struct {
		name    string
		purpose Purpose
		id      string
		kind    string
	}{
		{"wrong purpose", PurposeSession, "record-1", "api_key"},
		{"wrong id", PurposeProviderKey, "record-2", "api_key"},
		{"wrong kind", PurposeProviderKey, "record-1", "refresh_token"},
		{"empty id", PurposeProviderKey, "", "api_key"},
		{"empty kind", PurposeProviderKey, "record-1", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ring.Open(tc.purpose, tc.id, tc.kind, env)
			if err == nil {
				t.Fatalf("Open succeeded with %q, want AAD-binding error", got)
			}
			if got != nil {
				t.Errorf("Open returned %q alongside error, want no plaintext", got)
			}
		})
	}
}

func TestSealRejectsSeparatorInjection(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	// Without this rejection id "a|b" with kind "c" and id "a" with kind
	// "b|c" would produce identical AAD and cross-bind records
	if _, err := ring.Seal(PurposeProviderKey, "a|b", "c", []byte("x")); err == nil {
		t.Error("Seal with pipe in id succeeded, want error")
	}
	if _, err := ring.Seal(PurposeProviderKey, "a", "b|c", []byte("x")); err == nil {
		t.Error("Seal with pipe in kind succeeded, want error")
	}
}

func TestUnknownPurposeRejected(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	if _, err := ring.Seal(Purpose("bogus"), "record-1", "api_key", []byte("x")); err == nil {
		t.Error("Seal with unknown purpose succeeded, want error")
	}
	env, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("x"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	if _, err := ring.Open(Purpose("bogus"), "record-1", "api_key", env); err == nil {
		t.Error("Open with unknown purpose succeeded, want error")
	}
}

func TestKeyringRotationKeepsOldCiphertextReadable(t *testing.T) {
	ringV1 := mustKeyring(t, 1, map[int]byte{1: 0x11})
	oldEnv, err := ringV1.Seal(PurposeSession, "record-1", "token", []byte("old secret"))
	if err != nil {
		t.Fatalf("Seal under v1: %v", err)
	}
	ringBoth := mustKeyring(t, 2, map[int]byte{1: 0x11, 2: 0x22})
	got, err := ringBoth.Open(PurposeSession, "record-1", "token", oldEnv)
	if err != nil {
		t.Fatalf("Open old ciphertext after rotation: %v", err)
	}
	if string(got) != "old secret" {
		t.Errorf("rotated round-trip = %q, want %q", got, "old secret")
	}
	newEnv, err := ringBoth.Seal(PurposeSession, "record-1", "token", []byte("new secret"))
	if err != nil {
		t.Fatalf("Seal under v2: %v", err)
	}
	if newEnv.KeyVersion != 2 {
		t.Errorf("new KeyVersion = %d, want currentVersion 2", newEnv.KeyVersion)
	}
	ringV2Only := mustKeyring(t, 2, map[int]byte{2: 0x22})
	if _, err := ringV2Only.Open(PurposeSession, "record-1", "token", oldEnv); err == nil {
		t.Error("Open old ciphertext without its key version succeeded, want error")
	}
}

func TestNewKeyringValidation(t *testing.T) {
	good := bytes.Repeat([]byte{0x11}, masterKeyLen)
	cases := []struct {
		name    string
		current int
		keys    map[int][]byte
	}{
		{"no keys", 1, nil},
		{"current missing", 2, map[int][]byte{1: good}},
		{"short key", 1, map[int][]byte{1: good[:31]}},
		{"long key", 1, map[int][]byte{1: append(append([]byte{}, good...), 0x00)}},
		{"zero current version", 0, map[int][]byte{0: good}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewKeyring(tc.current, tc.keys); err == nil {
				t.Error("NewKeyring succeeded, want error")
			}
		})
	}
}

func TestNewKeyringCopiesCallerKeys(t *testing.T) {
	callerKey := bytes.Repeat([]byte{0x11}, masterKeyLen)
	ring, err := NewKeyring(1, map[int][]byte{1: callerKey})
	if err != nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	// Mutating the caller's slice afterwards must not rewrite keyring state,
	// because the caller may reuse that buffer for another purpose
	for i := range callerKey {
		callerKey[i] = 0x99
	}
	env, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("copy secret"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	master := bytes.Repeat([]byte{0x11}, masterKeyLen)
	dek := unwrapDEKForTest(t, master, PurposeProviderKey, "record-1", "api_key", env)
	if len(dek) != 32 {
		t.Errorf("unwrapped DEK length = %d, want 32", len(dek))
	}
}

func TestAADFormatsAreExact(t *testing.T) {
	if got := string(dataAAD(PurposeProviderKey, "record-1", "api_key")); got != "agentfacade/secrets/v1|provider_key|record-1|api_key" {
		t.Errorf("data AAD = %q", got)
	}
	if got := string(wrapAAD(3, PurposeSession, "record-1", "token")); got != "agentfacade/secrets/wrap/v1|3|session|record-1|token" {
		t.Errorf("wrap AAD = %q", got)
	}
}

func TestSubkeyPurposeSeparation(t *testing.T) {
	master := bytes.Repeat([]byte{0x42}, masterKeyLen)
	first, err := subkey(master, PurposeProviderKey)
	if err != nil {
		t.Fatalf("subkey: %v", err)
	}
	again, err := subkey(master, PurposeProviderKey)
	if err != nil {
		t.Fatalf("subkey again: %v", err)
	}
	if !bytes.Equal(first, again) {
		t.Error("same master and purpose derived different subkeys")
	}
	if len(first) != 32 {
		t.Errorf("subkey length = %d, want 32", len(first))
	}
	for _, purpose := range []Purpose{PurposeSession, PurposeAccountField, PurposeGatewayKey} {
		other, err := subkey(master, purpose)
		if err != nil {
			t.Fatalf("subkey %s: %v", purpose, err)
		}
		if bytes.Equal(first, other) {
			t.Errorf("subkey for %s equals provider_key subkey", purpose)
		}
	}
}

// TestHKDFRFC5869TestCase1 pins the stdlib HKDF wiring against the RFC 5869
// SHA-256 test case 1 inputs, with the expected output computed by an
// independent Python HMAC implementation of the RFC expand step
func TestHKDFRFC5869TestCase1(t *testing.T) {
	ikm, err := hex.DecodeString("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b")
	if err != nil {
		t.Fatalf("decode ikm: %v", err)
	}
	salt, err := hex.DecodeString("000102030405060708090a0b0c")
	if err != nil {
		t.Fatalf("decode salt: %v", err)
	}
	info, err := hex.DecodeString("f0f1f2f3f4f5f6f7f8f9")
	if err != nil {
		t.Fatalf("decode info: %v", err)
	}
	wantPRK := "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5"
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		t.Fatalf("Extract: %v", err)
	}
	if hex.EncodeToString(prk) != wantPRK {
		t.Errorf("PRK = %x, want %s", prk, wantPRK)
	}
	wantOKM := "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
	okm, err := hkdf.Key(sha256.New, ikm, salt, string(info), 42)
	if err != nil {
		t.Fatalf("Key: %v", err)
	}
	if hex.EncodeToString(okm) != wantOKM {
		t.Errorf("OKM = %x, want %s", okm, wantOKM)
	}
}
