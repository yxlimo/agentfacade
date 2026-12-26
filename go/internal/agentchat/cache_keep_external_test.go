package agentchat

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/store"
)

// cache_keep_external_test.go pins cache keep for external harness sessions:
// snapshots appear in the list beside panel chats, POST accepts them (and
// still rejects unknown ids), and a due heartbeat replays the snapshot in
// its original dialect through the chat model path with a one-token cap.

func seedExternalSnapshot(t *testing.T, st *store.Store, row store.ExternalSessionSnapshotRow) {
	t.Helper()
	if row.UpdatedAt == 0 {
		row.UpdatedAt = time.Now().UnixMilli() - 60000
	}
	if err := st.UpsertExternalSessionSnapshot(context.Background(), row); err != nil {
		t.Fatalf("seed external snapshot: %v", err)
	}
}

func TestCacheKeepListsAndSelectsExternalSession(t *testing.T) {
	dir := t.TempDir()
	writeKeepSession(t, dir, "chat-web", "m-web", 4000)
	st := openCacheKeepStore(t)
	seedExternalSnapshot(t, st, store.ExternalSessionSnapshotRow{
		SessionID: "ext-1", Model: "m-ext", Dialect: "chat", Title: "coder-main",
		Body:      []byte(`{"model":"m-ext","messages":[{"role":"user","content":"hi"}]}`),
		Headers:   map[string][]string{"agentfacade-session-id": {"ext-1"}},
		UpdatedAt: 5000,
	})
	svc := &Service{ChatDir: dir, CacheKeep: st, ExternalSessions: st, CacheKeepInterval: time.Minute}

	code, payload := doCacheKeepRequest(t, svc, http.MethodGet, "")
	if code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200 (%v)", code, payload)
	}
	var extEntry map[string]any
	for _, entry := range cacheKeepEntries(t, payload) {
		if entry["sessionId"] == "ext-1" {
			extEntry = entry
		}
	}
	if extEntry == nil {
		t.Fatalf("GET entries missing ext-1: %v", cacheKeepEntries(t, payload))
	}
	if extEntry["model"] != "m-ext" || extEntry["title"] != "coder-main" || extEntry["kept"] != false {
		t.Fatalf("external entry = %v, want model/title from snapshot and kept=false", extEntry)
	}

	// Unknown ids still reject the whole replace and leave the set untouched.
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, `{"sessionIds":["ext-missing"]}`)
	if code != http.StatusBadRequest {
		t.Fatalf("POST unknown external status = %d, want 400 (%v)", code, payload)
	}
	if rows, err := st.ListChatCacheKeep(context.Background()); err != nil || len(rows) != 0 {
		t.Fatalf("store after rejected post = %v err=%v, want empty", rows, err)
	}

	// Selecting the external session keeps it and returns it kept=true.
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, `{"sessionIds":["ext-1"]}`)
	if code != http.StatusOK {
		t.Fatalf("POST external status = %d, want 200 (%v)", code, payload)
	}
	found := false
	for _, entry := range cacheKeepEntries(t, payload) {
		if entry["sessionId"] == "ext-1" && entry["kept"] == true && entry["model"] == "m-ext" {
			found = true
		}
	}
	if !found {
		t.Fatalf("POST response missing kept ext-1: %v", cacheKeepEntries(t, payload))
	}
}

func TestCacheKeepExternalHeartbeatReplaysSnapshot(t *testing.T) {
	cases := []struct {
		name      string
		sessionID string
		dialect   string
		model     string
		body      string
		prefixes  []string
	}{
		{
			name: "chat", sessionID: "ext-chat", dialect: "chat", model: "m-chat",
			body:     `{"model":"m-chat","messages":[{"role":"system","content":"chat sys prefix"},{"role":"user","content":"hello chat ext"}],"tools":[{"type":"function","function":{"name":"chat_tool","parameters":{"type":"object","properties":{}}}}],"max_tokens":500}`,
			prefixes: []string{"chat sys prefix", "hello chat ext", "chat_tool"},
		},
		{
			name: "responses", sessionID: "ext-resp", dialect: "responses", model: "m-resp",
			body:     `{"model":"m-resp","instructions":"resp instructions","input":[{"role":"user","content":"hello resp ext"}],"tools":[{"type":"function","name":"resp_tool","parameters":{"type":"object","properties":{}}}],"max_output_tokens":500}`,
			prefixes: []string{"resp instructions", "hello resp ext", "resp_tool"},
		},
		{
			name: "anthropic", sessionID: "ext-anth", dialect: "anthropic", model: "m-anth",
			body:     `{"model":"m-anth","system":"anth system","messages":[{"role":"user","content":"hello anth ext"}],"tools":[{"name":"anth_tool","input_schema":{"type":"object","properties":{}}}],"max_tokens":500}`,
			prefixes: []string{"anth system", "hello anth ext", "anth_tool"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			nowMs := time.Now().UnixMilli()
			st := openCacheKeepStore(t)
			seedExternalSnapshot(t, st, store.ExternalSessionSnapshotRow{
				SessionID: tc.sessionID, Model: tc.model, Dialect: tc.dialect, Title: tc.sessionID,
				Body: []byte(tc.body),
				Headers: map[string][]string{
					"agentfacade-session-id": {tc.sessionID},
					"x-agent-name":           {"ext-harness"},
				},
				UpdatedAt: nowMs - 60000,
			})
			if err := st.ReplaceChatCacheKeep(context.Background(), []string{tc.sessionID}, nowMs-1000, nowMs-1000); err != nil {
				t.Fatalf("seed keep row: %v", err)
			}
			fake := &fakeModel{}
			svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, ExternalSessions: st, CacheKeepInterval: 50 * time.Millisecond}
			sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
			sch.runDueCacheKeepHeartbeats(context.Background())

			if fake.callCount() != 1 {
				t.Fatalf("model calls = %d, want exactly 1 external heartbeat", fake.callCount())
			}
			body := fake.callBodies()[0]
			var decoded struct {
				Model     string `json:"model"`
				MaxTokens int    `json:"max_tokens"`
				Stream    bool   `json:"stream"`
			}
			if err := json.Unmarshal(body, &decoded); err != nil {
				t.Fatalf("heartbeat body is not JSON: %v (%s)", err, body)
			}
			if decoded.Model != tc.model {
				t.Fatalf("heartbeat model = %q, want snapshot model %q", decoded.Model, tc.model)
			}
			if decoded.MaxTokens != 1 {
				t.Fatalf("heartbeat max_tokens = %d, want exactly 1", decoded.MaxTokens)
			}
			if !decoded.Stream {
				t.Fatalf("heartbeat stream = false, want true (body %s)", body)
			}
			for _, want := range tc.prefixes {
				if !strings.Contains(string(body), want) {
					t.Fatalf("heartbeat body missing %q:\n%s", want, body)
				}
			}
			if header := fake.headersOfCall(0).Get("agentfacade-session-id"); header != tc.sessionID {
				t.Fatalf("heartbeat session header = %q, want %q", header, tc.sessionID)
			}
			if header := fake.headersOfCall(0).Get("x-agent-name"); header != "ext-harness" {
				t.Fatalf("heartbeat x-agent-name = %q, want the snapshot routing header", header)
			}
			row, ok, err := st.GetChatCacheKeep(context.Background(), tc.sessionID)
			if err != nil || !ok {
				t.Fatalf("keep row ok=%v err=%v", ok, err)
			}
			if row.LastError != "" || row.LastHeartbeatAt <= 0 {
				t.Fatalf("row after external heartbeat = %+v, want stamped last heartbeat and no error", row)
			}
			if row.NextHeartbeatAt < row.LastHeartbeatAt+50 || row.NextHeartbeatAt > row.LastHeartbeatAt+5000 {
				t.Fatalf("next = %d last = %d, want next roughly one interval after last", row.NextHeartbeatAt, row.LastHeartbeatAt)
			}
		})
	}
}

func TestCacheKeepExternalUndecodableSnapshotFailsAndStaleRowIsDropped(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	st := openCacheKeepStore(t)
	seedExternalSnapshot(t, st, store.ExternalSessionSnapshotRow{
		SessionID: "ext-broken", Model: "m-broken", Dialect: "chat", Title: "ext-broken",
		Body: []byte(`{not json`), Headers: map[string][]string{}, UpdatedAt: nowMs - 60000,
	})
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"ext-broken", "ext-gone"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep rows: %v", err)
	}
	fake := &fakeModel{}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, ExternalSessions: st, CacheKeepInterval: 50 * time.Millisecond}
	sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
	sch.runDueCacheKeepHeartbeats(context.Background())

	// The broken snapshot never reaches the model, its row records the
	// failure instead of being deleted, and the snapshot-less row is dropped.
	if fake.callCount() != 0 {
		t.Fatalf("model calls = %d, want 0 for an undecodable snapshot", fake.callCount())
	}
	row, ok, err := st.GetChatCacheKeep(context.Background(), "ext-broken")
	if err != nil || !ok || row.LastError == "" {
		t.Fatalf("broken row ok=%v err=%v row=%+v, want kept row with recorded failure", ok, err, row)
	}
	if _, ok, _ := st.GetChatCacheKeep(context.Background(), "ext-gone"); ok {
		t.Fatalf("snapshot-less kept row survived scheduler cleanup")
	}
}
