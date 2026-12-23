package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"agentfacade/internal/httpapi"
	"agentfacade/internal/store"
)

func mcpListTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("store migrate: %v", err)
	}
	return st
}

func seedMcpListServer(t *testing.T, st *store.Store, id, label, authMode string, enabled, builtin bool) {
	t.Helper()
	if err := st.InsertMcpServer(context.Background(), store.McpServerRow{
		ID: id, Label: label, URL: "https://example.com/mcp", AuthMode: authMode,
		Enabled: enabled, Builtin: builtin, Headers: "[]",
	}); err != nil {
		t.Fatalf("insert mcp server %s: %v", id, err)
	}
}

func seedMcpListAccount(t *testing.T, st *store.Store, id, platform string, enabled bool) {
	t.Helper()
	now := time.Now().UTC()
	if err := st.UpsertProvider(context.Background(), store.ProviderRow{
		ID: id, Platform: platform, Alias: id, Enabled: enabled, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", id, err)
	}
}

func seedMcpListSecret(t *testing.T, st *store.Store, id, kind, data string) {
	t.Helper()
	if err := st.SetSecret(context.Background(), id, kind, data); err != nil {
		t.Fatalf("set secret %s: %v", id, err)
	}
}

// TestMcpServerListerAvailabilityJudgement pins the availability rule over a
// real store: enabled non-builtin servers with at least one enabled
// credentialed account, where an expired-but-stored oauth session still
// counts and a blank api key does not
func TestMcpServerListerAvailabilityJudgement(t *testing.T) {
	ctx := context.Background()
	st := mcpListTestStore(t)

	// Listed candidates, seeded out of id order on purpose
	seedMcpListServer(t, st, "zeta-api", "Zeta API", "api_key", true, false)
	seedMcpListAccount(t, st, "zeta-acct", "zeta-api", true)
	seedMcpListSecret(t, st, "key:provider:zeta-acct:key", "key", `{"apiKey":"sk-TESTONLY-zeta"}`)

	seedMcpListServer(t, st, "alpha-oauth", "Alpha OAuth", "oauth", true, false)
	seedMcpListAccount(t, st, "alpha-acct", "alpha-oauth", true)
	// Expired long ago, yet still stored: presence alone keeps it listed
	seedMcpListSecret(t, st, "session:provider:alpha-acct", "session", `{"accessToken":"sk-TESTONLY-oauth","expiresAt":1}`)

	// Excluded: blank api key reads as no credential
	seedMcpListServer(t, st, "blank-key", "Blank Key", "api_key", true, false)
	seedMcpListAccount(t, st, "blank-acct", "blank-key", true)
	seedMcpListSecret(t, st, "key:provider:blank-acct:key", "key", `{"apiKey":"   "}`)

	// Excluded: account exists but no key secret at all
	seedMcpListServer(t, st, "nokey-api", "NoKey", "api_key", true, false)
	seedMcpListAccount(t, st, "nokey-acct", "nokey-api", true)

	// Excluded: the only credentialed account is disabled
	seedMcpListServer(t, st, "disabled-acct", "Disabled Acct", "api_key", true, false)
	seedMcpListAccount(t, st, "off-acct", "disabled-acct", false)
	seedMcpListSecret(t, st, "key:provider:off-acct:key", "key", `{"apiKey":"sk-TESTONLY-off"}`)

	// Excluded: oauth account with no stored session
	seedMcpListServer(t, st, "oauth-nosession", "OAuth No Session", "oauth", true, false)
	seedMcpListAccount(t, st, "nosess-acct", "oauth-nosession", true)

	// Excluded: oauth session row present but whitespace-only content
	seedMcpListServer(t, st, "oauth-blank", "OAuth Blank", "oauth", true, false)
	seedMcpListAccount(t, st, "blank-sess-acct", "oauth-blank", true)
	seedMcpListSecret(t, st, "session:provider:blank-sess-acct", "session", "   ")

	// Excluded: server disabled even though its account is credentialed
	seedMcpListServer(t, st, "server-off", "Server Off", "api_key", false, false)
	seedMcpListAccount(t, st, "server-off-acct", "server-off", true)
	seedMcpListSecret(t, st, "key:provider:server-off-acct:key", "key", `{"apiKey":"sk-TESTONLY-srvoff"}`)

	// Excluded: builtin web server even though enabled and credentialed
	seedMcpListServer(t, st, "web", "Web Tools", "api_key", true, true)
	seedMcpListAccount(t, st, "web-acct", "web", true)
	seedMcpListSecret(t, st, "key:provider:web-acct:key", "key", `{"apiKey":"sk-TESTONLY-web"}`)

	// Excluded: no account at all
	seedMcpListServer(t, st, "no-account", "No Account", "api_key", true, false)

	lister := mcpServerListerOf(st)
	if lister == nil {
		t.Fatal("mcpServerListerOf returned nil for a live store")
	}
	infos, err := lister.ListAvailableMcpServers(ctx)
	if err != nil {
		t.Fatalf("ListAvailableMcpServers: %v", err)
	}
	if len(infos) != 2 {
		t.Fatalf("listed %d servers, want exactly alpha-oauth + zeta-api: %+v", len(infos), infos)
	}
	if infos[0].ID != "alpha-oauth" || infos[0].Name != "Alpha OAuth" {
		t.Fatalf("infos[0] = %+v, want alpha-oauth / Alpha OAuth (ascending id, label as name)", infos[0])
	}
	if infos[1].ID != "zeta-api" || infos[1].Name != "Zeta API" {
		t.Fatalf("infos[1] = %+v, want zeta-api / Zeta API", infos[1])
	}
}

// TestMcpServersEndpointOverRealStore pins the whole path: the cmd/server
// adapter behind httpapi serves the public list with the gate on and no key
func TestMcpServersEndpointOverRealStore(t *testing.T) {
	st := mcpListTestStore(t)
	seedMcpListServer(t, st, "github", "GitHub MCP", "api_key", true, false)
	seedMcpListAccount(t, st, "gh-acct", "github", true)
	seedMcpListSecret(t, st, "key:provider:gh-acct:key", "key", `{"value":"sk-TESTONLY-gh"}`)

	srv := &httpapi.Server{
		McpServers:    mcpServerListerOf(st),
		RequireAPIKey: true,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"gw-secret"}
		},
	}
	rr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/v1/mcp/servers", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
	}
	var got struct {
		Object string `json:"object"`
		Data   []struct {
			ID        string `json:"id"`
			Name      string `json:"name"`
			Endpoint  string `json:"endpoint"`
			Transport string `json:"transport"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, rr.Body.String())
	}
	if got.Object != "list" || len(got.Data) != 2 {
		t.Fatalf("body = %s, want the built-in agentfacade entry plus one listed server", rr.Body.String())
	}
	builtin := got.Data[0]
	if builtin.ID != "agentfacade" || builtin.Name != "AgentFacade" || builtin.Endpoint != "/mcp/agentfacade" || builtin.Transport != "streamable-http" {
		t.Fatalf("builtin entry = %+v", builtin)
	}
	entry := got.Data[1]
	if entry.ID != "github" || entry.Name != "GitHub MCP" || entry.Endpoint != "/mcp/github" || entry.Transport != "streamable-http" {
		t.Fatalf("entry = %+v", entry)
	}
}

// TestMcpServerListerOfNilStore pins the no-store wiring: nil adapter, which
// the httpapi handler renders as the honest empty list
func TestMcpServerListerOfNilStore(t *testing.T) {
	if lister := mcpServerListerOf(nil); lister != nil {
		t.Fatalf("mcpServerListerOf(nil) = %v, want nil", lister)
	}
}
