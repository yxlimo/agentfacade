package mcp

import (
	"testing"
	"time"
)

// TestSessionTableMintsServerScopedIDsAndExpiresIdleEntries pins the session
// contract the legacy era depends on: gateway-owned ids, per-server isolation,
// a TTL of at least 30 minutes, and idle expiry.
func TestSessionTableMintsServerScopedIDsAndExpiresIdleEntries(t *testing.T) {
	if DefaultSessionTTL < 30*time.Minute {
		t.Fatalf("DefaultSessionTTL = %s, want >= 30m", DefaultSessionTTL)
	}

	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	s := newSessionStoreWith(40*time.Minute, 8, func() time.Time { return now })

	first := s.Create("github", "up-1")
	if first.id == "" || first.upstreamSessionID != "up-1" {
		t.Fatalf("created entry = %+v", first)
	}
	second := s.Create("gitlab", "up-2")
	if second.id == "" || second.id == first.id {
		t.Fatalf("second entry reused id: %+v", second)
	}
	if got, ok := s.Lookup("github", first.id); !ok || got.upstreamSessionID != "up-1" {
		t.Fatalf("github lookup = %+v ok=%v", got, ok)
	}
	if _, ok := s.Lookup("gitlab", first.id); ok {
		t.Fatal("github session resolved for gitlab")
	}

	now = now.Add(29*time.Minute + 59*time.Second)
	if _, ok := s.Lookup("github", first.id); !ok {
		t.Fatal("session expired before the 30 minute floor")
	}
	now = now.Add(40*time.Minute + time.Second)
	if _, ok := s.Lookup("github", first.id); ok {
		t.Fatal("idle session survived past the ttl")
	}
}
