// Package httpapi is the HTTP face of the minimal vertical slice: three
// client entries normalized to ir, forwarded by pipeline to one upstream,
// and rendered back in the client's dialect.
//
// Routes (chi v5):
//
//	POST /v1/chat/completions   chat dialect
//	POST /v1/responses          responses dialect
//	POST /anthropic/v1/messages anthropic dialect (ONLY base; the bare
//	                            /v1/messages spelling was deleted — user
//	                            ruling 2026-12-15, Anthropic base is
//	                            anthropic/v1 only)
//	POST /openai/v1/chat/completions, /openai/v1/responses
//	                            chat/responses (OpenAI keeps BOTH bases)
//	POST /google/v1beta/models/{model}:generateContent
//	                            gemini dialect (model in the path)
//	POST /google/v1beta/models/{model}:streamGenerateContent
//	                            gemini streaming (path suffix decides)
//	GET  /v1/models, /openai/v1/models, /anthropic/v1/models,
//	     /google/v1beta/models
//	                            same empty-list shape (per-dialect shapes
//	                            are a later order)
//
// Family prefixes mirror the opencode inference API
// (https://opencode.ai/docs/console/api/inference/:
// /inference/openai/v1/chat/completions, /inference/anthropic/v1/messages,
// /inference/google/v1beta/models/{model}:generateContent) minus the
// upstream /inference segment. Unknown families and mismatched
// family/endpoint combos are never registered and answer 404.
//
// TS correspondence: 旧 TS 版/lib/router/app.ts root routes ("" base form
// of the three POST endpoints + GET /v1/models; the /:platform prefixed
// form is a later order). Error bodies follow the TS sendError shape
// {"error":{"type","message"}} (lib/upstream/forward). Upstream non-2xx
// replies pass through verbatim (status + body bytes) — the TS transport
// discipline — instead of being re-wrapped into a local error shape.
//
// testharness alignment (internal/testharness): judgement ① GET /health
// 200 is served here. Judgement ② (ownership probe) additionally needs
// POST /agentfacade.admin.v1.AdminService/__harness_probe__ with the admin
// token to answer 404 {"code":"unimplemented",...}; main.go writes the
// token file and this package answers that probe (see probe) so
// StartGateway passes end-to-end on this slice. The real Connect admin
// service replaces probe later.
//
// Dedicated endpoints (plan §5.1 直通分界, C 档): route stubs only —
// they answer 501 with an explicit "not implemented in this step" body
// and log, never forward and never bill (the passthrough skeleton lights
// up only when a real client needs it). Covered families: images,
// embeddings, rerank, audio, decisions — plus the existing moderation/
// files/batches/fine-tuning stubs. Chi's NotFound covers paths no
// dedicated stub claims, plus any other unmatched path, and stays 404
// — a known-but-unimplemented endpoint (501) and an unknown path (404)
// must not be conflated.
//
// Selection (routing) is NOT wired here: Server.Upstream is the single
// placeholder target main.go fills from env. Injection point: set
// Server.UpstreamFunc (below) to a Selector resolution; the handlers
// already call it per request.
//
// Cross-cutting interfaces: config.Load / logx are being written in
// parallel and do not exist yet in this worktree, so this package takes a
// plain *slog.Logger (nil → slog.Default()) and env-shaped fields from
// main.go. Replacement point once the cross-cutting order lands: main.go
// passes logx's logger and config values instead; httpapi's surface does
// not change.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"agentfacade/internal/dialect"
	"agentfacade/internal/httpauth"
	"agentfacade/internal/ir"
	"agentfacade/internal/mcp"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
)

// HealthStore is the narrow store face the HTTP layer reads directly.
type HealthStore interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// Server wires the slice's HTTP routes to one pipeline + one upstream.
type Server struct {
	Pipe     *pipeline.Pipe
	Upstream pipeline.Upstream
	// UpstreamFunc, when set, resolves the per-request upstream. This is
	// the routing injection point: the three-axis Selector will fill it
	// (platform/kind/account choice → pipeline.Upstream). Nil → Upstream.
	UpstreamFunc func(r *http.Request) pipeline.Upstream
	// Routing, when set, enables three-axis selection per request: the
	// published model is peeled from the body, Catalog resolves it to
	// candidates, and routing.Select runs the forward as the attempt
	// (degrading per Selector). Resolution failure falls back to the
	// static Upstream/UpstreamFunc path. Nil Catalog or nil Routing
	// leaves the static path exactly as before.
	Routing *pipeline.Catalog
	// Models, when set, serves GET /v1/models from the seeded
	// catalogue (admin's ListModels over store-seeded rows). Nil →
	// the honest empty list.
	Models ModelsLister
	// AggregateModels, when set, serves the root GET /v1/models from the
	// published aggregate models (TS serveModels aggregateEntries →
	// aggregateOpenAI/anthropic shapes — models_aggregate.go). Nil → the
	// root listing falls to the empty-list/404 rule on DirectoryEmpty.
	AggregateModels AggregateCatalogLister
	RoutingSelector routing.Selector
	// Usage, when set, receives one usage_event row per forwarded attempt
	// and aggregate_usage counters for aggregate published-model traffic
	// (TS router/handle/usage.ts + catalog/aggregate.ts). Nil = accounting
	// skipped (minimal wirings/tests keep serving).
	Usage UsageRecorder
	// ExternalSessions, when set, receives the last replayable request of
	// each external harness session for cache keep. Nil falls back to Store
	// when it satisfies ExternalSessionRecorder.
	ExternalSessions ExternalSessionRecorder
	// SessionNames, when set, receives POST /v1/session-meta upserts. Nil
	// falls back to Store when it satisfies SessionMetaStore.
	SessionNames SessionMetaStore
	// ResponseSessions persists Responses previous_response_id sessions
	// (phase 1: upstream response id → platform/account/dialect). Optional;
	// nil falls back to Store when it satisfies ResponseSessionStore.
	ResponseSessions ResponseSessionStore
	// ResponseHistoryFetcher is the reserved phase 3 seam for previous_response_id
	// rows produced by a Responses upstream (local history empty) when a later
	// request targets a different upstream. Nil means such requests fail with an
	// explicit ModelError in phase 2.
	ResponseHistoryFetcher ResponsesHistoryFetcher
	// ResponseHistoryEnabledOf reports whether the Responses history cache
	// (stages 2-3: cross-dialect history storage/expansion and origin fetch)
	// is enabled. Nil or false leaves only stage 1 passthrough + session
	// recording active.
	ResponseHistoryEnabledOf func(ctx context.Context) bool
	AdminToken               string
	// Chat, when set, serves POST /admin/chat/stream behind the admin bearer
	// gate. It is mounted before the panel static routes so the endpoint
	// never collides with the SPA fallback.
	Chat http.Handler
	// ChatCompact, when set, serves POST /admin/chat/compact behind the same
	// admin bearer gate as Chat. It answers one JSON document rather than SSE.
	ChatCompact http.Handler
	// ChatSessions, when set, serves GET /admin/chat/sessions and
	// GET /admin/chat/sessions/{id} behind the same admin bearer gate.
	// Nil leaves both routes to the 404 catch-all
	ChatSessions http.Handler
	// ChatCacheKeep, when set, serves GET/POST /admin/chat/cache-keep behind
	// the same admin bearer gate. Nil leaves the route to the 404 catch-all.
	ChatCacheKeep http.Handler
	MCP           *mcp.Proxy
	// SelfMCP, when set, serves the built-in /mcp/agentfacade entry behind
	// the same gateway API KEY gate. It is registered before the per-server
	// proxy so the reserved id can never resolve to a stored upstream row.
	// Nil leaves /mcp/agentfacade to the proxy (unknown server, 404).
	SelfMCP http.Handler
	// McpServers, when set, serves the public GET /v1/mcp/servers list. Nil
	// answers the honest empty list
	McpServers McpServerLister
	// WebTools, when set, serves POST /v1/web/search and /v1/web/fetch behind
	// the gateway gate. Nil answers 503 on those routes
	WebTools WebTools
	// MCPOAuthCallback answers GET /mcp/oauth/callback. The admin service
	// injects it (it owns the pending login cache and the plugin dispatch);
	// httpapi never reads the login store itself and never echoes the query.
	// Nil means the route answers 503.
	MCPOAuthCallback func(ctx context.Context, cb mcp.OAuthCallback) (int, string)
	// MCPOAuthActiveCallbackPath reports whether a pending non-default
	// profile login currently owns the given path (the fixed /callback);
	// nil keeps that path on the ordinary 404 fallthrough
	MCPOAuthActiveCallbackPath func(path string) bool
	// PanelDist, when non-empty, is the built panel directory (web/dist)
	// served under /admin/ — the TS staticMiddleware face. Empty → no
	// panel routes at all: /admin/* falls to the 404 catch-all, exactly
	// TS's hasWebDist() gate.
	PanelDist string
	Logger    *slog.Logger
	Store     HealthStore

	// RequireAPIKey mirrors the TS requireApiKey() gate: true means the
	// router is configured to require an API key (auth = "api-key"),
	// false means public/no key required (auth = "public"). The field is
	// a plain bool so httpapi does not read env/config directly; main.go
	// sets it from the same source the router uses.
	// RequireAPIKey is the static fallback; RequireAPIKeyOf, when set,
	// resolves the gate per request (env > DB > false) so runtime config
	// changes show up in /health auth.
	RequireAPIKey   bool
	RequireAPIKeyOf func(ctx context.Context) bool
	// GatewayAPIKeysOf resolves the stored front-door API key values per
	// request (TS loadKeys() keys:clients secret), so panel key edits apply
	// to the next request. Nil/empty means no accepted key while the gate is on.
	GatewayAPIKeysOf func(ctx context.Context) []string
	// GatewayAPIKeyVerifierOf, when set, verifies a presented token
	// against the stored one-way gateway key hash per request, so the
	// plaintext credential never leaves the store; it takes precedence
	// over GatewayAPIKeysOf which remains for test doubles
	GatewayAPIKeyVerifierOf func(ctx context.Context, token string) bool
	// InternalMCPTokenOf, when set, resolves the process-only internal
	// credential the chat MCP client presents to the /mcp routes. It is
	// accepted on those routes only, never on /v1 or /v1/web routes, and
	// an empty value accepts nothing
	InternalMCPTokenOf func(ctx context.Context) string
}

// ModelInfo is one /v1/models entry's facts (TS catalog-entry
// ModelFacts): unknown cells stay absent — the entry builder only
// emits what the upstream actually reported.
type ModelInfo struct {
	ID        string
	Display   string
	OwnedBy   string
	Created   int64 // epoch seconds; 0 → process start
	Traits    map[string]any
	HasTraits bool
}

// ModelsLister is the /v1/models read face. admin's ListModels +
// PublishedModelInfo satisfy an adapter in cmd/server; httpapi does
// not import admin (the dependency runs the other way).
type ModelsLister interface {
	ListModels(ctx context.Context) []ModelInfo
}

// processStartUnix is TS PROCESS_START: the fallback created moment
// when a catalogue carries no fetch time.
var processStartUnix = time.Now().Unix()

func (s *Server) logger() *slog.Logger {
	if s.Logger != nil {
		return s.Logger
	}
	return slog.Default()
}

func (s *Server) upstream(r *http.Request) pipeline.Upstream {
	if s.UpstreamFunc != nil {
		return s.UpstreamFunc(r)
	}
	return s.Upstream
}

// routingSelector returns the configured selector or the root-route
// default (fallback + RootDegradeAll).
func (s *Server) routingSelector() routing.Selector {
	if s.RoutingSelector.Order != "" {
		return s.RoutingSelector
	}
	return pipeline.DefaultRoutingSelector()
}

// publishedModel peels the published model name from the client body
// (chat/responses/anthropic spell it "model"). Gemini carries the
// model in the URL path instead — geminiForward passes that segment
// in directly (see routedCandidatesFor).
func publishedModel(body []byte) string {
	var probe struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return ""
	}
	return probe.Model
}

func (s *Server) targetOf(c routing.Candidate) pipeline.Target {
	if t, ok := c.Payload.(pipeline.Target); ok {
		return t
	}
	return pipeline.Target{}
}

func (s *Server) pipe() *pipeline.Pipe {
	if s.Pipe != nil {
		return s.Pipe
	}
	return &pipeline.Pipe{Upstream: s.Upstream}
}

// Handler builds the chi mux. It is the value main.go serves and the
// value testharness.StartInProcess will serve later.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(requestLogger(s.logger()))
	r.Use(s.profileOAuthCallback)
	r.Get("/health", s.handleHealth)
	r.Get("/v1/models", s.modelsRoot)
	// Public MCP discovery list: deliberately outside the gateway gate because
	// a client learns the per-server entry from here before sending any key
	r.Handle("/v1/mcp/servers", http.HandlerFunc(s.handleMcpServers))
	r.Post("/v1/web/search", s.requireGatewayAPIKey(s.handleWebSearch))
	r.Post("/v1/web/fetch", s.requireGatewayAPIKey(s.handleWebFetch))
	// Session-meta sync: same gateway API key gate as the model entries, never the admin token.
	r.Post("/v1/session-meta", s.requireGatewayAPIKey(s.handleSessionMeta))
	r.Post("/v1/chat/completions", s.requireGatewayAPIKey(s.forward(dialect.DialectChat)))
	r.Post("/v1/responses", s.requireGatewayAPIKey(s.forward(dialect.DialectResponses)))
	// Family-prefixed bases (opencode inference API shape,
	// https://opencode.ai/docs/console/api/inference/ — ours drops the
	// upstream /inference segment): OpenAI keeps BOTH bases (/v1 above
	// and /openai/v1 here); Anthropic supports ONLY anthropic/v1 — the
	// bare /v1/messages registration is deliberately gone (user ruling
	// 2026-12-15), so POST /v1/messages now 404s via NotFound below.
	// Google is google/v1beta with the model in the path; the
	// :streamGenerateContent suffix (not body.stream) selects the
	// streaming forward — see pipeline's pathStream seam and the
	// gemini handler below. Mismatched family/endpoint combos
	// (/anthropic/v1/chat/completions, /foo/v1/...) are never
	// registered and fall through to the same 404.
	r.Get("/openai/v1/models", s.models)
	r.Get("/anthropic/v1/models", s.models)
	r.Get("/google/v1beta/models", s.models)
	r.Post("/openai/v1/chat/completions", s.requireGatewayAPIKey(s.forward(dialect.DialectChat)))
	r.Post("/openai/v1/responses", s.requireGatewayAPIKey(s.forward(dialect.DialectResponses)))
	r.Post("/anthropic/v1/messages", s.requireGatewayAPIKey(s.forward(dialect.DialectAnthropic)))
	r.Post("/google/v1beta/models/{model}:generateContent", s.requireGatewayAPIKey(s.geminiForward(false)))
	r.Post("/google/v1beta/models/{model}:streamGenerateContent", s.requireGatewayAPIKey(s.geminiForward(true)))
	// Built-in self MCP entry: the gateway's own chat tools served as MCP.
	// Registered before /mcp/{server} so chi never routes the reserved
	// agentfacade id to the proxy, and behind the same gateway key gate.
	if s.SelfMCP != nil {
		r.Handle("/mcp/agentfacade", s.requireGatewayAPIKeyOrInternalMCP(s.SelfMCP.ServeHTTP))
	}
	// Per-server MCP proxy (design §4.1): N registered upstreams produce N
	// endpoints, each behind the same gateway API KEY gate. The proxy itself
	// answers non-POST with 405 and unknown servers with 404.
	if s.MCP != nil {
		r.Handle("/mcp/{server}", s.requireGatewayAPIKeyOrInternalMCP(func(w http.ResponseWriter, req *http.Request) {
			s.MCP.ServeHTTP(w, req, chi.URLParam(req, "server"))
		}))
	}
	// Generic MCP OAuth callback (design §5.3 step 5). It is public on
	// purpose: the browser arrives here from the authorization server with no
	// gateway key. The two-segment path cannot collide with /mcp/{server}.
	r.Get("/mcp/oauth/callback", s.mcpOAuthCallback)
	// testharness ownership probe (judgement ②): our token → 404
	// "unimplemented"; anything else → 401. Replaced by the real Connect
	// admin service in a later order.
	r.Post("/agentfacade.admin.v1.AdminService/{method}", s.probe)
	if s.Chat != nil {
		r.Handle("/admin/chat/stream", s.requireAdmin(s.Chat))
	}
	if s.ChatCompact != nil {
		r.Handle("/admin/chat/compact", s.requireAdmin(s.ChatCompact))
	}
	if s.ChatSessions != nil {
		r.Handle("/admin/chat/sessions", s.requireAdmin(s.ChatSessions))
		r.Handle("/admin/chat/sessions/{id}", s.requireAdmin(s.ChatSessions))
		r.Handle("/admin/chat/sessions/{id}/close", s.requireAdmin(s.ChatSessions))
		r.Handle("/admin/chat/sessions/{id}/rename", s.requireAdmin(s.ChatSessions))
	}
	if s.ChatCacheKeep != nil {
		r.Handle("/admin/chat/cache-keep", s.requireAdmin(s.ChatCacheKeep))
	}
	// Panel static hosting (TS console.ts staticMiddleware): /admin →
	// /admin/, files under PanelDist, SPA fallback to index.html; the
	// /assets/ root spelling too (base="/" builds). No admin token on
	// the static face, same as TS — the token gate is the SPA's login
	// screen over the Connect API, not the file door.
	if s.PanelDist != "" {
		r.Get("/admin", s.panelRedirect)
		r.Get("/admin/*", s.panelStatic)
		r.Get("/assets/*", s.panelStatic)
	}
	// Dedicated endpoints (plan §5.1 直通分界, C 档): route stubs only
	// (501 + log), never forwarded, never billed. The five named
	// families first — images / embeddings / rerank / audio / decisions —
	// then the pre-existing moderation/files/batches/fine-tuning stubs.
	// Decisions has no stable vendor path yet; /v1/decisions is the
	// plan's named spelling and the only one registered (no invented
	// aliases). Rerank is registered bare as /v1/rerank (the OpenAI-
	// style spelling the plan's family name implies).
	for _, p := range []string{
		"/v1/images/generations", "/v1/images/edits", "/v1/images/variations",
		"/v1/embeddings",
		"/v1/rerank",
		"/v1/audio/speech", "/v1/audio/transcriptions",
		"/v1/audio/translations",
		"/v1/decisions",
		"/v1/moderations", "/v1/files",
		"/v1/batches", "/v1/fine_tuning/jobs",
	} {
		r.Post(p, s.stub)
		r.Get(p, s.stub)
	}
	r.NotFound(s.notFound)
	return r
}

// profileOAuthCallback hands a GET request to the shared OAuth callback
// handler only while a pending non-default profile login owns that path
// (the fixed /callback a simulated client was registered with). When no
// login is pending the path is not a route at all, so it falls through
// to the ordinary dispatch and its 404 instead of staying exposed.
func (s *Server) profileOAuthCallback(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && s.MCPOAuthActiveCallbackPath != nil && s.MCPOAuthActiveCallbackPath(r.URL.Path) {
			s.mcpOAuthCallback(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// mcpOAuthCallback is the public browser return leg of an MCP OAuth login.
// It copies the five meaningful query values into a struct and hands them to
// the injected handler; the raw query never reaches a log, and the reply is a
// fixed sentence so no authorization code or error text can be reflected.
func (s *Server) mcpOAuthCallback(w http.ResponseWriter, r *http.Request) {
	if s.MCPOAuthCallback == nil {
		http.Error(w, "授权回调暂时不可用。", http.StatusServiceUnavailable)
		return
	}
	query := r.URL.Query()
	status, body := s.MCPOAuthCallback(r.Context(), mcp.OAuthCallback{
		State:            query.Get("state"),
		Code:             query.Get("code"),
		Error:            query.Get("error"),
		ErrorDescription: query.Get("error_description"),
		Iss:              query.Get("iss"),
	})
	if status <= 0 {
		status = http.StatusBadRequest
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

// requestLogger logs one line per request (method, path, status, ms) —
// the TS app.ts "每个请求留一行" discipline, at slog level.
func requestLogger(log *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)
			log.Info("http", "method", r.Method, "path", r.URL.Path,
				"status", rec.status, "ms", time.Since(start).Milliseconds())
		})
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wrote {
		r.status = code
		r.wrote = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// writeErr is the TS sendError shape: {"error":{"type","message"}}.
func writeErr(w http.ResponseWriter, status int, typ, msg string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{"type": typ, "message": msg},
	})
}

// writeUnknownModel mirrors TS root-route unknown-model shape:
// 404 + invalid_request_error. No static fallback is attempted when
// routing is configured.
func writeUnknownModel(w http.ResponseWriter, model string) {
	writeJSON(w, http.StatusNotFound, map[string]any{
		"error": map[string]string{
			"type":    "invalid_request_error",
			"message": "model not found: " + model,
		},
	})
}

// handleHealth is TS router.get("/health") (lib/router/app.ts:90-166) over
// the Go truth: store platform/provider rows + admin's runtime-equivalent
// read face (benefits lastRun, quota probes, credential slots, snapshot
// round state). The shape follows the TS account model — every platform
// listed with policy/policies and its accounts; state/reason follow
// lib/platform/platform-state.ts (judgment order and Chinese reason text).
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	auth := "public"
	if s.requireAPIKey(r.Context()) {
		auth = "api-key"
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "auth": auth})
}

func (s *Server) requireAPIKey(ctx context.Context) bool {
	if s.RequireAPIKeyOf != nil {
		return s.RequireAPIKeyOf(ctx)
	}
	return s.RequireAPIKey
}

// models serves GET /v1/models from the seeded catalogue (TS
// serveModels 根路由聚合目录）：{object:"list",data:[...]}，每条按
// TS openAIEntry 的形状发——不知道的格子不发（0/false/空数组都会被
// 客户端读成结论）。Models 未装配或目录为空时是诚实空集。
func (s *Server) models(w http.ResponseWriter, r *http.Request) {
	data := []any{}
	if s.Models != nil {
		for _, m := range s.Models.ListModels(r.Context()) {
			data = append(data, openAIModelEntry(m))
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   data,
	})
}

// openAIModelEntry renders one entry in the TS openAIEntry shape
// (catalog-entry.ts): id/object/created/owned_by/name always;
// limit/capabilities only when the upstream reported them.
func openAIModelEntry(m ModelInfo) map[string]any {
	created := m.Created
	if created <= 0 {
		created = processStartUnix
	}
	entry := map[string]any{
		"id":       m.ID,
		"object":   "model",
		"created":  created,
		"owned_by": m.OwnedBy,
		"name":     m.Display,
	}
	if !m.HasTraits {
		return entry
	}
	limit := map[string]any{}
	if v, ok := traitNumber(m.Traits["contextWindow"]); ok && v != 0 {
		limit["context"] = v
	}
	if v, ok := traitNumber(m.Traits["maxOutputTokens"]); ok && v != 0 {
		limit["output"] = v
	}
	if len(limit) > 0 {
		entry["limit"] = limit
	}
	caps := map[string]any{}
	if v, ok := m.Traits["toolCall"].(bool); ok {
		caps["tools"] = map[string]any{"supported": v}
	}
	if v, ok := m.Traits["reasoning"].(bool); ok {
		reasoning := map[string]any{"supported": v}
		if efforts, ok := traitStringList(m.Traits["efforts"]); ok && len(efforts) > 0 {
			reasoning["effort"] = efforts
		}
		caps["reasoning"] = reasoning
	}
	if len(caps) > 0 {
		entry["capabilities"] = caps
	}
	if v, ok := m.Traits["modalitiesInput"]; ok {
		if ins, ok2 := traitStringList(v); ok2 {
			entry["modalities"] = map[string]any{"input": ins}
		}
	}
	if v, ok := m.Traits["modalitiesOutput"]; ok {
		if outs, ok2 := traitStringList(v); ok2 {
			if existing, ok3 := entry["modalities"].(map[string]any); ok3 {
				existing["output"] = outs
			} else {
				entry["modalities"] = map[string]any{"output": outs}
			}
		}
	}
	return entry
}

func traitNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int64:
		return float64(n), true
	case int:
		return float64(n), true
	}
	return 0, false
}

func traitStringList(v any) ([]string, bool) {
	switch arr := v.(type) {
	case []string:
		return arr, true
	case []any:
		out := []string{}
		for _, e := range arr {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out, true
	}
	return nil, false
}

// probe is testharness judgement ② (see internal/testharness probeOwnership):
// with our bearer token the Connect dispatch runs and the unknown method
// answers 404 with "unimplemented" in the body; a wrong/absent token
// answers 401 (another gateway, or not ours yet).
func (s *Server) probe(w http.ResponseWriter, r *http.Request) {
	if s.AdminToken == "" || !validBearer(r, s.AdminToken) {
		writeErr(w, http.StatusUnauthorized, "unauthenticated", "invalid admin token")
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]string{
		"code":    "unimplemented",
		"message": "method not implemented",
	})
}

// requireAdmin gates the admin chat stream with the same bearer token rule
// as the Connect admin service. Empty AdminToken fails closed.
func (s *Server) requireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.AdminToken == "" || !validBearer(r, s.AdminToken) {
			writeErr(w, http.StatusUnauthorized, "unauthenticated", "invalid admin token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func validBearer(r *http.Request, token string) bool {
	return httpauth.BearerMatches(r.Header.Get("Authorization"), token)
}

// stub is the C 档 dedicated-endpoint placeholder (plan §5.1 直通分界):
// a known-but-unimplemented endpoint answers 501 in the local error
// shape with an explicit "this step only leaves the opening" message —
// never forwarded, never billed. The passthrough skeleton (selection +
// verbatim forward + unified billing, no IR translation) lights up only
// when a real client needs it.
func (s *Server) stub(w http.ResponseWriter, r *http.Request) {
	s.logger().Warn("stub dedicated endpoint hit (not implemented in this step; opening only)",
		"method", r.Method, "path", r.URL.Path)
	writeJSON(w, http.StatusNotImplemented, map[string]any{
		"error": map[string]string{
			"type":    "not_implemented",
			"message": fmt.Sprintf("%s %s is not implemented in this step (route opening only; forwarding and billing land when a real client needs it)", r.Method, r.URL.Path),
		},
	})
}

// panelRedirect lands /admin on /admin/ so the SPA's relative asset
// paths resolve (TS console.ts same rule).
func (s *Server) panelRedirect(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, "/admin/", http.StatusFound)
}

// panelStatic serves PanelDist under /admin/ (and the root /assets/
// spelling): a real file is served as-is; a missing path falls back to
// index.html only on a deep link (GET, no file extension), while a
// missing asset answers 404 — HTML served as a script hides the real
// error behind a MIME complaint (TS console.ts staticMiddleware).
func (s *Server) panelStatic(w http.ResponseWriter, r *http.Request) {
	spa := strings.HasPrefix(r.URL.Path, "/admin/")
	rel := ""
	if spa {
		rel = strings.TrimPrefix(r.URL.Path, "/admin/")
	} else if strings.HasPrefix(r.URL.Path, "/assets/") {
		rel = strings.TrimPrefix(r.URL.Path, "/")
	}
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" || strings.HasSuffix(rel, "/") {
		rel += "index.html"
	}
	target := filepath.Join(s.PanelDist, filepath.FromSlash(rel))
	// Never escape the panel root.
	if target != s.PanelDist && !strings.HasPrefix(target, s.PanelDist+string(filepath.Separator)) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
		return
	}
	if fi, err := os.Stat(target); err == nil && fi.IsDir() {
		target = filepath.Join(target, "index.html")
	}
	if _, err := os.Stat(target); err == nil {
		servePanelFile(w, r, target)
		return
	}
	// Missing: deep links (GET/HEAD under /admin/, no extension) fall
	// back to index.html; everything else is a plain 404.
	if !spa || (r.Method != http.MethodGet && r.Method != http.MethodHead) || path.Ext(rel) != "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	index := filepath.Join(s.PanelDist, "index.html")
	if _, err := os.Stat(index); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	servePanelFile(w, r, index)
}

// servePanelFile writes one panel file with the TS console.ts suffix
// table's content type and cache rule (index.html: no-cache; other
// fingerprinted files: public, max-age=3600).
func servePanelFile(w http.ResponseWriter, r *http.Request, target string) {
	ctype, ok := panelContentTypes[strings.ToLower(path.Ext(target))]
	if !ok {
		ctype = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ctype)
	if strings.HasSuffix(target, "index.html") {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=3600")
	}
	http.ServeFile(w, r, target)
}

var panelContentTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".mjs":         "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".map":         "application/json; charset=utf-8",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".jpg":         "image/jpeg",
	".jpeg":        "image/jpeg",
	".gif":         "image/gif",
	".ico":         "image/x-icon",
	".webp":        "image/webp",
	".woff":        "font/woff",
	".woff2":       "font/woff2",
	".ttf":         "font/ttf",
	".txt":         "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
}

// notFound is chi's catch-all for unmatched paths: 404 in the local
// error shape (deliberately distinct from a registered dedicated stub's
// 501 — unknown path vs known-but-unimplemented endpoint).
func (s *Server) notFound(w http.ResponseWriter, r *http.Request) {
	s.logger().Warn("not found",
		"method", r.Method, "path", r.URL.Path)
	writeErr(w, http.StatusNotFound, "not_found_error",
		fmt.Sprintf("%s %s not found", r.Method, r.URL.Path))
}

// isStreamBody reports whether the client body asks for Streaming. The
// dialect decoders also set ir.Request.Stream, but the HTTP layer must
// choose Forward vs ForwardStream before the call, so it peeks the wire
// field directly (all three client dialects spell it "Stream":true).
func isStreamBody(body []byte) bool {
	var probe struct {
		Stream bool `json:"Stream"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return false
	}
	return probe.Stream
}

// forwardOpt carries the two entry-shape facts the shared forward
// handler cannot derive from the body alone: whether the path itself
// selects streaming (gemini :streamGenerateContent — its body has no
// stream field; the other three dialects peek body.stream) and the
// published model when it rides in the path instead of the body
// (gemini {model}). Zero value = body-peeked stream decision +
// body-peeled model, i.e. exactly the pre-family behavior.
type forwardOpt struct {
	forceStream *bool
	published   *string
	pathModel   string
}

// geminiForward is the google/v1beta entry: DialectGemini with the
// model (chi {model} URL param, "models/" prefix already absent) and
// the stream decision (path suffix, not body) injected. Routing
// resolution uses the path model; the forwarded body is normalized
// by the pipeline decode (which reads model only from body["model"])
// — injecting "model":"..." into the wire body here would forge a
// field the gemini client never sent, so the path model reaches the
// route/catalog layer only (see forwardOpt.pathModel and the gap
// note in pipeline's upstreamPath/targetURL).
func (s *Server) geminiForward(stream bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		model := chi.URLParam(r, "model")
		s.forwardOpt(dialect.DialectGemini, forwardOpt{
			forceStream: &stream,
			published:   &model,
			pathModel:   model,
		})(w, r)
	}
}

// forward is the shared POST handler for the chat/responses/anthropic
// entries (both the bare /v1 bases and the /openai/v1 + /anthropic/v1
// family bases route here — one handler, no copied logic).
//
// Non-stream: pipeline.Forward → events → client EncodeResponse → JSON.
//
// Stream: pipeline.ForwardStream runs in a goroutine pushing normalized
// events into a channel; EncodeStream pulls from next() over that
// channel on the handler goroutine. The first event is pulled BEFORE
// any header is written, so an upstream error (non-2xx, zero events)
// still reaches the client as its verbatim status/body instead of an
// empty 200 stream. Once headers are committed a later transport
// failure can only be logged — the frames already sent stand.
func (s *Server) forward(clientDialect dialect.Dialect) http.HandlerFunc {
	return s.forwardOpt(clientDialect, forwardOpt{})
}

func (s *Server) forwardOpt(clientDialect dialect.Dialect, opt forwardOpt) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "invalid_request_error", "read body: "+err.Error())
			return
		}
		up := s.upstream(r)
		pipe := s.pipe()
		ctx := r.Context()
		// 客户端头包进 ctx（pipeline preparePeek 读它做 deny-list 透传 +
		// 会话提取，TS ctx.request.headers 的 Go 形）。
		ctx = pipeline.WithClientHeaders(ctx, r.Header)
		log := s.logger()
		// Path-model threading (gemini): the upstream picker and the
		// plugin reqJSON read the model from the decoded ir.Request,
		// which the gemini decoder fills only from body["model"].
		// Threading the path segment via ctx lets pipeline fill
		// req.Model when the body carried none — without rewriting
		// the client body on the wire. See pipeline.WithPathModel.
		if opt.pathModel != "" {
			ctx = pipeline.WithPathModel(ctx, opt.pathModel)
		}
		stream := isStreamBody(body)
		if opt.forceStream != nil {
			stream = *opt.forceStream
		}
		var (
			cands      []routing.Candidate
			hasRouting bool
			modelName  string
			sel        routing.Selector
		)
		if s.Routing != nil {
			hasRouting = true
			if opt.published != nil {
				modelName = *opt.published
			} else {
				modelName = publishedModel(body)
			}
			resolved, rerr := s.Routing.Resolve(ctx, modelName)
			if rerr != nil {
				var me *pipeline.ModelError
				if errors.As(rerr, &me) {
					writeModelError(w, me)
					return
				}
				if errors.Is(rerr, pipeline.ErrUnknownModel) {
					writeUnknownModel(w, modelName)
					return
				}
				s.logger().Warn("routing: catalog resolution failed", "model", modelName, "error", rerr.Error())
				writeErr(w, http.StatusBadGateway, "api_error", "resolve model: "+rerr.Error())
				return
			}
			cands = resolved.Candidates
			// Strategy selection (TS handle/aggregate.ts): the root strategy
			// only orders target candidates; the account choice inside each
			// target is always the platform policy (see runPlatformAccounts).
			switch resolved.Strategy {
			case "single":
				sel = routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}
			case "schedule":
				// The schedule pick already happened at resolve time and
				// yields one candidate; nested children keep their own
				// strategy inside the attempt.
				sel = routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}
			case "fallback":
				sel = pipeline.DefaultRoutingSelector()
			case "balance":
				key, ok := s.Routing.SessionKeyOf(ctx, r.Header, body)
				if !ok {
					writeJSON(w, http.StatusBadRequest, map[string]any{
						"error": map[string]string{
							"type":    "invalid_request_error",
							"message": "model " + modelName + " requires a session id",
						},
						"hint": balanceSessionHint(),
					})
					return
				}
				sel = routing.Selector{Order: routing.OrderBalance, Affinity: routing.AffinitySessionKey(key), Degrade: routing.RootDegradeAll}
			default:
				if resolved.Strategy != "" {
					writeModelError(w, &pipeline.ModelError{Status: 500, Type: "api_error", Message: "unknown selection strategy: " + resolved.Strategy})
					return
				}
				sel = s.routingSelector()
			}
		}

		requested := modelName
		if requested == "" {
			requested = publishedModel(body)
		}
		if requested == "" && opt.pathModel != "" {
			requested = opt.pathModel
		}
		meta := usageMetaOf(r, requested)
		snapshotOnSuccess := func() {
			s.recordExternalSessionSnapshot(ctx, r, meta, clientDialect, body, requested)
		}
		if !stream {
			var events []ir.Event
			var diags []ir.ConversionDiagnostic
			var ferr error
			lastPlatform := ""
			if hasRouting {
				_, ferr = routing.Select(cands, sel, func(c routing.Candidate) (struct{}, error) {
					t := s.targetOf(c)
					if t.PlatformID != "" {
						lastPlatform = t.PlatformID
					} else if t.Group != "" {
						lastPlatform = t.Group
					}
					aStart := time.Now()
					if t.Unavailable != nil {
						s.recordAttempt(ctx, meta, t, aStart, usageStatusOf(t.Unavailable), t.Unavailable, tokenTotals{})
						return struct{}{}, t.Unavailable
					}
					var tokens tokenTotals
					attempt := func(at pipeline.Target) error {
						if at.PlatformID != "" {
							lastPlatform = at.PlatformID
						} else if at.Group != "" {
							lastPlatform = at.Group
						}
						runCtx := pipeline.WithTarget(ctx, at)
						upAt := at.Upstream(up)
						plan, planErr := s.responsesAttemptPlan(ctx, clientDialect, body, at, upAt)
						if planErr != nil {
							return planErr
						}
						if plan != nil && plan.rewroteBody && clientDialect == dialect.DialectResponses && upAt.Dialect == dialect.DialectResponses {
							upAt.PassthroughBody = true
						}
						attemptBody := body
						if plan != nil {
							attemptBody = plan.body
						}
						var evs []ir.Event
						var dg []ir.ConversionDiagnostic
						var err error
						var fstatus int
						if at.UsePlugin(pipe.Host) {
							fstatus, evs, dg, err = pipe.ForwardViaPlugin(runCtx, clientDialect, attemptBody, at.PluginID, at.AccountRef)
						} else {
							fstatus, evs, dg, err = pipe.Forward(runCtx, clientDialect, attemptBody, upAt)
						}
						diags = dg
						if err == nil {
							if perr := pluginForwardFailure(fstatus, evs); perr != nil {
								err = perr
							}
						}
						if err != nil {
							return pipeline.TagFailure(err)
						}
						clientEvents := pipeline.ApplyLabel(evs, at.Label)
						if plan != nil && plan.mintedResponseID != "" {
							clientEvents = responsesEventsWithID(clientEvents, plan.mintedResponseID, responsesFallbackModel(plan, at.Label))
						}
						if len(evs) > 0 || (plan != nil && plan.mintedResponseID != "") {
							events = clientEvents
							tokens = tokensOfEventsFor(evs, isAnthropicDialect(at.Dialect))
						}
						s.recordResponsesAttempt(ctx, plan, evs)
						return nil
					}
					usageTarget := t
					var runTarget func(pipeline.Target) error
					runTarget = func(rt pipeline.Target) error {
						if rt.Unavailable != nil {
							usageTarget = rt
							return rt.Unavailable
						}
						if len(rt.Nested) > 0 {
							sessionKey, hasSession := s.Routing.SessionKeyOf(ctx, r.Header, body)
							childSel, serr := s.selectorForStrategy(rt.NestedStrategy, rt.Label, sessionKey, hasSession)
							if serr != nil {
								return serr
							}
							_, serr = routing.Select(pipeline.TargetsToCandidates(rt.Nested), childSel, func(c routing.Candidate) (struct{}, error) {
								child := c.Payload.(pipeline.Target)
								if err := runTarget(child); err != nil {
									return struct{}{}, err
								}
								return struct{}{}, nil
							})
							return serr
						}
						usageTarget = rt
						if len(rt.Accounts) == 0 {
							return attempt(rt)
						}
						return s.runPlatformAccounts(ctx, rt, attempt)
					}
					aerr := runTarget(t)
					if aerr != nil {
						s.recordAttempt(ctx, meta, usageTarget, aStart, usageStatusOf(aerr), aerr, tokens)
						return struct{}{}, aerr
					}
					s.recordAttempt(ctx, meta, usageTarget, aStart, 200, nil, tokens)
					return struct{}{}, nil
				})
				noteOutcome(lastPlatform, ferr)
			} else {
				aStart := time.Now()
				var fstatus int
				var rawEvents []ir.Event
				staticTarget := staticSessionTarget(up)
				plan, planErr := s.responsesAttemptPlan(ctx, clientDialect, body, staticTarget, up)
				if planErr != nil {
					ferr = planErr
				} else {
					if plan != nil && plan.rewroteBody && clientDialect == dialect.DialectResponses && up.Dialect == dialect.DialectResponses {
						up.PassthroughBody = true
					}
					attemptBody := body
					if plan != nil {
						attemptBody = plan.body
					}
					fstatus, rawEvents, diags, ferr = pipe.Forward(ctx, clientDialect, attemptBody, up)
					events = rawEvents
					if ferr == nil {
						if plan != nil && plan.mintedResponseID != "" {
							events = responsesEventsWithID(rawEvents, plan.mintedResponseID, responsesFallbackModel(plan, ""))
						}
						s.recordResponsesAttempt(ctx, plan, rawEvents)
					}
				}
				s.recordAttempt(ctx, meta, staticUsageTarget(up), aStart, statusOrOK(fstatus, ferr), ferr, tokensOfEventsFor(rawEvents, isAnthropicDialect(up.Dialect)))
				noteOutcome(up.PlatformID, ferr)
			}
			logDiags(log, clientDialect, up.Dialect, diags)
			if ferr != nil {
				if me, ok := modelErrorOf(ferr); ok {
					writeModelError(w, me)
					return
				}
				s.writeForwardErr(w, ferr)
				return
			}
			enc := dialect.NewEncoder(clientDialect)
			out, encDiags, err := enc.EncodeResponse(events)
			logDiags(log, clientDialect, up.Dialect, encDiags)
			if err != nil {
				writeErr(w, http.StatusBadGateway, "api_error", "encode response: "+err.Error())
				return
			}
			snapshotOnSuccess()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(out)
			return
		}

		s.forwardStream(w, r, clientDialect, body, up, pipe, ctx, cands, hasRouting, sel, meta, snapshotOnSuccess)
	}
}

// forwardStream implements the Streaming branch of forward. When routing
// is configured, cands/hasRouting carry the pre-resolved catalog
// candidates (unknown-model errors are rejected before this call).
// When routing is not configured, the static env upstream is used.
func (s *Server) forwardStream(w http.ResponseWriter, r *http.Request, clientDialect dialect.Dialect, body []byte, up pipeline.Upstream, pipe *pipeline.Pipe, ctx context.Context, cands []routing.Candidate, hasRouting bool, sel routing.Selector, meta usageMeta, onSuccess func()) {
	log := s.logger()
	events := make(chan ir.Event, 16)
	errCh := make(chan error, 1)
	go func() {
		var ferr error
		lastPlatform := ""
		if hasRouting {
			_, ferr = routing.Select(cands, sel, func(c routing.Candidate) (struct{}, error) {
				t := s.targetOf(c)
				aStart := time.Now()
				if t.Unavailable != nil {
					if t.PlatformID != "" {
						lastPlatform = t.PlatformID
					} else if t.Group != "" {
						lastPlatform = t.Group
					}
					s.recordAttempt(ctx, meta, t, aStart, usageStatusOf(t.Unavailable), t.Unavailable, tokenTotals{})
					return struct{}{}, t.Unavailable
				}
				var tokens tokenTotals
				attempt := func(at pipeline.Target) error {
					if at.PlatformID != "" {
						lastPlatform = at.PlatformID
					} else if at.Group != "" {
						lastPlatform = at.Group
					}
					tokens = tokenTotals{anthropic: isAnthropicDialect(at.Dialect)}
					upAt := at.Upstream(up)
					plan, planErr := s.responsesAttemptPlan(ctx, clientDialect, body, at, upAt)
					if planErr != nil {
						return planErr
					}
					if plan != nil && plan.rewroteBody && clientDialect == dialect.DialectResponses && upAt.Dialect == dialect.DialectResponses {
						upAt.PassthroughBody = true
					}
					attemptBody := body
					if plan != nil {
						attemptBody = plan.body
					}
					fallbackModel := responsesFallbackModel(plan, at.Label)
					var kerrs []ir.Event
					var upstreamEvents []ir.Event
					sentStart := false
					runCtx := pipeline.WithTarget(ctx, at)
					emit := func(ev ir.Event) error {
						select {
						case events <- ev:
							return nil
						case <-ctx.Done():
							return ctx.Err()
						}
					}
					sink := func(ev ir.Event) error {
						upstreamEvents = append(upstreamEvents, ev)
						tokens.observe(ev)
						if ev.Kind == ir.KError {
							kerrs = append(kerrs, ev)
						}
						ev = pipeline.LabelEvent(ev, at.Label)
						if plan != nil && plan.mintedResponseID != "" {
							if ev.Kind == ir.KStart {
								ev.MsgID = plan.mintedResponseID
								if ev.Model == "" {
									ev.Model = fallbackModel
								}
								sentStart = true
							} else if !sentStart {
								start := ir.Event{Kind: ir.KStart, MsgID: plan.mintedResponseID, Model: ev.Model}
								if start.Model == "" {
									start.Model = fallbackModel
								}
								sentStart = true
								if err := emit(start); err != nil {
									return err
								}
							}
						}
						return emit(ev)
					}
					if at.UsePlugin(pipe.Host) {
						fstatus, dg, err := pipe.ForwardStreamViaPlugin(runCtx, clientDialect, attemptBody, at.PluginID, at.AccountRef, sink)
						logDiags(log, clientDialect, up.Dialect, dg)
						if err == nil {
							if perr := pluginForwardFailure(fstatus, kerrs); perr != nil {
								err = perr
							}
						}
						if err == nil {
							if perr := s.finishResponsesStreamAttempt(ctx, plan, upstreamEvents, &sentStart, emit, fallbackModel); perr != nil {
								err = perr
							}
						}
						if err != nil {
							return pipeline.TagFailure(err)
						}
						return nil
					}
					_, dg, err := pipe.ForwardStream(runCtx, clientDialect, attemptBody, upAt, sink)
					logDiags(log, clientDialect, up.Dialect, dg)
					if err == nil {
						if perr := s.finishResponsesStreamAttempt(ctx, plan, upstreamEvents, &sentStart, emit, fallbackModel); perr != nil {
							err = perr
						}
					}
					if err != nil {
						return pipeline.TagFailure(err)
					}
					return nil
				}
				usageTarget := t
				var runTarget func(pipeline.Target) error
				runTarget = func(rt pipeline.Target) error {
					if rt.Unavailable != nil {
						usageTarget = rt
						return rt.Unavailable
					}
					if len(rt.Nested) > 0 {
						sessionKey, hasSession := s.Routing.SessionKeyOf(ctx, r.Header, body)
						childSel, serr := s.selectorForStrategy(rt.NestedStrategy, rt.Label, sessionKey, hasSession)
						if serr != nil {
							return serr
						}
						_, serr = routing.Select(pipeline.TargetsToCandidates(rt.Nested), childSel, func(c routing.Candidate) (struct{}, error) {
							child := c.Payload.(pipeline.Target)
							if err := runTarget(child); err != nil {
								return struct{}{}, err
							}
							return struct{}{}, nil
						})
						return serr
					}
					usageTarget = rt
					if len(rt.Accounts) == 0 {
						return attempt(rt)
					}
					return s.runPlatformAccounts(ctx, rt, attempt)
				}
				aerr := runTarget(t)
				if aerr != nil {
					s.recordAttempt(ctx, meta, usageTarget, aStart, usageStatusOf(aerr), aerr, tokens)
					return struct{}{}, aerr
				}
				s.recordAttempt(ctx, meta, usageTarget, aStart, 200, nil, tokens)
				return struct{}{}, nil
			})
		} else {
			tokens := tokenTotals{anthropic: isAnthropicDialect(up.Dialect)}
			aStart := time.Now()
			var kerrs []ir.Event
			staticTarget := staticSessionTarget(up)
			plan, planErr := s.responsesAttemptPlan(ctx, clientDialect, body, staticTarget, up)
			var fstatus int
			var err error
			var diags []ir.ConversionDiagnostic
			if planErr != nil {
				err = planErr
			} else {
				if plan != nil && plan.rewroteBody && clientDialect == dialect.DialectResponses && up.Dialect == dialect.DialectResponses {
					up.PassthroughBody = true
				}
				attemptBody := body
				if plan != nil {
					attemptBody = plan.body
				}
				fallbackModel := responsesFallbackModel(plan, "")
				var upstreamEvents []ir.Event
				sentStart := false
				emit := func(ev ir.Event) error {
					select {
					case events <- ev:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				fstatus, diags, err = pipe.ForwardStream(ctx, clientDialect, attemptBody, up, func(ev ir.Event) error {
					upstreamEvents = append(upstreamEvents, ev)
					tokens.observe(ev)
					if ev.Kind == ir.KError {
						kerrs = append(kerrs, ev)
					}
					if plan != nil && plan.mintedResponseID != "" {
						if ev.Kind == ir.KStart {
							ev.MsgID = plan.mintedResponseID
							if ev.Model == "" {
								ev.Model = fallbackModel
							}
							sentStart = true
						} else if !sentStart {
							start := ir.Event{Kind: ir.KStart, MsgID: plan.mintedResponseID, Model: ev.Model}
							if start.Model == "" {
								start.Model = fallbackModel
							}
							sentStart = true
							if err := emit(start); err != nil {
								return err
							}
						}
					}
					return emit(ev)
				})
				logDiags(log, clientDialect, up.Dialect, diags)
				if err == nil {
					if perr := pluginForwardFailure(fstatus, kerrs); perr != nil {
						err = perr
					}
				}
				if err == nil {
					if perr := s.finishResponsesStreamAttempt(ctx, plan, upstreamEvents, &sentStart, emit, fallbackModel); perr != nil {
						err = perr
					}
				}
			}
			ferr = err
			s.recordAttempt(ctx, meta, staticUsageTarget(up), aStart, statusOrOK(fstatus, ferr), ferr, tokens)
		}
		if hasRouting {
			noteOutcome(lastPlatform, ferr)
		} else {
			noteOutcome(up.PlatformID, ferr)
		}
		if ferr == nil && onSuccess != nil {
			onSuccess()
		}
		errCh <- ferr // buffered: never blocks even if the handler left early
		close(events)
	}()

	pull := &eventPull{ch: events}
	// Pull the first event before committing headers (see forward doc).
	first, ok := pull.next()
	errRead := false
	if !ok {
		// Zero events: upstream error, or an empty Stream. errCh was
		// sent before close(events), so this read does not block.
		if err := <-errCh; err != nil {
			if me, ok := modelErrorOf(err); ok {
				writeModelError(w, me)
				return
			}
			s.writeForwardErr(w, err)
			return
		}
		// errCh is drained now: the tail read below must NOT receive
		// from it again (the producer sent exactly one value; a second
		// receive would block the handler forever). Empty Stream:
		// still answer SSE; the encoder emits its closing frames.
		errRead = true
	} else if first.Kind == ir.KError {
		// The very first event is a terminal KError and nothing has been
		// committed to the client yet: this stream failed. Drain the rest so
		// the producer can publish its final error and close events, then
		// answer with the real failure status/body instead of a 200 SSE that
		// would render the failure as ordinary content.
		for range events {
		}
		err := <-errCh
		if err == nil {
			err = pluginForwardFailure(0, []ir.Event{first})
		}
		if err == nil {
			err = fmt.Errorf("upstream stream error: %s", first.Text)
		}
		if me, ok := modelErrorOf(err); ok {
			writeModelError(w, me)
			return
		}
		s.writeForwardErr(w, err)
		return
	} else {
		pull.pending = &first
	}
	w.Header().Set("Content-Type", "text/event-Stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	enc := dialect.NewEncoder(clientDialect)
	if err := enc.EncodeStream(&flushWriter{w: w}, pull.next); err != nil {
		log.Error("encode Stream failed", "error", err.Error())
	}
	// Producer already closed the channel (pull saw EOF) and sent errCh
	// before closing, so this never blocks — unless the zero-events
	// branch above already drained it (errRead), in which case there is
	// nothing left to read and a second receive would block the handler
	// forever.
	if !errRead {
		if err := <-errCh; err != nil {
			log.Error("forward Stream failed after headers sent", "error", err.Error())
		}
	}
}

// eventPull adapts the producer channel to EncodeStream's next() shape,
// with a one-event pending slot for the header-peek event.
type eventPull struct {
	ch      <-chan ir.Event
	pending *ir.Event
	done    bool
}

func (p *eventPull) next() (ir.Event, bool) {
	if p.pending != nil {
		e := *p.pending
		p.pending = nil
		return e, true
	}
	if p.done {
		return ir.Event{}, false
	}
	e, ok := <-p.ch
	if !ok {
		p.done = true
		return ir.Event{}, false
	}
	return e, true
}

// flushWriter flushes after every EncodeStream write so frames reach the
// client incrementally (encoders write via io.Writer; without a
// per-write flush net/http would buffer until handler return).
type flushWriter struct{ w http.ResponseWriter }

func (f *flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	if fl, ok := f.w.(http.Flusher); ok {
		fl.Flush()
	}
	return n, err
}

func logDiags(log *slog.Logger, from, to dialect.Dialect, diags []ir.ConversionDiagnostic) {
	for _, d := range diags {
		log.Warn("conversion diagnostic", "code", d.Code, "path", d.Path,
			"severity", d.Severity, "from", string(from), "to", string(to), "message", d.Message)
	}
}

// writeForwardErr maps a pipeline error to the wire: *UpstreamError passes
// status + body verbatim; a missing-upstream error (empty Base) is 502;
// everything else (decode/encode/transport) is 502 with the message.
func (s *Server) writeForwardErr(w http.ResponseWriter, err error) {
	// 缺会话（{session-id} 模板无可渲染会话）：TS 在上游往返前打回
	// 400 invalid_request_error + missingSessionMessage 中文正文。
	var mse *pipeline.MissingSessionError
	if errors.As(err, &mse) {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", mse.Message)
		return
	}
	var ue *pipeline.UpstreamError
	if errors.As(err, &ue) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(ue.Status)
		_, _ = w.Write(ue.Body)
		return
	}
	if strings.Contains(err.Error(), "no upstream base configured") {
		writeErr(w, http.StatusBadGateway, "api_error", err.Error())
		return
	}
	s.logger().Error("forward failed", "error", err.Error())
	writeErr(w, http.StatusBadGateway, "api_error", err.Error())
}
