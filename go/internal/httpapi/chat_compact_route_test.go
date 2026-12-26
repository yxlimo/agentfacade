package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestAdminChatCompactRoute pins the mount and its gate: the compaction
// endpoint shares the admin bearer rule with the chat stream (empty or wrong
// token fails closed), and it is reachable only when the handler is wired.
func TestAdminChatCompactRoute(t *testing.T) {
	var seenPath string
	compact := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"type":"invalid_request_error","message":"stub"}}`))
	})

	cases := []struct {
		name     string
		token    string
		header   string
		compact  bool
		wantCode int
	}{
		{name: "right token reaches the handler", token: "adm-1", header: "Bearer adm-1", compact: true, wantCode: http.StatusBadRequest},
		{name: "wrong token -> 401", token: "adm-1", header: "Bearer nope", compact: true, wantCode: http.StatusUnauthorized},
		{name: "no header -> 401", token: "adm-1", compact: true, wantCode: http.StatusUnauthorized},
		{name: "unconfigured token -> 401", token: "", header: "Bearer adm-1", compact: true, wantCode: http.StatusUnauthorized},
		{name: "unwired handler -> 404", token: "adm-1", header: "Bearer adm-1", compact: false, wantCode: http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			seenPath = ""
			srv := &Server{AdminToken: tc.token}
			if tc.compact {
				srv.ChatCompact = compact
			}
			gw := httptest.NewServer(srv.Handler())
			defer gw.Close()

			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			status, _, body := doReq(t, http.MethodPost, gw.URL+"/admin/chat/compact", `{"model":"m","messages":[]}`, headers)
			if status != tc.wantCode {
				t.Fatalf("status = %d, want %d (body %s)", status, tc.wantCode, body)
			}
			if tc.wantCode == http.StatusUnauthorized && !strings.Contains(string(body), "unauthenticated") {
				t.Fatalf("401 body = %s, want the unauthenticated shape", body)
			}
			if tc.wantCode == http.StatusBadRequest && seenPath != "/admin/chat/compact" {
				t.Fatalf("handler saw path %q, want /admin/chat/compact", seenPath)
			}
		})
	}
}
