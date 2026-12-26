package main

import (
	"context"
	"encoding/hex"
	"strings"
	"testing"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
)

// TestNewInternalMCPTokenIsRandomHex pins the mint contract: 32 random
// bytes hex-encoded, different on every call, never empty.
func TestNewInternalMCPTokenIsRandomHex(t *testing.T) {
	a, err := newInternalMCPToken()
	if err != nil {
		t.Fatalf("newInternalMCPToken: %v", err)
	}
	b, err := newInternalMCPToken()
	if err != nil {
		t.Fatalf("newInternalMCPToken: %v", err)
	}
	if a == "" || b == "" {
		t.Fatal("minted an empty internal token")
	}
	if a == b {
		t.Fatal("two mints produced the same internal token")
	}
	if len(a) != 64 {
		t.Fatalf("token length = %d, want 64 hex chars", len(a))
	}
	if _, err := hex.DecodeString(a); err != nil {
		t.Fatalf("token is not hex: %v", err)
	}
}

// TestAgentChatWiringUsesInternalTokenAndScrubsIt pins the production
// wiring: the chat MCP client presents the internal token (never a
// plaintext gateway key, which no longer exists), and the token joins
// the credential scrub values so it cannot leak into logs or errors.
func TestAgentChatWiringUsesInternalTokenAndScrubsIt(t *testing.T) {
	const token = "internal-token-must-not-leak-0123456789"
	svc := newAgentChatService(
		nil, nil, nil, nil, nil, nil, routing.Selector{}, pipeline.Upstream{},
		t.TempDir(), 6450, token, nil,
	)
	ctx := context.Background()
	if got := svc.GatewayAPIKeyOf(ctx); got != token {
		t.Fatalf("GatewayAPIKeyOf = %q, want the internal token", got)
	}
	if svc.CredentialValues == nil {
		t.Fatal("CredentialValues is nil, internal token would not be scrubbed")
	}
	values := svc.CredentialValues(ctx)
	found := false
	for _, v := range values {
		if v == token {
			found = true
		}
	}
	if !found {
		t.Fatalf("CredentialValues = %v, want it to contain the internal token", values)
	}
	scrubbed := svc.ScrubCredential("failed with "+token+" inside", values)
	if strings.Contains(scrubbed, token) {
		t.Fatalf("scrubbed text still contains the internal token: %q", scrubbed)
	}
}
