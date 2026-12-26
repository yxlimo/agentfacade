package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/mcp"
)

// TestSelfMCPRouteIsGatewayGatedAndPrecedesProxy pins the wiring contract:
// /mcp/agentfacade sits behind the gateway API KEY gate like every other
// MCP entry, and the built-in handler wins over the per-server proxy even
// when a proxy is configured.
func TestSelfMCPRouteIsGatewayGatedAndPrecedesProxy(t *testing.T) {
	calls := 0
	self := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("self-mcp"))
	})
	srv := &Server{
		MCP:           mcp.NewProxy(nil, nil, nil),
		SelfMCP:       self,
		RequireAPIKey: true,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"gw-secret"}
		},
	}
	handler := srv.Handler()

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/mcp/agentfacade", strings.NewReader(`{}`)))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("missing key status = %d, want 401", rr.Code)
	}
	if calls != 0 {
		t.Fatalf("self handler ran %d times without a key, want 0", calls)
	}

	req := httptest.NewRequest(http.MethodPost, "/mcp/agentfacade", strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer gw-secret")
	rr = httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || rr.Body.String() != "self-mcp" {
		t.Fatalf("with key = %d %q, want the built-in handler answer", rr.Code, rr.Body.String())
	}
	if calls != 1 {
		t.Fatalf("self handler calls = %d, want 1", calls)
	}
}
