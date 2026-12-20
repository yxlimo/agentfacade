package testharness_test

// e2e_gateway_api_key_test.go — 网关前门 API KEY 的真二进制端到端：
// 走真实 AdminService Connect HTTP（SetGatewayAPIKey/GetGatewayAPIKey/
// GenerateGatewayAPIKey/SetConfig）配 KEY 与 REQUIRE_API_KEY，再打
// /v1/chat/completions 验证公开模式、401 形状、三种携带方式、改 KEY 轮换、
// 关闭后放行；只打本地 fake upstream，零外网。

import (
	"net/http"
	"regexp"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

func TestE2EGatewayAPIKeyFlow(t *testing.T) {
	up := chatFake(t)
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
		"FACADE_PLUGINS_DIR":      t.TempDir(),
	})
	client := adminClient(t, gw)

	getKey := func() string {
		t.Helper()
		resp, err := client.GetGatewayAPIKey(t.Context(), connect.NewRequest(&adminv1.GetGatewayAPIKeyRequest{}))
		if err != nil {
			t.Fatalf("GetGatewayAPIKey: %v", err)
		}
		return resp.Msg.GetApiKey()
	}
	setKey := func(key string) {
		t.Helper()
		resp, err := client.SetGatewayAPIKey(t.Context(), connect.NewRequest(&adminv1.SetGatewayAPIKeyRequest{ApiKey: key}))
		if err != nil {
			t.Fatalf("SetGatewayAPIKey(%q): %v", key, err)
		}
		if !resp.Msg.GetOk() {
			t.Fatalf("SetGatewayAPIKey(%q) ok = false", key)
		}
	}
	setRequire := func(value string) {
		t.Helper()
		resp, err := client.SetConfig(t.Context(), connect.NewRequest(&adminv1.SetConfigRequest{
			Key: "REQUIRE_API_KEY", Value: value,
		}))
		if err != nil {
			t.Fatalf("SetConfig REQUIRE_API_KEY=%s: %v", value, err)
		}
		if !resp.Msg.GetOk() {
			t.Fatalf("SetConfig REQUIRE_API_KEY=%s ok = false: %s", value, resp.Msg.GetMessage())
		}
	}
	chatReq := func(headers map[string]string) (int, []byte) {
		t.Helper()
		st, _, b := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions",
			map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, headers)
		return st, b
	}

	// 1) 初始没有记录 → 空串；生成候选 oc- + 40hex 且不落库。
	if got := getKey(); got != "" {
		t.Fatalf("initial GetGatewayAPIKey = %q, want empty", got)
	}
	genResp, err := client.GenerateGatewayAPIKey(t.Context(), connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey: %v", err)
	}
	key := genResp.Msg.GetApiKey()
	if !regexp.MustCompile(`^oc-[0-9a-f]{40}$`).MatchString(key) {
		t.Fatalf("GenerateGatewayAPIKey = %q, want oc- + 40 lowercase hex", key)
	}
	if got := getKey(); got != "" {
		t.Fatalf("GenerateGatewayAPIKey wrote stored key %q, want still empty", got)
	}
	setKey(key)
	if got := getKey(); got != key {
		t.Fatalf("GetGatewayAPIKey after set = %q, want %q", got, key)
	}

	// 2) 默认关闭（公开模式）：无 key 200 且假上游收到请求。
	status, body := chatReq(nil)
	if status != 200 {
		t.Fatalf("public mode chat = %d %s, want 200", status, body)
	}
	if len(up.Requests()) != 1 {
		t.Fatalf("public mode upstream requests = %d, want 1", len(up.Requests()))
	}

	// 3) 开启 REQUIRE_API_KEY。
	setRequire("true")

	// 无 key → 401 精确 error 形状，且不转发。
	status, body = chatReq(nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("required mode no key = %d %s, want 401", status, body)
	}
	m := decodeObj(t, body)
	errObj, _ := m["error"].(map[string]any)
	if errObj["type"] != "authentication_error" || errObj["message"] != "invalid api key" {
		t.Fatalf("401 body = %s, want {error:{type:authentication_error,message:invalid api key}}", body)
	}
	if len(up.Requests()) != 1 {
		t.Fatalf("401 forwarded upstream: requests=%d, want 1", len(up.Requests()))
	}

	// 错误 key → 401。
	status, body = chatReq(map[string]string{"Authorization": "Bearer wrong-key"})
	if status != http.StatusUnauthorized {
		t.Fatalf("required mode wrong key = %d %s, want 401", status, body)
	}
	if len(up.Requests()) != 1 {
		t.Fatalf("wrong key forwarded upstream: requests=%d, want 1", len(up.Requests()))
	}

	// 正确 key 三种携带方式都 200 且到达假上游。
	for i, headers := range []map[string]string{
		{"Authorization": "Bearer " + key},
		{"Authorization": key},
		{"x-api-key": key},
	} {
		before := len(up.Requests())
		status, body = chatReq(headers)
		if status != 200 {
			t.Fatalf("case %d valid key headers=%v = %d %s, want 200", i, headers, status, body)
		}
		if len(up.Requests()) != before+1 {
			t.Fatalf("case %d upstream requests = %d, want %d", i, len(up.Requests()), before+1)
		}
	}

	// /health 不要求 key；根 /v1/models 与转发入口同样要求 key。
	st, _, b := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
	if st != 200 {
		t.Fatalf("GET /health with gate on = %d %s, want 200", st, b)
	}
	st, _, b = doJSON(t, http.MethodGet, gw.Base+"/v1/models", nil, nil)
	if st != http.StatusUnauthorized {
		t.Fatalf("GET /v1/models with gate on no key = %d %s, want 401", st, b)
	}
	st, _, b = doJSON(t, http.MethodGet, gw.Base+"/v1/models", nil, map[string]string{"Authorization": "Bearer " + key})
	if st != 200 {
		t.Fatalf("GET /v1/models with gate on valid key = %d %s, want 200", st, b)
	}

	// 4) 改 key：旧 key 401，新 key 200。
	newKey := "oc-" + strings.Repeat("b", 40)
	setKey(newKey)
	if got := getKey(); got != newKey {
		t.Fatalf("GetGatewayAPIKey after rotation = %q, want %q", got, newKey)
	}
	status, _ = chatReq(map[string]string{"Authorization": "Bearer " + key})
	if status != http.StatusUnauthorized {
		t.Fatalf("old key after rotation = %d, want 401", status)
	}
	before := len(up.Requests())
	status, body = chatReq(map[string]string{"Authorization": "Bearer " + newKey})
	if status != 200 {
		t.Fatalf("new key after rotation = %d %s, want 200", status, body)
	}
	if len(up.Requests()) != before+1 {
		t.Fatalf("new key did not reach upstream: requests=%d, want %d", len(up.Requests()), before+1)
	}

	// 5) 生成候选不影响已存 key。
	gen2, err := client.GenerateGatewayAPIKey(t.Context(), connect.NewRequest(&adminv1.GenerateGatewayAPIKeyRequest{}))
	if err != nil {
		t.Fatalf("GenerateGatewayAPIKey second: %v", err)
	}
	if !regexp.MustCompile(`^oc-[0-9a-f]{40}$`).MatchString(gen2.Msg.GetApiKey()) {
		t.Fatalf("second generated key = %q, want oc- + 40 lowercase hex", gen2.Msg.GetApiKey())
	}
	if got := getKey(); got != newKey {
		t.Fatalf("GenerateGatewayAPIKey changed stored key to %q, want %q", got, newKey)
	}

	// 6) 关闭 REQUIRE_API_KEY 后无 key 200。
	setRequire("false")
	status, body = chatReq(nil)
	if status != 200 {
		t.Fatalf("after disabling gate no key = %d %s, want 200", status, body)
	}
}
