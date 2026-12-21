package main

import (
	"context"
	"net/http"
	"testing"

	"agentfacade/internal/pipeline"
)

// TestAgentChatMCPBaseURLIsFixed pins the callback base the wiring hands the
// chat service: it is the loopback listener on the configured port, never the
// Host of the request that triggered the run
func TestAgentChatMCPBaseURLIsFixed(t *testing.T) {
	t.Setenv("FACADE_CHAT_MCP_BASE_URL", "")
	base := agentChatMCPBaseURL(6450)(nil)
	if base != "http://127.0.0.1:6450" {
		t.Fatalf("default base = %q", base)
	}
	forged := &http.Request{Host: "evil.example"}
	if got := agentChatMCPBaseURL(6450)(forged); got != "http://127.0.0.1:6450" {
		t.Fatalf("base followed the request host: %q", got)
	}

	t.Setenv("FACADE_CHAT_MCP_BASE_URL", "https://gateway.internal:8443/")
	if got := agentChatMCPBaseURL(6450)(forged); got != "https://gateway.internal:8443" {
		t.Fatalf("override base = %q", got)
	}

	// A value that is not an http(s) URL is ignored instead of being used
	t.Setenv("FACADE_CHAT_MCP_BASE_URL", "ftp://gateway.internal")
	if got := agentChatMCPBaseURL(6450)(forged); got != "http://127.0.0.1:6450" {
		t.Fatalf("non-http override was accepted: %q", got)
	}
}

func TestEnsureChatSessionHeaderStableAndPreservesCaller(t *testing.T) {
	catalog := &pipeline.Catalog{}
	headers := map[string][]string{}
	ensureChatSessionHeader(catalog, context.Background(), headers, []byte(`{"model":"coder-main"}`))
	first := headers["agentfacade-session-id"]
	if len(first) != 1 || first[0] == "" {
		t.Fatalf("missing synthetic session header: %v", headers)
	}
	ensureChatSessionHeader(catalog, context.Background(), headers, []byte(`{"model":"coder-main","messages":[]}`))
	if got := headers["agentfacade-session-id"]; len(got) != 1 || got[0] != first[0] {
		t.Fatalf("session header changed across steps: before=%v after=%v", first, got)
	}

	caller := map[string][]string{"X-Session-Id": {"caller-session"}}
	ensureChatSessionHeader(catalog, context.Background(), caller, []byte(`{}`))
	if _, injected := caller["agentfacade-session-id"]; injected {
		t.Fatalf("caller session was overridden: %v", caller)
	}
}
