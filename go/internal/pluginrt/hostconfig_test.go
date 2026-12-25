package pluginrt

// hostconfig_test.go — host.config.get is a manifest whitelist, not a
// global config reader:
//
//   - a configFields plugin reads only its declared non-secret fields;
//     its own secret, undeclared keys, another plugin's secret key and
//     the built-in gateway provider keys all answer null
//   - a webSearch plugin with no configFields and no configGroups reads
//     nothing at all instead of falling into the legacy unrestricted
//     branch
//   - a configGroups plugin keeps its prefix/key whitelist, and the
//     host-wide secret registry still wins over a matching prefix
//   - a legacy plugin with neither declaration keeps reading its own
//     keys (the mcp-oauth MCP_OAUTH_* shape) but never another plugin's
//     secret or a built-in gateway key

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeConfigTestPlugin(t *testing.T, root, name, source string) {
	t.Helper()
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write %s: %v", dir, err)
	}
}

const configProbePlugin = `
let bound = null;
export function __bindHost(h) { bound = h; }
export async function probe() {
	const read = (key) => { try { return bound.config.get(key); } catch (e) { return "THREW:" + String(e); } };
	return {
		othersecret: read("OTHER_PLUGIN_SECRET"),
		probeSecret: read("PROBE_API_KEY"),
		probeBase: read("PROBE_BASE_URL"),
		undeclared: read("SOME_UNDECLARED_KEY"),
		builtinKey: read("WEB_TOOLS_TAVILY_API_KEY"),
		oauthId: read("MCP_OAUTH_CLIENT_ID"),
		grpOk: read("GRP_OK"),
	};
}
`

func configWhitelistHost(t *testing.T) *Host {
	t.Helper()
	root := t.TempDir()
	// One configFields webSearch plugin owning a secret plus a readable field.
	writeConfigTestPlugin(t, root, "probe", `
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
export const webSearch = { async search(host, ctx) { return { results: [] }; } };
`+configProbePlugin)
	// A second plugin whose secret key must stay invisible to every other plugin.
	writeConfigTestPlugin(t, root, "other", `
export const manifest = {
	id: "other", api: "^1", label: "Other", login: "api_key",
	configFields: [
		{ key: "OTHER_PLUGIN_SECRET", label: "SECRET", type: "string", secret: true },
		{ key: "OTHER_PLAIN", label: "Plain", type: "string" },
	],
	auth: [{ field: "OTHER_PLUGIN_SECRET", in: "header", name: "x-other-key" }],
};
`+configProbePlugin)
	// A legacy plugin with no config declaration at all (mcp-oauth shape).
	writeConfigTestPlugin(t, root, "legacy", `
export const manifest = { id: "legacy", api: "^1", label: "Legacy", login: "browser" };
`+configProbePlugin)
	// A webSearch plugin declaring neither configFields nor configGroups.
	writeConfigTestPlugin(t, root, "bare-search", `
export const manifest = {
	id: "bare-search", api: "^1", label: "Bare", login: "api_key",
	allowedHosts: ["api.example.com"],
	webProviders: [{ id: "bare-search", label: "Bare Search", allowedHosts: ["api.example.com"] }],
};
export const webSearch = { async search(host, ctx) { return { results: [] }; } };
`+configProbePlugin)
	// A configGroups plugin whose prefix also matches the other plugin's secret key.
	writeConfigTestPlugin(t, root, "groups", `
export const manifest = {
	id: "groups", api: "^1", label: "Groups", login: "api_key",
	configGroups: [{ prefix: "GRP_" }, { prefix: "OTHER_" }],
};
`+configProbePlugin)

	values := map[string]string{
		"PROBE_API_KEY":            "sk-probe-TESTONLY", // privacy:allow synthetic test secret
		"PROBE_BASE_URL":           "https://example.com",
		"OTHER_PLUGIN_SECRET":      "sk-other-TESTONLY", // privacy:allow synthetic test secret
		"OTHER_PLAIN":              "other-plain",
		"SOME_UNDECLARED_KEY":      "undeclared-value",
		"WEB_TOOLS_TAVILY_API_KEY": "tvly-builtin-TESTONLY", // privacy:allow synthetic test secret
		"MCP_OAUTH_CLIENT_ID":      "oauth-client-id",
		"GRP_OK":                   "grp-value",
	}
	h := NewHost([]string{root}, HostOptions{
		SecretConfigKeys: []string{"WEB_TOOLS_TAVILY_API_KEY"},
		ConfigGet: func(_ context.Context, _, key string) (json.RawMessage, error) {
			v, ok := values[key]
			if !ok {
				return nil, nil
			}
			return json.Marshal(v)
		},
	})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	for _, p := range h.List() {
		if p.State != StateActive {
			t.Fatalf("plugin %s state = %v (err=%v), want active", p.Manifest.ID, p.State, p.Err)
		}
	}
	return h
}

func callConfigProbe(t *testing.T, h *Host, pluginID string) map[string]any {
	t.Helper()
	raw, err := h.Call(context.Background(), pluginID, "probe", nil)
	if err != nil {
		t.Fatalf("Call %s probe: %v", pluginID, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("probe result %s: %v", raw, err)
	}
	return out
}

func expectConfigRead(t *testing.T, pluginID, field string, got, want any) {
	t.Helper()
	if got != want {
		t.Fatalf("%s config.get %s = %v, want %v", pluginID, field, got, want)
	}
}

func TestHostConfigGetManifestWhitelist(t *testing.T) {
	h := configWhitelistHost(t)

	probe := callConfigProbe(t, h, "probe")
	expectConfigRead(t, "probe", "own secret", probe["probeSecret"], nil)
	expectConfigRead(t, "probe", "undeclared key", probe["undeclared"], nil)
	expectConfigRead(t, "probe", "other plugin secret", probe["othersecret"], nil)
	expectConfigRead(t, "probe", "builtin gateway key", probe["builtinKey"], nil)
	expectConfigRead(t, "probe", "declared non-secret", probe["probeBase"], "https://example.com")

	legacy := callConfigProbe(t, h, "legacy")
	expectConfigRead(t, "legacy", "own MCP_OAUTH key without configFields", legacy["oauthId"], nil)
	expectConfigRead(t, "legacy", "other plugin secret", legacy["othersecret"], nil)
	expectConfigRead(t, "legacy", "builtin gateway key", legacy["builtinKey"], nil)

	bare := callConfigProbe(t, h, "bare-search")
	expectConfigRead(t, "bare-search", "oauth key without any whitelist", bare["oauthId"], nil)
	expectConfigRead(t, "bare-search", "declared-by-other non-secret without whitelist", bare["probeBase"], nil)
	expectConfigRead(t, "bare-search", "builtin gateway key", bare["builtinKey"], nil)

	groups := callConfigProbe(t, h, "groups")
	expectConfigRead(t, "groups", "prefix-matched key without configFields", groups["grpOk"], nil)
	expectConfigRead(t, "groups", "key outside configGroups", groups["oauthId"], nil)
	expectConfigRead(t, "groups", "secret behind a matching prefix", groups["othersecret"], nil)
}

// TestHostFetchScrubsHeadersErrorsAndEscapedSecrets drives the real
// the controlled global fetch against a fake upstream that echoes the injected
// credential back raw and URL-encoded in response headers and body, and
// redirects to a disallowed host whose name carries the credential. None
// of those surfaces may hand plugin code a spelling of the secret.
func TestHostFetchScrubsHeadersErrorsAndEscapedSecrets(t *testing.T) {
	headerSecret := "sk-esc TESTONLY+key/xyz" // privacy:allow synthetic test secret
	querySecret := "sk-host-TESTONLY"         // privacy:allow synthetic test secret

	upstream := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		injected := req.Header.Get("x-api-key")
		switch req.URL.Path {
		case "/headers":
			w.Header().Set("X-Echo-Raw", injected)
			w.Header().Set("X-Echo-Escaped", url.QueryEscape(injected))
			_, _ = w.Write([]byte("ok"))
		case "/echo-escaped":
			_, _ = w.Write([]byte(url.QueryEscape(injected)))
		case "/redirect-secret":
			// The query-injected credential becomes the refused host, so
			// the checkURL error quoting that host would leak it raw.
			host := req.URL.Query().Get("api_key")
			w.Header().Set("Location", "https://"+host+".evil.example/landing")
			w.WriteHeader(http.StatusFound)
		default:
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	})
	srv := httptest.NewServer(upstream)
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	src := strings.Replace(`
		export async function probe() {
			const base = "http://127.0.0.1:__PORT__";
			const r1 = await fetch(base + "/headers", { method: "GET" });
			const respHeaders = {}; r1.headers.forEach((v, k) => { respHeaders[k] = v; });
			const escapedResp = await fetch(base + "/echo-escaped", { method: "GET" });
			const escapedBody = await escapedResp.text();
			let redirectError = "";
			try {
				await fetch(base + "/redirect-secret", { method: "GET" });
			} catch (err) {
				redirectError = String((err && err.cause && err.cause.message) || (err && err.message) || err);
			}
			return { headers: respHeaders, body: escapedBody, redirectError };
		}
	`, "__PORT__", port, 1)

	h := webSearchTestHost(t, map[string]string{
		"PROBE_API_KEY":   headerSecret,
		"PROBE_QUERY_KEY": querySecret,
		"PROBE_BODY_KEY":  "sk-body-TESTONLY", // privacy:allow synthetic test secret
	}, []string{"127.0.0.1"}, src)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := h.Call(ctx, "probe", "probe", nil)
	if err != nil {
		t.Fatalf("Call probe: %v", err)
	}
	var out struct {
		Headers       map[string]string `json:"headers"`
		Body          string            `json:"body"`
		RedirectError string            `json:"redirectError"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("probe result %s: %v", raw, err)
	}

	forbidden := []string{
		headerSecret,
		"Bearer " + headerSecret,
		url.QueryEscape(headerSecret),
		url.QueryEscape("Bearer " + headerSecret),
		url.PathEscape(headerSecret),
		querySecret,
		url.QueryEscape(querySecret),
	}
	surfaces := map[string]string{
		"header x-echo-raw":     out.Headers["x-echo-raw"],
		"header x-echo-escaped": out.Headers["x-echo-escaped"],
		"escaped body":          out.Body,
		"redirect error":        out.RedirectError,
	}
	for name, text := range surfaces {
		for _, secret := range forbidden {
			if strings.Contains(text, secret) {
				t.Fatalf("%s leaked secret spelling %q: %q", name, secret, text)
			}
		}
	}
	if !strings.Contains(out.Headers["x-echo-raw"], "[redacted]") {
		t.Fatalf("x-echo-raw header = %q, want redaction marker", out.Headers["x-echo-raw"])
	}
	if !strings.Contains(out.RedirectError, "redacted.evil.example") {
		t.Fatalf("redirect error = %q, want the secret hostname scrubbed to redacted.evil.example", out.RedirectError)
	}
}
