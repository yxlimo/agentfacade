package main

import (
	"net/http"
	"testing"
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
