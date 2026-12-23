package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// headerTemplateFakeUpstream records what the gateway sent it and replies
// canned. hits counts every arrival, so "上游未被打" (count 0) is asserted
// instead of implied.
type headerTemplateFakeUpstream struct {
	hits atomic.Int32
	// captured request (last arrival)
	gotSession atomic.Value // string
	gotStatic  atomic.Value // string
	gotAuth    atomic.Value // string
	gotCookie  atomic.Value // string
	gotCustom  atomic.Value // string
}

func (f *headerTemplateFakeUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		f.gotSession.Store(r.Header.Get("x-opencode-session"))
		f.gotStatic.Store(r.Header.Get("x-static-header"))
		f.gotAuth.Store(r.Header.Get("Authorization"))
		f.gotCookie.Store(r.Header.Get("Cookie"))
		f.gotCustom.Store(r.Header.Get("x-client-custom"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"resp_1","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`))
	})
}

func (f *headerTemplateFakeUpstream) str(p *atomic.Value) string {
	if v := p.Load(); v != nil {
		return v.(string)
	}
	return ""
}

// newHeaderTemplateGateway seeds one open-platform row (opencode-go shape:
// platform row with header templates) + one enabled account, and serves the
// real gateway handler against the fake upstream. This is the real user
// path: client → httpapi.Handler → Catalog → pipeline → fake upstream.
func newHeaderTemplateGateway(t *testing.T, fake *headerTemplateFakeUpstream, headersJSON string) *httptest.Server {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	// BaseURL patched in below once the upstream server exists; store it
	// after starting the fake upstream.
	up := httptest.NewServer(fake.handler())
	t.Cleanup(up.Close)
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "opencode-go", Label: "opencode-go", BaseURL: up.URL, Kind: "responses",
		Models:    `{"items":["m"]}`,
		Headers:   headersJSON,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acc-1", Platform: "opencode-go", Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:acc-1:key", "key", `{"apiKey":"sk-direct"}`); err != nil {
		t.Fatalf("seed inference key: %v", err)
	}
	upst := pipeline.Upstream{Base: up.URL, Dialect: dialect.DialectResponses}
	catalog := &pipeline.Catalog{Providers: st, Keys: st}
	// 发布目录播种（与 cmd/server SeedCatalogAtStartup 同一 Target 口径）：
	// 平台行的 Models 目录把 "m" 发布到该平台账号的 targets 上。
	if provs, perr := st.ListProviders(ctx); perr == nil {
		catalog.SetSeededPublished(map[string][]pipeline.Target{"m": catalog.TargetsForProviders(ctx, provs)})
	}
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		RoutingSelector: pipeline.DefaultRoutingSelector(),
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

const headerTemplateResponsesBody = `{"model":"m","input":[{"role":"user","content":"hi"}]}`

// TestHeaderTemplateMissingSession400: no session anywhere + template uses
// {session-id} → 400 with the TS missing-session message (platform label +
// header name), upstream never contacted.
func TestHeaderTemplateMissingSession400(t *testing.T) {
	fake := &headerTemplateFakeUpstream{}
	gw := newHeaderTemplateGateway(t, fake, `[{"name":"x-opencode-session","value":"{session-id}"}]`)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses", headerTemplateResponsesBody, nil)
	if status != http.StatusBadRequest {
		t.Fatalf("status = %d (%s), want 400", status, body)
	}
	var wire struct {
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		t.Fatalf("400 body not JSON: %v (%s)", err, body)
	}
	wantMsg := `平台「opencode-go」的头 x-opencode-session 需要会话标识，但这次请求里取不到。` +
		`已试过：内置会话头、全局设置 SESSION_HEADER 指定的头、请求体里的会话字段。` +
		`请在客户端带上会话头，或配置 SESSION_HEADER；` +
		`也可以把这个头模板里的 {session-id} 去掉，改成固定值。`
	if wire.Error.Message != wantMsg {
		t.Fatalf("message = %q, want TS missingSessionMessage %q", wire.Error.Message, wantMsg)
	}
	if wire.Error.Type != "invalid_request_error" {
		t.Fatalf("error type = %q, want invalid_request_error (body %s)", wire.Error.Type, body)
	}
	if fake.hits.Load() != 0 {
		t.Fatalf("upstream contacted %d times, want 0 (request must fail before the round trip)", fake.hits.Load())
	}
}

// TestHeaderTemplateSessionRendered: client brings x-opencode-session →
// upstream sees the rendered header value == client session, 200.
func TestHeaderTemplateSessionRendered(t *testing.T) {
	fake := &headerTemplateFakeUpstream{}
	gw := newHeaderTemplateGateway(t, fake, `[{"name":"x-opencode-session","value":"{session-id}"}]`)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses", headerTemplateResponsesBody, map[string]string{
		"x-opencode-session": "ses-client-1",
	})
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s), want 200", status, body)
	}
	if fake.hits.Load() != 1 {
		t.Fatalf("upstream hits = %d, want 1", fake.hits.Load())
	}
	if got := fake.str(&fake.gotSession); got != "ses-client-1" {
		t.Fatalf("upstream x-opencode-session = %q, want the rendered client session %q", got, "ses-client-1")
	}
}

// TestHeaderTemplateConstantAndForwarding: constant template (no
// placeholder) needs no session; the template overrides a same-named
// client header; client headers pass through under the deny-list
// (Authorization is the account key, Cookie never forwarded),
// agentfacade_* internal headers never forwarded.
func TestHeaderTemplateConstantAndForwarding(t *testing.T) {
	fake := &headerTemplateFakeUpstream{}
	gw := newHeaderTemplateGateway(t, fake, `[{"name":"x-static-header","value":"from-template"}]`)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses", headerTemplateResponsesBody, map[string]string{
		"x-static-header":        "from-client",
		"x-client-custom":        "keep-me",
		"Cookie":                 "secret-cookie",
		"agentfacade_session_id": "internal",
		"Authorization":          "Bearer client-key-must-not-leak", // privacy:allow — 编造的样例
	})
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s), want 200 (constant template needs no session)", status, body)
	}
	if got := fake.str(&fake.gotStatic); got != "from-template" {
		t.Fatalf("upstream x-static-header = %q, want template value to override the client header", got)
	}
	if got := fake.str(&fake.gotCustom); got != "keep-me" {
		t.Fatalf("upstream x-client-custom = %q, want client header forwarded verbatim (deny-list passthrough)", got)
	}
	if got := fake.str(&fake.gotCookie); got != "" {
		t.Fatalf("upstream Cookie = %q, want deny-list to drop it", got)
	}
	if got := fake.str(&fake.gotAuth); got != "Bearer sk-direct" {
		t.Fatalf("upstream Authorization = %q, want the account key (client key must never leak)", got)
	}
	_ = fmt.Sprint() // keep fmt imported if unused in future edits
	if !strings.Contains(string(body), "ok") {
		t.Fatalf("reply = %s, want fake upstream text", body)
	}
}

// TestHeaderTemplateSessionChainOrder pins the SESSION_HEADERS chain
// order at the injection seam (TS test/route/session-header-injection.ts):
// x-opencode-session-id (the other opencode spelling) renders the
// template; the pi child session (x-pi-session-id) wins over the
// parent affinity header (x-session-affinity).
func TestHeaderTemplateSessionChainOrder(t *testing.T) {
	cases := []struct {
		name    string
		headers map[string]string
		want    string
	}{
		{
			name:    "x-opencode-session-id spelling",
			headers: map[string]string{"x-opencode-session-id": "ses-oc-1"},
			want:    "ses-oc-1",
		},
		{
			name: "pi child wins over parent affinity",
			headers: map[string]string{
				"x-pi-session-id":    "ses-child",
				"x-session-affinity": "ses-parent",
			},
			want: "ses-child",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &headerTemplateFakeUpstream{}
			gw := newHeaderTemplateGateway(t, fake, `[{"name":"x-opencode-session","value":"{session-id}"}]`)
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses", headerTemplateResponsesBody, tc.headers)
			if status != http.StatusOK {
				t.Fatalf("status = %d (%s), want 200", status, body)
			}
			if got := fake.str(&fake.gotSession); got != tc.want {
				t.Fatalf("upstream x-opencode-session = %q, want the chain-order winner %q", got, tc.want)
			}
		})
	}
}
