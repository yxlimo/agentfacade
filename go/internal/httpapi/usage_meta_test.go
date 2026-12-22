package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// usageGatewayWithCapture is newAggregateGateway plus a usage recorder, so a
// real HTTP request can be traced into the usage row it produces.
func usageGatewayWithCapture(t *testing.T, st *store.Store, base string, usage *captureUsage) *httptest.Server {
	t.Helper()
	return usageGatewayWithDialectCapture(t, st, base, dialect.DialectChat, usage)
}

func usageGatewayWithDialectCapture(t *testing.T, st *store.Store, base string, upstreamDialect dialect.Dialect, usage *captureUsage) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: upstreamDialect}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:            &pipeline.Pipe{Upstream: upst},
		Upstream:        upst,
		Routing:         catalog,
		AggregateModels: aggCatalogAdapter{svc: svc},
		Usage:           usage,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

// TestUsageSessionNameHeaderChain drives a real request through the gateway
// and pins the session-name header chain: the bare session_name wins, the
// gateway prefix header is the hyphenated agentfacade-session-name, and the
// old underscore spelling is no longer a fallback.
func TestUsageSessionNameHeaderChain(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	for _, tc := range []struct {
		name    string
		headers map[string]string
		want    string
	}{
		{"hyphen prefix header", map[string]string{"agentfacade-session-name": "hyphen-name"}, "hyphen-name"},
		{"bare name wins over prefix", map[string]string{"session_name": "bare-name", "agentfacade-session-name": "hyphen-name"}, "bare-name"},
		{"underscore prefix is not a fallback", map[string]string{"agentfacade_session_name": "underscore-name"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			usage := &captureUsage{}
			gw := usageGatewayWithCapture(t, st, up.URL(), usage)
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
				`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, tc.headers)
			if status != http.StatusOK {
				t.Fatalf("POST = %d (%s), want 200", status, body)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			if got := usage.rows[0].SessionName; got != tc.want {
				t.Fatalf("SessionName = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestUsageExtensionSessionIdentity drives a real request through the gateway
// with the headers the agentfacade extension actually sends — all hyphenated:
// agentfacade-session-id / agentfacade-parent-session-id /
// agentfacade-session-name — and pins the usage row attribution for them.
//
// Why it matters: on a pi subagent the harness rewrites x-session-id and
// x-session-affinity to the PARENT session id (so the request keeps hitting
// the parent's prompt cache). The child's real session id only travels in
// agentfacade-session-id; the harness/agent name only in
// agentfacade-session-id; agentfacade-session-name is the session title.
// Harness/agent name still comes from x-agent-name. Reading the generic
// headers first — or only the underscore agentfacade_session_id spelling —
// files the subagent's usage under the parent.
func TestUsageCacheTokensRecordedPerAttempt(t *testing.T) {
	const chatBody = `{"id":"cached-ok","object":"chat.completion","model":"up-model-a","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":40}}}`
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Body: chatBody}
	})
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-cache", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-cache", DisplayName: "Alias Cache", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "plat-cache", UpstreamModel: "up-model-a", Weight: 10, Enabled: true}},
	})
	usage := &captureUsage{}
	gw := usageGatewayWithCapture(t, st, up.URL(), usage)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", `{"model":"alias-cache","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST cached chat = %d (%s), want 200", status, body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if row.Input != 100 || row.CachedTokens != 40 || row.Output != 7 {
		t.Fatalf("usage input/cached/output = %d/%d/%d, want 100/40/7", row.Input, row.CachedTokens, row.Output)
	}
}

func TestUsageCacheTokensRecordedForAnthropicStream(t *testing.T) {
	const sse = "event: message_start\n" +
		`data: {"type":"message_start","message":{"id":"msg_synth_stream","model":"up-model-a","usage":{"input_tokens":20,"output_tokens":1,"cache_read_input_tokens":80,"cache_creation_input_tokens":16}}}` + "\n\n" +
		"event: content_block_delta\n" +
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}` + "\n\n" +
		"event: message_delta\n" +
		`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}` + "\n\n" +
		"event: message_stop\n" +
		`data: {"type":"message_stop"}` + "\n\n"
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{Status: 200, Headers: map[string]string{"Content-Type": "text/event-stream"}, Body: sse}
	})
	st := openAggStore(t)
	now := time.Now()
	if err := st.InsertPlatform(context.Background(), store.PlatformRow{
		ID: "plat-cache-stream", Label: "plat-cache-stream", BaseURL: up.URL(), Kind: "anthropic",
		Models: `{"items":["up-model-a"]}`, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed Anthropic platform: %v", err)
	}
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: "plat-cache-stream-acct", Platform: "plat-cache-stream", Enabled: true, Weight: 10, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed Anthropic account: %v", err)
	}
	if err := st.UpsertSecret(context.Background(), "key:provider:plat-cache-stream-acct:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
		t.Fatalf("seed Anthropic secret: %v", err)
	}
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias-cache-stream", DisplayName: "Alias Cache Stream", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "plat-cache-stream", UpstreamModel: "up-model-a", Weight: 10, Enabled: true}},
	})
	usage := &captureUsage{}
	gw := usageGatewayWithDialectCapture(t, st, up.URL(), dialect.DialectAnthropic, usage)
	status, _, body := doReq(t, http.MethodPost, gw.URL+"/anthropic/v1/messages",
		`{"model":"alias-cache-stream","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}`,
		map[string]string{"Content-Type": "application/json"})
	if status != http.StatusOK {
		t.Fatalf("POST cached Anthropic stream = %d (%s), want 200", status, body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if row.Input != 116 || row.CachedTokens != 80 || row.Output != 7 {
		t.Fatalf("usage input/cached/output = %d/%d/%d, want 116/80/7; row=%+v body=%s", row.Input, row.CachedTokens, row.Output, row, body)
	}
}

func TestUsageExtensionSessionIdentity(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	type want struct{ session, parent, agentName, sessionName string }
	for _, tc := range []struct {
		name    string
		headers map[string]string
		want    want
	}{
		{
			name: "pi subagent: extension child id beats parent-rewritten generic headers",
			headers: map[string]string{
				// Mixed case on purpose: header lookup must stay case-insensitive.
				"Agentfacade-Session-Id":        "child-session",
				"agentfacade-parent-session-id": "parent-session",
				"agentfacade-session-name":      "coder-main",
				// pi-subagents rewrites these to the parent session id.
				"x-session-id":       "parent-session",
				"x-session-affinity": "parent-session",
			},
			want: want{session: "child-session", parent: "parent-session", agentName: "", sessionName: "coder-main"},
		},
		{
			name:    "x-agent-name sets AgentName while agentfacade-session-name stays SessionName",
			headers: map[string]string{"agentfacade-session-id": "s-1", "agentfacade-session-name": "coder-main", "x-agent-name": "be-match"},
			want:    want{session: "s-1", agentName: "be-match", sessionName: "coder-main"},
		},
		{
			name:    "opencode parent header still read as the parent session",
			headers: map[string]string{"agentfacade-session-id": "s-2", "x-opencode-parent-session-id": "oc-parent"},
			want:    want{session: "s-2", parent: "oc-parent"},
		},
		{
			name:    "underscore prefix id remains the last-resort fallback",
			headers: map[string]string{"agentfacade_session_id": "underscore-id"},
			want:    want{session: "underscore-id"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			usage := &captureUsage{}
			gw := usageGatewayWithCapture(t, st, up.URL(), usage)
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
				`{"model":"alias","messages":[{"role":"user","content":"hi"}]}`, tc.headers)
			if status != http.StatusOK {
				t.Fatalf("POST = %d (%s), want 200", status, body)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			row := usage.rows[0]
			if row.SessionID != tc.want.session {
				t.Errorf("SessionID = %q, want %q", row.SessionID, tc.want.session)
			}
			if row.ParentSessionID != tc.want.parent {
				t.Errorf("ParentSessionID = %q, want %q", row.ParentSessionID, tc.want.parent)
			}
			if row.AgentName != tc.want.agentName {
				t.Errorf("AgentName = %q, want %q", row.AgentName, tc.want.agentName)
			}
			if row.SessionName != tc.want.sessionName {
				t.Errorf("SessionName = %q, want %q", row.SessionName, tc.want.sessionName)
			}
		})
	}
}
