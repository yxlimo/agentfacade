package pluginrt

import (
	"context"
	"strings"
	"testing"
)

func TestPluginMcpTransformCapabilityRequiresManifestDescriptor(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1" };
export async function mcpTransformCatalog(host, ctx, catalog) { return catalog; };
`
	h := scanInlineHost(t, src)
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	if list[0].State != StateFailed {
		t.Fatalf("state = %s, want failed (err=%v)", list[0].State, list[0].Err)
	}
	if list[0].Err == nil || !strings.Contains(list[0].Err.Error(), "requires manifest.mcps with an id") {
		t.Fatalf("err = %v, want mcpTransform requirement", list[0].Err)
	}
	for _, c := range h.CapabilitiesOf("probe") {
		if c == CapMcpTransform {
			t.Fatal("failed plugin must not advertise mcp_transform")
		}
	}
	if ids := h.McpTransformPluginIDs(); len(ids) != 0 {
		t.Fatalf("mcp transform plugins = %v, want none for failed plugin", ids)
	}
}

func TestPluginMcpTransformCapabilityListedAndCallable(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", mcps: [{ id: "probe-transform", label: "Probe Transform", allowedHosts: ["api.example.com"] }] };
export async function mcpTransformCatalog(host, ctx, catalog) {
  return { tools: catalog.tools, method: ctx.method, seen: true };
};
export async function mcpTransformRequest(host, ctx, request) { return request; };
export async function mcpTransformResult(host, ctx, result) { return result; };
export async function mcpTransformStreamFrame(host, ctx, frame) { return frame; };
`
	h := scanInlineHost(t, src)
	if st, ok := h.PluginStateOf("probe"); !ok || st != StateActive {
		t.Fatalf("state = %q (%v), want active", st, ok)
	}
	var hasTransform bool
	for _, c := range h.CapabilitiesOf("probe") {
		switch c {
		case CapMcpTransform:
			hasTransform = true
		case CapLogin:
			t.Fatalf("transform-only plugin advertised unrelated capability %q", c)
		}
	}
	if !hasTransform {
		t.Fatalf("caps = %v, want mcp_transform", h.CapabilitiesOf("probe"))
	}
	if ids := h.McpTransformPluginIDs(); len(ids) != 1 || ids[0] != "probe" {
		t.Fatalf("mcp transform plugins = %v, want [probe]", ids)
	}
	reply, err := h.CallMulti(context.Background(), "probe", "", "mcpTransformCatalog", nil,
		map[string]any{"method": "tools/list"}, map[string]any{"tools": []any{"a"}})
	if err != nil {
		t.Fatalf("catalog call: %v", err)
	}
	if !strings.Contains(string(reply), `"method":"tools/list"`) || !strings.Contains(string(reply), `"seen":true`) {
		t.Fatalf("catalog reply = %s", reply)
	}
}
