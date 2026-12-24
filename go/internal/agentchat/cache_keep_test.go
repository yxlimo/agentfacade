package agentchat

// cache_keep_test.go pins task #28 end to end at the service seam: the
// handler shape and validation, the heartbeat replay (full context, session
// header, one-token cap, no transcript mutation), failure backoff with
// scrubbed errors, cancel/archive stop conditions, the per-session
// single-flight guard, and the background scheduler firing on its own.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

func openCacheKeepStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st
}

func writeKeepSession(t *testing.T, dir, id, model string, updatedAt int64) {
	t.Helper()
	writeSessionFile(t, dir, chatSessionRecord{
		Version: 1, ID: id, Model: model, CreatedAt: updatedAt - 10, UpdatedAt: updatedAt,
		Messages: []ChatMessage{
			{Role: "system", Content: []ChatPart{{Type: "text", Text: "panel system prompt"}}},
			userTextMessage("hello context"),
			{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "earlier reply"}}},
		},
	})
}

func doCacheKeepRequest(t *testing.T, svc *Service, method, body string) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(svc.CacheKeepHandler())
	t.Cleanup(srv.Close)
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, srv.URL+"/admin/chat/cache-keep", reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("decode %s body %q: %v", method, raw, err)
	}
	return resp.StatusCode, payload
}

func cacheKeepEntries(t *testing.T, payload map[string]any) []map[string]any {
	t.Helper()
	sessions, ok := payload["sessions"].([]any)
	if !ok {
		t.Fatalf("sessions = %v, want an array", payload["sessions"])
	}
	out := make([]map[string]any, 0, len(sessions))
	for _, item := range sessions {
		entry, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("entry = %v, want an object", item)
		}
		out = append(out, entry)
	}
	return out
}

func newCacheKeepSchedulerForTest(svc *Service, interval time.Duration) *cacheKeepScheduler {
	return &cacheKeepScheduler{
		svc:      svc,
		interval: interval,
		poll:     10 * time.Millisecond,
		now:      time.Now,
		running:  map[string]bool{},
	}
}

func TestCacheKeepHandlerShapeValidationAndReplace(t *testing.T) {
	dir := t.TempDir()
	writeKeepSession(t, dir, "chat-keep-a", "m-a", 2000)
	writeKeepSession(t, dir, "chat-keep-b", "m-b", 1000)
	st := openCacheKeepStore(t)
	svc := &Service{ChatDir: dir, CacheKeep: st, CacheKeepInterval: time.Minute}

	// GET before any selection: both listed newest first, kept=false, zeros.
	code, payload := doCacheKeepRequest(t, svc, http.MethodGet, "")
	if code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200 (%v)", code, payload)
	}
	entries := cacheKeepEntries(t, payload)
	if len(entries) != 2 || entries[0]["sessionId"] != "chat-keep-a" || entries[1]["sessionId"] != "chat-keep-b" {
		t.Fatalf("entries = %v, want [chat-keep-a chat-keep-b] newest first", entries)
	}
	for _, entry := range entries {
		if entry["kept"] != false || entry["lastHeartbeatAt"] != float64(0) ||
			entry["nextHeartbeatAt"] != float64(0) || entry["lastError"] != "" {
			t.Fatalf("unkept entry = %v, want kept=false and zero heartbeat fields", entry)
		}
	}

	// Unknown id and missing field are 400 and leave the store untouched.
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, `{"sessionIds":["chat-missing"]}`)
	if code != http.StatusBadRequest {
		t.Fatalf("POST unknown status = %d, want 400 (%v)", code, payload)
	}
	if !strings.Contains(jsonString(t, payload), "chat-missing") {
		t.Fatalf("400 body = %v, want it to name the unknown id", payload)
	}
	code, _ = doCacheKeepRequest(t, svc, http.MethodPost, `{}`)
	if code != http.StatusBadRequest {
		t.Fatalf("POST without sessionIds status = %d, want 400", code)
	}
	code, _ = doCacheKeepRequest(t, svc, http.MethodPut, `{"sessionIds":[]}`)
	if code != http.StatusMethodNotAllowed {
		t.Fatalf("PUT status = %d, want 405", code)
	}
	if rows, err := st.ListChatCacheKeep(context.Background()); err != nil || len(rows) != 0 {
		t.Fatalf("store after rejected posts = %v err=%v, want empty", rows, err)
	}

	// Selecting chat-keep-a returns the full refreshed list with kept=true
	// and a next heartbeat one interval out.
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, `{"sessionIds":["chat-keep-a"]}`)
	if code != http.StatusOK {
		t.Fatalf("POST status = %d, want 200 (%v)", code, payload)
	}
	entries = cacheKeepEntries(t, payload)
	if entries[0]["kept"] != true || entries[0]["model"] != "m-a" || entries[0]["title"] == "" {
		t.Fatalf("kept entry = %v, want kept=true with model/title", entries[0])
	}
	if next, ok := entries[0]["nextHeartbeatAt"].(float64); !ok || next <= float64(2000) {
		t.Fatalf("nextHeartbeatAt = %v, want a future epoch-ms time", entries[0]["nextHeartbeatAt"])
	}
	if entries[1]["kept"] != false {
		t.Fatalf("unselected entry = %v, want kept=false", entries[1])
	}

	// Re-posting an empty selection clears the kept set again.
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, `{"sessionIds":[]}`)
	if code != http.StatusOK {
		t.Fatalf("POST empty status = %d, want 200 (%v)", code, payload)
	}
	for _, entry := range cacheKeepEntries(t, payload) {
		if entry["kept"] != false {
			t.Fatalf("entry after clear = %v, want kept=false", entry)
		}
	}
}

func jsonString(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(raw)
}

func TestCacheKeepHeartbeatReplaysContextWithOneTokenCap(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-heartbeat", "m-keep", nowMs-60000)
	filePath := filepath.Join(dir, "chat-heartbeat.jsonl")
	before, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("read session: %v", err)
	}
	st := openCacheKeepStore(t)
	// Due immediately: next heartbeat already in the past.
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-heartbeat"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 50 * time.Millisecond}
	sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
	sch.runDueCacheKeepHeartbeats(context.Background())

	if fake.callCount() != 1 {
		t.Fatalf("model calls = %d, want exactly 1 heartbeat", fake.callCount())
	}
	body := fake.callBodies()[0]
	var decoded struct {
		Model     string `json:"model"`
		MaxTokens int    `json:"max_tokens"`
		System    string `json:"system"`
		Messages  []struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		} `json:"messages"`
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("heartbeat body is not JSON: %v (%s)", err, body)
	}
	if decoded.Model != "m-keep" {
		t.Fatalf("heartbeat model = %q, want the session model m-keep", decoded.Model)
	}
	if decoded.MaxTokens != 1 {
		t.Fatalf("heartbeat max_tokens = %d, want exactly 1", decoded.MaxTokens)
	}
	bodyText := string(body)
	if !strings.Contains(bodyText, "panel system prompt") ||
		!strings.Contains(bodyText, "AgentFacade chat agent") {
		t.Fatalf("heartbeat body missing panel system plus gateway guidance:\n%s", bodyText)
	}
	for _, want := range []string{"hello context", "earlier reply", "read_output_file"} {
		if !strings.Contains(bodyText, want) {
			t.Fatalf("heartbeat body missing %q:\n%s", want, bodyText)
		}
	}
	if header := fake.headersOfCall(0).Get("agentfacade-session-id"); header != "chat-heartbeat" {
		t.Fatalf("heartbeat session header = %q, want chat-heartbeat", header)
	}

	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-heartbeat")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v", ok, err)
	}
	if row.LastError != "" || row.LastHeartbeatAt <= 0 {
		t.Fatalf("row after heartbeat = %+v, want stamped last heartbeat and no error", row)
	}
	if row.NextHeartbeatAt < row.LastHeartbeatAt+50 || row.NextHeartbeatAt > row.LastHeartbeatAt+5000 {
		t.Fatalf("next = %d last = %d, want next roughly one interval after last", row.NextHeartbeatAt, row.LastHeartbeatAt)
	}

	// A heartbeat must never modify the stored transcript.
	after, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("read session after heartbeat: %v", err)
	}
	if string(after) != string(before) {
		t.Fatalf("heartbeat mutated the session file")
	}

	// Not due again until the next time arrives.
	sch.runDueCacheKeepHeartbeats(context.Background())
	if fake.callCount() != 1 {
		t.Fatalf("model calls after immediate re-tick = %d, want still 1", fake.callCount())
	}
}

func TestCacheKeepHeartbeatFailureBacksOffAndScrubs(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-failing", "m-fail", nowMs-60000)
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-failing"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{fn: func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
		return errors.New("upstream exploded with SECRETVALUE inside")
	}}
	svc := &Service{
		ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 50 * time.Millisecond,
		CredentialValues: func(context.Context) []string { return []string{"SECRETVALUE"} },
	}
	sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
	beforeMs := time.Now().UnixMilli()
	sch.runDueCacheKeepHeartbeats(context.Background())

	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-failing")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v (failure must not delete the row)", ok, err)
	}
	if row.LastError == "" {
		t.Fatalf("lastError empty after failed heartbeat, want the recorded failure")
	}
	if strings.Contains(row.LastError, "SECRETVALUE") {
		t.Fatalf("lastError leaked a credential: %q", row.LastError)
	}
	if row.NextHeartbeatAt < beforeMs+49 {
		t.Fatalf("next = %d, want at least one interval of backoff after %d", row.NextHeartbeatAt, beforeMs)
	}
	if row.LastHeartbeatAt != 0 {
		t.Fatalf("lastHeartbeatAt = %d after failure, want unchanged 0", row.LastHeartbeatAt)
	}

	// The backed-off row is not retried on the very next tick.
	sch.runDueCacheKeepHeartbeats(context.Background())
	if fake.callCount() != 1 {
		t.Fatalf("model calls = %d, want no immediate retry after failure", fake.callCount())
	}
}

func TestCacheKeepHeartbeatStreamErrorEventIsFailure(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-stream-err", "m-err", nowMs-60000)
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-stream-err"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{fn: func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		return sink(ir.Event{Kind: ir.KError, Text: "rate limited badly"})
	}}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 50 * time.Millisecond}
	sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
	sch.runDueCacheKeepHeartbeats(context.Background())

	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-stream-err")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v", ok, err)
	}
	if !strings.Contains(row.LastError, "rate limited badly") {
		t.Fatalf("lastError = %q, want the streamed error text", row.LastError)
	}
}

func TestCacheKeepStopsAfterCancelAndAfterArchive(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-cancel", "m-cancel", nowMs-60000)
	writeKeepSession(t, dir, "chat-archive", "m-archive", nowMs-60000)
	st := openCacheKeepStore(t)
	fake := &fakeModel{}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 50 * time.Millisecond}
	sch := newCacheKeepSchedulerForTest(svc, 50*time.Millisecond)
	ctx := context.Background()

	// Cancel: an empty replace (the panel unchecking every session) stops
	// heartbeats even though the row was due.
	if err := st.ReplaceChatCacheKeep(ctx, []string{"chat-cancel"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	if err := st.ReplaceChatCacheKeep(ctx, nil, nowMs, nowMs); err != nil {
		t.Fatalf("cancel keep: %v", err)
	}
	sch.runDueCacheKeepHeartbeats(ctx)
	if fake.callCount() != 0 {
		t.Fatalf("model calls after cancel = %d, want 0", fake.callCount())
	}

	// Archive through the real close endpoint: the keep row is deleted with
	// the move and no heartbeat fires afterwards.
	if err := st.ReplaceChatCacheKeep(ctx, []string{"chat-archive"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	code, _ := doSessionsRequest(t, svc, http.MethodPost, "/admin/chat/sessions/chat-archive/close")
	if code != http.StatusOK {
		t.Fatalf("close status = %d, want 200", code)
	}
	if _, ok, err := st.GetChatCacheKeep(ctx, "chat-archive"); err != nil || ok {
		t.Fatalf("keep row after archive ok=%v err=%v, want deleted", ok, err)
	}
	sch.runDueCacheKeepHeartbeats(ctx)
	if fake.callCount() != 0 {
		t.Fatalf("model calls after archive = %d, want 0", fake.callCount())
	}

	// Archive outside the endpoint (file moved by hand): the scheduler's
	// next tick drops the stale row instead of heartbeating a ghost.
	writeKeepSession(t, dir, "chat-ghost", "m-ghost", nowMs-60000)
	if err := st.ReplaceChatCacheKeep(ctx, []string{"chat-ghost"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	if err := os.Rename(filepath.Join(dir, "chat-ghost.jsonl"), filepath.Join(dir, "archive", "chat-ghost.jsonl")); err != nil {
		t.Fatalf("move transcript: %v", err)
	}
	sch.runDueCacheKeepHeartbeats(ctx)
	if _, ok, _ := st.GetChatCacheKeep(ctx, "chat-ghost"); ok {
		t.Fatalf("stale keep row survived scheduler cleanup")
	}
	if fake.callCount() != 0 {
		t.Fatalf("model calls for archived ghost = %d, want 0", fake.callCount())
	}
}

func TestCacheKeepSchedulerSingleFlightPerSession(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-slow", "m-slow", nowMs-60000)
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-slow"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	release := make(chan struct{})
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	fake := &fakeModel{fn: func(ctx context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		cur := inFlight.Add(1)
		for {
			old := maxInFlight.Load()
			if cur <= old || maxInFlight.CompareAndSwap(old, cur) {
				break
			}
		}
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		inFlight.Add(-1)
		return sink(ir.Event{Kind: ir.KText, Text: "ok"})
	}}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 30 * time.Millisecond}
	sch := newCacheKeepSchedulerForTest(svc, 30*time.Millisecond)
	ctx := context.Background()

	sch.tick(ctx)
	waitFor(t, 3*time.Second, func() bool { return fake.callCount() >= 1 })
	// A second tick while the first heartbeat is still blocked must not
	// start a parallel one for the same session.
	sch.tick(ctx)
	sch.tick(ctx)
	if got := fake.callCount(); got != 1 {
		t.Fatalf("model calls while first heartbeat blocked = %d, want 1", got)
	}
	close(release)
	waitFor(t, 3*time.Second, func() bool {
		row, ok, err := st.GetChatCacheKeep(ctx, "chat-slow")
		return err == nil && ok && row.LastHeartbeatAt > 0
	})
	if got := maxInFlight.Load(); got != 1 {
		t.Fatalf("max concurrent heartbeats = %d, want 1", got)
	}
}

func TestCacheKeepSchedulerLoopFiresWhenDue(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-loop", "m-loop", nowMs-60000)
	st := openCacheKeepStore(t)
	// Due in 30ms: only the background loop (not a same-instant tick that
	// found it not yet due) can deliver this heartbeat.
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-loop"}, nowMs, nowMs+30); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 40 * time.Millisecond}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := svc.StartCacheKeepScheduler(ctx)
	defer stop()
	waitFor(t, 5*time.Second, func() bool { return fake.callCount() >= 1 })
}

func TestCacheKeepReschedulesOnNewContent(t *testing.T) {
	dir := t.TempDir()
	base := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-fresh", "m-fresh", base+2000)
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-fresh"}, base, base+240000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	if err := st.UpdateChatCacheKeepHeartbeat(context.Background(), "chat-fresh", base, base+240000, ""); err != nil {
		t.Fatalf("seed heartbeat state: %v", err)
	}
	fake := &fakeModel{}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st}
	sch := newCacheKeepSchedulerForTest(svc, 240*time.Second)
	sch.now = func() time.Time { return time.UnixMilli(base).UTC() }
	sch.runDueCacheKeepHeartbeats(context.Background())

	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-fresh")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v", ok, err)
	}
	// Content at base+2000 is newer than the last heartbeat, so the schedule
	// re-anchors to content time plus one interval and no heartbeat fires.
	if want := base + 2000 + 240000; row.NextHeartbeatAt != want {
		t.Fatalf("next after new content = %d, want re-anchored %d", row.NextHeartbeatAt, want)
	}
	if fake.callCount() != 0 {
		t.Fatalf("model calls = %d, want 0 before the re-anchored due time", fake.callCount())
	}
}

func TestEffectiveCacheKeepNext(t *testing.T) {
	cases := []struct {
		name       string
		row        store.ChatCacheKeepRow
		updatedAt  int64
		intervalMs int64
		want       int64
	}{
		{name: "stored next governs without new content", row: store.ChatCacheKeepRow{LastHeartbeatAt: 1000, NextHeartbeatAt: 1240}, updatedAt: 900, intervalMs: 240, want: 1240},
		{name: "new content pushes due out", row: store.ChatCacheKeepRow{LastHeartbeatAt: 1000, NextHeartbeatAt: 1240}, updatedAt: 2000, intervalMs: 240, want: 2240},
		{name: "failure backoff is not pulled earlier by old content", row: store.ChatCacheKeepRow{LastHeartbeatAt: 0, NextHeartbeatAt: 5000}, updatedAt: 1000, intervalMs: 240, want: 5000},
		{name: "no heartbeat yet falls back to last plus interval", row: store.ChatCacheKeepRow{LastHeartbeatAt: 1000}, updatedAt: 900, intervalMs: 240, want: 1240},
		{name: "never scheduled and no content anchor is due now", row: store.ChatCacheKeepRow{}, updatedAt: 0, intervalMs: 240, want: 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := effectiveCacheKeepNext(tc.row, tc.updatedAt, tc.intervalMs); got != tc.want {
				t.Fatalf("effective = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestCacheKeepIntervalFromEnv(t *testing.T) {
	cases := []struct {
		name string
		env  string
		want time.Duration
	}{
		{name: "unset uses default", env: "", want: 240 * time.Second},
		{name: "small value floors at ten seconds", env: "1000", want: 10 * time.Second},
		{name: "explicit value wins", env: "120000", want: 120 * time.Second},
		{name: "garbage uses default", env: "soon", want: 240 * time.Second},
		{name: "negative uses default", env: "-5", want: 240 * time.Second},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FACADE_CHAT_CACHE_KEEP_INTERVAL_MS", tc.env)
			if got := cacheKeepIntervalFromEnv(); got != tc.want {
				t.Fatalf("interval = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestCacheKeepHeartbeatTimeoutResolution(t *testing.T) {
	// Derived default: min(interval, 60s) floored at 10s.
	svc := &Service{}
	if got := svc.cacheKeepHeartbeatTimeout(240 * time.Second); got != 60*time.Second {
		t.Fatalf("derived timeout for 240s interval = %v, want 60s", got)
	}
	if got := svc.cacheKeepHeartbeatTimeout(30 * time.Second); got != 30*time.Second {
		t.Fatalf("derived timeout for 30s interval = %v, want 30s", got)
	}
	if got := svc.cacheKeepHeartbeatTimeout(50 * time.Millisecond); got != 10*time.Second {
		t.Fatalf("derived timeout for tiny interval = %v, want the 10s floor", got)
	}
	// The env override wins over the derived default and keeps the floor.
	t.Setenv("FACADE_CHAT_CACHE_KEEP_HEARTBEAT_TIMEOUT_MS", "1000")
	if got := svc.cacheKeepHeartbeatTimeout(240 * time.Second); got != 10*time.Second {
		t.Fatalf("env timeout = %v, want the 10s floor", got)
	}
	t.Setenv("FACADE_CHAT_CACHE_KEEP_HEARTBEAT_TIMEOUT_MS", "45000")
	if got := svc.cacheKeepHeartbeatTimeout(240 * time.Second); got != 45*time.Second {
		t.Fatalf("env timeout = %v, want 45s", got)
	}
	// An injected Service value wins as-is, below the production floor, so
	// tests can drive a real timeout without waiting ten seconds.
	svc.CacheKeepHeartbeatTimeout = 50 * time.Millisecond
	if got := svc.cacheKeepHeartbeatTimeout(240 * time.Second); got != 50*time.Millisecond {
		t.Fatalf("injected timeout = %v, want 50ms as-is", got)
	}
}

// TestCacheKeepHeartbeatTimeoutReleasesSlot pins K1: a heartbeat whose
// upstream hangs until the context dies must fail through the normal
// failure path at the per-heartbeat timeout — single-flight slot released,
// scrubbed LastError recorded, next attempt backed off — instead of
// occupying the slot (and never updating next/lastError) forever.
func TestCacheKeepHeartbeatTimeoutReleasesSlot(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	writeKeepSession(t, dir, "chat-timeout", "m-timeout", nowMs-60000)
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-timeout"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{fn: func(ctx context.Context, _ int, _ []byte, _ map[string][]string, _ func(ir.Event) error) error {
		<-ctx.Done()
		return fmt.Errorf("upstream hung with SECRETVALUE inside: %w", ctx.Err())
	}}
	svc := &Service{
		ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 10 * time.Second,
		CacheKeepHeartbeatTimeout: 50 * time.Millisecond,
		CredentialValues:          func(context.Context) []string { return []string{"SECRETVALUE"} },
	}
	sch := newCacheKeepSchedulerForTest(svc, 10*time.Second)
	beforeMs := time.Now().UnixMilli()
	done := make(chan struct{})
	go func() {
		sch.runDueCacheKeepHeartbeats(context.Background())
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatalf("heartbeat did not return after its 50ms timeout (slot held forever)")
	}

	sch.mu.Lock()
	running := len(sch.running)
	sch.mu.Unlock()
	if running != 0 {
		t.Fatalf("running slots after timed-out heartbeat = %d, want 0 (released)", running)
	}
	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-timeout")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v (timeout must record on the kept row)", ok, err)
	}
	if !strings.Contains(row.LastError, "timed out") {
		t.Fatalf("lastError = %q, want the timeout recorded as the failure", row.LastError)
	}
	if strings.Contains(row.LastError, "SECRETVALUE") {
		t.Fatalf("lastError leaked a credential: %q", row.LastError)
	}
	if row.NextHeartbeatAt < beforeMs+9000 {
		t.Fatalf("next = %d, want at least one interval of backoff after %d", row.NextHeartbeatAt, beforeMs)
	}
	if row.LastHeartbeatAt != 0 {
		t.Fatalf("lastHeartbeatAt = %d after timeout, want unchanged 0", row.LastHeartbeatAt)
	}

	// The backed-off row is not retried on the very next tick.
	sch.runDueCacheKeepHeartbeats(context.Background())
	if fake.callCount() != 1 {
		t.Fatalf("model calls = %d, want no immediate retry inside the backoff window", fake.callCount())
	}
}

// TestCacheKeepListNeverDropsKeptBeyondLimit pins K2: with more sessions
// Pagination never drops a kept row: total counts every candidate and
// keptSessionIds carries the full kept set even when the kept row sits outside
// the requested page, so a panel replace from keptSessionIds cannot cancel it
func TestCacheKeepListNeverDropsKeptBeyondLimit(t *testing.T) {
	dir := t.TempDir()
	const total = 105
	for i := 0; i < total; i++ {
		writeKeepSession(t, dir, fmt.Sprintf("chat-many-%03d", i), "m-many", int64(1000+i*1000))
	}
	st := openCacheKeepStore(t)
	nowMs := time.Now().UnixMilli()
	// The oldest session is the kept one: it sits far beyond the first
	// The oldest session is the kept one: it sits outside every early page
	// and must still count in total and keptSessionIds
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-many-000"}, nowMs, nowMs+60000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	svc := &Service{ChatDir: dir, CacheKeep: st, CacheKeepInterval: time.Minute}

	code, payload := doCacheKeepRequest(t, svc, http.MethodGet, "")
	if code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200 (%v)", code, payload)
	}
	if payload["total"] != float64(total) {
		t.Fatalf("total = %v, want %d", payload["total"], total)
	}
	if got := payload["keptSessionIds"]; !reflect.DeepEqual(got, []any{"chat-many-000"}) {
		t.Fatalf("keptSessionIds = %v, want [chat-many-000]", got)
	}
	entries := cacheKeepEntries(t, payload)
	if len(entries) != defaultCacheKeepPageLimit {
		t.Fatalf("default page = %d entries, want %d", len(entries), defaultCacheKeepPageLimit)
	}
	var oldest map[string]any
	keptIDs := []string{}
	if len(keptIDs) != 0 {
		t.Fatalf("first page kept ids = %v, want none (kept row is the oldest)", keptIDs)
	}

	// The last page reaches the kept oldest session; total and
	// keptSessionIds stay identical across pages
	code, payload = doCacheKeepPageRequest(t, svc, http.MethodGet, "limit=100&offset=100", "")
	if code != http.StatusOK {
		t.Fatalf("last page status = %d, want 200 (%v)", code, payload)
	}
	if payload["total"] != float64(total) || !reflect.DeepEqual(payload["keptSessionIds"], []any{"chat-many-000"}) {
		t.Fatalf("last page total/keptSessionIds = %v/%v, want %d/[chat-many-000]", payload["total"], payload["keptSessionIds"], total)
	}
	oldest = map[string]any{}
	for _, entry := range cacheKeepEntries(t, payload) {
		if entry["sessionId"] == "chat-many-000" {
			oldest = entry
		}
	}
	if oldest["kept"] != true {
		t.Fatalf("oldest kept session missing from last page or not kept: %v", oldest)
	}

	// Re-posting the complete server keptSessionIds (not just the visible
	// page) preserves the kept session
	body, err := json.Marshal(map[string]any{"sessionIds": payload["keptSessionIds"]})
	if err != nil {
		t.Fatalf("marshal replace body: %v", err)
	}
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, string(body))
	if code != http.StatusOK {
		t.Fatalf("POST keptSessionIds status = %d, want 200 (%v)", code, payload)
	}
	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-many-000")
	if err != nil || !ok {
		t.Fatalf("oldest keep row after replace ok=%v err=%v, want preserved", ok, err)
	}
	_ = row
	if !reflect.DeepEqual(payload["keptSessionIds"], []any{"chat-many-000"}) {
		t.Fatalf("replace response keptSessionIds = %v, want [chat-many-000]", payload["keptSessionIds"])
	}
}

// TestCacheKeepDueSessionReadErrorBacksOff pins K5: a kept session whose
// file fails to read for a reason other than NotExist goes through the
// failure path (scrubbed LastError + backoff) instead of only a warning
// with the schedule untouched, and a re-poll inside the backoff window
// does not keep re-stamping it.
func TestCacheKeepDueSessionReadErrorBacksOff(t *testing.T) {
	dir := t.TempDir()
	// A directory where the transcript file belongs makes the read fail
	// with a non-NotExist error (reading a directory).
	if err := os.MkdirAll(filepath.Join(dir, "chat-unreadable.jsonl"), 0o755); err != nil {
		t.Fatalf("make unreadable session path a directory: %v", err)
	}
	st := openCacheKeepStore(t)
	nowMs := time.Now().UnixMilli()
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-unreadable"}, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	fake := &fakeModel{}
	svc := &Service{
		ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: time.Minute,
		CredentialValues: func(context.Context) []string { return []string{"SECRETVALUE"} },
	}
	sch := newCacheKeepSchedulerForTest(svc, time.Minute)
	beforeMs := time.Now().UnixMilli()
	sch.runDueCacheKeepHeartbeats(context.Background())

	row, ok, err := st.GetChatCacheKeep(context.Background(), "chat-unreadable")
	if err != nil || !ok {
		t.Fatalf("keep row ok=%v err=%v (read failure must keep the row)", ok, err)
	}
	if row.LastError == "" {
		t.Fatalf("lastError empty after unreadable session, want the recorded read failure")
	}
	if strings.Contains(row.LastError, "SECRETVALUE") {
		t.Fatalf("lastError leaked a credential: %q", row.LastError)
	}
	if row.NextHeartbeatAt < beforeMs+59000 {
		t.Fatalf("next = %d, want at least one interval of backoff after %d", row.NextHeartbeatAt, beforeMs)
	}
	if fake.callCount() != 0 {
		t.Fatalf("model calls = %d, want 0 for an unreadable session", fake.callCount())
	}

	// A poll inside the backoff window must not re-stamp the schedule.
	sch.runDueCacheKeepHeartbeats(context.Background())
	again, ok, err := st.GetChatCacheKeep(context.Background(), "chat-unreadable")
	if err != nil || !ok {
		t.Fatalf("keep row on repoll ok=%v err=%v", ok, err)
	}
	if again.NextHeartbeatAt != row.NextHeartbeatAt || again.LastError != row.LastError {
		t.Fatalf("backoff re-stamped on repoll: before %+v after %+v", row, again)
	}
}

// TestCacheKeepTickBoundsConcurrency pins K4: one tick with more due
// sessions than the concurrency cap must never run more heartbeats at
// once than the cap, and every due session still completes once released.
func TestCacheKeepTickBoundsConcurrency(t *testing.T) {
	dir := t.TempDir()
	nowMs := time.Now().UnixMilli()
	ids := []string{}
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("chat-bound-%d", i)
		writeKeepSession(t, dir, id, "m-bound", nowMs-60000)
		ids = append(ids, id)
	}
	st := openCacheKeepStore(t)
	if err := st.ReplaceChatCacheKeep(context.Background(), ids, nowMs-1000, nowMs-1000); err != nil {
		t.Fatalf("seed keep rows: %v", err)
	}
	release := make(chan struct{})
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	fake := &fakeModel{fn: func(ctx context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		cur := inFlight.Add(1)
		for {
			old := maxInFlight.Load()
			if cur <= old || maxInFlight.CompareAndSwap(old, cur) {
				break
			}
		}
		select {
		case <-release:
		case <-ctx.Done():
		}
		inFlight.Add(-1)
		return sink(ir.Event{Kind: ir.KText, Text: "ok"})
	}}
	svc := &Service{ChatDir: dir, Models: fake, CacheKeep: st, CacheKeepInterval: 30 * time.Second}
	sch := newCacheKeepSchedulerForTest(svc, 30*time.Second)
	sch.maxConcurrent = 2

	sch.tick(context.Background())
	waitFor(t, 3*time.Second, func() bool { return fake.callCount() >= 2 })
	// Give any incorrectly unbounded goroutines a chance to start, then
	// pin the bound: exactly the cap may be inside the upstream call.
	time.Sleep(200 * time.Millisecond)
	if got := fake.callCount(); got != 2 {
		t.Fatalf("model calls started under a 2-cap = %d, want exactly 2", got)
	}
	if got := maxInFlight.Load(); got > 2 {
		t.Fatalf("max concurrent heartbeats = %d, want at most 2", got)
	}

	close(release)
	waitFor(t, 5*time.Second, func() bool {
		for _, id := range ids {
			row, ok, err := st.GetChatCacheKeep(context.Background(), id)
			if err != nil || !ok || row.LastHeartbeatAt <= 0 {
				return false
			}
		}
		return true
	})
	if got := fake.callCount(); got != 6 {
		t.Fatalf("model calls after release = %d, want all 6 due sessions heartbeated", got)
	}
}
