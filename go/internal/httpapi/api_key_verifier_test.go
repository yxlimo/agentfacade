// Tests pinning the front-door gateway verifier branch: the hash verifier
// wins over the legacy plaintext list when wired, an absent verifier
// falls back to that list, and neither path ever accepts an empty token
package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestExternalGatewayTokenValidBranches covers allow, deny, fallback, and
// nil shapes of externalGatewayTokenValid directly, because the middleware
// below only observes the final status and could not prove which source
// answered
func TestExternalGatewayTokenValidBranches(t *testing.T) {
	ctx := context.Background()

	t.Run("verifier allows its token", func(t *testing.T) {
		s := &Server{GatewayAPIKeyVerifierOf: func(_ context.Context, token string) bool {
			return token == "tok-good"
		}}
		if !s.externalGatewayTokenValid(ctx, "tok-good") {
			t.Fatal("verifier-accepted token rejected")
		}
		if s.externalGatewayTokenValid(ctx, "tok-bad") {
			t.Fatal("verifier-rejected token accepted")
		}
	})
	t.Run("verifier shadows legacy list", func(t *testing.T) {
		legacyCalls := 0
		s := &Server{
			GatewayAPIKeyVerifierOf: func(context.Context, string) bool { return false },
			GatewayAPIKeysOf: func(context.Context) []string {
				legacyCalls++
				return []string{"legacy-good"}
			},
		}
		if s.externalGatewayTokenValid(ctx, "legacy-good") {
			t.Fatal("legacy list token accepted while a verifier is wired, want verifier precedence")
		}
		if legacyCalls != 0 {
			t.Fatalf("legacy list consulted %d times while verifier wired, want 0", legacyCalls)
		}
	})
	t.Run("legacy list fallback without verifier", func(t *testing.T) {
		s := &Server{GatewayAPIKeysOf: func(context.Context) []string { return []string{"legacy-good"} }}
		if !s.externalGatewayTokenValid(ctx, "legacy-good") {
			t.Fatal("legacy fallback token rejected")
		}
		if s.externalGatewayTokenValid(ctx, "legacy-bad") {
			t.Fatal("unknown token accepted through legacy fallback")
		}
	})
	t.Run("nil verifier and nil list deny", func(t *testing.T) {
		s := &Server{}
		if s.externalGatewayTokenValid(ctx, "anything") {
			t.Fatal("token accepted with no verifier and no legacy list")
		}
	})
	t.Run("empty token never reaches verifier", func(t *testing.T) {
		verifierCalls := 0
		s := &Server{GatewayAPIKeyVerifierOf: func(context.Context, string) bool {
			verifierCalls++
			return true
		}}
		if s.externalGatewayTokenValid(ctx, "") {
			t.Fatal("empty token accepted")
		}
		if verifierCalls != 0 {
			t.Fatalf("verifier consulted %d times for an empty token, want 0", verifierCalls)
		}
	})
}

// TestRequireGatewayAPIKeyVerifierGate drives the real middleware so the
// branch outcomes surface as HTTP statuses on the protected route, not
// just as a helper return value
func TestRequireGatewayAPIKeyVerifierGate(t *testing.T) {
	cases := []struct {
		name       string
		server     *Server
		token      string
		wantStatus int
	}{
		{
			name: "verifier allow reaches next",
			server: &Server{
				RequireAPIKey:           true,
				GatewayAPIKeyVerifierOf: func(_ context.Context, token string) bool { return token == "tok-good" },
			},
			token:      "tok-good",
			wantStatus: http.StatusOK,
		},
		{
			name: "verifier deny answers 401",
			server: &Server{
				RequireAPIKey:           true,
				GatewayAPIKeyVerifierOf: func(_ context.Context, token string) bool { return token == "tok-good" },
			},
			token:      "tok-bad",
			wantStatus: http.StatusUnauthorized,
		},
		{
			name: "verifier deny shadows legacy allow",
			server: &Server{
				RequireAPIKey:           true,
				GatewayAPIKeyVerifierOf: func(context.Context, string) bool { return false },
				GatewayAPIKeysOf:        func(context.Context) []string { return []string{"legacy-good"} },
			},
			token:      "legacy-good",
			wantStatus: http.StatusUnauthorized,
		},
		{
			name: "legacy fallback allow without verifier",
			server: &Server{
				RequireAPIKey:    true,
				GatewayAPIKeysOf: func(context.Context) []string { return []string{"legacy-good"} },
			},
			token:      "legacy-good",
			wantStatus: http.StatusOK,
		},
		{
			name:       "no verifier and no list denies",
			server:     &Server{RequireAPIKey: true},
			token:      "anything",
			wantStatus: http.StatusUnauthorized,
		},
		{
			name: "missing token denies even with allowing verifier",
			server: &Server{
				RequireAPIKey:           true,
				GatewayAPIKeyVerifierOf: func(context.Context, string) bool { return true },
			},
			token:      "",
			wantStatus: http.StatusUnauthorized,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nextCalled := false
			handler := tc.server.requireGatewayAPIKey(func(w http.ResponseWriter, _ *http.Request) {
				nextCalled = true
				w.WriteHeader(http.StatusOK)
			})
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{}`))
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+tc.token)
			}
			rec := httptest.NewRecorder()
			handler(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			if tc.wantStatus == http.StatusOK && !nextCalled {
				t.Fatal("next handler not reached on allow")
			}
			if tc.wantStatus == http.StatusUnauthorized && nextCalled {
				t.Fatal("next handler reached on deny")
			}
		})
	}
}
