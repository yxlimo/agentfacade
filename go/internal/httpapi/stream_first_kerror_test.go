package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
)

// TestStreamFirstKErrorNonWorkbuddy pins the header-peek KError handling for
// non-WorkBuddy shapes across both OpenAI chat and Anthropic client SSE
// encoders: a declarative plugin failure (upstreamError business envelope or
// queued) whose first event is KError must answer with the real failure status
// rather than commit HTTP 200 SSE headers.
func TestStreamFirstKErrorNonWorkbuddy(t *testing.T) {
	const chatStream = `{"model":"seed-model","stream":true,"messages":[{"role":"user","content":"hi"}]}`
	const anthropicStream = `{"model":"seed-model","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}`
	const envelopeForward = `  return new Response(null, { status: 200, headers: { "x-agentfacade-upstream-status": "200", "x-agentfacade-upstream-message": "business rejected", "x-agentfacade-upstream-code": "11128" } });`
	const queuedForward = `  return new Response(null, { status: 200, headers: { "x-agentfacade-queued": "1" } });`
	cases := []struct {
		name         string
		pluginID     string
		forwardBody  string
		path         string
		body         string
		wantStatus   int
		wantUpstream int
		wantBody     string
	}{
		{
			name: "chat upstreamError 200 envelope", pluginID: "sbus",
			forwardBody: envelopeForward, path: "/v1/chat/completions", body: chatStream,
			wantStatus: http.StatusBadGateway, wantUpstream: http.StatusOK, wantBody: "business rejected",
		},
		{
			name: "anthropic upstreamError 200 envelope", pluginID: "sbus-a",
			forwardBody: envelopeForward, path: "/anthropic/v1/messages", body: anthropicStream,
			wantStatus: http.StatusBadGateway, wantUpstream: http.StatusOK, wantBody: "business rejected",
		},
		{
			name: "chat queued 429", pluginID: "squeue",
			forwardBody: queuedForward, path: "/v1/chat/completions", body: chatStream,
			wantStatus: http.StatusTooManyRequests, wantUpstream: http.StatusTooManyRequests, wantBody: "model queued",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			host := newReplyPluginHost(t, tc.pluginID, tc.forwardBody)
			usage := &captureUsage{}
			s := &Server{
				Pipe:     &pipeline.Pipe{Host: host},
				Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
				Routing:  replyPluginCatalog(tc.pluginID, "splat"),
				Usage:    usage,
			}
			gw := httptest.NewServer(s.Handler())
			t.Cleanup(gw.Close)

			status, header, body := doReq(t, http.MethodPost, gw.URL+tc.path, tc.body, nil)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body: %s)", status, tc.wantStatus, body)
			}
			if ct := header.Get("Content-Type"); strings.Contains(strings.ToLower(ct), "text/event-stream") {
				t.Fatalf("Content-Type = %q, want a non-SSE error response", ct)
			}
			if !strings.Contains(string(body), tc.wantBody) {
				t.Fatalf("body = %s, want message %q", body, tc.wantBody)
			}
			if len(usage.rows) != 1 {
				t.Fatalf("usage rows = %d, want 1", len(usage.rows))
			}
			row := usage.rows[0]
			if row.Ok || row.Status != tc.wantStatus || row.UpstreamStatus != tc.wantUpstream || row.Error == "" {
				t.Fatalf("usage row = %+v, want ok=false status=%d upstream_status=%d error set",
					row, tc.wantStatus, tc.wantUpstream)
			}
		})
	}
}

// TestStreamMidKErrorKeepsSSE is the control: once a content event (KText)
// has been emitted first, a later KError still travels on the committed
// HTTP 200 SSE stream.
func TestStreamMidKErrorKeepsSSE(t *testing.T) {
	host := newReplyPluginHost(t, "smid", `  return Response.json({ id: "mid", object: "chat.completion", model: call.modelId, choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }, { status: 200, headers: { "x-agentfacade-upstream-status": "200", "x-agentfacade-upstream-message": "late failure", "x-agentfacade-upstream-code": "11128" } });`)
	usage := &captureUsage{}
	s := &Server{
		Pipe:     &pipeline.Pipe{Host: host},
		Upstream: pipeline.Upstream{Base: "https://fplat.example", Dialect: dialect.DialectChat},
		Routing:  replyPluginCatalog("smid", "splat"),
		Usage:    usage,
	}
	gw := httptest.NewServer(s.Handler())
	t.Cleanup(gw.Close)

	const chatStream = `{"model":"seed-model","stream":true,"messages":[{"role":"user","content":"hi"}]}`
	status, header, body := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", chatStream, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.Contains(strings.ToLower(ct), "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if !strings.Contains(string(body), "hello") || !strings.Contains(string(body), "late failure") {
		t.Fatalf("body = %s, want SSE carrying both content and the later KError", body)
	}
	if len(usage.rows) != 1 {
		t.Fatalf("usage rows = %d, want 1", len(usage.rows))
	}
	row := usage.rows[0]
	if row.Ok || row.Status != http.StatusBadGateway || row.UpstreamStatus != http.StatusOK || row.Error == "" {
		t.Fatalf("usage row = %+v, want ok=false status=502 upstream_status=200 error set", row)
	}
}
