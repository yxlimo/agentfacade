// One-way hashing of gateway API keys so a database leak exposes no usable
// credential, with verification that survives master key rotation
// comments in this package explain why a choice was made rather than what
// the code does, and never carry key material or plaintext in errors

package secretcrypto

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"strings"
)

// GatewayKeyHashPrefix marks stored one-way gateway key hashes, separate from
// any key version so a future scheme change can be distinguished from key
// rotation
const GatewayKeyHashPrefix = "hmac-sha256:v1:"

// IsGatewayKeyHash reports whether value is a well-formed gateway hash so
// migration can keep it verbatim rather than hashing a hash or a malformed
// prefix
func IsGatewayKeyHash(value string) bool {
	rest, ok := strings.CutPrefix(value, GatewayKeyHashPrefix)
	if !ok {
		return false
	}
	decoded, err := hex.DecodeString(rest)
	return err == nil && len(decoded) == sha256.Size
}

func gatewayMAC(subkeyBytes []byte, secret string) []byte {
	mac := hmac.New(sha256.New, subkeyBytes)
	// The secret is written only into the MAC state, never into an error,
	// a log line, or the returned hash, because every one of those sinks
	// would outlive the caller's memory handling
	_, _ = mac.Write([]byte(secret))
	return mac.Sum(nil)
}

// HashGatewayKey returns hmac-sha256:v1:<hex> under the current gateway-key
// subkey and returns an empty string for an empty secret or a derivation
// failure, because emitting a well-formed hash of nothing would create a
// credential that verifies against every empty bearer token
func (k *Keyring) HashGatewayKey(secret string) string {
	if k == nil || secret == "" {
		return ""
	}
	master, ok := k.keys[k.currentVersion]
	if !ok {
		return ""
	}
	sub, err := subkey(master, PurposeGatewayKey)
	if err != nil {
		return ""
	}
	defer clear(sub)
	return GatewayKeyHashPrefix + hex.EncodeToString(gatewayMAC(sub, secret))
}

// VerifyGatewayKey reports whether secret matches a stored hash under any
// key version still in the keyring, because hashing always uses the current
// version and a rotation that invalidated every gateway key would lock out
// all callers the moment a new master key became current
func (k *Keyring) VerifyGatewayKey(secret, stored string) bool {
	if k == nil || secret == "" || stored == "" {
		return false
	}
	rest, ok := strings.CutPrefix(stored, GatewayKeyHashPrefix)
	if !ok {
		return false
	}
	want, err := hex.DecodeString(rest)
	if err != nil || len(want) != sha256.Size {
		return false
	}
	matched := false
	// Every version is always compared and the results accumulated, because
	// returning on the first match would leak through timing which key
	// version a valid secret was hashed under
	for _, master := range k.keys {
		sub, err := subkey(master, PurposeGatewayKey)
		if err != nil {
			continue
		}
		got := gatewayMAC(sub, secret)
		if subtle.ConstantTimeCompare(got, want) == 1 {
			matched = true
		}
		clear(sub)
	}
	return matched
}
