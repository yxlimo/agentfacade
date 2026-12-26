package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// historySeedTarget inserts one platform + enabled account + key and returns
// the routing target Catalog would build for it.
func historySeedTarget(t *testing.T, st *store.Store, id, kind, baseURL string) pipeline.Target {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: baseURL, Kind: kind,
		Models:    `{"items":["m"]}`,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform %s: %v", id, err)
	}
	acct := id + "-acct"
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: acct, Platform: id, Alias: acct, Enabled: true, Weight: 10,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider %s: %v", acct, err)
	}
	if err := st.UpsertSecret(ctx, "key:provider:"+acct+":key", "api_key", `{"apiKey":"test-key"}`); err != nil {
		t.Fatalf("UpsertSecret %s: %v", acct, err)
	}
	row, found, err := st.GetProvider(ctx, acct)
	if err != nil || !found {
		t.Fatalf("GetProvider %s: found=%v err=%v", acct, found, err)
	}
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	return catalog.TargetForProvider(ctx, row)
}

func newHistoryGateway(t *testing.T, st *store.Store, sessions ResponseSessionStore, published map[string][]pipeline.Target) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	catalog.SetSeededPublished(published)
	upst := pipeline.Upstream{Base: "http://unused.invalid", Dialect: dialect.DialectResponses}
	if sessions == nil {
		sessions = st
	}
	srv := &Server{
		Pipe:                     &pipeline.Pipe{Upstream: upst},
		Upstream:                 upst,
		Routing:                  catalog,
		RoutingSelector:          pipeline.DefaultRoutingSelector(),
		ResponseSessions:         sessions,
		Store:                    st,
		ResponseHistoryEnabledOf: func(context.Context) bool { return true },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func historyFake(t *testing.T, contentType, body string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": contentType},
			Body:    body,
		}
	})
}

func historyChatFake(t *testing.T, reply string) *fakeupstream.Server {
	t.Helper()
	body := `{"id":"chatcmpl-up","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"` + reply + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`
	return historyFake(t, "application/json", body)
}

func historyAnthropicFake(t *testing.T, reply string) *fakeupstream.Server {
	t.Helper()
	body := `{"id":"msg_up","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"` + reply + `"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":2}}`
	return historyFake(t, "application/json", body)
}

func historyGeminiFake(t *testing.T, reply string) *fakeupstream.Server {
	t.Helper()
	body := `{"responseId":"gem_up","modelVersion":"m","candidates":[{"content":{"role":"model","parts":[{"text":"` + reply + `"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}`
	return historyFake(t, "application/json", body)
}

func historyParseTop(t *testing.T, body string) map[string]json.RawMessage {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("body not JSON object: %v (%s)", err, body)
	}
	return m
}

func historyHistoryItems(t *testing.T, raw string) []map[string]any {
	t.Helper()
	var items []map[string]any
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		t.Fatalf("history not JSON item array: %v (%s)", err, raw)
	}
	return items
}

func historyItemText(item map[string]any) (string, string) {
	role, _ := item["role"].(string)
	typ, _ := item["type"].(string)
	if role == "" && typ == "message" {
		role, _ = item["role"].(string)
	}
	text := ""
	switch c := item["content"].(type) {
	case string:
		text = c
	case []any:
		for _, cv := range c {
			if cm, ok := cv.(map[string]any); ok {
				if s, ok := cm["text"].(string); ok {
					text += s
				}
			}
		}
	}
	if text == "" {
		if s, ok := item["text"].(string); ok {
			text = s
		}
	}
	return role, text
}

func historySummaries(t *testing.T, raw string) []string {
	t.Helper()
	items := historyHistoryItems(t, raw)
	out := make([]string, 0, len(items))
	for _, item := range items {
		role, text := historyItemText(item)
		out = append(out, role+":"+text)
	}
	return out
}

func historyMessageTexts(t *testing.T, m map[string]json.RawMessage, key string) ([]string, []string) {
	t.Helper()
	raw, ok := m[key]
	if !ok {
		t.Fatalf("body missing %q: %v", key, m)
	}
	var arr []map[string]any
	if err := json.Unmarshal(raw, &arr); err != nil {
		t.Fatalf("%s not array: %v (%s)", key, err, raw)
	}
	var roles, texts []string
	for _, msg := range arr {
		role, _ := msg["role"].(string)
		if role == "" {
			role, _ = msg["role"].(string)
		}
		roles = append(roles, role)
		text := ""
		switch c := msg["content"].(type) {
		case string:
			text = c
		case []any:
			for _, cv := range c {
				if cm, ok := cv.(map[string]any); ok {
					if s, ok := cm["text"].(string); ok {
						text += s
					}
				}
			}
		case nil:
			if parts, ok := msg["parts"].([]any); ok {
				for _, pv := range parts {
					if pm, ok := pv.(map[string]any); ok {
						if s, ok := pm["text"].(string); ok {
							text += s
						}
					}
				}
			}
		}
		texts = append(texts, text)
	}
	return roles, texts
}

func historySSEJSON(t *testing.T, body string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data: "))
		if payload == "" || payload == "[DONE]" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(payload), &m); err != nil {
			t.Fatalf("SSE data not JSON: %v (%s)", err, payload)
		}
		out = append(out, m)
	}
	return out
}

func historyResponseIDFromJSON(t *testing.T, body string) string {
	t.Helper()
	m := historyParseTop(t, body)
	var id string
	if err := json.Unmarshal(m["id"], &id); err != nil {
		t.Fatalf("response id not string: %v (%s)", err, body)
	}
	return id
}

func TestResponsesToChatHistoryExpansionNonStream(t *testing.T) {
	st := openAggStore(t)
	up := historyChatFake(t, "chat-reply")
	target := historySeedTarget(t, st, "plat-chat", "openai", up.URL())
	gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"first question"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	id1 := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(id1, "resp_") || strings.Contains(id1, "chatcmpl") {
		t.Fatalf("turn1 response id = %q, want gateway resp_ id", id1)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("turn1 upstream requests = %d, want 1", len(reqs))
	}
	upBody1 := historyParseTop(t, reqs[0].Body)
	if _, has := upBody1["previous_response_id"]; has {
		t.Fatalf("turn1 upstream body carries previous_response_id: %s", reqs[0].Body)
	}
	_, texts1 := historyMessageTexts(t, upBody1, "messages")
	if len(texts1) != 1 || texts1[0] != "first question" {
		t.Fatalf("turn1 upstream messages = %v, want [first question]", texts1)
	}

	row1, found, err := st.GetResponseSession(context.Background(), id1)
	if err != nil || !found {
		t.Fatalf("turn1 session %q: found=%v err=%v", id1, found, err)
	}
	if row1.Dialect != "chat" || row1.PlatformID != "plat-chat" || row1.AccountID != "plat-chat-acct" || row1.PreviousResponseID != "" {
		t.Fatalf("turn1 row mismatch: %+v", row1)
	}
	if got := historySummaries(t, row1.History); strings.Join(got, ",") != "user:first question,assistant:chat-reply" {
		t.Fatalf("turn1 history = %v (raw %s), want user then assistant", got, row1.History)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"second question","previous_response_id":"`+id1+`"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	id2 := historyResponseIDFromJSON(t, string(body))
	if id2 == id1 || !strings.HasPrefix(id2, "resp_") {
		t.Fatalf("turn2 response id = %q, want fresh resp_ id", id2)
	}
	reqs = up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("turn2 upstream requests = %d, want 2", len(reqs))
	}
	upBody2 := historyParseTop(t, reqs[1].Body)
	if _, has := upBody2["previous_response_id"]; has {
		t.Fatalf("turn2 upstream body carries previous_response_id: %s", reqs[1].Body)
	}
	roles2, texts2 := historyMessageTexts(t, upBody2, "messages")
	if strings.Join(roles2, ",") != "user,assistant,user" {
		t.Fatalf("turn2 upstream roles = %v, want user,assistant,user (body %s)", roles2, reqs[1].Body)
	}
	if strings.Join(texts2, "|") != "first question|chat-reply|second question" {
		t.Fatalf("turn2 upstream texts = %v, want expanded first turn + current", texts2)
	}

	row2, found, err := st.GetResponseSession(context.Background(), id2)
	if err != nil || !found {
		t.Fatalf("turn2 session %q: found=%v err=%v", id2, found, err)
	}
	if row2.PreviousResponseID != id1 || row2.Dialect != "chat" {
		t.Fatalf("turn2 row mismatch: %+v", row2)
	}
	if got := historySummaries(t, row2.History); strings.Join(got, ",") != "user:first question,assistant:chat-reply,user:second question,assistant:chat-reply" {
		t.Fatalf("turn2 history = %v (raw %s), want full two-turn history", got, row2.History)
	}
}

func TestResponsesToChatHistoryExpansionStream(t *testing.T) {
	const chatSSE = "data: {\"id\":\"chatcmpl-stream\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"stream-reply\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-stream\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n" +
		"data: [DONE]\n\n"
	st := openAggStore(t)
	up := historyFake(t, "text/event-stream", chatSSE)
	target := historySeedTarget(t, st, "plat-chat-s", "openai", up.URL())
	gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"stream-first","stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("stream turn1 status = %d (%s), want 200", status, body)
	}
	events := historySSEJSON(t, string(body))
	var createdID, completedID string
	for _, ev := range events {
		switch ev["type"] {
		case "response.created", "response.in_progress":
			resp, _ := ev["response"].(map[string]any)
			id, _ := resp["id"].(string)
			if createdID == "" {
				createdID = id
			}
		case "response.completed":
			resp, _ := ev["response"].(map[string]any)
			completedID, _ = resp["id"].(string)
		}
	}
	if !strings.HasPrefix(createdID, "resp_") || createdID == completedID && completedID == "" {
		t.Fatalf("stream created id = %q, want gateway resp_ id (body %s)", createdID, body)
	}
	if completedID != createdID {
		t.Fatalf("stream completed id = %q, want created id %q", completedID, createdID)
	}
	if strings.Contains(createdID, "chatcmpl") {
		t.Fatalf("stream response id = %q must not reuse upstream chat id", createdID)
	}

	// The record must already be readable as soon as the client stream closed.
	row1, found, err := st.GetResponseSession(context.Background(), createdID)
	if err != nil || !found {
		t.Fatalf("stream turn1 session %q: found=%v err=%v", createdID, found, err)
	}
	if got := historySummaries(t, row1.History); strings.Join(got, ",") != "user:stream-first,assistant:stream-reply" {
		t.Fatalf("stream turn1 history = %v (raw %s)", got, row1.History)
	}
	if len(up.Requests()) != 1 {
		t.Fatalf("stream turn1 upstream requests = %d, want 1", len(up.Requests()))
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"stream-second","previous_response_id":"`+createdID+`","stream":true}`, nil)
	if status != http.StatusOK {
		t.Fatalf("stream turn2 status = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("stream turn2 upstream requests = %d, want 2", len(reqs))
	}
	upBody2 := historyParseTop(t, reqs[1].Body)
	if _, has := upBody2["previous_response_id"]; has {
		t.Fatalf("stream turn2 upstream body carries previous_response_id: %s", reqs[1].Body)
	}
	_, texts2 := historyMessageTexts(t, upBody2, "messages")
	if strings.Join(texts2, "|") != "stream-first|stream-reply|stream-second" {
		t.Fatalf("stream turn2 upstream texts = %v, want expanded history + current", texts2)
	}
	events = historySSEJSON(t, string(body))
	var id2 string
	for _, ev := range events {
		if ev["type"] == "response.completed" {
			resp, _ := ev["response"].(map[string]any)
			id2, _ = resp["id"].(string)
		}
	}
	if id2 == "" || id2 == createdID || !strings.HasPrefix(id2, "resp_") {
		t.Fatalf("stream turn2 completed id = %q, want fresh resp_ id", id2)
	}
	row2, found, err := st.GetResponseSession(context.Background(), id2)
	if err != nil || !found {
		t.Fatalf("stream turn2 session %q: found=%v err=%v", id2, found, err)
	}
	if got := historySummaries(t, row2.History); strings.Join(got, ",") != "user:stream-first,assistant:stream-reply,user:stream-second,assistant:stream-reply" {
		t.Fatalf("stream turn2 history = %v (raw %s)", got, row2.History)
	}
}

func TestResponsesToAnthropicHistoryExpansionNonStream(t *testing.T) {
	st := openAggStore(t)
	up := historyAnthropicFake(t, "claude-reply")
	target := historySeedTarget(t, st, "plat-claude", "anthropic", up.URL())
	gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"first for claude"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	id1 := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(id1, "resp_") {
		t.Fatalf("turn1 id = %q, want resp_", id1)
	}
	row1, found, err := st.GetResponseSession(context.Background(), id1)
	if err != nil || !found {
		t.Fatalf("turn1 session %q: found=%v err=%v", id1, found, err)
	}
	if row1.Dialect != "anthropic" {
		t.Fatalf("turn1 dialect = %q, want anthropic", row1.Dialect)
	}
	if got := historySummaries(t, row1.History); strings.Join(got, ",") != "user:first for claude,assistant:claude-reply" {
		t.Fatalf("turn1 history = %v (raw %s)", got, row1.History)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"second for claude","previous_response_id":"`+id1+`"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("turn2 upstream requests = %d, want 2", len(reqs))
	}
	upBody2 := historyParseTop(t, reqs[1].Body)
	if _, has := upBody2["previous_response_id"]; has {
		t.Fatalf("turn2 anthropic body carries previous_response_id: %s", reqs[1].Body)
	}
	roles, texts := historyMessageTexts(t, upBody2, "messages")
	if strings.Join(roles, ",") != "user,assistant,user" {
		t.Fatalf("turn2 anthropic roles = %v, want user,assistant,user (body %s)", roles, reqs[1].Body)
	}
	if strings.Join(texts, "|") != "first for claude|claude-reply|second for claude" {
		t.Fatalf("turn2 anthropic texts = %v, want first assistant + current", texts)
	}
	id2 := historyResponseIDFromJSON(t, string(body))
	row2, found, err := st.GetResponseSession(context.Background(), id2)
	if err != nil || !found {
		t.Fatalf("turn2 session %q: found=%v err=%v", id2, found, err)
	}
	if got := historySummaries(t, row2.History); strings.Join(got, ",") != "user:first for claude,assistant:claude-reply,user:second for claude,assistant:claude-reply" {
		t.Fatalf("turn2 history = %v (raw %s)", got, row2.History)
	}
}

func TestResponsesToGeminiHistoryExpansionNonStream(t *testing.T) {
	st := openAggStore(t)
	up := historyGeminiFake(t, "gemini-reply")
	target := historySeedTarget(t, st, "plat-gem", "gemini", up.URL())
	target.UpstreamModel = "m"
	gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"first for gem"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	id1 := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(id1, "resp_") {
		t.Fatalf("turn1 id = %q, want resp_", id1)
	}
	row1, found, err := st.GetResponseSession(context.Background(), id1)
	if err != nil || !found {
		t.Fatalf("turn1 session %q: found=%v err=%v", id1, found, err)
	}
	if row1.Dialect != "gemini" {
		t.Fatalf("turn1 dialect = %q, want gemini", row1.Dialect)
	}
	if got := historySummaries(t, row1.History); strings.Join(got, ",") != "user:first for gem,assistant:gemini-reply" {
		t.Fatalf("turn1 history = %v (raw %s)", got, row1.History)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"second for gem","previous_response_id":"`+id1+`"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("turn2 upstream requests = %d, want 2", len(reqs))
	}
	if !strings.HasSuffix(reqs[0].Path, "/v1beta/models/m:generateContent") {
		t.Fatalf("turn1 gemini path = %q, want /v1beta/models/m:generateContent", reqs[0].Path)
	}
	upBody2 := historyParseTop(t, reqs[1].Body)
	roles, texts := historyMessageTexts(t, upBody2, "contents")
	if strings.Join(roles, ",") != "user,model,user" {
		t.Fatalf("turn2 gemini roles = %v, want user,model,user (body %s)", roles, reqs[1].Body)
	}
	if strings.Join(texts, "|") != "first for gem|gemini-reply|second for gem" {
		t.Fatalf("turn2 gemini texts = %v, want first assistant + current", texts)
	}
	if strings.Contains(reqs[1].Body, "previous_response_id") {
		t.Fatalf("turn2 gemini body carries previous_response_id: %s", reqs[1].Body)
	}
	id2 := historyResponseIDFromJSON(t, string(body))
	row2, found, err := st.GetResponseSession(context.Background(), id2)
	if err != nil || !found {
		t.Fatalf("turn2 session %q: found=%v err=%v", id2, found, err)
	}
	if got := historySummaries(t, row2.History); strings.Join(got, ",") != "user:first for gem,assistant:gemini-reply,user:second for gem,assistant:gemini-reply" {
		t.Fatalf("turn2 history = %v (raw %s)", got, row2.History)
	}
}

func TestResponsesToResponsesExpandsLocalHistory(t *testing.T) {
	st := openAggStore(t)
	chatUp := historyChatFake(t, "chat-reply")
	chatTarget := historySeedTarget(t, st, "plat-chat-r", "openai", chatUp.URL())
	gwChat := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {chatTarget}})

	status, _, body := doReq(t, http.MethodPost, gwChat.URL+"/v1/responses",
		`{"model":"m","input":"first local"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("chat turn status = %d (%s), want 200", status, body)
	}
	localID := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(localID, "resp_") {
		t.Fatalf("chat turn id = %q, want resp_", localID)
	}

	respUp := responsesSessionFake(t, 200, "application/json",
		`{"id":"resp_resp_up_new","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"resp-reply"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`)
	respTarget := historySeedTarget(t, st, "plat-resp-r", "responses", respUp.URL())
	gwResp := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {respTarget}})

	status, _, body = doReq(t, http.MethodPost, gwResp.URL+"/v1/responses",
		`{"model":"m","input":"second via responses","previous_response_id":"`+localID+`"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("responses turn status = %d (%s), want 200", status, body)
	}
	if got := historyResponseIDFromJSON(t, string(body)); got != "resp_resp_up_new" {
		t.Fatalf("responses client id = %q, want upstream id resp_resp_up_new (must not be rewritten)", got)
	}
	reqs := respUp.Requests()
	if len(reqs) != 1 {
		t.Fatalf("responses upstream requests = %d, want 1", len(reqs))
	}
	upBody := historyParseTop(t, reqs[0].Body)
	if _, has := upBody["previous_response_id"]; has {
		t.Fatalf("expanded responses upstream body keeps previous_response_id: %s", reqs[0].Body)
	}
	var input []map[string]any
	if err := json.Unmarshal(upBody["input"], &input); err != nil {
		t.Fatalf("expanded input not array: %v (%s)", err, upBody["input"])
	}
	if len(input) != 3 {
		t.Fatalf("expanded input items = %d, want 3 (body %s)", len(input), reqs[0].Body)
	}
	var parts []string
	for _, it := range input {
		role, text := historyItemText(it)
		parts = append(parts, role+":"+text)
	}
	if strings.Join(parts, ",") != "user:first local,assistant:chat-reply,user:second via responses" {
		t.Fatalf("expanded responses input = %v, want local history + current", parts)
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_resp_up_new")
	if err != nil || !found {
		t.Fatalf("responses new session: found=%v err=%v", found, err)
	}
	if row.Dialect != "responses" || row.History != "" || row.PlatformID != "plat-resp-r" ||
		row.AccountID != "plat-resp-r-acct" || row.PreviousResponseID != localID {
		t.Fatalf("responses new row mismatch: %+v", row)
	}
}

func TestResponsesHistoryErrorsWithoutUpstream(t *testing.T) {
	t.Run("missing previous_response_id on chat target", func(t *testing.T) {
		st := openAggStore(t)
		up := historyChatFake(t, "nope")
		target := historySeedTarget(t, st, "plat-chat-e", "openai", up.URL())
		gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_missing"}`, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("status = %d (%s), want 400", status, body)
		}
		if !strings.Contains(string(body), "invalid_request_error") || !strings.Contains(string(body), "resp_missing") {
			t.Fatalf("body = %s, want invalid_request_error naming resp_missing", body)
		}
		if n := len(up.Requests()); n != 0 {
			t.Fatalf("upstream requests = %d, want 0", n)
		}
	})

	t.Run("responses-origin row switched to chat target", func(t *testing.T) {
		st := openAggStore(t)
		up := historyChatFake(t, "nope")
		target := historySeedTarget(t, st, "plat-chat-e2", "openai", up.URL())
		if err := st.UpsertResponseSession(context.Background(), store.ResponseSessionRow{
			ResponseID: "resp_remote_1", Dialect: "responses", History: "",
			PlatformID: "plat-other", AccountID: "acct-other",
		}); err != nil {
			t.Fatalf("seed response_session: %v", err)
		}
		gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_remote_1"}`, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("status = %d (%s), want 400", status, body)
		}
		if !strings.Contains(string(body), "invalid_request_error") || !strings.Contains(string(body), "acct-other") {
			t.Fatalf("body = %s, want explicit invalid_request_error naming the missing origin account", body)
		}
		if n := len(up.Requests()); n != 0 {
			t.Fatalf("upstream requests = %d, want 0 (must not reuse previous_response_id)", n)
		}
	})

	t.Run("responses-origin row switched to different responses target", func(t *testing.T) {
		st := openAggStore(t)
		up := responsesSessionFake(t, 200, "application/json", responsesSessionNonStreamBody)
		target := historySeedTarget(t, st, "plat-resp-e", "responses", up.URL())
		if err := st.UpsertResponseSession(context.Background(), store.ResponseSessionRow{
			ResponseID: "resp_remote_2", Dialect: "responses", History: "",
			PlatformID: "plat-other", AccountID: "acct-other",
		}); err != nil {
			t.Fatalf("seed response_session: %v", err)
		}
		gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_remote_2"}`, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("status = %d (%s), want 400", status, body)
		}
		if !strings.Contains(string(body), "invalid_request_error") {
			t.Fatalf("body = %s, want invalid_request_error", body)
		}
		if n := len(up.Requests()); n != 0 {
			t.Fatalf("responses upstream requests = %d, want 0", n)
		}
	})

	t.Run("corrupt local history", func(t *testing.T) {
		st := openAggStore(t)
		up := historyChatFake(t, "nope")
		target := historySeedTarget(t, st, "plat-chat-e3", "openai", up.URL())
		if err := st.UpsertResponseSession(context.Background(), store.ResponseSessionRow{
			ResponseID: "resp_corrupt", Dialect: "chat", History: "not-json",
			PlatformID: "plat-chat-e3", AccountID: "plat-chat-e3-acct",
		}); err != nil {
			t.Fatalf("seed response_session: %v", err)
		}
		gw := newHistoryGateway(t, st, nil, map[string][]pipeline.Target{"m": {target}})

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"m","input":"hi","previous_response_id":"resp_corrupt"}`, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("status = %d (%s), want 400", status, body)
		}
		if !strings.Contains(string(body), "corrupt") {
			t.Fatalf("body = %s, want corrupt history message", body)
		}
		if n := len(up.Requests()); n != 0 {
			t.Fatalf("upstream requests = %d, want 0", n)
		}
	})
}

type recordingResponseSessions struct {
	inner   ResponseSessionStore
	mu      sync.Mutex
	upserts []store.ResponseSessionRow
}

func (r *recordingResponseSessions) UpsertResponseSession(ctx context.Context, row store.ResponseSessionRow) error {
	r.mu.Lock()
	r.upserts = append(r.upserts, row)
	r.mu.Unlock()
	return r.inner.UpsertResponseSession(ctx, row)
}

func (r *recordingResponseSessions) GetResponseSession(ctx context.Context, id string) (store.ResponseSessionRow, bool, error) {
	return r.inner.GetResponseSession(ctx, id)
}

func (r *recordingResponseSessions) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.upserts)
}

func TestResponsesHistoryNotRecordedOnFailureInvalidOrEmptyStream(t *testing.T) {
	cases := []struct {
		name        string
		status      int
		contentType string
		body        string
		stream      bool
	}{
		{name: "upstream 500", status: 500, contentType: "application/json", body: `{"error":"boom"}`},
		{name: "invalid chat response", status: 200, contentType: "application/json", body: `{"id":`},
		{name: "empty stream", status: 200, contentType: "text/event-stream", body: "", stream: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := openAggStore(t)
			up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
				return &fakeupstream.Response{
					Status:  tc.status,
					Headers: map[string]string{"Content-Type": tc.contentType},
					Body:    tc.body,
				}
			})
			target := historySeedTarget(t, st, "plat-chat-f", "openai", up.URL())
			rec := &recordingResponseSessions{inner: st}
			gw := newHistoryGateway(t, st, rec, map[string][]pipeline.Target{"m": {target}})

			input := `{"model":"m","input":"fail me"`
			if tc.stream {
				input += `,"stream":true`
			}
			input += `}`
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses", input, nil)
			if tc.name == "empty stream" {
				if status != http.StatusOK {
					t.Fatalf("empty stream status = %d (%s), want 200 SSE", status, body)
				}
			} else if status == http.StatusOK {
				t.Fatalf("failed exchange status = 200 (body %s), want error", body)
			}
			if rec.count() != 0 {
				t.Fatalf("recording store got %d upserts after %s, want 0", rec.count(), tc.name)
			}
		})
	}
}

func TestResponsesHistoryBodyRewriteShapes(t *testing.T) {
	body := `{"model":"m","input":"hi","previous_response_id":"resp_prev","instructions":"sys","tools": [ { "type": "function", "name": "f" } ],"reasoning":{"effort":"high"},"store":false,"text":{"verbosity":"low"}}`
	rb, err := parseResponsesRequestBody([]byte(body))
	if err != nil {
		t.Fatalf("parse body: %v", err)
	}
	cur, err := rb.currentItems()
	if err != nil {
		t.Fatalf("current items: %v", err)
	}
	if len(cur) != 1 || !strings.Contains(string(cur[0]), `"role":"user"`) || !strings.Contains(string(cur[0]), `"input_text"`) {
		t.Fatalf("string input item = %s, want user message input_text", cur)
	}
	prior := []json.RawMessage{json.RawMessage(`{"type":"message","role":"assistant","content":[{"type":"output_text","text":"old"}]}`)}
	combined := append(append([]json.RawMessage{}, prior...), cur...)
	expanded, err := rewriteResponsesBody(rb, combined, true, rb.usedMessages)
	if err != nil {
		t.Fatalf("rewrite: %v", err)
	}
	got := string(expanded)
	if strings.Contains(got, "previous_response_id") {
		t.Fatalf("expanded body keeps previous_response_id: %s", got)
	}
	for _, rawField := range []string{
		`"instructions":"sys"`,
		`"tools": [ { "type": "function", "name": "f" } ]`,
		`"reasoning":{"effort":"high"}`,
		`"store":false`,
		`"text":{"verbosity":"low"}`,
	} {
		if !strings.Contains(got, rawField) {
			t.Fatalf("expanded body lost raw top-level field %s: %s", rawField, got)
		}
	}
	m := historyParseTop(t, got)
	var items []map[string]any
	if err := json.Unmarshal(m["input"], &items); err != nil {
		t.Fatalf("expanded input not array: %v (%s)", err, m["input"])
	}
	if len(items) != 2 {
		t.Fatalf("expanded input len = %d, want prior + current", len(items))
	}
	r0, t0 := historyItemText(items[0])
	r1, t1 := historyItemText(items[1])
	if r0 != "assistant" || t0 != "old" || r1 != "user" || t1 != "hi" {
		t.Fatalf("expanded items = %s:%s / %s:%s", r0, t0, r1, t1)
	}

	t.Run("messages fallback is extracted and deleted", func(t *testing.T) {
		b := `{"model":"m","messages":"legacy text","previous_response_id":"resp_prev"}`
		rb, err := parseResponsesRequestBody([]byte(b))
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		cur, err := rb.currentItems()
		if err != nil || len(cur) != 1 {
			t.Fatalf("messages currentItems = %v err=%v, want one item", cur, err)
		}
		expanded, err := rewriteResponsesBody(rb, cur, true, rb.usedMessages)
		if err != nil {
			t.Fatalf("rewrite: %v", err)
		}
		got := string(expanded)
		if strings.Contains(got, `"messages"`) || strings.Contains(got, "previous_response_id") {
			t.Fatalf("expanded body keeps messages/previous_response_id: %s", got)
		}
		m := historyParseTop(t, got)
		var items []map[string]any
		if err := json.Unmarshal(m["input"], &items); err != nil || len(items) != 1 {
			t.Fatalf("messages fallback input = %s err=%v", m["input"], err)
		}
		role, text := historyItemText(items[0])
		if role != "user" || text != "legacy text" {
			t.Fatalf("messages fallback item = %s:%s", role, text)
		}
	})

	t.Run("single object input stays one item", func(t *testing.T) {
		item := `{"type":"message","role":"assistant","content":"kept-object"}`
		b := `{"model":"m","input":` + item + `}`
		rb, err := parseResponsesRequestBody([]byte(b))
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		cur, err := rb.currentItems()
		if err != nil || len(cur) != 1 {
			t.Fatalf("object currentItems = %v err=%v, want one", cur, err)
		}
		got := string(cur[0])
		if got != item {
			t.Fatalf("object item = %s, want raw preserved %s", got, item)
		}
	})

	t.Run("array input items preserved", func(t *testing.T) {
		b := `{"model":"m","input":[{"type":"message","role":"user","content":"a"},{"type":"message","role":"user","content":"b"}]}`
		rb, err := parseResponsesRequestBody([]byte(b))
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		cur, err := rb.currentItems()
		if err != nil || len(cur) != 2 {
			t.Fatalf("array currentItems = %v err=%v, want two", cur, err)
		}
	})
}

func TestResponsesHistoryStaticPathExpandsAndRecords(t *testing.T) {
	st := openAggStore(t)
	up := historyChatFake(t, "static-reply")
	upst := pipeline.Upstream{Base: up.URL(), Dialect: dialect.DialectChat}
	srv := &Server{
		Pipe:                     &pipeline.Pipe{Upstream: upst},
		Upstream:                 upst,
		ResponseSessions:         st,
		ResponseHistoryEnabledOf: func(context.Context) bool { return true },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"static-first"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	id1 := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(id1, "resp_") {
		t.Fatalf("turn1 id = %q, want resp_", id1)
	}
	row1, found, err := st.GetResponseSession(context.Background(), id1)
	if err != nil || !found {
		t.Fatalf("static turn1 session %q: found=%v err=%v", id1, found, err)
	}
	if row1.Dialect != "chat" || row1.PlatformID != "" || row1.AccountID != "" {
		t.Fatalf("static turn1 row mismatch: %+v", row1)
	}
	if got := historySummaries(t, row1.History); strings.Join(got, ",") != "user:static-first,assistant:static-reply" {
		t.Fatalf("static turn1 history = %v", got)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"static-second","previous_response_id":"`+id1+`"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	reqs := up.Requests()
	if len(reqs) != 2 {
		t.Fatalf("static turn2 upstream requests = %d, want 2", len(reqs))
	}
	_, texts := historyMessageTexts(t, historyParseTop(t, reqs[1].Body), "messages")
	if strings.Join(texts, "|") != "static-first|static-reply|static-second" {
		t.Fatalf("static turn2 upstream texts = %v", texts)
	}
}

func TestResponsesEventsWithIDSynthesizesKStart(t *testing.T) {
	events := responsesEventsWithID([]ir.Event{{Kind: ir.KText, Text: "hello"}}, "resp_minted", "m")
	if len(events) != 2 || events[0].Kind != ir.KStart || events[0].MsgID != "resp_minted" {
		t.Fatalf("events = %+v, want synthesized KStart with minted id", events)
	}
	empty := responsesEventsWithID(nil, "resp_empty", "m")
	if len(empty) != 1 || empty[0].Kind != ir.KStart || empty[0].MsgID != "resp_empty" {
		t.Fatalf("empty events = %+v, want synthesized KStart", empty)
	}
	replaced := responsesEventsWithID([]ir.Event{
		{Kind: ir.KStart, MsgID: "chatcmpl-1", Model: "m"},
		{Kind: ir.KText, Text: "hi"},
	}, "resp_new", "m")
	if replaced[0].Kind != ir.KStart || replaced[0].MsgID != "resp_new" {
		t.Fatalf("replaced KStart = %+v, want minted id", replaced[0])
	}
}

func TestResponsesHistoryFallbackRecordsOnlySuccessfulTarget(t *testing.T) {
	st := openAggStore(t)
	failUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  500,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    `{"error":"boom"}`,
		}
	})
	okUp := historyChatFake(t, "fallback-reply")
	failTarget := historySeedTarget(t, st, "plat-fail", "openai", failUp.URL())
	okTarget := historySeedTarget(t, st, "plat-ok", "openai", okUp.URL())
	failTarget.Weight = 20
	okTarget.Weight = 10
	rec := &recordingResponseSessions{inner: st}
	gw := newHistoryGateway(t, st, rec, map[string][]pipeline.Target{"m": {failTarget, okTarget}})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m","input":"fallback-turn"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s), want 200 after fallback", status, body)
	}
	if len(failUp.Requests()) != 3 || len(okUp.Requests()) != 1 {
		t.Fatalf("requests fail=%d ok=%d, want fail=3 (first + 2 transient retries) ok=1", len(failUp.Requests()), len(okUp.Requests()))
	}
	rec.mu.Lock()
	rows := append([]store.ResponseSessionRow(nil), rec.upserts...)
	rec.mu.Unlock()
	if len(rows) != 1 {
		t.Fatalf("recorded rows = %d, want 1 (only successful attempt)", len(rows))
	}
	if rows[0].PlatformID != "plat-ok" || rows[0].AccountID != "plat-ok-acct" || rows[0].Dialect != "chat" {
		t.Fatalf("recorded row target = %+v, want successful plat-ok target", rows[0])
	}
	if rows[0].ResponseID != historyResponseIDFromJSON(t, string(body)) {
		t.Fatalf("recorded id %q != client id %q", rows[0].ResponseID, historyResponseIDFromJSON(t, string(body)))
	}
	if got := historySummaries(t, rows[0].History); strings.Join(got, ",") != "user:fallback-turn,assistant:fallback-reply" {
		t.Fatalf("recorded history = %v", got)
	}
}
