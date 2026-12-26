package admin

// inference_test.go — offline coverage for the panel's inference test face:
//   - ListCredentials carries Credential.inference for inference and
//     non-inference slots;
//   - TestAccountInference sends one short non-streaming request with the
//     selected model/credential, default and custom prompts, returns
//     reply/duration/usage/tps, and never crosses accounts;
//   - base URL + dialect path are appended verbatim, with no /v1 guessing;
//   - empty model, non-inference credential, missing credential/account are
//     readable ok=false failures with zero upstream requests;
//   - upstream errors are scrubbed of keys/cookies/tokens (direct and plugin
//     forward paths);
//   - simulated-client plugins go through plugin forward with the
//     account-bound host store session (no hand-written vendor headers).

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

type inferenceCapture struct {
	mu   sync.Mutex
	reqs []inferenceCapturedReq
}

type inferenceCapturedReq struct {
	Method string
	Path   string
	Auth   string
	Body   string
}

func (c *inferenceCapture) snapshot() []inferenceCapturedReq {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]inferenceCapturedReq, len(c.reqs))
	copy(out, c.reqs)
	return out
}

func (c *inferenceCapture) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.reqs)
}

// manifestHasLoginEntry reports whether any platform entry of the
// manifest declares a login flow.
func manifestHasLoginEntry(m pluginrt.Manifest) bool {
	for _, e := range m.Platforms {
		if e.Login != "" {
			return true
		}
	}
	return false
}

type inferenceFakePlugins struct {
	plugins []pluginrt.Plugin
}

func (f *inferenceFakePlugins) List() []pluginrt.Plugin { return f.plugins }
func (f *inferenceFakePlugins) CapabilitiesOf(id string) []pluginrt.Capability {
	for _, p := range f.plugins {
		if p.Manifest.ID == id && manifestHasLoginEntry(p.Manifest) {
			return []pluginrt.Capability{pluginrt.CapLogin}
		}
	}
	return nil
}
func (f *inferenceFakePlugins) PluginStateOf(string) (pluginrt.State, bool) {
	return pluginrt.StateActive, true
}
func (f *inferenceFakePlugins) SetPluginEnabled(context.Context, string, bool) error { return nil }

func seedInferencePlatformAccount(t *testing.T, st *store.Store, ctx context.Context, platID, kind, baseURL, accountID string, pluginIDs []string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platID, Label: platID, BaseURL: baseURL, Kind: kind, Models: "[]",
		PluginIDs: pluginIDs, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platID, Alias: accountID, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func seedInferenceAccount(t *testing.T, st *store.Store, ctx context.Context, platID, accountID string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platID, Alias: accountID, Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func TestListCredentialsCarriesInferenceFlag(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	base := "https://quota.example/v1"
	seedInferencePlatformAccount(t, st, ctx, "quotaplat", "openai", base, "qa1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:qa1:key", "key", `{"apiKey":"key-qa1"}`); err != nil {
		t.Fatalf("seed key: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:qa1:ck", "account", `{"value":"cookie-qa1"}`); err != nil {
		t.Fatalf("seed cookie: %v", err)
	}
	fake := &inferenceFakePlugins{plugins: []pluginrt.Plugin{{
		State: pluginrt.StateActive,
		Manifest: pluginrt.Manifest{
			ID: "quotaplat", Platforms: []pluginrt.PlatformEntry{{Kind: "openai"}},
			Quota: &pluginrt.QuotaManifest{
				ID: "q", Label: "Q", BaseURLs: []string{base},
				Fields: []json.RawMessage{json.RawMessage(`{"name":"ck","label":"额度 Cookie"}`)},
			},
		},
	}}}
	svc := NewService(Server{Providers: st, Plugins: fake})
	resp, err := svc.ListCredentials(ctx, connect.NewRequest(&adminv1.ListCredentialsRequest{AccountId: "qa1"}))
	if err != nil {
		t.Fatalf("ListCredentials: %v", err)
	}
	byID := map[string]*adminv1.Credential{}
	for _, c := range resp.Msg.GetCredentials() {
		byID[c.GetId()] = c
	}
	keyCred := byID["key:provider:qa1:key"]
	cookieCred := byID["key:provider:qa1:ck"]
	if keyCred == nil || cookieCred == nil {
		t.Fatalf("credentials missing key/cookie: %+v", byID)
	}
	if !keyCred.GetInference() {
		t.Fatalf("inference key credential = %+v, want inference=true", keyCred)
	}
	if cookieCred.GetInference() {
		t.Fatalf("quota cookie credential = %+v, want inference=false", cookieCred)
	}
}

func TestTestAccountInferenceOpenPlatformDefaultAndCustomPrompt(t *testing.T) {
	capture := &inferenceCapture{}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		capture.mu.Lock()
		capture.reqs = append(capture.reqs, inferenceCapturedReq{
			Method: r.Method, Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: string(raw),
		})
		capture.mu.Unlock()
		time.Sleep(2 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"gpt-test","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}`))
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	// Base URL already carries /v1; the dialect path is appended verbatim.
	base := up.URL + "/v1"
	seedInferencePlatformAccount(t, st, ctx, "openplat", "openai", base, "oa1", nil)
	seedInferenceAccount(t, st, ctx, "openplat", "oa2")
	if err := st.UpsertSecret(ctx, "key:provider:oa1:key", "key", `{"apiKey":"key-oa1"}`); err != nil {
		t.Fatalf("seed oa1 key: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:oa2:key", "key", `{"apiKey":"key-oa2"}`); err != nil {
		t.Fatalf("seed oa2 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	before := time.Now().UnixMilli()
	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:oa1:key",
		Model:        "gpt-test",
		Prompt:       "",
	}))
	after := time.Now().UnixMilli()
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if !got.GetOk() {
		t.Fatalf("TestAccountInference ok=false message=%q", got.GetMessage())
	}
	if got.GetReply() != "pong" || got.GetModel() != "gpt-test" {
		t.Fatalf("reply/model = %q/%q, want pong/gpt-test", got.GetReply(), got.GetModel())
	}
	if got.GetPromptTokens() != 12 || got.GetCompletionTokens() != 4 || got.GetTotalTokens() != 16 {
		t.Fatalf("tokens = %d/%d/%d, want 12/4/16", got.GetPromptTokens(), got.GetCompletionTokens(), got.GetTotalTokens())
	}
	if got.GetDurationMs() < 1 {
		t.Fatalf("duration_ms = %d, want >= 1", got.GetDurationMs())
	}
	wantTPS := 4.0 / (float64(got.GetDurationMs()) / 1000.0)
	if math.Abs(got.GetTokensPerSecond()-wantTPS) > 1e-6 {
		t.Fatalf("tokens_per_second = %v, want %v", got.GetTokensPerSecond(), wantTPS)
	}
	if got.GetCheckedAt() < before || got.GetCheckedAt() > after {
		t.Fatalf("checked_at = %d, want within [%d,%d]", got.GetCheckedAt(), before, after)
	}

	// Second account with a custom prompt: the selected credential/model must
	// reach the upstream and the account must not leak to the other one.
	resp2, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:oa2:key",
		Model:        "gpt-other",
		Prompt:       "say hi",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference custom: %v", err)
	}
	if !resp2.Msg.GetOk() {
		t.Fatalf("custom prompt ok=false message=%q", resp2.Msg.GetMessage())
	}

	reqs := capture.snapshot()
	if len(reqs) != 2 {
		t.Fatalf("upstream requests = %d, want 2", len(reqs))
	}
	if reqs[0].Path != "/v1/chat/completions" {
		t.Fatalf("upstream path = %q, want /v1/chat/completions (appended verbatim)", reqs[0].Path)
	}
	if reqs[0].Auth != "Bearer key-oa1" {
		t.Fatalf("first request auth = %q, want Bearer key-oa1", reqs[0].Auth)
	}
	if reqs[1].Auth != "Bearer key-oa2" {
		t.Fatalf("second request auth = %q, want Bearer key-oa2", reqs[1].Auth)
	}
	var body1 struct {
		Model     string `json:"model"`
		MaxTokens int    `json:"max_tokens"`
		Stream    *bool  `json:"stream"`
		Messages  []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal([]byte(reqs[0].Body), &body1); err != nil {
		t.Fatalf("decode upstream body: %v (%s)", err, reqs[0].Body)
	}
	if body1.Model != "gpt-test" || body1.MaxTokens <= 0 || body1.MaxTokens > 64 {
		t.Fatalf("upstream body model/max_tokens = %q/%d, want gpt-test/1..64", body1.Model, body1.MaxTokens)
	}
	if body1.Stream != nil && *body1.Stream {
		t.Fatalf("upstream body stream = true, want non-streaming")
	}
	if len(body1.Messages) != 1 || body1.Messages[0].Role != "user" || body1.Messages[0].Content != "short reply ok" {
		t.Fatalf("default prompt messages = %+v, want user/short reply ok", body1.Messages)
	}
	var body2 struct {
		Model    string `json:"model"`
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal([]byte(reqs[1].Body), &body2); err != nil {
		t.Fatalf("decode second upstream body: %v (%s)", err, reqs[1].Body)
	}
	if body2.Model != "gpt-other" || len(body2.Messages) != 1 || body2.Messages[0].Content != "say hi" {
		t.Fatalf("custom prompt body = %+v, want model gpt-other and content say hi", body2)
	}
}

func TestTestAccountInferenceAnthropicDialect(t *testing.T) {
	capture := &inferenceCapture{}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		capture.mu.Lock()
		capture.reqs = append(capture.reqs, inferenceCapturedReq{
			Method: r.Method, Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: string(raw),
		})
		capture.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[{"type":"text","text":"anthropic-pong"}],"stop_reason":"end_turn","usage":{"input_tokens":9,"output_tokens":3}}`))
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	base := up.URL
	seedInferencePlatformAccount(t, st, ctx, "anthplat", "anthropic", base, "aa1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:aa1:key", "key", `{"apiKey":"key-aa1"}`); err != nil {
		t.Fatalf("seed aa1 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:aa1:key",
		Model:        "claude-test",
		Prompt:       "hello",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if !got.GetOk() {
		t.Fatalf("ok=false message=%q", got.GetMessage())
	}
	if got.GetReply() != "anthropic-pong" {
		t.Fatalf("reply = %q, want anthropic-pong", got.GetReply())
	}
	if got.GetPromptTokens() != 9 || got.GetCompletionTokens() != 3 || got.GetTotalTokens() != 12 {
		t.Fatalf("tokens = %d/%d/%d, want 9/3/12", got.GetPromptTokens(), got.GetCompletionTokens(), got.GetTotalTokens())
	}
	reqs := capture.snapshot()
	if len(reqs) != 1 || reqs[0].Path != "/v1/messages" {
		t.Fatalf("upstream requests = %+v, want one /v1/messages (appended verbatim)", reqs)
	}
	var body struct {
		Model     string `json:"model"`
		MaxTokens int    `json:"max_tokens"`
		Messages  []struct {
			Role    string `json:"role"`
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal([]byte(reqs[0].Body), &body); err != nil {
		t.Fatalf("decode anthropic body: %v (%s)", err, reqs[0].Body)
	}
	if body.Model != "claude-test" || body.MaxTokens <= 0 || body.MaxTokens > 64 {
		t.Fatalf("anthropic body model/max_tokens = %q/%d, want claude-test/1..64", body.Model, body.MaxTokens)
	}
	if len(body.Messages) != 1 || len(body.Messages[0].Content) != 1 || body.Messages[0].Content[0].Text != "hello" {
		t.Fatalf("anthropic messages = %+v, want one hello text block", body.Messages)
	}
}

func TestTestAccountInferenceRejectsInvalidInputs(t *testing.T) {
	capture := &inferenceCapture{}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		capture.mu.Lock()
		capture.reqs = append(capture.reqs, inferenceCapturedReq{Method: r.Method, Path: r.URL.Path, Body: string(raw)})
		capture.mu.Unlock()
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	base := up.URL + "/v1"
	seedInferencePlatformAccount(t, st, ctx, "rejplat", "openai", base, "ra1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:ra1:key", "key", `{"apiKey":"key-ra1"}`); err != nil {
		t.Fatalf("seed ra1 key: %v", err)
	}
	if err := st.UpsertSecret(ctx, "session:provider:ra1", "session", `{"accessToken":"session-ra1","expiresAtMs":9999999999999}`); err != nil {
		t.Fatalf("seed ra1 session: %v", err)
	}
	fake := &inferenceFakePlugins{plugins: []pluginrt.Plugin{{
		State: pluginrt.StateActive,
		Manifest: pluginrt.Manifest{
			ID: "rejplat", Platforms: []pluginrt.PlatformEntry{{Kind: "openai", Login: "device"}},
			Quota: &pluginrt.QuotaManifest{
				ID: "q", Label: "Q", BaseURLs: []string{base},
				Fields: []json.RawMessage{json.RawMessage(`{"name":"ck","label":"额度 Cookie"}`)},
			},
		},
	}}}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Plugins: fake, Catalog: catalog})

	cases := []struct {
		name         string
		credentialID string
		model        string
		wantSub      string
	}{
		{name: "empty model", credentialID: "key:provider:ra1:key", model: "", wantSub: "模型"},
		{name: "non-inference credential", credentialID: "session:provider:ra1", model: "m", wantSub: "不是推理凭据"},
		{name: "missing credential", credentialID: "key:provider:ra1:key-9", model: "m", wantSub: "没有这条凭据"},
		{name: "missing account", credentialID: "key:provider:ghost:key", model: "m", wantSub: "没有这个账号"},
		{name: "unparseable id", credentialID: "not-a-credential", model: "m", wantSub: "无法识别"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
				CredentialId: tc.credentialID,
				Model:        tc.model,
			}))
			if err != nil {
				t.Fatalf("TestAccountInference: %v", err)
			}
			if resp.Msg.GetOk() {
				t.Fatalf("ok=true, want false")
			}
			if !strings.Contains(resp.Msg.GetMessage(), tc.wantSub) {
				t.Fatalf("message = %q, want substring %q", resp.Msg.GetMessage(), tc.wantSub)
			}
			if resp.Msg.GetCheckedAt() == 0 {
				t.Fatalf("checked_at = 0, want current ms")
			}
		})
	}
	if got := capture.count(); got != 0 {
		t.Fatalf("upstream requests = %d, want 0", got)
	}
}

func TestTestAccountInferenceUpstreamFailureScrubsCredentials(t *testing.T) {
	const secretKey = "key-secret-inference-12345"
	const cookieVal = "cookie-secret-6789"
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(fmt.Sprintf(`{"error":{"message":"bad key %s cookie=%s"}}`, secretKey, cookieVal)))
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	base := up.URL + "/v1"
	seedInferencePlatformAccount(t, st, ctx, "failplat", "openai", base, "fa1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:fa1:key", "key", fmt.Sprintf(`{"apiKey":%q}`, secretKey)); err != nil {
		t.Fatalf("seed key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:fa1:key",
		Model:        "m",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if got.GetOk() {
		t.Fatalf("ok=true, want false on upstream 401")
	}
	if got.GetMessage() == "" {
		t.Fatal("failure message is empty, want readable error")
	}
	if strings.Contains(got.GetMessage(), secretKey) {
		t.Fatalf("message leaked API key: %q", got.GetMessage())
	}
	if strings.Contains(got.GetMessage(), cookieVal) {
		t.Fatalf("message leaked cookie value: %q", got.GetMessage())
	}
	if strings.Contains(fmt.Sprintf("%+v", got), secretKey) || strings.Contains(fmt.Sprintf("%+v", got), cookieVal) {
		t.Fatalf("response leaked credential: %+v", got)
	}
	msg := got.GetMessage()
	for _, want := range []string{"[redacted]", "bad key"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("scrubbed message = %q, want remaining context %q", msg, want)
		}
	}
	for _, banned := range []string{"probe inference failed", "status=", "url=", "method=", "model=m", "推理请求失败"} {
		if strings.Contains(msg, banned) {
			t.Fatalf("scrubbed message = %q, must be the raw upstream error without %q", msg, banned)
		}
	}
}

type inferenceSecretStore struct {
	st *store.Store
}

// The sim plugin reads its session from host.store.secrets; the
// plugin_store face is empty and writes are no-ops in this fake
func (s inferenceSecretStore) Get(context.Context, string, string, string) (json.RawMessage, error) {
	return nil, nil
}

func (s inferenceSecretStore) Set(_ context.Context, _, _, _ string, v json.RawMessage, _ func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	if len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s inferenceSecretStore) List(context.Context, string, string, string) ([]string, error) {
	return nil, nil
}

func (s inferenceSecretStore) Delete(context.Context, string, string, string) (bool, error) {
	return false, nil
}

func (s inferenceSecretStore) SecretGet(ctx context.Context, key string) (json.RawMessage, error) {
	rec, found, err := s.st.GetSecret(ctx, key)
	if err != nil || !found {
		return nil, err
	}
	return json.RawMessage(rec.Data), nil
}

func (s inferenceSecretStore) SecretSet(_ context.Context, _, _ string, v json.RawMessage) (json.RawMessage, error) {
	if len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s inferenceSecretStore) SecretDelete(context.Context, string) (bool, error) {
	return false, nil
}

func TestTestAccountInferencePluginForwardUsesAccountSession(t *testing.T) {
	plugDir := t.TempDir()
	pluginSrc := `export const manifest = {
  id: "simtest", api: "^1", version: "1.0.0",
  platforms: [{ kind: "simtest", label: "Sim Test", inferWith: "session", defaultBaseUrl: "http://127.0.0.1:9" }]
};
export async function handle(ctx, call) {
  const accountId = ctx.account && ctx.account.id;
  const session = await globalThis.host.store.secrets.get("session:provider:" + accountId);
  if (!session || session.accessToken !== "session-token-acct-a") {
    throw new Error("wrong account/session for " + accountId);
  }
  if (call.modelId === "sim-fail") {
    throw new Error("upstream rejected accessToken=session-token-acct-a refresh_token=refresh-token-acct-a");
  }
  if (call.modelId !== "sim-model") throw new Error("wrong model " + call.modelId);
  const body = call.body || {};
  if ((body.max_tokens || 0) > 64) throw new Error("maxTokens too big " + body.max_tokens);
  const chat = body.messages && body.messages[0];
  if (!chat || chat.role !== "user" || chat.content !== "hello sim") {
    throw new Error("missing chat messages " + JSON.stringify(body.messages));
  }
  return new Response(JSON.stringify({
    choices: [{ message: { role: "assistant", content: "sim-pong" } }],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}
`
	if err := os.WriteFile(filepath.Join(plugDir, "index.js"), []byte(pluginSrc), 0o644); err != nil {
		t.Fatalf("write fake plugin: %v", err)
	}

	st, ctx := openHealthTestStore(t)
	host := pluginrt.NewHost([]string{plugDir}, pluginrt.HostOptions{
		AllowInternal: true,
		Store:         inferenceSecretStore{st: st},
	})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan fake plugin: %v", err)
	}
	active := false
	for _, p := range host.List() {
		if p.Manifest.ID == "simtest" && p.State == pluginrt.StateActive {
			active = true
		}
	}
	if !active {
		t.Fatalf("fake plugin not active: %+v", host.List())
	}

	seedInferencePlatformAccount(t, st, ctx, "simtest", "simtest", "", "acct-a", []string{"simtest"})
	seedInferenceAccount(t, st, ctx, "simtest", "acct-b")
	expires := time.Now().Add(time.Hour).UnixMilli()
	secretA := fmt.Sprintf(`{"accessToken":"session-token-acct-a","refreshToken":"refresh-token-acct-a","expiresAtMs":%d,"generation":1}`, expires)
	secretB := fmt.Sprintf(`{"accessToken":"session-token-acct-b","refreshToken":"refresh-token-acct-b","expiresAtMs":%d,"generation":1}`, expires)
	if err := st.UpsertSecret(ctx, "session:provider:acct-a", "session", secretA); err != nil {
		t.Fatalf("seed acct-a session: %v", err)
	}
	if err := st.UpsertSecret(ctx, "session:provider:acct-b", "session", secretB); err != nil {
		t.Fatalf("seed acct-b session: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Hooks: host, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Plugins: host, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "session:provider:acct-a",
		Model:        "sim-model",
		Prompt:       "hello sim",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference plugin: %v", err)
	}
	got := resp.Msg
	if !got.GetOk() {
		t.Fatalf("plugin forward ok=false message=%q", got.GetMessage())
	}
	if got.GetReply() != "sim-pong" {
		t.Fatalf("reply = %q, want sim-pong", got.GetReply())
	}
	if got.GetPromptTokens() != 5 || got.GetCompletionTokens() != 2 || got.GetTotalTokens() != 7 {
		t.Fatalf("tokens = %d/%d/%d, want 5/2/7", got.GetPromptTokens(), got.GetCompletionTokens(), got.GetTotalTokens())
	}
	wantTPS := 2.0 / (float64(got.GetDurationMs()) / 1000.0)
	if math.Abs(got.GetTokensPerSecond()-wantTPS) > 1e-6 {
		t.Fatalf("tokens_per_second = %v, want %v", got.GetTokensPerSecond(), wantTPS)
	}

	// Plugin-forward failure must scrub the session access/refresh tokens.
	failResp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "session:provider:acct-a",
		Model:        "sim-fail",
		Prompt:       "hello sim",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference plugin failure: %v", err)
	}
	fail := failResp.Msg
	if fail.GetOk() {
		t.Fatalf("plugin failure ok=true, want false")
	}
	for _, leaked := range []string{"session-token-acct-a", "refresh-token-acct-a"} {
		if strings.Contains(fail.GetMessage(), leaked) {
			t.Fatalf("plugin failure message leaked %q: %q", leaked, fail.GetMessage())
		}
		if strings.Contains(fmt.Sprintf("%+v", fail), leaked) {
			t.Fatalf("plugin failure response leaked %q: %+v", leaked, fail)
		}
	}
}

func TestTestAccountInferenceMissingUsageReturnsZeros(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-2","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"no-usage-reply"},"finish_reason":"stop"}]}`))
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	seedInferencePlatformAccount(t, st, ctx, "nousage", "openai", up.URL+"/v1/chat/completions", "nu1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:nu1:key", "key", `{"apiKey":"key-nu1"}`); err != nil {
		t.Fatalf("seed nu1 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:nu1:key",
		Model:        "m",
		Prompt:       "hi",
	}))
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if !got.GetOk() || got.GetReply() != "no-usage-reply" {
		t.Fatalf("ok/reply = %v/%q, want true/no-usage-reply", got.GetOk(), got.GetReply())
	}
	if got.GetPromptTokens() != 0 || got.GetCompletionTokens() != 0 || got.GetTotalTokens() != 0 || got.GetTokensPerSecond() != 0 {
		t.Fatalf("usage = %d/%d/%d tps=%v, want all zero when upstream reports none",
			got.GetPromptTokens(), got.GetCompletionTokens(), got.GetTotalTokens(), got.GetTokensPerSecond())
	}
}

func TestTestAccountInferenceUpstreamFailureReportsFullBodyAndContext(t *testing.T) {
	const modelName = "model-not-found-x"
	const upstreamBody = `{"error":{"message":"model model-not-found-x not found","code":"model_not_found"}}`
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(upstreamBody))
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	base := up.URL + "/v1"
	seedInferencePlatformAccount(t, st, ctx, "diagplat", "openai", base, "dp1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:dp1:key", "key", `{"apiKey":"key-dp1"}`); err != nil {
		t.Fatalf("seed dp1 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:dp1:key",
		Model:        modelName,
	}))
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if got.GetOk() {
		t.Fatalf("ok=true, want false on upstream 404")
	}
	msg := got.GetMessage()
	if msg != upstreamBody {
		t.Fatalf("message = %q, want raw upstream body %q", msg, upstreamBody)
	}
}

func TestTestAccountInferenceUpstreamEmptyBodyStillLocatesRequest(t *testing.T) {
	const modelName = "model-empty-body"
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer up.Close()

	st, ctx := openHealthTestStore(t)
	base := up.URL + "/v1"
	seedInferencePlatformAccount(t, st, ctx, "emptyplat", "openai", base, "ep1", nil)
	if err := st.UpsertSecret(ctx, "key:provider:ep1:key", "key", `{"apiKey":"key-ep1"}`); err != nil {
		t.Fatalf("seed ep1 key: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Keys: st, Config: st}
	svc := NewService(Server{Providers: st, Catalog: catalog})

	resp, err := svc.TestAccountInference(ctx, connect.NewRequest(&adminv1.TestAccountInferenceRequest{
		CredentialId: "key:provider:ep1:key",
		Model:        modelName,
	}))
	if err != nil {
		t.Fatalf("TestAccountInference: %v", err)
	}
	got := resp.Msg
	if got.GetOk() {
		t.Fatalf("ok=true, want false on upstream 404")
	}
	msg := got.GetMessage()
	if msg != "HTTP 404" {
		t.Fatalf("message = %q, want HTTP 404 for an empty upstream body", msg)
	}
}
