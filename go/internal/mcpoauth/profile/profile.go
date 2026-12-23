// Package profile holds the built-in MCP OAuth client profiles.
//
// A profile is a leaf package on purpose: the store package persists the
// selected profile id while mcpoauth acts on it, and either direction of
// import between those two would be a cycle, so the shared vocabulary
// lives here with no imports beyond the standard library.
package profile

import (
	"fmt"
	"strings"
)

// Profile ids persisted on an MCP server row. Empty means default.
const (
	Default    = "default"
	Opencode   = "opencode"
	ClaudeCode = "claude-code"
)

// CallbackPath is the loopback path a non-default profile registers.
// The default profile keeps the static /mcp/oauth/callback route instead.
const CallbackPath = "/callback"

// Definition is one built-in client behaviour: the client_name the
// upstream allowlist sees, the client_uri presented at registration and
// the loopback host the fixed callback is built on.
type Definition struct {
	ID           string
	ClientName   string
	ClientURI    string
	CallbackHost string
}

// definitions is the closed set of profiles a caller may select.
var definitions = map[string]Definition{
	Default: {
		ID:         Default,
		ClientName: "AgentFacade",
	},
	Opencode: {
		ID:           Opencode,
		ClientName:   "opencode",
		ClientURI:    "https://opencode.ai",
		CallbackHost: "127.0.0.1",
	},
	ClaudeCode: {
		// Claude Code accepts the gateway's own callback host, so this
		// profile only changes the presented identity, never the
		// redirect URI; CallbackHost stays empty on purpose
		ID:         ClaudeCode,
		ClientName: "Claude Code",
		ClientURI:  "https://claude.ai",
	},
}

// Lookup resolves a persisted profile id. Empty resolves to the default
// profile because rows written before a profile was chosen carry "".
func Lookup(id string) (Definition, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return definitions[Default], true
	}
	def, ok := definitions[id]
	return def, ok
}

// Valid reports whether id is one of the three built-in profiles, with
// empty counting as the default profile.
func Valid(id string) bool {
	_, ok := Lookup(id)
	return ok
}

// Normalize maps a caller-supplied value onto a persisted profile id:
// empty becomes default, a built-in id passes through and anything else
// is rejected so the admin layer can surface an error instead of
// silently storing a profile the gateway cannot act on.
func Normalize(id string) (string, error) {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return Default, nil
	}
	if _, ok := definitions[trimmed]; !ok {
		return "", fmt.Errorf("oauth client profile %q is not a built-in profile", trimmed)
	}
	return trimmed, nil
}

// FromLegacyClientName maps a value written by the former free-form
// oauth_client_name column onto the profile that behaves like it. The
// old name was also arbitrary user input, so anything that is not a
// known client falls back to the default profile.
func FromLegacyClientName(name string) string {
	switch strings.TrimSpace(name) {
	case Opencode:
		return Opencode
	case "Claude Code", ClaudeCode:
		return ClaudeCode
	default:
		return Default
	}
}

// RedirectURI builds the fixed loopback callback for a profile that
// pins one (opencode) from the gateway listen port. Profiles without
// a fixed callback return "" because they follow the default redirect
// logic instead. An empty port yields a portless loopback URI;
// mcpoauth always passes the port it parsed from its loopback fallback.
func (d Definition) RedirectURI(port string) string {
	if d.CallbackHost == "" {
		return ""
	}
	port = strings.TrimSpace(port)
	if port == "" {
		return "http://" + d.CallbackHost + CallbackPath
	}
	return "http://" + d.CallbackHost + ":" + port + CallbackPath
}

// IsDefault reports whether the profile is the gateway's own identity
// rather than a simulated client's; only it keeps the CIMD path.
func (d Definition) IsDefault() bool {
	return d.ID == Default || d.ID == ""
}

// HasFixedCallback reports whether the profile pins its own loopback
// callback (opencode) instead of following the default redirect logic.
func (d Definition) HasFixedCallback() bool {
	return d.CallbackHost != ""
}
