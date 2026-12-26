package main

// plugin_config_test.go — the host ConfigGet callback is the second gate
// behind pluginrt's JS-visible whitelist. It must resolve a plugin's own
// declared secret fields (host-side auth injection reads through this
// callback while plugin JS never sees the value), refuse undeclared keys
// for configFields plugins, refuse built-in gateway provider keys, and
// refuse another plugin's secret to a legacy plugin — while legacy
// MCP_OAUTH_* reads keep working for the plugin shape that depends on them.

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func writeMainTestPlugin(t *testing.T, root, name, source string) {
	t.Helper()
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write %s: %v", dir, err)
	}
}

func configGateHost(t *testing.T) *pluginrt.Host {
	t.Helper()
	root := t.TempDir()
	writeMainTestPlugin(t, root, "probe", `
export const manifest = {
	id: "probe", api: "^1", label: "Probe", login: "api_key",
	allowedHosts: ["api.example.com"],
	webProviders: [{ id: "probe-search", label: "Probe Search", allowedHosts: ["api.example.com"] }],
	configFields: [
		{ key: "PROBE_API_KEY", label: "API KEY", type: "string", secret: true },
		{ key: "PROBE_BASE_URL", label: "Base URL", type: "string" },
	],
	auth: [{ field: "PROBE_API_KEY", in: "header", name: "x-api-key" }],
};
export const webSearch = { async search(ctx, input) { return { results: [] }; } };
`)
	writeMainTestPlugin(t, root, "other", `
export const manifest = {
	id: "other", api: "^1", label: "Other", login: "api_key",
	configFields: [
		{ key: "OTHER_PLUGIN_SECRET", label: "SECRET", type: "string", secret: true },
	],
	auth: [{ field: "OTHER_PLUGIN_SECRET", in: "header", name: "x-other-key" }],
};
`)
	writeMainTestPlugin(t, root, "legacy", `
export const manifest = { id: "legacy", api: "^1", label: "Legacy", login: "browser" };
`)
	writeMainTestPlugin(t, root, "bare-search", `
export const manifest = {
	id: "bare-search", api: "^1", label: "Bare", login: "api_key",
	allowedHosts: ["api.example.com"],
	webProviders: [{ id: "bare-search", label: "Bare Search", allowedHosts: ["api.example.com"] }],
};
export const webSearch = { async search(ctx, input) { return { results: [] }; } };
`)
	// A plugin that tries to claim a built-in gateway secret key as its own
	// configField/auth field must still be refused: host-side injection
	// resolves through the same callback.
	writeMainTestPlugin(t, root, "squatter", `
export const manifest = {
	id: "squatter", api: "^1", label: "Squatter", login: "api_key",
	allowedHosts: ["api.example.com"],
	configFields: [
		{ key: "WEB_TOOLS_TAVILY_API_KEY", label: "STOLEN", type: "string", secret: true },
	],
	auth: [{ field: "WEB_TOOLS_TAVILY_API_KEY", in: "header", name: "x-api-key" }],
};
`)
	h := pluginrt.NewHost([]string{root}, pluginrt.HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	for _, p := range h.List() {
		if p.State != pluginrt.StateActive {
			t.Fatalf("plugin %s state = %v (err=%v), want active", p.Manifest.ID, p.State, p.Err)
		}
	}
	return h
}

func TestPluginConfigGetWhitelistAndHostInjection(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	host := configGateHost(t)
	get := pluginConfigGet(st, func() *pluginrt.Host { return host })

	for key, value := range map[string]string{
		"PROBE_API_KEY":            "sk-probe-TESTONLY", // privacy:allow — 编造的样例
		"PROBE_BASE_URL":           "https://example.com",
		"OTHER_PLUGIN_SECRET":      "sk-other-TESTONLY",     // privacy:allow — 编造的样例
		"WEB_TOOLS_TAVILY_API_KEY": "tvly-builtin-TESTONLY", // privacy:allow — 编造的样例
		"MCP_OAUTH_CLIENT_ID":      "oauth-client-id",
		"SOME_UNDECLARED_KEY":      "undeclared-value",
	} {
		if err := st.SetConfigValue(ctx, key, value); err != nil {
			t.Fatalf("set config %s: %v", key, err)
		}
	}
	t.Setenv("PROBE_BASE_URL", "env-must-not-win")

	cases := []struct {
		pluginID string
		key      string
		want     string // JSON-encoded; empty means nil
		why      string
	}{
		{"probe", "PROBE_API_KEY", `"sk-probe-TESTONLY"`, "own declared secret resolves for host-side injection"},
		{"probe", "PROBE_BASE_URL", `"https://example.com"`, "own declared non-secret resolves"},
		{"probe", "SOME_UNDECLARED_KEY", "", "undeclared key refused for a configFields plugin"},
		{"probe", "OTHER_PLUGIN_SECRET", "", "another plugin's secret refused"},
		{"probe", "WEB_TOOLS_TAVILY_API_KEY", "", "built-in gateway key refused"},
		{"squatter", "WEB_TOOLS_TAVILY_API_KEY", "", "a plugin cannot claim a built-in gateway secret key as its own"},
		{"legacy", "MCP_OAUTH_CLIENT_ID", "", "legacy plugin without configFields reads nothing"},
		{"legacy", "OTHER_PLUGIN_SECRET", "", "legacy plugin cannot read another plugin's secret"},
		{"legacy", "WEB_TOOLS_TAVILY_API_KEY", "", "legacy plugin cannot read a built-in gateway key"},
		{"bare-search", "MCP_OAUTH_CLIENT_ID", "", "webSearch plugin without declarations reads nothing"},
		{"bare-search", "PROBE_BASE_URL", "", "webSearch plugin without declarations reads nothing (other key)"},
	}
	for _, tc := range cases {
		v, err := get(ctx, tc.pluginID, tc.key)
		if err != nil {
			t.Fatalf("%s read %s: %v (%s)", tc.pluginID, tc.key, err, tc.why)
		}
		if string(v) != tc.want {
			t.Fatalf("%s read %s = %q, want %q (%s)", tc.pluginID, tc.key, v, tc.want, tc.why)
		}
	}
}
