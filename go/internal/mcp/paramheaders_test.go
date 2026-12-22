package mcp

import (
	"encoding/base64"
	"strings"
	"testing"

	"agentfacade/internal/store"
)

func TestParamHeaderStringSentinelEncoding(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "plain ascii stays literal", in: "hello-world_1", want: "hello-world_1"},
		{name: "empty stays empty", in: "", want: ""},
		{name: "leading space", in: " hi", want: sentinelPrefix + base64.StdEncoding.EncodeToString([]byte(" hi")) + sentinelSuffix},
		{name: "trailing tab", in: "hi\t", want: sentinelPrefix + base64.StdEncoding.EncodeToString([]byte("hi\t")) + sentinelSuffix},
		{name: "non ascii", in: "工具", want: sentinelPrefix + base64.StdEncoding.EncodeToString([]byte("工具")) + sentinelSuffix},
		{name: "control char", in: "a\nb", want: sentinelPrefix + base64.StdEncoding.EncodeToString([]byte("a\nb")) + sentinelSuffix},
		{
			name: "sentinel shaped literal is wrapped again",
			in:   "=?base64?aGk=?=",
			want: sentinelPrefix + base64.StdEncoding.EncodeToString([]byte("=?base64?aGk=?=")) + sentinelSuffix,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := encodeParamHeaderString(tc.in)
			if got != tc.want {
				t.Fatalf("encode(%q) = %q, want %q", tc.in, got, tc.want)
			}
			decoded, ok := decodeParamHeader(got)
			if !ok || decoded != tc.in {
				t.Fatalf("decode(encode(%q)) = %q ok=%v", tc.in, decoded, ok)
			}
		})
	}
}

func TestDecodeParamHeaderRejectsMalformedSentinel(t *testing.T) {
	for _, raw := range []string{
		"=?base64?***?=",
		"=?base64?/w==?=", // invalid UTF-8 byte
		"=?base64??=",     // empty base64 decodes to empty string; caller compares content
	} {
		decoded, ok := decodeParamHeader(raw)
		if raw == "=?base64??=" {
			if !ok || decoded != "" {
				t.Fatalf("decode(%q) = %q ok=%v, want empty literal", raw, decoded, ok)
			}
			continue
		}
		if ok {
			t.Fatalf("decode(%q) accepted malformed sentinel as %q", raw, decoded)
		}
	}
}

func TestSchemaParsingRecursiveAndInvalidTools(t *testing.T) {
	result := `{
		"tools": [
			{
				"name": "nested",
				"inputSchema": {
					"type": "object",
					"properties": {
						"q": {"type": "string", "x-mcp-header": "Query"},
						"nested": {
							"type": "object",
							"properties": {
								"count": {"type": "integer", "x-mcp-header": "Count"},
								"flag": {"type": "boolean", "x-mcp-header": "Flag"}
							}
						}
					}
				}
			},
			{"name": "plain", "inputSchema": {"type": "object", "properties": {"x": {"type": "string"}}}},
			{"name": "badtype", "inputSchema": {"type": "object", "properties": {"n": {"type": "number", "x-mcp-header": "Num"}}}},
			{"name": "badheader", "inputSchema": {"type": "object", "properties": {"n": {"type": "string", "x-mcp-header": "Bad Header"}}}},
			{"name": "dupe", "inputSchema": {"type": "object", "properties": {
				"a": {"type": "string", "x-mcp-header": "Same"},
				"b": {"type": "string", "x-mcp-header": "same"}
			}}},
			{"name": "noschema"}
		]
	}`
	snap, err := parseToolListResult([]byte(result))
	if err != nil {
		t.Fatalf("parseToolListResult: %v", err)
	}
	for _, valid := range []string{"nested", "plain", "noschema"} {
		if _, ok := snap.tools[valid]; !ok {
			t.Fatalf("tool %q missing from valid snapshot: %+v", valid, snap.tools)
		}
	}
	wantReasons := map[string]string{
		"badtype":   "unsupported_x_mcp_header_type",
		"badheader": "invalid_x_mcp_header_name",
		"dupe":      "duplicate_x_mcp_header",
	}
	for tool, want := range wantReasons {
		if got := snap.invalidTools[tool]; got != want {
			t.Fatalf("invalid reason for %q = %q, want %q", tool, got, want)
		}
		if _, ok := snap.tools[tool]; ok {
			t.Fatalf("invalid tool %q must not have a mapping", tool)
		}
	}

	expectations, mapped := paramExpectations(snap, "nested", []byte(`{"q":" hi","nested":{"count":7,"flag":true}}`))
	if !mapped {
		t.Fatal("nested tool should have a mapping")
	}
	got := map[string]paramExpectation{}
	for _, exp := range expectations {
		got[exp.headerName] = exp
	}
	if exp := got["Mcp-Param-Query"]; !exp.present || !exp.valid || exp.value != " hi" {
		t.Fatalf("Query expectation = %+v", exp)
	}
	if exp := got["Mcp-Param-Count"]; !exp.present || !exp.valid || exp.value != "7" {
		t.Fatalf("Count expectation = %+v", exp)
	}
	if exp := got["Mcp-Param-Flag"]; !exp.present || !exp.valid || exp.value != "true" {
		t.Fatalf("Flag expectation = %+v", exp)
	}

	headers := paramHeaderValuesFromSnapshot(snap, "nested", []byte(`{"q":" hi","nested":{"count":7,"flag":true}}`))
	if headers["Mcp-Param-Query"] != encodeParamHeaderString(" hi") {
		t.Fatalf("Query header = %q", headers["Mcp-Param-Query"])
	}
	if headers["Mcp-Param-Count"] != "7" || headers["Mcp-Param-Flag"] != "true" {
		t.Fatalf("headers = %v", headers)
	}

	absent, _ := paramExpectations(snap, "nested", []byte(`{}`))
	for _, exp := range absent {
		if exp.present {
			t.Fatalf("absent argument produced header expectation %+v", exp)
		}
	}

	over, _ := paramExpectations(snap, "nested", []byte(`{"nested":{"count":9007199254740992}}`))
	for _, exp := range over {
		if exp.headerName == "Mcp-Param-Count" && exp.valid {
			t.Fatalf("integer above safe range accepted: %+v", exp)
		}
	}
}

func TestSnapshotCacheKeyIsolationAndLRU(t *testing.T) {
	srv := store.McpServerRow{ID: "srv", URL: "https://up.example/mcp", AuthMode: "api_key", Headers: "[]"}
	credA := credential{accountID: "acc-1", key: "sk-alpha-secret"}
	credOtherAccount := credential{accountID: "acc-2", key: "sk-alpha-secret"}
	credOtherKey := credential{accountID: "acc-1", key: "sk-beta-secret"}
	credOAuth := credential{accountID: "acc-1", oauth: true, headers: map[string]string{"Authorization": "Bearer tok-1"}}
	credOAuthRotated := credential{accountID: "acc-1", oauth: true, headers: map[string]string{"Authorization": "Bearer tok-2"}}

	key := snapshotCacheKey(srv, credA)
	for name, other := range map[string]credential{
		"different account":    credOtherAccount,
		"different credential": credOtherKey,
		"oauth mode":           credOAuth,
	} {
		if snapshotCacheKey(srv, other) == key {
			t.Fatalf("cache key collides across %s", name)
		}
	}
	if snapshotCacheKey(srv, credA) != key {
		t.Fatal("cache key is not stable for the same server+account+credential")
	}
	if snapshotCacheKey(srv, credOAuth) == snapshotCacheKey(srv, credOAuthRotated) {
		t.Fatal("oauth credential rotation must invalidate the snapshot key")
	}
	fp := credentialFingerprint(srv, credA)
	if len(fp) != 64 || strings.Contains(fp, credA.key) {
		t.Fatalf("fingerprint must be sha256 hex without the raw key, got %q", fp)
	}

	if defaultSnapshotCapacity != 64 {
		t.Fatalf("default snapshot capacity = %d, want 64", defaultSnapshotCapacity)
	}
	if newSnapshotCache(0).capacity != 64 {
		t.Fatal("zero capacity must default to 64")
	}

	cache := newSnapshotCache(2)
	snap := emptyToolSnapshot()
	cache.put("a", snap)
	cache.put("b", snap)
	if _, ok := cache.get("a"); !ok {
		t.Fatal("expected a in cache")
	}
	cache.put("c", snap)
	if _, ok := cache.get("b"); ok {
		t.Fatal("LRU must evict the least recently used entry b")
	}
	if _, ok := cache.get("a"); !ok {
		t.Fatal("recently used entry a must survive eviction")
	}
	if cache.len() != 2 {
		t.Fatalf("cache len = %d, want 2", cache.len())
	}

	p := &Proxy{}
	stored := p.storeSnapshot(srv, credA, "", snap)
	if stored != snap {
		t.Fatal("storeSnapshot should return the stored snapshot")
	}
	if got, ok := p.snapshotFor(srv, credA); !ok || got != snap {
		t.Fatalf("snapshotFor same account+credential = (%v,%v)", got, ok)
	}
	if _, ok := p.snapshotFor(srv, credOtherAccount); ok {
		t.Fatal("private snapshot leaked to another account")
	}
	if _, ok := p.snapshotFor(srv, credOtherKey); ok {
		t.Fatal("snapshot leaked to a rotated credential under the same account")
	}
}
