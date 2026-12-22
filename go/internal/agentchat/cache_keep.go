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
	defaultCacheKeepInterval = 240 * time.Second
	minCacheKeepInterval     = 10 * time.Second
	cacheKeepListLimit       = 100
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
	payload, err := s.cacheKeepListPayload(r.Context())
	if err != nil {
		s.runLogger().Warn("agentchat cache keep list failed", "error", err.Error())
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "cannot list cache keep sessions")
		return
	}
	writeJSONResponse(w, http.StatusOK, payload)
}

// cacheKeepListPayload merges the active transcript list with the persisted
// keep rows; sessions beyond the kept set read kept=false with zero heartbeat
// fields so the panel can render one uniform table.
func (s *Service) cacheKeepListPayload(ctx context.Context) (map[string]any, error) {
	summaries, err := s.listActiveChatSessions()
	if err != nil {
		return nil, err
	}
	rows, err := s.CacheKeep.ListChatCacheKeep(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]store.ChatCacheKeepRow, len(rows))
	for _, row := range rows {
		byID[row.SessionID] = row
	}
	entries := make([]chatCacheKeepEntry, 0, len(summaries))
	for _, sum := range summaries {
		if len(entries) >= cacheKeepListLimit {
			break
		}
		entry := chatCacheKeepEntry{
			SessionID: sum.ID,
			Title:     sum.Title,
			Model:     sum.Model,
			UpdatedAt: sum.UpdatedAt,
		}
		if row, ok := byID[sum.ID]; ok {
			entry.Kept = true
			entry.LastHeartbeatAt = row.LastHeartbeatAt
			entry.NextHeartbeatAt = row.NextHeartbeatAt
			entry.LastError = row.LastError
		}
		entries = append(entries, entry)
	}
	return map[string]any{"sessions": entries}, nil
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
	ids := make([]string, 0, len(*payload.SessionIDs))
	seen := map[string]bool{}
	for _, raw := range *payload.SessionIDs {
		id := strings.TrimSpace(raw)
		if !active[id] {
			writeJSONError(w, http.StatusBadRequest, "invalid_request_error", "unknown chat session: "+id)
			return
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
	out, err := s.cacheKeepListPayload(r.Context())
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

// tick fires every due heartbeat in its own goroutine so one slow upstream
// never delays the others; the running set keeps a session to one at a time.
func (sch *cacheKeepScheduler) tick(ctx context.Context) {
	due := sch.dueSessions(ctx, sch.now().UnixMilli())
	for _, row := range due {
		row := row
		go func() {
			defer sch.finish(row.SessionID)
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

// dueSessions lists kept rows whose session file is gone (archive cleanup),
// persists any re-anchored next time, and returns the rows due a heartbeat
// now that were not already claimed by tryStart.
func (sch *cacheKeepScheduler) dueSessions(ctx context.Context, nowMs int64) []store.ChatCacheKeepRow {
	rows, err := sch.svc.CacheKeep.ListChatCacheKeep(ctx)
	if err != nil {
		sch.svc.runLogger().Warn("agentchat cache keep scheduler list failed", "error", err.Error())
		return nil
	}
	intervalMs := sch.interval.Milliseconds()
	due := []store.ChatCacheKeepRow{}
	for _, row := range rows {
		rec, err := readChatSessionFile(sch.svc.cacheKeepSessionPath(row.SessionID))
		if err != nil {
			if os.IsNotExist(err) {
				// The transcript was archived or removed outside the close
				// endpoint; the keep row must not outlive it.
				if derr := sch.svc.CacheKeep.DeleteChatCacheKeep(ctx, row.SessionID); derr != nil {
					sch.svc.runLogger().Warn("agentchat cache keep stale row delete failed", "sessionId", row.SessionID, "error", derr.Error())
				}
				continue
			}
			sch.svc.runLogger().Warn("agentchat cache keep session read failed", "sessionId", row.SessionID, "error", err.Error())
			continue
		}
		effectiveNext := effectiveCacheKeepNext(row, rec.UpdatedAt, intervalMs)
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

// runDueCacheKeepHeartbeats is the synchronous twin of tick used by tests:
// it claims and runs every due heartbeat before returning.
func (sch *cacheKeepScheduler) runDueCacheKeepHeartbeats(ctx context.Context) {
	claimed := sch.dueSessions(ctx, sch.now().UnixMilli())
	for _, row := range claimed {
		sch.runHeartbeat(ctx, row)
		sch.finish(row.SessionID)
	}
}

// runHeartbeat sends one heartbeat and persists the outcome. Success stamps
// last/next and clears the error; failure keeps the row, records the scrubbed
// error, and backs the next attempt off by at least one interval (double
// after a previous failure) so a down upstream is not hammered.
func (sch *cacheKeepScheduler) runHeartbeat(ctx context.Context, row store.ChatCacheKeepRow) {
	if ctx.Err() != nil {
		return
	}
	intervalMs := sch.interval.Milliseconds()
	err := sch.svc.sendCacheKeepHeartbeat(ctx, row.SessionID)
	if ctx.Err() != nil {
		return
	}
	finishMs := sch.now().UnixMilli()
	if err == nil {
		if uerr := sch.svc.CacheKeep.UpdateChatCacheKeepHeartbeat(ctx, row.SessionID, finishMs, finishMs+intervalMs, ""); uerr != nil {
			sch.svc.runLogger().Warn("agentchat cache keep heartbeat state save failed", "sessionId", row.SessionID, "error", uerr.Error())
		}
		return
	}
	backoffMs := intervalMs
	if row.LastError != "" {
		backoffMs = 2 * intervalMs
	}
	values := []string{}
	if sch.svc.CredentialValues != nil {
		values = sch.svc.CredentialValues(ctx)
	}
	summary := summarizeLogText(err.Error(), sch.svc.defaultScrubber(values))
	if uerr := sch.svc.CacheKeep.UpdateChatCacheKeepHeartbeat(ctx, row.SessionID, row.LastHeartbeatAt, finishMs+backoffMs, summary); uerr != nil {
		sch.svc.runLogger().Warn("agentchat cache keep heartbeat failure save failed", "sessionId", row.SessionID, "error", uerr.Error())
	}
	sch.svc.runLogger().Warn("agentchat cache keep heartbeat failed", "sessionId", row.SessionID, "error", summary)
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
	dir := strings.TrimSpace(s.ChatDir)
	if dir == "" {
		return errors.New("chat directory is not configured")
	}
	if s.Models == nil {
		return errors.New("chat model streamer is not configured")
	}
	rec, err := readChatSessionFile(filepath.Join(dir, sessionID+chatSessionFileExt))
	if err != nil {
		return err
	}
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
