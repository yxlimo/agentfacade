package testharness_test

import (
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/fakeupstream"
)

// TestHTTPUpstreamErrorsFromFailedRequest pins the whole error-statistics
// chain: a failed inference request writes an upstream_status-bearing
// usage_event row that ListUpstreamErrors aggregates within the panel's
// default 24h window, with by_status and normalized message
func TestHTTPUpstreamErrorsFromFailedRequest(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status: 429,
			Body:   map[string]any{"error": map[string]any{"message": "rate limited", "request_id": "r1"}},
		}
	})
	gw := startGW(t, map[string]string{
		"FACADE_UPSTREAM_BASE":    up.URL(),
		"FACADE_UPSTREAM_DIALECT": "chat",
		"FACADE_UPSTREAM_API_KEY": "sk-TESTONLY-errors", // privacy:allow — synthetic test fixture
	})

	status, _, body := doJSON(t, "POST", gw.Base+"/v1/chat/completions", map[string]any{
		"model": "m-errors", "messages": []map[string]string{{"role": "user", "content": "hi"}},
	}, nil)
	if status != 429 {
		t.Fatalf("POST /v1/chat/completions = %d (%s), want 429", status, body)
	}

	client := adminClient(t, gw)
	resp, err := client.ListUpstreamErrors(t.Context(), connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
		Window: "24h",
	}))
	if err != nil {
		t.Fatalf("ListUpstreamErrors: %v", err)
	}
	msg := resp.Msg
	if len(msg.GetGroups()) == 0 || msg.GetTotal() == 0 {
		t.Fatalf("ListUpstreamErrors(24h) empty after a 429 failure: %+v", msg)
	}
	found := false
	for _, g := range msg.GetGroups() {
		if g.GetUpstreamStatus() == 429 && g.GetMessage() == `{"error":{"message":"rate limited"}}` {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("429 normalized group missing from %+v", msg.GetGroups())
	}
	byStatus := map[int32]int64{}
	for _, s := range msg.GetByStatus() {
		byStatus[s.GetUpstreamStatus()] = s.GetCount()
	}
	if byStatus[429] < 1 {
		t.Fatalf("by_status = %v, want 429 >= 1", byStatus)
	}
}
