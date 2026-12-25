package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func scanInlinePlugin(t *testing.T, source string) Plugin {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	return list[0]
}

func TestPluginHookValidationRejectsMalformedLoginFlow(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "password" };
export const loginFlow = {
  method: "password",
  async begin() { return { method: "password" }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `missing required hook "submit"`) {
		t.Fatalf("err = %v, want missing loginFlow submit", p.Err)
	}
}

func TestPluginHookValidationPasswordFlowWithoutPollLoads(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "password" };
export const loginFlow = {
  method: "password",
  async begin() { return { method: "password" }; },
  async submit() { return { ok: true }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateActive {
		t.Fatalf("state = %s, want active (err=%v)", p.State, p.Err)
	}
}

func TestPluginHookValidationRequiresPollOnlyForLinkFlows(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1", login: "device" };
export const loginFlow = {
  method: "device",
  async begin() { return { method: "device" }; },
  async commit() { return "session:provider:x"; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `missing required hook "poll"`) {
		t.Fatalf("err = %v, want missing loginFlow poll", p.Err)
	}
}

func TestPluginHookValidationRejectsWrongExportType(t *testing.T) {
	src := `
export const manifest = { id: "probe", kind: "openai", api: "^1" };
export const health = "not a function";
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `hook "health" must be a function`) {
		t.Fatalf("err = %v, want health hook type error", p.Err)
	}
}

// scanInlineHost builds a one-plugin host so tests can read CapabilitiesOf,
// a host-level view rather than a Plugin field.
func scanInlineHost(t *testing.T, source string) *Host {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	return h
}

func TestPluginMcpAuthExportsAdvertiseNoCapability(t *testing.T) {
	// MCP OAuth moved into the gateway core, so the mcp_auth capability
	// no longer exists: a leftover plugin exporting the old hooks loads
	// (the exports are inert) but advertises nothing the host selects on.
	src := `
export const manifest = { id: "probe", api: "^1", mcpAuth: { id: "probe-oauth", label: "Probe OAuth" } };
export async function mcpAuthHeaders() { return { state: "ready", headers: { Authorization: "Bearer synth" } }; };
export async function mcpAuthRefresh() { return { state: "ready", headers: {} }; };
`
	h := scanInlineHost(t, src)
	if st, ok := h.PluginStateOf("probe"); !ok || st != StateActive {
		t.Fatalf("state = %q (%v), want active", st, ok)
	}
	caps := h.CapabilitiesOf("probe")
	for _, c := range caps {
		if c == Capability("mcp_auth") {
			t.Fatal("mcp_auth capability must not be advertised after the core move")
		}
	}
	if len(caps) != 0 {
		t.Fatalf("caps = %v, want none from the retired mcp auth exports", caps)
	}
}

func TestHasHookPathDistinguishesNestedMembers(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1" };
export async function catalogRefresh() { return true; }
export const startup = {
  async ensure() { return "present"; },
  describe: "not a function"
};
`
	h := scanInlineHost(t, src)
	for _, tc := range []struct {
		hook string
		want bool
	}{
		{"catalogRefresh", true},
		{"startup", true},
		{"startup.ensure", true},
		{"startup.afterLogin", false},
		{"startup.describe", false},
		{"missing", false},
		{"missing.ensure", false},
		{"startup.ensure.extra", false},
	} {
		if got := h.HasHookPath("probe", tc.hook); got != tc.want {
			t.Errorf("HasHookPath(%q) = %v, want %v", tc.hook, got, tc.want)
		}
	}
	if h.HasHookPath("unknown", "startup.ensure") {
		t.Error("HasHookPath(unknown) = true, want false")
	}
}
