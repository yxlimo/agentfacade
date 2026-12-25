package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/admin"
	"agentfacade/internal/agentchat"
	"agentfacade/internal/store"
)

const sessionMetaTestKey = "sk-TESTONLY-session-meta-key" // privacy:allow — fake test credential

func metaBucketByKey(buckets []*adminv1.UsageBucket, key string) *adminv1.UsageBucket {
	for _, b := range buckets {
		if b.GetKey() == key {
			return b
		}
	}
	return nil
}

func metaBucketKeys(buckets []*adminv1.UsageBucket) []string {
	keys := make([]string, 0, len(buckets))
	for _, b := range buckets {
		keys = append(keys, b.GetKey())
	}
	return keys
}
func sessionMetaGateway(t *testing.T, st *store.Store) *httptest.Server {
	t.Helper()
	srv := &Server{
		Store:            st,
		RequireAPIKey:    true,
		GatewayAPIKeysOf: func(context.Context) []string { return []string{sessionMetaTestKey} },
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func postSessionMeta(t *testing.T, gw *httptest.Server, body string, key string) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, gw.URL+"/v1/session-meta", strings.NewReader(body))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/session-meta: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

// TestSessionMetaPostUpdatesAllReadSurfaces drives the real HTTP endpoint and
// pins that one posted name shows up in GetUsageSummary, ListUsageEvents and
// the cache-keep list/title, that a later rename replaces it without ever
// rewriting the historical usage_event snapshot, and that the subagent
// dimension keeps the role instead of borrowing the session name.
func TestSessionMetaPostUpdatesAllReadSurfaces(t *testing.T) {
	ctx := context.Background()
	st := openAggStore(t)
	base := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	seed := func(session, parent, name, agent string, at time.Time, tokens int) {
		t.Helper()
		if err := st.RecordUsage(ctx, store.UsageRow{
			ProviderID: "up1", Model: "m1", Agent: "pi", At: at,
			SessionID: session, ParentSessionID: parent, SessionName: name, AgentName: agent,
			Ok: true, Input: tokens,
		}); err != nil {
			t.Fatalf("RecordUsage %s: %v", session, err)
		}
	}
	seed("ses-main", "", "旧会话名", "coder-main", base, 100)
	seed("ses-child", "ses-main", "", "reviewer", base.Add(time.Second), 50)
	if err := st.UpsertExternalSessionSnapshot(ctx, store.ExternalSessionSnapshotRow{
		SessionID: "ses-main", Title: "旧会话名", Model: "m1", Dialect: "chat",
		Body: []byte(`{}`), Headers: map[string][]string{}, UpdatedAt: base.UnixMilli(),
	}); err != nil {
		t.Fatalf("seed snapshot: %v", err)
	}

	gw := sessionMetaGateway(t, st)

	// The endpoint sits behind the gateway API key like a model request:
	// no key is 401 before the body is even read.
	if status, body := postSessionMeta(t, gw, `{"sessionId":"ses-main","name":"不该写入"}`, ""); status != http.StatusUnauthorized {
		t.Fatalf("POST without key = %d (%s), want 401", status, body)
	}
	if status, body := postSessionMeta(t, gw, `{"sessionId":"ses-main","name":"不该写入"}`, "wrong"); status != http.StatusUnauthorized {
		t.Fatalf("POST with wrong key = %d (%s), want 401", status, body)
	}

	status, body := postSessionMeta(t, gw, `{"sessions":[
		{"sessionId":"ses-main","name":"中文 会话,标题:测试!"},
		{"sessionId":"ses-child","name":"子代理新名"},
		{"sessionId":"","name":"跳过我"},
		{"sessionId":"ses-blank","name":"   "},
		{"sessionId":"ses-noname"}
	]}`, sessionMetaTestKey)
	if status != http.StatusOK {
		t.Fatalf("POST batch = %d (%s), want 200", status, body)
	}
	var ack struct {
		Updated int `json:"updated"`
	}
	if err := json.Unmarshal(body, &ack); err != nil || ack.Updated != 2 {
		t.Fatalf("POST batch ack = %s err=%v, want {\"updated\":2}", body, err)
	}

	svc := admin.NewService(admin.Server{Providers: st})
	const mainName = "中文 会话,标题:测试!"
	assertSurfaces := func(wantMain string) {
		t.Helper()
		summary, err := svc.GetUsageSummary(ctx, connect.NewRequest(&adminv1.GetUsageSummaryRequest{}))
		if err != nil {
			t.Fatalf("GetUsageSummary: %v", err)
		}
		if metaBucketByKey(summary.Msg.GetBySession(), wantMain) == nil {
			t.Fatalf("by_session missing %q, got %v", wantMain, metaBucketKeys(summary.Msg.GetBySession()))
		}
		if got := metaBucketByKey(summary.Msg.GetByParentSession(), wantMain); got == nil || got.GetSummary().GetRequests() != 2 {
			t.Fatalf("by_parent_session %+v, want %q with 2 requests", got, wantMain)
		}
		if metaBucketByKey(summary.Msg.GetBySession(), "子代理新名") == nil {
			t.Fatalf("by_session missing 子代理新名, got %v", metaBucketKeys(summary.Msg.GetBySession()))
		}
		// The subagent dimension displays the role, never the session name.
		if metaBucketByKey(summary.Msg.GetBySubagent(), "reviewer") == nil {
			t.Fatalf("by_subagent missing role reviewer, got %v", metaBucketKeys(summary.Msg.GetBySubagent()))
		}
		if metaBucketByKey(summary.Msg.GetBySubagent(), "子代理新名") != nil {
			t.Fatalf("by_subagent must not display the session name, got %v", metaBucketKeys(summary.Msg.GetBySubagent()))
		}

		events, err := svc.ListUsageEvents(ctx, connect.NewRequest(&adminv1.ListUsageEventsRequest{}))
		if err != nil {
			t.Fatalf("ListUsageEvents: %v", err)
		}
		bySession := map[string]*adminv1.UsageEvent{}
		for _, e := range events.Msg.GetEvents() {
			bySession[e.GetSessionId()] = e
		}
		if got := bySession["ses-main"]; got == nil || got.GetSessionName() != wantMain {
			t.Fatalf("ses-main event session_name = %+v, want %q", got, wantMain)
		}
		if got := bySession["ses-child"]; got == nil || got.GetSessionName() != "子代理新名" || got.GetParentSessionName() != wantMain {
			t.Fatalf("ses-child event = %+v, want session 子代理新名 / parent %q", got, wantMain)
		}

		// Cache-keep reads its title from the snapshot row; the posted name
		// must have landed there too.
		keep := (&agentchat.Service{ChatDir: t.TempDir(), CacheKeep: st, ExternalSessions: st}).CacheKeepHandler()
		req := httptest.NewRequest(http.MethodGet, "/admin/chat/cache-keep", nil)
		rr := httptest.NewRecorder()
		keep.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			t.Fatalf("cache-keep GET = %d (%s), want 200", rr.Code, rr.Body.String())
		}
		var payload struct {
			Sessions []struct {
				SessionID string `json:"sessionId"`
				Title     string `json:"title"`
			} `json:"sessions"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &payload); err != nil {
			t.Fatalf("cache-keep payload: %v (%s)", err, rr.Body.String())
		}
		found := false
		for _, s := range payload.Sessions {
			if s.SessionID == "ses-main" {
				found = true
				if s.Title != wantMain {
					t.Fatalf("cache-keep title for ses-main = %q, want %q", s.Title, wantMain)
				}
			}
		}
		if !found {
			t.Fatalf("cache-keep list missing ses-main: %+v", payload.Sessions)
		}
	}
	assertSurfaces(mainName)

	// The historical snapshot inside usage_event stays untouched: renames
	// resolve at read time from session_name, never by rewriting events.
	rows, err := st.ListUsageEvents(ctx, "", "", 0, 0, 0)
	if err != nil {
		t.Fatalf("store ListUsageEvents: %v", err)
	}
	for _, r := range rows {
		if r.SessionID == "ses-main" && r.SessionName != "旧会话名" {
			t.Fatalf("usage_event snapshot rewritten to %q, want history kept as 旧会话名", r.SessionName)
		}
	}

	// Single-object form renames from nothing/old to new in one post.
	status, body = postSessionMeta(t, gw, `{"sessionId":"ses-main","name":"改名之后"}`, sessionMetaTestKey)
	if status != http.StatusOK {
		t.Fatalf("POST single = %d (%s), want 200", status, body)
	}
	ack.Updated = -1
	if err := json.Unmarshal(body, &ack); err != nil || ack.Updated != 1 {
		t.Fatalf("POST single ack = %s err=%v, want {\"updated\":1}", body, err)
	}
	assertSurfaces("改名之后")

	// The request-body limit rejects an oversized payload instead of
	// reading it whole.
	big := `{"sessionId":"ses-main","name":"` + strings.Repeat("会", 400_000) + `"}`
	if status, body := postSessionMeta(t, gw, big, sessionMetaTestKey); status == http.StatusOK {
		t.Fatalf("POST oversized = 200 (%s), want rejection", body)
	}
}

// TestUsageSessionNameHeaderRules drives real model requests through the
// gateway and pins the header contract: agentfacade-session-name wins for
// the session name, agentfacade-subagent-role (falling back to x-agent-name,
// never the session-name header) supplies the role, values are
// percent-decoded, control-stripped and clipped to 128 runes.
func TestUsageSessionNameHeaderRules(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	long := strings.Repeat("会", 200)
	for _, tc := range []struct {
		name        string
		headers     map[string]string
		wantSession string
		wantAgent   string
	}{
		{
			name: "session-name header wins over x-agent-name, role falls back to x-agent-name",
			headers: map[string]string{
				"agentfacade-session-id":   "s-1",
				"agentfacade-session-name": "真标题",
				"x-agent-name":             "be-match",
			},
			wantSession: "真标题", wantAgent: "be-match",
		},
		{
			name: "subagent-role header wins the role, session name is not a role",
			headers: map[string]string{
				"agentfacade-session-id":    "s-2",
				"agentfacade-session-name":  "子标题",
				"agentfacade-subagent-role": "reviewer",
				"x-agent-name":              "be-match",
			},
			wantSession: "子标题", wantAgent: "reviewer",
		},
		{
			name: "session-name alone no longer doubles as the role",
			headers: map[string]string{
				"agentfacade-session-id":   "s-3",
				"agentfacade-session-name": "coder-main",
			},
			wantSession: "coder-main", wantAgent: "",
		},
		{
			name: "x-agent-name alone fills both name (fallback) and role",
			headers: map[string]string{
				"agentfacade-session-id": "s-4",
				"x-agent-name":           "lonely-agent",
			},
			wantSession: "lonely-agent", wantAgent: "lonely-agent",
		},
		{
			name: "percent-encoded UTF-8 name is decoded and controls stripped",
			headers: map[string]string{
				"agentfacade-session-id":   "s-5",
				"agentfacade-session-name": "%E4%B8%AD%E6%96%87%20%E4%BC%9A%01%E8%AF%9D",
			},
			wantSession: "中文 会话", wantAgent: "",
		},
		{
			name: "opencode session-name header is a fallback",
			headers: map[string]string{
				"agentfacade-session-id":    "s-6",
				"x-opencode-session-name":   "oc 标题",
				"agentfacade-subagent-role": "oc-role",
			},
			wantSession: "oc 标题", wantAgent: "oc-role",
		},
		{
			name: "session name clips to 128 runes",
			headers: map[string]string{
				"agentfacade-session-id":   "s-7",
				"agentfacade-session-name": long,
			},
			wantSession: strings.Repeat("会", 128), wantAgent: "",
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
			if row.SessionName != tc.wantSession {
				t.Errorf("SessionName = %q (%d runes), want %q", row.SessionName, utf8.RuneCountInString(row.SessionName), tc.wantSession)
			}
			if row.AgentName != tc.wantAgent {
				t.Errorf("AgentName = %q, want %q", row.AgentName, tc.wantAgent)
			}
		})
	}
}
