package pluginrt

// websearch_test.go — stage 4 plugin webSearch contract:
//
//   - manifest.webSearch (id/label) plus configFields/auth are validated
//     at load time; a malformed declaration fails the plugin loudly
//     instead of registering a half-shaped provider.
//   - host.config.get never hands a secret-declared field to JS.
//   - host.http.fetch injects declared auth (header/query/body) only
//     toward manifest.allowedHosts, and scrubs secret values out of the
//     response the plugin receives.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const webSearchValidManifest = `{
	id: "probe", api: "^1",
	allowedHosts: ["api.example.com"],
	webProviders: [{ id: "probe-search", label: "Probe Search", allowedHosts: ["api.example.com"] }],
	configFields: [
		{ key: "PROBE_API_KEY", label: "API KEY", type: "string", secret: true },
		{ key: "PROBE_BASE_URL", label: "Base URL", type: "string" }
	],
	auth: [{ field: "PROBE_API_KEY", in: "header", name: "x-api-key" }]
}`

func webSearchPluginSource(manifest string) string {
	return "export const manifest = " + manifest + ";\n" +
		"let bound = null;\n" +
		"export function __bindHost(h) { bound = h; }\n" +
		"export const webSearch = { async search(host, ctx) { return { results: [] }; } };\n" +
		"export async function probe() { return { bound: !!bound }; }\n"
}

func TestWebSearchManifestValidation(t *testing.T) {
	cases := []struct {
		name    string
		src     string
		wantErr string // substring; empty means the plugin must load active
	}{
		{
			name: "valid declaration loads",
			src:  webSearchPluginSource(webSearchValidManifest),
		},
		{
			name: "manifest without webSearch but export present",
			src: "export const manifest = { id: \"probe\", api: \"^1\" };\n" +
				"export const webSearch = { async search() { return {}; } };\n",
			wantErr: "requires manifest.webProviders with an id and label",
		},
		{
			name:    "webSearch manifest without the export",
			src:     "export const manifest = " + webSearchValidManifest + ";\n",
			wantErr: "requires the webSearch export",
		},
		{
			name: "export without a search function",
			src: "export const manifest = " + webSearchValidManifest + ";\n" +
				"export const webSearch = { label: \"nope\" };\n",
			wantErr: "webSearch.search",
		},
		{
			name: "provider id must be lowercase slug",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`id: "probe-search"`, `id: "Probe_Search"`, 1)),
			wantErr: "webProviders id",
		},
		{
			name: "provider label is required",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`label: "Probe Search"`, `label: ""`, 1)),
			wantErr: "label",
		},
		{
			name: "allowedHosts is required for injection surface",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`, allowedHosts: ["api.example.com"] }]`, ` }]`, 1)),
			wantErr: "requires allowedHosts",
		},
		{
			name: "duplicate config field key",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`{ key: "PROBE_BASE_URL", label: "Base URL", type: "string" }`,
				`{ key: "PROBE_API_KEY", label: "Again", type: "string" }`, 1)),
			wantErr: "duplicate key",
		},
		{
			name: "auth must reference a declared secret field",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`{ field: "PROBE_API_KEY", in: "header", name: "x-api-key" }`,
				`{ field: "PROBE_BASE_URL", in: "header", name: "x-api-key" }`, 1)),
			wantErr: "not a declared secret",
		},
		{
			name: "auth must reference a declared field at all",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`{ field: "PROBE_API_KEY", in: "header", name: "x-api-key" }`,
				`{ field: "PROBE_MISSING", in: "header", name: "x-api-key" }`, 1)),
			wantErr: "not a declared secret",
		},
		{
			name: "auth location exhaustiveness",
			src: webSearchPluginSource(strings.Replace(webSearchValidManifest,
				`in: "header"`, `in: "cookie"`, 1)),
			wantErr: "unsupported location",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := scanInlineHost(t, tc.src)
			list := h.List()
			if len(list) != 1 {
				t.Fatalf("scanned plugins = %d, want 1", len(list))
			}
			p := list[0]
			if tc.wantErr != "" {
				if p.State != StateFailed {
					t.Fatalf("state = %v, want failed (err=%v)", p.State, p.Err)
				}
				if p.Err == nil || !strings.Contains(p.Err.Error(), tc.wantErr) {
					t.Fatalf("Err = %v, want substring %q", p.Err, tc.wantErr)
				}
				if got := h.CapabilitiesOf(p.Manifest.ID); len(got) != 0 {
					t.Fatalf("failed plugin capabilities = %v, want none", got)
				}
				return
			}
			if p.State != StateActive {
				t.Fatalf("state = %v, want active (err=%v)", p.State, p.Err)
			}
			found := false
			for _, c := range h.CapabilitiesOf(p.Manifest.ID) {
				if c == CapWebSearch {
					found = true
				}
			}
			if !found {
				t.Fatalf("capabilities = %v, want %s", h.CapabilitiesOf(p.Manifest.ID), CapWebSearch)
			}
		})
	}
}

func TestActiveWebSearchPluginsProjection(t *testing.T) {
	h := scanInlineHost(t, webSearchPluginSource(webSearchValidManifest))
	p := h.List()[0]
	got := h.ActiveWebSearchPlugins()
	if len(got) != 1 {
		t.Fatalf("ActiveWebSearchPlugins = %+v, want one entry", got)
	}
	wp := got[0]
	if wp.PluginID != p.Manifest.ID || wp.ProviderID != "probe-search" || wp.Label != "Probe Search" {
		t.Fatalf("projection identity = %+v, want probe/probe-search/Probe Search", wp)
	}
	if len(wp.ConfigFields) != 2 || !wp.ConfigFields[0].Secret || wp.ConfigFields[1].Secret {
		t.Fatalf("config fields = %+v, want secret first field only", wp.ConfigFields)
	}
	if len(wp.Auth) != 1 || wp.Auth[0].Field != "PROBE_API_KEY" || wp.Auth[0].In != "header" {
		t.Fatalf("auth rules = %+v", wp.Auth)
	}
	// Disabled plugins drop out of the projection entirely.
	if err := h.SetPluginEnabled(context.Background(), p.Manifest.ID, false); err != nil {
		t.Fatalf("disable: %v", err)
	}
	if got := h.ActiveWebSearchPlugins(); len(got) != 0 {
		t.Fatalf("after disable ActiveWebSearchPlugins = %+v, want none", got)
	}
}

func webSearchTestHost(t *testing.T, values map[string]string, allowedHosts []string, src string) *Host {
	manifest := fmt.Sprintf(`{
		id: "probe", api: "^1",
		allowedHosts: %s,
		webProviders: [{ id: "probe-search", label: "Probe Search", allowedHosts: %s }],
		configFields: [
			{ key: "PROBE_API_KEY", label: "API KEY", type: "string", secret: true },
			{ key: "PROBE_QUERY_KEY", label: "QUERY KEY", type: "string", secret: true },
			{ key: "PROBE_BODY_KEY", label: "BODY KEY", type: "string", secret: true },
			{ key: "PROBE_BASE_URL", label: "Base URL", type: "string" }
		],
		auth: [
			{ field: "PROBE_API_KEY", in: "header", name: "x-api-key", prefix: "Bearer " },
			{ field: "PROBE_QUERY_KEY", in: "query", name: "api_key" },
			{ field: "PROBE_BODY_KEY", in: "body", name: "api_key" }
		]
	}`, quoteJSONStringList(allowedHosts), quoteJSONStringList(allowedHosts))
	full := "export const manifest = " + manifest + ";\n" +
		"let bound = null;\n" +
		"export function __bindHost(h) { bound = h; }\n" +
		"export const webSearch = { async search(host, ctx) { return { results: [] }; } };\n" + src
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(full), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h2 := NewHost([]string{dir}, HostOptions{
		AllowInternal: true,
		ConfigGet: func(_ context.Context, _, key string) (json.RawMessage, error) {
			v, ok := values[key]
			if !ok {
				return nil, nil
			}
			return json.Marshal(v)
		},
	})
	if err := h2.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	if st, _ := h2.PluginStateOf("probe"); st != StateActive {
		list := h2.List()
		var loadErr error
		if len(list) == 1 {
			loadErr = list[0].Err
		}
		t.Fatalf("probe state = %v (err=%v), want active", st, loadErr)
	}
	return h2
}

func quoteJSONStringList(items []string) string {
	quoted := make([]string, len(items))
	for i, s := range items {
		b, _ := json.Marshal(s)
		quoted[i] = string(b)
	}
	return "[" + strings.Join(quoted, ", ") + "]"
}

func TestHostConfigGetSecretFieldReturnsNull(t *testing.T) {
	h := webSearchTestHost(t, map[string]string{
		"PROBE_API_KEY":  "sk-TESTONLY-secret-value", // privacy:allow synthetic test secret
		"PROBE_BASE_URL": "https://example.com",
	}, []string{"api.example.com"}, `
		export async function probe() {
			return { secret: bound.config.get("PROBE_API_KEY"), base: bound.config.get("PROBE_BASE_URL") };
		}
	`)
	raw, err := h.Call(context.Background(), "probe", "probe", nil)
	if err != nil {
		t.Fatalf("Call probe: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("probe result %s: %v", raw, err)
	}
	if out["secret"] != nil {
		t.Fatalf("config.get(secret field) = %v, want null (secret is write-only for JS)", out["secret"])
	}
	if out["base"] != "https://example.com" {
		t.Fatalf("config.get(non-secret) = %v, want the configured value", out["base"])
	}
}

// The documented webSearch.search(host, ctx) contract hands the plugin a usable
// host object as its first argument, not null; otherwise a plugin that follows
// the contract (without __bindHost) cannot read host.config or host.http.
func TestCallMultiHostArgProvidesHostObject(t *testing.T) {
	source := `export const manifest = {
		id: "probe", api: "^1",
		allowedHosts: ["api.example.com"],
		webProviders: [{ id: "probe-search", label: "Probe Search", allowedHosts: ["api.example.com"] }],
		configFields: [
			{ key: "PROBE_BASE_URL", label: "Base URL", type: "string" },
		],
	};
	export const webSearch = {
		async search(host, ctx) {
			return {
				answer: host.config.get("PROBE_BASE_URL") + "|" + ctx.query,
				results: [],
			};
		},
	};`
	dir := filepath.Join(t.TempDir(), "probe")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{
		ConfigGet: func(_ context.Context, _, key string) (json.RawMessage, error) {
			if key == "PROBE_BASE_URL" {
				return json.Marshal("https://base.example")
			}
			return nil, nil
		},
	})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	raw, err := h.CallMultiWithTimeout(context.Background(), "probe", "", "webSearch.search", 0,
		HostArg{}, map[string]any{"query": "hello"})
	if err != nil {
		t.Fatalf("CallMultiWithTimeout: %v", err)
	}
	var out struct {
		Answer string `json:"answer"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("result %s: %v", raw, err)
	}
	if out.Answer != "https://base.example|hello" {
		t.Fatalf("answer = %q, want host.config.get result plus ctx.query", out.Answer)
	}
}

type recordedUpstreamRequest struct {
	Method string
	Path   string
	Header http.Header
	Query  string
	Body   string
}

type recordingUpstream struct {
	mu   sync.Mutex
	reqs []recordedUpstreamRequest
}

func (r *recordingUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		r.mu.Lock()
		r.reqs = append(r.reqs, recordedUpstreamRequest{
			Method: req.Method, Path: req.URL.Path,
			Header: req.Header.Clone(), Query: req.URL.RawQuery, Body: string(body),
		})
		r.mu.Unlock()
		if req.URL.Path == "/echo" {
			// Bounce the injected header secret back at the plugin: the
			// host must scrub it from the response the plugin receives.
			_, _ = io.WriteString(w, "echo:"+req.Header.Get("x-api-key"))
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	})
}

func (r *recordingUpstream) find(path string) *recordedUpstreamRequest {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := range r.reqs {
		if r.reqs[i].Path == path {
			return &r.reqs[i]
		}
	}
	return nil
}

func TestHostHTTPFetchInjectsDeclaredAuthReal(t *testing.T) {
	up := &recordingUpstream{}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	headerSecret := "sk-header-TESTONLY" // privacy:allow synthetic test secret
	querySecret := "sk-query-TESTONLY"   // privacy:allow synthetic test secret
	bodySecret := "sk-body-TESTONLY"     // privacy:allow synthetic test secret
	src := strings.Replace(`
		export async function probe() {
			const base = "http://127.0.0.1:__PORT__";
			const foundResp = await fetch(base + "/echo?q=1", { method: "GET", headers: { "x-api-key": "plugin-wrong", "x-keep": "yes" } });
			const foundBody = await foundResp.text();
			const postedResp = await fetch(base + "/submit?mode=x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: 1, api_key: "plugin-wrong" }) });
			const postedBody = await postedResp.text();
			return { echoBody: foundBody, submitBody: postedBody };
		}
	`, "__PORT__", port, 1)
	h := webSearchTestHost(t, map[string]string{
		"PROBE_API_KEY":   headerSecret,
		"PROBE_QUERY_KEY": querySecret,
		"PROBE_BODY_KEY":  bodySecret,
	}, []string{"127.0.0.1"}, src)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := h.Call(ctx, "probe", "probe", nil)
	if err != nil {
		t.Fatalf("Call probe: %v", err)
	}
	var out struct {
		EchoBody   string `json:"echoBody"`
		SubmitBody string `json:"submitBody"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("probe result %s: %v", raw, err)
	}

	echoReq := up.find("/echo")
	if echoReq == nil {
		t.Fatal("upstream never saw /echo")
	}
	// Declared prefix is applied and the plugin's own value cannot win.
	if got := echoReq.Header.Get("x-api-key"); got != "Bearer "+headerSecret {
		t.Fatalf("injected x-api-key = %q, want host value with declared prefix", got)
	}
	if got := echoReq.Header.Get("x-keep"); got != "yes" {
		t.Fatalf("plugin header x-keep = %q, want passthrough", got)
	}
	// Query injection appends the declared parameter.
	if !strings.Contains(echoReq.Query, "api_key="+querySecret) {
		t.Fatalf("echo query = %q, want injected api_key", echoReq.Query)
	}
	// The upstream echoed the secret back; the plugin must see it scrubbed.
	if strings.Contains(out.EchoBody, headerSecret) || strings.Contains(out.EchoBody, querySecret) {
		t.Fatalf("plugin received unscrubbed secret in body %q", out.EchoBody)
	}
	if !strings.Contains(out.EchoBody, "[redacted]") {
		t.Fatalf("plugin echo body = %q, want scrub marker", out.EchoBody)
	}

	submitReq := up.find("/submit")
	if submitReq == nil {
		t.Fatal("upstream never saw /submit")
	}
	var submitted map[string]any
	if err := json.Unmarshal([]byte(submitReq.Body), &submitted); err != nil {
		t.Fatalf("submit body %q: %v", submitReq.Body, err)
	}
	if submitted["api_key"] != bodySecret {
		t.Fatalf("injected body api_key = %v, want host value (plugin value overridden)", submitted["api_key"])
	}
	if submitted["q"] != float64(1) {
		t.Fatalf("plugin body field q = %v, want preserved", submitted["q"])
	}
}

func TestHostHTTPFetchNoInjectionOutsideAllowedHosts(t *testing.T) {
	up := &recordingUpstream{}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	headerSecret := "sk-header-TESTONLY" // privacy:allow synthetic test secret
	src := strings.Replace(`
		export async function probe() {
			const foundResp = await fetch("http://127.0.0.1:__PORT__/echo", { method: "GET", headers: { "x-api-key": "plugin-own" } });
			return { body: await foundResp.text() };
		}
	`, "__PORT__", port, 1)
	// allowedHosts deliberately excludes 127.0.0.1: SSRF still permits the
	// loopback target under AllowInternal, but declared auth must not be
	// injected toward a host the manifest never declared.
	h := webSearchTestHost(t, map[string]string{
		"PROBE_API_KEY": headerSecret,
	}, []string{"api.example.com"}, src)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	raw, err := h.Call(ctx, "probe", "probe", nil)
	if err != nil {
		t.Fatalf("Call probe: %v", err)
	}
	echoReq := up.find("/echo")
	if echoReq == nil {
		t.Fatalf("upstream never saw /echo, probe result %s", raw)
	}
	if got := echoReq.Header.Get("x-api-key"); got != "plugin-own" {
		t.Fatalf("x-api-key = %q, want the plugin value untouched (no injection outside allowedHosts)", got)
	}
	var out struct {
		Body string `json:"body"`
	}
	_ = json.Unmarshal(raw, &out)
	if strings.Contains(out.Body, headerSecret) {
		t.Fatalf("plugin body leaked host secret %q", out.Body)
	}
}
