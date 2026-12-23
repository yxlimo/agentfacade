package profile

import "testing"

// TestProfileDefinitionsPinIdentityAndCallback pins each built-in
// profile's presented identity and whether it pins a fixed callback:
// opencode pins 127.0.0.1/callback, claude-code follows the default
// redirect logic and only changes the presented identity.
func TestProfileDefinitionsPinIdentityAndCallback(t *testing.T) {
	cases := []struct {
		id            string
		wantName      string
		wantURI       string
		wantRedirect  string
		wantFixed     bool
		wantIsDefault bool
	}{
		{id: Default, wantName: "AgentFacade", wantURI: "", wantRedirect: "", wantFixed: false, wantIsDefault: true},
		{id: Opencode, wantName: "opencode", wantURI: "https://opencode.ai", wantRedirect: "http://127.0.0.1:49152/callback", wantFixed: true, wantIsDefault: false},
		{id: ClaudeCode, wantName: "Claude Code", wantURI: "https://claude.ai", wantRedirect: "", wantFixed: false, wantIsDefault: false},
	}
	for _, tc := range cases {
		def, ok := Lookup(tc.id)
		if !ok {
			t.Fatalf("Lookup(%q) missed", tc.id)
		}
		if def.ClientName != tc.wantName || def.ClientURI != tc.wantURI {
			t.Fatalf("%s identity = %q/%q, want %q/%q", tc.id, def.ClientName, def.ClientURI, tc.wantName, tc.wantURI)
		}
		if got := def.RedirectURI("49152"); got != tc.wantRedirect {
			t.Fatalf("%s RedirectURI = %q, want %q", tc.id, got, tc.wantRedirect)
		}
		if def.HasFixedCallback() != tc.wantFixed {
			t.Fatalf("%s HasFixedCallback = %v, want %v", tc.id, def.HasFixedCallback(), tc.wantFixed)
		}
		if def.IsDefault() != tc.wantIsDefault {
			t.Fatalf("%s IsDefault = %v, want %v", tc.id, def.IsDefault(), tc.wantIsDefault)
		}
	}
	if def, ok := Lookup(""); !ok || def.ID != Default {
		t.Fatalf("Lookup(empty) = %+v, %v, want the default profile", def, ok)
	}
	if _, ok := Lookup("bogus"); ok {
		t.Fatal("Lookup(bogus) hit, want a miss")
	}
}

// TestNormalizeAndLegacyMapping pins caller-supplied normalization
// (blank to default, unknown rejected) and the legacy client_name
// mapping the store migration applies to deployed rows.
func TestNormalizeAndLegacyMapping(t *testing.T) {
	for in, want := range map[string]string{
		"":            Default,
		"  ":          Default,
		"default":     Default,
		" opencode ":  Opencode,
		"claude-code": ClaudeCode,
	} {
		got, err := Normalize(in)
		if err != nil || got != want {
			t.Fatalf("Normalize(%q) = %q, %v, want %q", in, got, err, want)
		}
	}
	if _, err := Normalize("AgentFacade"); err == nil {
		t.Fatal("Normalize(AgentFacade) accepted a legacy name as a profile")
	}
	if _, err := Normalize("bogus"); err == nil {
		t.Fatal("Normalize(bogus) accepted an unknown profile")
	}

	for in, want := range map[string]string{
		"AgentFacade":      Default,
		"":                 Default,
		"opencode":         Opencode,
		"Claude Code":      ClaudeCode,
		"claude-code":      ClaudeCode,
		"some-custom-name": Default,
	} {
		if got := FromLegacyClientName(in); got != want {
			t.Fatalf("FromLegacyClientName(%q) = %q, want %q", in, got, want)
		}
	}
}
