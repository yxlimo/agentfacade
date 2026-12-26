package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

const (
	phase3OriginInputItem  = `{"type":"message","role":"user","content":[{"type":"input_text","text":"first question"}],"id":"msg_in_1","custom_in":"keep-in"}`
	phase3OriginOutputItem = `{"type":"message","role":"assistant","content":[{"type":"output_text","text":"origin reply"}],"id":"msg_out_1","custom_out":"keep-out"}`
	phase3OriginResponse   = `{"id":"resp_origin","object":"response","model":"m","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"first question"}]}],"output":[` + phase3OriginOutputItem + `],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`
)

func phase3Platform(t *testing.T, st *store.Store, id, kind, baseURL, headers string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(context.Background(), store.PlatformRow{
		RouteAddress: id, Label: id, BaseURL: baseURL, Kind: kind, Models: `{"items":["m"]}`,
		Headers: headers, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", id, err)
	}
}

func phase3Account(t *testing.T, st *store.Store, id, platform string, weight int, key string) {
	t.Helper()
	now := time.Now()
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: id, Platform: platform, Alias: id, Enabled: true, Weight: weight,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
	if err := st.UpsertSecret(context.Background(), "key:provider:"+id+":key", "api_key",
		fmt.Sprintf(`{"apiKey":%q}`, key)); err != nil {
		t.Fatalf("upsert secret %s: %v", id, err)
	}
}

func phase3TargetFor(t *testing.T, st *store.Store, accountID string) pipeline.Target {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	row, found, err := st.GetProvider(context.Background(), accountID)
	if err != nil || !found {
		t.Fatalf("GetProvider %s: found=%v err=%v", accountID, found, err)
	}
	return catalog.TargetForProvider(context.Background(), row)
}

func newPhase3Gateway(t *testing.T, st *store.Store, published map[string][]pipeline.Target) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	if published != nil {
		catalog.SetSeededPublished(published)
	}
	upst := pipeline.Upstream{Base: "http://unused.invalid", Dialect: dialect.DialectResponses}
	srv := &Server{
		Pipe:                     &pipeline.Pipe{Upstream: upst},
		Upstream:                 upst,
		Routing:                  catalog,
		RoutingSelector:          pipeline.DefaultRoutingSelector(),
		ResponseSessions:         st,
		Store:                    st,
		ResponseHistoryEnabledOf: func(context.Context) bool { return true },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func phase3Header(req fakeupstream.CapturedRequest, name string) string {
	for k, v := range req.Headers {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

func phase3JSONResponse(body string) *fakeupstream.Response {
	return &fakeupstream.Response{
		Status:  200,
		Headers: map[string]string{"Content-Type": "application/json"},
		Body:    body,
	}
}

func phase3InputItemsList(data string, hasMore bool, lastID string) string {
	return fmt.Sprintf(`{"object":"list","data":[%s],"first_id":"","last_id":%q,"has_more":%t}`, data, lastID, hasMore)
}

func phase3InputSummaries(t *testing.T, body string) []string {
	t.Helper()
	top := historyParseTop(t, body)
	raw, ok := top["input"]
	if !ok {
		t.Fatalf("body missing input: %s", body)
	}
	var items []map[string]any
	if err := json.Unmarshal(raw, &items); err != nil {
		t.Fatalf("body input is not an array: %v (%s)", err, raw)
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		role, text := historyItemText(item)
		out = append(out, role+":"+text)
	}
	return out
}

func phase3Field(t *testing.T, raw []byte, field string) string {
	t.Helper()
	top := historyParseTop(t, string(raw))
	v, ok := top[field]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		t.Fatalf("field %s not string: %v (%s)", field, err, v)
	}
	return s
}

func phase3SeedRow(t *testing.T, st *store.Store, id, platformID, accountID, dialectName, history string) {
	t.Helper()
	if err := st.UpsertResponseSession(context.Background(), store.ResponseSessionRow{
		ResponseID: id, PlatformID: platformID, AccountID: accountID,
		Dialect: dialectName, History: history,
	}); err != nil {
		t.Fatalf("seed response_session %s: %v", id, err)
	}
}

func phase3TargetResponsesFake(t *testing.T, id string) *fakeupstream.Server {
	t.Helper()
	return fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Method != http.MethodPost || req.Path != "/responses" {
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected target request"}`}
		}
		return phase3JSONResponse(fmt.Sprintf(
			`{"id":%q,"object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"target reply"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`,
			id))
	})
}

// 切平台 Responses→Responses：原平台账户 A 的 key 拉历史（含平台头/客户端头/
// 归属头），平台 2 账户 B 收到展开后的完整 input，客户端拿到平台 2 的响应 id，
// 新会话行指向平台 2/账户 B。
func TestResponsesHistoryPhase3CrossPlatformResponses(t *testing.T) {
	st := openAggStore(t)
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		switch {
		case req.Method == http.MethodPost && req.Path == "/responses":
			return phase3JSONResponse(phase3OriginResponse)
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin/input_items":
			return phase3JSONResponse(phase3InputItemsList(phase3OriginInputItem, false, "msg_in_1"))
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin":
			return phase3JSONResponse(phase3OriginResponse)
		default:
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected origin request"}`}
		}
	})
	targetFake := phase3TargetResponsesFake(t, "resp_target_2")

	phase3Platform(t, st, "plat-one", "responses", origin.URL(), `[{"name":"x-platform-tag","value":"plat-one"}]`)
	phase3Account(t, st, "acct-one", "plat-one", 10, "key-one")
	phase3Platform(t, st, "plat-two", "responses", targetFake.URL(), "")
	phase3Account(t, st, "acct-two", "plat-two", 10, "key-two")
	gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
		"origin-model": {phase3TargetFor(t, st, "acct-one")},
		"target-model": {phase3TargetFor(t, st, "acct-two")},
	})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"origin-model","input":"first question"}`,
		map[string]string{"x-client-custom": "forwarded-value", "Authorization": "Bearer client-secret-must-not-leak"}) // privacy:allow — 编造的样例
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	if id := historyResponseIDFromJSON(t, string(body)); id != "resp_origin" {
		t.Fatalf("turn1 response id = %q, want resp_origin", id)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"target-model","input":"second question","previous_response_id":"resp_origin"}`,
		map[string]string{"x-client-custom": "forwarded-value"})
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	if id := historyResponseIDFromJSON(t, string(body)); id != "resp_target_2" {
		t.Fatalf("turn2 client response id = %q, want platform2 upstream id resp_target_2", id)
	}

	originCaptured := origin.Requests()
	// Origin got exactly one POST (turn1) and two GETs (response + input_items).
	var getItems, getResponse *fakeupstream.CapturedRequest
	var getPaths []string
	postCount := 0
	for i := range originCaptured {
		r := originCaptured[i]
		switch r.Method {
		case http.MethodPost:
			postCount++
		case http.MethodGet:
			getPaths = append(getPaths, r.Path)
			switch r.Path {
			case "/responses/resp_origin/input_items":
				getItems = &originCaptured[i]
			case "/responses/resp_origin":
				getResponse = &originCaptured[i]
			}
		}
	}
	if postCount != 1 || getItems == nil || getResponse == nil || len(originCaptured) != 3 {
		t.Fatalf("origin requests = %d (posts=%d items=%v response=%v), want 1 POST + 2 GETs",
			len(originCaptured), postCount, getItems != nil, getResponse != nil)
	}
	if len(getPaths) != 2 || getPaths[0] != "/responses/resp_origin" || getPaths[1] != "/responses/resp_origin/input_items" {
		t.Fatalf("origin GET order = %v, want response object then input_items", getPaths)
	}
	for _, r := range []fakeupstream.CapturedRequest{*getItems, *getResponse} {
		if got := phase3Header(r, "Authorization"); got != "Bearer key-one" {
			t.Fatalf("origin GET %s Authorization = %q, want origin account key Bearer key-one", r.Path, got)
		}
		if got := phase3Header(r, "X-Account-Id"); got != "acct-one" {
			t.Fatalf("origin GET %s x-account-id = %q, want acct-one", r.Path, got)
		}
		if got := phase3Header(r, "X-Platform-Tag"); got != "plat-one" {
			t.Fatalf("origin GET %s platform header template = %q, want plat-one", r.Path, got)
		}
		if got := phase3Header(r, "X-Client-Custom"); got != "forwarded-value" {
			t.Fatalf("origin GET %s client passthrough header = %q, want forwarded-value", r.Path, got)
		}
		if strings.Contains(phase3Header(r, "Authorization"), "client-secret") {
			t.Fatalf("origin GET %s leaked client Authorization", r.Path)
		}
		if phase3Header(r, "X-Request-Id") == "" {
			t.Fatalf("origin GET %s missing attribution x-request-id", r.Path)
		}
	}

	targetReqs := targetFake.Requests()
	if len(targetReqs) != 1 {
		t.Fatalf("target platform requests = %d, want 1", len(targetReqs))
	}
	post := targetReqs[0]
	if post.Method != http.MethodPost || post.Path != "/responses" {
		t.Fatalf("target request = %s %s, want POST /responses", post.Method, post.Path)
	}
	if got := phase3Header(post, "Authorization"); got != "Bearer key-two" {
		t.Fatalf("target POST Authorization = %q, want current account key Bearer key-two", got)
	}
	if got := phase3Header(post, "X-Account-Id"); got != "acct-two" {
		t.Fatalf("target POST x-account-id = %q, want acct-two", got)
	}
	top := historyParseTop(t, post.Body)
	if _, has := top["previous_response_id"]; has {
		t.Fatalf("target POST body kept previous_response_id: %s", post.Body)
	}
	gotSummaries := strings.Join(phase3InputSummaries(t, post.Body), ",")
	if gotSummaries != "user:first question,assistant:origin reply,user:second question" {
		t.Fatalf("target POST input = %s, want origin input+output then current", gotSummaries)
	}
	// Raw item fields from the origin survive untouched.
	var rawItems []map[string]json.RawMessage
	if err := json.Unmarshal(top["input"], &rawItems); err != nil {
		t.Fatalf("target input raw parse: %v", err)
	}
	if string(rawItems[0]["custom_in"]) != `"keep-in"` || string(rawItems[0]["id"]) != `"msg_in_1"` {
		t.Fatalf("origin input item raw fields lost: %s", top["input"])
	}
	if string(rawItems[1]["custom_out"]) != `"keep-out"` || string(rawItems[1]["id"]) != `"msg_out_1"` {
		t.Fatalf("origin output item raw fields lost: %s", top["input"])
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_target_2")
	if err != nil || !found {
		t.Fatalf("new session resp_target_2: found=%v err=%v", found, err)
	}
	if row.PlatformID != "plat-two" || row.AccountID != "acct-two" ||
		row.Dialect != "responses" || row.History != "" || row.PreviousResponseID != "resp_origin" {
		t.Fatalf("new session row mismatch: %+v", row)
	}
}

// 切账号同平台：账户 A 首轮产出 resp_origin 后被禁用；第二轮走账户 B，但
// 拉历史仍用账户 A 的 key（TargetForProvider 绕过 enabled 过滤），POST 用 B。
func TestResponsesHistoryPhase3SamePlatformAccountSwitch(t *testing.T) {
	st := openAggStore(t)
	swapUp := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Method == http.MethodPost && req.Path == "/responses" {
			if phase3Header(req, "Authorization") == "Bearer key-b" {
				return phase3JSONResponse(`{"id":"resp_swap_target","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"swap reply"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`)
			}
			return phase3JSONResponse(phase3OriginResponse)
		}
		if req.Method == http.MethodGet && req.Path == "/responses/resp_origin/input_items" {
			return phase3JSONResponse(phase3InputItemsList(phase3OriginInputItem, false, "msg_in_1"))
		}
		if req.Method == http.MethodGet && req.Path == "/responses/resp_origin" {
			return phase3JSONResponse(phase3OriginResponse)
		}
		return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected swap request"}`}
	})

	phase3Platform(t, st, "plat-swap", "responses", swapUp.URL(), "")
	phase3Account(t, st, "acct-swap-a", "plat-swap", 20, "key-a")
	phase3Account(t, st, "acct-swap-b", "plat-swap", 10, "key-b")
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "m-swap", DisplayName: "m-swap", Enabled: true, Strategy: "fallback",
		Targets: []store.AggregateTargetRow{{Group: "plat-swap", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	gw := newPhase3Gateway(t, st, nil)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m-swap","input":"first question"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	if id := historyResponseIDFromJSON(t, string(body)); id != "resp_origin" {
		t.Fatalf("turn1 id = %q, want resp_origin", id)
	}
	// Disable account A so turn 2 must select account B on the same platform.
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: "acct-swap-a", Platform: "plat-swap", Alias: "acct-swap-a", Enabled: false, Weight: 20,
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("disable acct-swap-a: %v", err)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"m-swap","input":"second question","previous_response_id":"resp_origin"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	if id := historyResponseIDFromJSON(t, string(body)); id != "resp_swap_target" {
		t.Fatalf("turn2 id = %q, want resp_swap_target", id)
	}

	swapRequests := swapUp.Requests()
	var originGETs, posts int
	var getPaths []string
	for _, r := range swapRequests {
		if r.Method == http.MethodGet {
			originGETs++
			getPaths = append(getPaths, r.Path)
			if got := phase3Header(r, "Authorization"); got != "Bearer key-a" {
				t.Fatalf("origin GET %s Authorization = %q, want disabled origin account A key Bearer key-a", r.Path, got)
			}
			if got := phase3Header(r, "X-Account-Id"); got != "acct-swap-a" {
				t.Fatalf("origin GET %s x-account-id = %q, want acct-swap-a", r.Path, got)
			}
			continue
		}
		if r.Method == http.MethodPost {
			posts++
			if posts == 1 {
				if got := phase3Header(r, "Authorization"); got != "Bearer key-a" {
					t.Fatalf("turn1 POST Authorization = %q, want Bearer key-a", got)
				}
				continue
			}
			if got := phase3Header(r, "Authorization"); got != "Bearer key-b" {
				t.Fatalf("turn2 POST Authorization = %q, want Bearer key-b (same platform account B)", got)
			}
			if got := phase3Header(r, "X-Account-Id"); got != "acct-swap-b" {
				t.Fatalf("turn2 POST x-account-id = %q, want acct-swap-b", got)
			}
			top := historyParseTop(t, r.Body)
			if _, has := top["previous_response_id"]; has {
				t.Fatalf("turn2 POST body kept previous_response_id: %s", r.Body)
			}
			if got := strings.Join(phase3InputSummaries(t, r.Body), ","); got != "user:first question,assistant:origin reply,user:second question" {
				t.Fatalf("turn2 POST input = %s, want expanded origin history + current", got)
			}
		}
	}
	if originGETs != 2 {
		t.Fatalf("origin GET count = %d, want 2 (response + input_items)", originGETs)
	}
	if len(getPaths) != 2 || getPaths[0] != "/responses/resp_origin" || getPaths[1] != "/responses/resp_origin/input_items" {
		t.Fatalf("origin GET order = %v, want response object then input_items", getPaths)
	}
	if posts != 2 {
		t.Fatalf("POST count = %d, want 2 (turn1 A + turn2 B)", posts)
	}

	row, found, err := st.GetResponseSession(context.Background(), "resp_swap_target")
	if err != nil || !found {
		t.Fatalf("new session resp_swap_target: found=%v err=%v", found, err)
	}
	if row.PlatformID != "plat-swap" || row.AccountID != "acct-swap-b" ||
		row.Dialect != "responses" || row.PreviousResponseID != "resp_origin" || row.History != "" {
		t.Fatalf("new session row mismatch: %+v", row)
	}
}

// 切到非 Responses 目标：先拉原平台历史，Chat 收到完整 user/assistant/user
// messages 且无 previous_response_id；客户端拿到 minted resp_ id，历史行 dialect=chat。
func TestResponsesHistoryPhase3ToChatTarget(t *testing.T) {
	st := openAggStore(t)
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		switch {
		case req.Method == http.MethodPost && req.Path == "/responses":
			return phase3JSONResponse(phase3OriginResponse)
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin/input_items":
			return phase3JSONResponse(phase3InputItemsList(phase3OriginInputItem, false, "msg_in_1"))
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin":
			return phase3JSONResponse(phase3OriginResponse)
		default:
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected origin request"}`}
		}
	})
	chatUp := historyChatFake(t, "chat reply")

	phase3Platform(t, st, "plat-resp-src", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-resp-src", "plat-resp-src", 10, "key-resp")
	phase3Platform(t, st, "plat-chat-dst", "openai", chatUp.URL(), "")
	phase3Account(t, st, "acct-chat-dst", "plat-chat-dst", 10, "key-chat")
	gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
		"resp-model": {phase3TargetFor(t, st, "acct-resp-src")},
		"chat-model": {phase3TargetFor(t, st, "acct-chat-dst")},
	})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"resp-model","input":"first question"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	if id := historyResponseIDFromJSON(t, string(body)); id != "resp_origin" {
		t.Fatalf("turn1 id = %q, want resp_origin", id)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"chat-model","input":"second question","previous_response_id":"resp_origin"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	minted := historyResponseIDFromJSON(t, string(body))
	if !strings.HasPrefix(minted, "resp_") || minted == "resp_origin" || strings.Contains(minted, "chatcmpl") {
		t.Fatalf("turn2 client response id = %q, want fresh minted resp_ id", minted)
	}

	chatReqs := chatUp.Requests()
	if len(chatReqs) != 1 {
		t.Fatalf("chat upstream requests = %d, want 1", len(chatReqs))
	}
	if chatReqs[0].Path != "/chat/completions" {
		t.Fatalf("chat upstream path = %q, want /chat/completions", chatReqs[0].Path)
	}
	top := historyParseTop(t, chatReqs[0].Body)
	if _, has := top["previous_response_id"]; has {
		t.Fatalf("chat upstream body kept previous_response_id: %s", chatReqs[0].Body)
	}
	roles, texts := historyMessageTexts(t, top, "messages")
	if strings.Join(roles, ",") != "user,assistant,user" {
		t.Fatalf("chat messages roles = %v, want user,assistant,user (body %s)", roles, chatReqs[0].Body)
	}
	if strings.Join(texts, "|") != "first question|origin reply|second question" {
		t.Fatalf("chat messages texts = %v, want origin history + current", texts)
	}
	if got := phase3Header(chatReqs[0], "Authorization"); got != "Bearer key-chat" {
		t.Fatalf("chat upstream Authorization = %q, want current account key Bearer key-chat", got)
	}

	row, found, err := st.GetResponseSession(context.Background(), minted)
	if err != nil || !found {
		t.Fatalf("minted session %q: found=%v err=%v", minted, found, err)
	}
	if row.Dialect != "chat" || row.PlatformID != "plat-chat-dst" || row.AccountID != "acct-chat-dst" ||
		row.PreviousResponseID != "resp_origin" {
		t.Fatalf("minted session row mismatch: %+v", row)
	}
	if got := strings.Join(historySummaries(t, row.History), ","); got != "user:first question,assistant:origin reply,user:second question,assistant:chat reply" {
		t.Fatalf("minted history = %s, want full chain with origin history", got)
	}
}

// /input_items 分页：第一页 has_more=true,last_id=cursor_1；第二页带 after=cursor_1，
// 项目按页顺序拼接；响应对象 output 接在 input 之后，当前 input 最后。
func TestResponsesHistoryPhase3InputItemsPagination(t *testing.T) {
	st := openAggStore(t)
	pageItem1 := `{"type":"message","role":"user","content":[{"type":"input_text","text":"page-one"}],"id":"msg_p1"}`
	pageItem2 := `{"type":"message","role":"user","content":[{"type":"input_text","text":"page-two"}],"id":"msg_p2"}`
	outputItem := `{"type":"message","role":"assistant","content":[{"type":"output_text","text":"page-out"}],"id":"msg_pout"}`
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Method != http.MethodGet {
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected method"}`}
		}
		switch req.Path {
		case "/responses/resp_page/input_items":
			u, err := url.Parse(req.URL)
			if err != nil {
				return &fakeupstream.Response{Status: 500, Body: `{"error":"bad url"}`}
			}
			if u.Query().Get("after") == "cursor_1" {
				return phase3JSONResponse(phase3InputItemsList(pageItem2, false, "msg_p2"))
			}
			return phase3JSONResponse(phase3InputItemsList(pageItem1, true, "cursor_1"))
		case "/responses/resp_page":
			return phase3JSONResponse(`{"id":"resp_page","object":"response","model":"m","output":[` + outputItem + `],"status":"completed"}`)
		default:
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected path"}`}
		}
	})
	targetFake := phase3TargetResponsesFake(t, "resp_page_target")

	phase3Platform(t, st, "plat-page-origin", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-page-origin", "plat-page-origin", 10, "key-page-origin")
	phase3Platform(t, st, "plat-page-target", "responses", targetFake.URL(), "")
	phase3Account(t, st, "acct-page-target", "plat-page-target", 10, "key-page-target")
	phase3SeedRow(t, st, "resp_page", "plat-page-origin", "acct-page-origin", "responses", "")
	gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
		"page-target": {phase3TargetFor(t, st, "acct-page-target")},
	})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"page-target","input":"final question","previous_response_id":"resp_page"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("pagination turn status = %d (%s), want 200", status, body)
	}

	reqs := origin.Requests()
	if len(reqs) != 3 {
		t.Fatalf("origin GET count = %d, want 3 (response object + 2 input_items pages)", len(reqs))
	}
	for i, wantPath := range []string{"/responses/resp_page", "/responses/resp_page/input_items", "/responses/resp_page/input_items"} {
		r := reqs[i]
		if r.Method != http.MethodGet || r.Path != wantPath {
			t.Fatalf("origin request[%d] = %s %s, want GET %s", i, r.Method, r.Path, wantPath)
		}
	}
	u0, err := url.Parse(reqs[1].URL)
	if err != nil {
		t.Fatalf("parse page1 url: %v", err)
	}
	q0 := u0.Query()
	if q0.Get("limit") != "100" || q0.Get("order") != "asc" || q0.Has("after") {
		t.Fatalf("page1 query = %v, want limit=100 order=asc no after", q0)
	}
	u1, err := url.Parse(reqs[2].URL)
	if err != nil {
		t.Fatalf("parse page2 url: %v", err)
	}
	q1 := u1.Query()
	if q1.Get("limit") != "100" || q1.Get("order") != "asc" || q1.Get("after") != "cursor_1" {
		t.Fatalf("page2 query = %v, want limit=100 order=asc after=cursor_1", q1)
	}

	targetReqs := targetFake.Requests()
	if len(targetReqs) != 1 {
		t.Fatalf("target POST count = %d, want 1", len(targetReqs))
	}
	if got := strings.Join(phase3InputSummaries(t, targetReqs[0].Body), ","); got != "user:page-one,user:page-two,assistant:page-out,user:final question" {
		t.Fatalf("expanded input order = %s, want page1,page2,output,current", got)
	}
}

// input_items 第二页 500：必须报错（502 api_error）且不发新目标 POST，
// 不允许悄悄截断第一页历史。
func TestResponsesHistoryPhase3InputItemsSecondPageError(t *testing.T) {
	st := openAggStore(t)
	pageItem1 := `{"type":"message","role":"user","content":[{"type":"input_text","text":"page-one"}],"id":"msg_p1"}`
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Method == http.MethodGet && req.Path == "/responses/resp_page_err" {
			return phase3JSONResponse(`{"id":"resp_page_err","object":"response","model":"m","output":[],"status":"completed"}`)
		}
		if req.Method == http.MethodGet && req.Path == "/responses/resp_page_err/input_items" {
			u, _ := url.Parse(req.URL)
			if u.Query().Get("after") == "cursor_1" {
				return &fakeupstream.Response{Status: 500, Body: `{"error":"second page exploded"}`}
			}
			return phase3JSONResponse(phase3InputItemsList(pageItem1, true, "cursor_1"))
		}
		return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected"}`}
	})
	targetFake := phase3TargetResponsesFake(t, "resp_page_err_target")

	phase3Platform(t, st, "plat-page-err-origin", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-page-err-origin", "plat-page-err-origin", 10, "key-page-err-origin")
	phase3Platform(t, st, "plat-page-err-target", "responses", targetFake.URL(), "")
	phase3Account(t, st, "acct-page-err-target", "plat-page-err-target", 10, "key-page-err-target")
	phase3SeedRow(t, st, "resp_page_err", "plat-page-err-origin", "acct-page-err-origin", "responses", "")
	rec := &recordingResponseSessions{inner: st}
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	catalog.SetSeededPublished(map[string][]pipeline.Target{
		"page-err-target": {phase3TargetFor(t, st, "acct-page-err-target")},
	})
	upst := pipeline.Upstream{Base: "http://unused.invalid", Dialect: dialect.DialectResponses}
	srv := &Server{
		Pipe: &pipeline.Pipe{Upstream: upst}, Upstream: upst, Routing: catalog,
		RoutingSelector: pipeline.DefaultRoutingSelector(), ResponseSessions: rec, Store: st,
		ResponseHistoryEnabledOf: func(context.Context) bool { return true },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"page-err-target","input":"current","previous_response_id":"resp_page_err"}`, nil)
	if status != http.StatusBadGateway {
		t.Fatalf("second page 500 status = %d (%s), want 502", status, body)
	}
	if !strings.Contains(string(body), "api_error") {
		t.Fatalf("second page 500 body = %s, want api_error", body)
	}
	if got := len(origin.Requests()); got != 3 {
		t.Fatalf("origin GET count = %d, want 3 (response object + first page + failing second page)", got)
	}
	reqs := origin.Requests()
	for i, wantPath := range []string{"/responses/resp_page_err", "/responses/resp_page_err/input_items", "/responses/resp_page_err/input_items"} {
		if reqs[i].Path != wantPath {
			t.Fatalf("origin request[%d] = %s, want %s", i, reqs[i].Path, wantPath)
		}
	}
	u1, _ := url.Parse(reqs[2].URL)
	if u1.Query().Get("after") != "cursor_1" {
		t.Fatalf("second page after = %q, want cursor_1", u1.Query().Get("after"))
	}
	if n := len(targetFake.Requests()); n != 0 {
		t.Fatalf("target POST count = %d, want 0 after pagination failure", n)
	}
	if rec.count() != 0 {
		t.Fatalf("response_session upserts = %d, want 0 after failure", rec.count())
	}
}

// /input_items 首頁 404/405/501 → 回退 response.input（string/array/object/null）
// 并拼 response.output，不重复拼接；非可用状态（401/403/500 等）不回退。
func TestResponsesHistoryPhase3FallbackToResponseInput(t *testing.T) {
	cases := []struct {
		name         string
		inputJSON    string
		wantSummary  string
		wantItemsLen int
	}{
		{
			name:         "string input",
			inputJSON:    `"fallback question"`,
			wantSummary:  "user:fallback question,assistant:fb-out,user:current",
			wantItemsLen: 3,
		},
		{
			name:         "array input",
			inputJSON:    `[{"type":"message","role":"user","content":[{"type":"input_text","text":"fb-array"}]}]`,
			wantSummary:  "user:fb-array,assistant:fb-out,user:current",
			wantItemsLen: 3,
		},
		{
			name:         "object input",
			inputJSON:    `{"type":"message","role":"user","content":[{"type":"input_text","text":"fb-object"}]}`,
			wantSummary:  "user:fb-object,assistant:fb-out,user:current",
			wantItemsLen: 3,
		},
		{
			name:         "null input",
			inputJSON:    `null`,
			wantSummary:  "assistant:fb-out,user:current",
			wantItemsLen: 2,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := openAggStore(t)
			origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
				if req.Method != http.MethodGet {
					return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected method"}`}
				}
				switch req.Path {
				case "/responses/resp_fb/input_items":
					return &fakeupstream.Response{Status: 404, Body: `{"error":"input_items not available"}`}
				case "/responses/resp_fb":
					return phase3JSONResponse(fmt.Sprintf(
						`{"id":"resp_fb","object":"response","model":"m","input":%s,"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"fb-out"}]}],"status":"completed"}`,
						tc.inputJSON))
				default:
					return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected path"}`}
				}
			})
			targetFake := phase3TargetResponsesFake(t, "resp_fb_target")

			phase3Platform(t, st, "plat-fb-origin", "responses", origin.URL(), "")
			phase3Account(t, st, "acct-fb-origin", "plat-fb-origin", 10, "key-fb-origin")
			phase3Platform(t, st, "plat-fb-target", "responses", targetFake.URL(), "")
			phase3Account(t, st, "acct-fb-target", "plat-fb-target", 10, "key-fb-target")
			phase3SeedRow(t, st, "resp_fb", "plat-fb-origin", "acct-fb-origin", "responses", "")
			gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
				"fb-target": {phase3TargetFor(t, st, "acct-fb-target")},
			})

			status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
				`{"model":"fb-target","input":"current","previous_response_id":"resp_fb"}`, nil)
			if status != http.StatusOK {
				t.Fatalf("fallback status = %d (%s), want 200", status, body)
			}
			originReqs := origin.Requests()
			if len(originReqs) != 2 {
				t.Fatalf("origin GET count = %d, want 2 (response object + input_items 404)", len(originReqs))
			}
			if originReqs[0].Path != "/responses/resp_fb" || originReqs[1].Path != "/responses/resp_fb/input_items" {
				t.Fatalf("origin request order = %s then %s, want response object then input_items",
					originReqs[0].Path, originReqs[1].Path)
			}
			targetReqs := targetFake.Requests()
			if len(targetReqs) != 1 {
				t.Fatalf("target POST count = %d, want 1", len(targetReqs))
			}
			summaries := phase3InputSummaries(t, targetReqs[0].Body)
			if len(summaries) != tc.wantItemsLen {
				t.Fatalf("fallback input items len = %d (%v), want %d (no duplicate input fallback)",
					len(summaries), summaries, tc.wantItemsLen)
			}
			if got := strings.Join(summaries, ","); got != tc.wantSummary {
				t.Fatalf("fallback input = %s, want %s", got, tc.wantSummary)
			}
			top := historyParseTop(t, targetReqs[0].Body)
			if _, has := top["previous_response_id"]; has {
				t.Fatalf("fallback target body kept previous_response_id: %s", targetReqs[0].Body)
			}
		})
	}
}

// 同目标 Responses 仍原样透传 previous_response_id，不发起任何 GET。
func TestResponsesHistoryPhase3SameTargetPassthroughNoGet(t *testing.T) {
	st := openAggStore(t)
	var originRequests []fakeupstream.CapturedRequest
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		originRequests = append(originRequests, req)
		if req.Method == http.MethodPost && req.Path == "/responses" {
			return phase3JSONResponse(`{"id":"resp_same","object":"response","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"same reply"}]}],"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}`)
		}
		return &fakeupstream.Response{Status: 404, Body: `{"error":"must not GET for same target"}`}
	})
	phase3Platform(t, st, "plat-same", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-same", "plat-same", 10, "key-same")
	gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
		"same-model": {phase3TargetFor(t, st, "acct-same")},
	})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"same-model","input":"first"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"same-model","input":"second","previous_response_id":"resp_same"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}
	if len(originRequests) != 2 {
		t.Fatalf("same-target upstream requests = %d, want 2 POSTs only", len(originRequests))
	}
	for i, r := range originRequests {
		if r.Method != http.MethodPost {
			t.Fatalf("same-target request[%d] = %s, want POST only (no GET)", i, r.Method)
		}
	}
	top := historyParseTop(t, originRequests[1].Body)
	if parsed := phase3Field(t, []byte(originRequests[1].Body), "previous_response_id"); parsed != "resp_same" {
		t.Fatalf("same-target upstream previous_response_id = %q, want resp_same (body %s)", parsed, originRequests[1].Body)
	}
	if _, has := top["input"]; !has {
		t.Fatalf("same-target upstream body missing input: %s", originRequests[1].Body)
	}
}

// 错误映射：origin GET 404 → 400 invalid_request_error 且新目标零 POST/不记录；
// 原账户/平台缺失或方言不符 → 明确 400；空 history → 明确 400。
func TestResponsesHistoryPhase3ErrorMappings(t *testing.T) {
	t.Run("origin GET 404 maps to 400 and does not forward", func(t *testing.T) {
		st := openAggStore(t)
		origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 404, Body: `{"error":"gone from origin"}`}
		})
		targetFake := phase3TargetResponsesFake(t, "resp_should_not_exist")
		phase3Platform(t, st, "plat-gone-origin", "responses", origin.URL(), "")
		phase3Account(t, st, "acct-gone-origin", "plat-gone-origin", 10, "key-gone-origin")
		phase3Platform(t, st, "plat-gone-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-gone-target", "plat-gone-target", 10, "key-gone-target")
		phase3SeedRow(t, st, "resp_gone", "plat-gone-origin", "acct-gone-origin", "responses", "")
		rec := &recordingResponseSessions{inner: st}
		catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
		catalog.SetSeededPublished(map[string][]pipeline.Target{
			"gone-target": {phase3TargetFor(t, st, "acct-gone-target")},
		})
		upst := pipeline.Upstream{Base: "http://unused.invalid", Dialect: dialect.DialectResponses}
		srv := &Server{
			Pipe: &pipeline.Pipe{Upstream: upst}, Upstream: upst, Routing: catalog,
			RoutingSelector: pipeline.DefaultRoutingSelector(), ResponseSessions: rec, Store: st,
			ResponseHistoryEnabledOf: func(context.Context) bool { return true },
		}
		gw := httptest.NewServer(srv.Handler())
		t.Cleanup(gw.Close)

		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"gone-target","input":"next","previous_response_id":"resp_gone"}`, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("origin 404 status = %d (%s), want 400", status, body)
		}
		if !strings.Contains(string(body), "invalid_request_error") ||
			!strings.Contains(string(body), "history not found at origin (HTTP 404)") {
			t.Fatalf("origin 404 body = %s, want invalid_request_error + not found at origin", body)
		}
		if n := len(targetFake.Requests()); n != 0 {
			t.Fatalf("target POST count = %d, want 0 after origin 404", n)
		}
		if rec.count() != 0 {
			t.Fatalf("response_session upserts = %d, want 0 after origin 404", rec.count())
		}
		if n := len(origin.Requests()); n != 1 {
			t.Fatalf("origin GET count = %d, want 1 (response object 404 fails before input_items)", n)
		}
	})

	t.Run("missing origin account leaves zero POST", func(t *testing.T) {
		st := openAggStore(t)
		targetFake := phase3TargetResponsesFake(t, "resp_unused_1")
		phase3Platform(t, st, "plat-miss-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-miss-target", "plat-miss-target", 10, "key-miss-target")
		phase3SeedRow(t, st, "resp_missing_origin", "plat-missing", "acct-missing", "responses", "")
		gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
			"miss-target": {phase3TargetFor(t, st, "acct-miss-target")},
		})
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"miss-target","input":"next","previous_response_id":"resp_missing_origin"}`, nil)
		if status != http.StatusBadRequest || !strings.Contains(string(body), "origin account") {
			t.Fatalf("missing origin account = %d (%s), want 400 naming origin account", status, body)
		}
		if n := len(targetFake.Requests()); n != 0 {
			t.Fatalf("target POST count = %d, want 0 for missing origin account", n)
		}
	})

	t.Run("origin platform mismatch leaves zero POST", func(t *testing.T) {
		st := openAggStore(t)
		origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			return &fakeupstream.Response{Status: 500, Body: `{"error":"should not be called"}`}
		})
		targetFake := phase3TargetResponsesFake(t, "resp_unused_2")
		phase3Platform(t, st, "plat-mm-origin", "responses", origin.URL(), "")
		phase3Account(t, st, "acct-mm-origin", "plat-mm-origin", 10, "key-mm-origin")
		phase3Platform(t, st, "plat-mm-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-mm-target", "plat-mm-target", 10, "key-mm-target")
		phase3SeedRow(t, st, "resp_platform_mismatch", "plat-other", "acct-mm-origin", "responses", "")
		gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
			"mm-target": {phase3TargetFor(t, st, "acct-mm-target")},
		})
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"mm-target","input":"next","previous_response_id":"resp_platform_mismatch"}`, nil)
		if status != http.StatusBadRequest || !strings.Contains(string(body), "origin platform") {
			t.Fatalf("platform mismatch = %d (%s), want 400 naming origin platform", status, body)
		}
		if len(origin.Requests()) != 0 || len(targetFake.Requests()) != 0 {
			t.Fatalf("platform mismatch requests origin=%d target=%d, want 0/0", len(origin.Requests()), len(targetFake.Requests()))
		}
	})

	t.Run("non-responses recorded dialect with empty history never fetches", func(t *testing.T) {
		st := openAggStore(t)
		targetFake := phase3TargetResponsesFake(t, "resp_unused_3")
		phase3Platform(t, st, "plat-bad-dialect-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-bad-dialect-target", "plat-bad-dialect-target", 10, "key-bad-dialect-target")
		phase3SeedRow(t, st, "resp_bad_dialect", "plat-bad-dialect-target", "acct-bad-dialect-target", "chat", "")
		gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
			"bad-dialect-target": {phase3TargetFor(t, st, "acct-bad-dialect-target")},
		})
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"bad-dialect-target","input":"next","previous_response_id":"resp_bad_dialect"}`, nil)
		if status != http.StatusBadRequest || !strings.Contains(string(body), "only a Responses origin") {
			t.Fatalf("non-responses row = %d (%s), want 400 explicit corrupt record error", status, body)
		}
		if n := len(targetFake.Requests()); n != 0 {
			t.Fatalf("target POST count = %d, want 0 for non-responses recorded row", n)
		}
	})

	t.Run("origin account platform is not responses dialect", func(t *testing.T) {
		st := openAggStore(t)
		targetFake := phase3TargetResponsesFake(t, "resp_unused_4")
		chatOrigin := historyChatFake(t, "should not be called")
		phase3Platform(t, st, "plat-nonresp-origin", "openai", chatOrigin.URL(), "")
		phase3Account(t, st, "acct-nonresp-origin", "plat-nonresp-origin", 10, "key-nonresp-origin")
		phase3Platform(t, st, "plat-nonresp-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-nonresp-target", "plat-nonresp-target", 10, "key-nonresp-target")
		phase3SeedRow(t, st, "resp_nonresp_origin", "plat-nonresp-origin", "acct-nonresp-origin", "responses", "")
		gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
			"nonresp-target": {phase3TargetFor(t, st, "acct-nonresp-target")},
		})
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"nonresp-target","input":"next","previous_response_id":"resp_nonresp_origin"}`, nil)
		if status != http.StatusBadRequest || !strings.Contains(string(body), "not responses") {
			t.Fatalf("non-responses origin dialect = %d (%s), want 400 explicit dialect error", status, body)
		}
		if len(chatOrigin.Requests()) != 0 || len(targetFake.Requests()) != 0 {
			t.Fatalf("non-responses origin requests origin=%d target=%d, want 0/0", len(chatOrigin.Requests()), len(targetFake.Requests()))
		}
	})

	t.Run("empty origin history errors with zero POST", func(t *testing.T) {
		st := openAggStore(t)
		origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
			if req.Method == http.MethodGet && req.Path == "/responses/resp_empty/input_items" {
				return phase3JSONResponse(phase3InputItemsList("", false, ""))
			}
			if req.Method == http.MethodGet && req.Path == "/responses/resp_empty" {
				return phase3JSONResponse(`{"id":"resp_empty","object":"response","model":"m","output":[],"status":"completed"}`)
			}
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected"}`}
		})
		targetFake := phase3TargetResponsesFake(t, "resp_unused_5")
		phase3Platform(t, st, "plat-empty-origin", "responses", origin.URL(), "")
		phase3Account(t, st, "acct-empty-origin", "plat-empty-origin", 10, "key-empty-origin")
		phase3Platform(t, st, "plat-empty-target", "responses", targetFake.URL(), "")
		phase3Account(t, st, "acct-empty-target", "plat-empty-target", 10, "key-empty-target")
		phase3SeedRow(t, st, "resp_empty", "plat-empty-origin", "acct-empty-origin", "responses", "")
		gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
			"empty-target": {phase3TargetFor(t, st, "acct-empty-target")},
		})
		status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
			`{"model":"empty-target","input":"next","previous_response_id":"resp_empty"}`, nil)
		if status != http.StatusBadRequest || !strings.Contains(string(body), "empty") {
			t.Fatalf("empty history = %d (%s), want 400 explicit empty-history error", status, body)
		}
		if len(origin.Requests()) != 2 {
			t.Fatalf("empty origin GET count = %d, want 2 (response object + input_items)", len(origin.Requests()))
		}
		emptyReqs := origin.Requests()
		if emptyReqs[0].Path != "/responses/resp_empty" || emptyReqs[1].Path != "/responses/resp_empty/input_items" {
			t.Fatalf("empty origin order = %s then %s, want response object then input_items", emptyReqs[0].Path, emptyReqs[1].Path)
		}
		if n := len(targetFake.Requests()); n != 0 {
			t.Fatalf("target POST count = %d, want 0 for empty history", n)
		}
	})
}

// 跨平台 Responses 展开且目标带 UpstreamModel：只替换顶层 model 值字节，
// 其它顶层字段（未知字段、顺序、HTML 片段、空白）逐字节保留。
func TestResponsesHistoryPhase3UpstreamModelRewriteKeepsRawBodyBytes(t *testing.T) {
	st := openAggStore(t)
	origin := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		switch {
		case req.Method == http.MethodPost && req.Path == "/responses":
			return phase3JSONResponse(phase3OriginResponse)
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin/input_items":
			return phase3JSONResponse(phase3InputItemsList(phase3OriginInputItem, false, "msg_in_1"))
		case req.Method == http.MethodGet && req.Path == "/responses/resp_origin":
			return phase3JSONResponse(phase3OriginResponse)
		default:
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected origin request"}`}
		}
	})
	targetFake := phase3TargetResponsesFake(t, "resp_raw_target")

	phase3Platform(t, st, "plat-raw-origin", "responses", origin.URL(), "")
	phase3Account(t, st, "acct-raw-origin", "plat-raw-origin", 10, "key-raw-origin")
	phase3Platform(t, st, "plat-raw-target", "responses", targetFake.URL(), "")
	phase3Account(t, st, "acct-raw-target", "plat-raw-target", 10, "key-raw-target")
	target := phase3TargetFor(t, st, "acct-raw-target")
	target.UpstreamModel = "up-model"
	gw := newPhase3Gateway(t, st, map[string][]pipeline.Target{
		"origin-model": {phase3TargetFor(t, st, "acct-raw-origin")},
		"target-model": {target},
	})

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/v1/responses",
		`{"model":"origin-model","input":"first question"}`, nil)
	if status != http.StatusOK {
		t.Fatalf("turn1 status = %d (%s), want 200", status, body)
	}
	clientBody := `{"model":"target-model","input":"second question","previous_response_id":"resp_origin","x-unknown":"<b>&\"q\"</b>","zeta": 7}`
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/v1/responses", clientBody, nil)
	if status != http.StatusOK {
		t.Fatalf("turn2 status = %d (%s), want 200", status, body)
	}

	targetReqs := targetFake.Requests()
	if len(targetReqs) != 1 {
		t.Fatalf("target POST count = %d, want 1", len(targetReqs))
	}
	got := string(targetReqs[0].Body)
	if !strings.Contains(got, `"model":"up-model"`) {
		t.Fatalf("target body model not rewritten: %s", got)
	}
	if strings.Contains(got, "target-model") || strings.Contains(got, `\u003c`) {
		t.Fatalf("target body leaked alias or HTML-escaped raw field: %s", got)
	}
	if !strings.Contains(got, `"x-unknown":"<b>&\"q\"</b>"`) {
		t.Fatalf("target body lost raw unknown field: %s", got)
	}
	if !strings.HasSuffix(got, `,"zeta": 7}`) {
		t.Fatalf("target body lost trailing raw field bytes/order: %s", got)
	}
	modelIdx := strings.Index(got, `"model":"up-model"`)
	inputIdx := strings.Index(got, `"input":`)
	unknownIdx := strings.Index(got, `"x-unknown"`)
	zetaIdx := strings.Index(got, `"zeta"`)
	if !(modelIdx >= 0 && modelIdx < inputIdx && inputIdx < unknownIdx && unknownIdx < zetaIdx) {
		t.Fatalf("target body top-level field order changed: %s", got)
	}
}
