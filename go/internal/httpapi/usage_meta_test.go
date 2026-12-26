package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// usageGatewayWithCapture is newAggregateGateway plus a usage recorder, so a
// real HTTP request can be traced into the usage row it produces.
func usageGatewayWithCapture(t *testing.T, st *store.Store, base string, usage *captureUsage) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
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
		{"session-name header wins over x-agent-name and bare name", map[string]string{"session_name": "bare-name", "x-agent-name": "agent-name", "agentfacade-session-name": "hyphen-name"}, "hyphen-name"},
		{"x-agent-name fills the session name when no session-name header", map[string]string{"x-agent-name": "agent-name"}, "agent-name"},
		{"bare name is only the last fallback", map[string]string{"session_name": "bare-name"}, "bare-name"},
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
// agentfacade-session-id; the harness/agent name prefers x-agent-name and
// falls back to agentfacade-session-name. Reading the generic headers first
// — or only the underscore agentfacade_session_id spelling —
// files the subagent's usage under the parent.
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
