package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

func clearWebToolsEnvForTest(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		webaccess.KeySearchProviders, webaccess.KeyFetchProviders,
		webaccess.KeySearxngURL, webaccess.KeyFetchEnabled, webaccess.KeyAllowPrivateHosts,
		"WEB_TOOLS_TAVILY_API_KEY",
	} {
		t.Setenv(key, "")
	}
}

func newBuiltinTestProxy(t *testing.T, cfg webaccess.MapConfig, client *http.Client) (*Proxy, *bytes.Buffer) {
	t.Helper()
	st := newTestStore(t)
	ctx := context.Background()
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "web", Label: "Web", URL: "http://builtin.local/mcp/web",
		AuthMode: "api_key", Enabled: true, Builtin: true,
		PluginIDs: []string{"web-tools"},
	}); err != nil {
		t.Fatalf("InsertMcpServer builtin: %v", err)
	}
	logs := &bytes.Buffer{}
	logger := slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	svc := webaccess.NewService(webaccess.Options{Config: cfg, Logger: logger, HTTPClient: client})
	p := NewProxy(st, logger, nil)
	p.Tools = svc
	return p, logs
}

func legacySessionForTest(t *testing.T, p *Proxy, serverID string) (map[string]string, map[string]any) {
	t.Helper()
	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"unit","version":"1"}}}`
	rr := serveProxy(p, serverID, postRequest(initBody, baseHeaders(nil)))
	if rr.Code != http.StatusOK {
		t.Fatalf("initialize status = %d body=%s", rr.Code, rr.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &payload); err != nil {
		t.Fatalf("initialize payload: %v body=%s", err, rr.Body.String())
	}
	if payload["error"] != nil {
		t.Fatalf("initialize error = %v", payload["error"])
	}
	headers := map[string]string{
		"Content-Type":         "application/json",
		"Accept":               "application/json, text/event-stream",
		"Mcp-Protocol-Version": "2024-11-05",
	}
	if sid := rr.Header().Get(HeaderSessionID); sid != "" {
		headers[HeaderSessionID] = sid
	}
	return headers, payload
}

func legacyCallForTest(t *testing.T, p *Proxy, serverID string, id int, method string, params map[string]any) (int, map[string]any, string) {
	t.Helper()
	headers, _ := legacySessionForTest(t, p, serverID)
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": id, "method": method, "params": params,
	})
	if err != nil {
		t.Fatalf("marshal %s: %v", method, err)
	}
	rr := serveProxy(p, serverID, postRequest(string(body), headers))
	raw := rr.Body.String()
	var payload map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &payload); err != nil {
		t.Fatalf("%s payload decode: %v body=%s", method, err, raw)
	}
	return rr.Code, payload, raw
}

func toolNamesOfResult(t *testing.T, payload map[string]any) []string {
	t.Helper()
	result, ok := payload["result"].(map[string]any)
	if !ok {
		t.Fatalf("missing result: %v", payload)
	}
	rawTools, ok := result["tools"].([]any)
	if !ok {
		t.Fatalf("result.tools must be an array: %v", result)
	}
	names := make([]string, 0, len(rawTools))
	for _, raw := range rawTools {
		tool, _ := raw.(map[string]any)
		name, _ := tool["name"].(string)
		names = append(names, name)
	}
	return names
}

func TestBuiltinWebSearchSchemaHasNoProvider(t *testing.T) {
	clearWebToolsEnvForTest(t)
	cfg := webaccess.MapConfig{
		webaccess.KeySearchProviders:   "searxng",
		webaccess.KeySearxngURL:        "http://127.0.0.1:8888",
		webaccess.KeyAllowPrivateHosts: "true",
	}
	p, _ := newBuiltinTestProxy(t, cfg, nil)
	code, payload, raw := legacyCallForTest(t, p, "web", 2, "tools/list", map[string]any{})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("tools/list status=%d payload=%v", code, payload)
	}
	result, _ := payload["result"].(map[string]any)
	tools, _ := result["tools"].([]any)
	if len(tools) != 1 {
		t.Fatalf("tools = %v", tools)
	}
	tool, _ := tools[0].(map[string]any)
	schema, _ := tool["inputSchema"].(map[string]any)
	props, _ := schema["properties"].(map[string]any)
	if _, ok := props["provider"]; ok {
		t.Fatalf("web_search schema still exposes provider: %s", raw)
	}
	for _, key := range []string{"query", "queries", "numResults", "includeContent", "recencyFilter", "domainFilter", "category", "objective", "model"} {
		if _, ok := props[key]; !ok {
			t.Fatalf("web_search schema missing %q: %s", key, raw)
		}
	}
}

func TestBuiltinMcpToolsListGatedByLiveConfig(t *testing.T) {
	clearWebToolsEnvForTest(t)
	cfg := webaccess.MapConfig{}
	p, _ := newBuiltinTestProxy(t, cfg, nil)

	code, payload, _ := legacyCallForTest(t, p, "web", 2, "tools/list", map[string]any{})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("default tools/list status=%d payload=%v", code, payload)
	}
	if names := toolNamesOfResult(t, payload); len(names) != 0 {
		t.Fatalf("default tools/list should be empty, got %v", names)
	}

	// Enabling a search provider makes web_search appear, still no web_fetch.
	cfg[webaccess.KeySearchProviders] = "searxng"
	cfg[webaccess.KeySearxngURL] = "http://127.0.0.1:8888"
	cfg[webaccess.KeyAllowPrivateHosts] = "true"
	code, payload, _ = legacyCallForTest(t, p, "web", 3, "tools/list", map[string]any{})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("search tools/list status=%d payload=%v", code, payload)
	}
	names := toolNamesOfResult(t, payload)
	if len(names) != 1 || names[0] != "web_search" {
		t.Fatalf("search-enabled tools/list = %v, want [web_search]", names)
	}

	// Fetch stays hidden while its switch is off even with a provider configured.
	cfg[webaccess.KeyFetchProviders] = "http"
	code, payload, _ = legacyCallForTest(t, p, "web", 4, "tools/list", map[string]any{})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("fetch-off tools/list status=%d payload=%v", code, payload)
	}
	if names := toolNamesOfResult(t, payload); len(names) != 1 || names[0] != "web_search" {
		t.Fatalf("fetch-off tools/list = %v, want [web_search]", names)
	}

	// Enabling fetch with an empty provider list uses the built-in http default.
	cfg[webaccess.KeyFetchEnabled] = "true"
	cfg[webaccess.KeyFetchProviders] = ""
	code, payload, _ = legacyCallForTest(t, p, "web", 5, "tools/list", map[string]any{})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("both tools/list status=%d payload=%v", code, payload)
	}
	names = toolNamesOfResult(t, payload)
	if len(names) != 2 || names[0] != "web_search" || names[1] != "web_fetch" {
		t.Fatalf("both-enabled tools/list = %v, want [web_search web_fetch]", names)
	}
}

func TestBuiltinMcpToolFailuresAreResultsWithoutSecretEcho(t *testing.T) {
	clearWebToolsEnvForTest(t)
	const secret = "unit-web-tools-secret-token" // privacy:allow — synthetic test fixture
	var hits atomic.Int64
	pathCh := make(chan string, 8)
	fakeSearxng := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		select {
		case pathCh <- r.URL.Path:
		default:
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `{"error":"search boom"}`)
	}))
	defer fakeSearxng.Close()
	fakeTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "should never be fetched")
	}))
	defer fakeTarget.Close()

	cfg := webaccess.MapConfig{
		webaccess.KeySearchProviders:   "searxng",
		webaccess.KeySearxngURL:        fakeSearxng.URL + "/search",
		webaccess.KeyAllowPrivateHosts: "true",
		"WEB_TOOLS_TAVILY_API_KEY":     secret,
	}
	p, logs := newBuiltinTestProxy(t, cfg, fakeSearxng.Client())

	// Search provider failure is a tool error result, never a JSON-RPC error,
	// and neither the result nor logs contain the configured secret.
	code, payload, raw := legacyCallForTest(t, p, "web", 2, "tools/call", map[string]any{
		"name": "web_search", "arguments": map[string]any{"query": "boom"},
	})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("web_search failure must be result not rpc error: status=%d payload=%v", code, payload)
	}
	result, _ := payload["result"].(map[string]any)
	if isErr, _ := result["isError"].(bool); !isErr {
		t.Fatalf("web_search failure result.isError = %v, want true: %v", result["isError"], result)
	}
	if strings.Contains(raw, secret) {
		t.Fatalf("web_search result echoed secret")
	}
	if strings.Contains(logs.String(), secret) {
		t.Fatalf("logs echoed secret")
	}
	if hits.Load() == 0 {
		t.Fatalf("fake searxng must have been called")
	}
	select {
	case gotPath := <-pathCh:
		if gotPath != "/search" {
			t.Fatalf("searxng base URL with /search must not be doubled, got path %q", gotPath)
		}
	default:
		t.Fatalf("fake searxng path not recorded")
	}

	// web_fetch call while disabled is a tool error result.
	code, payload, _ = legacyCallForTest(t, p, "web", 3, "tools/call", map[string]any{
		"name": "web_fetch", "arguments": map[string]any{"url": fakeTarget.URL},
	})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("disabled web_fetch status=%d payload=%v", code, payload)
	}
	result, _ = payload["result"].(map[string]any)
	if isErr, _ := result["isError"].(bool); !isErr {
		t.Fatalf("disabled web_fetch must be isError result: %v", result)
	}

	// Enabling fetch still rejects loopback and metadata targets; the loopback
	// target must receive zero hits even with allow-private turned on.
	cfg[webaccess.KeyFetchEnabled] = "true"
	cfg[webaccess.KeyAllowPrivateHosts] = "true"
	beforeTarget := hits.Load()
	for _, targetURL := range []string{fakeTarget.URL, "http://169.254.169.254/latest/meta-data/"} {
		code, payload, raw := legacyCallForTest(t, p, "web", 4, "tools/call", map[string]any{
			"name": "web_fetch", "arguments": map[string]any{"url": targetURL},
		})
		if code != http.StatusOK || payload["error"] != nil {
			t.Fatalf("web_fetch %s status=%d payload=%v", targetURL, code, payload)
		}
		result, _ := payload["result"].(map[string]any)
		if isErr, _ := result["isError"].(bool); !isErr {
			t.Fatalf("web_fetch %s must be isError result: %v", targetURL, result)
		}
		if strings.Contains(raw, secret) {
			t.Fatalf("web_fetch %s echoed secret", targetURL)
		}
	}
	// The fake target also served the failed searxng call; only its own URL
	// would have added a hit, so the hit count must not grow after SSRF calls.
	if hits.Load() != beforeTarget {
		t.Fatalf("SSRF-blocked fetch reached target: hits before=%d after=%d", beforeTarget, hits.Load())
	}
	// Unknown tool is a tool error result as well.
	code, payload, _ = legacyCallForTest(t, p, "web", 5, "tools/call", map[string]any{
		"name": "not_a_tool", "arguments": map[string]any{},
	})
	if code != http.StatusOK || payload["error"] != nil {
		t.Fatalf("unknown tool status=%d payload=%v", code, payload)
	}
	result, _ = payload["result"].(map[string]any)
	if isErr, _ := result["isError"].(bool); !isErr {
		t.Fatalf("unknown tool must be isError result: %v", result)
	}
}
