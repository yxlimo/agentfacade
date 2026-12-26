// Package pluginrt is the in-process JavaScript plugin host (plan §3-§4):
// it scans plugin directories, compiles each plugin with moejs, reads its
// exported manifest, and dispatches non-streaming hooks (health, quota,
// credential, login, models, jobs, ...) into per-plugin runtime pools.
//
// Build constraint: build the final binary with `-tags purego`. moejs uses
// a SIMD fast path (moego) on amd64/arm64; the purego tag selects the pure
// Go path and must stay locked in the build (plan §4: the moego SIMD crash
// SIGILL on rc.50). This package does not set the tag itself — the build
// side owns it.
//
// Runtime discipline (magpie): runtimes install no process/require/Bun/Deno/
// navigator globals. The `host` global carries the store/config/log/crypto
// primitives plus the OAuth surface (see hostapi.go); the web globals
// (fetch, URL, Request/Response, streams, AbortController) come from the
// moejs webapi package running on an event loop, with fetch routed through
// the host's controlled transport under the current call's context. There
// is no host.http.fetch wrapper anymore: plugins speak standard
// fetch/Response. host.sleep(ms) is the single wait primitive besides the
// event loop's timers: it rejects invalid arguments and waits no longer
// than the current hook call's remaining time limit (context
// cancellation/deadline rejects). Intrinsics stay moejs's shared
// deeply-frozen copies (Options.MemLimit is the only isolation knob;
// MutableIntrinsics is never set). Trusted-plugin boundary only (plan D4):
// this stops accidents (infinite loops, runaway allocation), it is not a
// security sandbox.
//
// Every Call runs under a deadline: context.AfterFunc interrupts the
// moejs runtime (rt.Interrupt(context.Cause)) so a hook that loops forever
// returns context.DeadlineExceeded in bounded time. A runtime that was
// interrupted (or hit the memory limit, or panicked) is discarded, never
// returned to the pool; later calls compile a fresh runtime and succeed.
//
// Whole-request hooks are exposed through CallHandle (handle.go): the
// plugin exports handle(ctx, call) and returns a standard Response whose
// body the host pumps out pull-style (object, event-object stream, or raw
// byte stream) for the pipeline to decode by call.dialect.
package pluginrt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/MoeForge/moejs"
	"github.com/MoeForge/moejs/eventloop"
	"github.com/MoeForge/moejs/webapi"
)

// Manifest is a plugin's exported `manifest` object (plan §3). It is the
// registration surface: kind/login choices and the http.fetch allowlist.
type Manifest struct {
	ID  string `json:"id"`
	API string `json:"api"`
	// Label is the plugin-level panel name shared across every platform row
	// this plugin backs. It wins over Quota.Label when present.
	Label string `json:"label,omitempty"`
	// Version is the plugin's own release tag (manifest `version` key).
	Version string `json:"version,omitempty"`
	// Platforms is the platform registration surface: one entry per
	// platform kind this plugin can back. A plugin without entries
	// registers no platform at all (quota-only and search-only plugins
	// live entirely on their other surfaces).
	Platforms []PlatformEntry `json:"platforms,omitempty"`
	// Mcps is the MCP transform registration surface, one entry per
	// transform id. Entry ids are globally unique across loaded plugins.
	Mcps []McpEntry `json:"mcps,omitempty"`
	// WebProviders is the web-search registration surface, one entry per
	// provider id. Entry ids are globally unique across loaded plugins.
	WebProviders []WebSearchManifest `json:"webProviders,omitempty"`
	ConfigGroups []json.RawMessage   `json:"configGroups,omitempty"`
	// Quota is the quota-plugin registration surface (plan §3): present
	// only on open-platform quota plugins. Additive to the §5.1 shape.
	Quota *QuotaManifest `json:"quota,omitempty"`
	// ConfigFields declares the plugin-owned panel configuration items.
	// A field marked Secret is write-only for the plugin: host.config.get
	// never returns its value and host.http.fetch injects it via Auth.
	ConfigFields []ConfigFieldManifest `json:"configFields,omitempty"`
	// Auth declares how the host injects secret config values into outbound
	// host.http.fetch requests, in declaration order.
	Auth []AuthRuleManifest `json:"auth,omitempty"`
	// Actions declares the plugin's custom actions (manifest `actions`):
	// present exactly when the module exports an `actions` object, and the
	// two sides must name the same members one-to-one. The host refuses an
	// action export without a declaration (or the reverse) so the panel
	// never lists an action it cannot invoke, nor invokes one it cannot
	// list. Panel calls go through the generic InvokePluginAction RPC.
	Actions []ActionManifest `json:"actions,omitempty"`
}

// QuotaManifest is Manifest.Quota: how the host matches a platform row to
// this plugin's probe hook and which fields the panel shows.
type QuotaManifest struct {
	ID       string            `json:"id"`
	BaseURLs []string          `json:"baseUrls"`
	Label    string            `json:"label"`
	Fields   []json.RawMessage `json:"fields,omitempty"`
	// InferWith optionally names the inference credential form for rows
	// this quota plugin attaches to; quota-only plugins declare no
	// platform entries to carry it.
	InferWith string `json:"inferWith,omitempty"`
	// AllowedHosts carries the fetch allowlist for quota-only plugins,
	// which declare no platform entries of their own.
	AllowedHosts []string `json:"allowedHosts,omitempty"`
}

// PlatformEntry is one manifest platform registration: a globally unique
// kind plus everything a platform row defaults from. The host never
// interprets a region off it because entries carry none.
type PlatformEntry struct {
	Kind string `json:"kind"`
	// Dialect is the wire dialect this platform entry speaks (responses,
	// chat, anthropic, gemini; "messages" normalizes to anthropic). It is
	// the default plugin dialect for rows backed by this entry when the
	// platform carries no bases/default protocol of its own.
	Dialect        string   `json:"dialect,omitempty"`
	Login          string   `json:"login,omitempty"`
	InferWith      string   `json:"inferWith,omitempty"`
	Policies       []string `json:"policies,omitempty"`
	DefaultBaseURL string   `json:"defaultBaseUrl,omitempty"`
	AllowedHosts   []string `json:"allowedHosts,omitempty"`
	// ModelRefreshIntervalMs overrides the host's automatic catalogue TTL
	// for platform rows backed by this entry; 0 or absent keeps the default
	ModelRefreshIntervalMs int64 `json:"modelRefreshIntervalMs,omitempty"`
	// ManualModelRefreshDisabled tells the host to reject manual model
	// catalogue refreshes for platform rows backed by this entry
	ManualModelRefreshDisabled bool `json:"manualModelRefreshDisabled,omitempty"`
}

// McpEntry is one MCP transform registration. ID is globally unique
// across loaded plugins.
type McpEntry struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	AllowedHosts []string `json:"allowedHosts,omitempty"`
}

// WebSearchManifest is one web-search provider registration from
// manifest.webProviders: the identity the unified directory registers.
// ID is the provider id callers configure in
// WEB_TOOLS_SEARCH_PROVIDERS; Label is the panel text; AllowedHosts is
// the fetch allowlist the secret-injection surface requires.
type WebSearchManifest struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	AllowedHosts []string `json:"allowedHosts,omitempty"`
}

// ConfigFieldManifest is one declared panel configuration item. Secret
// fields exist only in host storage: the panel shows them write-only and
// host.config.get answers null for their keys.
type ConfigFieldManifest struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Type        string `json:"type,omitempty"`
	Secret      bool   `json:"secret,omitempty"`
	Fallback    string `json:"fallback,omitempty"`
	Description string `json:"description,omitempty"`
	Unit        string `json:"unit,omitempty"`
}

// AuthRuleManifest binds one secret config field to one outbound request
// location. In is header, query or body; Name is the target header name,
// query parameter or JSON object field; Prefix is prepended host-side.
type AuthRuleManifest struct {
	Field  string `json:"field"`
	In     string `json:"in"`
	Name   string `json:"name"`
	Prefix string `json:"prefix,omitempty"`
}

// ActionManifest is one declared custom action: an id the panel may invoke
// through InvokePluginAction plus the label the panel shows for it. The id
// is one segment of the dotted hook path ("actions."+id), so it carries no
// dot and stays within a conservative identifier shape.
type ActionManifest struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
}

// PlatformEntryForKind looks one registration entry up by kind word
// (case-insensitive, trimmed: kind words are stored lowercased at load).
func (m Manifest) PlatformEntryForKind(kind string) (PlatformEntry, bool) {
	want := strings.ToLower(strings.TrimSpace(kind))
	if want == "" {
		return PlatformEntry{}, false
	}
	for _, e := range m.Platforms {
		if strings.ToLower(strings.TrimSpace(e.Kind)) == want {
			return e, true
		}
	}
	return PlatformEntry{}, false
}

// Kinds lists the registered platform kind words in declaration order.
func (m Manifest) Kinds() []string {
	out := make([]string, 0, len(m.Platforms))
	for _, e := range m.Platforms {
		if k := strings.ToLower(strings.TrimSpace(e.Kind)); k != "" {
			out = append(out, k)
		}
	}
	return out
}

// FirstKind is the first registered platform kind, or "" when the plugin
// registers no platform.
func (m Manifest) FirstKind() string {
	ks := m.Kinds()
	if len(ks) == 0 {
		return ""
	}
	return ks[0]
}

// DisplayLabel is the panel-facing plugin name: the top-level manifest
// label, else the quota surface label, else empty (callers fall back to the
// plugin id). Platform entries carry no label of their own.
func (m Manifest) DisplayLabel() string {
	if label := strings.TrimSpace(m.Label); label != "" {
		return label
	}
	if m.Quota != nil {
		return strings.TrimSpace(m.Quota.Label)
	}
	return ""
}

// LoginForKind resolves the login method word for one platform kind; an
// empty kind falls back to the first entry that declares one.
func (m Manifest) LoginForKind(kind string) string {
	if e, ok := m.PlatformEntryForKind(kind); ok {
		return strings.TrimSpace(e.Login)
	}
	for _, e := range m.Platforms {
		if login := strings.TrimSpace(e.Login); login != "" {
			return login
		}
	}
	return ""
}

// InferWithForKind resolves the inference credential form for one
// platform kind, falling back to the quota surface and then to any
// entry that declares one.
func (m Manifest) InferWithForKind(kind string) string {
	if e, ok := m.PlatformEntryForKind(kind); ok && strings.TrimSpace(e.InferWith) != "" {
		return strings.TrimSpace(e.InferWith)
	}
	if m.Quota != nil && strings.TrimSpace(m.Quota.InferWith) != "" {
		return strings.TrimSpace(m.Quota.InferWith)
	}
	for _, e := range m.Platforms {
		if v := strings.TrimSpace(e.InferWith); v != "" {
			return v
		}
	}
	return ""
}

// DialectForKind resolves the declared dialect word for one platform
// kind from its manifest entry; an empty kind or an entry without a
// dialect reads "". The word is normalized at load time (lowercase,
// "messages" folded to "anthropic").
func (m Manifest) DialectForKind(kind string) string {
	if e, ok := m.PlatformEntryForKind(kind); ok {
		return strings.TrimSpace(e.Dialect)
	}
	return ""
}

// AllowedHostList is the manifest-wide fetch allowlist: the union of
// every registration entry's hosts plus the quota surface hosts. A call
// bound to one platform narrows this to that entry's hosts instead (see
// PlatformContext); calls without a platform context read this.
func (m Manifest) AllowedHostList() []string {
	seen := map[string]bool{}
	var out []string
	add := func(hosts []string) {
		for _, h := range hosts {
			h = strings.TrimSpace(h)
			if h != "" && !seen[h] {
				seen[h] = true
				out = append(out, h)
			}
		}
	}
	for _, e := range m.Platforms {
		add(e.AllowedHosts)
	}
	for _, e := range m.Mcps {
		add(e.AllowedHosts)
	}
	for _, e := range m.WebProviders {
		add(e.AllowedHosts)
	}
	if m.Quota != nil {
		add(m.Quota.AllowedHosts)
	}
	return out
}

// isSecretConfigKey reports whether key names a value the plugin must never
// read back: either a declared secret field or any field an auth rule
// injects, so a manifest that forgot the secret flag on an injected field
// still cannot leak it through host.config.get.
func (m Manifest) isSecretConfigKey(key string) bool {
	for _, f := range m.ConfigFields {
		if f.Secret && f.Key == key {
			return true
		}
	}
	for _, rule := range m.Auth {
		if rule.Field == key {
			return true
		}
	}
	return false
}

// declaredConfigField looks up one declared configFields entry by key. The
// second result is false when the manifest declares no such field, which is
// what turns an undeclared key into a denied read for configFields plugins.
func (m Manifest) declaredConfigField(key string) (ConfigFieldManifest, bool) {
	for _, f := range m.ConfigFields {
		if f.Key == key {
			return f, true
		}
	}
	return ConfigFieldManifest{}, false
}

// secretConfigKeys lists every key whose value must never cross into any
// plugin runtime: declared secret fields plus every field an auth rule
// injects (the same set isSecretConfigKey protects for the owning plugin,
// collected here for the host-wide registry that protects every plugin).
func (m Manifest) secretConfigKeys() []string {
	seen := map[string]bool{}
	var out []string
	add := func(key string) {
		if key != "" && !seen[key] {
			seen[key] = true
			out = append(out, key)
		}
	}
	for _, f := range m.ConfigFields {
		if f.Secret {
			add(f.Key)
		}
	}
	for _, rule := range m.Auth {
		add(rule.Field)
	}
	return out
}

// configGroupsAllow applies the manifest's configGroups prefix/key
// whitelist: a group matches when its prefix is a prefix of the key or its
// key equals the requested key exactly. A manifest without configGroups
// allows nothing here; callers decide what that absence means for legacy
// plugins versus webSearch plugins.
func (m Manifest) configGroupsAllow(key string) bool {
	for _, raw := range m.ConfigGroups {
		var rule struct {
			Prefix string `json:"prefix"`
			Key    string `json:"key"`
		}
		if json.Unmarshal(raw, &rule) != nil {
			continue
		}
		if rule.Prefix != "" && strings.HasPrefix(key, rule.Prefix) {
			return true
		}
		if rule.Key != "" && key == rule.Key {
			return true
		}
	}
	return false
}

// globalSecretConfigKeys is the host-wide secret registry host.config.get
// consults after a plugin's own whitelist passes: every loaded plugin's
// secret/auth keys plus the host-owned secret keys the binary injects via
// HostOptions.SecretConfigKeys (built-in gateway provider keys). Config
// storage is keyed by name only, so one plugin's secret key names the same
// stored value for every plugin — the registry is what stops a plugin with
// no whitelist of its own from reading another plugin's credential, or a
// built-in provider key, by name.
func (h *Host) globalSecretConfigKeys() map[string]bool {
	out := map[string]bool{}
	for _, key := range h.opts.SecretConfigKeys {
		if key != "" {
			out[key] = true
		}
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, e := range h.byID {
		for _, key := range e.plugin.Manifest.secretConfigKeys() {
			out[key] = true
		}
	}
	return out
}

// State is a plugin's load state.
type State string

const (
	StateActive  State = "active"  // compiled, manifest read, hooks callable
	StateFailed  State = "failed"  // compile/load/manifest error; see Plugin.Err
	StatePending State = "pending" // manifest.json only, no JS entry yet
	StateOff     State = "off"     // compiled and registered, administratively disabled (hooks refused, capabilities still readable)
)

// Capability is one normalized plugin capability (design §2.1): derived
// from the module's export names in exactly one place (capabilitiesOf)
// and surfaced to the admin face as PluginCapability.
type Capability string

const (
	CapHandle     Capability = "handle"     // exports handle(ctx, call)
	CapQuota      Capability = "quota"      // exports quotaProbe
	CapCredential Capability = "credential" // exports credential
	CapLogin      Capability = "login"      // exports loginFlow
	CapModels     Capability = "models"     // exports models
	CapBenefits   Capability = "benefits"   // exports benefits
	// CapMcpTransform marks a plugin exporting any mcpTransform* hook.
	CapMcpTransform Capability = "mcp_transform"
	// CapWebSearch marks a plugin exporting webSearch.search. It is kept
	// separate from the other capabilities because the unified search
	// directory registers these plugins as search providers by this flag.
	CapWebSearch Capability = "web_search"
	// CapActions marks a plugin exporting an `actions` object whose members
	// the manifest declares one-to-one. Panel invocation goes through the
	// generic InvokePluginAction RPC, never a per-plugin RPC.
	CapActions Capability = "actions"
)

// capabilitiesOf maps a module's static export names to capabilities.
// This is the single normalization point the admin face reads through.
func capabilitiesOf(exports []string) []Capability {
	has := map[string]bool{}
	for _, n := range exports {
		has[n] = true
	}
	var caps []Capability
	add := func(c Capability, names ...string) {
		for _, n := range names {
			if has[n] {
				caps = append(caps, c)
				return
			}
		}
	}
	add(CapHandle, "handle")
	add(CapQuota, "quotaProbe")
	add(CapCredential, "credential")
	add(CapLogin, "loginFlow")
	add(CapModels, "models")
	add(CapBenefits, "benefits")
	add(CapMcpTransform, "mcpTransformCatalog", "mcpTransformRequest", "mcpTransformResult", "mcpTransformStreamFrame")
	add(CapWebSearch, "webSearch")
	add(CapActions, "actions")
	return caps
}

// Plugin is the host's view of one scanned plugin.
type Plugin struct {
	Manifest Manifest
	State    State
	Err      error
	// Path is the plugin directory, or the entry file for a
	// single-file plugin.
	Path string
}

// StoreIface is the store behind host.store (task 02). Get/Set/List/
// Delete address the plugin_store table scoped by pluginID+accountID;
// SecretGet/SecretSet/SecretDelete address the secrets table by key
// alone. Set with an updater runs the read-modify-write inside one
// store transaction; the hostapi layer supplies the JS updater
type StoreIface interface {
	Get(ctx context.Context, pluginID, accountID, key string) (json.RawMessage, error)
	Set(ctx context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error)
	List(ctx context.Context, pluginID, accountID, prefix string) ([]string, error)
	Delete(ctx context.Context, pluginID, accountID, key string) (bool, error)
	SecretGet(ctx context.Context, key string) (json.RawMessage, error)
	SecretSet(ctx context.Context, key, kind string, v json.RawMessage) (json.RawMessage, error)
	SecretDelete(ctx context.Context, key string) (bool, error)
}

// HostOptions configures a Host. The zero value is usable: 30s call
// timeout, no memory limit, http.DefaultClient-derived fetch, no store
// (host.store calls then throw), slog.Default().
type HostOptions struct {
	// CallTimeout bounds one hook call (and one plugin load). <=0
	// means 30s.
	CallTimeout time.Duration
	// MemLimit is passed to moejs per runtime; 0 means no limit.
	MemLimit int64
	// Fetch is the HTTP client behind host.http.fetch. Redirects are
	// followed manually (<=10) so every hop passes the allowlist and
	// SSRF checks; a custom CheckRedirect on Fetch is ignored.
	Fetch *http.Client
	// Store backs host.store; nil disables it.
	Store StoreIface
	// ConfigGet backs host.config.get(key): read-only, per plugin and
	// key. nil makes config.get return null. (Additive field; the
	// config wiring lands with the admin/store packages.)
	ConfigGet func(ctx context.Context, pluginID, key string) (json.RawMessage, error)
	// SecretConfigKeys names host-owned secret config keys (the built-in
	// gateway provider keys) that no plugin may read through
	// host.config.get, whatever its manifest declares. The binary fills
	// this from the built-in provider descriptors; tests can inject
	// synthetic keys. Plugin-declared secrets join the same registry
	// automatically at scan time.
	SecretConfigKeys []string
	// Logger receives host.log.* and host diagnostics.
	Logger *slog.Logger
	// Now backs host.now(); nil means time.Now. It exists so test hosts can
	// inject a controllable clock without changing production behavior.
	// host.sleep still waits in real time regardless of Now.
	Now func() time.Time
	// AllowInternal permits host.http.fetch to loopback/private/link-
	// local targets. Default false.
	AllowInternal bool
	// PluginStates, when non-nil, is the plugin table's state column at
	// Host construction: Scan folds it in immediately — every compiled
	// plugin whose state is not "active" (including ids absent from the
	// map) is held off from the first List. Nil keeps the legacy
	// embedded behavior (Scan publishes everything active) for hosts
	// with no table behind them. SetPluginEnabled moves the switch
	// afterwards; the map is copied.
	PluginStates map[string]State
}

const defaultCallTimeout = 30 * time.Second

// Errors returned by the host.
var (
	// ErrPluginNotFound: Call/Reload named an unknown plugin id.
	ErrPluginNotFound = errors.New("pluginrt: plugin not found")
	// ErrHookPending: the hook returned a promise that never settled
	// within the call (it awaited something the host has no job source
	// for, e.g. a timer). The runtime is discarded.
	ErrHookPending = errors.New("pluginrt: hook returned a pending promise")
)

type ctxCallKey struct{}

// AccountRef names the account a plugin call runs for; host.store and
// host.config scope to it for the call's duration.
type AccountRef struct {
	ID string
}

// PlatformContext is the platform row a plugin call runs against. The
// host exposes platformId/kind/label/baseUrl/allowedHosts to the plugin
// through host.platform(); Enabled stays host-side (a disabled row's
// calls are refused before any hook runs).
type PlatformContext struct {
	PlatformID   string
	Kind         string
	Label        string
	BaseURL      string
	AllowedHosts []string
	Enabled      bool
}

// CallContext is the single per-call binding every entry point reads:
// the account for store/config scoping and the platform for runtime
// pool bucketing, the fetch allowlist narrowing and host.platform().
type CallContext struct {
	Account  *AccountRef
	Platform *PlatformContext
}

// WithCall binds a CallContext to ctx for Call/CallStream and friends.
func WithCall(ctx context.Context, cc CallContext) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, ctxCallKey{}, cc)
}

// CallContextFromContext reads the bound CallContext, if any.
func CallContextFromContext(ctx context.Context) (CallContext, bool) {
	if ctx == nil {
		return CallContext{}, false
	}
	cc, ok := ctx.Value(ctxCallKey{}).(CallContext)
	return cc, ok
}

// WithAccount binds an account id to ctx for Call: host.store is then
// scoped to it. It is WithCall with only the account leg set;
// CallForAccount is the explicit form of the same binding.
func WithAccount(ctx context.Context, accountID string) context.Context {
	return WithCall(ctx, CallContext{Account: &AccountRef{ID: accountID}})
}

func accountFromContext(ctx context.Context) string {
	if cc, ok := CallContextFromContext(ctx); ok && cc.Account != nil {
		return cc.Account.ID
	}
	return ""
}

func platformFromContext(ctx context.Context) *PlatformContext {
	if cc, ok := CallContextFromContext(ctx); ok {
		return cc.Platform
	}
	return nil
}

func accountIDOf(cc CallContext) string {
	if cc.Account != nil {
		return cc.Account.ID
	}
	return ""
}

func platformBucketOf(p *PlatformContext) string {
	if p == nil {
		return ""
	}
	return p.PlatformID
}

// Host is the plugin registry plus runtime pools.
type Host struct {
	dirs   []string
	opts   HostOptions
	logger *slog.Logger
	client *http.Client

	mu   sync.RWMutex
	byID map[string]*entry
}

// entry is one registered plugin. Once published in Host.byID an entry is
// immutable; Reload and Scan publish fresh entries.
type entry struct {
	plugin Plugin
	// caps is the normalized capability set derived from the module's
	// static exports at load (immune to later state flips).
	caps []Capability
	// off is the registry enable switch (plugin table state): a compiled
	// plugin with off=true publishes StateOff — hooks refused, manifest
	// and capabilities still readable. SetPluginEnabled flips it in place
	// under Host.mu; it never un-compiles the module.
	off     bool
	mod     *moejs.Module // nil unless compiled (StateActive or StateOff)
	srcPath string        // directory or entry file (== plugin.Path)
	isDir   bool
	// pools buckets runtimes by platform id ("" = no platform bound):
	// a runtime compiled for one platform row never serves a call bound
	// to another row of the same plugin.
	poolsMu sync.Mutex
	pools   map[string]chan *pooledRuntime
}

// state is the entry's effective published state: a compiled plugin the
// registry switch holds off reads StateOff (hooks refused everywhere the
// StateActive gate sits); failed/pending keep their own words.
func (e *entry) state() State {
	if e.off && e.mod != nil {
		return StateOff
	}
	return e.plugin.State
}

// poolFor returns the runtime bucket for one platform id, creating it
// on first use. Buckets are keyed by platform id alone because every
// runtime in a bucket shares the entry (and so the plugin) already.
func (e *entry) poolFor(platformID string) chan *pooledRuntime {
	e.poolsMu.Lock()
	defer e.poolsMu.Unlock()
	if e.pools == nil {
		e.pools = map[string]chan *pooledRuntime{}
	}
	ch, ok := e.pools[platformID]
	if !ok {
		ch = make(chan *pooledRuntime, 4)
		e.pools[platformID] = ch
	}
	return ch
}

// pooledRuntime is one moejs runtime bound to one entry. Only the
// goroutine that checked it out may use it (Interrupt excepted).
type pooledRuntime struct {
	rt      *moejs.Runtime
	loop    *eventloop.Loop
	api     *webapi.API
	helpers jsHelpers
	holder  *callHolder
	pool    chan *pooledRuntime // pool captured at checkout
	// hostBound records that __bindHost(host) ran on this runtime: IO-doing
	// plugins read the host through that hook (they take no host argument),
	// and binding is once per runtime — the holder's account is read at
	// call time, so a pooled runtime serves many accounts safely.
	hostBound bool
}

// NewHost prepares a host over pluginsDirs (each scanned for plugin
// subdirectories and single .js/.ts files). Call Scan before use.
func NewHost(pluginsDirs []string, opts HostOptions) *Host {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	client := opts.Fetch
	if client == nil {
		client = &http.Client{}
	}
	base := *client
	base.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		// Redirects are followed manually in hostapi.go so each hop
		// is validated against the calling plugin's allowlist.
		return http.ErrUseLastResponse
	}
	return &Host{
		dirs:   append([]string(nil), pluginsDirs...),
		opts:   opts,
		logger: logger,
		client: &base,
		byID:   map[string]*entry{},
	}
}

func (h *Host) callTimeout() time.Duration {
	if h.opts.CallTimeout > 0 {
		return h.opts.CallTimeout
	}
	return defaultCallTimeout
}

// Scan (re)discovers every plugin under the host's directories and
// replaces the registry. A plugin that fails to compile/load/match its
// manifest is recorded as StateFailed — it never fails the scan itself.
// Scan fails only when a plugins directory cannot be read at all.
func (h *Host) Scan(ctx context.Context) error {
	return h.ScanWithPaths(ctx, nil)
}

// ScanWithPaths is Scan plus explicit plugin paths (a plugin directory or
// single JS entry file) resolved from plugin-table sources. Explicit paths
// are loaded after the host roots; duplicate ids keep the first entry.
func (h *Host) ScanWithPaths(ctx context.Context, extraPaths []string) error {
	found := map[string]*entry{}
	var errs []error
	// loaded holds the manifests already admitted in this scan: the
	// registry swap happens at the end, so load-time conflict checks
	// must see this batch's earlier plugins, not the stale registry.
	loaded := []Manifest{}
	add := func(e *entry) {
		if e == nil {
			return
		}
		id := e.plugin.Manifest.ID
		if _, dup := found[id]; dup {
			h.logger.WarnContext(ctx, "pluginrt: duplicate plugin id, keeping first",
				"plugin", id, "path", e.plugin.Path)
			return
		}
		found[id] = e
		if e.plugin.State == StateActive || e.plugin.State == StatePending {
			loaded = append(loaded, e.plugin.Manifest)
		}
	}
	for _, dir := range h.dirs {
		ents, err := os.ReadDir(dir)
		if err != nil {
			errs = append(errs, fmt.Errorf("pluginrt: scan %s: %w", dir, err))
			continue
		}
		for _, ent := range ents {
			path := filepath.Join(dir, ent.Name())
			if ent.IsDir() {
				add(h.loadDirPlugin(ctx, path, loaded))
			} else if isJSFile(ent.Name()) {
				add(h.loadFilePlugin(ctx, path, loaded))
			}
		}
	}
	for _, path := range extraPaths {
		st, err := os.Stat(path)
		if err != nil {
			errs = append(errs, fmt.Errorf("pluginrt: scan %s: %w", path, err))
			continue
		}
		if st.IsDir() {
			add(h.loadDirPlugin(ctx, path, loaded))
		} else if isJSFile(path) {
			add(h.loadFilePlugin(ctx, path, loaded))
		}
	}
	h.mu.Lock()
	h.byID = found
	h.mu.Unlock()
	if h.opts.PluginStates != nil {
		h.ApplyTableStates(h.opts.PluginStates)
	}
	return errors.Join(errs...)
}

// Reload recompiles one plugin from its path and swaps it in. On failure
// the plugin stays registered as StateFailed (keeping its previous
// manifest) and the error is returned: calls fail until a later Reload
// succeeds. Already checked-out runtimes of the old entry finish their
// call undisturbed. Reload only serves enabled plugins: an off plugin
// answers ErrPluginOff (design §2.3 — the panel has no Reload entry for
// off plugins; refuse loudly instead of silently recompiling one nobody
// can call).
func (h *Host) Reload(ctx context.Context, id string) error {
	h.mu.RLock()
	old, ok := h.byID[id]
	h.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginNotFound, id)
	}
	if old.off && old.mod != nil {
		return fmt.Errorf("%w: %q", ErrPluginOff, id)
	}
	var e *entry
	if old.isDir {
		e = h.loadDirPlugin(ctx, old.srcPath, nil)
	} else {
		e = h.loadFilePlugin(ctx, old.srcPath, nil)
	}
	if e == nil {
		e = failedEntry(old.srcPath, old.isDir, old.plugin.Manifest,
			errors.New("pluginrt: plugin entry vanished"))
	}
	if e.plugin.State == StateFailed {
		// Keep the last good manifest visible in List.
		e.plugin.Manifest = old.plugin.Manifest
	}
	h.mu.Lock()
	h.byID[id] = e
	h.mu.Unlock()
	if e.plugin.Err != nil {
		return e.plugin.Err
	}
	return nil
}

// ErrPluginOff: Reload named a plugin the registry switch holds off.
var ErrPluginOff = errors.New("pluginrt: plugin is off")

// PluginStateOf reports one plugin's effective registry state; the
// second result is false for an unknown id.
func (h *Host) PluginStateOf(id string) (State, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	e, ok := h.byID[id]
	if !ok {
		return "", false
	}
	return e.state(), true
}

// CapabilitiesOf returns one plugin's normalized capability set (the
// export-name mapping lives in capabilitiesOf); unknown id reads nil.
func (h *Host) CapabilitiesOf(id string) []Capability {
	h.mu.RLock()
	defer h.mu.RUnlock()
	e, ok := h.byID[id]
	if !ok {
		return nil
	}
	return append([]Capability(nil), e.caps...)
}

// ActionsOf returns one plugin's declared custom actions (manifest.actions)
// for the admin projection; unknown id reads nil. Declaration and export
// were already reconciled one-to-one at load time.
func (h *Host) ActionsOf(id string) []ActionManifest {
	h.mu.RLock()
	defer h.mu.RUnlock()
	e, ok := h.byID[id]
	if !ok {
		return nil
	}
	return append([]ActionManifest(nil), e.plugin.Manifest.Actions...)
}

// McpTransformPluginIDs lists the active plugins that export any mcpTransform
// hook, in the registry's deterministic list order.
func (h *Host) McpTransformPluginIDs() []string {
	var out []string
	for _, p := range h.List() {
		id := strings.TrimSpace(p.Manifest.ID)
		if id == "" {
			continue
		}
		if st, ok := h.PluginStateOf(id); ok && st != StateActive {
			continue
		}
		for _, c := range h.CapabilitiesOf(id) {
			if c == CapMcpTransform {
				out = append(out, id)
				break
			}
		}
	}
	return out
}

// WebSearchPlugin is one active plugin's search-provider registration: the
// manifest identity and config surface the unified directory projects.
type WebSearchPlugin struct {
	PluginID     string
	ProviderID   string
	Label        string
	ConfigFields []ConfigFieldManifest
	Auth         []AuthRuleManifest
	AllowedHosts []string
}

// ActiveWebSearchPlugins lists the active plugins that export
// webSearch.search, in the registry's deterministic list order. Only
// active plugins are returned because an off or failed plugin must never
// enter the search directory, whatever its manifest declares.
func (h *Host) ActiveWebSearchPlugins() []WebSearchPlugin {
	var out []WebSearchPlugin
	for _, p := range h.List() {
		if p.State != StateActive || len(p.Manifest.WebProviders) == 0 {
			continue
		}
		has := false
		for _, c := range h.CapabilitiesOf(p.Manifest.ID) {
			if c == CapWebSearch {
				has = true
				break
			}
		}
		if !has {
			continue
		}
		for _, ws := range p.Manifest.WebProviders {
			out = append(out, WebSearchPlugin{
				PluginID:     p.Manifest.ID,
				ProviderID:   ws.ID,
				Label:        ws.Label,
				ConfigFields: append([]ConfigFieldManifest(nil), p.Manifest.ConfigFields...),
				Auth:         append([]AuthRuleManifest(nil), p.Manifest.Auth...),
				AllowedHosts: append([]string(nil), ws.AllowedHosts...),
			})
		}
	}
	return out
}

// ApplyTableStates folds the plugin table's state column into the
// registry at startup assembly (design §2.3 step ③): every compiled
// plugin whose table state is not "active" — off, or no row at all — is
// held off. Failed/pending plugins keep their own state words.
func (h *Host) ApplyTableStates(states map[string]State) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, e := range h.byID {
		if e.mod == nil {
			continue
		}
		e.off = states[id] != StateActive
	}
}

// SetPluginEnabled flips one plugin's registry switch — the face
// admin's SetPluginState drives after writing the table. Enabling a
// failed plugin recompiles it first: success flips the switch and
// failure returns the compile error verbatim (the table must not move).
// Disabling only flips the switch: checked-out calls finish on the old
// entry; new calls hit the StateOff gate.
func (h *Host) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	h.mu.RLock()
	e, ok := h.byID[id]
	h.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginNotFound, id)
	}
	if !enabled {
		h.mu.Lock()
		e.off = true
		h.mu.Unlock()
		return nil
	}
	if e.plugin.State == StateFailed {
		// Compile first; only a clean load earns the flip.
		if err := h.reloadEntry(ctx, id); err != nil {
			return err
		}
		h.mu.RLock()
		e2, ok2 := h.byID[id]
		h.mu.RUnlock()
		if !ok2 {
			return fmt.Errorf("%w: %q", ErrPluginNotFound, id)
		}
		e = e2
	}
	h.mu.Lock()
	e.off = false
	h.mu.Unlock()
	return nil
}

// reloadEntry recompiles one plugin regardless of its switch state and
// publishes the fresh entry with the switch cleared (it is the compile
// leg of SetPluginEnabled; Reload's off-refusal stays the public rule).
func (h *Host) reloadEntry(ctx context.Context, id string) error {
	h.mu.RLock()
	old, ok := h.byID[id]
	h.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %q", ErrPluginNotFound, id)
	}
	var e *entry
	if old.isDir {
		e = h.loadDirPlugin(ctx, old.srcPath, nil)
	} else {
		e = h.loadFilePlugin(ctx, old.srcPath, nil)
	}
	if e == nil {
		e = failedEntry(old.srcPath, old.isDir, old.plugin.Manifest,
			errors.New("pluginrt: plugin entry vanished"))
	}
	if e.plugin.State == StateFailed {
		e.plugin.Manifest = old.plugin.Manifest
	}
	h.mu.Lock()
	h.byID[id] = e
	h.mu.Unlock()
	if e.plugin.Err != nil {
		return e.plugin.Err
	}
	return nil
}

// Manifests returns every loaded plugin's manifest in List order, for
// callers that resolve platform entries (allowed hosts, login words)
// without reaching into the registry themselves.
func (h *Host) Manifests() []Manifest {
	out := []Manifest{}
	for _, p := range h.List() {
		out = append(out, p.Manifest)
	}
	return out
}

// List returns a snapshot of registered plugins sorted by id.
func (h *Host) List() []Plugin {
	h.mu.RLock()
	out := make([]Plugin, 0, len(h.byID))
	for _, e := range h.byID {
		p := e.plugin
		p.State = e.state()
		m := p.Manifest
		// Clone the registration surfaces so a snapshot mutation can
		// never rewrite the registry's own manifest copies.
		m.Platforms = append([]PlatformEntry(nil), m.Platforms...)
		for i := range m.Platforms {
			m.Platforms[i].Policies = append([]string(nil), m.Platforms[i].Policies...)
			m.Platforms[i].AllowedHosts = append([]string(nil), m.Platforms[i].AllowedHosts...)
		}
		m.Mcps = append([]McpEntry(nil), m.Mcps...)
		for i := range m.Mcps {
			m.Mcps[i].AllowedHosts = append([]string(nil), m.Mcps[i].AllowedHosts...)
		}
		m.WebProviders = append([]WebSearchManifest(nil), m.WebProviders...)
		for i := range m.WebProviders {
			m.WebProviders[i].AllowedHosts = append([]string(nil), m.WebProviders[i].AllowedHosts...)
		}
		if m.Quota != nil {
			q := *m.Quota
			q.BaseURLs = append([]string(nil), q.BaseURLs...)
			q.Fields = append([]json.RawMessage(nil), q.Fields...)
			m.Quota = &q
		}
		p.Manifest = m
		out = append(out, p)
	}
	h.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].Manifest.ID < out[j].Manifest.ID })
	return out
}

// Call invokes a hook of a plugin: hook is an export name, optionally
// dotted ("credential.test", "quota.probe"). args is converted to JSON
// (json.RawMessage/[]byte pass through raw; nil passes no argument).
// The result is the hook's return value as JSON (undefined becomes
// null); a promise the hook returns is awaited through moejs's job
// drain and its fulfillment value used. The account for host.store
// comes from WithAccount(ctx); see CallForAccount.
//
// Forward (streaming) hooks are callable this way for now; the
// streaming entry point is CallStream (see stream.go).
func (h *Host) Call(ctx context.Context, pluginID, hook string, args any) (json.RawMessage, error) {
	return h.call(ctx, pluginID, accountFromContext(ctx), hook, args, 0)
}

// CallForAccount is Call with the host.store account bound explicitly.
// This is the account-binding access point: runtimes are pooled, so the
// account is installed on the pooled runtime's holder for the duration
// of the call and cleared afterwards; a plugin can never name another
// account — host.store.account.* take only a key.
func (h *Host) CallForAccount(ctx context.Context, pluginID, accountID, hook string, args any) (json.RawMessage, error) {
	return h.call(ctx, pluginID, accountID, hook, args, 0)
}

func (h *Host) call(ctx context.Context, pluginID, accountID, hook string, args any, timeout time.Duration) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cc, _ := CallContextFromContext(ctx)
	if accountID != "" {
		cc.Account = &AccountRef{ID: accountID}
	}
	if cc.Platform != nil && !cc.Platform.Enabled {
		return nil, fmt.Errorf("pluginrt: platform %q is disabled", cc.Platform.PlatformID)
	}
	h.mu.RLock()
	e, ok := h.byID[pluginID]
	h.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, pluginID)
	}
	if e.state() != StateActive {
		if e.plugin.Err != nil {
			return nil, fmt.Errorf("pluginrt: plugin %q is %s: %w", pluginID, e.state(), e.plugin.Err)
		}
		return nil, fmt.Errorf("pluginrt: plugin %q is %s", pluginID, e.state())
	}
	parts := strings.Split(hook, ".")
	if parts[0] == "" {
		return nil, fmt.Errorf("pluginrt: empty hook name")
	}
	hk, err := e.mod.Hook(parts[0], parts[1:]...)
	if err != nil {
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, hook, err)
	}

	budget := h.callTimeout()
	if timeout > 0 {
		budget = timeout
	}
	callCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	pr, err := h.checkout(callCtx, e, platformBucketOf(cc.Platform))
	if err != nil {
		return nil, fmt.Errorf("pluginrt: plugin %q runtime: %w", pluginID, err)
	}
	// Bind per-call state on the pooled runtime, clear it on return so
	// no account or context leaks into the next call on this runtime.
	pr.holder.bindCall(callCtx, cc, h)
	defer pr.holder.clearCall()
	// Bind the host object into the module once per runtime (see
	// callScope.bindHostOnce); failures stay non-fatal there.
	scoped := &callScope{h: h, pr: pr, e: e, pluginID: pluginID}
	pr.api.SetContext(callCtx)
	_ = scoped.bindHostOnce(callCtx)

	argVals, err := pr.rtArgs(args)
	if err != nil {
		h.returnRuntime(pr, true)
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q args: %w", pluginID, hook, err)
	}
	// Run the hook on the runtime's event loop: timers, fetch and promise
	// jobs settle there, and the loop ends the run when nothing keeps it
	// alive — a promise still pending at that point is ErrHookPending
	// below. The interrupt targets the loop, not just the runtime,
	// because Runtime.Interrupt alone never wakes a sleeping loop.
	stop := context.AfterFunc(callCtx, func() { pr.loop.Interrupt(callCtx.Err()) })
	var res moejs.Value
	var callErr error
	runErr := pr.loop.Run(func(rt *moejs.Runtime) error {
		res, callErr = rt.Call(hk, argVals...)
		return nil
	})
	stop()
	if callErr == nil && runErr != nil {
		callErr = runErr
	}
	if callErr != nil {
		// Interrupted/memory/internal errors poison the runtime;
		// ordinary JS exceptions leave it reusable.
		h.returnRuntime(pr, discardAfter(callErr))
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, hook, callErr)
	}

	// Await a promise the hook returned, as far as moejs's job drain
	// settled it.
	if state, result, isPromise := moejs.PromiseResult(res); isPromise {
		switch state {
		case moejs.PromiseFulfilled:
			res = result
		case moejs.PromiseRejected:
			h.returnRuntime(pr, false)
			return nil, fmt.Errorf("pluginrt: plugin %q hook %q rejected: %s",
				pluginID, hook, rejectReason(pr.rt, result))
		default: // pending
			h.returnRuntime(pr, true)
			return nil, fmt.Errorf("pluginrt: plugin %q hook %q: %w", pluginID, hook, ErrHookPending)
		}
	}

	out, err := pr.rt.AppendJSON(nil, res)
	h.returnRuntime(pr, err != nil)
	if err != nil {
		return nil, fmt.Errorf("pluginrt: plugin %q hook %q result: %w", pluginID, hook, err)
	}
	// AppendJSON of undefined is an error in moejs; a hook that returns
	// nothing reads as null to Go callers.
	if res.IsUndefined() {
		out = []byte("null")
	}
	return json.RawMessage(out), nil
}

// checkout takes a pooled runtime for e or builds one (load included).
func (h *Host) checkout(ctx context.Context, e *entry, platformID string) (*pooledRuntime, error) {
	pool := e.poolFor(platformID)
	for {
		select {
		case pr := <-pool:
			if pr.holder.entry == e {
				return pr, nil
			}
			// Stale runtime from a previous entry incarnation.
			continue
		default:
			return h.newRuntime(ctx, e, platformID)
		}
	}
}

// returnRuntime puts pr back in its pool unless discard is set; a
// discarded runtime's loop is terminated so its timers and fetches die
// with it instead of lingering in the pool.
func (h *Host) returnRuntime(pr *pooledRuntime, discard bool) {
	if discard {
		pr.terminate()
		return
	}
	pr.rt.ClearInterrupt()
	select {
	case pr.pool <- pr:
	default:
		// Pool full or entry superseded: drop it.
	}
}

// discardAfter reports whether err poisons a runtime beyond reuse.
func discardAfter(err error) bool {
	var ie *moejs.InterruptedError
	var internal *moejs.InternalError
	return errors.As(err, &ie) || errors.As(err, &internal) || errors.Is(err, moejs.ErrMemoryLimit)
}

// rtArgs converts args to one JS value (or none for nil). MultiArgs expands
// to a positional argument list for multi-argument hooks (CallMulti).
func (pr *pooledRuntime) rtArgs(args any) ([]moejs.Value, error) {
	switch a := args.(type) {
	case nil:
		return nil, nil
	case MultiArgs:
		return pr.multiArgValues(a)
	case json.RawMessage:
		v, err := pr.rt.ParseJSON(a)
		if err != nil {
			return nil, err
		}
		return []moejs.Value{v}, nil
	case []byte:
		v, err := pr.rt.ParseJSON(a)
		if err != nil {
			return nil, err
		}
		return []moejs.Value{v}, nil
	default:
		b, err := json.Marshal(a)
		if err != nil {
			return nil, err
		}
		v, err := pr.rt.ParseJSON(b)
		if err != nil {
			return nil, err
		}
		return []moejs.Value{v}, nil
	}
}

// rejectReason renders a promise rejection value for a Go error.
func rejectReason(rt *moejs.Runtime, v moejs.Value) string {
	if v.IsString() {
		return v.AsString().GoString()
	}
	if v.IsObject() {
		if mv, err := rt.Get(v, "message"); err == nil && mv.IsString() {
			if msg := mv.AsString().GoString(); msg != "" {
				return msg
			}
		}
		if nv, err := rt.Get(v, "name"); err == nil && nv.IsString() {
			if name := nv.AsString().GoString(); name != "" {
				return name
			}
		}
	}
	if b, err := rt.AppendJSON(nil, v); err == nil && len(b) > 0 && string(b) != "null" {
		return string(b)
	}
	return v.String()
}

// --- scanning / loading ---

func isJSFile(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".js", ".mjs", ".ts", ".mts":
		return true
	}
	return false
}

func isTSFile(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".ts", ".mts":
		return true
	}
	return false
}

// entryFile picks a plugin directory's entry module.
func entryFile(dir string) (string, bool) {
	for _, name := range []string{"index.js", "index.mjs", "index.ts", "index.mts"} {
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p, true
		}
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return "", false
	}
	for _, ent := range ents {
		if !ent.IsDir() && isJSFile(ent.Name()) {
			return filepath.Join(dir, ent.Name()), true
		}
	}
	return "", false
}

func failedEntry(path string, isDir bool, m Manifest, err error) *entry {
	if m.ID == "" {
		m.ID = fallbackID(path, isDir)
	}
	return &entry{
		plugin:  Plugin{Manifest: m, State: StateFailed, Err: err, Path: path},
		srcPath: path,
		isDir:   isDir,
	}
}

func fallbackID(path string, isDir bool) string {
	if isDir {
		return filepath.Base(path)
	}
	name := filepath.Base(path)
	return strings.TrimSuffix(name, filepath.Ext(name))
}

// conflictFor runs the registration-conflict check against an explicit
// manifest set when the caller supplies one (a scan batch, whose
// registry swap has not happened yet), falling back to the live
// registry otherwise (reload paths).
func (h *Host) conflictFor(m Manifest, others []Manifest) string {
	if others != nil {
		return registrationConflict(m, others)
	}
	return h.RegistrationConflict(m)
}

// loadDirPlugin loads a plugin directory; nil means "not a plugin"
// (no entry file and no manifest.json).
func (h *Host) loadDirPlugin(ctx context.Context, dir string, others []Manifest) *entry {
	manifestJSON := readFileBytes(filepath.Join(dir, "manifest.json"))
	entryPath, hasEntry := entryFile(dir)
	if !hasEntry {
		if len(manifestJSON) == 0 {
			return nil
		}
		var m Manifest
		if err := json.Unmarshal(manifestJSON, &m); err != nil {
			return failedEntry(dir, true, m, fmt.Errorf("pluginrt: %s: %w", dir, err))
		}
		if err := checkManifest(&m, dir, true); err != nil {
			return failedEntry(dir, true, m, err)
		}
		if conflict := h.conflictFor(m, others); conflict != "" {
			return failedEntry(dir, true, m, fmt.Errorf("pluginrt: %s: %s", dir, conflict))
		}
		return &entry{
			plugin:  Plugin{Manifest: m, State: StatePending, Path: dir},
			srcPath: dir,
			isDir:   true,
		}
	}
	return h.loadEntry(ctx, dir, true, entryPath, manifestJSON, others)
}

// loadFilePlugin loads a single-file plugin.
func (h *Host) loadFilePlugin(ctx context.Context, file string, others []Manifest) *entry {
	return h.loadEntry(ctx, file, false, file, nil, others)
}

func readFileBytes(path string) []byte {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return b
}

// loadEntry compiles one plugin entry, probes it in a fresh runtime to
// read the manifest, and returns the registry entry (StateFailed on any
// error, with the partial manifest kept for List).
func (h *Host) loadEntry(ctx context.Context, srcPath string, isDir bool, entryPath string, manifestJSON []byte, others []Manifest) *entry {
	loadCtx, cancel := context.WithTimeout(ctx, h.callTimeout())
	defer cancel()

	mod, err := h.compileGraph(loadCtx, entryPath)
	if err != nil {
		return failedEntry(srcPath, isDir, Manifest{}, fmt.Errorf("pluginrt: compile %s: %w", entryPath, err))
	}
	e := &entry{
		plugin:  Plugin{State: StatePending, Path: srcPath},
		mod:     mod,
		srcPath: srcPath,
		isDir:   isDir,
	}
	pr, err := h.newRuntime(loadCtx, e, "")
	if err != nil {
		return failedEntry(srcPath, isDir, Manifest{}, fmt.Errorf("pluginrt: load %s: %w", entryPath, err))
	}
	// The probe runtime doubles as the pool's first runtime.
	e.poolFor("") <- pr

	m, found, err := readManifestExport(pr)
	if err != nil {
		return failedEntry(srcPath, isDir, Manifest{}, err)
	}
	if !found && len(manifestJSON) > 0 {
		if err := json.Unmarshal(manifestJSON, &m); err != nil {
			return failedEntry(srcPath, isDir, m, fmt.Errorf("pluginrt: %s manifest.json: %w", srcPath, err))
		}
		found = true
	}
	if !found {
		return failedEntry(srcPath, isDir, m, fmt.Errorf("pluginrt: %s: no manifest export or manifest.json", entryPath))
	}
	if err := checkManifest(&m, srcPath, isDir); err != nil {
		return failedEntry(srcPath, isDir, m, err)
	}
	if conflict := h.conflictFor(m, others); conflict != "" {
		return failedEntry(srcPath, isDir, m, fmt.Errorf("pluginrt: %s: %s", srcPath, conflict))
	}
	if err := validateHookExports(pr, mod.Exports(), m); err != nil {
		return failedEntry(srcPath, isDir, m, err)
	}
	e.plugin.Manifest = m
	e.plugin.State = StateActive
	e.caps = capabilitiesOf(mod.Exports())
	return e
}

// checkManifest fills a missing id from the path and enforces the api
// version ("^1" major line).
func checkManifest(m *Manifest, srcPath string, isDir bool) error {
	if m.ID == "" {
		m.ID = fallbackID(srcPath, isDir)
	}
	if err := checkAPIVersion(m.API); err != nil {
		return err
	}
	if err := validateRegistrationEntries(m); err != nil {
		return err
	}
	return validateWebSearchManifest(m)
}

// validateRegistrationEntries normalizes the array registration
// surfaces in place (kind words lowercased) and rejects the shapes the
// directory builders cannot register: an empty, api or duplicated
// platform kind, and duplicated or empty mcp/web provider ids within
// one manifest. Cross-plugin uniqueness is the host registry's job at
// load time (registrationConflict).
func validateRegistrationEntries(m *Manifest) error {
	seenKinds := map[string]bool{}
	for i := range m.Platforms {
		kind := strings.ToLower(strings.TrimSpace(m.Platforms[i].Kind))
		if kind == "" {
			return fmt.Errorf("pluginrt: manifest platform entry requires a kind")
		}
		if kind == "api" {
			return fmt.Errorf("pluginrt: manifest platform kind %q is reserved for the open api platform", kind)
		}
		if seenKinds[kind] {
			return fmt.Errorf("pluginrt: manifest platform kind %q is duplicated", kind)
		}
		seenKinds[kind] = true
		m.Platforms[i].Kind = kind
		switch d := strings.ToLower(strings.TrimSpace(m.Platforms[i].Dialect)); d {
		case "":
			m.Platforms[i].Dialect = ""
		case "responses", "chat", "anthropic", "gemini":
			m.Platforms[i].Dialect = d
		case "messages":
			m.Platforms[i].Dialect = "anthropic"
		default:
			return fmt.Errorf("pluginrt: manifest platform kind %q dialect %q is not a known dialect", kind, m.Platforms[i].Dialect)
		}
		if m.Platforms[i].ModelRefreshIntervalMs < 0 {
			return fmt.Errorf("pluginrt: manifest platform kind %q modelRefreshIntervalMs must be a positive integer", kind)
		}
	}
	seenMcps := map[string]bool{}
	for _, e := range m.Mcps {
		if strings.TrimSpace(e.ID) == "" {
			return fmt.Errorf("pluginrt: manifest mcp entry requires an id")
		}
		if seenMcps[e.ID] {
			return fmt.Errorf("pluginrt: manifest mcp id %q is duplicated", e.ID)
		}
		seenMcps[e.ID] = true
	}
	seenWeb := map[string]bool{}
	for _, e := range m.WebProviders {
		if strings.TrimSpace(e.ID) == "" {
			return fmt.Errorf("pluginrt: manifest webProviders entry requires an id")
		}
		if seenWeb[e.ID] {
			return fmt.Errorf("pluginrt: manifest webProviders id %q is duplicated", e.ID)
		}
		seenWeb[e.ID] = true
	}
	return nil
}

// registrationConflict reports the first registration word m shares
// with another loaded plugin's manifest, or "" when registration is
// clean. The same plugin id is skipped so a reload never conflicts
// with its own previous incarnation.
func registrationConflict(m Manifest, others []Manifest) string {
	kinds := map[string]bool{}
	for _, k := range m.Kinds() {
		kinds[k] = true
	}
	mcps := map[string]bool{}
	for _, e := range m.Mcps {
		mcps[e.ID] = true
	}
	web := map[string]bool{}
	for _, e := range m.WebProviders {
		web[e.ID] = true
	}
	for _, o := range others {
		if o.ID == m.ID {
			continue
		}
		for _, k := range o.Kinds() {
			if kinds[k] {
				return fmt.Sprintf("platform kind %q already registered by plugin %q", k, o.ID)
			}
		}
		for _, e := range o.Mcps {
			if mcps[e.ID] {
				return fmt.Sprintf("mcp id %q already registered by plugin %q", e.ID, o.ID)
			}
		}
		for _, e := range o.WebProviders {
			if web[e.ID] {
				return fmt.Sprintf("web provider id %q already registered by plugin %q", e.ID, o.ID)
			}
		}
	}
	return ""
}

// RegistrationConflict exposes registrationConflict against the host's
// loaded manifests for admin-side registration checks.
func (h *Host) RegistrationConflict(m Manifest) string {
	if h == nil {
		return ""
	}
	var others []Manifest
	for _, p := range h.List() {
		others = append(others, p.Manifest)
	}
	return registrationConflict(m, others)
}

// validateWebSearchManifest enforces the structural rules the search
// directory and the secret-injection hook both depend on. It runs on the
// manifest alone, so a manifest.json-only plugin fails here instead of
// loading as a half-registered provider the panel cannot configure.
func validateWebSearchManifest(m *Manifest) error {
	secretKeys := map[string]bool{}
	seenKeys := map[string]bool{}
	for _, field := range m.ConfigFields {
		key := field.Key
		if strings.TrimSpace(key) == "" || strings.TrimSpace(key) != key || strings.ContainsAny(key, " \t\r\n") {
			return fmt.Errorf("pluginrt: manifest configFields key %q is invalid", key)
		}
		if seenKeys[key] {
			return fmt.Errorf("pluginrt: manifest configFields duplicate key %q", key)
		}
		seenKeys[key] = true
		switch field.Type {
		case "", "string", "number", "boolean":
		default:
			return fmt.Errorf("pluginrt: manifest configFields key %q has unsupported type %q", key, field.Type)
		}
		if field.Secret {
			secretKeys[key] = true
		}
	}
	for _, rule := range m.Auth {
		if !secretKeys[rule.Field] {
			return fmt.Errorf("pluginrt: manifest auth field %q is not a declared secret config field", rule.Field)
		}
		switch rule.In {
		case "header", "query", "body":
		default:
			return fmt.Errorf("pluginrt: manifest auth field %q has unsupported location %q", rule.Field, rule.In)
		}
		if strings.TrimSpace(rule.Name) == "" {
			return fmt.Errorf("pluginrt: manifest auth field %q requires a name", rule.Field)
		}
	}
	for _, ws := range m.WebProviders {
		if !validWebSearchProviderID(ws.ID) {
			return fmt.Errorf("pluginrt: manifest webProviders id %q is invalid", ws.ID)
		}
		if strings.TrimSpace(ws.Label) == "" {
			return fmt.Errorf("pluginrt: manifest webProviders id %q requires a label", ws.ID)
		}
		hasHost := false
		for _, host := range ws.AllowedHosts {
			if strings.TrimSpace(host) != "" {
				hasHost = true
				break
			}
		}
		if !hasHost {
			return fmt.Errorf("pluginrt: manifest webProviders id %q requires allowedHosts", ws.ID)
		}
	}
	return nil
}

// validWebSearchProviderID pins the provider id shape the comma-separated
// enabled-provider config can round-trip: lowercase words joined by dashes
// or underscores, because the dispatch lowercases configured ids.
func validWebSearchProviderID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for i, r := range id {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= '0' && r <= '9' && i > 0:
		case (r == '-' || r == '_') && i > 0 && i < len(id)-1:
		default:
			return false
		}
	}
	return true
}

// validateHookExports enforces the hook contract at load time. A plugin that
// exports a hook with the wrong shape is registered as StateFailed with the
// concrete reason instead of surfacing "hook not found" from an RPC later.
func validateHookExports(pr *pooledRuntime, exports []string, m Manifest) error {
	names := map[string]bool{}
	for _, n := range exports {
		names[n] = true
	}
	functionHooks := []string{
		"handle", "quotaProbe", "health",
		"models", "benefits", "refreshSession", "catalogRefresh",
		"__bindHost", "conversationIdFor", "buildChatBody",
		"mcpTransformCatalog", "mcpTransformRequest", "mcpTransformResult", "mcpTransformStreamFrame",
	}
	for _, name := range functionHooks {
		if !names[name] {
			continue
		}
		v, ok := pr.rt.Export(name)
		if !ok || !v.IsObject() || !v.AsObject().IsCallable() {
			return fmt.Errorf("pluginrt: hook %q must be a function", name)
		}
	}
	if names["credential"] {
		v, ok := pr.rt.Export("credential")
		if !ok || !v.IsObject() {
			return fmt.Errorf("pluginrt: hook %q must be an object", "credential")
		}
		for _, member := range []string{"test", "refresh"} {
			mv, err := pr.rt.Get(v, member)
			if err != nil || mv.IsUndefined() || mv.IsNull() {
				continue
			}
			if !mv.IsObject() || !mv.AsObject().IsCallable() {
				return fmt.Errorf("pluginrt: hook %q must be a function", "credential."+member)
			}
		}
	}
	if names["startup"] {
		v, ok := pr.rt.Export("startup")
		if !ok || !v.IsObject() {
			return fmt.Errorf("pluginrt: hook %q must be an object", "startup")
		}
		ev, err := pr.rt.Get(v, "ensure")
		if err != nil || !ev.IsObject() || !ev.AsObject().IsCallable() {
			return fmt.Errorf("pluginrt: hook %q must be a function", "startup.ensure")
		}
	}
	if err := validateActions(pr, exports, m); err != nil {
		return err
	}
	if names["loginFlow"] {
		if err := validateLoginFlow(pr, m); err != nil {
			return err
		}
	}
	if names["mcpTransformCatalog"] || names["mcpTransformRequest"] || names["mcpTransformResult"] || names["mcpTransformStreamFrame"] {
		// An exported transform hook
		// without a manifest descriptor would be invisible to the panel.
		if len(m.Mcps) == 0 {
			return fmt.Errorf("pluginrt: mcp transform hook requires manifest.mcps with an id")
		}
	}
	if names["webSearch"] {
		// The search directory registers the provider from manifest.webSearch
		// and calls webSearch.search, so either half alone would strand the
		// plugin between a panel row nobody can call and a hook nobody lists.
		v, ok := pr.rt.Export("webSearch")
		if !ok || !v.IsObject() {
			return fmt.Errorf("pluginrt: hook %q must be an object", "webSearch")
		}
		sv, err := pr.rt.Get(v, "search")
		if err != nil || sv.IsUndefined() || sv.IsNull() || !sv.IsObject() || !sv.AsObject().IsCallable() {
			return fmt.Errorf("pluginrt: hook %q must be a function", "webSearch.search")
		}
		if len(m.WebProviders) == 0 {
			return fmt.Errorf("pluginrt: hook %q requires manifest.webProviders with an id and label", "webSearch.search")
		}
	} else if len(m.WebProviders) > 0 {
		return fmt.Errorf("pluginrt: manifest.webProviders requires the webSearch export")
	}
	return nil
}

// validateActions enforces the two-sided registration rule for custom
// actions: the manifest declaration and the exported `actions` object must
// name the same members one-to-one. A declaration without an export would
// list an action the panel cannot invoke; an export member without a
// declaration would be invocable but invisible, so both fail the load.
func validateActions(pr *pooledRuntime, exports []string, m Manifest) error {
	exported := false
	for _, n := range exports {
		if n == "actions" {
			exported = true
			break
		}
	}
	declared := map[string]bool{}
	for _, a := range m.Actions {
		id := a.ID
		if !validActionID(id) {
			return fmt.Errorf("pluginrt: manifest actions id %q is invalid", id)
		}
		if declared[id] {
			return fmt.Errorf("pluginrt: manifest actions duplicate id %q", id)
		}
		declared[id] = true
	}
	if !exported {
		if len(declared) > 0 {
			return fmt.Errorf("pluginrt: manifest.actions requires the actions export")
		}
		return nil
	}
	v, ok := pr.rt.Export("actions")
	if !ok || !v.IsObject() {
		return fmt.Errorf("pluginrt: hook %q must be an object", "actions")
	}
	if len(declared) == 0 {
		return fmt.Errorf("pluginrt: hook %q requires manifest.actions declarations", "actions")
	}
	obj := v.AsObject()
	members := map[string]bool{}
	for _, key := range obj.OwnEnumerableStringKeys() {
		name := key.GoString()
		if name == "" {
			continue
		}
		members[name] = true
		mv, err := pr.rt.Get(v, name)
		if err != nil || !mv.IsObject() || !mv.AsObject().IsCallable() {
			return fmt.Errorf("pluginrt: hook %q must be a function", "actions."+name)
		}
		if !declared[name] {
			return fmt.Errorf("pluginrt: hook %q is not declared in manifest.actions", "actions."+name)
		}
	}
	for id := range declared {
		if !members[id] {
			return fmt.Errorf("pluginrt: manifest.actions id %q has no actions export member", id)
		}
	}
	return nil
}

// validActionID pins the action id shape: one segment of the dotted hook
// path, so a letter or underscore first, then letters, digits, underscore
// or dash, at most 64 bytes and never a dot.
func validActionID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c == '_':
		case i > 0 && (c >= '0' && c <= '9' || c == '-'):
		default:
			return false
		}
	}
	return true
}
func validateLoginFlow(pr *pooledRuntime, m Manifest) error {
	v, ok := pr.rt.Export("loginFlow")
	if !ok || !v.IsObject() {
		return fmt.Errorf("pluginrt: hook %q must be an object", "loginFlow")
	}
	methodV, err := pr.rt.Get(v, "method")
	if err != nil || !methodV.IsString() {
		return fmt.Errorf("pluginrt: hook %q requires a string method", "loginFlow")
	}
	method := strings.TrimSpace(methodV.AsString().GoString())
	if method == "" {
		return fmt.Errorf("pluginrt: hook %q requires a string method", "loginFlow")
	}
	// Every platform entry that declares a login method must name this
	// hook's method; an entry without one inherits the hook's word.
	declaredLogins := map[string]bool{}
	for _, e := range m.Platforms {
		if login := strings.TrimSpace(e.Login); login != "" {
			declaredLogins[login] = true
		}
	}
	if len(declaredLogins) > 0 && !declaredLogins[method] {
		return fmt.Errorf("pluginrt: manifest login %q does not match loginFlow.method %q", method, strings.Join(m.Kinds(), ","))
	}
	required := []string{"begin", "commit"}
	switch method {
	case "password":
		required = append(required, "submit")
	case "device", "browser":
		required = append(required, "poll")
	case "token":
		required = append(required, "importToken")
	case "code":
		required = append(required, "exchangeCode")
	}
	requiredSet := map[string]bool{}
	for _, member := range required {
		requiredSet[member] = true
	}
	for _, member := range []string{"begin", "poll", "submit", "commit", "exchangeCode", "importToken"} {
		mv, err := pr.rt.Get(v, member)
		if err != nil || mv.IsUndefined() || mv.IsNull() {
			if requiredSet[member] {
				return fmt.Errorf("pluginrt: loginFlow (method %s) missing required hook %q", method, member)
			}
			continue
		}
		if !mv.IsObject() || !mv.AsObject().IsCallable() {
			return fmt.Errorf("pluginrt: loginFlow hook %q must be a function", member)
		}
	}
	return nil
}

func checkAPIVersion(api string) error {
	s := strings.TrimSpace(api)
	if s == "" {
		return nil
	}
	s = strings.TrimPrefix(s, "^")
	s = strings.TrimPrefix(s, "~")
	major := s
	if i := strings.IndexAny(major, ".<>=! "); i >= 0 {
		major = major[:i]
	}
	if major == "" || major != "1" {
		return fmt.Errorf("pluginrt: unsupported manifest api %q (host speaks ^1)", api)
	}
	return nil
}

// readManifestExport JSON-round-trips the module's `manifest` export.
func readManifestExport(pr *pooledRuntime) (Manifest, bool, error) {
	var m Manifest
	v, ok := pr.rt.Export("manifest")
	if !ok || v.IsUndefined() || v.IsNull() {
		return m, false, nil
	}
	b, err := pr.rt.AppendJSON(nil, v)
	if err != nil {
		return m, true, fmt.Errorf("pluginrt: manifest export is not JSON: %w", err)
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return m, true, fmt.Errorf("pluginrt: manifest export: %w", err)
	}
	return m, true, nil
}

// compileGraph compiles entryPath and links its relative imports,
// resolving them against the importing file's directory. Bare
// specifiers (node_modules, URLs) are refused: plugins are single
// directories of JS/TS.
func (h *Host) compileGraph(ctx context.Context, entryPath string) (*moejs.Module, error) {
	cache := map[string]*moejs.Module{}
	var compileFile func(path string) (*moejs.Module, error)
	compileFile = func(path string) (*moejs.Module, error) {
		abs, err := filepath.Abs(path)
		if err != nil {
			return nil, err
		}
		if m, ok := cache[abs]; ok {
			return m, nil
		}
		src, err := os.ReadFile(abs)
		if err != nil {
			return nil, err
		}
		var m *moejs.Module
		if isTSFile(abs) {
			m, err = moejs.CompileTS(abs, string(src))
		} else if isJSFile(abs) {
			m, err = moejs.Compile(abs, string(src))
		} else {
			return nil, fmt.Errorf("pluginrt: unsupported module type %s", abs)
		}
		if err != nil {
			return nil, err
		}
		cache[abs] = m
		return m, nil
	}
	_ = ctx // compile itself is bounded by the caller's patience; see below
	entry, err := compileFile(entryPath)
	if err != nil {
		return nil, err
	}
	resolve := func(referrer moejs.Referrer, specifier string) (*moejs.Module, error) {
		if strings.Contains(specifier, "://") || strings.HasPrefix(specifier, "node:") {
			return nil, fmt.Errorf("pluginrt: import %q refused (bare/URL specifiers unsupported)", specifier)
		}
		base := filepath.Dir(referrer.Name())
		cand := specifier
		if !filepath.IsAbs(cand) {
			cand = filepath.Join(base, specifier)
		}
		for _, p := range resolveCandidates(cand) {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return compileFile(p)
			}
		}
		return nil, fmt.Errorf("pluginrt: cannot resolve import %q from %s", specifier, base)
	}
	return moejs.Link(entry, resolve)
}

func resolveCandidates(cand string) []string {
	out := []string{cand}
	for _, ext := range []string{".js", ".mjs", ".ts", ".mts"} {
		out = append(out, cand+ext)
	}
	for _, name := range []string{"index.js", "index.mjs", "index.ts", "index.mts"} {
		out = append(out, filepath.Join(cand, name))
	}
	return out
}

// newRuntime builds a runtime for e on its own event loop: installs the
// host global, the webapi globals (fetch through the host's controlled
// transport), and the JS helper bridges, then loads the module under a
// deadline. The loadCtx bounds the top level.
func (h *Host) newRuntime(ctx context.Context, e *entry, platformID string) (*pooledRuntime, error) {
	rt := moejs.NewRuntime(moejs.Options{MemoryLimit: h.opts.MemLimit})
	holder := &callHolder{host: h, entry: e, rt: rt}
	loop, err := eventloop.New(rt, eventloop.Options{})
	if err != nil {
		return nil, err
	}
	fail := func(err error) (*pooledRuntime, error) {
		loop.Terminate()
		return nil, err
	}
	if err := rt.SetGlobal("host", h.hostObject(holder)); err != nil {
		return fail(err)
	}
	// The web client mirrors the host fetch client's transport and timeout
	// but keeps standard redirect following: webapi runs the Allow hook on
	// every hop (including redirects), which is where the allowlist/SSRF
	// discipline lives now. The sabotaged CheckRedirect on h.client only
	// existed for the old manual-hop fetch.
	webClient := &http.Client{Timeout: h.client.Timeout}
	if h.client != nil {
		webClient.Transport = &controlledTransport{host: h, holder: holder}
	}
	api, err := webapi.Install(loop, webapi.Options{
		Client:  webClient,
		Allow:   holder.allowFetch,
		Context: context.Background(),
	})
	if err != nil {
		return fail(err)
	}
	helpers, err := installJSHelpers(rt)
	if err != nil {
		api.Close()
		return fail(err)
	}
	pr := &pooledRuntime{rt: rt, loop: loop, api: api, helpers: helpers, holder: holder, pool: e.poolFor(platformID)}
	loadCtx, cancel := context.WithTimeout(ctx, h.callTimeout())
	defer cancel()
	stop := context.AfterFunc(loadCtx, func() { loop.Interrupt(loadCtx.Err()) })
	err = loop.Run(func(rt *moejs.Runtime) error { return rt.Load(e.mod) })
	stop()
	if err != nil {
		pr.terminate()
		if errors.Is(err, moejs.ErrModulePending) {
			return nil, fmt.Errorf("pluginrt: top-level await is not supported: %w", err)
		}
		return nil, err
	}
	return pr, nil
}

// terminate tears down a discarded runtime's loop and webapi surface.
func (pr *pooledRuntime) terminate() {
	if pr.loop != nil {
		pr.loop.Terminate()
	}
	if pr.api != nil {
		pr.api.Close()
	}
}
