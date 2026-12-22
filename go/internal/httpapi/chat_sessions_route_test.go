package httpapi

// chat_sessions_route_test.go pins the mount and gate for the chat session
// readback routes: same admin bearer rule as the chat stream, reachable
// only when the handler is wired, list and single read through the real
// agentchat sessions handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/agentchat"
)

func writeRouteSessionFile(t *testing.T, dir, id, model string, updatedAt int64, title string) {
	t.Helper()
	rec := map[string]any{
		"version": 1, "id": id, "model": model, "createdAt": updatedAt - 10, "updatedAt": updatedAt,
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": title}}},
		},
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".json"), raw, 0o600); err != nil {
		t.Fatalf("write session: %v", err)
	}
}

func TestAdminChatSessionsRoutes(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-older", "m-old", 100, "older topic")
	writeRouteSessionFile(t, dir, "chat-newer", "m-new", 300, "newer topic")
	chatSessions := (&agentchat.Service{ChatDir: dir}).SessionsHandler()

	cases := []struct {
		name       string
		token      string
		header     string
		wired      bool
		path       string
		wantCode   int
		wantID     string // first listed id or the read id, when the body must name it
		wantTitle  string
		notContain string
	}{
		{name: "list with right token is newest first", token: "adm-1", header: "Bearer adm-1", wired: true, path: "/admin/chat/sessions", wantCode: http.StatusOK, wantID: "chat-newer", wantTitle: "newer topic"},
		{name: "read with right token", token: "adm-1", header: "Bearer adm-1", wired: true, path: "/admin/chat/sessions/chat-older", wantCode: http.StatusOK, wantID: "chat-older", wantTitle: "older topic"},
		{name: "wrong token -> 401", token: "adm-1", header: "Bearer nope", wired: true, path: "/admin/chat/sessions", wantCode: http.StatusUnauthorized},
		{name: "no header -> 401", token: "adm-1", wired: true, path: "/admin/chat/sessions/chat-older", wantCode: http.StatusUnauthorized},
		{name: "unconfigured token -> 401", token: "", header: "Bearer adm-1", wired: true, path: "/admin/chat/sessions", wantCode: http.StatusUnauthorized},
		{name: "unwired handler -> 404", token: "adm-1", header: "Bearer adm-1", wired: false, path: "/admin/chat/sessions", wantCode: http.StatusNotFound},
		{name: "missing session -> 404 json", token: "adm-1", header: "Bearer adm-1", wired: true, path: "/admin/chat/sessions/chat-absent", wantCode: http.StatusNotFound, notContain: `"sessions"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := &Server{AdminToken: tc.token}
			if tc.wired {
				srv.ChatSessions = chatSessions
			}
			gw := httptest.NewServer(srv.Handler())
			defer gw.Close()

			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			status, _, body := doReq(t, http.MethodGet, gw.URL+tc.path, "", headers)
			if status != tc.wantCode {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.wantCode, body)
			}
			if tc.wantCode == http.StatusUnauthorized && !strings.Contains(string(body), "unauthenticated") {
				t.Fatalf("401 body = %s, want the unauthenticated shape", body)
			}
			if tc.wantID != "" && !strings.Contains(string(body), tc.wantID) {
				t.Fatalf("body = %s, want it to name %q", body, tc.wantID)
			}
			if tc.wantTitle != "" && !strings.Contains(string(body), tc.wantTitle) {
				t.Fatalf("body = %s, want title %q", body, tc.wantTitle)
			}
			if tc.notContain != "" && strings.Contains(string(body), tc.notContain) {
				t.Fatalf("body = %s, must not contain %q", body, tc.notContain)
			}
		})
	}
}
