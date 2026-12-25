package pluginrt

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestCryptoSHA256Base64URL(t *testing.T) {
	// SHA-256("abc") unpadded base64url — the RFC 7636 S256 challenge shape.
	const want = "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
	if got := cryptoSHA256("abc"); got != want {
		t.Fatalf("cryptoSHA256(abc) = %q, want %q", got, want)
	}
}

func TestCryptoHMACSHA256Base64URL(t *testing.T) {
	// RFC 4231 test case 2: key="key",
	// data="The quick brown fox jumps over the lazy dog".
	gotBytes, err := base64.RawURLEncoding.DecodeString(
		cryptoHMACSHA256([]byte("key"), []byte("The quick brown fox jumps over the lazy dog")))
	if err != nil {
		t.Fatalf("cryptoHMACSHA256 not unpadded base64url: %v", err)
	}
	const wantHex = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
	if gotHex := hex.EncodeToString(gotBytes); gotHex != wantHex {
		t.Fatalf("cryptoHMACSHA256 = %s, want %s", gotHex, wantHex)
	}
}

func TestCryptoRandomBytes(t *testing.T) {
	a, err := cryptoRandomBytes(32)
	if err != nil {
		t.Fatalf("cryptoRandomBytes(32): %v", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(a)
	if err != nil || len(raw) != 32 {
		t.Fatalf("cryptoRandomBytes(32) = %q (decoded %d bytes, err %v), want 32 bytes base64url", a, len(raw), err)
	}
	b, err := cryptoRandomBytes(32)
	if err != nil {
		t.Fatalf("cryptoRandomBytes(32) second call: %v", err)
	}
	if a == b {
		t.Fatal("two randomBytes calls returned identical bytes")
	}
	if _, err := cryptoRandomBytes(0); err == nil {
		t.Fatal("cryptoRandomBytes(0) must fail")
	}
	if _, err := cryptoRandomBytes(9000); err == nil {
		t.Fatal("cryptoRandomBytes(9000) must fail")
	}
}

// The JS host surface must expose sha256/randomBytes as synchronous
// functions returning strings that plugins consume both directly and via
// .toString("base64url") (plugin PKCE challenge paths).
const cryptoPluginSrc = `
export const manifest = { id: "cryptotest", api: "^1", kind: "cryptotest", label: "CryptoTest", login: "key" };
export async function handle(ctx, call) {
  const req = call.body;
  const c = host.crypto;
  const rb = c.randomBytes(req.n);
  const s = c.sha256(req.text);
  const h = c.hmacSha256(req.hkey, req.hmsg);
  const hb = c.hmacSha256(new Uint8Array(req.hkb), req.hmsg);
  return new Response(JSON.stringify({
    rb: String(rb),
    s: String(s),
    rbToString: rb.toString("base64url"),
    sToString: s.toString("base64url"),
    rbType: typeof rb,
    shaType: typeof s,
    hm: String(h),
    hmToString: h.toString("base64url"),
    hmType: typeof h,
    hmb: String(hb),
    hmbToString: hb.toString("base64url"),
    hmbType: typeof hb
  }), { status: 200 });
}
`

func TestHostCryptoJSContract(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "cryptotest")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(cryptoPluginSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	res, err := h.CallHandle(context.Background(), "cryptotest", HandleCall{
		ModelID: "m", Dialect: "chat",
		Body: []byte(`{"text":"abc","n":50,"hkey":"key","hmsg":"The quick brown fox jumps over the lazy dog","hkb":[1,2,3]}`),
	})
	if err != nil {
		t.Fatalf("CallHandle: %v", err)
	}
	if res.Status != 200 {
		t.Fatalf("CallHandle status = %d, want 200", res.Status)
	}
	rawBody, err := io.ReadAll(res.Body)
	_ = res.Close()
	if err != nil {
		t.Fatalf("read handle body: %v", err)
	}
	got := []string{string(rawBody)}
	var out struct {
		RB          string `json:"rb"`
		S           string `json:"s"`
		RBToString  string `json:"rbToString"`
		SToString   string `json:"sToString"`
		RBType      string `json:"rbType"`
		SHA256Type  string `json:"shaType"`
		HM          string `json:"hm"`
		HMToString  string `json:"hmToString"`
		HMType      string `json:"hmType"`
		HMB         string `json:"hmb"`
		HMBToString string `json:"hmbToString"`
		HMBType     string `json:"hmbType"`
	}
	if err := json.Unmarshal([]byte(got[0]), &out); err != nil {
		t.Fatalf("decode plugin output %q: %v", got[0], err)
	}
	wantSHA := cryptoSHA256("abc")
	if out.S != wantSHA || out.SToString != wantSHA {
		t.Fatalf("sha256 = %q / toString %q, want %q", out.S, out.SToString, wantSHA)
	}
	raw, err := base64.RawURLEncoding.DecodeString(out.RB)
	if err != nil || len(raw) != 50 {
		t.Fatalf("randomBytes(50) = %q (decoded %d bytes, err %v), want 50 bytes base64url", out.RB, len(raw), err)
	}
	if out.RB != out.RBToString {
		t.Fatalf("randomBytes toString(%q) != raw (%q); plugins call .toString(\"base64url\")", out.RBToString, out.RB)
	}
	hmBytes, err := base64.RawURLEncoding.DecodeString(out.HM)
	if err != nil {
		t.Fatalf("hmacSha256 = %q, not unpadded base64url: %v", out.HM, err)
	}
	const wantHM = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
	if hex.EncodeToString(hmBytes) != wantHM || out.HMToString != out.HM {
		t.Fatalf("hmacSha256 = %q (%x) / toString %q, want %s", out.HM, hmBytes, out.HMToString, wantHM)
	}
	wantHMB := cryptoHMACSHA256([]byte{1, 2, 3}, []byte("The quick brown fox jumps over the lazy dog"))
	if out.HMB != wantHMB || out.HMBToString != out.HMB || out.HMBType != "string" {
		t.Fatalf("hmacSha256(Uint8Array, text) = %q / toString %q / type %q, want %q", out.HMB, out.HMBToString, out.HMBType, wantHMB)
	}
	if out.RBType != "string" || out.SHA256Type != "string" || out.HMType != "string" {
		t.Fatalf("types = rb:%q sha:%q, want string", out.RBType, out.SHA256Type)
	}
}
