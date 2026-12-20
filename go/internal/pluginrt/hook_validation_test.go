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

// scanInlineHost builds a one-plugin host so tests can read CapabilitiesOf and
// McpAuthPluginIDs, which are host-level views rather than Plugin fields.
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

func TestPluginMcpAuthCapabilityRequiresManifestDescriptor(t *testing.T) {
	// 导出 hook 但没有 manifest.mcpAuth：能力枚举不会给出 mcp_auth，且加载失败
	// —— 面板与代理都靠 manifest 拿标签，缺描述符就等于一个选不中的空槽。
	src := `
export const manifest = { id: "probe", api: "^1" };
export async function mcpAuthHeaders() { return { state: "missing", headers: {} }; };
`
	h := scanInlineHost(t, src)
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	if list[0].State != StateFailed {
		t.Fatalf("state = %s, want failed (err=%v)", list[0].State, list[0].Err)
	}
	if list[0].Err == nil || !strings.Contains(list[0].Err.Error(), `requires manifest.mcpAuth`) {
		t.Fatalf("err = %v, want mcpAuth requirement", list[0].Err)
	}
	for _, c := range h.CapabilitiesOf("probe") {
		if c == CapMcpAuth {
			t.Fatal("failed plugin must not advertise mcp_auth")
		}
	}
}

func TestPluginMcpAuthCapabilityListedForDescriptorPlugin(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", mcpAuth: { id: "probe-oauth", label: "Probe OAuth" } };
export async function mcpAuthHeaders() { return { state: "ready", headers: { Authorization: "Bearer synth" } }; };
export async function mcpAuthRefresh() { return { state: "ready", headers: {} }; };
`
	h := scanInlineHost(t, src)
	if st, ok := h.PluginStateOf("probe"); !ok || st != StateActive {
		t.Fatalf("state = %q (%v), want active", st, ok)
	}
	var caps []Capability
	caps = h.CapabilitiesOf("probe")
	var hasAuth bool
	for _, c := range caps {
		if c == CapMcpAuth {
			hasAuth = true
		}
	}
	if !hasAuth {
		t.Fatalf("caps = %v, want mcp_auth", caps)
	}
	// mcp_auth 与 login 刻意分开：这个插件没有 loginFlow，也不该被判成登录能力。
	for _, c := range caps {
		if c == CapLogin {
			t.Fatal("plugin without loginFlow must not advertise login")
		}
	}
	if ids := h.McpAuthPluginIDs(); len(ids) != 1 || ids[0] != "probe" {
		t.Fatalf("mcp auth plugins = %v, want [probe]", ids)
	}
}
