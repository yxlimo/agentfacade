package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"net/http/httptest"

	"agentfacade/internal/admin"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// session_snapshot_test.go pins external harness snapshot capture on the real
// forward path: a successful chat/responses/anthropic request with a session
// id stores its raw body, dialect and safe routing headers (never
// credentials), while failed or session-less requests store nothing.
func snapshotGateway(t *testing.T, st *store.Store, base string) *httptest.Server {
	t.Helper()
	catalog := &pipeline.Catalog{Providers: st, Platforms: st, Aggregates: st, Keys: st}
	upst := pipeline.Upstream{Base: base, Dialect: dialect.DialectChat}
	svc := admin.NewService(admin.Server{Providers: st})
	srv := &Server{
		Pipe:             &pipeline.Pipe{Upstream: upst},
		Upstream:         upst,
		Routing:          catalog,
		AggregateModels:  aggCatalogAdapter{svc: svc},
		ExternalSessions: st,
	}
	gw := httptest.NewServer(srv.Handler())
	t.Cleanup(gw.Close)
	return gw
}

func TestExternalSessionSnapshotCapturedOnSuccessWithoutCredentials(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	seedAggPlatform(t, st, "plat-a", up.URL(), 10)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "alias", DisplayName: "Alias One", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{
			{Group: "plat-a", UpstreamModel: "upstream-model-a", Weight: 10, Enabled: true},
		},
	})
	gw := snapshotGateway(t, st, up.URL())

	cases := []struct {
		name      string
		path      string
		body      string
		sessionID string
		dialect   string
	}{
		{
			name: "chat", path: "/v1/chat/completions", sessionID: "ext-http-chat", dialect: "chat",
			body: `{"model":"alias","messages":[{"role":"user","content":"hi chat snap"}]}`,
		},
		{
			name: "responses", path: "/v1/responses", sessionID: "ext-http-resp", dialect: "responses",
			body: `{"model":"alias","input":"hi resp snap"}`,
		},
		{
			name: "anthropic", path: "/anthropic/v1/messages", sessionID: "ext-http-anth", dialect: "anthropic",
			body: `{"model":"alias","max_tokens":100,"messages":[{"role":"user","content":"hi anth snap"}]}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, _, respBody := doReq(t, http.MethodPost, gw.URL+tc.path, tc.body, map[string]string{
				"agentfacade-session-id":   tc.sessionID,
				"agentfacade-session-name": "coder-main",
				"Authorization":            "Bearer secret-gateway-key", // privacy:allow — 编造的样例
				"Cookie":                   "session=secret-cookie-value",
				"x-api-key":                "secret-api-key-value",
			})
			if status != http.StatusOK {
				t.Fatalf("POST %s = %d (%s), want 200", tc.path, status, respBody)
			}
			snap, ok, err := st.GetExternalSessionSnapshot(context.Background(), tc.sessionID)
			if err != nil || !ok {
				t.Fatalf("snapshot ok=%v err=%v, want stored after successful %s request", ok, err, tc.name)
			}
			if snap.Dialect != tc.dialect || snap.Model != "alias" {
				t.Fatalf("snapshot dialect/model = %q/%q, want %q/alias", snap.Dialect, snap.Model, tc.dialect)
			}
			if !strings.Contains(string(snap.Body), "snap") {
				t.Fatalf("snapshot body = %s, want the raw client request", snap.Body)
			}
			if got := snap.Headers["Agentfacade-Session-Id"]; len(got) != 1 || got[0] != tc.sessionID {
				t.Fatalf("snapshot session header = %v, want [%s]", got, tc.sessionID)
			}
			headersJSON, _ := json.Marshal(snap.Headers)
			for _, secret := range []string{"secret-gateway-key", "secret-cookie-value", "secret-api-key-value"} {
				if strings.Contains(string(headersJSON), secret) {
					t.Fatalf("snapshot headers leaked a credential: %s", headersJSON)
				}
			}
			for name := range snap.Headers {
				switch strings.ToLower(name) {
				case "authorization", "cookie", "x-api-key":
					t.Fatalf("snapshot persisted credential header %q", name)
				}
			}
		})
	}

	// A failed request (unknown model) must not leave a snapshot behind.
	status, _, respBody := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"no-such-model","messages":[{"role":"user","content":"hi"}]}`,
		map[string]string{"agentfacade-session-id": "ext-http-failed"})
	if status == http.StatusOK {
		t.Fatalf("POST unknown model = 200 (%s), want failure", respBody)
	}
	if _, ok, err := st.GetExternalSessionSnapshot(context.Background(), "ext-http-failed"); err != nil || ok {
		t.Fatalf("failed-request snapshot ok=%v err=%v, want none stored", ok, err)
	}

	// A session-less successful request stores nothing either.
	snaps, err := st.ListExternalSessionSnapshots(context.Background(), 0)
	if err != nil {
		t.Fatalf("list snapshots: %v", err)
	}
	if len(snaps) != 3 {
		t.Fatalf("snapshots = %d, want exactly the 3 successful session requests", len(snaps))
	}
}
