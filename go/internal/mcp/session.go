package mcp

// session.go is the legacy era compatibility layer: the gateway mints its own
// Mcp-Session-Id per upstream server, keeps the upstream's session id private,
// and expires idle sessions. Modern requests never read or write this table.

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// DefaultSessionTTL is deliberately at least the design's 30 minute floor;
	// the extra half hour keeps a harness that pauses between tool calls from
	// losing its legacy session mid-run.
	DefaultSessionTTL = 60 * time.Minute
	// DefaultSessionCapacity bounds one server's table so a client looping
	// initialize cannot grow the process without limit.
	DefaultSessionCapacity = 1024
)

var sessionFallbackCounter atomic.Uint64

type sessionEntry struct {
	id                string
	serverID          string
	upstreamSessionID string
	createdAt         time.Time
	lastUsed          time.Time
}

type sessionStore struct {
	mu       sync.Mutex
	ttl      time.Duration
	capacity int
	now      func() time.Time
	byServer map[string]map[string]*sessionEntry
}

func newSessionStore() *sessionStore {
	return newSessionStoreWith(DefaultSessionTTL, DefaultSessionCapacity, time.Now)
}

// newSessionStoreWith exists for tests: they shorten the ttl and move the
// clock instead of sleeping through a real half hour.
func newSessionStoreWith(ttl time.Duration, capacity int, now func() time.Time) *sessionStore {
	if ttl <= 0 {
		ttl = DefaultSessionTTL
	}
	if capacity <= 0 {
		capacity = 1
	}
	if now == nil {
		now = time.Now
	}
	return &sessionStore{
		ttl:      ttl,
		capacity: capacity,
		now:      now,
		byServer: map[string]map[string]*sessionEntry{},
	}
}

// Create mints a gateway-owned session id for one server, records the
// upstream's own session id (when the upstream supplied one), and evicts the
// least recently used entry when the per-server capacity is reached. The minted
// id can never equal the upstream id exposed to clients.
func (s *sessionStore) Create(serverID, upstreamSessionID string) sessionEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeLocked(serverID)
	entries := s.byServer[serverID]
	if entries == nil {
		entries = map[string]*sessionEntry{}
		s.byServer[serverID] = entries
	}
	for len(entries) >= s.capacity {
		oldestID := ""
		var oldest time.Time
		for id, entry := range entries {
			if oldestID == "" || entry.lastUsed.Before(oldest) {
				oldestID = id
				oldest = entry.lastUsed
			}
		}
		if oldestID == "" {
			break
		}
		delete(entries, oldestID)
	}
	now := s.now()
	entry := sessionEntry{
		id:                s.mintLocked(entries, upstreamSessionID),
		serverID:          serverID,
		upstreamSessionID: upstreamSessionID,
		createdAt:         now,
		lastUsed:          now,
	}
	entries[entry.id] = &entry
	return entry
}

// Lookup returns an active session for this server and refreshes its idle
// clock. A session minted for another server is unknown here, which is what
// keeps cross-server requests from passing.
func (s *sessionStore) Lookup(serverID, sessionID string) (sessionEntry, bool) {
	if sessionID == "" {
		return sessionEntry{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeLocked(serverID)
	entries := s.byServer[serverID]
	entry, ok := entries[sessionID]
	if !ok {
		return sessionEntry{}, false
	}
	now := s.now()
	if now.Sub(entry.lastUsed) > s.ttl {
		delete(entries, sessionID)
		return sessionEntry{}, false
	}
	entry.lastUsed = now
	return *entry, true
}

func (s *sessionStore) Len(serverID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeLocked(serverID)
	return len(s.byServer[serverID])
}

func (s *sessionStore) purgeLocked(serverID string) {
	entries := s.byServer[serverID]
	if entries == nil {
		return
	}
	now := s.now()
	for id, entry := range entries {
		if now.Sub(entry.lastUsed) > s.ttl {
			delete(entries, id)
		}
	}
	if len(entries) == 0 {
		delete(s.byServer, serverID)
	}
}

func (s *sessionStore) mintLocked(entries map[string]*sessionEntry, upstreamSessionID string) string {
	for {
		buf := make([]byte, 24)
		if _, err := rand.Read(buf); err != nil {
			// crypto/rand failure is not expected; the fallback still mints an
			// opaque, per-process unique key rather than echoing the upstream id.
			id := fmt.Sprintf("mcp-%d-%d", s.now().UnixNano(), sessionFallbackCounter.Add(1))
			if id != upstreamSessionID && entries[id] == nil {
				return id
			}
			continue
		}
		id := "mcp-" + hex.EncodeToString(buf)
		if id != upstreamSessionID && entries[id] == nil {
			return id
		}
	}
}
