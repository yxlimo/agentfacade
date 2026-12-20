package mcp

// oauth_test.go exercises the design §5.3 oauth branch through the real proxy
// entry point (ServeHTTP) with scripted plugins: header injection, account
// selection by weight, refresh-on-expired, refresh-once-on-401 with exactly one
// retry, and the credential-unavailable reasons. No fake OAuth server here —
// the plugin owns the protocol; the proxy only routes replies.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/store"
)

type authHookCall struct {
	hook      string
	pluginID  string
	accountID string
}

// fakeAuthPlugins is a scriptable AuthPlugins. Replies are per-account JSON so
// the tests can drive ready/missing/expired/hook-error states exactly.
type fakeAuthPlugins struct {
	ids []string

	mu       sync.Mutex
	calls    []authHookCall
	headers  map[string]func() (string, error)
	refresh  map[string]func(wwwAuth string) (string, error)
	delay    time.Duration
}

func newFakeAuthPlugins(ids ...string) *fakeAuthPlugins {
	return &fakeAuthPlugins{
		ids:      ids,
		headers:  map[string]func() (string, error){},
		refresh:  map[string]func(string) (string, error){},
	}
}

func (f *fakeAuthPlugins) McpAuthPluginIDs() []string { return f.ids }

func (f *fakeAuthPlugins) CallMulti(_ context.Context, pluginID, accountID, hook string, args ...any) (json.RawMessage, error) {
	f.mu.Lock()
	f.calls = append(f.calls, authHookCall{hook: hook, pluginID: pluginID, accountID: accountID})
	reply, hasReply := f.headers[accountID]
	refresh, hasRefresh := f.refresh[accountID]
	delay := f.delay
	f.mu.Unlock()

	switch hook {
	case "mcpAuthHeaders":
		if !hasReply {
			return mustJSON(map[string]any{"state": "missing", "headers": map[string]string{}}), nil
		}
		out, err := reply()
		if err != nil {
			return nil, err
		}
		return json.RawMessage(out), nil
	case "mcpAuthRefresh":
		if delay > 0 {
			time.Sleep(delay)
		}
		if !hasRefresh {
			return mustJSON(map[string]any{"state": "expired", "headers": map[string]string{}}), nil
		}
		out, err := refresh(stringArg(args))
		if err != nil {
			return nil, err
		}
		return json.RawMessage(out), nil
	default:
		return nil, fmt.Errorf("fake auth plugins: unexpected hook %q", hook)
	}
}

// stringArg picks the www-authenticate value out of the challenge map; unused
// hooks pass nothing, so it tolerates arbitrary argument shapes.
func stringArg(args []any) string {
	for _, a := range args {
		if m, ok := a.(map[string]any); ok {
			if v, ok := m["wwwAuthenticate"].(string); ok {
				return v
			}
		}
	}
	return ""
}

func mustJSON(v any) json.RawMessage {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return raw
}

func (f *fakeAuthPlugins) countHook(hook, accountID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c.hook == hook && c.accountID == accountID {
			n++
		}
	}
	return n
}


// readyReply builds the ready-state JSON a plugin returns with one header.
func readyReply(header, value string) string {
	return fmt.Sprintf(`{"state":"ready","headers":{%q:%q}}`, header, value)
}

func newOAuthProxy(t *testing.T, st Store, plugins *fakeAuthPlugins) *Proxy {
	t.Helper()
	p, _ := newProxyFor(t, st, "")
	p.Plugins = plugins
	return p
}

func modernPOST() *http.Request {
	return postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", ""))
}

func TestOAuthReadyHeadersInjectedAndPlatformTemplateIgnored(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", `[{"name":"Authorization","value":"Bearer {api-key}"}]`, true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	// A leftover api key must not be used on the oauth branch: the two auth
	// modes never mix (design §5.3).
	if err := st.SetSecret(context.Background(), "key:provider:acc-1:key", "key", `{"apiKey":"stale-key"}`); err != nil {
		t.Fatalf("seed stale key: %v", err)
	}

	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer plugin-token"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body=%s)", rr.Code, rr.Body.String())
	}
	hit := hits.last(t)
	if got := hit.header.Get("Authorization"); got != "Bearer plugin-token" {
		t.Fatalf("upstream Authorization = %q, want plugin header", got)
	}
	if hits.count() != 1 {
	}
}

func TestOAuthMissingSessionReportsMissingCredential(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if env.Error.Code != codeMissingCredential {
		t.Fatalf("code = %d, want %d", env.Error.Code, codeMissingCredential)
	}
	if reason, _ := env.Error.Data["reason"].(string); reason != "missing_credential" {
		t.Fatalf("reason = %q, want missing_credential", reason)
	}
	if hits.count() != 0 {
		t.Fatalf("upstream unreachable without a session")
	}
}

func TestOAuthExpiredSessionRefreshesBeforeSending(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) {
		return `{"state":"expired","headers":{}}`, nil
	}
	plugins.refresh["acc-1"] = func(string) (string, error) { return readyReply("Authorization", "Bearer refreshed"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body=%s)", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer refreshed" {
		t.Fatalf("upstream Authorization = %q, want refreshed header", got)
	}
	// The stale token must never be sent: exactly one upstream call, after the
	// refresh.
	if hits.count() != 1 {
		t.Fatalf("upstream hits = %d, want 1", hits.count())
	}
	if n := plugins.countHook("mcpAuthRefresh", "acc-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthUnauthorizedRefreshAndRetryExactlyOnce(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		if r.Header.Get("Authorization") != "Bearer fresh" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"expired"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer stale"), nil }
	plugins.refresh["acc-1"] = func(string) (string, error) { return readyReply("Authorization", "Bearer fresh"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 after retry (body=%s)", rr.Code, rr.Body.String())
	}
	if hits.count() != 2 {
		t.Fatalf("upstream hits = %d, want original + one retry", hits.count())
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer fresh" {
		t.Fatalf("retry Authorization = %q, want refreshed", got)
	}
	if n := plugins.countHook("mcpAuthRefresh", "acc-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthSecondUnauthorizedPassesThroughWithoutLooping(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"still_expired"}`))
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer stale"), nil }
	plugins.refresh["acc-1"] = func(string) (string, error) { return readyReply("Authorization", "Bearer still-stale"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want the upstream's 401", rr.Code)
	}
	// One retry only: the gateway never loops refreshes.
	if hits.count() != 2 {
		t.Fatalf("upstream hits = %d, want 2", hits.count())
	}
	if n := plugins.countHook("mcpAuthRefresh", "acc-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthFailedRefreshReportsMissingCredentialWithoutResend(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		w.WriteHeader(http.StatusUnauthorized)
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer stale"), nil }
	// Refresh cannot help (no refresh token): the plugin reports expired.
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if reason, _ := env.Error.Data["reason"].(string); reason != "oauth_refresh_failed" {
		t.Fatalf("reason = %q, want oauth_refresh_failed", reason)
	}
	// The stale token is not resent after a failed refresh.
	if hits.count() != 1 {
		t.Fatalf("upstream hits = %d, want 1 (no stale retry)", hits.count())
	}
}

func TestOAuthWeightOrderFallsBackToReadyAccount(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-high", "gh", "high", 50, true, "")
	seedAccount(t, st, "acc-low", "gh", "low", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-high"] = func() (string, error) { return `{"state":"expired","headers":{}}`, nil }
	plugins.refresh["acc-high"] = func(string) (string, error) { return `{"state":"expired","headers":{}}`, nil }
	plugins.headers["acc-low"] = func() (string, error) { return readyReply("Authorization", "Bearer low"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 from the ready account (body=%s)", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer low" {
		t.Fatalf("upstream Authorization = %q, want the low-weight ready account", got)
	}
	// The high-weight account was tried first (weight order) and refreshed
	// before falling through.
	if n := plugins.countHook("mcpAuthRefresh", "acc-high"); n != 1 {
		t.Fatalf("high account refresh calls = %d, want 1", n)
	}
	if n := plugins.countHook("mcpAuthRefresh", "acc-low"); n != 0 {
		t.Fatalf("ready account must not be refreshed, calls = %d", n)
	}
}

func TestOAuthAllExpiredReportsOAuthExpired(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-exp", "gh", "exp", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-exp"] = func() (string, error) { return `{"state":"expired","headers":{}}`, nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if reason, _ := env.Error.Data["reason"].(string); reason != "oauth_expired" {
		t.Fatalf("reason = %q, want oauth_expired", reason)
	}
}

func TestOAuthHookErrorSkipsAccount(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-broken", "gh", "broken", 50, true, "")
	seedAccount(t, st, "acc-ok", "gh", "ok", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-broken"] = func() (string, error) { return "", fmt.Errorf("plugin exploded") }
	plugins.headers["acc-ok"] = func() (string, error) { return readyReply("Authorization", "Bearer ok"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 from the next account", rr.Code)
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer ok" {
		t.Fatalf("upstream Authorization = %q", got)
	}
}

func TestOAuthRefreshCoalescedAcrossConcurrentRequests(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		if r.Header.Get("Authorization") != "Bearer fresh" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.delay = 60 * time.Millisecond
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer stale"), nil }
	plugins.refresh["acc-1"] = func(string) (string, error) { return readyReply("Authorization", "Bearer fresh"), nil }
	p := newOAuthProxy(t, st, plugins)

	const n = 5
	start := make(chan struct{})
	var wg sync.WaitGroup
	codes := make(chan int, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			rr := serveProxy(p, "gh", modernPOST())
			codes <- rr.Code
		}()
	}
	close(start)
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != http.StatusOK {
			t.Fatalf("concurrent request status = %d, want 200", code)
		}
	}
	// One refresh token, one consumable rotation: the burst must share it.
	if got := plugins.countHook("mcpAuthRefresh", "acc-1"); got != 1 {
		t.Fatalf("refresh calls = %d, want exactly 1 shared refresh", got)
	}
}

func TestOAuthPluginSelectionByServerPluginIDs(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedServerPluginIDs(t, st, "gh", []string{"auth-b"})
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("auth-a", "auth-b")
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		// No session scripted for acc-1 on plugin auth-b: the reply is a
		// missing credential, but the point of this test is which plugin got
		// called.
		env := decodeRPCError(t, rr)
		if reason, _ := env.Error.Data["reason"].(string); reason != "missing_credential" {
			t.Fatalf("reason = %q", reason)
		}
	}
	plugins.mu.Lock()
	defer plugins.mu.Unlock()
	if len(plugins.calls) == 0 {
		t.Fatal("no plugin was called")
	}
	for _, c := range plugins.calls {
		if c.pluginID != "auth-b" {
			t.Fatalf("plugin = %q, want the server's own auth-b", c.pluginID)
		}
	}
}

func TestOAuthAmbiguousAuthPluginsReportsMissingPlugin(t *testing.T) {
	st := newTestStore(t)
	upstream, _ := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	p := newOAuthProxy(t, st, newFakeAuthPlugins("auth-a", "auth-b"))

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if reason, _ := env.Error.Data["reason"].(string); reason != "missing_auth_plugin" {
		t.Fatalf("reason = %q, want missing_auth_plugin", reason)
	}
}

func TestOAuthSingleAuthPluginUsedWhenServerNamesNone(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	plugins := newFakeAuthPlugins("mcp-oauth")
	plugins.headers["acc-1"] = func() (string, error) { return readyReply("Authorization", "Bearer only"), nil }
	p := newOAuthProxy(t, st, plugins)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rr.Code)
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer only" {
		t.Fatalf("upstream Authorization = %q", got)
	}
}

// seedServerPluginIDs rewrites one server's plugin id list through the real
// store path, so the proxy sees exactly what the admin face would write.
func seedServerPluginIDs(t *testing.T, st *store.Store, id string, ids []string) {
	t.Helper()
	row, found, err := st.GetMcpServer(context.Background(), id)
	if err != nil {
		t.Fatalf("read mcp server %s: %v", id, err)
	}
	if !found {
		t.Fatalf("mcp server %s missing", id)
	}
	row.PluginIDs = ids
	if err := st.UpdateMcpServer(context.Background(), row); err != nil {
		t.Fatalf("update mcp server %s: %v", id, err)
	}
}

