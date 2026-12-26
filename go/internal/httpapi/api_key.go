package httpapi

// api_key.go — 前门 API KEY 校验（TS lib/system/api-keys.ts + app.ts 的
// requireKey/parseBody 分界）：token 取法、常量时间比较、401 形状。
// token 提取与 key 来源都走 Server 注入，httpapi 自己不读 store/env。

import (
	"crypto/subtle"
	"net/http"
	"strings"
)

// extractGatewayToken mirrors TS extractToken: Authorization wins; a
// non-empty Authorization not starting with "Bearer " stays raw; only an
// empty Authorization falls back to x-api-key; the chosen value has one
// leading "Bearer " stripped.
func extractGatewayToken(h http.Header) string {
	hdr := h.Get("Authorization")
	if hdr == "" {
		hdr = h.Get("x-api-key")
	}
	if strings.HasPrefix(hdr, "Bearer ") {
		return hdr[len("Bearer "):]
	}
	return hdr
}

// gatewayTokenValid constant-time compares token against every configured
// key (no early exit). Empty tokens/keys never match.
func gatewayTokenValid(token string, keys []string) bool {
	if token == "" {
		return false
	}
	ok := false
	for _, k := range keys {
		if k == "" {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(token), []byte(k)) == 1 {
			ok = true
		}
	}
	return ok
}

// requireGatewayAPIKey gates one POST forward entry. When REQUIRE_API_KEY is
// off (public mode) the request passes untouched. When on, the token must
// match a stored key; otherwise 401 JSON is written before the body is read
// or anything is forwarded.
func (s *Server) requireGatewayAPIKey(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.requireAPIKey(r.Context()) {
			token := extractGatewayToken(r.Header)
			valid := false
			if s.GatewayAPIKeyVerifierOf != nil {
				// The verifier compares against the stored hash inside
				// the store, so the plaintext credential never has to
				// be materialized here just to be compared
				valid = s.GatewayAPIKeyVerifierOf(r.Context(), token)
			} else {
				var keys []string
				if s.GatewayAPIKeysOf != nil {
					keys = s.GatewayAPIKeysOf(r.Context())
				}
				valid = gatewayTokenValid(token, keys)
			}
			if !valid {
				writeErr(w, http.StatusUnauthorized, "authentication_error", "invalid api key")
				return
			}
		}
		next(w, r)
	}
}
