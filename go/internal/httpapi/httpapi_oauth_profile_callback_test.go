package httpapi

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/mcp"
)

// TestProfileCallbackPathGate pins the temporary /callback route: a GET
// reaches the shared OAuth callback handler only while a pending
// non-default profile login owns the path, and the path is an ordinary
// 404 at every other time (including non-GET methods).
func TestProfileCallbackPathGate(t *testing.T) {
	active := false
	srv := &Server{
		MCPOAuthActiveCallbackPath: func(path string) bool {
			return active && path == "/callback"
		},
		MCPOAuthCallback: func(_ context.Context, cb mcp.OAuthCallback) (int, string) {
			return http.StatusOK, "callback-ok:" + cb.State
		},
	}
	handler := srv.Handler()

	do := func(method, target string) (int, string) {
		t.Helper()
		req := httptest.NewRequest(method, target, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		body, _ := io.ReadAll(rec.Result().Body)
		return rec.Code, string(body)
	}

	if code, _ := do(http.MethodGet, "/callback?state=s1"); code != http.StatusNotFound {
		t.Fatalf("inactive GET /callback = %d, want the ordinary 404", code)
	}

	active = true
	code, body := do(http.MethodGet, "/callback?state=s1")
	if code != http.StatusOK || !strings.Contains(body, "callback-ok:s1") {
		t.Fatalf("active GET /callback = %d %q, want the shared callback handler", code, body)
	}
	if code, _ := do(http.MethodPost, "/callback?state=s1"); code == http.StatusOK {
		t.Fatal("POST /callback reached the callback handler while active")
	}
	if code, _ := do(http.MethodGet, "/other-path"); code == http.StatusOK {
		t.Fatal("unrelated path reached the callback handler while active")
	}

	active = false
	if code, _ := do(http.MethodGet, "/callback?state=s1"); code != http.StatusNotFound {
		t.Fatalf("GET /callback after retirement = %d, want the ordinary 404", code)
	}
}
