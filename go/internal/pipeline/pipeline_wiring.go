// Plugin-host wiring and three-axis routing resolution for Pipe
// (rewrite plan §5 pipeline row + §5.1 routing generalization).
//
// Two additions on top of the static Forward/ForwardStream slice:
//
//  1. ForwardViaPlugin / ForwardStreamViaPlugin: decode the client body
//     to ir.Request, build a plugin request JSON (model / input /
//     stream / tools / accountRef ...), POST the request re-encoded
//     for the plugin's upstream dialect to the upstream base the
//     manifest/target describes, then feed the upstream response body
//     through pluginrt.CallStream. The plugin's forwardStream hook
//     translates frames to ir.Events; the host sink here collects them
//     (non-stream) or passes them through (stream). Non-2xx upstream
//     replies stay *UpstreamError verbatim, never plugin-fed.
//
//  2. Catalog: published name -> []routing.Candidate resolved from,
//     in precedence order, an explicit Published map, enabled store
//     provider rows (store.ListProviders, read-only), and finally the
//     single static env fallback target. httpapi drives
//     routing.Select over these candidates with the forward call as
//     the run closure; DefaultRoutingSelector is the root-route
//     composition (fallback order + RootDegradeAll).
//
// TS correspondence: TS aggregate routing resolves a published model
// to (platform, account) targets and calls the platform's forward
// hook; the Go shapes here are the §5.1 Candidate/Selector engine
// applied at that same seam. The plugin reqJSON field names
// (model/input/stream/tools/accountRef) are this slice's forward
// plugin contract (pluginrt strm.go documents req as "plain JSON
// data"); no forward plugin exists in plugins/ yet, so the first
// real one is written against this shape.

package pipeline

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
	"agentfacade/internal/toolsearch"
)

// searcher resolves the Searcher for the intercept path, in order:
// explicit Pipe.Search field → FACADE_TOOLSEARCH env ("fake" |
// "off"/"" ) → nil (intercept disabled).
//
// Why the env fallback exists: cmd/server/main.go is outside this
// order's allowed-file list, so the binary cannot be taught a new
// Pipe field without breaking the boundary. The env default keeps
// the shipped binary's behavior EXACTLY as before this wiring (env
// unset → nil → zero-regression passthrough), while FACADE_TOOLSEARCH=
// fake wires FakeSearcher for the smoke/e2e placeholder the order
// requires. The field takes precedence when a future main.go sets
// it; the env branch is then dead. A real vendor replaces the "fake"
// arm at this single site.
func (p *Pipe) searcher() toolsearch.Searcher {
	if p != nil && p.Search != nil {
		return p.Search
	}
	if isFakeToolsearchEnv() {
		return toolsearch.FakeSearcher{}
	}
	return nil
}

// isFakeToolsearchEnv reports the placeholder opt-in: FACADE_TOOLSEARCH
// = "fake" (trimmed, case-insensitive). Any other value (including
// unset) leaves interception disabled.
func isFakeToolsearchEnv() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("FACADE_TOOLSEARCH")))
	return v == "fake"
}

// DefaultSearcher is the placeholder adapter this order wires:
// FakeSearcher (deterministic, offline). A real vendor adapter
// replaces it at the same call site when the vendor choice lands.
func DefaultSearcher() toolsearch.Searcher { return toolsearch.FakeSearcher{} }

// execSearch runs one intercepted Exec and returns the synthesized
// KSearch event. Searcher errors bubble wrapped (pipeline prefix);
// on success the event carries Text=query, Name=web_search, Hits.
func (p *Pipe) execSearch(ctx context.Context, req *ir.Request) (ir.Event, error) {
	var synth ir.Event
	sink := func(ev ir.Event) error { synth = ev; return nil }
	if err := toolsearch.Exec(ctx, p.searcher(), searchQueryOf(req), 0, sink); err != nil {
		return ir.Event{}, fmt.Errorf("pipeline: toolsearch exec: %w", err)
	}
	return synth, nil
}

// PluginHost is the slice of *pluginrt.Host the plugin forward path
// needs. *pluginrt.Host satisfies it directly.
type PluginHost interface {
	CallStream(ctx context.Context, pluginID string, reqJSON []byte, body io.Reader, sink func(ir.Event) error) error
	// CallForward runs the plugin's whole-request forward surface
	// (the plugin fetches upstream itself); ErrHookMissing when
	// the plugin exports no forward.
	CallForward(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (int, error)
	// CallForwardResult is CallForward plus the complete return reply
	// (status, queued, upstreamError facts).
	CallForwardResult(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (pluginrt.ForwardResult, error)
	// HasHook probes a plugin's static export list without
	// running anything (forward-existence decides UsePlugin).
	HasHook(pluginID, hook string) bool
	List() []pluginrt.Plugin
}

// ProviderLister is the read side of the store this slice needs.
// *store.Store satisfies it.
type ProviderLister interface {
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// PluginHookChecker answers whether a plugin exports a hook, without
// running it (*pluginrt.Host satisfies it). Candidates uses it to decide
// whether a platform row's plugin may take over inference requests.
type PluginHookChecker interface {
	HasHook(pluginID, hook string) bool
}

// AccountKeyReader reads one account's stored secret by id
// (*store.Store satisfies it via GetSecret). Candidates uses it to fill a
// no-plugin target's APIKey with the account's stored inference key.
type AccountKeyReader interface {
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
}

// ConfigReader is the read side of the settings table this slice needs
// (*store.Store satisfies it via ListConfigRows). Catalog resolves
// SESSION_HEADER (env > DB > "") from it once per Candidates build and
// stamps the parsed names onto every Target.
type ConfigReader interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
}

// Target is one concrete routing outcome: the (upstream, account)
// pair for one candidate. PluginID non-empty names the forward
// plugin kind; AccountRef is the account id handed to the plugin
// (pluginrt.WithAccount scopes host.store to it). BaseURL/Dialect
// describe where the upstream body comes from when the host fetches
// it for the plugin; empty BaseURL falls back to the plugin
// manifest's defaultBaseUrl, then to Pipe.Upstream.Base.
type Target struct {
	PluginID   string
	AccountRef string
	BaseURL    string
	Dialect    dialect.Dialect
	Path       string
	APIKey     string
	Weight     int
	// UpstreamModel is the aggregate target's upstream_model: the name the
	// upstream platform knows this published alias by. Non-empty makes the
	// forward rewrite the request's model to it (TS route.model =
	// target.upstreamModel); empty forwards the client's name verbatim.
	UpstreamModel string
	// Headers is the platform row's header templates, parsed from
	// platform.headers at Catalog construction time (TS
	// template?.headers). Nil = no platform row (env fallback).
	Headers []HeaderTemplate
	// PlatformLabel is the platform row's label for the missing-session
	// message (TS template?.label ?? route.platform); empty falls back
	// to the platform id.
	PlatformLabel string
	// AccountID is the account id for the x-account-id attribution header
	// (TS attributionHeaders). AccountRef already carries it on the
	// provider-row path; this field keeps the static path explicit.
	// AccountID is the account id for the x-account-id attribution header
	// (TS attributionHeaders). AccountRef already carries it on the
	// provider-row path; this field keeps the static path explicit.
	AccountID string
	// PlatformID is the owning platform's id for the missing-session log
	// and message (TS resolveForwardedHeaders platformId); Catalog fills
	// it from the provider row. Empty on env-fallback/static targets.
	PlatformID string
	// SessionCustom is the Catalog-stamped SESSION_HEADER names (env > DB),
	// appended after the built-in chain at extraction time. Nil on
	// static/env targets (env read fallback in the pipeline).
	SessionCustom []string
	// Label is the published alias the client asked for (TS route.label):
	// response events are rewritten back to it while the upstream received
	// UpstreamModel (TS route.model).
	Label string
	// Group is the owning platform id on an aggregate root target candidate.
	Group string
	// PlatformKind is the platform row's kind word ("openai"/"qoder"/...)
	// for usage_event.client (TS kindOf(template.kind)?.label ?? route.platform).
	PlatformKind string
	// AllowedHosts is the owning platform entry's fetch allowlist,
	// stamped at target build so plugin calls narrow host.http.fetch
	// to this row instead of the whole manifest union.
	AllowedHosts []string
	// PlatformDisabled marks a target whose platform row switch is off:
	// routing never builds one for serving, and the plugin forward
	// refuses it outright when a probe target reaches it.
	PlatformDisabled bool
	// Accounts are the platform's account candidates for a two-level
	// aggregate target (root target -> platform account policy -> account).
	Accounts []Target
	// NestedModel names the child published model when this candidate is a
	// nested target: Nested holds the child's expanded candidates and
	// NestedStrategy governs their order, so the parent's fallback over
	// nested children and the child's own fallback both run for real.
	NestedModel    string
	Nested         []Target
	NestedStrategy string
	// Unavailable, when non-nil, is the classified reason this target cannot
	// serve right now (TS routeInGroup platformUnavailable).
	Unavailable *ModelError
}

// UsePlugin reports whether this target should take the plugin
// path with the given host: a named plugin, a host to run it, the
// plugin actually registered on that host, AND the plugin exports
// the forward hook. A platform row whose PluginID has no registered
// plugin (a no-plugin platform) must NOT take the plugin path — it
// would fail plugin-not-found where the static forward could serve
// it (GAP-1). Registration is probe-only (host.List), so this stays
// cheap enough to ask per attempt.
//
// The forward-hook leg is what keeps a QUOTA-only plugin (one that
// exports quotaProbe/loginFlow but never forward — e.g. opencode-go)
// from taking over inference requests: ForwardViaPlugin would fetch
// the upstream through the plugin face against a path the plugin
// never rewrites, and the upstream's 404 passes through verbatim.
// Only a plugin that owns whole requests (the forward export) may
// sit in front of an inference request; a quota plugin's job ends at
// the probe surface.
//
// A registered-but-off plugin is not selected either (design §2.5):
// the selector skips the target outright instead of picking it and
// failing inside CallForward. The registry state is the same answer
// the plugin table gives (Host construction and SetPluginState keep
// them in step), so one check serves both.
func (t Target) UsePlugin(host PluginHost) bool {
	if t.PluginID == "" || host == nil {
		return false
	}
	for _, pl := range host.List() {
		if pl.Manifest.ID == t.PluginID {
			return pl.State != pluginrt.StateOff && host.HasHook(t.PluginID, "forward")
		}
	}
	return false
}

// Upstream renders the static-forward shape of this target, borrowing
// the client from def when the target carries none.
func (t Target) Upstream(def Upstream) Upstream {
	u := Upstream{Base: t.BaseURL, Dialect: t.Dialect, Path: t.Path, APIKey: t.APIKey, Client: def.Client, UpstreamModel: t.UpstreamModel,
		Forwarded: def.Forwarded, Headers: t.Headers, PlatformID: t.PlatformID, PlatformLabel: t.PlatformLabel, AccountID: t.AccountID, SessionCustom: t.SessionCustom}
	if u.Dialect == "" {
		u.Dialect = def.Dialect
	}
	if u.AccountID == "" {
		u.AccountID = t.AccountRef
	}
	return u
}

type targetCtxKey struct{}

// WithTarget binds the routing outcome to ctx so ForwardViaPlugin
// (whose fixed signature carries only pluginID/accountRef) can find
// the resolved base URL and upstream dialect.
func WithTarget(ctx context.Context, t Target) context.Context {
	return context.WithValue(ctx, targetCtxKey{}, t)
}

func targetFromContext(ctx context.Context) (Target, bool) {
	if ctx == nil {
		return Target{}, false
	}
	t, ok := ctx.Value(targetCtxKey{}).(Target)
	return t, ok
}

type pathModelCtxKey struct{}

// WithPathModel binds the model segment parsed from the client URL
// path (gemini: /google/v1beta/models/{model}:generateContent — the
// model is NOT in the request body, and the gemini decoder fills
// ir.Request.Model only from body["model"], see dialect/gemini.go
// DecodeRequest). The httpapi gemini entry sets it; pipeline's
// decode sites backfill req.Model from it when the body carried
// none, so routing/plugin model picking sees the path model without
// rewriting the client's wire body. Empty/absent → no backfill
// (every other entry is byte-identical to before).
func WithPathModel(ctx context.Context, model string) context.Context {
	if strings.TrimSpace(model) == "" {
		return ctx
	}
	return context.WithValue(ctx, pathModelCtxKey{}, model)
}

func pathModelFromContext(ctx context.Context) (string, bool) {
	if ctx == nil {
		return "", false
	}
	v, ok := ctx.Value(pathModelCtxKey{}).(string)
	return v, ok && strings.TrimSpace(v) != ""
}

// backfillPathModel fills req.Model from the ctx path model when the
// decoded body carried none (gemini path-carried model). A body model
// always wins — the backfill never overrides what the client sent.
func backfillPathModel(ctx context.Context, req *ir.Request) {
	if req == nil || req.Model != "" {
		return
	}
	if m, ok := pathModelFromContext(ctx); ok {
		req.Model = m
	}
}

// DefaultRoutingSelector is the root-route composition: fallback
// order (weight order, fall through) with every failure kind
// degrading except client-gone (routing.RootDegradeAll).
func DefaultRoutingSelector() routing.Selector {
	return routing.Selector{Order: routing.OrderFallback, Degrade: routing.RootDegradeAll, Affinity: routing.AffinityOff}
}

// platformRowOfProvider rebuilds the platform-row shape protocol
// resolution reads from an account row's joined platform fields.
func platformRowOfProvider(r store.ProviderRow) store.PlatformRow {
	return store.PlatformRow{
		RouteAddress:    r.Platform,
		Kind:            r.Kind,
		PluginID:        r.PluginID,
		BaseURL:         r.BaseURL,
		Bases:           r.Bases,
		DefaultProtocol: r.DefaultProtocol,
		Enabled:         r.PlatformEnabledOrDefault(),
	}
}

// applyResolvedProtocol stamps one target's base URL and dialect from
// the platform row's protocol resolution for modelID ("" resolves the
// platform default). A resolution error keeps the legacy row fields so
// a damaged bases map degrades to the pre-decoupling address instead
// of stranding the target without an upstream.
func applyResolvedProtocol(t *Target, plat store.PlatformRow, overrides []store.OverrideRow, modelID string) {
	res, err := store.ResolvePlatformProtocolForModel(plat, overrides, modelID)
	if err != nil {
		t.BaseURL = plat.BaseURL
		t.Dialect = dialect.Dialect(store.ProtocolDialect(plat.Kind))
		return
	}
	t.BaseURL = res.BaseURL
	t.Dialect = dialect.Dialect(res.Dialect)
}

// platformContextOf builds the pluginrt platform binding for one
// target: the row identity the plugin sees through host.platform().
func platformContextOf(t Target) *pluginrt.PlatformContext {
	return &pluginrt.PlatformContext{
		PlatformID:   t.PlatformID,
		Kind:         t.PlatformKind,
		Label:        t.PlatformLabel,
		BaseURL:      t.BaseURL,
		AllowedHosts: append([]string(nil), t.AllowedHosts...),
		Enabled:      !t.PlatformDisabled,
	}
}

// platformContextOfTarget reads the ctx-bound target's platform
// context, or nil when the caller bound no target.
func platformContextOfTarget(ctx context.Context) *pluginrt.PlatformContext {
	tgt, ok := targetFromContext(ctx)
	if !ok {
		return nil
	}
	return platformContextOf(tgt)
}

// Catalog resolves a published name to routing candidates.
// Precedence: Published[published] (exact, then the platform-prefix
// form before the first "/") -> enabled store provider rows ->
// Fallback (the single env static target).
type Catalog struct {
	// Published is the env/static fallback map, set once at assembly.
	// Seeded entries (platform rows' model catalogues) live in the
	// refreshable holder below; publishedOf merges fallback + seed,
	// fallback winning a key collision (static assembly wiring stays
	// more specific than directory data).
	Published map[string][]Target
	// seeded holds the directory-seeded Published map. Rebuilt whole
	// on every catalogue write-back and swapped atomically — readers
	// (Candidates, /v1/models) take no lock and never see a
	// half-rebuilt map.
	seeded    atomic.Value // map[string][]Target
	Providers ProviderLister
	// Hooks, when set, answers whether a plugin exports a hook (forward
	// existence decides whether a platform row takes the plugin forward
	// path). Nil → every platform row takes the static path.
	Hooks PluginHookChecker
	// Keys, when set, reads one account's stored inference key so a
	// no-plugin platform row forwards with the account's real key
	// instead of an empty Authorization header. Nil → APIKey stays empty.
	Keys AccountKeyReader
	// Config, when set, reads config overrides (ListConfigRows) so the
	// Candidates construction can resolve SESSION_HEADER (env > DB > "")
	// and stamp it onto every Target — the forward path must not re-read
	// env per request. Nil → env-only resolution.
	Config ConfigReader
	// Aggregates, when set, reads the published-model tables
	// (aggregate_model/aggregate_target — TS aggregateModels()).
	// *store.Store satisfies it; main.go passes the store. Nil → no
	// aggregate lookup (static Published + seeded + env-only resolution).
	Aggregates AggregateLister
	// Platforms, when set, answers whether the store-backed platform
	// directory has rows (env-only fallback + root /v1/models empty-list
	// detection). *store.Store satisfies it.
	Platforms PlatformLister
	Fallback  *Target
	// Policies/Cache/Cooldowns are optional read faces for aggregate
	// routing (platform account policy, expiry_first balance ranking,
	// cooling detection). When nil they fall back to Providers when that
	// implements the interface (the store does).
	Policies  PlatformPolicyReader
	Cache     CacheReader
	Cooldowns CooldownLister
	// Pins reads platform_pin rows (TS pins.ts pinned map persisted):
	// expiry_first leads with the pinned account. *store.Store satisfies it.
	Pins PinLister
	// Overrides reads platform_model_override rows so aggregate routing uses
	// the computed catalog (row + declared + user overrides), never raw
	// platform row JSON alone. *store.Store satisfies it; when nil,
	// Platforms is type-asserted against the same interface.
	Overrides OverrideLister
	// Now overrides the wall clock for schedule matching (tests pin it).
	// Nil means time.Now, judged in that instant's own location.
	Now func() time.Time
}

func (c *Catalog) now() time.Time {
	if c != nil && c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Catalog) overrideLister() OverrideLister {
	if c == nil {
		return nil
	}
	if c.Overrides != nil {
		return c.Overrides
	}
	if ol, ok := c.Platforms.(OverrideLister); ok {
		return ol
	}
	return nil
}

// SetSeededPublished replaces the seeded Published map whole (built by
// the caller outside any lock). An empty/nil map clears the seed.
func (c *Catalog) SetSeededPublished(m map[string][]Target) {
	if m == nil {
		m = map[string][]Target{}
	}
	c.seeded.Store(m)
}

// SeededPublished returns the current seeded map (nil when never seeded).
func (c *Catalog) SeededPublished() map[string][]Target {
	if c == nil {
		return nil
	}
	if v := c.seeded.Load(); v != nil {
		return v.(map[string][]Target)
	}
	return nil
}

// publishedOf resolves one published name: the static fallback map
// first (exact wiring), then the seeded map.
func (c *Catalog) publishedOf(name string) ([]Target, bool) {
	if ts, ok := c.Published[name]; ok && len(ts) > 0 {
		return ts, true
	}
	if ts, ok := c.SeededPublished()[name]; ok && len(ts) > 0 {
		return ts, true
	}
	return nil, false
}

// PublishedNames lists every published name (static fallback + seeded,
// deduped, sorted) — the /v1/models surface's name source.
func (c *Catalog) PublishedNames() []string {
	set := map[string]bool{}
	for k := range c.Published {
		set[k] = true
	}
	for k := range c.SeededPublished() {
		set[k] = true
	}
	return slices.Sorted(maps.Keys(set))
}

func targetsToCandidates(targets []Target) []routing.Candidate {
	out := make([]routing.Candidate, 0, len(targets))
	for _, t := range targets {
		var id string
		if t.NestedModel != "" {
			// Nested candidate: the child id is the identity, distinct
			// children must never collapse onto one empty candidate id.
			id = "@model/" + t.NestedModel
		} else if t.Group != "" && t.UpstreamModel != "" {
			// Root aggregate candidate: ID is `${group}/${upstreamModel}`,
			// weight is the target weight (<=0 keeps its meaning: balance
			// excludes it, weight order puts it last).
			id = t.Group + "/" + t.UpstreamModel
		} else {
			id = t.PluginID + "/" + t.AccountRef
			if strings.TrimSpace(id) == "/" {
				id = t.BaseURL
			}
		}
		out = append(out, routing.Candidate{ID: id, Weight: t.Weight, Payload: t})
	}
	return out
}

// TargetsToCandidates is targetsToCandidates for callers expanding a
// nested candidate inside the request path (httpapi).
func TargetsToCandidates(targets []Target) []routing.Candidate {
	return targetsToCandidates(targets)
}

// ErrUnknownModel is returned when a published model name cannot be
// resolved by the catalog. Callers (httpapi) must surface it as a
// client error, not as an upstream/static fallback.
var ErrUnknownModel = errors.New("pipeline: unknown model")

// Resolved is one catalog resolution: the candidates in try-order plus,
// when the name is a published aggregate model, the strategy that
// governs their selection (TS AggregateEntry.strategy). Strategy is
// empty for catalog/seeded/static targets — the caller keeps its own
// assembled selector for those.
type Resolved struct {
	Candidates []routing.Candidate
	Strategy   string
}

// AggregateLister is the published-model read face this slice needs
// (aggregate_model + aggregate_target, TS aggregateModels()).
// *store.Store satisfies it.
type AggregateLister interface {
	ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
	GetAggregateModel(ctx context.Context, id string) (store.AggregateModelRow, bool, error)
}

// PlatformLister is the platform-directory read face used for the
// env-only detection (no platform rows = nothing directory-published).
// *store.Store satisfies it.
type PlatformLister interface {
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
}

// Resolve builds the candidate list for one published name, with the
// aggregate strategy when the name is a published aggregate model.
//
// A store-backed aggregate catalogue is the root route's source of truth:
// unpublished names are unknown (404, zero upstream). Platform-prefix form
// ("platform/model") keeps the seeded/directory lookup, the pure-env shape
// keeps the single env fallback, and an unwired aggregate face (no store)
// keeps the legacy explicit Published/seeded assembly.
func (c *Catalog) Resolve(ctx context.Context, published string) (Resolved, error) {
	if c == nil {
		return Resolved{}, fmt.Errorf("%w: %q", ErrUnknownModel, published)
	}
	name := strings.TrimSpace(published)
	if name == "" {
		return Resolved{}, fmt.Errorf("%w: %q", ErrUnknownModel, published)
	}
	if c.Aggregates != nil {
		targets, strategy, err := c.aggregateTargets(ctx, name)
		if err != nil {
			return Resolved{}, err
		}
		if len(targets) > 0 {
			return Resolved{Candidates: targetsToCandidates(targets), Strategy: strategy}, nil
		}
	}
	prefixForm := strings.Contains(name, "/")
	if prefixForm {
		if targets, ok := c.Published[name]; ok && len(targets) > 0 {
			return Resolved{Candidates: targetsToCandidates(targets)}, nil
		}
		if targets, ok := c.SeededPublished()[name]; ok && len(targets) > 0 {
			return Resolved{Candidates: targetsToCandidates(targets)}, nil
		}
		if i := strings.Index(name, "/"); i > 0 {
			if targets, ok := c.publishedOf(name[:i]); ok && len(targets) > 0 {
				return Resolved{Candidates: targetsToCandidates(targets)}, nil
			}
		}
		return Resolved{}, fmt.Errorf("%w: %q", ErrUnknownModel, published)
	}
	// Legacy explicit assembly / seeded platform directory (platform-prefix
	// routing and the binary's seeded platform catalogue keep working).
	if targets, ok := c.Published[name]; ok && len(targets) > 0 {
		return Resolved{Candidates: targetsToCandidates(targets)}, nil
	}
	if targets, ok := c.SeededPublished()[name]; ok && len(targets) > 0 {
		return Resolved{Candidates: targetsToCandidates(targets)}, nil
	}
	if c.Fallback != nil && c.envOnlyRouting(ctx) {
		return Resolved{Candidates: targetsToCandidates([]Target{*c.Fallback})}, nil
	}
	if c.Aggregates != nil {
		// Root route: the aggregate catalogue is the published list. A name
		// missing there is genuinely unknown (zero upstream, 404 TS shape).
		return Resolved{}, unknownModelError(name)
	}
	return Resolved{}, fmt.Errorf("%w: %q", ErrUnknownModel, published)
}

// Candidates is Resolve without the strategy (callers that only need
// the candidate list).
func (c *Catalog) Candidates(ctx context.Context, published string) ([]routing.Candidate, error) {
	r, err := c.Resolve(ctx, published)
	return r.Candidates, err
}

// aggregateTargets resolves one published aggregate model to root target
// candidates (TS handle/aggregate.ts candidates): each candidate is a
// target (group + upstreamModel, ID `${group}/${upstreamModel}`, weight =
// target weight) carrying the platform's account targets for the second
// level selection. Platform availability is classified like TS
// entry.ts/findAggregate: published-but-unusable answers 400
// publishedModelUnavailable, empty catalogue 503 catalogueNotReady,
// cooling targets answer 402/503 platformUnavailable when attempted.
func (c *Catalog) aggregateTargets(ctx context.Context, name string) ([]Target, string, error) {
	if c == nil || c.Aggregates == nil {
		return nil, "", nil
	}
	m, found, err := c.Aggregates.GetAggregateModel(ctx, name)
	if err != nil {
		return nil, "", gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q: %w", name, err))
	}
	if !found || !m.Enabled {
		return nil, "", nil
	}
	strategy := m.Strategy
	switch strategy {
	case "single", "fallback", "balance", "schedule":
	default:
		return nil, "", &ModelError{
			Status:  500,
			Type:    "api_error",
			Message: fmt.Sprintf("unknown selection strategy: %q", strategy),
		}
	}
	var rows []store.ProviderRow
	if c.Providers != nil {
		rows, err = c.Providers.ListProviders(ctx)
		if err != nil {
			return nil, "", gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q providers: %w", name, err))
		}
	}
	byPlatform := map[string][]store.ProviderRow{}
	for _, r := range rows {
		byPlatform[r.Platform] = append(byPlatform[r.Platform], r)
	}
	platByID := map[string]store.PlatformRow{}
	hasPlatforms := c.Platforms != nil
	if hasPlatforms {
		plats, perr := c.Platforms.ListPlatforms(ctx)
		if perr != nil {
			return nil, "", gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q platforms: %w", name, perr))
		}
		for _, p := range plats {
			platByID[p.RouteAddress] = p
		}
	}
	cooldowns := map[string]int64{}
	if cl := c.cooldownLister(); cl != nil {
		cds, cerr := cl.ListCooldowns(ctx)
		if cerr != nil {
			// Never silently treat an unreadable cooldown table as "nothing is
			// cooling": that would dispatch to a cooling account.
			return nil, "", gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q cooldowns: %w", name, cerr))
		}
		for _, cd := range cds {
			cooldowns[cd.ProviderID] = cd.UntilMs
		}
	}
	now := nowMs()
	declaredByPlatform := map[string][]string{}
	modelsByID := map[string]store.AggregateModelRow{}
	if c.Aggregates != nil {
		allModels, lerr := c.Aggregates.ListAggregateModels(ctx)
		if lerr != nil {
			return nil, "", gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q declared models: %w", name, lerr))
		}
		for _, am := range allModels {
			modelsByID[am.ID] = am
		}
		declaredByPlatform = declaredByPlatformOf(allModels)
	}
	r := &aggResolver{
		c: c, byPlatform: byPlatform, platByID: platByID, hasPlatforms: hasPlatforms,
		cooldowns: cooldowns, now: now, modelsByID: modelsByID,
		declaredByPlatform: declaredByPlatform, overridesByGroup: map[string][]store.OverrideRow{},
	}
	targets, _, unreachable, emptyCatalog, ferr := r.expandModel(ctx, m, name, []string{m.ID}, 0)
	if ferr != nil {
		return nil, strategy, ferr
	}
	if len(targets) > 0 {
		return targets, strategy, nil
	}
	if len(emptyCatalog) > 0 {
		return nil, strategy, catalogueNotReadyError(emptyCatalog)
	}
	if len(unreachable) == 1 {
		u := unreachable[0]
		return nil, strategy, platformStateError(u.platform, u.state, u.untilMs)
	}
	if len(unreachable) > 0 {
		return nil, strategy, publishedModelUnavailableError(name, unreachable)
	}
	return nil, strategy, nil
}

// declaredByPlatformOf lists the upstream model ids each platform must
// be treated as declaring, under the same effective-target caliber the
// catalog faces use: only enabled models count, only direct targets
// count, and a schedule model counts its rules plus fallback while its
// stored targets are ignored because routing never reads them
func declaredByPlatformOf(models []store.AggregateModelRow) map[string][]string {
	out := map[string][]string{}
	for _, am := range models {
		if !am.Enabled {
			continue
		}
		var targets []store.AggregateTargetRow
		if am.Strategy == "schedule" {
			for _, r := range am.ScheduleRules {
				targets = append(targets, r.Target)
			}
			if am.ScheduleFallback != nil {
				targets = append(targets, *am.ScheduleFallback)
			}
		} else {
			targets = am.Targets
		}
		for _, t := range targets {
			if !t.Enabled || t.TargetModel != "" || t.Group == "" || t.UpstreamModel == "" {
				continue
			}
			out[t.Group] = appendUniqueString(out[t.Group], t.UpstreamModel)
		}
	}
	return out
}

// aggResolver carries the store reads aggregateTargets already paid for so
// nested expansion does not re-list providers, platforms or models.
// label is always the top-level published id: usage and response labels
// keep naming what the client asked for, never an inner model.
type aggResolver struct {
	c                  *Catalog
	byPlatform         map[string][]store.ProviderRow
	platByID           map[string]store.PlatformRow
	hasPlatforms       bool
	cooldowns          map[string]int64
	now                int64
	modelsByID         map[string]store.AggregateModelRow
	declaredByPlatform map[string][]string
	overridesByGroup   map[string][]store.OverrideRow
}

// expandModel expands one model (top or nested child) into candidates.
// chain holds the model ids from the top to this model inclusive and is
// the cycle guard; depth counts nested hops from the top. A cycle or an
// over-deep chain is a fatal resolve error, never a silent skip, because
// the client would otherwise get a misleading unreachable answer.
func (r *aggResolver) expandModel(ctx context.Context, m store.AggregateModelRow, label string, chain []string, depth int) ([]Target, string, []unreachablePlatform, []string, error) {
	strategy := m.Strategy
	switch strategy {
	case "single", "fallback", "balance", "schedule":
	default:
		return nil, strategy, nil, nil, &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("unknown selection strategy: %q", strategy)}
	}
	effective := m.Targets
	if strategy == "schedule" {
		// Schedule models route only through rules plus fallback, so
		// legacy stored group targets never carry traffic here
		sel, _, ok := SelectAvailableScheduleTarget(m.ScheduleRules, m.ScheduleFallback, r.c.now(), r.scheduleTargetAvailable)
		if !ok {
			diag, hasDiag := r.scheduleUnavailableDiag(m)
			if !hasDiag {
				return nil, strategy, nil, nil, &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("schedule model %q has no fallback target", m.ID)}
			}
			// Every candidate is unavailable, so the chosen candidate
			// only carries its existing unavailable diagnosis downstream
			sel = diag
		}
		effective = []store.AggregateTargetRow{sel}
	}
	var targets []Target
	var unreachable []unreachablePlatform
	var emptyCatalog []string
	for _, t := range effective {
		if !t.Enabled {
			continue
		}
		if t.TargetModel != "" {
			childTargets, cerr := r.expandNested(ctx, t, label, chain, depth, &unreachable, &emptyCatalog)
			if cerr != nil {
				return nil, strategy, unreachable, emptyCatalog, cerr
			}
			if childTargets != nil {
				targets = append(targets, *childTargets)
			}
			continue
		}
		root, diag := r.directTarget(ctx, t, label)
		if diag != nil {
			if diag.emptyCatalog {
				emptyCatalog = appendUniqueString(emptyCatalog, diag.platform)
			} else if diag.unreachable {
				unreachable = append(unreachable, unreachablePlatform{platform: diag.platform, state: diag.state, untilMs: diag.untilMs})
			}
			continue
		}
		if root != nil {
			targets = append(targets, *root)
		}
	}
	targets = filterUnavailableForStrategy(targets, strategy)
	return targets, strategy, unreachable, emptyCatalog, nil
}

// targetServable reports whether a target can reach a real upstream call:
// a classified Unavailable leaf cannot, and a nested wrapper is servable
// only when at least one child is, because trying a wrapper whose children
// are all unavailable would still end at a classified error
func targetServable(t Target) bool {
	if t.Unavailable != nil {
		return false
	}
	if len(t.Nested) > 0 {
		for _, c := range t.Nested {
			if targetServable(c) {
				return true
			}
		}
		return false
	}
	return true
}

// filterUnavailableForStrategy drops classified-unavailable targets under
// the degrading root strategies (balance / fallback) when a servable target
// exists, because degrading onto one would swallow the servable target's
// real upstream error behind the unavailable target's classified error and
// record a failure against a platform that was never going to be called
// When nothing is servable every target stays, so the classified error
// still answers the request with zero upstream calls instead of falling
// through to an unknown-model answer
// Single and schedule keep their targets untouched because their semantics
// are exactly "this target's classified error is the answer"
func filterUnavailableForStrategy(targets []Target, strategy string) []Target {
	if strategy != "balance" && strategy != "fallback" {
		return targets
	}
	anyServable := false
	for _, t := range targets {
		if targetServable(t) {
			anyServable = true
			break
		}
	}
	if !anyServable {
		return targets
	}
	out := make([]Target, 0, len(targets))
	for _, t := range targets {
		if targetServable(t) {
			out = append(out, t)
		}
	}
	return out
}

// scheduleTargetAvailable reports whether a schedule target can carry
// traffic at selection time: the target itself must be enabled and, for a
// nested target, the child model must have at least one reachable
// enabled leaf target
func (r *aggResolver) scheduleTargetAvailable(t store.AggregateTargetRow) bool {
	return r.scheduleTargetReachable(t, map[string]bool{}, 0)
}

// scheduleTargetReachable recurses into nested children over their
// effective targets, mirroring the catalog-side modelHasUsableTarget
// caliber but judging reachability from configuration alone so runtime
// platform cooling never pre-empts the fallback chain at selection
// time. A schedule child is judged by the target it would select at
// now, since a non-matching rule leaf can never carry traffic then.
// Cycles and over-deep chains report unavailable instead of looping
func (r *aggResolver) scheduleTargetReachable(t store.AggregateTargetRow, visited map[string]bool, depth int) bool {
	if !t.Enabled {
		return false
	}
	if t.TargetModel == "" {
		// A direct leaf is config-reachable as soon as it is enabled;
		// platform state is classified during expansion so its
		// diagnosis can still surface downstream
		return true
	}
	if depth+1 > MaxNestDepth {
		return false
	}
	child, ok := r.modelsByID[t.TargetModel]
	if !ok || !child.Enabled {
		return false
	}
	if visited[child.ID] {
		return false
	}
	visited[child.ID] = true
	defer delete(visited, child.ID)
	if child.Strategy == "schedule" {
		_, _, selected := SelectAvailableScheduleTarget(child.ScheduleRules, child.ScheduleFallback, r.c.now(), func(ct store.AggregateTargetRow) bool {
			return r.scheduleTargetReachable(ct, visited, depth+1)
		})
		return selected
	}
	for _, ct := range child.Targets {
		if r.scheduleTargetReachable(ct, visited, depth+1) {
			return true
		}
	}
	return false
}

// scheduleUnavailableDiag picks the candidate whose existing diagnosis
// should surface when every schedule candidate is unavailable: the
// fallback when it can carry a diagnosis, otherwise the last matching
// rule that can. A disabled target is skipped during expansion and can
// never carry a diagnosis, so it must not swallow one, while an
// enabled nested target naming a disabled or missing child still
// carries its child-named diagnosis downstream
func (r *aggResolver) scheduleUnavailableDiag(m store.AggregateModelRow) (store.AggregateTargetRow, bool) {
	canCarryDiag := func(t store.AggregateTargetRow) bool {
		return t.Enabled
	}
	if m.ScheduleFallback != nil && canCarryDiag(*m.ScheduleFallback) {
		return *m.ScheduleFallback, true
	}
	now := r.c.now()
	for i := len(m.ScheduleRules) - 1; i >= 0; i-- {
		rule := m.ScheduleRules[i]
		if ScheduleRuleMatches(rule, now) && canCarryDiag(rule.Target) {
			return rule.Target, true
		}
	}
	return store.AggregateTargetRow{}, false
}

type directDiag struct {
	platform     string
	state        string
	untilMs      int64
	unreachable  bool
	emptyCatalog bool
}

func (r *aggResolver) expandNested(ctx context.Context, t store.AggregateTargetRow, label string, chain []string, depth int, unreachable *[]unreachablePlatform, emptyCatalog *[]string) (*Target, error) {
	childID := t.TargetModel
	for _, id := range chain {
		if id == childID {
			return nil, &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("nested model cycle detected: %s -> %s", strings.Join(chain, " -> "), childID)}
		}
	}
	if depth+1 > MaxNestDepth {
		return nil, &ModelError{Status: 500, Type: "api_error", Message: fmt.Sprintf("nested model depth exceeds %d at %q", MaxNestDepth, childID)}
	}
	child, ok := r.modelsByID[childID]
	if !ok || !child.Enabled {
		// A missing or disabled child still occupies its slot: the
		// parent's own degrade order decides whether the failure
		// surfaces or the next target takes over.
		return &Target{
			NestedModel: childID,
			Weight:      int(t.Weight),
			Label:       label,
			Unavailable: &ModelError{Status: 400, Type: "invalid_request_error", Message: fmt.Sprintf("nested model %q is not available", childID), Hint: "嵌套的主路由目标不存在或已停用。在面板里确认它还在并已启用。"},
		}, nil
	}
	childChain := append(append([]string(nil), chain...), childID)
	childTargets, childStrategy, childUnreachable, childEmpty, ferr := r.expandModel(ctx, child, label, childChain, depth+1)
	if ferr != nil {
		return nil, ferr
	}
	*unreachable = append(*unreachable, childUnreachable...)
	for _, p := range childEmpty {
		*emptyCatalog = appendUniqueString(*emptyCatalog, p)
	}
	if len(childTargets) == 0 {
		return nil, nil
	}
	return &Target{NestedModel: childID, Nested: childTargets, NestedStrategy: childStrategy, Weight: int(t.Weight), Label: label}, nil
}

func (r *aggResolver) directTarget(ctx context.Context, t store.AggregateTargetRow, label string) (*Target, *directDiag) {
	group := t.Group
	var plat store.PlatformRow
	platPtr := &plat
	if r.hasPlatforms {
		row, ok := r.platByID[group]
		if !ok {
			return nil, nil
		}
		plat = row
	} else {
		kind := ""
		for _, p := range r.byPlatform[group] {
			if p.Kind != "" {
				kind = p.Kind
				break
			}
		}
		plat = store.PlatformRow{RouteAddress: group, Kind: kind}
	}
	provs := r.byPlatform[group]
	if r.hasPlatforms && !plat.Enabled {
		// The row switch is off: the platform serves nothing even
		// though its accounts look usable.
		return nil, &directDiag{platform: group, state: stateAccountsOff, unreachable: true}
	}
	avail := r.c.platformAvailabilityOf(ctx, platPtr, provs, r.cooldowns, r.now)
	switch avail.state {
	case stateReady, stateCooling, stateOutOfCredits:
		overrides, ok := r.overridesByGroup[group]
		if !ok {
			if ol := r.c.overrideLister(); ol != nil {
				var oerr error
				overrides, oerr = ol.ListOverrides(ctx, group)
				if oerr != nil {
					return &Target{Group: group, UpstreamModel: t.UpstreamModel, Weight: int(t.Weight), Label: label, PlatformLabel: group, PlatformKind: plat.Kind, Unavailable: gatewayInternalError(fmt.Errorf("pipeline: aggregate model %q overrides %q: %w", label, group, oerr))}, nil
				}
			}
		}
		r.overridesByGroup[group] = overrides
		if len(platformCatalogIDs(plat, overrides, r.declaredByPlatform[group])) == 0 {
			return nil, &directDiag{platform: group, emptyCatalog: true}
		}
		var root *Target
		if avail.state == stateOutOfCredits {
			root = &Target{
				Group:         group,
				UpstreamModel: t.UpstreamModel,
				Weight:        int(t.Weight),
				Label:         label,
				PlatformLabel: group,
				PlatformKind:  plat.Kind,
				Unavailable:   platformStateError(group, avail.state, avail.untilMs),
			}
		} else {
			var rerr error
			root, rerr = r.c.aggregateRootTarget(ctx, label, group, t, avail, plat, overrides)
			if rerr != nil {
				// The caller turns a nil root plus this diag into the
				// classified error via the unreachable path is wrong for
				// gateway faults, so surface them as a 500 target.
				root = &Target{Group: group, UpstreamModel: t.UpstreamModel, Weight: int(t.Weight), Label: label, PlatformLabel: group, PlatformKind: plat.Kind, Unavailable: rerrToModelError(rerr)}
			}
		}
		if root == nil {
			return nil, nil
		}
		root.PlatformKind = plat.Kind
		return root, nil
	case stateMissingPlatform:
		return nil, nil
	default:
		return nil, &directDiag{platform: group, state: avail.state, untilMs: avail.untilMs, unreachable: true}
	}
}

func rerrToModelError(err error) *ModelError {
	if me, ok := err.(*ModelError); ok {
		return me
	}
	return gatewayInternalError(err)
}

// aggregateRootTarget builds one root target after platform availability is
// judged: single keeps TS semantics (heaviest serving account only, no
// silent switch — cooling/spent/unreadable answer their classified error),
// fallback/expiry_first carry only usable accounts (enabled + ok credential +
// not spent + not cooling); an all-unusable platform carries Unavailable so
// the root route classifies the error without any upstream call.
func (c *Catalog) aggregateRootTarget(ctx context.Context, name, group string, t store.AggregateTargetRow, avail platformAvailability, plat store.PlatformRow, overrides []store.OverrideRow) (*Target, error) {
	policy, err := c.PlatformPolicyOf(ctx, group)
	if err != nil {
		if me, ok := err.(*ModelError); ok {
			return nil, me
		}
		return nil, gatewayInternalError(err)
	}
	var chosen []accountJudgement
	var unavailable *ModelError
	switch policy {
	case "single":
		if len(avail.serving) == 0 {
			unavailable = platformStateError(group, avail.state, avail.untilMs)
			break
		}
		only := avail.serving[0]
		switch {
		case only.coolingUntil > nowMs():
			unavailable = coolingError(only.row.ID, only.coolingUntil, false)
		case only.spent:
			unavailable = accountSpentError(group, only.row.ID, only.spentUntil)
		case only.verdict != verdictOK:
			unavailable = credentialFaultError(group, stateCredentialUnknown, 503)
		default:
			chosen = []accountJudgement{only}
		}
	case "fallback", "expiry_first":
		if len(avail.usable) == 0 {
			unavailable = platformStateError(group, avail.state, avail.untilMs)
		} else {
			chosen = avail.usable
		}
	default:
		return nil, &ModelError{Status: 500, Type: "api_error", Message: "unknown platform policy: " + policy}
	}
	if len(chosen) == 0 {
		if unavailable == nil {
			unavailable = platformStateError(group, avail.state, avail.untilMs)
		}
		return &Target{
			Group:         group,
			UpstreamModel: t.UpstreamModel,
			Weight:        int(t.Weight),
			Label:         name,
			PlatformLabel: group,
			Unavailable:   unavailable,
		}, nil
	}
	rows := make([]store.ProviderRow, 0, len(chosen))
	for _, j := range chosen {
		rows = append(rows, j.row)
	}
	accounts := c.TargetsForProviders(ctx, rows)
	if len(accounts) == 0 {
		return nil, nil
	}
	for i := range accounts {
		accounts[i].UpstreamModel = t.UpstreamModel
		// The upstream model is only known here, so the per-model
		// protocol override resolves now instead of at target build.
		applyResolvedProtocol(&accounts[i], plat, overrides, t.UpstreamModel)
		accounts[i].Label = name
	}
	return &Target{
		Group:         group,
		UpstreamModel: t.UpstreamModel,
		Weight:        int(t.Weight),
		Label:         name,
		Accounts:      accounts,
		PlatformLabel: group,
	}, nil
}

func appendUniqueString(list []string, v string) []string {
	if slices.Contains(list, v) {
		return list
	}
	return append(list, v)
}

// envOnlyRouting reports the pure-env shape (2026-12-15 口径, the ONLY
// case the static env fallback serves): nothing published anywhere and
// no store-backed directory — no Providers at all, or a store whose
// platform table is empty. A Providers face that cannot answer the
// platform question (a bare lister) counts as NOT env-only: fail loud
// on unknown names instead of silently routing to the env upstream.
func (c *Catalog) envOnlyRouting(ctx context.Context) bool {
	if len(c.Published) > 0 || len(c.SeededPublished()) > 0 {
		return false
	}
	if c.Aggregates != nil {
		if rows, err := c.Aggregates.ListAggregateModels(ctx); err != nil || len(rows) > 0 {
			return false
		}
	}
	if c.Providers == nil {
		return true
	}
	if c.Platforms == nil {
		return false
	}
	plats, err := c.Platforms.ListPlatforms(ctx)
	return err == nil && len(plats) == 0
}

// DirectoryEmpty reports whether the store-backed platform directory
// has no rows at all (the env-only gateway shape). The root /v1/models
// keeps the honest empty list in that shape instead of TS's
// no-published-models 404 — the TS root route has no env mode to be
// honest about. An unwired Platforms face (nil) also counts as empty: a
// catalog without the platform face has nothing to list.
func (c *Catalog) DirectoryEmpty(ctx context.Context) bool {
	if c == nil || c.Platforms == nil {
		return true
	}
	plats, err := c.Platforms.ListPlatforms(ctx)
	return err == nil && len(plats) == 0
}

// SessionKeyOf resolves the request's session id the way extraction
// does everywhere (built-in chain + SESSION_HEADER custom names, then
// the body fallbacks) — the balance strategy's rendezvous key
// (TS extractSessionKey). ok=false means the request carries none.
func (c *Catalog) SessionKeyOf(ctx context.Context, headers map[string][]string, body []byte) (string, bool) {
	custom := c.sessionCustomNames(ctx)
	k, ok := extractSessionKey(headers, body, custom)
	if !ok {
		return "", false
	}
	return k.ID, true
}

// TargetsForProviders builds one Target per enabled provider row —
// the exact construction Candidates applies to store rows (UsePlugin
// three legs via the Hooks forward gate, real inference key via
// Keys), exported so the catalogue seeder (admin) builds its
// Published entries with the same Target口径 instead of a second copy.
// sessionCustomNames resolves the SESSION_HEADER setting once per
// Candidates build: env > DB override > "" (TS resolve() order), then
// the TS customHeaderNames parse. A DB read failure degrades to env-only.
func (c *Catalog) sessionCustomNames(ctx context.Context) []string {
	if v := os.Getenv("SESSION_HEADER"); strings.TrimSpace(v) != "" {
		return parseSessionHeaderSetting(v)
	}
	if c != nil && c.Config != nil {
		if rows, err := c.Config.ListConfigRows(ctx); err == nil {
			for _, r := range rows {
				if r.Key == "SESSION_HEADER" {
					return parseSessionHeaderSetting(r.Value)
				}
			}
		}
	}
	return nil
}

// TargetForProvider builds the routing Target for one provider row without
// the eligibility filters Candidates applies (enabled / credential verdict /
// cooldown / quota): the admin inference probe needs a concrete account's
// target even when the account is disabled or cooling. It uses the same
// construction as TargetsForProviders so plugin selection, dialect, headers
// and the stored inference key all match the live request path.
func (c *Catalog) TargetForProvider(ctx context.Context, r store.ProviderRow) Target {
	return c.targetForProvider(ctx, r, c.sessionCustomNames(ctx))
}

func (c *Catalog) targetForProvider(ctx context.Context, r store.ProviderRow, custom []string) Target {
	return c.targetForProviderWithOverrides(ctx, r, custom, nil)
}

// targetForProviderWithOverrides builds one provider's routing target.
// overrides, when the caller already listed the platform's model
// overrides, answers the per-model protocol lookup without a second
// query; a nil overrides result lists them here.
func (c *Catalog) targetForProviderWithOverrides(ctx context.Context, r store.ProviderRow, custom []string, overrides []store.OverrideRow) Target {
	plat := platformRowOfProvider(r)
	t := Target{
		AccountRef:       r.ID,
		AccountID:        r.ID,
		PlatformID:       r.Platform,
		PlatformKind:     r.Kind,
		PlatformLabel:    r.Label,
		BaseURL:          r.BaseURL,
		Weight:           r.Weight,
		PlatformDisabled: !r.PlatformEnabledOrDefault(),
		AllowedHosts:     c.allowedHostsOf(r),
		// 平台行头模板（platform.headers JSON 列随行读出，TS
		// template?.headers）：转发路径在组请求时渲染 {session-id}，
		// 取不到会话整请求 400（TS resolveForwardedHeaders）。坏数据
		// 按空（parseStoredHeaders 口径）。
		Headers:       ParseStoredHeaders(r.Headers),
		SessionCustom: custom,
	}
	if overrides == nil {
		if ol := c.overrideLister(); ol != nil {
			if ov, err := ol.ListOverrides(ctx, r.Platform); err == nil {
				overrides = ov
			}
		}
	}
	applyResolvedProtocol(&t, plat, overrides, "")
	if t.PlatformLabel == "" {
		// TS: template?.label ?? route.platform —— 平台行没填 label
		// 时用平台 id 称呼平台（缺会话文案里报的就是这个名）。
		t.PlatformLabel = r.Platform
	}
	t.PluginID = c.pluginIDOf(r)
	// The static path needs the account's real inference key:
	// without it the direct forward sends no Authorization and
	// the upstream answers 401/404. Session-form rows never read
	// the key slot — their credentials ride in the session row.
	if c != nil && c.Keys != nil && InferWithForRow(ManifestsOf(c.Hooks), r) == InferWithAPIKey {
		if key, kerr := accountInferenceKey(ctx, c.Keys, r.ID); kerr == nil {
			t.APIKey = key
		}
	}
	return t
}

// pluginIDOf resolves the forward plugin for one account row: the
// platform row's owning plugin first (one plugin can back several
// rows through different entries), then the legacy platform-id-as-
// plugin-id shape for rows built before plugin_id existed.
func (c *Catalog) pluginIDOf(r store.ProviderRow) string {
	if c == nil || c.Hooks == nil {
		return ""
	}
	if r.PluginID != "" && c.Hooks.HasHook(r.PluginID, "forward") {
		return r.PluginID
	}
	if c.Hooks.HasHook(r.Platform, "forward") {
		return r.Platform
	}
	return ""
}

// allowedHostsOf stamps the owning entry's fetch allowlist onto a
// target when the hook face can enumerate manifests; nil leaves the
// manifest-union fallback to pluginrt.
func (c *Catalog) allowedHostsOf(r store.ProviderRow) []string {
	if c == nil || c.Hooks == nil {
		return nil
	}
	lister, ok := c.Hooks.(interface {
		Manifests() []pluginrt.Manifest
	})
	if !ok {
		return nil
	}
	pluginID := r.PluginID
	if pluginID == "" {
		pluginID = r.Platform
	}
	for _, m := range lister.Manifests() {
		if m.ID != pluginID {
			continue
		}
		if e, found := m.PlatformEntryForKind(r.Kind); found && len(e.AllowedHosts) > 0 {
			return append([]string(nil), e.AllowedHosts...)
		}
		for _, e := range m.Platforms {
			if len(e.AllowedHosts) > 0 {
				return append([]string(nil), e.AllowedHosts...)
			}
		}
		return nil
	}
	return nil
}

func (c *Catalog) TargetsForProviders(ctx context.Context, rows []store.ProviderRow) []Target {
	// SESSION_HEADER resolved once per build (env > DB > "") and stamped
	// onto every target — extraction appends it after the built-ins.
	custom := c.sessionCustomNames(ctx)
	now := NowMs()
	cooldowns := map[string]int64{}
	if cl := c.cooldownLister(); cl != nil {
		cds, err := cl.ListCooldowns(ctx)
		if err != nil {
			gatewayInternalError(fmt.Errorf("pipeline: list cooldowns: %w", err))
			return nil
		}
		for _, cd := range cds {
			cooldowns[cd.ProviderID] = cd.UntilMs
		}
	}
	var targets []Target
	overridesByPlatform := map[string][]store.OverrideRow{}
	for _, r := range rows {
		if !r.Enabled {
			continue
		}
		if !r.PlatformEnabledOrDefault() {
			// A disabled platform row serves nothing, whatever its
			// accounts' own switches say.
			continue
		}
		// Credential form comes from the scanned plugin manifests, never
		// from a hardcoded kind name table.
		// Only currently usable accounts become routing targets: missing /
		// expired / unreadable credentials, cooling and out-of-credits
		// accounts must not be sent upstream (TS judged.usable).
		if CredentialVerdictOf(ctx, c.Keys, InferWithForRow(ManifestsOf(c.Hooks), r), r.ID, now) != verdictOK {
			continue
		}
		if until := cooldowns[r.ID]; until > now {
			continue
		}
		if quotaExhaustedProbe(readQuotaProbeOf(ctx, c.cacheReader(), r.ID)) {
			continue
		}
		overrides, cached := overridesByPlatform[r.Platform]
		if !cached {
			if ol := c.overrideLister(); ol != nil {
				if ov, err := ol.ListOverrides(ctx, r.Platform); err == nil {
					overrides = ov
				}
			}
			overridesByPlatform[r.Platform] = overrides
		}
		targets = append(targets, c.targetForProviderWithOverrides(ctx, r, custom, overrides))
	}
	return targets
}

// accountInferenceKey reads one account's stored inference key value
// (TS accountKeyOf: the :key slot). Empty means no key. Same read as
// admin's readInferenceKey — one secret id ("key:provider:<account>:key"),
// JSON object, first non-empty apiKey then value.
func accountInferenceKey(ctx context.Context, reader AccountKeyReader, accountID string) (string, error) {
	rec, found, err := reader.GetSecret(ctx, "key:provider:"+accountID+":key")
	if err != nil || !found {
		return "", err
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(rec.Data), &m); err != nil {
		return "", nil // broken row reads as no key (TS getSecret口径)
	}
	return strings.TrimSpace(firstString(m, "apiKey", "value")), nil
}

// firstString returns the first non-empty string value among keys.
func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}

// SelectTarget resolves and picks one target without executing it
// (routing.Select with an identity run). Callers that forward use
// routing.Select directly so the attempt itself is the run closure.
func (c *Catalog) SelectTarget(ctx context.Context, published string, sel routing.Selector) (Target, routing.Candidate, error) {
	if sel.Order == "" {
		sel = DefaultRoutingSelector()
	}
	cands, err := c.Candidates(ctx, published)
	if err != nil {
		return Target{}, routing.Candidate{}, err
	}
	var picked routing.Candidate
	t, err := routing.Select(cands, sel, func(cd routing.Candidate) (Target, error) {
		picked = cd
		return cd.Payload.(Target), nil
	})
	return t, picked, err
}

// TagFailure tags a forward error with the routing FailureKind its
// status implies, so routing.Select's degrade decision can act on
// it. Client cancellation is client-gone (never degrades); a
// *MissingSessionError keeps its typed 400 (see the branch below —
// engine rule 2 lets it degrade under RootDegradeAll to the next
// candidate, which fails identically with zero upstream round trips
// and the same client-facing 400; TS rejects pre-selection, the
// observable result is the same);
// an *UpstreamError maps by status; anything else stays untagged
// (degrades only under RootDegradeAll, per engine rule 2).
func TagFailure(err error) error {
	if err == nil {
		return nil
	}
	// Missing-session: keep the typed error untagged so it survives
	// routing.Fail wrapping untouched (the 400 mapping in httpapi
	// errors.As-es through). Engine rule 2 may degrade it under
	// RootDegradeAll; every candidate fails identically before any
	// upstream round trip, so the client still sees the same 400.
	// (TS rejects pre-selection; here each candidate fails the same
	// pre-round-trip check — same observable 400, zero upstream calls.)
	// errors.As unwraps the run closure's wrapping.
	var mse *MissingSessionError
	if errors.As(err, &mse) {
		return err
	}
	if _, ok := routing.Classify(err); ok {
		return err
	}
	if routing.IsClientGone(err) {
		return err
	}
	ctxErr := err
	for ctxErr != nil {
		if ctxErr == context.Canceled || ctxErr == context.DeadlineExceeded {
			return routing.Fail(routing.FailureClientGone, err)
		}
		u, ok := ctxErr.(interface{ Unwrap() error })
		if !ok {
			break
		}
		ctxErr = u.Unwrap()
	}
	if cue, ok := errors.AsType[*UpstreamError](err); ok {
		switch {
		case cue.Status == 402:
			return routing.Fail(routing.FailureNoBalance, err)
		case cue.Status == 429:
			return routing.Fail(routing.FailureRateLimit, err)
		case cue.Status == 401 || cue.Status == 403:
			return routing.Fail(routing.FailureCredential, err)
		case cue.Status == 408:
			return routing.Fail(routing.FailureTimeout, err)
		case cue.Status >= 500:
			return routing.Fail(routing.FailureServer, err)
		default:
			return routing.Fail(routing.FailureRequest, err)
		}
	}
	return err
}

// pluginManifest looks pluginID up in the host registry (nil when
// the host has no such plugin or no manifest was read).
func (p *Pipe) pluginManifest(pluginID string) *pluginrt.Manifest {
	if p.Host == nil {
		return nil
	}
	for _, pl := range p.Host.List() {
		if pl.Manifest.ID == pluginID {
			m := pl.Manifest
			return &m
		}
	}
	return nil
}

// pluginRequestJSON is the req handed to forwardStream on every
// frame: plain JSON data per pluginrt's contract. model/input/
// stream/tools/accountRef are the fixed keys; the rest rides along
// for plugins that need it.
func pluginRequestJSON(ctx context.Context, req *ir.Request, clientDialect, upstreamDialect dialect.Dialect, pluginID, accountRef string, resolver HostCatalogModel) ([]byte, error) {
	payload := map[string]any{
		"model":           req.Model,
		"input":           req.Messages,
		"stream":          req.Stream,
		"tools":           req.Tools,
		"accountRef":      accountRef,
		"accountId":       accountRef,
		"pluginID":        pluginID,
		"system":          req.System,
		"maxTokens":       req.MaxTokens,
		"clientDialect":   string(clientDialect),
		"upstreamDialect": string(upstreamDialect),
	}
	if resolver != nil {
		raw, maxOutput := resolver(ctx, pluginID, accountRef, req.Model)
		if len(raw) > 0 {
			payload["catalogModel"] = raw
		}
		if maxOutput != nil {
			payload["catalogMaxOutput"] = *maxOutput
		}
	}
	// messages is the chat-normalized wire shape for plugins whose forward
	// builders expect messages/tools rather than the IR input cell (minimax,
	// qoder, zcode, workbuddy all consume req.messages). System stays in the
	// top-level "system" key — Anthropic-style messages only allow user and
	// assistant roles, and each plugin adds its own system segment.
	if messages, err := pluginChatMessages(req); err == nil && len(messages) > 0 && string(messages) != "null" {
		payload["messages"] = messages
	}
	if req.Temp != nil {
		payload["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		payload["topP"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		payload["stop"] = req.Stop
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q request: %w", pluginID, err)
	}
	return b, nil
}

// pluginChatMessages renders the request messages through the chat encoder
// and returns the wire messages array (without system/developer turns; the
// caller carries system separately).
func pluginChatMessages(req *ir.Request) (json.RawMessage, error) {
	cp := *req
	cp.System = ""
	cp.Messages = nil
	for _, m := range req.Messages {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		if role == "system" || role == "developer" {
			continue
		}
		cp.Messages = append(cp.Messages, m)
	}
	if len(cp.Messages) == 0 {
		return nil, nil
	}
	body, _, err := dialect.NewEncoder(dialect.DialectChat).EncodeRequest(&cp)
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Messages json.RawMessage `json:"messages"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	return parsed.Messages, nil
}

// pluginUpstream resolves the host-side fetch target for one plugin
// call: ctx target first, then the manifest (kind -> dialect,
// defaultBaseUrl -> base), then Pipe.Upstream's base as the env
// fallback. Dialect defaults to chat (the openai-compat default).
func (p *Pipe) pluginUpstream(ctx context.Context, pluginID string) Upstream {
	tgt, _ := targetFromContext(ctx)
	up := Upstream{
		Base:          tgt.BaseURL,
		Dialect:       tgt.Dialect,
		Path:          tgt.Path,
		APIKey:        tgt.APIKey,
		Client:        p.Upstream.Client,
		UpstreamModel: tgt.UpstreamModel,
	}
	if m := p.pluginManifest(pluginID); m != nil {
		if up.Base == "" {
			for _, e := range m.Platforms {
				if e.DefaultBaseURL != "" {
					up.Base = e.DefaultBaseURL
					break
				}
			}
		}
	}
	if up.Base == "" {
		up.Base = p.Upstream.Base
	}
	if up.Dialect == "" {
		up.Dialect = dialect.DialectChat
	}
	return up
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// pluginFetch builds and sends the host-side upstream request for
// one plugin call, returning the live response. Non-2xx stays
// *UpstreamError verbatim (the plugin never sees error bodies as
// frames — same discipline as Forward).
func (p *Pipe) pluginFetch(ctx context.Context, req *ir.Request, up Upstream, pluginID string) (*http.Response, error) {
	enc := dialect.NewEncoder(up.Dialect)
	upBody, _, err := enc.EncodeRequest(req)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q encode %s request: %w", pluginID, up.Dialect, err)
	}
	url, err := up.targetURL(ctx, req.Stream)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q: %w", pluginID, err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(string(upBody)))
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q build upstream request: %w", pluginID, err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	resp, err := p.doUpstream(ctx, up, httpReq)
	if err != nil {
		return nil, fmt.Errorf("pipeline: plugin %q POST %s: %w", pluginID, up.Dialect, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		defer resp.Body.Close()
		return nil, readUpstreamError(resp)
	}
	return resp, nil
}

// pluginReplyFailure turns a forward hook's declarative failure reply into
// the KError event the HTTP layer classifies. A queued:true reply is the
// upstream queue answer (client/usage 429, health "queued"); an upstreamError
// object keeps the reply's own upstream status/code/message (a 200 business
// error envelope stays 200 as upstream_status while the attempt fails 502).
func pluginReplyFailure(res pluginrt.ForwardResult) (ir.Event, bool) {
	if res.Queued {
		msg := strings.TrimSpace(res.UpstreamMessage)
		if msg == "" {
			msg = "model queued"
		}
		return ir.Event{Kind: ir.KError, Code: "queued", Status: 429, Text: msg}, true
	}
	if res.HasUpstreamError {
		return ir.Event{Kind: ir.KError, Code: res.UpstreamCode, Status: res.UpstreamStatus, Text: res.UpstreamMessage}, true
	}
	return ir.Event{}, false
}

// ForwardViaPlugin is the non-streaming plugin path: decode ->
// plugin reqJSON -> a forward-exporting plugin self-fetches the
// whole request (GAP-1); without a forward export the host
// fetches the upstream body and CallStream translates frames to
// events (collected). status is the upstream HTTP status (200 on
// success); a non-2xx fetch is *UpstreamError.
func (p *Pipe) ForwardViaPlugin(ctx context.Context, clientDialect dialect.Dialect, body []byte, pluginID string, accountRef string) (status int, events []ir.Event, diags []ir.ConversionDiagnostic, err error) {
	if p.Host == nil {
		return 0, nil, nil, fmt.Errorf("pipeline: no plugin host configured (plugin %q)", pluginID)
	}
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	diags = append(diags, decDiags...)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	backfillPathModel(ctx, req)
	req.Stream = false
	up := p.pluginUpstream(ctx, pluginID)
	if up.UpstreamModel != "" && req != nil {
		req.Model = up.UpstreamModel
	}
	if strings.TrimSpace(up.Base) == "" {
		return 0, nil, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	// Hosted-tool intercept (same seam as the static path): a hit runs
	// Exec, splices the result into the req handed to the plugin fetch,
	// and merges the synthesized KSearch ahead of the plugin events.
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		synth, serr := p.execSearch(ctx, req)
		if serr != nil {
			return 0, nil, diags, serr
		}
		req = spliceSearchResult(req, synth)
		events = append(events, synth)
	}
	reqJSON, err := pluginRequestJSON(ctx, req, clientDialect, up.Dialect, pluginID, accountRef, p.CatalogModel)
	if err != nil {
		return 0, nil, diags, err
	}
	if tgt, ok := targetFromContext(ctx); ok && tgt.PlatformDisabled {
		return 0, nil, diags, fmt.Errorf("pipeline: platform %q is disabled", tgt.PlatformID)
	}
	callCtx := pluginrt.WithCall(ctx, pluginrt.CallContext{Account: &pluginrt.AccountRef{ID: accountRef}, Platform: platformContextOfTarget(ctx)})
	// GAP-1 forward-first: a plugin that exports forward owns the
	// whole request (its own path/headers/session/system rewrite,
	// fetched through host.http.fetch) — the plugin-face equivalent
	// of TS calling the platform's forward hook. Host-fetch +
	// forwardStream frames only run for plugins with no forward
	// export; ErrHookMissing from CallForward is the same verdict
	// reached by execution, kept as the race-free fallback.
	if p.Host.HasHook(pluginID, "forward") {
		fwdSink := func(ev ir.Event) error { events = append(events, ev); return nil }
		fres, ferr := p.Host.CallForwardResult(callCtx, pluginID, reqJSON, fwdSink)
		if ferr == nil {
			if ev, failed := pluginReplyFailure(fres); failed {
				events = append(events, ev)
			}
			return fres.Status, events, diags, nil
		}
		if !errors.Is(ferr, pluginrt.ErrHookMissing) {
			return fres.Status, nil, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, ferr)
		}
		// Export vanished between probe and call (reload): fall
		// through to the frame surface below.
	}
	resp, err := p.pluginFetch(ctx, req, up, pluginID)
	if err != nil {
		if cue, ok := errors.AsType[*UpstreamError](err); ok {
			return cue.Status, nil, diags, err
		}
		return 0, nil, diags, err
	}
	defer resp.Body.Close()
	sink := func(ev ir.Event) error { events = append(events, ev); return nil }
	if err := p.Host.CallStream(callCtx, pluginID, reqJSON, resp.Body, sink); err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, err)
	}
	return resp.StatusCode, events, diags, nil
}

// ForwardStreamViaPlugin is the streaming plugin path: same fetch
// as ForwardViaPlugin, but the plugin's emitted events go straight
// to sink as they arrive. A sink error stops the stream and is
// returned verbatim (via pluginrt's fatal recording).
func (p *Pipe) ForwardStreamViaPlugin(ctx context.Context, clientDialect dialect.Dialect, body []byte, pluginID string, accountRef string, sink func(ir.Event) error) (status int, diags []ir.ConversionDiagnostic, err error) {
	if sink == nil {
		return 0, nil, fmt.Errorf("pipeline: nil sink")
	}
	if p.Host == nil {
		return 0, nil, fmt.Errorf("pipeline: no plugin host configured (plugin %q)", pluginID)
	}
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	diags = append(diags, decDiags...)
	if err != nil {
		return 0, diags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	backfillPathModel(ctx, req)
	req.Stream = true
	up := p.pluginUpstream(ctx, pluginID)
	if up.UpstreamModel != "" && req != nil {
		req.Model = up.UpstreamModel
	}
	if strings.TrimSpace(up.Base) == "" {
		return 0, diags, fmt.Errorf("pipeline: plugin %q: %w (manifest defaultBaseUrl, routing target and FACADE_UPSTREAM_BASE all empty)", pluginID, errNoUpstream)
	}
	// Hosted-tool intercept (same seam as the static path): a hit runs
	// Exec and sinks the synthesized KSearch before the plugin's own
	// events; the spliced req rides pluginFetch.
	var synth *ir.Event
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		ev, serr := p.execSearch(ctx, req)
		if serr != nil {
			return 0, diags, serr
		}
		synth = &ev
		req = spliceSearchResult(req, ev)
	}
	reqJSON, err := pluginRequestJSON(ctx, req, clientDialect, up.Dialect, pluginID, accountRef, p.CatalogModel)
	if err != nil {
		return 0, diags, err
	}
	if tgt, ok := targetFromContext(ctx); ok && tgt.PlatformDisabled {
		return 0, diags, fmt.Errorf("pipeline: platform %q is disabled", tgt.PlatformID)
	}
	callCtx := pluginrt.WithCall(ctx, pluginrt.CallContext{Account: &pluginrt.AccountRef{ID: accountRef}, Platform: platformContextOfTarget(ctx)})
	// GAP-1 forward-first (streaming sibling of ForwardViaPlugin):
	// a forward-exporting plugin self-fetches and emits events
	// live; the synthesized KSearch (if any) still leads.
	if p.Host.HasHook(pluginID, "forward") {
		if synth != nil {
			if err := sink(*synth); err != nil {
				return 0, diags, err
			}
		}
		fres, ferr := p.Host.CallForwardResult(callCtx, pluginID, reqJSON, sink)
		if ferr == nil {
			if ev, failed := pluginReplyFailure(fres); failed {
				if serr := sink(ev); serr != nil {
					return fres.Status, diags, serr
				}
			}
			return fres.Status, diags, nil
		}
		if !errors.Is(ferr, pluginrt.ErrHookMissing) {
			return fres.Status, diags, fmt.Errorf("pipeline: plugin %q forward: %w", pluginID, ferr)
		}
		// Export vanished between probe and call (reload): fall
		// through to the frame surface below. The synth was
		// already sunk above; do not sink it twice.
		synth = nil
	}
	resp, err := p.pluginFetch(ctx, req, up, pluginID)
	if err != nil {
		if cue, ok := errors.AsType[*UpstreamError](err); ok {
			return cue.Status, diags, err
		}
		return 0, diags, err
	}
	defer resp.Body.Close()
	if synth != nil {
		if err := sink(*synth); err != nil {
			return resp.StatusCode, diags, err
		}
	}
	if err := p.Host.CallStream(callCtx, pluginID, reqJSON, resp.Body, sink); err != nil {
		return resp.StatusCode, diags, fmt.Errorf("pipeline: plugin %q forwardStream: %w", pluginID, err)
	}
	return resp.StatusCode, diags, nil
}

// ── Hosted-tool interception wiring (plan §5.1 dual mode) ────────────
//
// Forward / ForwardStream consult this seam before any upstream POST:
// decode the client body to ir.Request, derive the target capability
// from the upstream dialect (nativeHostedOf below), and ask
// toolsearch.ShouldIntercept. A hit takes the intercepted path: Exec
// synthesizes one KSearch event, the normalized result is spliced back
// into the request as a tool_result turn, and ONE continuation forward
// carries it upstream (results only ever flow back upstream — §5.1).
// A miss is byte-identical to the pre-existing forwarding below (the
// prepared *http.Request is reused untouched). Exec/Searcher errors
// stop and bubble — never a silent degrade to passthrough.
//
// TS correspondence: the TS gateway has no hosted-execution layer at
// all today (grep: zero web_search execution in 旧 TS 版/lib; the
// Go dialect layer's hosted-tool handling is marked Go-new). This
// wiring therefore has no TS behavior to preserve — it lands the
// plan §5.1 route-A shape (gateway intercepts, executes, continuation
// turn) with FakeSearcher as the placeholder adapter.

// nativeHostedOf derives toolsearch.TargetCap.NativeHosted from the
// TARGET upstream's dialect — this order's derivation table:
//
//	upstream dialect   NativeHosted   rationale
//	("responses")      true           Responses natives web_search_call closed loop
//	("anthropic")      true           Messages natives web_search_* server tools
//	("chat")           false          Chat Completions has no hosted face
//	("gemini")         false*         grounding is Gemini-native, BUT its wire
//	                                  shape (googleSearch tool) has no
//	                                  continuation splice here — see note below
//	(anything else)    false          unknown dialect → intercept (fail loud)
//
// *Gemini: a google_search declaration decoded from a Gemini client
// body still trips ShouldIntercept (toolsearch treats google_search
// like web_search). Intercepting a Gemini upstream runs Exec and
// splices a tool_result turn the gemini encoder renders as
// functionResponse — visible, never silent. The alternative (marking
// gemini native) would passthrough a declaration this slice cannot
// continuation-splice; intercepting is the honest failure surface
// until a grounding-aware continuation exists. The derivation is a
// dialect-level stand-in for a per-upstream capability flag (Catalog
// Target carries no hosted bit yet); when it grows one, this table
// collapses to reading it.
func nativeHostedOf(d dialect.Dialect) bool {
	switch d {
	case dialect.DialectResponses, dialect.DialectAnthropic:
		return true
	default:
		return false
	}
}

// searchQueryOf picks the Exec query for an intercepted request: the
// last user text cell (what the client is asking to research), else
// the first non-empty text/system cell, else the model name — Exec
// must never run with an empty query on a hit.
func searchQueryOf(req *ir.Request) string {
	if req == nil {
		return ""
	}
	last := ""
	for _, m := range req.Messages {
		if strings.EqualFold(m.Role, "user") || m.Role == "" {
			for _, part := range m.Parts {
				if part.Text != "" && part.Kind != ir.ToolResult {
					last = part.Text
				}
			}
		}
	}
	if last != "" {
		return last
	}
	for _, m := range req.Messages {
		for _, part := range m.Parts {
			if part.Text != "" {
				return part.Text
			}
		}
	}
	if req.System != "" {
		return req.System
	}
	return req.Model
}

// spliceSearchResult appends the normalized search outcome to req as
// a tool_result turn ("tool" role carrier — the same cell every
// dialect encoder already renders: chat role=tool, responses
// function_call_output, anthropic user/tool_result, gemini
// functionResponse). The hosted declaration is stripped first so the
// upstream never sees a hosted tool whose result we are feeding in
// its other shape. Returns the continuation request.
func spliceSearchResult(req *ir.Request, ev ir.Event) *ir.Request {
	out := *req
	out.Tools = stripHostedTools(req.Tools)
	out.WebSearch = false
	var b strings.Builder
	fmt.Fprintf(&b, "Web search results for %q:\n", ev.Text)
	for i, h := range ev.Hits {
		fmt.Fprintf(&b, "%d. %s — %s\n", i+1, h.Title, h.URL)
		if h.Snippet != "" {
			fmt.Fprintf(&b, "   %s\n", h.Snippet)
		}
	}
	if len(ev.Hits) == 0 {
		b.WriteString("(no results)\n")
	}
	out.Messages = append(append([]ir.Message{}, req.Messages...), ir.Message{
		Role: "tool",
		Parts: []ir.Part{{
			Kind: ir.ToolResult, Name: "web_search",
			Text: strings.TrimSpace(b.String()),
		}},
	})
	return &out
}

func stripHostedTools(tools []ir.Tool) []ir.Tool {
	var out []ir.Tool
	for _, t := range tools {
		if t.Hosted == "web_search" || t.Hosted == "google_search" {
			continue
		}
		out = append(out, t)
	}
	return out
}

// preparePeek is prepare plus the intercept probe: it decodes once,
// asks ShouldIntercept, and returns the decoded request ONLY on a
// hit (so Forward/ForwardStream can branch before any POST). A miss
// returns decoded=nil and the prepared request byte-identical to
// prepare's — the static/plugin passthrough below is unchanged.
// When the capability lookup is nil (no Searcher configured and no
// override), a would-be hit is NOT intercepted: preparePeek encodes
// and forwards the original request exactly as before this wiring
// existed (zero-regression default; opt-in stays opt-in).
func (p *Pipe) preparePeek(ctx context.Context, clientDialect dialect.Dialect, body []byte, up Upstream, Stream bool) (*http.Request, *ir.Request, []ir.ConversionDiagnostic, error) {
	if up.PassthroughBody && clientDialect == up.Dialect {
		// Raw-body path (previous_response_id expansion to a same-dialect
		// Responses upstream): forward the gateway-rewritten body verbatim so
		// raw history item fields survive, instead of a lossy decode→encode
		// round trip. Hosted-tool interception, when configured, still probes
		// the decoded request first.
		if p.searcher() != nil {
			dec := dialect.NewDecoder(clientDialect)
			req, decDiags, err := dec.DecodeRequest(body)
			if err != nil {
				return nil, nil, decDiags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
			}
			backfillPathModel(ctx, req)
			if up.UpstreamModel != "" && req != nil {
				req.Model = up.UpstreamModel
			}
			if Stream {
				req.Stream = true
			}
			if toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
				return nil, req, decDiags, nil
			}
		}
		upBody := body
		if up.UpstreamModel != "" {
			rewritten, rerr := rewriteTopLevelModelRaw(body, up.UpstreamModel)
			if rerr != nil {
				return nil, nil, nil, fmt.Errorf("pipeline: rewrite %s upstream model: %w", up.Dialect, rerr)
			}
			upBody = rewritten
		}
		rawURL, uerr := up.targetURL(ctx, Stream)
		if uerr != nil {
			return nil, nil, nil, uerr
		}
		httpReq, rerr := http.NewRequestWithContext(ctx, http.MethodPost, rawURL, bytes.NewReader(upBody))
		if rerr != nil {
			return nil, nil, nil, fmt.Errorf("pipeline: build upstream request: %w", rerr)
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Accept", "application/json")
		if up.APIKey != "" {
			httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
		}
		if err := applyForwardedHeaders(ctx, httpReq.Header, up, body); err != nil {
			return nil, nil, nil, err
		}
		return httpReq, nil, nil, nil
	}
	dec := dialect.NewDecoder(clientDialect)
	req, decDiags, err := dec.DecodeRequest(body)
	if err != nil {
		return nil, nil, decDiags, fmt.Errorf("pipeline: decode %s request: %w", clientDialect, err)
	}
	backfillPathModel(ctx, req)
	// Aggregate target rewrite: the upstream knows the model by its own
	// name, not the published alias (TS route.model). Before the probe and
	// the encode so every downstream hop sees the upstream model.
	if up.UpstreamModel != "" && req != nil {
		req.Model = up.UpstreamModel
	}
	if Stream {
		req.Stream = true
	}
	// Probe before encoding: the continuation path must not pay the
	// (possibly lossy) encode of a request it is about to replace.
	if p.searcher() != nil && toolsearch.ShouldIntercept(req, toolsearch.TargetCap{NativeHosted: nativeHostedOf(up.Dialect)}) {
		return nil, req, decDiags, nil
	}
	enc := dialect.NewEncoder(up.Dialect)
	upBody, encDiags, err := enc.EncodeRequest(req)
	diags := append(append([]ir.ConversionDiagnostic{}, decDiags...), encDiags...)
	if err != nil {
		return nil, nil, diags, fmt.Errorf("pipeline: encode %s request: %w", up.Dialect, err)
	}
	url, err := up.targetURL(ctx, Stream)
	if err != nil {
		return nil, nil, diags, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(upBody))
	if err != nil {
		return nil, nil, diags, fmt.Errorf("pipeline: build upstream request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	// 平台头模板注入 + 客户端头 deny-list 透传（TS resolveForwardedHeaders，
	// lib/system/header-injection.ts）：透传在前、模板按序覆盖（同名小写
	// 归一）；模板带 {session-id} 而取不到会话 → 整请求在上游往返之前
	// 失败（typed 400，httpapi 映射成 TS 的 invalid_request_error 正文），
	// 绝不带着未展开的占位符去问上游。up.Forwarded 为 nil（env fallback /
	// 直调 Forward 的调用方）时透传为空、模板照常按空头渲染——routed
	// 路径由 httpapi 把客户端头填进 ctx。
	if err := applyForwardedHeaders(ctx, httpReq.Header, up, body); err != nil {
		return nil, nil, diags, err
	}
	return httpReq, nil, diags, nil
}

// forwardIntercepted is the intercepted continuation: Exec → splice →
// one upstream forward (non-stream collects events; stream sinks
// KSearch first, then Streams the reply). The caller's decode diags
// ride along; the continuation encode diags append after them.
// Searcher/sink errors bubble verbatim-ish (wrapped with pipeline
// prefix); *UpstreamError passes through untouched.
func (p *Pipe) forwardIntercepted(ctx context.Context, req *ir.Request, up Upstream, Stream bool, sink func(ir.Event) error) (int, []ir.Event, []ir.ConversionDiagnostic, error) {
	synth, serr := p.execSearch(ctx, req)
	if serr != nil {
		return 0, nil, req.Diagnostics, serr
	}
	cont := spliceSearchResult(req, synth)
	enc := dialect.NewEncoder(up.Dialect)
	upBody, encDiags, err := enc.EncodeRequest(cont)
	diags := append(append([]ir.ConversionDiagnostic{}, req.Diagnostics...), encDiags...)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: encode %s continuation: %w", up.Dialect, err)
	}
	url, err := up.targetURL(ctx, Stream)
	if err != nil {
		return 0, nil, diags, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(upBody))
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: build continuation request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if up.APIKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+up.APIKey)
	}
	if Stream {
		httpReq.Header.Set("Accept", "text/event-Stream, application/json")
	}
	resp, err := p.doUpstream(ctx, up, httpReq)
	if err != nil {
		return 0, nil, diags, fmt.Errorf("pipeline: POST %s continuation: %w", up.Dialect, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, nil, diags, readUpstreamError(resp)
	}
	dec := dialect.NewDecoder(up.Dialect)
	if Stream {
		if sink != nil {
			if err := sink(synth); err != nil {
				return resp.StatusCode, nil, diags, err
			}
		}
		if err := dec.DecodeStream(resp.Body, sink); err != nil {
			return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s Stream: %w", up.Dialect, err)
		}
		return resp.StatusCode, nil, diags, nil
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: read %s continuation reply: %w", up.Dialect, err)
	}
	evs, decDiags, err := dec.DecodeResponse(raw)
	diags = append(diags, decDiags...)
	if err != nil {
		return resp.StatusCode, nil, diags, fmt.Errorf("pipeline: decode %s continuation response: %w", up.Dialect, err)
	}
	return resp.StatusCode, append([]ir.Event{synth}, evs...), diags, nil
}
