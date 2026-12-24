package agentchat

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func doCacheKeepPageRequest(t *testing.T, svc *Service, method, query, body string) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(svc.CacheKeepHandler())
	t.Cleanup(srv.Close)
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	url := srv.URL + "/admin/chat/cache-keep"
	if query != "" {
		url += "?" + query
	}
	req, err := http.NewRequest(method, url, reader)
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

// GET /admin/chat/cache-keep paginates candidates while total and
// keptSessionIds describe the whole server state; POST accepts the full
// sessionIds replacement and still honours response pagination
func TestCacheKeepPaginationDefaultsCapAndOutOfRange(t *testing.T) {
	dir := t.TempDir()
	const total = 35
	for i := 0; i < total; i++ {
		writeKeepSession(t, dir, fmt.Sprintf("chat-page-%03d", i), "m-page", int64(1000+i*1000))
	}
	st := openCacheKeepStore(t)
	nowMs := time.Now().UnixMilli()
	kept := []string{"chat-page-000", "chat-page-020", "chat-page-034"}
	if err := st.ReplaceChatCacheKeep(context.Background(), kept, nowMs, nowMs+60000); err != nil {
		t.Fatalf("seed keep rows: %v", err)
	}
	svc := &Service{ChatDir: dir, CacheKeep: st, CacheKeepInterval: time.Minute}
	wantKept := []any{"chat-page-000", "chat-page-020", "chat-page-034"}

	check := func(query string, wantIDs []string) {
		t.Helper()
		code, payload := doCacheKeepPageRequest(t, svc, http.MethodGet, query, "")
		if code != http.StatusOK {
			t.Fatalf("GET %q status = %d, want 200 (%v)", query, code, payload)
		}
		if payload["total"] != float64(total) {
			t.Fatalf("GET %q total = %v, want %d", query, payload["total"], total)
		}
		if !reflect.DeepEqual(payload["keptSessionIds"], wantKept) {
			t.Fatalf("GET %q keptSessionIds = %v, want %v", query, payload["keptSessionIds"], wantKept)
		}
		entries := cacheKeepEntries(t, payload)
		got := make([]string, 0, len(entries))
		for _, entry := range entries {
			got = append(got, entry["sessionId"].(string))
		}
		if !reflect.DeepEqual(got, wantIDs) {
			t.Fatalf("GET %q sessions = %v, want %v", query, got, wantIDs)
		}
	}

	defaultIDs := make([]string, 0, 20)
	for i := total - 1; i >= total-defaultCacheKeepPageLimit; i-- {
		defaultIDs = append(defaultIDs, fmt.Sprintf("chat-page-%03d", i))
	}
	check("", defaultIDs)
	check("limit=5&offset=20", []string{"chat-page-014", "chat-page-013", "chat-page-012", "chat-page-011", "chat-page-010"})
	check("limit=500", func() []string {
		out := make([]string, 0, total)
		for i := total - 1; i >= 0; i-- {
			out = append(out, fmt.Sprintf("chat-page-%03d", i))
		}
		return out
	}())
	check("offset=100", []string{})
	check("limit=abc&offset=-3", defaultIDs)

	// POST replaces the complete kept set and applies response pagination
	body, err := json.Marshal(map[string]any{"sessionIds": []string{"chat-page-001", "chat-page-030"}})
	if err != nil {
		t.Fatalf("marshal replace: %v", err)
	}
	code, payload := doCacheKeepPageRequest(t, svc, http.MethodPost, "limit=1&offset=0", string(body))
	if code != http.StatusOK {
		t.Fatalf("POST status = %d, want 200 (%v)", code, payload)
	}
	if payload["total"] != float64(total) || !reflect.DeepEqual(payload["keptSessionIds"], []any{"chat-page-001", "chat-page-030"}) {
		t.Fatalf("POST total/keptSessionIds = %v/%v, want %d/[chat-page-001 chat-page-030]", payload["total"], payload["keptSessionIds"], total)
	}
	if entries := cacheKeepEntries(t, payload); len(entries) != 1 || entries[0]["sessionId"] != "chat-page-034" || entries[0]["kept"] != false {
		t.Fatalf("POST page = %v, want the single newest unkept entry", entries)
	}
}

// A kept row whose transcript was removed still counts in total and
// keptSessionIds even though it is outside the candidate files
func TestCacheKeepPaginationCountsOrphanKeptRow(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 25; i++ {
		writeKeepSession(t, dir, fmt.Sprintf("chat-orphan-%03d", i), "m-orphan", int64(1000+i*1000))
	}
	st := openCacheKeepStore(t)
	// An old timestamp places the orphan row on the last page
	nowMs := int64(500)
	if err := st.ReplaceChatCacheKeep(context.Background(), []string{"chat-orphan-gone"}, nowMs, nowMs+60000); err != nil {
		t.Fatalf("seed keep row: %v", err)
	}
	svc := &Service{ChatDir: dir, CacheKeep: st, CacheKeepInterval: time.Minute}
	code, payload := doCacheKeepPageRequest(t, svc, http.MethodGet, "limit=100&offset=20", "")
	if code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200 (%v)", code, payload)
	}
	if payload["total"] != float64(26) || !reflect.DeepEqual(payload["keptSessionIds"], []any{"chat-orphan-gone"}) {
		t.Fatalf("total/keptSessionIds = %v/%v, want 26/[chat-orphan-gone]", payload["total"], payload["keptSessionIds"])
	}
	entries := cacheKeepEntries(t, payload)
	found := false
	for _, entry := range entries {
		if entry["sessionId"] == "chat-orphan-gone" && entry["kept"] == true {
			found = true
		}
	}
	if !found {
		t.Fatalf("orphan kept row missing from last page: %v", entries)
	}
	// The orphan kept row validates on replace through keptSet
	body, err := json.Marshal(map[string]any{"sessionIds": []string{"chat-orphan-gone"}})
	if err != nil {
		t.Fatalf("marshal replace: %v", err)
	}
	code, payload = doCacheKeepRequest(t, svc, http.MethodPost, string(body))
	if code != http.StatusOK || !reflect.DeepEqual(payload["keptSessionIds"], []any{"chat-orphan-gone"}) {
		t.Fatalf("POST orphan kept set status = %d payload = %v, want 200 with keptSessionIds", code, payload)
	}
}
