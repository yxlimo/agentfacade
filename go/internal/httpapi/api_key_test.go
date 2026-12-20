package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
)

func TestExtractGatewayToken(t *testing.T) {
	cases := []struct {
		name string
		auth string
		xKey string
		want string
	}{
		{"bearer authorization", "Bearer sk-abc", "", "sk-abc"},
		{"raw authorization", "sk-raw", "", "sk-raw"},
		{"x-api-key fallback", "", "sk-x", "sk-x"},
		{"authorization wins over x-api-key", "sk-auth", "sk-x", "sk-auth"},
		{"empty bearer authorization does not fall back", "Bearer ", "sk-x", ""},
		{"bearer inside x-api-key stripped", "", "Bearer sk-xb", "sk-xb"},
		{"lowercase bearer not stripped", "bearer sk-low", "", "bearer sk-low"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			if tc.auth != "" {
				h.Set("Authorization", tc.auth)
			}
			if tc.xKey != "" {
				h.Set("x-api-key", tc.xKey)
			}
			if got := extractGatewayToken(h); got != tc.want {
				t.Fatalf("extractGatewayToken(%q, %q) = %q, want %q", tc.auth, tc.xKey, got, tc.want)
			}
		})
	}
}

func TestGatewayTokenValid(t *testing.T) {
	keys := []string{"key-one", "key-two"}
	if !gatewayTokenValid("key-one", keys) {
		t.Fatal("gatewayTokenValid rejected matching first key")
	}
	if !gatewayTokenValid("key-two", keys) {
		t.Fatal("gatewayTokenValid rejected matching second key")
	}
	if gatewayTokenValid("key-three", keys) {
		t.Fatal("gatewayTokenValid accepted wrong key")
	}
	if gatewayTokenValid("", keys) {
		t.Fatal("gatewayTokenValid accepted empty token")
	}
	if gatewayTokenValid("key-one", nil) {
		t.Fatal("gatewayTokenValid accepted token with no configured keys")
	}
	if gatewayTokenValid("", []string{""}) {
		t.Fatal("gatewayTokenValid accepted empty token against empty key")
	}
}

type apiKeyTestUpstream struct {
	hits atomic.Int64
}

func (u *apiKeyTestUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	u.hits.Add(1)
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"id":"chatcmpl-1","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`)
}

func newAPIKeyTestServer(t *testing.T) (*Server, *apiKeyTestUpstream, *httptest.Server) {
	t.Helper()
	up := &apiKeyTestUpstream{}
	upSrv := httptest.NewServer(up)
	t.Cleanup(upSrv.Close)
	srv := &Server{
		Upstream: pipeline.Upstream{Base: upSrv.URL, Dialect: dialect.DialectChat},
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return srv, up, gw
}

func postChat(t *testing.T, url string, body string, headers map[string]string) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

const apiKeyChatBody = `{"model":"m","messages":[{"role":"user","content":"hi"}]}`

func TestGatewayAPIKeyGateBehavior(t *testing.T) {
	srv, up, gw := newAPIKeyTestServer(t)
	required := false
	keys := []string{"key-current"}
	srv.RequireAPIKeyOf = func(context.Context) bool { return required }
	srv.GatewayAPIKeysOf = func(context.Context) []string { return keys }

	// Public mode (default false): no key passes and reaches upstream.
	if status, body := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, nil); status != 200 {
		t.Fatalf("public mode no key = %d %s, want 200", status, body)
	}
	if up.hits.Load() != 1 {
		t.Fatalf("public mode upstream hits = %d, want 1", up.hits.Load())
	}

	required = true

	// Missing/wrong key: 401 with the TS authentication_error shape, no upstream.
	for _, headers := range []map[string]string{
		nil,
		{"Authorization": "Bearer wrong-key"},
		{"Authorization": "wrong-key"},
		{"x-api-key": "wrong-key"},
	} {
		status, body := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, headers)
		if status != http.StatusUnauthorized {
			t.Fatalf("wrong/missing key headers=%v = %d %s, want 401", headers, status, body)
		}
		var got map[string]any
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatalf("401 body not JSON: %v (%s)", err, body)
		}
		errObj, _ := got["error"].(map[string]any)
		if errObj["type"] != "authentication_error" || errObj["message"] != "invalid api key" {
			t.Fatalf("401 body = %s, want error{type:authentication_error,message:invalid api key}", body)
		}
	}
	if up.hits.Load() != 1 {
		t.Fatalf("rejected requests reached upstream: hits=%d, want 1", up.hits.Load())
	}

	// Accepted forms all reach the upstream.
	for _, headers := range []map[string]string{
		{"Authorization": "Bearer key-current"},
		{"Authorization": "key-current"},
		{"x-api-key": "key-current"},
	} {
		before := up.hits.Load()
		status, body := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, headers)
		if status != 200 {
			t.Fatalf("valid key headers=%v = %d %s, want 200", headers, status, body)
		}
		if up.hits.Load() != before+1 {
			t.Fatalf("valid key headers=%v upstream hits = %d, want %d", headers, up.hits.Load(), before+1)
		}
	}

	// Live key rotation: next request sees the new key set.
	keys = []string{"key-rotated"}
	if status, _ := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, map[string]string{"Authorization": "Bearer key-current"}); status != 401 {
		t.Fatalf("old key after rotation = %d, want 401", status)
	}
	if status, _ := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, map[string]string{"Authorization": "Bearer key-rotated"}); status != 200 {
		t.Fatalf("new key after rotation = %d, want 200", status)
	}

	// Switch back off: no key passes again.
	required = false
	if status, body := postChat(t, gw.URL+"/v1/chat/completions", apiKeyChatBody, nil); status != 200 {
		t.Fatalf("public mode after disabling = %d %s, want 200", status, body)
	}
}

func TestGatewayAPIKeyGateCoversForwardEntries(t *testing.T) {
	srv, up, gw := newAPIKeyTestServer(t)
	srv.RequireAPIKeyOf = func(context.Context) bool { return true }
	srv.GatewayAPIKeysOf = func(context.Context) []string { return []string{"key-current"} }

	entries := []string{
		"/v1/chat/completions",
		"/v1/responses",
		"/openai/v1/chat/completions",
		"/openai/v1/responses",
		"/anthropic/v1/messages",
		"/google/v1beta/models/m:generateContent",
		"/google/v1beta/models/m:streamGenerateContent",
	}
	for _, path := range entries {
		status, body := postChat(t, gw.URL+path, apiKeyChatBody, nil)
		if status != http.StatusUnauthorized {
			t.Fatalf("POST %s with no key = %d %s, want 401", path, status, body)
		}
		if !strings.Contains(string(body), `"invalid api key"`) {
			t.Fatalf("POST %s 401 body = %s, want invalid api key", path, body)
		}
	}
	if up.hits.Load() != 0 {
		t.Fatalf("gated entries reached upstream: hits=%d, want 0", up.hits.Load())
	}

	// /health stays open, while root /v1/models shares the gateway key gate
	// (and its 401 error shape) with forward entries and /mcp/{server}.
	resp, err := http.Get(gw.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health with gate on = %d, want 200", resp.StatusCode)
	}
	resp, err = http.Get(gw.URL + "/v1/models")
	if err != nil {
		t.Fatalf("GET /v1/models no key: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(body), `"invalid api key"`) {
		t.Fatalf("GET /v1/models with gate on = %d %s, want 401 invalid api key", resp.StatusCode, body)
	}
	req, err := http.NewRequest(http.MethodGet, gw.URL+"/v1/models", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer key-current")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/models with key: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models with key = %d, want 200", resp.StatusCode)
	}
}

type trackingBody struct {
	read atomic.Bool
}

func (b *trackingBody) Read(p []byte) (int, error) {
	b.read.Store(true)
	return 0, io.EOF
}
func (b *trackingBody) Close() error { return nil }

func TestGatewayAPIKeyRejectsBeforeReadingBody(t *testing.T) {
	t.Parallel()
	srv, up, _ := newAPIKeyTestServer(t)
	srv.RequireAPIKeyOf = func(context.Context) bool { return true }
	srv.GatewayAPIKeysOf = func(context.Context) []string { return []string{"key-current"} }

	body := &trackingBody{}
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", body)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (body %s)", rec.Code, rec.Body.String())
	}
	if body.read.Load() {
		t.Fatal("401 path read the request body before rejecting")
	}
	if up.hits.Load() != 0 {
		t.Fatalf("401 path forwarded upstream: hits=%d", up.hits.Load())
	}
}
