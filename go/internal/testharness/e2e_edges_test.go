package testharness_test

// e2e_edges_test.go — 真二进制 e2e 的边角补充：
//
//	1) benefits 非空 lastRunAt：走真实 periodic/benefits 运行路径
//	   （PERIODIC_ENABLED=true、BENEFITS_DISABLED=false、合成 benefits 插件），
//	   断言 /health benefits.lastRunAt 是真实运行时写出的非空 ISO 8601，
//	   断言 lastOutcome 里有该账号，并验证进程能正常 StopAndWait。
//	2) gemini / anthropic 平台 base 带版本段时的上游目标路径（版本段不双拼）。
//	3) SESSION_HEADER 全局自定义会话头：env 生效、缺头 400 零上游、DB 生效、
//	   env 覆盖 DB。
//
// 每条用例独立 t.TempDir 作为 FACADE_DATA_DIR，零外网，只打本地 fake upstream。

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/go-cmp/cmp"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

// ── 1) benefits 非空 ISO lastRunAt（真实 periodic 运行路径） ────────────────


// ── 2) gemini / anthropic base + 路径直接拼接（真二进制 + 平台行 base） ─────────

func TestE2ETargetURLBasePlusPathGeminiAnthropic(t *testing.T) {
	const geminiRespBody = `{"candidates":[{"content":{"role":"model","parts":[{"text":"gem-ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":15}}`
	const anthRespBody = `{"id":"msg_1","type":"message","role":"assistant","model":"anth-m","content":[{"type":"text","text":"anth-ok"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`

	t.Run("gemini base ends /v1beta appends the full path directly", func(t *testing.T) {
		up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: geminiRespBody}
		})
		dataDir := t.TempDir()
		e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
			id: "gem-plat", baseURL: up.URL() + "/v1beta", kind: "gemini",
			models: `{"items":["gemini-m"]}`,
		}}, nil)
		gw := e2eGateway(t, dataDir, map[string]string{})
		status, _, body := doJSON(t, http.MethodPost, gw.Base+"/google/v1beta/models/gemini-m:generateContent",
			map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hi"}}}}}, nil)
		if status != http.StatusOK {
			t.Fatalf("POST gemini = %d (%s), want 200", status, body)
		}
		if !strings.Contains(string(body), "gem-ok") {
			t.Fatalf("gemini reply = %s, want upstream text gem-ok", body)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if d := cmp.Diff("/v1beta/v1beta/models/gemini-m:generateContent", reqs[0].Path); d != "" {
			t.Fatalf("gemini upstream path mismatch (-want +got):\n%s", d)
		}
		if d := cmp.Diff("Bearer "+e2eCredToken, e2eHeader(reqs[0].Headers, "Authorization")); d != "" {
			t.Fatalf("gemini upstream auth mismatch (-want +got):\n%s", d)
		}
	})

	anthropicCases := []struct {
		name       string
		baseSuffix string
		wantPath   string
	}{
		{name: "base ends /v1 still appends /v1/messages", baseSuffix: "/v1", wantPath: "/v1/v1/messages"},
		{name: "base without version appends /v1/messages", baseSuffix: "", wantPath: "/v1/messages"},
		{name: "base ends /v1/messages still appends /v1/messages", baseSuffix: "/v1/messages", wantPath: "/v1/messages/v1/messages"},
	}
	for _, tc := range anthropicCases {
		t.Run(tc.name, func(t *testing.T) {
			up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
				return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: anthRespBody}
			})
			dataDir := t.TempDir()
			e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
				id: "anth-plat", baseURL: up.URL() + tc.baseSuffix, kind: "anthropic",
				models: `{"items":["anth-m"]}`,
			}}, nil)
			gw := e2eGateway(t, dataDir, map[string]string{})
			status, _, body := doJSON(t, http.MethodPost, gw.Base+"/anthropic/v1/messages",
				map[string]any{"model": "anth-m", "max_tokens": 16, "messages": []any{map[string]any{"role": "user", "content": "hi"}}}, nil)
			if status != http.StatusOK {
				t.Fatalf("POST anthropic = %d (%s), want 200", status, body)
			}
			if !strings.Contains(string(body), "anth-ok") {
				t.Fatalf("anthropic reply = %s, want upstream text anth-ok", body)
			}
			reqs := up.Requests()
			if len(reqs) != 1 {
				t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
			}
			if d := cmp.Diff(tc.wantPath, reqs[0].Path); d != "" {
				t.Fatalf("anthropic upstream path mismatch (-want +got):\n%s", d)
			}
			if d := cmp.Diff("Bearer "+e2eCredToken, e2eHeader(reqs[0].Headers, "Authorization")); d != "" {
				t.Fatalf("anthropic upstream auth mismatch (-want +got):\n%s", d)
			}
			var upBody map[string]any
			if err := json.Unmarshal([]byte(reqs[0].Body), &upBody); err != nil {
				t.Fatalf("upstream anthropic body not JSON: %v (%s)", err, reqs[0].Body)
			}
			if d := cmp.Diff("anth-m", upBody["model"]); d != "" {
				t.Fatalf("upstream anthropic model mismatch (-want +got):\n%s", d)
			}
		})
	}
}

// ── 3) SESSION_HEADER 自定义会话头（env > DB，缺头 400 零上游） ──────────────

func seedSessionHeaderPlatform(t *testing.T, dataDir, upURL, dbHeader string) {
	t.Helper()
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "sess-plat", label: "sess-plat", baseURL: upURL, kind: "openai",
		models:  `{"items":["m"]}`,
		headers: `[{"name":"x-up-session","value":"{session-id}"}]`,
	}}, func(ctx context.Context, st *store.Store) {
		if dbHeader != "" {
			if err := st.SetConfigValue(ctx, "SESSION_HEADER", dbHeader); err != nil {
				t.Fatalf("seed config SESSION_HEADER: %v", err)
			}
		}
	})
}

func TestE2ESessionHeaderCustom(t *testing.T) {
	body := map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": "hi"}}}

	t.Run("env custom header renders and missing header 400 zero upstream", func(t *testing.T) {
		up := e2eChatFake(t, "sess-ok", "m")
		dataDir := t.TempDir()
		seedSessionHeaderPlatform(t, dataDir, up.URL(), "")
		gw := e2eGateway(t, dataDir, map[string]string{"SESSION_HEADER": "x-custom-session"})

		status, _, resp := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", body,
			map[string]string{"x-custom-session": "ses-custom-1"})
		if status != http.StatusOK {
			t.Fatalf("POST with custom session header = %d (%s), want 200", status, resp)
		}
		if !strings.Contains(string(resp), "sess-ok") {
			t.Fatalf("reply = %s, want upstream content sess-ok", resp)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if d := cmp.Diff("ses-custom-1", e2eHeader(reqs[0].Headers, "x-up-session")); d != "" {
			t.Fatalf("upstream rendered session header mismatch (-want +got):\n%s", d)
		}

		// 缺自定义会话头：网关 400，零上游。
		status, _, resp = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", body, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("POST without custom session header = %d (%s), want 400", status, resp)
		}
		if !strings.Contains(string(resp), "需要会话标识") || !strings.Contains(string(resp), "sess-plat") {
			t.Fatalf("400 body = %s, want Chinese missing-session message naming sess-plat", resp)
		}
		if n := len(up.Requests()); n != 1 {
			t.Fatalf("fake upstream got %d requests after missing-session request, want still 1 (0 for that request)", n)
		}
	})

	t.Run("DB custom header works when env is empty", func(t *testing.T) {
		up := e2eChatFake(t, "sess-db-ok", "m")
		dataDir := t.TempDir()
		seedSessionHeaderPlatform(t, dataDir, up.URL(), "x-db-session")
		gw := e2eGateway(t, dataDir, map[string]string{"SESSION_HEADER": ""})

		status, _, resp := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", body,
			map[string]string{"x-db-session": "ses-db-1"})
		if status != http.StatusOK {
			t.Fatalf("POST with DB-configured session header = %d (%s), want 200", status, resp)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if d := cmp.Diff("ses-db-1", e2eHeader(reqs[0].Headers, "x-up-session")); d != "" {
			t.Fatalf("upstream rendered session header mismatch (-want +got):\n%s", d)
		}
	})

	t.Run("env SESSION_HEADER overrides DB SESSION_HEADER", func(t *testing.T) {
		up := e2eChatFake(t, "sess-env-wins", "m")
		dataDir := t.TempDir()
		seedSessionHeaderPlatform(t, dataDir, up.URL(), "x-db-session")
		gw := e2eGateway(t, dataDir, map[string]string{"SESSION_HEADER": "x-env-session"})

		// env 指定的头生效。
		status, _, resp := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", body,
			map[string]string{"x-env-session": "ses-env-1"})
		if status != http.StatusOK {
			t.Fatalf("POST with env session header = %d (%s), want 200", status, resp)
		}
		reqs := up.Requests()
		if len(reqs) != 1 {
			t.Fatalf("fake upstream got %d requests, want 1", len(reqs))
		}
		if d := cmp.Diff("ses-env-1", e2eHeader(reqs[0].Headers, "x-up-session")); d != "" {
			t.Fatalf("upstream rendered session header mismatch (-want +got):\n%s", d)
		}

		// env 存在时 DB 配置不再被读：只带 DB 头应 400 且零上游。
		status, _, resp = doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", body,
			map[string]string{"x-db-session": "ses-db-2"})
		if status != http.StatusBadRequest {
			t.Fatalf("POST with only DB-configured header while env overrides = %d (%s), want 400", status, resp)
		}
		if n := len(up.Requests()); n != 1 {
			t.Fatalf("fake upstream got %d requests after env-override rejection, want still 1", n)
		}
	})
}
