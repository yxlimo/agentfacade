package mcp

// The built-in web-tools MCP server was removed: web_search and web_fetch
// are independent gateway capabilities, so /mcp/web is no longer a special
// entry. With no registered server row named "web", the proxy answers it
// with the ordinary unknown-server 404 like any other missing server.

import (
	"net/http"
	"testing"
)

func TestWebIDWithoutRegisteredServerIsUnknown(t *testing.T) {
	st := newTestStore(t)
	p, _ := newProxyFor(t, st, "")
	body := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"unit","version":"1"}}}`
	rr := serveProxy(p, "web", postRequest(body, baseHeaders(nil)))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("POST /mcp/web status = %d, want 404 unknown server; body=%s", rr.Code, rr.Body.String())
	}
	toolsBody := `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`
	rr = serveProxy(p, "web", postRequest(toolsBody, baseHeaders(nil)))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("tools/list on /mcp/web status = %d, want 404; body=%s", rr.Code, rr.Body.String())
	}
}
