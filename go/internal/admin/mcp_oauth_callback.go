package admin

// mcp_oauth_callback.go is the host side of the generic MCP OAuth callback
// route (design §5.3 step 5). The route itself lives in httpapi and holds no
// login knowledge: it hands the authorization response to this handler, which
// is the only place that may read the pending login cache.
//
// Two rules drive the shape:
//   - a callback is accepted only for a pending, unexpired login whose state
//     matches, so a stray or replayed browser hit can never attach a grant to
//     somebody else's account
//   - the query values are copied field by field into the session; the raw
//     query is never stored, echoed or logged (it carries the authorization
//     code and possibly an error description)

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/mcp"
)

// callbackFieldKeys are the only query values carried into the login session.
const (
	callbackKeyState       = "state"
	callbackKeyCode        = "code"
	callbackKeyError       = "error"
	callbackKeyDescription = "error_description"
	callbackKeyIssuer      = "iss"
)

// HandleMCPOAuthCallback matches one authorization callback against the
// pending login sessions and stores it for the plugin's next poll. It answers
// an HTTP status and a reply string; neither mentions any query value.
func (s *service) HandleMCPOAuthCallback(ctx context.Context, cb mcp.OAuthCallback) (int, string) {
	st := s.loginStoreOf()
	if st == nil {
		return http.StatusServiceUnavailable, "授权回调暂时不可用。"
	}
	state := strings.TrimSpace(cb.State)
	if state == "" {
		// A callback without state cannot be tied to any login window.
		return http.StatusBadRequest, "授权回调缺少 state，已忽略。"
	}
	sess, err := s.pendingLoginForState(ctx, st, state)
	if err != nil {
		return http.StatusInternalServerError, "授权回调处理失败。"
	}
	if sess == nil {
		// Unknown, finished or expired state: the same generic answer, so a
		// probe cannot tell which of those it hit.
		return http.StatusBadRequest, "没有匹配的登录窗口，授权结果已忽略。"
	}
	if callback, _ := sess.Poll["callback"].(map[string]any); len(callback) > 0 {
		// A second callback for the same window would let a replay overwrite
		// the grant the user actually approved.
		return http.StatusConflict, "这个登录窗口已经收到过授权回调。"
	}
	callback := map[string]any{}
	for key, value := range map[string]string{
		callbackKeyState:       state,
		callbackKeyCode:        cb.Code,
		callbackKeyError:       cb.Error,
		callbackKeyDescription: cb.ErrorDescription,
		callbackKeyIssuer:      cb.Iss,
	} {
		if strings.TrimSpace(value) != "" {
			callback[key] = value
		}
	}
	sess.Poll["callback"] = callback
	if err := saveLogin(ctx, st, sess); err != nil {
		return http.StatusInternalServerError, "授权回调处理失败。"
	}
	return http.StatusOK, "已收到授权结果，请回到面板继续。"
}

// pendingLoginForState finds the newest pending, unexpired login window whose
// poll state equals state. Nil means no candidate.
func (s *service) pendingLoginForState(ctx context.Context, st loginStore, state string) (*storedLogin, error) {
	rows, err := st.ListCacheByPrefix(ctx, loginCachePrefix)
	if err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	var best *storedLogin
	var bestAt time.Time
	for _, row := range rows {
		var sess storedLogin
		if err := json.Unmarshal([]byte(row.Data), &sess); err != nil {
			continue
		}
		if sess.Status != "pending" {
			continue
		}
		if sess.ExpiresAt > 0 && now > sess.ExpiresAt {
			// The window is over: the panel already shows it as expired, so
			// a late browser redirect must not revive it.
			continue
		}
		if polled, _ := sess.Poll["state"].(string); polled == "" || polled != state {
			continue
		}
		if best == nil || row.At.After(bestAt) {
			best = &sess
			bestAt = row.At
		}
	}
	return best, nil
}
