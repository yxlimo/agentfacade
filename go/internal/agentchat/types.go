package agentchat

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"

	"github.com/iodesystems/agentkit/files"
)

// ModelInfo is the preflight capability answer for one published model.
// Exists=false maps to 404 before SSE opens; SupportsTools=false maps to 400.
type ModelInfo struct {
	Exists        bool
	SupportsTools bool
}

// HeaderView is one MCP header template visible to the chat model.
type HeaderView struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// MCPServerView is the model-visible MCP server listing.
type MCPServerView struct {
	ID                 string       `json:"id"`
	PrimaryID          int64        `json:"primaryId"`
	Label              string       `json:"label"`
	URL                string       `json:"url"`
	Endpoint           string       `json:"endpoint,omitempty"`
	State              string       `json:"state,omitempty"`
	AuthMode           string       `json:"authMode,omitempty"`
	OAuthClientProfile string       `json:"oauthClientProfile,omitempty"`
	TimeoutMs          int64        `json:"timeoutMs,omitempty"`
	MaxResponseBytes   int64        `json:"maxResponseBytes,omitempty"`
	Enabled            bool         `json:"enabled"`
	Builtin            bool         `json:"builtin,omitempty"`
	Headers            []HeaderView `json:"headers,omitempty"`
	HeaderNames        []string     `json:"headerNames,omitempty"`
	PluginIDs          []string     `json:"pluginIds,omitempty"`
	CreatedAt          int64        `json:"createdAt,omitempty"`
	UpdatedAt          int64        `json:"updatedAt,omitempty"`
}

// PlatformView is the model-visible view of one model platform plus its model
// catalogue and derived state, returned by list_platforms.
type PlatformView struct {
	PrimaryID  int64    `json:"primaryId"`
	ID         string   `json:"id"`
	Label      string   `json:"label,omitempty"`
	Kind       string   `json:"kind,omitempty"`
	Enabled    bool     `json:"enabled"`
	State      string   `json:"state,omitempty"`
	Models     []string `json:"models,omitempty"`
	ModelCount int      `json:"modelCount"`
}

// UpstreamErrorGroupView is one grouped upstream error statistics row.
type UpstreamErrorGroupView struct {
	UpstreamID     string `json:"upstreamId"`
	Model          string `json:"model"`
	UpstreamStatus int32  `json:"upstreamStatus"`
	Message        string `json:"message"`
	Count          int64  `json:"count"`
	FirstTs        int64  `json:"firstTs"`
	LastTs         int64  `json:"lastTs"`
}

// UpstreamErrorListView is the bounded answer of list_upstream_errors.
type UpstreamErrorListView struct {
	Groups   []UpstreamErrorGroupView `json:"groups"`
	Total    int64                    `json:"total"`
	ByStatus map[int32]int64          `json:"byStatus,omitempty"`
}

// MCPServerSpec is the write input of the MCP management tools.
type MCPServerSpec struct {
	ID                 string
	NewID              string
	Label              string
	URL                string
	AuthMode           string
	OAuthClientProfile *string
	TimeoutMs          int64
	MaxResponseBytes   int64
	Enabled            *bool
	Headers            []HeaderView
	PluginIDs          []string
}

// MCPAccountView is the model-visible MCP account row: login state only.
type MCPAccountView struct {
	ID               string `json:"id"`
	Platform         string `json:"platform"`
	Alias            string `json:"alias,omitempty"`
	Enabled          bool   `json:"enabled"`
	CredentialKind   string `json:"credentialKind,omitempty"`
	CredentialStatus string `json:"credentialStatus,omitempty"`
	ExpiresAtMs      int64  `json:"expiresAtMs,omitempty"`
	Detail           string `json:"detail,omitempty"`
}

// LoginView is the model-visible login window. It carries the authorization
// URL for the user but never codes, PKCE values or tokens.
type LoginView struct {
	OK                    bool   `json:"ok"`
	Message               string `json:"message,omitempty"`
	LoginID               string `json:"loginId,omitempty"`
	UpstreamID            string `json:"upstreamId,omitempty"`
	AccountID             string `json:"accountId,omitempty"`
	Status                string `json:"status,omitempty"`
	Method                string `json:"method,omitempty"`
	AuthorizationURL      string `json:"authorizationUrl,omitempty"`
	UserCode              string `json:"userCode,omitempty"`
	ExpiresAtMs           int64  `json:"expiresAtMs,omitempty"`
	CredentialKind        string `json:"credentialKind,omitempty"`
	CredentialStatus      string `json:"credentialStatus,omitempty"`
	CredentialExpiresAtMs int64  `json:"credentialExpiresAtMs,omitempty"`
}

// Admin is the chat service's dependency-injected admin face.
type Admin interface {
	ModelInfo(ctx context.Context, model string) (ModelInfo, error)
	// ContextWindow reports the published model's context window in tokens;
	// 0 means "no window trait", which the compactor turns into its default
	ContextWindow(ctx context.Context, model string) (int, error)
	ListMcpServers(ctx context.Context) ([]MCPServerView, error)
	ListPlatforms(ctx context.Context, query string, limit int) ([]PlatformView, error)
	ListUpstreamErrors(ctx context.Context, query string, limit int, window string, status int32) (UpstreamErrorListView, error)
	AddMcpServer(ctx context.Context, spec MCPServerSpec) (MCPServerView, error)
	UpdateMcpServer(ctx context.Context, id string, spec MCPServerSpec) (MCPServerView, error)
	DeleteMcpServer(ctx context.Context, id string) error
	ListMcpAccounts(ctx context.Context, serverID string) ([]MCPAccountView, error)
	AddMcpAccount(ctx context.Context, serverID, alias string) (MCPAccountView, error)
	BeginLogin(ctx context.Context, upstreamID, accountID, origin string) (LoginView, error)
	GetLoginStatus(ctx context.Context, loginID string) (LoginView, error)
	CancelLogin(ctx context.Context, loginID string) (bool, string, error)
	UpdatePluginFromGit(ctx context.Context, pluginID string) (PluginUpdateResult, error)
	TestAccountInference(ctx context.Context, spec AccountInferenceSpec) (AccountInferenceResult, error)
}

// PluginUpdateResult is the plugin_update tool answer: what was pulled,
// which revision it replaced, and whether the running plugin reloaded.
type PluginUpdateResult struct {
	PluginID         string `json:"plugin_id"`
	Source           string `json:"source,omitempty"`
	Revision         string `json:"revision,omitempty"`
	PreviousRevision string `json:"previous_revision,omitempty"`
	Changed          bool   `json:"changed"`
	Reloaded         bool   `json:"reloaded"`
}

// AccountInferenceSpec is the account_test_inference input: platform and
// account pin the target, credentialId is optional, and no credential
// value ever crosses this boundary.
type AccountInferenceSpec struct {
	PlatformID   string
	AccountID    string
	CredentialID string
	Model        string
	Prompt       string
	Effort       string
}

// AccountInferenceResult mirrors the panel inference test's response
// fields so the chat tool returns the same answer the button shows.
type AccountInferenceResult struct {
	OK               bool    `json:"ok"`
	Message          string  `json:"message,omitempty"`
	Reply            string  `json:"reply,omitempty"`
	Model            string  `json:"model"`
	DurationMs       int64   `json:"durationMs"`
	PromptTokens     int64   `json:"promptTokens"`
	CompletionTokens int64   `json:"completionTokens"`
	TotalTokens      int64   `json:"totalTokens"`
	TokensPerSecond  float64 `json:"tokensPerSecond"`
	CheckedAt        int64   `json:"checkedAt"`
	CredentialID     string  `json:"credentialId,omitempty"`
}

// Store lists MCP servers bound to the gateway.
type Store interface {
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
}

// ModelStreamer forwards one chat-dialect request and emits normalized events.
type ModelStreamer interface {
	StreamChat(ctx context.Context, model string, body []byte, headers map[string][]string, sink func(ir.Event) error) error
}

// WebAccess is the native web_search/web_fetch face; availability gates
// whether the tools are registered in the run snapshot at all.
type WebAccess interface {
	SearchAvailable(ctx context.Context) bool
	FetchAvailable(ctx context.Context) bool
	Search(ctx context.Context, args json.RawMessage) (text string, isError bool)
	Fetch(ctx context.Context, args json.RawMessage) (text string, isError bool)
}

// PluginSnapshot is one plugin registry row visible to plugin_list.
type PluginSnapshot struct {
	ID     string `json:"id"`
	Label  string `json:"label,omitempty"`
	State  string `json:"state"`
	Path   string `json:"path,omitempty"`
	Error  string `json:"error,omitempty"`
	API    string `json:"api,omitempty"`
	Kind   string `json:"kind,omitempty"`
	Login  string `json:"login,omitempty"`
	Region string `json:"region,omitempty"`
	Source string `json:"source,omitempty"`
}

// PluginOps is the plugin registry face behind plugin_list/plugin_reload.
type PluginOps interface {
	List(ctx context.Context) ([]PluginSnapshot, error)
	Reload(ctx context.Context, id string) (PluginSnapshot, error)
}

// Service is the built-in agent chat backend: fixed tool snapshot, bounded
// agent loop, SSE output.
type Service struct {
	Models    ModelStreamer
	Store     Store
	Admin     Admin
	Plugins   PluginOps
	PluginDir string
	WebAccess WebAccess
	OutputDir string
	ChatDir   string
	// CacheKeep is the persistent kept-session face (task #28); nil disables
	// the cache-keep endpoints and scheduler instead of panicking.
	CacheKeep CacheKeepStore
	// ExternalSessions, when set, lists external harness session snapshots
	// in the cache-keep list and heartbeats them from their last request.
	ExternalSessions ExternalSessionStore
	// CacheKeepInterval overrides the heartbeat interval; zero resolves
	// FACADE_CHAT_CACHE_KEEP_INTERVAL_MS, then the 240s default.
	CacheKeepInterval time.Duration
	// CacheKeepHeartbeatTimeout caps one heartbeat attempt; zero resolves
	// FACADE_CHAT_CACHE_KEEP_HEARTBEAT_TIMEOUT_MS, then min(interval, 60s)
	// floored at 10s, so a hung upstream cannot hold the single-flight slot
	// forever. A positive value is honored as-is (tests inject small ones).
	CacheKeepHeartbeatTimeout time.Duration
	ToolTimeout               time.Duration
	// sessionLocks serializes transcript file mutations per session id
	// because a rename appends to the file it read while a save rewrites
	// the whole file from its own prior read, so interleaving the two
	// loses whichever landed first
	sessionLocksMu sync.Mutex
	sessionLocks   map[string]*sync.Mutex
	// selfMCPSessions is the legacy-era session table of the built-in
	// /mcp/agentfacade entry; it lives here so every handler built from this
	// Service shares one table
	selfMCPSessionsMu sync.Mutex
	selfMCPSessions   map[string]time.Time
	// pluginToolsets caches one agentkit/files toolset per plugin id, so
	// the read-before-write tracking of a plugin survives across chat runs
	// and create_plugin can lock the toolset of the directory it created
	pluginToolsetsMu sync.Mutex
	pluginToolsets   map[string]*files.Toolset
	ExecutionMode    string
	Logger           logger

	ScrubCredential  func(text string, values []string) string
	CredentialValues func(ctx context.Context) []string
	RequireAPIKey    func(ctx context.Context) bool
	GatewayAPIKeyOf  func(ctx context.Context) string
	MCPBaseURL       func(r *http.Request) string
	HTTPClient       *http.Client
}

// logger is the minimal slog face used here; *slog.Logger satisfies it.
type logger interface {
	Info(msg string, args ...any)
	Warn(msg string, args ...any)
	Error(msg string, args ...any)
}

// ChatMessage is one request turn; content parts are typed.
type ChatMessage struct {
	Role    string     `json:"role"`
	Content []ChatPart `json:"content"`
}

// ChatPart covers text, reasoning, tool-call (with optional replayed result)
// and tool-result parts.
type ChatPart struct {
	Type       string          `json:"type"`
	Text       string          `json:"text,omitempty"`
	ToolCallID string          `json:"toolCallId,omitempty"`
	ToolName   string          `json:"toolName,omitempty"`
	Args       json.RawMessage `json:"args,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	IsError    bool            `json:"isError,omitempty"`
}

// ChatRequest is the POST /admin/chat/stream JSON body.
type ChatRequest struct {
	SessionID     string        `json:"sessionId,omitempty"`
	Model         string        `json:"model"`
	Messages      []ChatMessage `json:"messages"`
	MaxSteps      int           `json:"maxSteps"`
	ExecutionMode string        `json:"executionMode"`
	// Effort is the optional reasoning level (none | low | medium | high |
	// xhigh | max); empty leaves the model's own default untouched
	Effort string `json:"effort,omitempty"`
}

const (
	defaultMaxSteps         = 8
	maxStepsCap             = 32
	defaultTimeout          = 60 * time.Second
	legacyMCPSessionVersion = "2025-06-18"
	modernMCPVersion        = "2026-07-28"
)
