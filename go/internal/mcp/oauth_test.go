package mcp

// oauth_test.go exercises the design §5.3 oauth branch through the real proxy
// entry point (ServeHTTP) with the gateway-core OAuth service backed by a
// real store and a fake token endpoint: header injection, account
// selection by weight, refresh-on-expired, refresh-once-on-401 with
// exactly one retry, singleflight coalescing, and the
// credential-unavailable reasons

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/store"
)

// fakeTokenServer is the scriptable authorization-server token endpoint
// the core refresh talks to. Replies are keyed by the presented refresh
// token so rotation sequences stay deterministic.
type fakeTokenServer struct {
	*httptest.Server

	mu      sync.Mutex
	replies map[string]string // refresh_token -> token JSON (200) or "FAIL"
	delay   time.Duration
	calls   []map[string]string
}

func newFakeTokenServer(t *testing.T) *fakeTokenServer {
	t.Helper()
	f := &fakeTokenServer{replies: map[string]string{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		values, _ := url.ParseQuery(string(raw))
		form := map[string]string{}
		for k := range values {
			form[k] = values.Get(k)
		}
		f.mu.Lock()
		f.calls = append(f.calls, form)
		reply, ok := f.replies[form["refresh_token"]]
		delay := f.delay
		f.mu.Unlock()
		if delay > 0 {
			time.Sleep(delay)
		}
		w.Header().Set("Content-Type", "application/json")
		if !ok || reply == "FAIL" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"refresh refused"}`)
			return
		}
		_, _ = io.WriteString(w, reply)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeTokenServer) refreshCalls(refreshToken string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c["grant_type"] == "refresh_token" && c["refresh_token"] == refreshToken {
			n++
		}
	}
	return n
}

// seedCoreSession writes one account's core OAuth session row the way an
// approved login would leave it.
func seedCoreSession(t *testing.T, st *store.Store, accountID string, sess mcpoauth.Session) {
	t.Helper()
	raw, err := json.Marshal(sess)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := st.UpsertSecret(context.Background(), mcpoauth.SessionKey(accountID), "session", string(raw)); err != nil {
		t.Fatalf("seed session: %v", err)
	}
}

// readySession is a non-expired core session pointing at the fake token
// endpoint for refreshes.
func readySession(tokenURL, access, refresh string) mcpoauth.Session {
	return mcpoauth.Session{
		AccessToken:      access,
		RefreshToken:     refresh,
		TokenType:        "Bearer",
		ExpiresAtMs:      time.Now().Add(time.Hour).UnixMilli(),
		Issuer:           "https://as.example/auth",
		ClientID:         "core-client",
		ClientAuthMethod: "none",
		TokenEndpoint:    tokenURL,
		Resource:         "https://as.example/mcp",
	}
}

func expiredSession(tokenURL, access, refresh string) mcpoauth.Session {
	sess := readySession(tokenURL, access, refresh)
	sess.ExpiresAtMs = time.Now().Add(-time.Minute).UnixMilli()
	return sess
}

func newOAuthProxy(t *testing.T, st *store.Store) *Proxy {
	t.Helper()
	p, _ := newProxyFor(t, st, "")
	p.MCPOAuth = mcpoauth.NewService(mcpoauth.Options{Store: st})
	return p
}

func modernPOST() *http.Request {
	return postRequest(modernBody("tools/list", ""), modernHeaders("2026-07-28", "tools/list", ""))
}

func TestOAuthReadyHeadersInjectedAndPlatformTemplateIgnored(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", `[{"name":"Authorization","value":"Bearer {api-key}"}]`, true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	// A leftover api key must not be used on the oauth branch: the two auth
	// modes never mix (design §5.3).
	if err := st.SetSecret(context.Background(), "key:provider:acc-1:key", "key", `{"apiKey":"stale-key"}`); err != nil {
		t.Fatalf("seed stale key: %v", err)
	}
	seedCoreSession(t, st, "acc-1", readySession(tokens.URL+"/token", "core-token", "rt-1"))

	p := newOAuthProxy(t, st)
	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body=%s)", rr.Code, rr.Body.String())
	}
	hit := hits.last(t)
	if got := hit.header.Get("Authorization"); got != "Bearer core-token" {
		t.Fatalf("upstream Authorization = %q, want the core session header", got)
	}
	if hits.count() != 1 {
		t.Fatalf("upstream hits = %d, want 1", hits.count())
	}
	if n := tokens.refreshCalls("rt-1"); n != 0 {
		t.Fatalf("refresh calls = %d, want 0 for a ready session", n)
	}
}

func TestOAuthMissingSessionReportsMissingCredential(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	p := newOAuthProxy(t, st)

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
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-1"] = `{"access_token":"refreshed","refresh_token":"rt-2","token_type":"Bearer","expires_in":3600}` // privacy:allow — synthetic token
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	seedCoreSession(t, st, "acc-1", expiredSession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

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
	if n := tokens.refreshCalls("rt-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthUnauthorizedRefreshAndRetryExactlyOnce(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-1"] = `{"access_token":"fresh","refresh_token":"rt-2","token_type":"Bearer","expires_in":3600}` // privacy:allow — synthetic token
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
	seedCoreSession(t, st, "acc-1", readySession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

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
	if n := tokens.refreshCalls("rt-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthSecondUnauthorizedPassesThroughWithoutLooping(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-1"] = `{"access_token":"still-stale","refresh_token":"rt-2","token_type":"Bearer","expires_in":3600}` // privacy:allow — synthetic token
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"still_expired"}`))
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	seedCoreSession(t, st, "acc-1", readySession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want the upstream's 401", rr.Code)
	}
	// One retry only: the gateway never loops refreshes.
	if hits.count() != 2 {
		t.Fatalf("upstream hits = %d, want 2", hits.count())
	}
	if n := tokens.refreshCalls("rt-1"); n != 1 {
		t.Fatalf("refresh calls = %d, want 1", n)
	}
}

func TestOAuthFailedRefreshReportsMissingCredentialWithoutResend(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-1"] = "FAIL"
	upstream, hits := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		w.WriteHeader(http.StatusUnauthorized)
	})
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	seedCoreSession(t, st, "acc-1", readySession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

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
	// And the dead session is gone, so the stale token can never ride again.
	if _, found, err := st.GetSecret(context.Background(), mcpoauth.SessionKey("acc-1")); err != nil || found {
		t.Fatalf("session after failed refresh: found=%v err=%v, want cleared", found, err)
	}
}

func TestOAuthWeightOrderFallsBackToReadyAccount(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-high"] = "FAIL"
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-high", "gh", "high", 50, true, "")
	seedAccount(t, st, "acc-low", "gh", "low", 10, true, "")
	seedCoreSession(t, st, "acc-high", expiredSession(tokens.URL+"/token", "high-stale", "rt-high"))
	seedCoreSession(t, st, "acc-low", readySession(tokens.URL+"/token", "low", "rt-low"))
	p := newOAuthProxy(t, st)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 from the ready account (body=%s)", rr.Code, rr.Body.String())
	}
	if got := hits.last(t).header.Get("Authorization"); got != "Bearer low" {
		t.Fatalf("upstream Authorization = %q, want the low-weight ready account", got)
	}
	// The high-weight account was tried first (weight order) and refreshed
	// before falling through.
	if n := tokens.refreshCalls("rt-high"); n != 1 {
		t.Fatalf("high account refresh calls = %d, want 1", n)
	}
	if n := tokens.refreshCalls("rt-low"); n != 0 {
		t.Fatalf("ready account must not be refreshed, calls = %d", n)
	}
	if _, found, _ := st.GetSecret(context.Background(), mcpoauth.SessionKey("acc-high")); found {
		t.Fatal("the refused high account's session must be cleared")
	}
}

func TestOAuthAllExpiredReportsOAuthExpired(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	tokens.replies["rt-1"] = "FAIL"
	upstream, _ := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-exp", "gh", "exp", 10, true, "")
	seedCoreSession(t, st, "acc-exp", expiredSession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if reason, _ := env.Error.Data["reason"].(string); reason != "oauth_expired" {
		t.Fatalf("reason = %q, want oauth_expired", reason)
	}
}

func TestOAuthUnusableFirstAccountFallsBackToReadyAccount(t *testing.T) {
	st := newTestStore(t)
	tokens := newFakeTokenServer(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-broken", "gh", "broken", 50, true, "")
	seedAccount(t, st, "acc-ok", "gh", "ok", 10, true, "")
	// A corrupt session row reads as no session: the account is skipped
	// instead of failing the whole server.
	if err := st.UpsertSecret(context.Background(), mcpoauth.SessionKey("acc-broken"), "session", `{"accessToken":`); err != nil {
		t.Fatalf("seed corrupt session: %v", err)
	}
	seedCoreSession(t, st, "acc-ok", readySession(tokens.URL+"/token", "ok", "rt-ok"))
	p := newOAuthProxy(t, st)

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
	tokens := newFakeTokenServer(t)
	tokens.delay = 60 * time.Millisecond
	tokens.replies["rt-1"] = `{"access_token":"fresh","refresh_token":"rt-2","token_type":"Bearer","expires_in":3600}` // privacy:allow — synthetic token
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
	seedCoreSession(t, st, "acc-1", readySession(tokens.URL+"/token", "stale", "rt-1"))
	p := newOAuthProxy(t, st)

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
	if got := tokens.refreshCalls("rt-1"); got != 1 {
		t.Fatalf("refresh calls = %d, want exactly 1 shared refresh", got)
	}
}

func TestOAuthNoCoreServiceReportsMissingCredential(t *testing.T) {
	st := newTestStore(t)
	upstream, hits := newUpstream(t, nil)
	seedServer(t, st, "gh", upstream.URL, "oauth", "[]", true)
	seedAccount(t, st, "acc-1", "gh", "one", 10, true, "")
	// Even with a stored session, an unwired proxy must not send the
	// request unauthenticated: the core service is the only credential
	// source on this branch.
	seedCoreSession(t, st, "acc-1", readySession("https://as.example/token", "tok", "rt-1"))
	p, _ := newProxyFor(t, st, "")

	rr := serveProxy(p, "gh", modernPOST())
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rr.Code)
	}
	env := decodeRPCError(t, rr)
	if reason, _ := env.Error.Data["reason"].(string); reason != "missing_credential" {
		t.Fatalf("reason = %q, want missing_credential", reason)
	}
	if hits.count() != 0 {
		t.Fatal("upstream must not be called without the core service")
	}
}
