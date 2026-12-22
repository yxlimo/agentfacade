package mcp_test

// The OAuth session lives in two rows (secret plus an account-scoped
// cache mirror), and the admin LogoutAccount/DeleteAccount path must
// retire both. This test drives the real proxy (through the core OAuth
// service) and the real admin service against one temporary store so a
// leftover row shows up as a 200 with the retired access token

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/admin"
	"agentfacade/internal/mcp"
	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/store"
)

// persistOAuthSession writes the session secret row plus its
// account-scoped cache mirror, the two rows an approved login leaves
func persistOAuthSession(t *testing.T, st *store.Store, ctx context.Context, accountID, token string) {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"accessToken": token,
		"expiresAtMs": time.Now().Add(time.Hour).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	key := "session:provider:" + accountID
	if err := st.SetSecret(ctx, key, "session", string(data)); err != nil {
		t.Fatalf("set session secret: %v", err)
	}
	if err := st.SetCache(ctx, accountID+":"+key, string(data)); err != nil {
		t.Fatalf("set session cache: %v", err)
	}
	if err := st.SetCache(ctx, accountID+":oauth:client:https://as.example", `{"clientId":"dcr-test"}`); err != nil {
		t.Fatalf("set oauth client cache: %v", err)
	}
}

func openLogoutStore(t *testing.T) (*store.Store, context.Context) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("store migrate: %v", err)
	}
	return st, ctx
}

func modernProxyRequest() *http.Request {
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"` +
		mcp.MetaKeyProtocolVersion + `":"` + mcp.ModernProtocolVersion + `","` +
		mcp.MetaKeyClientCapabilities + `":{}}}}`
	req := httptest.NewRequest(http.MethodPost, "/mcp/srv1", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set(mcp.HeaderProtocolVersion, mcp.ModernProtocolVersion)
	req.Header.Set(mcp.HeaderMethod, "tools/list")
	return req
}

func callProxy(p *mcp.Proxy, serverID string) *httptest.ResponseRecorder {
	rr := httptest.NewRecorder()
	p.ServeHTTP(rr, modernProxyRequest(), serverID)
	return rr
}

func TestOAuthSessionDoesNotSurviveLogoutOrDelete(t *testing.T) {
	st, ctx := openLogoutStore(t)
	upstreamHits := 0
	var mu sync.Mutex
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		upstreamHits++
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`))
	}))
	t.Cleanup(upstream.Close)

	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "srv1", Label: "srv1", URL: upstream.URL, AuthMode: "oauth", Enabled: true,
	}); err != nil {
		t.Fatalf("insert mcp server: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-1", Platform: "srv1", Alias: "acct-1", Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}
	if err := st.SetCache(ctx, "acct-10:oauth:client:https://as.example", `{"clientId":"dcr-neighbor"}`); err != nil {
		t.Fatalf("seed neighbor cache: %v", err)
	}
	persistOAuthSession(t, st, ctx, "acct-1", "tok-test-old")
	persistOAuthSession(t, st, ctx, "acct-10", "tok-test-neighbor")

	proxy := mcp.NewProxy(st, slog.New(slog.NewTextHandler(io.Discard, nil)), upstream.Client())
	proxy.MCPOAuth = mcpoauth.NewService(mcpoauth.Options{Store: st})
	adm := admin.NewService(admin.Server{Providers: st})

	rr := callProxy(proxy, "srv1")
	if rr.Code != http.StatusOK {
		t.Fatalf("first request status = %d, want 200 (body=%s)", rr.Code, rr.Body.String())
	}
	if got := upstreamHits; got != 1 {
		t.Fatalf("upstream hits after first request = %d, want 1", got)
	}

	if _, err := adm.LogoutAccount(ctx, connect.NewRequest(&adminv1.LogoutAccountRequest{AccountId: "acct-1"})); err != nil {
		t.Fatalf("LogoutAccount: %v", err)
	}

	rr = callProxy(proxy, "srv1")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("request after logout status = %d, want 502 (body=%s)", rr.Code, rr.Body.String())
	}
	var envelope struct {
		Error struct {
			Code int            `json:"code"`
			Data map[string]any `json:"data"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode error envelope: %v (body=%s)", err, rr.Body.String())
	}
	if envelope.Error.Code != -32031 {
		t.Fatalf("error code after logout = %d, want -32031", envelope.Error.Code)
	}
	if got := upstreamHits; got != 1 {
		t.Fatalf("upstream hits after logout = %d, want 1 (old token must not reach upstream)", got)
	}
	for _, id := range []string{
		"acct-1:session:provider:acct-1",
		"acct-1:oauth:client:https://as.example",
	} {
		if _, found, err := st.GetCache(ctx, id); err != nil || found {
			t.Fatalf("cache %s after logout = found:%v err:%v, want gone", id, found, err)
		}
	}
	if _, found, err := st.GetCache(ctx, "acct-10:oauth:client:https://as.example"); err != nil || !found {
		t.Fatalf("neighbor account cache after logout = found:%v err:%v, want kept", found, err)
	}

	// A new login with a fresh token works; DeleteAccount must retire it the
	// same way and leave the neighbor account untouched
	persistOAuthSession(t, st, ctx, "acct-1", "tok-test-new")
	rr = callProxy(proxy, "srv1")
	if rr.Code != http.StatusOK {
		t.Fatalf("request after re-login status = %d, want 200 (body=%s)", rr.Code, rr.Body.String())
	}
	if got := upstreamHits; got != 2 {
		t.Fatalf("upstream hits after re-login = %d, want 2", got)
	}
	if _, err := adm.DeleteAccount(ctx, connect.NewRequest(&adminv1.DeleteAccountRequest{Id: "acct-1"})); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}

	rr = callProxy(proxy, "srv1")
	if rr.Code != http.StatusBadGateway {
		t.Fatalf("request after delete status = %d, want 502 (body=%s)", rr.Code, rr.Body.String())
	}
	envelope = struct {
		Error struct {
			Code int            `json:"code"`
			Data map[string]any `json:"data"`
		} `json:"error"`
	}{}
	if err := json.Unmarshal(rr.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode delete error envelope: %v (body=%s)", err, rr.Body.String())
	}
	if envelope.Error.Code != -32031 {
		t.Fatalf("error code after delete = %d, want -32031", envelope.Error.Code)
	}
	if got := upstreamHits; got != 2 {
		t.Fatalf("upstream hits after delete = %d, want 2 (deleted token must not reach upstream)", got)
	}
	if _, found, err := st.GetProvider(ctx, "acct-1"); err != nil || found {
		t.Fatalf("provider row after delete = found:%v err:%v, want gone", found, err)
	}
	if _, found, err := st.GetCache(ctx, "acct-1:session:provider:acct-1"); err != nil || found {
		t.Fatalf("cache after delete = found:%v err:%v, want gone", found, err)
	}
	if _, found, err := st.GetCache(ctx, "acct-10:session:provider:acct-10"); err != nil || !found {
		t.Fatalf("neighbor session cache after delete = found:%v err:%v, want kept", found, err)
	}
}
