// Tests pin the gateway key hash format, strict verification failures, and
// survival across master key rotation

package secretcrypto

import (
	"encoding/hex"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestHashGatewayKeyFormatAndVerify(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	stored := ring.HashGatewayKey("test-gateway-secret-alpha")
	if !strings.HasPrefix(stored, "hmac-sha256:v1:") {
		t.Fatalf("hash = %q, want hmac-sha256:v1: prefix", stored)
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(stored, "hmac-sha256:v1:"))
	if err != nil {
		t.Fatalf("hash suffix is not hex: %v", err)
	}
	if len(raw) != 32 {
		t.Errorf("hash length = %d bytes, want 32", len(raw))
	}
	if again := ring.HashGatewayKey("test-gateway-secret-alpha"); again != stored {
		t.Error("same secret hashed differently under the same keyring")
	}
	if other := ring.HashGatewayKey("test-gateway-secret-beta"); other == stored {
		t.Error("different secrets produced the same hash")
	}
	if !ring.VerifyGatewayKey("test-gateway-secret-alpha", stored) {
		t.Error("VerifyGatewayKey rejected the correct secret")
	}
}

func TestVerifyGatewayKeyRejectsWrongAndMalformed(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	stored := ring.HashGatewayKey("test-gateway-secret-alpha")
	cases := []struct {
		name   string
		secret string
		stored string
	}{
		{"wrong secret", "test-gateway-secret-beta", stored},
		{"empty secret", "", stored},
		{"empty stored", "test-gateway-secret-alpha", ""},
		{"both empty", "", ""},
		{"no prefix", "test-gateway-secret-alpha", strings.TrimPrefix(stored, "hmac-sha256:v1:")},
		{"wrong scheme version", "test-gateway-secret-alpha", "hmac-sha256:v2:" + strings.TrimPrefix(stored, "hmac-sha256:v1:")},
		{"bad hex", "test-gateway-secret-alpha", "hmac-sha256:v1:not-hex!!"},
		{"short hex", "test-gateway-secret-alpha", "hmac-sha256:v1:00ff"},
		{"odd length hex", "test-gateway-secret-alpha", "hmac-sha256:v1:abc"},
		{"tampered hash", "test-gateway-secret-alpha", tamperLastHexDigit(stored)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// The tampered case flips the last nibble to another hex digit,
			// which must not verify even though the format stays well-formed
			if tc.name == "tampered hash" && ring.VerifyGatewayKey(tc.secret, tc.stored) {
				t.Fatal("tampered hash verified")
			}
			if ring.VerifyGatewayKey(tc.secret, tc.stored) {
				t.Errorf("VerifyGatewayKey(%q, %q) = true, want false", tc.secret, tc.stored)
			}
		})
	}
}

func TestHashGatewayKeyEmptySecret(t *testing.T) {
	ring := mustKeyring(t, 1, map[int]byte{1: 0x11})
	if got := ring.HashGatewayKey(""); got != "" {
		t.Errorf("HashGatewayKey(empty) = %q, want empty", got)
	}
}

func TestVerifyGatewayKeySurvivesRotation(t *testing.T) {
	ringV1 := mustKeyring(t, 1, map[int]byte{1: 0x11})
	stored := ringV1.HashGatewayKey("test-gateway-secret-alpha")
	ringBoth := mustKeyring(t, 2, map[int]byte{1: 0x11, 2: 0x22})
	if !ringBoth.VerifyGatewayKey("test-gateway-secret-alpha", stored) {
		t.Error("hash made under v1 does not verify after current version moved to v2")
	}
	ringV2Only := mustKeyring(t, 2, map[int]byte{2: 0x22})
	if ringV2Only.VerifyGatewayKey("test-gateway-secret-alpha", stored) {
		t.Error("hash made under v1 verifies without v1 in the keyring")
	}
	fresh := ringBoth.HashGatewayKey("test-gateway-secret-alpha")
	if fresh == stored {
		t.Error("hash under v2 equals hash under v1, want current-version hashing")
	}
	if !ringBoth.VerifyGatewayKey("test-gateway-secret-alpha", fresh) {
		t.Error("fresh v2 hash does not verify")
	}
}

// TestVerifyUsesConstantTimeCompare guards the one property functional tests
// cannot observe, because a timing side channel leaves no result difference
// to assert and only the comparison primitive itself can be pinned
// The check walks the parsed AST of VerifyGatewayKey looking for an actual
// subtle.ConstantTimeCompare call over the got and want values, because a
// comment or a dead string mentioning the primitive would satisfy a plain
// text search while leaving the real comparison variable-time
func TestVerifyUsesConstantTimeCompare(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test source file")
	}
	fset := token.NewFileSet()
	parsed, err := parser.ParseFile(fset, filepath.Join(filepath.Dir(file), "gatewaykey.go"), nil, 0)
	if err != nil {
		t.Fatalf("parse gatewaykey.go: %v", err)
	}
	var fn *ast.FuncDecl
	for _, decl := range parsed.Decls {
		if fd, isFunc := decl.(*ast.FuncDecl); isFunc && fd.Name.Name == "VerifyGatewayKey" {
			fn = fd
		}
	}
	if fn == nil {
		t.Fatal("VerifyGatewayKey declaration not found in gatewaykey.go")
	}
	found := false
	ast.Inspect(fn.Body, func(node ast.Node) bool {
		call, isCall := node.(*ast.CallExpr)
		if !isCall {
			return true
		}
		selector, isSelector := call.Fun.(*ast.SelectorExpr)
		if !isSelector || selector.Sel.Name != "ConstantTimeCompare" {
			return true
		}
		pkg, isIdent := selector.X.(*ast.Ident)
		if !isIdent || pkg.Name != "subtle" || len(call.Args) != 2 {
			return true
		}
		first, firstOK := call.Args[0].(*ast.Ident)
		second, secondOK := call.Args[1].(*ast.Ident)
		if firstOK && secondOK {
			if (first.Name == "got" && second.Name == "want") || (first.Name == "want" && second.Name == "got") {
				found = true
			}
		}
		return true
	})
	if !found {
		t.Error("VerifyGatewayKey does not call subtle.ConstantTimeCompare(got, want)")
	}
}

// tamperLastHexDigit flips the final hex digit to a different digit so the
// tampered-hash case stays a real tamper for every possible hash value
func tamperLastHexDigit(stored string) string {
	last := stored[len(stored)-1]
	replacement := byte('0')
	if last == '0' {
		replacement = '1'
	}
	return stored[:len(stored)-1] + string(replacement)
}
