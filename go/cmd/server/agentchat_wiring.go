package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/agentchat"
	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

type agentChatAdminService interface {
	AgentModelInfo(ctx context.Context, model string) (bool, bool, error)
	AgentModelContextWindow(ctx context.Context, model string) (int, error)
	AgentListMcpServers(ctx context.Context) ([]admin.AgentMCPServerView, error)
	AgentListPlatforms(ctx context.Context, query string, limit int) ([]admin.AgentPlatformView, error)
	AgentListUpstreamErrors(ctx context.Context, query string, limit int, window string, status int32) (admin.AgentUpstreamErrorListView, error)
	AgentAddMcpServer(ctx context.Context, spec admin.AgentMCPServerSpec) (admin.AgentMCPServerView, error)
	AgentUpdateMcpServer(ctx context.Context, id string, spec admin.AgentMCPServerSpec) (admin.AgentMCPServerView, error)
	AgentDeleteMcpServer(ctx context.Context, id string) error
	AgentListMcpAccounts(ctx context.Context, serverID string) ([]admin.AgentMCPAccountView, error)
	AgentAddMcpAccount(ctx context.Context, serverID, alias string) (admin.AgentMCPAccountView, error)
	AgentBeginLogin(ctx context.Context, upstreamID, accountID, origin string) (admin.AgentLoginView, error)
	AgentGetLoginStatus(ctx context.Context, loginID string) (admin.AgentLoginView, error)
	AgentCancelLogin(ctx context.Context, loginID string) (bool, string, error)
	AgentUpdatePluginFromGit(ctx context.Context, pluginID string) (admin.AgentPluginUpdateResult, error)
	AgentTestAccountInference(ctx context.Context, in admin.AgentAccountInferenceRequest) (admin.AgentAccountInferenceResult, error)
}

type agentChatAdminAdapter struct {
	svc agentChatAdminService
}

func headerViewsFromAdmin(in []admin.AgentHeaderView) []agentchat.HeaderView {
	out := make([]agentchat.HeaderView, 0, len(in))
	for _, h := range in {
		out = append(out, agentchat.HeaderView{Name: h.Name, Value: h.Value})
	}
	return out
}

func headerViewsToAdmin(in []agentchat.HeaderView) []admin.AgentHeaderView {
	out := make([]admin.AgentHeaderView, 0, len(in))
	for _, h := range in {
		out = append(out, admin.AgentHeaderView{Name: h.Name, Value: h.Value})
	}
	return out
}

func agentMCPServerViewFromAdmin(v admin.AgentMCPServerView) agentchat.MCPServerView {
	return agentchat.MCPServerView{
		ID:                 v.ID,
		PrimaryID:          v.PrimaryID,
		Label:              v.Label,
		URL:                v.URL,
		Endpoint:           v.Endpoint,
		State:              v.State,
		AuthMode:           v.AuthMode,
		OAuthClientProfile: v.OAuthClientProfile,
		TimeoutMs:          v.TimeoutMs,
		MaxResponseBytes:   v.MaxResponseBytes,
		Enabled:            v.Enabled,
		Builtin:            v.Builtin,
		Headers:            headerViewsFromAdmin(v.Headers),
		HeaderNames:        append([]string(nil), v.HeaderNames...),
		PluginIDs:          append([]string(nil), v.PluginIDs...),
		CreatedAt:          v.CreatedAt,
		UpdatedAt:          v.UpdatedAt,
	}
}

func agentMCPServerSpecToAdmin(spec agentchat.MCPServerSpec) admin.AgentMCPServerSpec {
	return admin.AgentMCPServerSpec{
		ID:                 spec.ID,
		NewID:              spec.NewID,
		Label:              spec.Label,
		URL:                spec.URL,
		AuthMode:           spec.AuthMode,
		OAuthClientProfile: spec.OAuthClientProfile,
		TimeoutMs:          spec.TimeoutMs,
		MaxResponseBytes:   spec.MaxResponseBytes,
		Enabled:            spec.Enabled,
		Headers:            headerViewsToAdmin(spec.Headers),
		PluginIDs:          spec.PluginIDs,
	}
}

func (a agentChatAdminAdapter) ModelInfo(ctx context.Context, model string) (agentchat.ModelInfo, error) {
	exists, supportsTools, err := a.svc.AgentModelInfo(ctx, model)
	if err != nil {
		return agentchat.ModelInfo{}, err
	}
	return agentchat.ModelInfo{Exists: exists, SupportsTools: supportsTools}, nil
}

func (a agentChatAdminAdapter) ContextWindow(ctx context.Context, model string) (int, error) {
	return a.svc.AgentModelContextWindow(ctx, model)
}

func (a agentChatAdminAdapter) ListMcpServers(ctx context.Context) ([]agentchat.MCPServerView, error) {
	rows, err := a.svc.AgentListMcpServers(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]agentchat.MCPServerView, 0, len(rows))
	for _, row := range rows {
		out = append(out, agentMCPServerViewFromAdmin(row))
	}
	return out, nil
}

func (a agentChatAdminAdapter) ListPlatforms(ctx context.Context, query string, limit int) ([]agentchat.PlatformView, error) {
	rows, err := a.svc.AgentListPlatforms(ctx, query, limit)
	if err != nil {
		return nil, err
	}
	out := make([]agentchat.PlatformView, 0, len(rows))
	for _, row := range rows {
		out = append(out, agentchat.PlatformView{
			PrimaryID:  row.PrimaryID,
			ID:         row.ID,
			Label:      row.Label,
			Kind:       row.Kind,
			Enabled:    row.Enabled,
			State:      row.State,
			Models:     append([]string(nil), row.Models...),
			ModelCount: row.ModelCount,
		})
	}
	return out, nil
}

func (a agentChatAdminAdapter) ListUpstreamErrors(ctx context.Context, query string, limit int, window string, status int32) (agentchat.UpstreamErrorListView, error) {
	res, err := a.svc.AgentListUpstreamErrors(ctx, query, limit, window, status)
	if err != nil {
		return agentchat.UpstreamErrorListView{}, err
	}
	out := agentchat.UpstreamErrorListView{
		Groups:   make([]agentchat.UpstreamErrorGroupView, 0, len(res.Groups)),
		Total:    res.Total,
		ByStatus: make(map[int32]int64, len(res.ByStatus)),
	}
	for _, g := range res.Groups {
		out.Groups = append(out.Groups, agentchat.UpstreamErrorGroupView{
			UpstreamID:     g.UpstreamID,
			Model:          g.Model,
			UpstreamStatus: g.UpstreamStatus,
			Message:        g.Message,
			Count:          g.Count,
			FirstTs:        g.FirstTs,
			LastTs:         g.LastTs,
		})
	}
	for status, count := range res.ByStatus {
		out.ByStatus[status] = count
	}
	return out, nil
}

func (a agentChatAdminAdapter) AddMcpServer(ctx context.Context, spec agentchat.MCPServerSpec) (agentchat.MCPServerView, error) {
	view, err := a.svc.AgentAddMcpServer(ctx, agentMCPServerSpecToAdmin(spec))
	if err != nil {
		return agentchat.MCPServerView{}, err
	}
	return agentMCPServerViewFromAdmin(view), nil
}

func (a agentChatAdminAdapter) UpdateMcpServer(ctx context.Context, id string, spec agentchat.MCPServerSpec) (agentchat.MCPServerView, error) {
	view, err := a.svc.AgentUpdateMcpServer(ctx, id, agentMCPServerSpecToAdmin(spec))
	if err != nil {
		return agentchat.MCPServerView{}, err
	}
	return agentMCPServerViewFromAdmin(view), nil
}

func (a agentChatAdminAdapter) DeleteMcpServer(ctx context.Context, id string) error {
	return a.svc.AgentDeleteMcpServer(ctx, id)
}

func agentMCPAccountViewFromAdmin(v admin.AgentMCPAccountView) agentchat.MCPAccountView {
	return agentchat.MCPAccountView{
		ID: v.ID, Platform: v.Platform, Alias: v.Alias, Enabled: v.Enabled,
		CredentialKind: v.CredentialKind, CredentialStatus: v.CredentialStatus,
		ExpiresAtMs: v.ExpiresAtMs, Detail: v.Detail,
	}
}

func agentLoginViewFromAdmin(v admin.AgentLoginView) agentchat.LoginView {
	return agentchat.LoginView{
		OK: v.OK, Message: v.Message, LoginID: v.LoginID, UpstreamID: v.UpstreamID,
		AccountID: v.AccountID, Status: v.Status, Method: v.Method,
		AuthorizationURL: v.AuthorizationURL, UserCode: v.UserCode, ExpiresAtMs: v.ExpiresAtMs,
		CredentialKind: v.CredentialKind, CredentialStatus: v.CredentialStatus,
		CredentialExpiresAtMs: v.CredentialExpiresAtMs,
	}
}

func (a agentChatAdminAdapter) ListMcpAccounts(ctx context.Context, serverID string) ([]agentchat.MCPAccountView, error) {
	rows, err := a.svc.AgentListMcpAccounts(ctx, serverID)
	if err != nil {
		return nil, err
	}
	out := make([]agentchat.MCPAccountView, 0, len(rows))
	for _, row := range rows {
		out = append(out, agentMCPAccountViewFromAdmin(row))
	}
	return out, nil
}

func (a agentChatAdminAdapter) AddMcpAccount(ctx context.Context, serverID, alias string) (agentchat.MCPAccountView, error) {
	view, err := a.svc.AgentAddMcpAccount(ctx, serverID, alias)
	if err != nil {
		return agentchat.MCPAccountView{}, err
	}
	return agentMCPAccountViewFromAdmin(view), nil
}

func (a agentChatAdminAdapter) BeginLogin(ctx context.Context, upstreamID, accountID, origin string) (agentchat.LoginView, error) {
	view, err := a.svc.AgentBeginLogin(ctx, upstreamID, accountID, origin)
	if err != nil {
		return agentchat.LoginView{}, err
	}
	return agentLoginViewFromAdmin(view), nil
}

func (a agentChatAdminAdapter) GetLoginStatus(ctx context.Context, loginID string) (agentchat.LoginView, error) {
	view, err := a.svc.AgentGetLoginStatus(ctx, loginID)
	if err != nil {
		return agentchat.LoginView{}, err
	}
	return agentLoginViewFromAdmin(view), nil
}

func (a agentChatAdminAdapter) CancelLogin(ctx context.Context, loginID string) (bool, string, error) {
	return a.svc.AgentCancelLogin(ctx, loginID)
}

func (a agentChatAdminAdapter) UpdatePluginFromGit(ctx context.Context, pluginID string) (agentchat.PluginUpdateResult, error) {
	res, err := a.svc.AgentUpdatePluginFromGit(ctx, pluginID)
	return agentchat.PluginUpdateResult{
		PluginID:         res.PluginID,
		Source:           res.Source,
		Revision:         res.Revision,
		PreviousRevision: res.PreviousRevision,
		Changed:          res.Changed,
		Reloaded:         res.Reloaded,
	}, err
}

func (a agentChatAdminAdapter) TestAccountInference(ctx context.Context, spec agentchat.AccountInferenceSpec) (agentchat.AccountInferenceResult, error) {
	res, err := a.svc.AgentTestAccountInference(ctx, admin.AgentAccountInferenceRequest{
		PlatformID:   spec.PlatformID,
		AccountID:    spec.AccountID,
		CredentialID: spec.CredentialID,
		Model:        spec.Model,
		Prompt:       spec.Prompt,
		Effort:       spec.Effort,
	})
	return agentchat.AccountInferenceResult{
		OK:               res.OK,
		Message:          res.Message,
		Reply:            res.Reply,
		Model:            res.Model,
		DurationMs:       res.DurationMs,
		PromptTokens:     res.PromptTokens,
		CompletionTokens: res.CompletionTokens,
		TotalTokens:      res.TotalTokens,
		TokensPerSecond:  res.TokensPerSecond,
		CheckedAt:        res.CheckedAt,
		CredentialID:     res.CredentialID,
	}, err
}

type agentChatWebAdapter struct {
	svc *webaccess.Service
}

func (w agentChatWebAdapter) SearchAvailable(ctx context.Context) bool {
	return w.svc != nil && w.svc.SearchAvailable(ctx)
}

func (w agentChatWebAdapter) FetchAvailable(ctx context.Context) bool {
	return w.svc != nil && w.svc.FetchAvailable(ctx)
}

func contentText(parts []webaccess.Content) string {
	if len(parts) == 0 {
		return ""
	}
	texts := make([]string, 0, len(parts))
	for _, c := range parts {
		if c.Text != "" {
			texts = append(texts, c.Text)
		}
	}
	return strings.Join(texts, "\n")
}

func (w agentChatWebAdapter) Search(ctx context.Context, args json.RawMessage) (string, bool) {
	if w.svc == nil {
		return "web_search is not available: no search provider is configured", true
	}
	res := w.svc.SearchTool(ctx, args)
	text := contentText(res.Content)
	if text == "" && res.Error != "" {
		text = res.Error
	}
	if text == "" && res.StructuredContent != nil {
		if encoded, err := json.Marshal(res.StructuredContent); err == nil {
			text = string(encoded)
		}
	}
	isErr := res.IsError || (text == "" && res.Error != "")
	return text, isErr
}

func (w agentChatWebAdapter) Fetch(ctx context.Context, args json.RawMessage) (string, bool) {
	if w.svc == nil {
		return "web_fetch is not available", true
	}
	res := w.svc.FetchTool(ctx, args)
	text := contentText(res.Content)
	if text == "" && res.Error != "" {
		text = res.Error
	}
	if text == "" && res.StructuredContent != nil {
		if encoded, err := json.Marshal(res.StructuredContent); err == nil {
			text = string(encoded)
		}
	}
	isErr := res.IsError || (text == "" && res.Error != "")
	return text, isErr
}

// agentChatModelStreamer streams a chat-dialect request through the normal
// routing/pipeline path. Failover is only allowed before the first event is
// sent; once bytes reached the SSE writer a retry would duplicate output.
type agentChatModelStreamer struct {
	pipe     *pipeline.Pipe
	catalog  *pipeline.Catalog
	selector routing.Selector
	upstream pipeline.Upstream
}

// ensureChatSessionHeader gives panel chat requests a stable synthetic session
// id when the caller did not send one. Platform header templates such as
// x-opencode-session: {session-id} require a session id, and the same id must
// stay on later tool-loop steps so session affinity does not jump.
func ensureChatSessionHeader(catalog *pipeline.Catalog, ctx context.Context, headers map[string][]string, body []byte) {
	if catalog == nil || headers == nil {
		return
	}
	if _, ok := catalog.SessionKeyOf(ctx, headers, body); ok {
		return
	}
	var buf [16]byte
	var id string
	if _, err := rand.Read(buf[:]); err == nil {
		id = "chat-" + hex.EncodeToString(buf[:])
	} else {
		id = fmt.Sprintf("chat-%d", time.Now().UnixNano())
	}
	headers["agentfacade-session-id"] = []string{id}
}

func (m *agentChatModelStreamer) StreamChat(
	ctx context.Context,
	model string,
	body []byte,
	headers map[string][]string,
	sink func(ir.Event) error,
) error {
	if m.pipe == nil || m.catalog == nil {
		return errors.New("chat model routing is not configured")
	}
	ensureChatSessionHeader(m.catalog, ctx, headers, body)
	resolved, err := m.catalog.Resolve(ctx, model)
	if err != nil {
		return err
	}
	sel := m.selector
	if sel.Order == "" {
		sel = pipeline.DefaultRoutingSelector()
	}
	switch resolved.Strategy {
	case "single":
		sel = routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}
	case "fallback":
		sel = pipeline.DefaultRoutingSelector()
	case "balance":
		key, ok := m.catalog.SessionKeyOf(ctx, headers, body)
		if !ok {
			return errors.New("model " + model + " requires a session id")
		}
		sel = routing.Selector{Order: routing.OrderBalance, Affinity: routing.AffinitySessionKey(key), Degrade: routing.RootDegradeAll}
	default:
		if resolved.Strategy != "" {
			return errors.New("unknown selection strategy: " + resolved.Strategy)
		}
	}
	var sent atomic.Bool
	guarded := func(ev ir.Event) error {
		sent.Store(true)
		if sink == nil {
			return nil
		}
		return sink(ev)
	}
	attempt := func(at pipeline.Target) error {
		sinkFor := func(ev ir.Event) error {
			return guarded(pipeline.LabelEvent(ev, at.Label))
		}
		runCtx := pipeline.WithTarget(ctx, at)
		if at.UsePlugin(m.pipe.Host) {
			_, _, ferr := m.pipe.ForwardStreamViaPlugin(runCtx, dialect.DialectChat, body, at.PluginID, at.AccountRef, sinkFor)
			return ferr
		}
		up := at.Upstream(m.upstream)
		up.Forwarded = headers
		_, _, ferr := m.pipe.ForwardStream(runCtx, dialect.DialectChat, body, up, sinkFor)
		return ferr
	}
	classify := func(err error) error {
		if err == nil {
			return nil
		}
		if sent.Load() {
			// Non-degradable tag after partial streaming.
			return routing.Fail(routing.FailureClientGone, err)
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		return pipeline.TagFailure(err)
	}
	_, err = routing.Select(resolved.Candidates, sel, func(cd routing.Candidate) (struct{}, error) {
		t, ok := cd.Payload.(pipeline.Target)
		if !ok {
			return struct{}{}, fmt.Errorf("routing candidate has no target payload")
		}
		if t.Unavailable != nil {
			return struct{}{}, classify(t.Unavailable)
		}
		var aerr error
		if len(t.Accounts) == 0 {
			aerr = attempt(t)
		} else {
			aerr = pipeline.SelectPlatformAccounts(ctx, m.catalog, t, attempt)
		}
		return struct{}{}, classify(aerr)
	})
	return err
}

func agentChatOutputDir() string {
	return strings.TrimSpace(os.Getenv("FACADE_CHAT_OUTPUT_DIR"))
}

// agentChatMCPBaseURL pins the address the chat MCP client calls back into.
// The base must never be derived from the request: a forged Host header would
// otherwise point the callback - and the gateway API key it carries - at any
// host the caller names. FACADE_CHAT_MCP_BASE_URL exists for a listener that is
// not reachable over loopback; anything that is not an http(s) URL is ignored
func agentChatMCPBaseURL(port int) func(*http.Request) string {
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	if override := strings.TrimSpace(os.Getenv("FACADE_CHAT_MCP_BASE_URL")); override != "" {
		if parsed, err := url.Parse(override); err == nil && parsed.Host != "" &&
			(parsed.Scheme == "http" || parsed.Scheme == "https") {
			base = strings.TrimRight(override, "/")
		}
	}
	return func(*http.Request) string { return base }
}

func agentChatToolTimeout() time.Duration {
	if n := envInt("FACADE_CHAT_TOOL_TIMEOUT_MS", 0); n > 0 {
		return time.Duration(n) * time.Millisecond
	}
	return 60 * time.Second
}

func agentChatExecutionMode() string {
	return strings.TrimSpace(os.Getenv("FACADE_CHAT_TOOL_EXECUTION"))
}

func agentChatPluginDir(dataDir string) string {
	dirs := pluginsDirs(dataDir)
	if len(dirs) > 0 {
		if abs, err := filepath.Abs(dirs[0]); err == nil {
			return abs
		}
		return dirs[0]
	}
	return filepath.Join(dataDir, "plugins")
}

func newAgentChatService(
	svc agentChatAdminService,
	st *store.Store,
	host *pluginrt.Host,
	webTools *webaccess.Service,
	catalog *pipeline.Catalog,
	pipe *pipeline.Pipe,
	selector routing.Selector,
	frontUpstream pipeline.Upstream,
	dataDir string,
	port int,
	internalToken string,
	log *slog.Logger,
) *agentchat.Service {
	var storeFace agentchat.Store
	var cacheKeepFace agentchat.CacheKeepStore
	var externalFace agentchat.ExternalSessionStore
	var secretLister admin.AgentSecretLister
	if st != nil {
		storeFace = st
		cacheKeepFace = st
		externalFace = st
		secretLister = st
	}
	requireKey := func(ctx context.Context) bool {
		return requireAPIKeyOf(st)
	}
	service := &agentchat.Service{
		Models: &agentChatModelStreamer{
			pipe:     pipe,
			catalog:  catalog,
			selector: selector,
			upstream: frontUpstream,
		},
		Store:            storeFace,
		Admin:            agentChatAdminAdapter{svc: svc},
		PluginDir:        agentChatPluginDir(dataDir),
		WebAccess:        agentChatWebAdapter{svc: webTools},
		OutputDir:        agentChatOutputDir(),
		ChatDir:          filepath.Join(dataDir, "chats"),
		CacheKeep:        cacheKeepFace,
		ExternalSessions: externalFace,
		ToolTimeout:      agentChatToolTimeout(),
		ExecutionMode:    agentChatExecutionMode(),
		Logger:           log,
		ScrubCredential: func(text string, values []string) string {
			return admin.AgentScrubCredentialText(text, values)
		},
		RequireAPIKey: requireKey,
		GatewayAPIKeyOf: func(ctx context.Context) string {
			// The gateway key exists only as a one-way hash since the
			// secrets encryption migration, so no plaintext is available
			// for the internal MCP client to present. The client instead
			// presents the process-only internal token, which the HTTP
			// layer accepts on the /mcp routes only.
			return internalToken
		},
		// The MCP callback target is fixed here, never taken from the request
		MCPBaseURL: agentChatMCPBaseURL(port),
	}
	// The internal token is a live credential for the MCP routes, so it
	// joins the scrub values even though it is never persisted; gateway
	// keys contribute no scrub values any more because only their hashes
	// are stored and a hash in a log line is not a leak of the credential
	// a caller presented
	service.CredentialValues = func(ctx context.Context) []string {
		return admin.AgentCredentialValues(ctx, secretLister, []string{internalToken})
	}
	if host != nil {
		ops := agentchat.HostPluginOps{Host: host}
		if st != nil {
			ops.PluginSource = func(ctx context.Context, pluginID string) string {
				row, found, err := st.GetPluginRow(ctx, pluginID)
				if err != nil || !found {
					return ""
				}
				return row.Source
			}
		}
		service.Plugins = ops
	}
	return service
}

// Ensure the adapter interfaces stay satisfied at compile time.
var _ agentchat.Admin = agentChatAdminAdapter{}
var _ agentchat.ModelStreamer = (*agentChatModelStreamer)(nil)
var _ agentchat.WebAccess = agentChatWebAdapter{}
var _ http.Handler = (*agentchat.Service)(nil)
