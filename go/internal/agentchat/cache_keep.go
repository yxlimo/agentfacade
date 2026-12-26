package agentchat

// cache_keep.go implements task #28: sessions the panel marks for cache keep
// get a periodic heartbeat that replays their current context through the
// normal chat model path with a one-token output cap, so the upstream prompt
// cache stays warm without executing tools or mutating the transcript.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

const (
	// defaultCacheKeepInterval sits inside a five-minute upstream prompt
	// cache TTL with margin to spare (90% of 300s would be 270s; staying
	// 60s under the TTL absorbs scheduler and upstream latency).
	defaultCacheKeepInterval  = 240 * time.Second
	minCacheKeepInterval      = 10 * time.Second
	defaultCacheKeepPageLimit = 20
	maxCacheKeepPageLimit     = 100
	// maxCacheKeepConcurrency bounds one tick's simultaneous heartbeats so a
	// large kept set cannot amplify into a burst of upstream requests at once.
	maxCacheKeepConcurrency = 4
	// maxCacheKeepHeartbeatTimeout caps the derived per-heartbeat timeout:
	// min(interval, 60s) floored at 10s keeps a hung upstream from holding
	// the single-flight slot while short test intervals stay testable via
	// the injected Service field.
	maxCacheKeepHeartbeatTimeout = 60 * time.Second
	minCacheKeepHeartbeatTimeout = 10 * time.Second
)

// CacheKeepStore is the persisted kept-session face the handler and the
// scheduler share; *store.Store satisfies it.
type CacheKeepStore interface {
	ListChatCacheKeep(ctx context.Context) ([]store.ChatCacheKeepRow, error)
	ReplaceChatCacheKeep(ctx context.Context, ids []string, nowMs, nextMs int64) error
	UpdateChatCacheKeepHeartbeat(ctx context.Context, sessionID string, lastMs, nextMs int64, lastError string) error
	SetChatCacheKeepNext(ctx context.Context, sessionID string, nextMs int64) error
	DeleteChatCacheKeep(ctx context.Context, sessionID string) error
}

// ExternalSessionStore is the external harness snapshot face the cache-keep
// list, validation and heartbeat share; *store.Store satisfies it. A nil
// face simply means no external sessions exist for this service.
type ExternalSessionStore interface {
	ListExternalSessionSnapshots(ctx context.Context, limit int) ([]store.ExternalSessionSnapshotRow, error)
	GetExternalSessionSnapshot(ctx context.Context, sessionID string) (store.ExternalSessionSnapshotRow, bool, error)
}

func (s *Service) externalSnapshots(ctx context.Context) ([]store.ExternalSessionSnapshotRow, error) {
	if s.ExternalSessions == nil {
		return nil, nil
	}
	return s.ExternalSessions.ListExternalSessionSnapshots(ctx, 0)
}

func (s *Service) externalSnapshot(ctx context.Context, sessionID string) (store.ExternalSessionSnapshotRow, bool, error) {
	if s.ExternalSessions == nil {
		return store.ExternalSessionSnapshotRow{}, false, nil
	}
	return s.ExternalSessions.GetExternalSessionSnapshot(ctx, sessionID)
}

// cacheKeepIntervalFromEnv resolves FACADE_CHAT_CACHE_KEEP_INTERVAL_MS: a
// positive integer of milliseconds, floored at ten seconds so a stray tiny
// value cannot hammer the upstream; anything unparsable reads as the default.
func cacheKeepIntervalFromEnv() time.Duration {
	v := strings.TrimSpace(os.Getenv("FACADE_CHAT_CACHE_KEEP_INTERVAL_MS"))
	if v == "" {
		return defaultCacheKeepInterval
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return defaultCacheKeepInterval
	}
	d := time.Duration(n) * time.Millisecond
	if d < minCacheKeepInterval {
		return minCacheKeepInterval
	}
	return d
}

func (s *Service) cacheKeepInterval() time.Duration {
	if s.CacheKeepInterval > 0 {
		return s.CacheKeepInterval
	}
	return cacheKeepIntervalFromEnv()
}

// cacheKeepHeartbeatTimeoutFromEnv resolves
// FACADE_CHAT_CACHE_KEEP_HEARTBEAT_TIMEOUT_MS the same way the interval env
// is resolved: a positive integer of milliseconds floored at ten seconds,
// and anything unparsable or unset reports false so the derived default
// governs instead.
func cacheKeepHeartbeatTimeoutFromEnv() (time.Duration, bool) {
	v := strings.TrimSpace(os.Getenv("FACADE_CHAT_CACHE_KEEP_HEARTBEAT_TIMEOUT_MS"))
	if v == "" {
		return 0, false
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	d := time.Duration(n) * time.Millisecond
	if d < minCacheKeepHeartbeatTimeout {
		d = minCacheKeepHeartbeatTimeout
	}
	return d, true
}

// cacheKeepHeartbeatTimeout resolves the per-heartbeat attempt cap for one
// interval: an injected Service value wins as-is so tests can use small
// timeouts, then the env override, then min(interval, 60s) floored at 10s.
func (s *Service) cacheKeepHeartbeatTimeout(interval time.Duration) time.Duration {
	if s.CacheKeepHeartbeatTimeout > 0 {
		return s.CacheKeepHeartbeatTimeout
	}
	if d, ok := cacheKeepHeartbeatTimeoutFromEnv(); ok {
		return d
	}
	d := interval
	if d > maxCacheKeepHeartbeatTimeout {
		d = maxCacheKeepHeartbeatTimeout
	}
	if d < minCacheKeepHeartbeatTimeout {
		d = minCacheKeepHeartbeatTimeout
	}
	return d
}

// chatCacheKeepEntry is one row of the GET/POST /admin/chat/cache-keep list.
type chatCacheKeepEntry struct {
	SessionID       string `json:"sessionId"`
	Title           string `json:"title"`
	Model           string `json:"model"`
	UpdatedAt       int64  `json:"updatedAt"`
	Kept            bool   `json:"kept"`
	LastHeartbeatAt int64  `json:"lastHeartbeatAt"`
	NextHeartbeatAt int64  `json:"nextHeartbeatAt"`
	LastError       string `json:"lastError"`
}

// CacheKeepHandler serves GET and POST /admin/chat/cache-keep behind the same
// admin bearer gate the router puts around the other chat endpoints.
func (s *Service) CacheKeepHandler() http.Handler {
	return http.HandlerFunc(s.ServeCacheKeep)
}

func (s *Service) ServeCacheKeep(w http.ResponseWriter, r *http.Request) {
	if s.CacheKeep == nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cache keep store is not configured")
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.serveCacheKeepList(w, r)
	case http.MethodPost:
		s.serveCacheKeepReplace(w, r)
	default:
		writeJSONError(w, http.StatusMethodNotAllowed, "invalid_request_error", "GET or POST is required")
	}
}

func (s *Service) serveCacheKeepList(w http.ResponseWriter, r *http.Request) {
	limit, offset := cacheKeepPageOf(r)
	payload, err := s.cacheKeepListPayload(r.Context(), limit, offset)
	if err != nil {
		s.runLogger().Warn("agentchat cache keep list failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot list cache keep sessions")
		return
	}
	writeJSONResponse(w, http.StatusOK, payload)
}

// cacheKeepPageOf resolves limit/offset for the cache-keep list: 20 per page by
// default, capped at 100, and offset 0 unless a positive offset is given
func cacheKeepPageOf(r *http.Request) (limit, offset int) {
	limit, offset = defaultCacheKeepPageLimit, 0
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
			if limit > maxCacheKeepPageLimit {
				limit = maxCacheKeepPageLimit
			}
		}
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("offset")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			offset = n
		}
	}
	return limit, offset
}

// cacheKeepListPayload merges the active transcript list, recent external
// harness snapshots and the persisted keep rows; sessions beyond the kept
// set read kept=false with zero heartbeat fields so the panel can render one
// uniform table. Full candidate count and the complete kept id list travel
// beside the requested page, so no kept row can be lost to pagination
func (s *Service) cacheKeepListPayload(ctx context.Context, limit, offset int) (map[string]any, error) {
	summaries, err := s.listActiveChatSessions()
	if err != nil {
		return nil, err
	}
	rows, err := s.CacheKeep.ListChatCacheKeep(ctx)
	if err != nil {
		return nil, err
	}
	snapshots, err := s.externalSnapshots(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]store.ChatCacheKeepRow, len(rows))
	for _, row := range rows {
		byID[row.SessionID] = row
	}
	candidates := make([]chatCacheKeepEntry, 0, len(summaries)+len(snapshots))
	for _, sum := range summaries {
		candidates = append(candidates, chatCacheKeepEntry{
			SessionID: sum.ID,
			Title:     sum.Title,
			Model:     sum.Model,
			UpdatedAt: sum.UpdatedAt,
		})
	}
	seen := make(map[string]bool, len(summaries))
	for _, sum := range summaries {
		seen[sum.ID] = true
	}
	snapshotByID := make(map[string]store.ExternalSessionSnapshotRow, len(snapshots))
	for _, snap := range snapshots {
		snapshotByID[snap.SessionID] = snap
		if seen[snap.SessionID] {
			continue
		}
		seen[snap.SessionID] = true
		title := strings.TrimSpace(snap.Title)
		if title == "" {
			title = snap.SessionID
		}
		candidates = append(candidates, chatCacheKeepEntry{
			SessionID: snap.SessionID,
			Title:     title,
			Model:     snap.Model,
			UpdatedAt: snap.UpdatedAt,
		})
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].UpdatedAt != candidates[j].UpdatedAt {
			return candidates[i].UpdatedAt > candidates[j].UpdatedAt
		}
		return candidates[i].SessionID < candidates[j].SessionID
	})
	entries := make([]chatCacheKeepEntry, 0, len(candidates))
	included := make(map[string]bool, len(candidates))
	for _, entry := range candidates {
		row, kept := byID[entry.SessionID]
		if kept {
			entry.Kept = true
			entry.LastHeartbeatAt = row.LastHeartbeatAt
			entry.NextHeartbeatAt = row.NextHeartbeatAt
			entry.LastError = row.LastError
		}
		entries = append(entries, entry)
		included[entry.SessionID] = true
	}
	// Kept rows whose transcript no longer lists (corrupt or removed file)
	// are still kept sessions; include them so a panel replace built from
	// this list can never silently cancel a session it was never shown.
	for _, row := range rows {
		if included[row.SessionID] {
			continue
		}
		entry := chatCacheKeepEntry{
			SessionID:       row.SessionID,
			Title:           row.SessionID,
			UpdatedAt:       row.UpdatedAt,
			Kept:            true,
			LastHeartbeatAt: row.LastHeartbeatAt,
			NextHeartbeatAt: row.NextHeartbeatAt,
			LastError:       row.LastError,
		}
		if snap, ok := snapshotByID[row.SessionID]; ok {
			entry.Title = strings.TrimSpace(snap.Title)
			if entry.Title == "" {
				entry.Title = snap.SessionID
			}
			entry.Model = snap.Model
			if snap.UpdatedAt > entry.UpdatedAt {
				entry.UpdatedAt = snap.UpdatedAt
			}
		}
		entries = append(entries, entry)
		included[row.SessionID] = true
	}
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].UpdatedAt != entries[j].UpdatedAt {
			return entries[i].UpdatedAt > entries[j].UpdatedAt
		}
		return entries[i].SessionID < entries[j].SessionID
	})
	total := len(entries)
	keptSessionIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		keptSessionIDs = append(keptSessionIDs, row.SessionID)
	}
	start := offset
	if start > total {
		start = total
	}
	end := start + limit
	if end > total {
		end = total
	}
	return map[string]any{
		"sessions":       entries[start:end],
		"total":          total,
		"keptSessionIds": keptSessionIDs,
	}, nil
}

func (s *Service) serveCacheKeepReplace(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		SessionIDs *[]string `json:"sessionIds"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	if err := decoder.Decode(&payload); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "invalid cache keep body")
		return
	}
	if payload.SessionIDs == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "sessionIds is required")
		return
	}
	summaries, err := s.listActiveChatSessions()
	if err != nil {
		s.runLogger().Warn("agentchat cache keep validate failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot validate cache keep sessions")
		return
	}
	active := make(map[string]bool, len(summaries))
	for _, sum := range summaries {
		active[sum.ID] = true
	}
	// A currently kept row whose transcript no longer lists still validates
	// here, because the list payload includes it and the panel may submit
	// it back; omitting it in the replace is how it gets cancelled.
	keptRows, err := s.CacheKeep.ListChatCacheKeep(r.Context())
	if err != nil {
		s.runLogger().Warn("agentchat cache keep validate failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot validate cache keep sessions")
		return
	}
	keptSet := make(map[string]bool, len(keptRows))
	for _, row := range keptRows {
		keptSet[row.SessionID] = true
	}
	ids := make([]string, 0, len(*payload.SessionIDs))
	seen := map[string]bool{}
	for _, raw := range *payload.SessionIDs {
		id := strings.TrimSpace(raw)
		if !active[id] && !keptSet[id] {
			// An external harness session validates only when a replay
			// snapshot exists; unknown ids still reject the whole replace.
			_, hasSnapshot, serr := s.externalSnapshot(r.Context(), id)
			if serr != nil {
				s.runLogger().Warn("agentchat cache keep validate failed", "error", serr.Error())
				writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot validate cache keep sessions")
				return
			}
			if !hasSnapshot {
				writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "unknown chat session: "+id)
				return
			}
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	nowMs := time.Now().UnixMilli()
	nextMs := nowMs + s.cacheKeepInterval().Milliseconds()
	if err := s.CacheKeep.ReplaceChatCacheKeep(r.Context(), ids, nowMs, nextMs); err != nil {
		s.runLogger().Warn("agentchat cache keep replace failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot save cache keep sessions")
		return
	}
	limit, offset := cacheKeepPageOf(r)
	out, err := s.cacheKeepListPayload(r.Context(), limit, offset)
	if err != nil {
		s.runLogger().Warn("agentchat cache keep list after replace failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot list cache keep sessions")
		return
	}
	writeJSONResponse(w, http.StatusOK, out)
}

// effectiveCacheKeepNext computes when a kept session is next due. Content
// newer than the last successful heartbeat re-anchors the schedule at the
// content time, because a normal chat turn already warmed the cache then;
// otherwise the stored next time (or last heartbeat plus interval) governs.
// Zero means due immediately.
func effectiveCacheKeepNext(row store.ChatCacheKeepRow, sessionUpdatedAt, intervalMs int64) int64 {
	effective := row.NextHeartbeatAt
	if sessionUpdatedAt > row.LastHeartbeatAt {
		// Newer content warmed the cache at sessionUpdatedAt, so the due
		// time moves out to match; taking the max keeps a failure backoff
		// stored in NextHeartbeatAt from being pulled earlier by content
		// that predates the failure.
		if contentNext := sessionUpdatedAt + intervalMs; contentNext > effective {
			effective = contentNext
		}
	}
	if effective > 0 {
		return effective
	}
	if row.LastHeartbeatAt > 0 {
		return row.LastHeartbeatAt + intervalMs
	}
	return 0
}

// cacheKeepScheduler polls the kept set and fires due heartbeats. One
// heartbeat per session at a time is enforced by the running set.
type cacheKeepScheduler struct {
	svc      *Service
	interval time.Duration
	poll     time.Duration
	now      func() time.Time
	// heartbeatTimeout overrides the derived per-heartbeat cap when
	// positive; tests drive it through the Service field instead.
	heartbeatTimeout time.Duration
	// maxConcurrent caps simultaneous heartbeats (zero resolves to
	// maxCacheKeepConcurrency); sem is created from it lazily by tick.
	maxConcurrent int
	sem           chan struct{}

	mu      sync.Mutex
	running map[string]bool
}

// StartCacheKeepScheduler launches the heartbeat loop on ctx and returns its
// stop func; the loop dies with ctx. A missing store or model streamer makes
// it a no-op so a minimal wiring never panics in the background.
func (s *Service) StartCacheKeepScheduler(ctx context.Context) func() {
	if s.CacheKeep == nil || s.Models == nil {
		return func() {}
	}
	interval := s.cacheKeepInterval()
	if interval <= 0 {
		interval = defaultCacheKeepInterval
	}
	poll := interval / 8
	if poll < 10*time.Millisecond {
		poll = 10 * time.Millisecond
	}
	if poll > 5*time.Second {
		poll = 5 * time.Second
	}
	sched := &cacheKeepScheduler{
		svc:      s,
		interval: interval,
		poll:     poll,
		now:      time.Now,
		running:  map[string]bool{},
		sem:      make(chan struct{}, maxCacheKeepConcurrency),
	}
	done := make(chan struct{})
	go sched.run(ctx, done)
	return func() { close(done) }
}

func (sch *cacheKeepScheduler) run(ctx context.Context, done chan struct{}) {
	sch.tick(ctx)
	ticker := time.NewTicker(sch.poll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-done:
			return
		case <-ticker.C:
			sch.tick(ctx)
		}
	}
}

// semaphore returns the bounded heartbeat gate, creating it from
// maxConcurrent (or the default cap) on first use so schedulers built by
// hand in tests get the same bound without wiring.
func (sch *cacheKeepScheduler) semaphore() chan struct{} {
	sch.mu.Lock()
	defer sch.mu.Unlock()
	if sch.sem == nil {
		capacity := sch.maxConcurrent
		if capacity <= 0 {
			capacity = maxCacheKeepConcurrency
		}
		sch.sem = make(chan struct{}, capacity)
	}
	return sch.sem
}

// tick fires every due heartbeat in its own goroutine so one slow upstream
// never delays the others; the running set keeps a session to one at a time
// and the semaphore keeps a tick's worth of sessions from turning into that
// many simultaneous upstream requests.
func (sch *cacheKeepScheduler) tick(ctx context.Context) {
	due := sch.dueSessions(ctx, sch.now().UnixMilli())
	sem := sch.semaphore()
	for _, row := range due {
		row := row
		go func() {
			defer sch.finish(row.SessionID)
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()
			sch.runHeartbeat(ctx, row)
		}()
	}
}

func (sch *cacheKeepScheduler) tryStart(sessionID string) bool {
	sch.mu.Lock()
	defer sch.mu.Unlock()
	if sch.running[sessionID] {
		return false
	}
	sch.running[sessionID] = true
	return true
}

func (sch *cacheKeepScheduler) finish(sessionID string) {
	sch.mu.Lock()
	defer sch.mu.Unlock()
	delete(sch.running, sessionID)
}

// dueSessions lists kept rows whose session is gone (archive cleanup),
// persists any re-anchored next time, and returns the rows due a heartbeat
// now that were not already claimed by tryStart. A kept row resolves to its
// transcript file when one exists, otherwise to its external snapshot.
func (sch *cacheKeepScheduler) dueSessions(ctx context.Context, nowMs int64) []store.ChatCacheKeepRow {
	rows, err := sch.svc.CacheKeep.ListChatCacheKeep(ctx)
	if err != nil {
		sch.svc.runLogger().Warn("agentchat cache keep scheduler list failed", "error", err.Error())
		return nil
	}
	intervalMs := sch.interval.Milliseconds()
	due := []store.ChatCacheKeepRow{}
	for _, row := range rows {
		sessionUpdatedAt, gone, readErr := sch.cacheKeepSessionUpdatedAt(ctx, row.SessionID)
		if readErr != nil {
			sch.recordCacheKeepFailure(ctx, row, readErr, nowMs, "agentchat cache keep session read failed")
			continue
		}
		if gone {
			// The transcript was archived or removed outside the close
			// endpoint (and no external snapshot backs the row); the keep
			// row must not outlive its session.
			if derr := sch.svc.CacheKeep.DeleteChatCacheKeep(ctx, row.SessionID); derr != nil {
				sch.svc.runLogger().Warn("agentchat cache keep stale row delete failed", "sessionId", row.SessionID, "error", derr.Error())
			}
			continue
		}
		effectiveNext := effectiveCacheKeepNext(row, sessionUpdatedAt, intervalMs)
		if effectiveNext != row.NextHeartbeatAt && effectiveNext > nowMs {
			if serr := sch.svc.CacheKeep.SetChatCacheKeepNext(ctx, row.SessionID, effectiveNext); serr != nil {
				sch.svc.runLogger().Warn("agentchat cache keep reschedule failed", "sessionId", row.SessionID, "error", serr.Error())
			}
			row.NextHeartbeatAt = effectiveNext
		}
		if effectiveNext == 0 || effectiveNext <= nowMs {
			if sch.tryStart(row.SessionID) {
				due = append(due, row)
			}
		}
	}
	return due
}

// cacheKeepSessionUpdatedAt resolves one kept session's content time: the
// transcript file wins when it exists, an external snapshot backs rows with
// no file. gone reports neither source exists; a non-NotExist read error
// is returned verbatim so the caller records it as a failure.
func (sch *cacheKeepScheduler) cacheKeepSessionUpdatedAt(ctx context.Context, sessionID string) (int64, bool, error) {
	if validChatSessionID(sessionID) {
		rec, err := readChatSessionFile(sch.svc.cacheKeepSessionPath(sessionID))
		if err == nil {
			return rec.UpdatedAt, false, nil
		}
		if !os.IsNotExist(err) {
			return 0, false, err
		}
	}
	snap, ok, err := sch.svc.externalSnapshot(ctx, sessionID)
	if err != nil {
		return 0, false, err
	}
	if !ok {
		return 0, true, nil
	}
	return snap.UpdatedAt, false, nil
}

// runDueCacheKeepHeartbeats is the synchronous twin of tick used by tests:
// it claims and runs every due heartbeat before returning.
func (sch *cacheKeepScheduler) runDueCacheKeepHeartbeats(ctx context.Context) {
	claimed := sch.dueSessions(ctx, sch.now().UnixMilli())
	for _, row := range claimed {
		sch.runHeartbeat(ctx, row)
		sch.finish(row.SessionID)
	}
}

// recordCacheKeepFailure persists one failed attempt: the scrubbed error
// summary into LastError and the next attempt backed off by at least one
// interval (double after a previous failure), keeping LastHeartbeatAt
// untouched. A row still inside its recorded backoff window is left alone
// so a repeatedly failing session read cannot re-stamp (and re-push) the
// schedule on every poll.
func (sch *cacheKeepScheduler) recordCacheKeepFailure(ctx context.Context, row store.ChatCacheKeepRow, err error, nowMs int64, logMsg string) {
	if row.LastError != "" && row.NextHeartbeatAt > nowMs {
		return
	}
	backoffMs := sch.interval.Milliseconds()
	if row.LastError != "" {
		backoffMs = 2 * backoffMs
	}
	values := []string{}
	if sch.svc.CredentialValues != nil {
		values = sch.svc.CredentialValues(ctx)
	}
	summary := summarizeLogText(err.Error(), sch.svc.defaultScrubber(values))
	if uerr := sch.svc.CacheKeep.UpdateChatCacheKeepHeartbeat(ctx, row.SessionID, row.LastHeartbeatAt, nowMs+backoffMs, summary); uerr != nil {
		sch.svc.runLogger().Warn("agentchat cache keep failure save failed", "sessionId", row.SessionID, "error", uerr.Error())
	}
	sch.svc.runLogger().Warn(logMsg, "sessionId", row.SessionID, "error", summary)
}

// heartbeatTimeoutFor resolves the attempt cap: a scheduler-local override
// wins, then the Service resolution (injected field, env, derived default).
func (sch *cacheKeepScheduler) heartbeatTimeoutFor() time.Duration {
	if sch.heartbeatTimeout > 0 {
		return sch.heartbeatTimeout
	}
	return sch.svc.cacheKeepHeartbeatTimeout(sch.interval)
}

// runHeartbeat sends one heartbeat and persists the outcome. Success stamps
// last/next and clears the error; failure keeps the row, records the scrubbed
// error, and backs the next attempt off by at least one interval (double
// after a previous failure) so a down upstream is not hammered. Each attempt
// runs under its own timeout context derived from the scheduler interval
// (see cacheKeepHeartbeatTimeout): a hung upstream fails through the same
// failure path instead of holding the single-flight slot forever, while a
// parent-context cancellation (shutdown) still records nothing. The outcome
// is persisted with the parent context because the timed-out attempt context
// is already expired by the time the failure is recorded.
func (sch *cacheKeepScheduler) runHeartbeat(ctx context.Context, row store.ChatCacheKeepRow) {
	if ctx.Err() != nil {
		return
	}
	intervalMs := sch.interval.Milliseconds()
	timeout := sch.heartbeatTimeoutFor()
	hbCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	err := sch.svc.sendCacheKeepHeartbeat(hbCtx, row.SessionID)
	if ctx.Err() != nil {
		return
	}
	if err == nil && hbCtx.Err() == context.DeadlineExceeded {
		err = fmt.Errorf("cache keep heartbeat timed out after %s", timeout)
	} else if err != nil && hbCtx.Err() == context.DeadlineExceeded {
		err = fmt.Errorf("cache keep heartbeat timed out after %s: %w", timeout, err)
	}
	finishMs := sch.now().UnixMilli()
	if err == nil {
		if uerr := sch.svc.CacheKeep.UpdateChatCacheKeepHeartbeat(ctx, row.SessionID, finishMs, finishMs+intervalMs, ""); uerr != nil {
			sch.svc.runLogger().Warn("agentchat cache keep heartbeat state save failed", "sessionId", row.SessionID, "error", uerr.Error())
		}
		return
	}
	sch.recordCacheKeepFailure(ctx, row, err, finishMs, "agentchat cache keep heartbeat failed")
}

func (s *Service) cacheKeepSessionPath(sessionID string) string {
	return filepath.Join(strings.TrimSpace(s.ChatDir), sessionID+chatSessionFileExt)
}

// sendCacheKeepHeartbeat replays the session's current context through the
// same model path a chat turn uses — registry snapshot for system prompt and
// tools, chat-dialect encoding, the gateway session header — but caps the
// output at one token, discards whatever comes back, and never executes a
// tool call the model might emit.
func (s *Service) sendCacheKeepHeartbeat(ctx context.Context, sessionID string) error {
	if s.Models == nil {
		return errors.New("chat model streamer is not configured")
	}
	// A panel transcript wins when it exists; anything else resolves to the
	// external snapshot so harness sessions heartbeat from their last request.
	if dir := strings.TrimSpace(s.ChatDir); dir != "" && validChatSessionID(sessionID) {
		rec, err := readChatSessionFile(filepath.Join(dir, sessionID+chatSessionFileExt))
		if err == nil {
			return s.sendPanelCacheKeepHeartbeat(ctx, sessionID, rec)
		}
		if !os.IsNotExist(err) {
			return err
		}
	}
	return s.sendExternalCacheKeepHeartbeat(ctx, sessionID)
}

func (s *Service) sendPanelCacheKeepHeartbeat(ctx context.Context, sessionID string, rec chatSessionRecord) error {
	model := strings.TrimSpace(rec.Model)
	if model == "" {
		return errors.New("chat session has no model")
	}
	converted, err := convertMessages(rec.Messages)
	if err != nil {
		return err
	}
	if len(converted.messages) == 0 {
		return errors.New("chat session has no messages to replay")
	}
	values := []string{}
	if s.CredentialValues != nil {
		values = s.CredentialValues(ctx)
	}
	scrub := s.defaultScrubber(values)
	out, err := newOutputStore(s.OutputDir)
	if err != nil {
		return fmt.Errorf("prepare output directory: %w", err)
	}
	defer out.close()
	headers := http.Header{}
	headers.Set("agentfacade-session-id", sessionID)
	req := (&http.Request{Header: headers}).WithContext(ctx)
	reg, _, err := s.buildRegistry(ctx, req, out, scrub)
	if err != nil {
		return fmt.Errorf("build tool registry: %w", err)
	}
	irReq := &ir.Request{
		Model:     model,
		System:    joinSystemPrompts(converted.system, chatSystemPrompt(reg)),
		Messages:  converted.messages,
		Tools:     reg.irTools(),
		Stream:    true,
		MaxTokens: 1,
	}
	encoded, _, encErr := dialect.NewEncoder(dialect.DialectChat).EncodeRequest(irReq)
	if encErr != nil {
		return fmt.Errorf("encode heartbeat request: %w", encErr)
	}
	streamErr := ""
	err = s.Models.StreamChat(ctx, model, encoded, headers, func(ev ir.Event) error {
		if ev.Kind == ir.KError && streamErr == "" {
			streamErr = strings.TrimSpace(ev.Text)
			if streamErr == "" {
				streamErr = strings.TrimSpace(ev.Code)
			}
			if streamErr == "" {
				streamErr = "upstream model error"
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if streamErr != "" {
		return errors.New(streamErr)
	}
	return nil
}

// sendExternalCacheKeepHeartbeat replays one external harness session: its
// last request is decoded in its original dialect, capped to a one-token
// stream (model, tools and message prefix preserved), re-encoded as chat
// dialect and sent through the model streamer with the snapshot's safe
// session headers. Output is discarded and no tool ever executes.
func (s *Service) sendExternalCacheKeepHeartbeat(ctx context.Context, sessionID string) error {
	snap, ok, err := s.externalSnapshot(ctx, sessionID)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("external session snapshot not found")
	}
	if len(snap.Body) == 0 {
		return errors.New("external session snapshot has no request body")
	}
	d := dialect.Dialect(strings.TrimSpace(snap.Dialect))
	if d == "" {
		d = dialect.DialectChat
	}
	decoded, _, err := dialect.NewDecoder(d).DecodeRequest(snap.Body)
	if err != nil {
		return fmt.Errorf("decode external heartbeat request: %w", err)
	}
	if decoded == nil {
		return errors.New("external session snapshot has no decodable request")
	}
	model := strings.TrimSpace(decoded.Model)
	if model == "" {
		model = strings.TrimSpace(snap.Model)
	}
	if model == "" {
		return errors.New("external session snapshot has no model")
	}
	decoded.Model = model
	decoded.MaxTokens = 1
	decoded.Stream = true
	encoded, _, encErr := dialect.NewEncoder(dialect.DialectChat).EncodeRequest(decoded)
	if encErr != nil {
		return fmt.Errorf("encode heartbeat request: %w", encErr)
	}
	headers := make(map[string][]string, len(snap.Headers)+1)
	hasSession := false
	for name, values := range snap.Headers {
		copied := append([]string(nil), values...)
		headers[http.CanonicalHeaderKey(name)] = copied
		if strings.EqualFold(name, "agentfacade-session-id") {
			hasSession = true
		}
	}
	if !hasSession {
		headers[http.CanonicalHeaderKey("agentfacade-session-id")] = []string{sessionID}
	}
	streamErr := ""
	err = s.Models.StreamChat(ctx, model, encoded, headers, func(ev ir.Event) error {
		if ev.Kind == ir.KError && streamErr == "" {
			streamErr = strings.TrimSpace(ev.Text)
			if streamErr == "" {
				streamErr = strings.TrimSpace(ev.Code)
			}
			if streamErr == "" {
				streamErr = "upstream model error"
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if streamErr != "" {
		return errors.New(streamErr)
	}
	return nil
}
