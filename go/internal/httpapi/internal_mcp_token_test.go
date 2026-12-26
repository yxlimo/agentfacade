package httpapi

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/mcp"
	"agentfacade/internal/pipeline"
)

const (
	internalMCPTestToken   = "internal-process-token-for-tests"
	realGatewayTestKey     = "real-gateway-key-for-tests"
	wrongInternalTestToken = "internal-process-token-wrong"
)

// newInternalMCPTestServer builds a gateway whose external verifier accepts
// only the real gateway key, mirroring the HMAC-only production verifier
// that would reject the internal token as a gateway key.
func newInternalMCPTestServer(t *testing.T, required bool) (*Server, *apiKeyTestUpstream, *httptest.Server, *atomic.Int64) {
	t.Helper()
	up := &apiKeyTestUpstream{}
	upSrv := httptest.NewServer(up)
	t.Cleanup(upSrv.Close)

	var selfCalls atomic.Int64
	self := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		selfCalls.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("self-mcp"))
	})
	srv := &Server{
		Upstream:        pipeline.Upstream{Base: upSrv.URL, Dialect: dialect.DialectChat},
		MCP:             mcp.NewProxy(nil, nil, nil),
		SelfMCP:         self,
		RequireAPIKeyOf: func(context.Context) bool { return required },
		GatewayAPIKeyVerifierOf: func(_ context.Context, token string) bool {
			return token == realGatewayTestKey
		},
		InternalMCPTokenOf: func(context.Context) string { return internalMCPTestToken },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return srv, up, gw, &selfCalls
}

func internalMCPPost(t *testing.T, url, body, token string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(b)
}

func TestInternalMCPTokenAcceptedOnlyOnMCPRoutes(t *testing.T) {
	_, up, gw, selfCalls := newInternalMCPTestServer(t, true)

	cases := []struct {
		name      string
		path      string
		body      string
		token     string
		want      int
		checkSelf bool
	}{
		{name: "self mcp without token", path: "/mcp/agentfacade", body: `{}`, token: "", want: http.StatusUnauthorized},
		{name: "self mcp wrong internal token", path: "/mcp/agentfacade", body: `{}`, token: wrongInternalTestToken, want: http.StatusUnauthorized},
		{name: "self mcp internal token", path: "/mcp/agentfacade", body: `{}`, token: internalMCPTestToken, want: http.StatusOK, checkSelf: true},
		{name: "self mcp real gateway key", path: "/mcp/agentfacade", body: `{}`, token: realGatewayTestKey, want: http.StatusOK, checkSelf: true},
		{name: "chat completions internal token rejected", path: "/v1/chat/completions", body: apiKeyChatBody, token: internalMCPTestToken, want: http.StatusUnauthorized},
		{name: "responses internal token rejected", path: "/v1/responses", body: apiKeyChatBody, token: internalMCPTestToken, want: http.StatusUnauthorized},
		{name: "web search internal token rejected", path: "/v1/web/search", body: `{}`, token: internalMCPTestToken, want: http.StatusUnauthorized},
		{name: "chat completions real gateway key", path: "/v1/chat/completions", body: apiKeyChatBody, token: realGatewayTestKey, want: http.StatusOK},
	}
	for _, tc := range cases {
		before := selfCalls.Load()
		status, body := internalMCPPost(t, gw.URL+tc.path, tc.body, tc.token)
		if status != tc.want {
			t.Fatalf("%s: POST %s = %d %q, want %d", tc.name, tc.path, status, body, tc.want)
		}
		if strings.Contains(body, internalMCPTestToken) || strings.Contains(body, realGatewayTestKey) {
			t.Fatalf("%s: response leaked a credential: %q", tc.name, body)
		}
		if tc.checkSelf && selfCalls.Load() != before+1 {
			t.Fatalf("%s: self handler calls = %d, want %d", tc.name, selfCalls.Load(), before+1)
		}
		if !tc.checkSelf && strings.HasPrefix(tc.path, "/mcp/") && selfCalls.Load() != before {
			t.Fatalf("%s: self handler ran on a rejected or non-self request", tc.name)
		}
	}
	if up.hits.Load() != 1 {
		t.Fatalf("upstream hits = %d, want 1 (only the real-key chat call)", up.hits.Load())
	}

	// The per-server MCP route takes the same internal token through the
	// gate and then reaches the proxy, which answers GET with 405.
	for _, tc := range []struct {
		name  string
		token string
		want  int
	}{
		{name: "no token", token: "", want: http.StatusUnauthorized},
		{name: "wrong internal token", token: wrongInternalTestToken, want: http.StatusUnauthorized},
		{name: "internal token", token: internalMCPTestToken, want: http.StatusMethodNotAllowed},
		{name: "real gateway key", token: realGatewayTestKey, want: http.StatusMethodNotAllowed},
	} {
		req, err := http.NewRequest(http.MethodGet, gw.URL+"/mcp/github", nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		if tc.token != "" {
			req.Header.Set("Authorization", "Bearer "+tc.token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET /mcp/github: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Fatalf("per-server MCP %s = %d, want %d", tc.name, resp.StatusCode, tc.want)
		}
	}
}

func TestInternalMCPTokenGateOffBehaviorUnchanged(t *testing.T) {
	_, _, gw, selfCalls := newInternalMCPTestServer(t, false)
	status, _ := internalMCPPost(t, gw.URL+"/mcp/agentfacade", `{}`, "")
	if status != http.StatusOK {
		t.Fatalf("gate off self mcp without token = %d, want 200", status)
	}
	if selfCalls.Load() != 1 {
		t.Fatalf("self calls = %d, want 1", selfCalls.Load())
	}
	status, _ = internalMCPPost(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, "")
	if status != http.StatusOK {
		t.Fatalf("gate off chat without token = %d, want 200", status)
	}
}

func TestInternalMCPTokenValidRejectsEmpty(t *testing.T) {
	if internalMCPTokenValid("", "") {
		t.Fatal("empty token matched empty internal credential")
	}
	if internalMCPTokenValid("", internalMCPTestToken) {
		t.Fatal("empty token matched internal credential")
	}
	if internalMCPTokenValid(internalMCPTestToken, "") {
		t.Fatal("unset internal credential matched a presented token")
	}
	if internalMCPTokenValid(wrongInternalTestToken, internalMCPTestToken) {
		t.Fatal("wrong token matched internal credential")
	}
	if !internalMCPTokenValid(internalMCPTestToken, internalMCPTestToken) {
		t.Fatal("correct internal token rejected")
	}
}

func TestInternalMCPEmptyTokenConfiguredFailsClosed(t *testing.T) {
	srv, _, gw, selfCalls := newInternalMCPTestServer(t, true)
	srv.InternalMCPTokenOf = func(context.Context) string { return "" }
	status, _ := internalMCPPost(t, gw.URL+"/mcp/agentfacade", `{}`, internalMCPTestToken)
	if status != http.StatusUnauthorized {
		t.Fatalf("empty internal credential accepted a token: %d, want 401", status)
	}
	if selfCalls.Load() != 0 {
		t.Fatalf("self handler ran with an empty internal credential")
	}
}
