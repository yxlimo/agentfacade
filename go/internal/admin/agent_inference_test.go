package admin

// agent_inference_test.go — offline coverage for the agentchat-facing
// AgentTestAccountInference adapter: platform/account ownership is proven
// before any probe runs, the default credential is the account's unique
// inference=true slot, and upstream failures never leak stored secrets.

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/pipeline"
)

func startInferenceUpstream(t *testing.T, capture *inferenceCapture) *httptest.Server {
	t.Helper()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		capture.mu.Lock()
		capture.reqs = append(capture.reqs, inferenceCapturedReq{
			Method: r.Method, Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: string(raw),
		})
		capture.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"gpt-test","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`))
	}))
	t.Cleanup(up.Close)
	return up
}

func TestAgentTestAccountInferenceDefaultCredentialAndOwnership(t *testing.T) {
	capture := &inferenceCapture{}
	up := startInferenceUpstream(t, capture)

	st, ctx := openHealthTestStore(t)
	seedInferencePlatformAccount(t, st, ctx, "openplat", "openai", up.URL+"/v1", "oa1", nil)
	seedInferenceAccount(t, st, ctx, "openplat", "oa2")
	if err := st.UpsertSecret(ctx, "key:provider:oa1:key", "key", `{"apiKey":"key-oa1"}`); err != nil {
		t.Fatalf("seed oa1 key: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:oa2:key", "key", `{"apiKey":"key-oa2"}`); err != nil {
		t.Fatalf("seed oa2 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	// Platform mismatch: the account lives under openplat, so naming any
	// other platform must fail before a probe is sent.
	res, err := svc.AgentTestAccountInference(ctx, AgentAccountInferenceRequest{
		PlatformID: "otherplat", AccountID: "oa1", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("platform mismatch: %v", err)
	}
	if res.OK || !strings.Contains(res.Message, "does not belong to platform") {
		t.Fatalf("platform mismatch result = %+v, want ok=false ownership refusal", res)
	}
	if capture.count() != 0 {
		t.Fatalf("upstream requests after platform mismatch = %d, want 0", capture.count())
	}

	// Cross-account credential: oa2's key named against oa1 must be
	// refused by ownership, again with no probe sent.
	res, err = svc.AgentTestAccountInference(ctx, AgentAccountInferenceRequest{
		PlatformID: "openplat", AccountID: "oa1", CredentialID: "key:provider:oa2:key", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("cross-account credential: %v", err)
	}
	if res.OK || !strings.Contains(res.Message, "does not belong to account") {
		t.Fatalf("cross-account result = %+v, want ok=false ownership refusal", res)
	}
	if capture.count() != 0 {
		t.Fatalf("upstream requests after cross-account credential = %d, want 0", capture.count())
	}

	// Unknown account and missing platform name fail the same safe way.
	res, err = svc.AgentTestAccountInference(ctx, AgentAccountInferenceRequest{
		PlatformID: "openplat", AccountID: "ghost", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("unknown account: %v", err)
	}
	if res.OK || !strings.Contains(res.Message, "not found") {
		t.Fatalf("unknown account result = %+v, want ok=false not found", res)
	}

	// Default selection: no credential_id picks oa1's unique inference
	// slot and the probe carries oa1's key, nothing else.
	res, err = svc.AgentTestAccountInference(ctx, AgentAccountInferenceRequest{
		PlatformID: "openplat", AccountID: "oa1", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("default probe: %v", err)
	}
	if !res.OK || res.Reply != "pong" || res.CredentialID != "key:provider:oa1:key" {
		t.Fatalf("default probe result = %+v, want ok pong via oa1 inference key", res)
	}
	if res.PromptTokens != 3 || res.CompletionTokens != 1 || res.TotalTokens != 4 {
		t.Fatalf("default probe tokens = %d/%d/%d, want 3/1/4", res.PromptTokens, res.CompletionTokens, res.TotalTokens)
	}
	reqs := capture.snapshot()
	if len(reqs) != 1 || reqs[0].Auth != "Bearer key-oa1" {
		t.Fatalf("upstream requests = %+v, want one probe with oa1 key", reqs)
	}
}

func TestAgentTestAccountInferenceUnconfiguredAndScrubbing(t *testing.T) {
	// No stored secret: default selection still resolves the account's
	// inference slot, and the shared probe refuses it as not configured
	// before any request could be sent.
	st, ctx := openHealthTestStore(t)
	seedInferencePlatformAccount(t, st, ctx, "mysteryplat", "mysterykind", "http://127.0.0.1:9/v1", "ma1", nil)
	svc := NewService(Server{Providers: st})
	res, err := svc.AgentTestAccountInference(ctx, AgentAccountInferenceRequest{
		PlatformID: "mysteryplat", AccountID: "ma1", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("unconfigured inference credential: %v", err)
	}
	if res.OK || res.CredentialID != "key:provider:ma1:key" || !strings.Contains(res.Message, "还没有配置") {
		t.Fatalf("unconfigured result = %+v, want ok=false via the default inference slot", res)
	}
	// Upstream failure text is scrubbed of the stored key before it
	// reaches the chat model.
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("bad credentials key-oa9 rejected"))
	}))
	defer up.Close()
	st2, ctx2 := openHealthTestStore(t)
	seedInferencePlatformAccount(t, st2, ctx2, "openplat", "openai", up.URL+"/v1", "oa9", nil)
	if err := st2.UpsertSecret(ctx2, "key:provider:oa9:key", "key", `{"apiKey":"key-oa9"}`); err != nil {
		t.Fatalf("seed oa9 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st2, Keys: st2, Config: st2}
	svc2 := NewService(Server{Providers: st2, Catalog: catalog})
	res, err = svc2.AgentTestAccountInference(ctx2, AgentAccountInferenceRequest{
		PlatformID: "openplat", AccountID: "oa9", Model: "gpt-test",
	})
	if err != nil {
		t.Fatalf("scrub probe: %v", err)
	}
	if res.OK {
		t.Fatalf("scrub probe result = %+v, want ok=false", res)
	}
	if strings.Contains(res.Message, "key-oa9") {
		t.Fatalf("scrub probe message leaked the stored key: %q", res.Message)
	}
}
