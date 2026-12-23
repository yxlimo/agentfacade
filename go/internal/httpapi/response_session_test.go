package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

func newResponseSessionGateway(t *testing.T, st *store.Store, upBase string) *httptest.Server {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "plat-rs", Label: "plat-rs", BaseURL: upBase, Kind: "responses",
		Models:    `{"items":["m"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed platform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-rs", Platform: "plat-rs", Alias: "acct-rs", Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:acct-rs:key", "api_key", `{"apiKey":"test-key"}`); err != nil {
		t.Fatalf("seed secret: %v", err)
	}
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	provs, err := st.ListProviders(ctx)
	if err != nil {
		t.Fatalf("ListProviders: %v", err)
	}
	catalog.SetSeededPublished(map[string][]pipeline.Target{
		"m": catalog.TargetsForProviders(ctx, provs),
	})
	upst := pipeline.Upstream{Base: upBase, Dialect: dialect.DialectResponses}
	srv := &Server{
		Pipe:             &pipeline.Pipe{Upstream: upst},
		Upstream:         upst,
		Routing:          catalog,
		RoutingSelector:  pipeline.DefaultRoutingSelector(),
		ResponseSessions: st,
		Store:            st,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func responsesSessionFake(t *testing.T, status int, contentType, body string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  status,
			Headers: map[string]string{"Content-Type": contentType},
			Body:    body,
		}
	})
}

const responsesSessionNonStreamBody = `{"id":"resp_up_1","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`

func TestResponsesPreviousResponseIDNonStreamPassthroughAndRecord(t *testing.T) {
	st := openAggStore(t)
	up := responsesSessionFake(t, 200, "application/json", responsesSessionNonStreamBody)
	gw := newResponseSessionGateway(t, st, up.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"hi","previous_response_id":"resp_prev_1","store":false}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /v1/responses = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(reqs[0].Body), &got); err != nil {
		t.Fatalf("upstream body not JSON: %v (%s)", err, reqs[0].Body)
	}
	if got["previous_response_id"] != "resp_prev_1" {
		t.Fatalf("upstream previous_response_id = %v, want resp_prev_1 (body %s)", got["previous_response_id"], reqs[0].Body)
	}
	if v, ok := got["store"].(bool); !ok || v {
		t.Fatalf("upstream store = %v (present=%v), want false (body %s)", got["store"], ok, reqs[0].Body)
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_up_1")
	if err != nil || !found {
		t.Fatalf("response_session resp_up_1: found=%v err=%v", found, err)
	}
	if row.PreviousResponseID != "resp_prev_1" || row.PlatformID != "plat-rs" ||
		row.AccountID != "acct-rs" || row.Dialect != "responses" || row.History != "" {
		t.Fatalf("response_session row mismatch: %+v", row)
	}
	if row.CreatedAt.IsZero() || row.UpdatedAt.IsZero() {
		t.Fatalf("response_session timestamps should be set: %+v", row)
	}
}

const responsesSessionSSE = "" +
	"event: response.created\n" +
	`data: {"type":"response.created","response":{"id":"resp_up_stream","object":"response","model":"m","status":"in_progress","output":[]}}` + "\n\n" +
	"event: response.output_item.added\n" +
	`data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}` + "\n\n" +
	"event: response.content_part.added\n" +
	`data: {"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}` + "\n\n" +
	"event: response.output_text.delta\n" +
	`data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"hi"}` + "\n\n" +
	"event: response.output_text.done\n" +
	`data: {"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"hi"}` + "\n\n" +
	"event: response.content_part.done\n" +
	`data: {"type":"response.content_part.done","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"hi"}}` + "\n\n" +
	"event: response.output_item.done\n" +
	`data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}}` + "\n\n" +
	"event: response.completed\n" +
	`data: {"type":"response.completed","response":{"id":"resp_up_stream","object":"response","model":"m","status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}}` + "\n\n"

func TestResponsesPreviousResponseIDStreamPassthroughAndRecord(t *testing.T) {
	st := openAggStore(t)
	up := responsesSessionFake(t, 200, "text/event-stream", responsesSessionSSE)
	gw := newResponseSessionGateway(t, st, up.URL())

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"hi","stream":true,"previous_response_id":"resp_prev_stream","store":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /v1/responses stream = %d (%s), want 200", status, body)
	}
	if !strings.Contains(string(body), "resp_up_stream") {
		t.Fatalf("client SSE body = %s, want streamed response id resp_up_stream", body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream got %d requests, want 1", len(reqs))
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(reqs[0].Body), &got); err != nil {
		t.Fatalf("upstream body not JSON: %v (%s)", err, reqs[0].Body)
	}
	if got["previous_response_id"] != "resp_prev_stream" {
		t.Fatalf("upstream previous_response_id = %v, want resp_prev_stream (body %s)", got["previous_response_id"], reqs[0].Body)
	}
	if v, ok := got["store"].(bool); !ok || !v {
		t.Fatalf("upstream store = %v (present=%v), want true (body %s)", got["store"], ok, reqs[0].Body)
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_up_stream")
	if err != nil || !found {
		t.Fatalf("response_session resp_up_stream: found=%v err=%v", found, err)
	}
	if row.PreviousResponseID != "resp_prev_stream" || row.PlatformID != "plat-rs" ||
		row.AccountID != "acct-rs" || row.Dialect != "responses" || row.History != "" {
		t.Fatalf("response_session row mismatch: %+v", row)
	}
}

func TestResponsesSessionNotRecordedOnFailureOrEmptyID(t *testing.T) {
	t.Run("upstream failure", func(t *testing.T) {
		st := openAggStore(t)
		up := responsesSessionFake(t, 500, "application/json", `{"id":"resp_fail","error":"boom"}`)
		gw := newResponseSessionGateway(t, st, up.URL())

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_prev_fail"}`, nil)
		if status == http.StatusOK {
			t.Fatalf("failed upstream must not answer 200 (body %s)", body)
		}
		if _, found, err := st.GetResponseSession(context.Background(), "resp_fail"); err != nil || found {
			t.Fatalf("failed exchange must not be recorded: found=%v err=%v", found, err)
		}
	})

	t.Run("empty response id", func(t *testing.T) {
		st := openAggStore(t)
		up := responsesSessionFake(t, 200, "application/json",
			`{"id":"","model":"m","output":[],"status":"completed"}`)
		gw := newResponseSessionGateway(t, st, up.URL())

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_prev_empty"}`, nil)
		if status != http.StatusOK {
			t.Fatalf("POST /v1/responses = %d (%s), want 200", status, body)
		}
		if _, found, err := st.GetResponseSession(context.Background(), ""); err != nil || found {
			t.Fatalf("empty response id must not be recorded: found=%v err=%v", found, err)
		}
	})
}

func TestAdminLogoutAndDeleteClearResponseSessions(t *testing.T) {
	st := openAggStore(t)
	ctx := context.Background()
	now := time.Now()
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-rs", Platform: "plat-rs", Alias: "acct-rs", Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	svc := admin.NewService(admin.Server{Providers: st})
	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_logout", PlatformID: "plat-rs", AccountID: "acct-rs", Dialect: "responses",
	}); err != nil {
		t.Fatalf("seed resp_logout: %v", err)
	}
	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_other", PlatformID: "plat-other", AccountID: "acct-other", Dialect: "responses",
	}); err != nil {
		t.Fatalf("seed resp_other: %v", err)
	}
	if _, err := svc.LogoutAccount(ctx, connect.NewRequest(&adminv1.LogoutAccountRequest{AccountId: "acct-rs"})); err != nil {
		t.Fatalf("LogoutAccount: %v", err)
	}
	if _, found, err := st.GetResponseSession(ctx, "resp_logout"); err != nil || found {
		t.Fatalf("LogoutAccount must clear response_session: found=%v err=%v", found, err)
	}
	if _, found, err := st.GetResponseSession(ctx, "resp_other"); err != nil || !found {
		t.Fatalf("LogoutAccount must leave other accounts' sessions: found=%v err=%v", found, err)
	}

	if err := st.UpsertResponseSession(ctx, store.ResponseSessionRow{
		ResponseID: "resp_delete", PlatformID: "plat-rs", AccountID: "acct-rs", Dialect: "responses",
	}); err != nil {
		t.Fatalf("seed resp_delete: %v", err)
	}
	if _, err := svc.DeleteAccount(ctx, connect.NewRequest(&adminv1.DeleteAccountRequest{Id: "acct-rs"})); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	if _, found, err := st.GetResponseSession(ctx, "resp_delete"); err != nil || found {
		t.Fatalf("DeleteAccount must clear response_session: found=%v err=%v", found, err)
	}
}
