package httpapi

// chat_cache_keep_route_test.go pins the mount and gate for the cache-keep
// routes (task #28): same admin bearer rule as the other chat endpoints,
// reachable only when the handler is wired, GET/POST through the real
// agentchat handler over a migrated store.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"agentfacade/internal/agentchat"
	"agentfacade/internal/store"
)

func TestAdminChatCacheKeepRoutes(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-keep-route", "m-keep", 5000, "keep this warm")
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	svc := &agentchat.Service{ChatDir: dir, CacheKeep: st}
	handler := svc.CacheKeepHandler()
	auth := map[string]string{"Authorization": "Bearer adm-1"}

	gates := []struct {
		name   string
		method string
		path   string
		token  string
		header string
		wired  bool
		body   string
		want   int
	}{
		{name: "get with right token", method: http.MethodGet, path: "/admin/chat/cache-keep", token: "adm-1", header: "Bearer adm-1", wired: true, want: http.StatusOK},
		{name: "wrong token -> 401", method: http.MethodGet, path: "/admin/chat/cache-keep", token: "adm-1", header: "Bearer nope", wired: true, want: http.StatusUnauthorized},
		{name: "no header -> 401", method: http.MethodPost, path: "/admin/chat/cache-keep", token: "adm-1", wired: true, body: `{"sessionIds":[]}`, want: http.StatusUnauthorized},
		{name: "unconfigured token -> 401", method: http.MethodGet, path: "/admin/chat/cache-keep", token: "", header: "Bearer adm-1", wired: true, want: http.StatusUnauthorized},
		{name: "unwired handler -> 404", method: http.MethodGet, path: "/admin/chat/cache-keep", token: "adm-1", header: "Bearer adm-1", wired: false, want: http.StatusNotFound},
	}
	for _, tc := range gates {
		t.Run(tc.name, func(t *testing.T) {
			srv := &Server{AdminToken: tc.token}
			if tc.wired {
				srv.ChatCacheKeep = handler
			}
			gw := httptest.NewServer(srv.Handler())
			defer gw.Close()
			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			status, _, body := doReq(t, tc.method, gw.URL+tc.path, tc.body, headers)
			if status != tc.want {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.want, body)
			}
			if tc.want == http.StatusUnauthorized && !strings.Contains(string(body), "unauthenticated") {
				t.Fatalf("401 body = %s, want the unauthenticated shape", body)
			}
			if tc.want == http.StatusOK && !strings.Contains(string(body), `"sessionId":"chat-keep-route"`) {
				t.Fatalf("GET body = %s, want the kept-candidate session listed", body)
			}
		})
	}

	// Full flow over one wired server: select, see kept=true, clear, and an
	// unknown id is a 400 that names it.
	gw := httptest.NewServer((&Server{AdminToken: "adm-1", ChatCacheKeep: handler}).Handler())
	defer gw.Close()

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/admin/chat/cache-keep", `{"sessionIds":["chat-keep-route"]}`, auth)
	if status != http.StatusOK {
		t.Fatalf("POST keep status = %d, want 200 (body %s)", status, body)
	}
	var payload struct {
		Sessions []struct {
			SessionID string `json:"sessionId"`
			Title     string `json:"title"`
			Model     string `json:"model"`
			Kept      bool   `json:"kept"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode POST response: %v", err)
	}
	if len(payload.Sessions) != 1 || payload.Sessions[0].SessionID != "chat-keep-route" ||
		payload.Sessions[0].Model != "m-keep" || payload.Sessions[0].Title != "keep this warm" ||
		!payload.Sessions[0].Kept {
		t.Fatalf("POST response sessions = %+v, want the selected session kept with model/title", payload.Sessions)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/admin/chat/cache-keep", `{"sessionIds":["chat-absent"]}`, auth)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "chat-absent") {
		t.Fatalf("POST unknown status = %d body = %s, want 400 naming chat-absent", status, body)
	}
	rows, err := st.ListChatCacheKeep(context.Background())
	if err != nil || len(rows) != 1 {
		t.Fatalf("store rows after rejected post = %v err=%v, want the earlier selection intact", rows, err)
	}

	status, _, body = doReq(t, http.MethodPost, gw.URL+"/admin/chat/cache-keep", `{"sessionIds":[]}`, auth)
	if status != http.StatusOK || strings.Contains(string(body), `"kept":true`) {
		t.Fatalf("POST clear status = %d body = %s, want 200 with nothing kept", status, body)
	}
}

// TestAdminChatSessionsAndCacheKeepCoexistMount pins K3's coexistence half:
// one router carrying both the sessions handler and the cache-keep handler
// serves rename, session list, and cache-keep list/select together, so the
// two mounts can never again drift into a half-wired registration.
func TestAdminChatSessionsAndCacheKeepCoexistMount(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-coexist", "m-coexist", 5000, "coexist topic")
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	svc := &agentchat.Service{ChatDir: dir, CacheKeep: st}
	srv := &Server{
		AdminToken:    "adm-1",
		ChatSessions:  svc.SessionsHandler(),
		ChatCacheKeep: svc.CacheKeepHandler(),
	}
	gw := httptest.NewServer(srv.Handler())
	defer gw.Close()
	auth := map[string]string{"Authorization": "Bearer adm-1"}

	status, _, body := doReq(t, http.MethodGet, gw.URL+"/admin/chat/cache-keep", "", auth)
	if status != http.StatusOK || !strings.Contains(string(body), `"sessionId":"chat-coexist"`) {
		t.Fatalf("GET cache-keep status = %d body = %s, want 200 listing chat-coexist", status, body)
	}
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/admin/chat/sessions/chat-coexist/rename", `{"title":"Coexist Title"}`, auth)
	if status != http.StatusOK || !strings.Contains(string(body), `"title":"Coexist Title"`) {
		t.Fatalf("POST rename status = %d body = %s, want 200 with the new title", status, body)
	}
	status, _, body = doReq(t, http.MethodGet, gw.URL+"/admin/chat/sessions", "", auth)
	if status != http.StatusOK || !strings.Contains(string(body), `"title":"Coexist Title"`) {
		t.Fatalf("GET sessions status = %d body = %s, want the renamed title", status, body)
	}
	status, _, body = doReq(t, http.MethodPost, gw.URL+"/admin/chat/cache-keep", `{"sessionIds":["chat-coexist"]}`, auth)
	if status != http.StatusOK || !strings.Contains(string(body), `"kept":true`) {
		t.Fatalf("POST cache-keep status = %d body = %s, want 200 with chat-coexist kept", status, body)
	}
}

// TestAdminChatRenameRouteRegisteredOnce pins K3's duplication half: the
// rename pattern must be registered exactly once in Handler. Chi silently
// tolerates a duplicate Handle for the same pattern (the second mount just
// overrides the first with the identical handler), so no behavioral mount
// test can observe the duplication — counting the registration lines in
// the router source is the only guard that goes red when a copy returns.
func TestAdminChatRenameRouteRegisteredOnce(t *testing.T) {
	data, err := os.ReadFile("httpapi.go")
	if err != nil {
		t.Fatalf("read router source: %v", err)
	}
	needle := `r.Handle("/admin/chat/sessions/{id}/rename"`
	if got := strings.Count(string(data), needle); got != 1 {
		t.Fatalf("rename route registrations = %d, want exactly 1", got)
	}
}
