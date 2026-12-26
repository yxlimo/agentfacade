// Tests added for the review pass pin the corners the happy-path suite
// cannot observe, including hardcoded subkey vectors computed independently
// of this package so a derivation change cannot silently move the goalposts

package secretcrypto

import (
	"bytes"
	"encoding/hex"
	"strings"
	"testing"
)

func TestSubkeyKnownAnswerVectors(t *testing.T) {
	// The expected hex values were computed with an independent Python
	// HKDF-SHA256 implementation over a master key of 0x42 repeated 32
	// times with a nil salt, and are pinned here as literals so neither
	// the implementation constants nor the subkey function itself can
	// conspire to produce a matching but wrong expectation
	master := bytes.Repeat([]byte{0x42}, 32)
	cases := []struct {
		purpose string
		want    string
	}{
		{"provider_key", "7bc6eb51222f77c752db0ee22c9bd1a78b14c198c62277d53aae1f6a8a06138d"},
		{"session", "7e2f28a4c4d3f563bb33c93d921de04ffa7c37d95eb2b68129124ea0f6adf1fa"},
		{"account_field", "38d852ef7c6de7f3dab21575929b0a4dd0caa9bd5bb6733c8aa383f3a142b80f"},
		{"gateway_key", "70a48cf16de3093db405292b4cd98e62fc460aef3d11a1ad6b5ba67caa75b188"},
	}
	for _, tc := range cases {
		t.Run(tc.purpose, func(t *testing.T) {
			got, err := subkey(master, Purpose(tc.purpose))
			if err != nil {
				t.Fatalf("subkey: %v", err)
			}
			if hex.EncodeToString(got) != tc.want {
				t.Errorf("subkey(%s) = %x, want %s", tc.purpose, got, tc.want)
			}
		})
	}
}

func TestNewKeyringRejectsNonPositiveVersions(t *testing.T) {
	good := bytes.Repeat([]byte{0x11}, masterKeyLen)
	cases := []struct {
		name    string
		current int
		keys    map[int][]byte
	}{
		{"zero non-current", 1, map[int][]byte{0: good, 1: good}},
		{"negative non-current", 1, map[int][]byte{-1: good, 1: good}},
		{"negative only", -2, map[int][]byte{-2: good}},
		{"zero alongside current two", 2, map[int][]byte{0: good, 2: good}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewKeyring(tc.current, tc.keys); err == nil {
				t.Error("NewKeyring succeeded with a non-positive version, want error")
			}
		})
	}
}

func TestSealAndOpenRejectBadContext(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	env, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("x"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	cases := []struct {
		name    string
		purpose Purpose
		id      string
		kind    string
	}{
		{"empty purpose", Purpose(""), "record-1", "api_key"},
		{"empty id", PurposeProviderKey, "", "api_key"},
		{"empty kind", PurposeProviderKey, "record-1", ""},
		{"newline in id", PurposeProviderKey, "re\ncord", "api_key"},
		{"carriage return in id", PurposeProviderKey, "re\rcord", "api_key"},
		{"nul in id", PurposeProviderKey, "re\x00cord", "api_key"},
		{"newline in kind", PurposeProviderKey, "record-1", "api\nkey"},
		{"carriage return in kind", PurposeProviderKey, "record-1", "api\rkey"},
		{"nul in kind", PurposeProviderKey, "record-1", "api\x00key"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ring.Seal(tc.purpose, tc.id, tc.kind, []byte("x")); err == nil {
				t.Error("Seal succeeded with bad context, want error")
			}
			if got, err := ring.Open(tc.purpose, tc.id, tc.kind, env); err == nil {
				t.Errorf("Open succeeded with bad context and returned %q, want error", got)
			}
		})
	}
}

func TestNilAndZeroKeyringDoNotPanic(t *testing.T) {
	real := mustKeyring(t, 1, map[int]byte{1: 0x11})
	env, err := real.Seal(PurposeProviderKey, "record-1", "api_key", []byte("x"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	stored := real.HashGatewayKey("test-gateway-secret-alpha")
	var zeroValue Keyring
	rings := map[string]*Keyring{
		"nil":          nil,
		"zero pointer": {},
		"zero value":   &zeroValue,
	}
	for name, ring := range rings {
		t.Run(name, func(t *testing.T) {
			if _, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("x")); err == nil {
				t.Error("Seal succeeded on an empty keyring, want error")
			}
			if got, err := ring.Open(PurposeProviderKey, "record-1", "api_key", env); err == nil {
				t.Errorf("Open succeeded on an empty keyring and returned %q, want error", got)
			}
			if got := ring.HashGatewayKey("test-gateway-secret-alpha"); got != "" {
				t.Errorf("HashGatewayKey on an empty keyring = %q, want empty", got)
			}
			if ring.VerifyGatewayKey("test-gateway-secret-alpha", stored) {
				t.Error("VerifyGatewayKey succeeded on an empty keyring, want false")
			}
		})
	}
}

func TestOpenRejectsEnvelopeEdgeFields(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	base, err := ring.Seal(PurposeAccountField, "record-1", "refresh_token", []byte("field secret"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	appendByte := func(in []byte) []byte {
		return append(append([]byte{}, in...), 0x00)
	}
	cases := []struct {
		name   string
		mutate func(env *Envelope)
	}{
		{"nil nonce", func(env *Envelope) { env.Nonce = nil }},
		{"long nonce", func(env *Envelope) { env.Nonce = appendByte(env.Nonce) }},
		{"nil dek nonce", func(env *Envelope) { env.DEKNonce = nil }},
		{"long dek nonce", func(env *Envelope) { env.DEKNonce = appendByte(env.DEKNonce) }},
		{"empty wrapped dek", func(env *Envelope) { env.WrappedDEK = nil }},
		{"long wrapped dek", func(env *Envelope) { env.WrappedDEK = appendByte(env.WrappedDEK) }},
		{"empty ciphertext", func(env *Envelope) { env.Ciphertext = nil }},
		{"long ciphertext", func(env *Envelope) { env.Ciphertext = appendByte(env.Ciphertext) }},
		{"key version zero", func(env *Envelope) { env.KeyVersion = 0 }},
		{"key version negative", func(env *Envelope) { env.KeyVersion = -1 }},
		{"version negative", func(env *Envelope) { env.Version = -1 }},
		{"version zero", func(env *Envelope) { env.Version = 0 }},
		{"version two", func(env *Envelope) { env.Version = 2 }},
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

func TestOpenRejectsEveryCiphertextAndWrappedDEKByteFlip(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	base, err := ring.Seal(PurposeProviderKey, "record-1", "api_key", []byte("tamper-matrix plaintext"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	// GCM tag verification must reject a flip at every position, so the
	// loop covers each byte instead of trusting one sampled position to
	// represent the whole authentication surface
	for i := range base.Ciphertext {
		env := cloneEnvelope(base)
		env.Ciphertext[i] ^= 0x01
		if got, err := ring.Open(PurposeProviderKey, "record-1", "api_key", env); err == nil {
			t.Fatalf("Open accepted ciphertext flip at byte %d and returned %q", i, got)
		}
	}
	for i := range base.WrappedDEK {
		env := cloneEnvelope(base)
		env.WrappedDEK[i] ^= 0x01
		if got, err := ring.Open(PurposeProviderKey, "record-1", "api_key", env); err == nil {
			t.Fatalf("Open accepted wrapped DEK flip at byte %d and returned %q", i, got)
		}
	}
}

func TestVerifyGatewayKeyHexFormsAndLongSecret(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	stored := ring.HashGatewayKey("test-gateway-secret-alpha")
	suffix := strings.TrimPrefix(stored, "hmac-sha256:v1:")
	// Hex decoding accepts upper case, so an upper-case suffix is the
	// same hash bytes and must verify rather than fail on spelling
	if !ring.VerifyGatewayKey("test-gateway-secret-alpha", "hmac-sha256:v1:"+strings.ToUpper(suffix)) {
		t.Error("VerifyGatewayKey rejected an upper-case hex suffix")
	}
	// Trailing whitespace is not part of the stored format, so it must
	// not be silently trimmed into a match
	if ring.VerifyGatewayKey("test-gateway-secret-alpha", stored+" \n") {
		t.Error("VerifyGatewayKey accepted a stored hash with trailing whitespace")
	}
	longSecret := strings.Repeat("long-gateway-secret-", 500)
	longStored := ring.HashGatewayKey(longSecret)
	if longStored == "" {
		t.Fatal("HashGatewayKey returned empty for a long secret")
	}
	if !ring.VerifyGatewayKey(longSecret, longStored) {
		t.Error("VerifyGatewayKey rejected the correct long secret")
	}
	if ring.VerifyGatewayKey(longSecret+"x", longStored) {
		t.Error("VerifyGatewayKey accepted a wrong long secret")
	}
}
