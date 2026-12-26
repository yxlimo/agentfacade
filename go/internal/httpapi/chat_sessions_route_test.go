package httpapi

// chat_sessions_route_test.go pins the mount and gate for the chat session
// readback routes: same admin bearer rule as the chat stream, reachable
// only when the handler is wired, list and single read through the real
// agentchat sessions handler

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/agentchat"
)

func writeRouteSessionFile(t *testing.T, dir, id, model string, updatedAt int64, title string) {
	t.Helper()
	ts := func(ms int64) string {
		return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	lines := []string{
		`{"type":"session","version":3,"id":"` + id + `","timestamp":"` + ts(updatedAt-10) + `","cwd":"/tmp"}`,
		`{"type":"model_change","id":"00000001","parentId":null,"timestamp":"` + ts(updatedAt) + `","modelId":"` + model + `"}`,
		`{"type":"message","id":"00000002","parentId":"00000001","timestamp":"` + ts(updatedAt) + `","message":{"role":"user","content":[{"type":"text","text":"` + title + `"}]}}`,
	}
	raw := []byte(strings.Join(lines, "\n") + "\n")
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), raw, 0o600); err != nil {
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

func TestAdminChatSessionCloseRoute(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-close-route", "m-close", 200, "close me via route")
	writeRouteSessionFile(t, dir, "chat-stays-route", "m-stay", 100, "stay via route")
	chatSessions := (&agentchat.Service{ChatDir: dir}).SessionsHandler()
	activePath := filepath.Join(dir, "chat-close-route.jsonl")
	archivedPath := filepath.Join(dir, "archive", "chat-close-route.jsonl")

	authHeaders := func(token string) map[string]string {
		if token == "" {
			return map[string]string{}
		}
		return map[string]string{"Authorization": "Bearer " + token}
	}

	// Gate and rejection cases run against one wired server and must leave
	// the active file exactly where it started
	gw := httptest.NewServer((&Server{AdminToken: "adm-1", ChatSessions: chatSessions}).Handler())
	defer gw.Close()
	closeURL := gw.URL + "/admin/chat/sessions/chat-close-route/close"

	rejections := []struct {
		name       string
		method     string
		path       string
		token      string
		wantCode   int
		notContain string
	}{
		{name: "get close -> 405", method: http.MethodGet, path: "/admin/chat/sessions/chat-close-route/close", token: "adm-1", wantCode: http.StatusMethodNotAllowed},
		{name: "put close -> 405", method: http.MethodPut, path: "/admin/chat/sessions/chat-close-route/close", token: "adm-1", wantCode: http.StatusMethodNotAllowed},
		{name: "delete close -> 405", method: http.MethodDelete, path: "/admin/chat/sessions/chat-close-route/close", token: "adm-1", wantCode: http.StatusMethodNotAllowed},
		{name: "wrong token -> 401", method: http.MethodPost, path: "/admin/chat/sessions/chat-close-route/close", token: "nope", wantCode: http.StatusUnauthorized},
		{name: "no header -> 401", method: http.MethodPost, path: "/admin/chat/sessions/chat-close-route/close", token: "", wantCode: http.StatusUnauthorized},
		{name: "invalid plain id -> 400", method: http.MethodPost, path: "/admin/chat/sessions/-bad-start/close", token: "adm-1", wantCode: http.StatusBadRequest},
		{name: "encoded traversal id -> 400", method: http.MethodPost, path: "/admin/chat/sessions/..%2Fsecret/close", token: "adm-1", wantCode: http.StatusBadRequest},
		{name: "missing session -> 404", method: http.MethodPost, path: "/admin/chat/sessions/chat-absent/close", token: "adm-1", wantCode: http.StatusNotFound},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			status, _, body := doReq(t, tc.method, gw.URL+tc.path, "", authHeaders(tc.token))
			if status != tc.wantCode {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.wantCode, body)
			}
			if tc.wantCode == http.StatusUnauthorized && !strings.Contains(string(body), "unauthenticated") {
				t.Fatalf("401 body = %s, want the unauthenticated shape", body)
			}
			if _, err := os.Stat(activePath); err != nil {
				t.Fatalf("rejected close moved the active file: %v", err)
			}
			if _, err := os.Stat(archivedPath); !os.IsNotExist(err) {
				t.Fatalf("rejected close created the archived file (stat err = %v)", err)
			}
		})
	}

	// The accepted close: 200 naming the id, file moved into archive
	status, _, body := doReq(t, http.MethodPost, closeURL, "", authHeaders("adm-1"))
	if status != http.StatusOK {
		t.Fatalf("close status = %d, want 200 (body %s)", status, body)
	}
	if !strings.Contains(string(body), `"ok":true`) || !strings.Contains(string(body), "chat-close-route") {
		t.Fatalf("close body = %s, want ok:true naming chat-close-route", body)
	}
	if _, err := os.Stat(activePath); !os.IsNotExist(err) {
		t.Fatalf("active file after routed close: stat err = %v, want not-exist", err)
	}
	if _, err := os.Stat(archivedPath); err != nil {
		t.Fatalf("archived file after routed close: %v", err)
	}

	// After closing, the same token's list and read no longer see the
	// session, the survivor stays, and a repeat close is 404
	status, _, body = doReq(t, http.MethodGet, gw.URL+"/admin/chat/sessions", "", authHeaders("adm-1"))
	if status != http.StatusOK || strings.Contains(string(body), "chat-close-route") || !strings.Contains(string(body), "chat-stays-route") {
		t.Fatalf("list after close status = %d body = %s, want only the surviving session", status, body)
	}
	status, _, body = doReq(t, http.MethodGet, gw.URL+"/admin/chat/sessions/chat-close-route", "", authHeaders("adm-1"))
	if status != http.StatusNotFound {
		t.Fatalf("read closed session status = %d, want 404 (body %s)", status, body)
	}
	status, _, body = doReq(t, http.MethodPost, closeURL, "", authHeaders("adm-1"))
	if status != http.StatusNotFound {
		t.Fatalf("repeat close status = %d, want 404 (body %s)", status, body)
	}
}

func TestAdminChatSessionCloseRouteGates(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-gated", "m-gated", 100, "gated topic")
	chatSessions := (&agentchat.Service{ChatDir: dir}).SessionsHandler()
	closePath := "/admin/chat/sessions/chat-gated/close"

	cases := []struct {
		name   string
		token  string
		header string
		wired  bool
		want   int
	}{
		{name: "unwired handler -> 404", token: "adm-1", header: "Bearer adm-1", wired: false, want: http.StatusNotFound},
		{name: "unconfigured token -> 401", token: "", header: "Bearer adm-1", wired: true, want: http.StatusUnauthorized},
		{name: "wrong token -> 401", token: "adm-1", header: "Bearer nope", wired: true, want: http.StatusUnauthorized},
		{name: "no header -> 401", token: "adm-1", wired: true, want: http.StatusUnauthorized},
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
			status, _, body := doReq(t, http.MethodPost, gw.URL+closePath, "", headers)
			if status != tc.want {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.want, body)
			}
			if _, err := os.Stat(filepath.Join(dir, "chat-gated.jsonl")); err != nil {
				t.Fatalf("gated close moved the active file: %v", err)
			}
		})
	}
}

// TestAdminChatSessionRenameRoute pins the rename mount behind the same
// admin bearer gate: wrong token and unwired handler never touch the file,
// an accepted rename is visible in the very next list
func TestAdminChatSessionRenameRoute(t *testing.T) {
	dir := t.TempDir()
	writeRouteSessionFile(t, dir, "chat-rename-route", "m-rename", 200, "derived topic")
	chatSessions := (&agentchat.Service{ChatDir: dir}).SessionsHandler()
	filePath := filepath.Join(dir, "chat-rename-route.jsonl")
	before, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("read session before rename: %v", err)
	}
	renameURL := "/admin/chat/sessions/chat-rename-route/rename"
	body := `{"title":"Routed Title"}`

	gates := []struct {
		name   string
		token  string
		header string
		wired  bool
		want   int
	}{
		{name: "wrong token -> 401", token: "adm-1", header: "Bearer nope", wired: true, want: http.StatusUnauthorized},
		{name: "no header -> 401", token: "adm-1", wired: true, want: http.StatusUnauthorized},
		{name: "unconfigured token -> 401", token: "", header: "Bearer adm-1", wired: true, want: http.StatusUnauthorized},
		{name: "unwired handler -> 404", token: "adm-1", header: "Bearer adm-1", wired: false, want: http.StatusNotFound},
	}
	for _, tc := range gates {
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
			status, _, respBody := doReq(t, http.MethodPost, gw.URL+renameURL, body, headers)
			if status != tc.want {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.want, respBody)
			}
			after, err := os.ReadFile(filePath)
			if err != nil {
				t.Fatalf("read session after gated rename: %v", err)
			}
			if string(after) != string(before) {
				t.Fatalf("gated rename changed the file:\nbefore %s\nafter %s", before, after)
			}
		})
	}

	gw := httptest.NewServer((&Server{AdminToken: "adm-1", ChatSessions: chatSessions}).Handler())
	defer gw.Close()
	auth := map[string]string{"Authorization": "Bearer adm-1"}

	status, _, respBody := doReq(t, http.MethodGet, gw.URL+renameURL, "", auth)
	if status != http.StatusMethodNotAllowed {
		t.Fatalf("GET rename status = %d, want 405 (body %s)", status, respBody)
	}
	status, _, respBody = doReq(t, http.MethodPost, gw.URL+"/admin/chat/sessions/chat-rename-route/rename", `{"title":"  "}`, auth)
	if status != http.StatusBadRequest {
		t.Fatalf("empty rename status = %d, want 400 (body %s)", status, respBody)
	}
	status, _, respBody = doReq(t, http.MethodPost, gw.URL+renameURL, body, auth)
	if status != http.StatusOK || !strings.Contains(string(respBody), `"title":"Routed Title"`) || !strings.Contains(string(respBody), "chat-rename-route") {
		t.Fatalf("rename status = %d body = %s, want 200 naming id and title", status, respBody)
	}
	status, _, respBody = doReq(t, http.MethodGet, gw.URL+"/admin/chat/sessions", "", auth)
	if status != http.StatusOK || !strings.Contains(string(respBody), `"title":"Routed Title"`) {
		t.Fatalf("list after rename status = %d body = %s, want Routed Title", status, respBody)
	}
}
