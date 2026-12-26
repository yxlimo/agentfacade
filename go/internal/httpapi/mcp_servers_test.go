package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeMcpServerLister struct {
	infos []McpServerInfo
	err   error
}

func (f fakeMcpServerLister) ListAvailableMcpServers(context.Context) ([]McpServerInfo, error) {
	return f.infos, f.err
}

func mcpServersTestServer(lister McpServerLister) *Server {
	return &Server{
		McpServers: lister,
		// The gate stays on in these tests so a pass proves the list route is
		// public even while the gateway requires a key everywhere else
		RequireAPIKey: true,
		GatewayAPIKeysOf: func(context.Context) []string {
			return []string{"gw-secret"}
		},
	}
}

// TestMcpServersListIsPublicAndProjected pins the public contract of
// GET /v1/mcp/servers: reachable with no key while the gate is on, ascending
// id order, and entries carrying exactly the four public fields
func TestMcpServersListIsPublicAndProjected(t *testing.T) {
	srv := mcpServersTestServer(fakeMcpServerLister{infos: []McpServerInfo{
		{ID: "zeta", Name: "Zeta"},
		{ID: "alpha", Name: "Alpha MCP"},
	}})
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/mcp/servers", nil)
	srv.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 without any key; body=%s", rr.Code, rr.Body.String())
	}
	var got struct {
		Object string           `json:"object"`
		Data   []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("body not JSON: %v (%s)", err, rr.Body.String())
	}
	if got.Object != "list" {
		t.Fatalf("object = %q, want list", got.Object)
	}
	if len(got.Data) != 3 {
		t.Fatalf("data len = %d, want 3 (built-in agentfacade plus the two available servers); body=%s", len(got.Data), rr.Body.String())
	}
	wantFirst := map[string]any{"id": "agentfacade", "name": "AgentFacade", "endpoint": "/mcp/agentfacade", "transport": "streamable-http"}
	for i, wantID := range []string{"agentfacade", "alpha", "zeta"} {
		entry := got.Data[i]
		if entry["id"] != wantID {
			t.Fatalf("data[%d].id = %v, want %s (ascending id order)", i, entry["id"], wantID)
		}
		if len(entry) != 4 {
			t.Fatalf("data[%d] has %d fields, want exactly id/name/endpoint/transport: %v", i, len(entry), entry)
		}
		for k := range entry {
			switch k {
			case "id", "name", "endpoint", "transport":
			default:
				t.Fatalf("data[%d] carries forbidden field %q", i, k)
			}
		}
	}
	first := got.Data[0]
	for k, v := range wantFirst {
		if first[k] != v {
			t.Fatalf("data[0].%s = %v, want %v", k, first[k], v)
		}
	}
}

// TestMcpServersEmptyListStill200 pins the shape with no available upstream
// servers: the built-in agentfacade entry is always present on its own
func TestMcpServersEmptyListStill200(t *testing.T) {
	for name, lister := range map[string]McpServerLister{
		"empty infos": fakeMcpServerLister{infos: []McpServerInfo{}},
		"nil infos":   fakeMcpServerLister{},
		"nil lister":  nil,
	} {
		t.Run(name, func(t *testing.T) {
			srv := mcpServersTestServer(lister)
			rr := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/v1/mcp/servers", nil))
			if rr.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body=%s", rr.Code, rr.Body.String())
			}
			var got struct {
				Data []map[string]any `json:"data"`
			}
			if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
				t.Fatalf("body not JSON: %v (%s)", err, rr.Body.String())
			}
			if len(got.Data) != 1 || got.Data[0]["id"] != "agentfacade" || got.Data[0]["name"] != "AgentFacade" || got.Data[0]["endpoint"] != "/mcp/agentfacade" || got.Data[0]["transport"] != "streamable-http" {
				t.Fatalf("data = %v, want only the built-in agentfacade entry", got.Data)
			}
		})
	}
}

// TestMcpServersMethodAndFailureShapes pins 405 with Allow for non-GET and the
// 500 envelope hiding the backing store error text
func TestMcpServersMethodAndFailureShapes(t *testing.T) {
	srv := mcpServersTestServer(fakeMcpServerLister{infos: []McpServerInfo{{ID: "a", Name: "A"}}})
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		rr := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rr, httptest.NewRequest(method, "/v1/mcp/servers", strings.NewReader("{}")))
		if rr.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s status = %d, want 405; body=%s", method, rr.Code, rr.Body.String())
		}
		if allow := rr.Header().Get("Allow"); allow != http.MethodGet {
			t.Fatalf("%s Allow = %q, want GET", method, allow)
		}
		assertErrorEnvelope(t, rr.Body.String())
	}

	srvErr := mcpServersTestServer(fakeMcpServerLister{err: errors.New("store exploded at /secret/path table=mcp_server")})
	rr := httptest.NewRecorder()
	srvErr.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/v1/mcp/servers", nil))
	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("failing lister status = %d, want 500; body=%s", rr.Code, rr.Body.String())
	}
	if strings.Contains(rr.Body.String(), "secret/path") || strings.Contains(rr.Body.String(), "mcp_server") {
		t.Fatalf("500 body leaks store internals: %s", rr.Body.String())
	}
	assertErrorEnvelope(t, rr.Body.String())
}

func assertErrorEnvelope(t *testing.T, body string) {
	t.Helper()
	var got struct {
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("error body not JSON: %v (%s)", err, body)
	}
	if got.Error.Type == "" || got.Error.Message == "" {
		t.Fatalf("error envelope missing type/message: %s", body)
	}
}
