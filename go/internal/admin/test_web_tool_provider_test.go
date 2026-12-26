package admin

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// TestWebToolProvider runs a single registered provider regardless of its
// enabled/aggregate panel state, answers in web_search text shape, and scrubs
// credentials from failures
func newAdminTestWebTools(st *store.Store) *webaccess.Service {
	return webaccess.NewService(webaccess.Options{Config: st})
}

func TestTestWebToolProviderSuccessIgnoresPanelSwitches(t *testing.T) {
	var status int
	var body any
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Path != "/search" || req.Headers["X-Api-Key"] != "sk-TESTONLY-serper" { // privacy:allow synthetic test secret
			return &fakeupstream.Response{Status: 400, Body: map[string]any{"error": "bad request"}}
		}
		return &fakeupstream.Response{Status: status, Body: body}
	})
	status = 200
	body = map[string]any{
		"organic": []map[string]any{
			{"title": "Alpha", "link": "https://example.com/alpha", "snippet": "alpha snippet"},
			{"title": "Beta", "link": "https://example.com/beta", "snippet": "beta snippet"},
		},
	}

	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	// serper is registered but not added/enabled/aggregating in the table
	if webToolProviderRowPresent(t, st, "serper") {
		t.Fatal("serper must start unadded for this test")
	}
	if err := st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_BASE_URL", up.URL()); err != nil {
		t.Fatalf("set base URL: %v", err)
	}
	if err := st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_API_KEY", "sk-TESTONLY-serper"); err != nil { // privacy:allow synthetic test secret
		t.Fatalf("set API key: %v", err)
	}
	svc.deps.WebTools = newAdminTestWebTools(st)

	resp, err := svc.TestWebToolProvider(ctx, connect.NewRequest(&adminv1.TestWebToolProviderRequest{
		Id: "serper", Query: "alpha", NumResults: 2,
	}))
	if err != nil {
		t.Fatalf("TestWebToolProvider: %v", err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("expected ok=true, got message %q", resp.Msg.GetMessage())
	}
	result := resp.Msg.GetResult()
	for _, want := range []string{"## Query: alpha", "Alpha", "alpha snippet", "https://example.com/alpha", "Beta"} {
		if !strings.Contains(result, want) {
			t.Fatalf("result missing %q: %q", want, result)
		}
	}
	if resp.Msg.GetContentBytes() != int64(len(result)) {
		t.Fatalf("content_bytes = %d, want %d", resp.Msg.GetContentBytes(), len(result))
	}
	if resp.Msg.ItemCount == nil || *resp.Msg.ItemCount != 2 {
		t.Fatalf("item_count = %v, want 2", resp.Msg.ItemCount)
	}
	if resp.Msg.GetDurationMs() < 0 {
		t.Fatalf("duration_ms = %d, want non-negative", resp.Msg.GetDurationMs())
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream requests = %d, want 1", len(reqs))
	}
	if !strings.Contains(reqs[0].Body, `"q":"alpha"`) {
		t.Fatalf("upstream body = %s, want query alpha", reqs[0].Body)
	}
}

func TestTestWebToolProviderRejectsEmptyQueryAndUnknownID(t *testing.T) {
	var calls int
	up := fakeupstream.StartWithHandler(t, func(fakeupstream.CapturedRequest) *fakeupstream.Response {
		calls++
		return &fakeupstream.Response{Status: 200, Body: map[string]any{"organic": []any{}}}
	})
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_BASE_URL", up.URL())
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_API_KEY", "sk-TESTONLY-serper") // privacy:allow synthetic test secret
	svc.deps.WebTools = newAdminTestWebTools(st)

	unknown, err := svc.TestWebToolProvider(ctx, connect.NewRequest(&adminv1.TestWebToolProviderRequest{
		Id: "no-such-provider", Query: "alpha",
	}))
	if err != nil {
		t.Fatalf("unknown id returned Connect error: %v", err)
	}
	if unknown.Msg.GetOk() || unknown.Msg.GetResult() != "" || !strings.Contains(unknown.Msg.GetMessage(), "no-such-provider") {
		t.Fatalf("unknown id response = %+v, want ok=false with clear message", unknown.Msg)
	}
	empty, err := svc.TestWebToolProvider(ctx, connect.NewRequest(&adminv1.TestWebToolProviderRequest{
		Id: "serper", Query: "   ",
	}))
	if err != nil {
		t.Fatalf("empty query returned Connect error: %v", err)
	}
	if empty.Msg.GetOk() || empty.Msg.GetResult() != "" || !strings.Contains(empty.Msg.GetMessage(), "No query provided") {
		t.Fatalf("empty query response = %+v, want ok=false with No query provided", empty.Msg)
	}
	if calls != 0 {
		t.Fatalf("upstream calls = %d, want 0 for unknown id and empty query", calls)
	}
}

func TestTestWebToolProviderErrorAndScrubbing(t *testing.T) {
	const secret = "sk-TESTONLY-scrub-me"          // privacy:allow synthetic test secret
	const otherSecret = "sk-TESTONLY-other-secret" // privacy:allow synthetic test secret
	up := fakeupstream.StartWithHandler(t, func(fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status: 401,
			Body:   map[string]any{"error": "rejected " + secret + " and " + otherSecret},
		}
	})
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_BASE_URL", up.URL())
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_API_KEY", secret)
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_BRAVE_API_KEY", otherSecret)
	svc.deps.WebTools = newAdminTestWebTools(st)

	resp, err := svc.TestWebToolProvider(ctx, connect.NewRequest(&adminv1.TestWebToolProviderRequest{
		Id: "serper", Query: "alpha", NumResults: 2,
	}))
	if err != nil {
		t.Fatalf("TestWebToolProvider: %v", err)
	}
	if resp.Msg.GetOk() || resp.Msg.GetResult() != "" || resp.Msg.GetMessage() == "" {
		t.Fatalf("provider error response = %+v, want ok=false with message and empty result", resp.Msg)
	}
	for _, leaked := range []string{secret, otherSecret} {
		if strings.Contains(resp.Msg.GetMessage(), leaked) {
			t.Fatalf("message leaked credential: %q", resp.Msg.GetMessage())
		}
	}
	if !strings.Contains(resp.Msg.GetMessage(), "401") {
		t.Fatalf("message = %q, want the upstream status for diagnosis", resp.Msg.GetMessage())
	}
}

func TestTestWebToolProviderTimeout(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(fakeupstream.CapturedRequest) *fakeupstream.Response {
		time.Sleep(80 * time.Millisecond)
		return &fakeupstream.Response{Status: 200, Body: map[string]any{"organic": []any{}}}
	})
	svc, st := seedConfigSvc(t)
	ctx := context.Background()
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_BASE_URL", up.URL())
	_ = st.SetConfigValue(ctx, "WEB_TOOLS_SERPER_API_KEY", "sk-TESTONLY-serper") // privacy:allow synthetic test secret
	_ = st.SetConfigValue(ctx, webaccess.KeySearchTimeoutMS, "1")
	svc.deps.WebTools = newAdminTestWebTools(st)

	resp, err := svc.TestWebToolProvider(ctx, connect.NewRequest(&adminv1.TestWebToolProviderRequest{
		Id: "serper", Query: "alpha",
	}))
	if err != nil {
		t.Fatalf("TestWebToolProvider: %v", err)
	}
	if resp.Msg.GetOk() || resp.Msg.GetResult() != "" || !strings.Contains(resp.Msg.GetMessage(), "timed out") {
		t.Fatalf("timeout response = %+v, want ok=false with timeout message", resp.Msg)
	}
}
