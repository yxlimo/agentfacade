package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/mcp"
)

// TestMcpRoutesArePerServerAndGatewayGated pins the wiring contract: /mcp has
// no aggregate handler, /mcp/{server} sits behind the front-door API KEY, and
// the proxy itself rejects non-POST methods.
func TestMcpRoutesArePerServerAndGatewayGated(t *testing.T) {
	srv := &Server{
		MCP:           mcp.NewProxy(nil, slog.Default(), nil),
		RequireAPIKey: true,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"gw-secret"}
		},
	}
	handler := srv.Handler()

	t.Run("missing gateway key is 401 before routing", func(t *testing.T) {
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/mcp/github", nil))
		if rr.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", rr.Code)
		}
	})

	t.Run("post /mcp has no aggregate entry", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer gw-secret")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, req)
		if rr.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rr.Code)
		}
	})

	t.Run("non-post reaches the proxy and is 405", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/mcp/github", nil)
		req.Header.Set("Authorization", "Bearer gw-secret")
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, req)
		if rr.Code != http.StatusMethodNotAllowed {
			t.Fatalf("status = %d, want 405", rr.Code)
		}
		if got := rr.Header().Get("Allow"); got != http.MethodPost {
			t.Fatalf("Allow = %q, want POST", got)
		}
	})

	t.Run("unknown server is 404 through the proxy", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/mcp/github", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer gw-secret")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, req)
		if rr.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404; body=%s", rr.Code, rr.Body.String())
		}
	})
}
