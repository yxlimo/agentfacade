package httpapi

import (
	"context"
	"net/http"
	"strings"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// ExternalSessionRecorder is the external harness session snapshot write
// face. *store.Store satisfies it; nil disables snapshot capture.
type ExternalSessionRecorder interface {
	UpsertExternalSessionSnapshot(ctx context.Context, r store.ExternalSessionSnapshotRow) error
}

func (s *Server) externalSessionRecorder() ExternalSessionRecorder {
	if s.ExternalSessions != nil {
		return s.ExternalSessions
	}
	if r, ok := s.Store.(ExternalSessionRecorder); ok {
		return r
	}
	return nil
}

// safeSnapshotHeaderNames lists the session-routing and attribution headers
// a snapshot may carry. Credentials (Authorization, Cookie, gateway API keys
// under any spelling) are excluded by construction: only these names pass.
var safeSnapshotHeaderNames = func() map[string]bool {
	names := map[string]bool{
		"agentfacade-session-name":      true,
		"agentfacade-parent-session-id": true,
		"agentfacade_parent_session_id": true,
		"x-agent-name":                  true,
		"agentfacade-subagent-role":     true,
		"x-parent-session-id":           true,
		"x-opencode-parent-session-id":  true,
		"parent_session_id":             true,
		"session_name":                  true,
	}
	for _, n := range pipeline.SessionHeaders {
		names[strings.ToLower(n)] = true
	}
	return names
}()

func safeSnapshotHeaders(h http.Header) map[string][]string {
	out := map[string][]string{}
	for name, values := range h {
		if !safeSnapshotHeaderNames[strings.ToLower(name)] {
			continue
		}
		cleaned := make([]string, 0, len(values))
		for _, v := range values {
			if v = strings.TrimSpace(v); v != "" {
				cleaned = append(cleaned, v)
			}
		}
		if len(cleaned) > 0 {
			out[http.CanonicalHeaderKey(name)] = cleaned
		}
	}
	return out
}

// recordExternalSessionSnapshot persists the last replayable request of an
// external harness session so cache-keep can list it and heartbeat it later.
// Callers invoke it only after a successful forward; only decodable requests
// are stored, capture failures never fail the client request, and no
// credential header is ever persisted.
func (s *Server) recordExternalSessionSnapshot(ctx context.Context, r *http.Request, meta usageMeta, clientDialect dialect.Dialect, body []byte, requestedModel string) {
	rec := s.externalSessionRecorder()
	if rec == nil || r == nil || len(body) == 0 {
		return
	}
	sessionID := strings.TrimSpace(meta.SessionID)
	if sessionID == "" && s.Routing != nil {
		if key, ok := s.Routing.SessionKeyOf(ctx, r.Header, body); ok {
			sessionID = strings.TrimSpace(key)
		}
	}
	if sessionID == "" {
		return
	}
	decoded, _, err := dialect.NewDecoder(clientDialect).DecodeRequest(body)
	if err != nil || decoded == nil {
		return
	}
	model := strings.TrimSpace(requestedModel)
	if model == "" {
		model = strings.TrimSpace(decoded.Model)
	}
	// A name already synced through POST /v1/session-meta outranks this
	// request's header snapshot, so a nameless later request cannot
	// overwrite the current title with a placeholder.
	title := ""
	if names := s.sessionMetaStore(); names != nil {
		if current, ok, err := names.GetSessionName(ctx, sessionID); err == nil && ok {
			title = current
		}
	}
	if title == "" {
		title = strings.TrimSpace(meta.SessionName)
	}
	if title == "" {
		title = strings.TrimSpace(meta.AgentName)
	}
	if title == "" {
		title = sessionID
	}
	bodyCopy := append([]byte(nil), body...)
	dbctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.UpsertExternalSessionSnapshot(dbctx, store.ExternalSessionSnapshotRow{
		SessionID: sessionID,
		Model:     model,
		Dialect:   string(clientDialect),
		Title:     title,
		Body:      bodyCopy,
		Headers:   safeSnapshotHeaders(r.Header),
		UpdatedAt: time.Now().UnixMilli(),
	}); err != nil {
		s.logger().Warn("external session snapshot save failed", "error", err.Error())
	}
}
