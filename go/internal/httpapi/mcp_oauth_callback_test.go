package httpapi

// mcp_oauth_callback_test.go pins the public browser return leg of an MCP OAuth
// login (design §5.3 step 5) at the routing level: it is reachable without the
// gateway API key, it hands over only the whitelisted query fields, and neither
// the request log nor the reply body carries the authorization code.

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/mcp"
)

const (
	callbackCode  = "SYNTH-AUTH-CODE"        // privacy:allow
	callbackState = "SYNTH-STATE"            // privacy:allow
	callbackIss   = "https://as.example"     // privacy:allow
	callbackExtra = "SYNTH-EXTRA-PARAM"      // privacy:allow
)

type callbackCapture struct {
	calls []mcp.OAuthCallback
	code  int
	body  string
}

func (c *callbackCapture) handler(_ context.Context, cb mcp.OAuthCallback) (int, string) {
	c.calls = append(c.calls, cb)
	if c.code == 0 {
		return http.StatusOK, "已收到授权结果，请回到面板继续。"
	}
	return c.code, c.body
}

func newCallbackGateway(t *testing.T, capture *callbackCapture, logs *bytes.Buffer) *httptest.Server {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	s := &Server{
		MCPOAuthCallback: capture.handler,
		Logger:           logger,
		// The gateway key gate is the interesting part: the callback must work
		// while every /mcp/{server} call needs the key.
		RequireAPIKey: true,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"SYNTH-GATEWAY-KEY"} // privacy:allow
		},
	}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func TestMCPOAuthCallbackRouteIsPublicAndCopiesWhitelistedFields(t *testing.T) {
	var logs bytes.Buffer
	capture := &callbackCapture{}
	gw := newCallbackGateway(t, capture, &logs)

	url := gw.URL + "/mcp/oauth/callback?state=" + callbackState + "&code=" + callbackCode +
		"&iss=" + callbackIss + "&redirect_uri=" + callbackExtra + "&code_verifier=" + callbackExtra
	status, headers, body := doReq(t, http.MethodGet, url, "", nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200 without a gateway key (body=%s)", status, body)
	}
	if got := headers.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if len(capture.calls) != 1 {
		t.Fatalf("handler calls = %d, want 1", len(capture.calls))
	}
	cb := capture.calls[0]
	if cb.State != callbackState || cb.Code != callbackCode || cb.Iss != callbackIss {
		t.Fatalf("callback = %+v, want state/code/iss from the query", cb)
	}
	// Non-whitelisted query values must not reach the handler at all.
	if cb.Error != "" || cb.ErrorDescription != "" {
		t.Fatalf("callback carried non-query fields: %+v", cb)
	}
	// The reply and the log line never echo the authorization code.
	if strings.Contains(string(body), callbackCode) {
		t.Fatalf("reply body echoed the code: %s", body)
	}
	if strings.Contains(logs.String(), callbackCode) || strings.Contains(logs.String(), "code_verifier") {
		t.Fatalf("request log leaked query values: %s", logs.String())
	}
	if !strings.Contains(logs.String(), "/mcp/oauth/callback") {
		t.Fatalf("request log missing the callback path: %s", logs.String())
	}
}

func TestMCPOAuthCallbackRoutePropagatesHandlerStatus(t *testing.T) {
	var logs bytes.Buffer
	capture := &callbackCapture{code: http.StatusConflict, body: "这个登录窗口已经收到过授权回调。"}
	gw := newCallbackGateway(t, capture, &logs)

	status, headers, body := doReq(t, http.MethodGet, gw.URL+"/mcp/oauth/callback?state="+callbackState, "", nil)
	if status != http.StatusConflict {
		t.Fatalf("status = %d, want 409", status)
	}
	if got := headers.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	if string(body) != "这个登录窗口已经收到过授权回调。" {
		t.Fatalf("body = %q, want the handler's sentence", body)
	}
}

func TestMCPOAuthCallbackRouteRefusesMethodsAndMissingHandler(t *testing.T) {
	var logs bytes.Buffer
	capture := &callbackCapture{}
	gw := newCallbackGateway(t, capture, &logs)
	if status, _, _ := doReq(t, http.MethodPost, gw.URL+"/mcp/oauth/callback", "{}", nil); status == http.StatusOK {
		t.Fatal("POST on the callback route must not be accepted")
	}

	bare := &Server{}
	bareGW := httptest.NewServer(bare.Handler())
	t.Cleanup(bareGW.Close)
	status, _, _ := doReq(t, http.MethodGet, bareGW.URL+"/mcp/oauth/callback?state=x", "", nil)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("unwired callback status = %d, want 503", status)
	}
}
