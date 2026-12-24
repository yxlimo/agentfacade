package webaccess

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Configuration keys, all WEB_TOOLS_* except the legacy MCP_WEB_FETCH_ENABLED
// compatibility key, which no longer gates any web capability
const (
	// KeySearchProviders is kept only so the first-sync migration can find
	// and delete rows written by the pre-table state. It no longer carries
	// provider state: enabled/aggregate/order live in web_tool_provider.
	KeySearchProviders      = "WEB_TOOLS_SEARCH_PROVIDERS"
	KeyFetchProviders       = "WEB_TOOLS_FETCH_PROVIDERS"
	KeySearchTimeoutMS      = "WEB_TOOLS_SEARCH_TIMEOUT_MS"
	KeyModelSearchTimeoutMS = "WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS"
	KeyFetchTimeoutMS       = "WEB_TOOLS_FETCH_TIMEOUT_MS"
	KeyMaxResults           = "WEB_TOOLS_MAX_RESULTS"
	KeyFetchMaxBytes        = "WEB_TOOLS_FETCH_MAX_BYTES"
	KeySearxngURL           = "WEB_TOOLS_SEARXNG_URL"
	KeyOllamaURL            = "WEB_TOOLS_OLLAMA_URL"
	KeyAllowPrivateHosts    = "WEB_TOOLS_ALLOW_PRIVATE_HOSTS"
	KeyFetchEnabled         = "MCP_WEB_FETCH_ENABLED"
)

// DefaultEnabledSearchProviders is the zero-credential set seeded enabled
// on a fresh install, so web_search works out of the box instead of
// answering that no search provider is available. The seed only lands for
// ids with no stored row yet; once a row exists the panel state wins, and
// an all-disabled table stays all-disabled instead of resurrecting the defaults.
var DefaultEnabledSearchProviders = []string{"exa", "parallel-mcp", "keenable", "anysearch", "degoog", "duckduckgo"}

// DefaultEnabledSearchProvidersList is the default set as a fresh copy, so a
// caller mutating the returned slice cannot corrupt the shared default
func DefaultEnabledSearchProvidersList() []string {
	return append([]string(nil), DefaultEnabledSearchProviders...)
}

// DefaultProviderStates builds the first-sync seed for a catalogue: the
// zero-credential defaults enabled in their declared order with aggregate
// participation, every other id disabled. Providers added later (including
// plugin providers) therefore start disabled until the panel enables them.
func DefaultProviderStates(catalogueIDs []string) []ProviderState {
	orderOf := map[string]int{}
	for i, id := range DefaultEnabledSearchProviders {
		orderOf[id] = i + 1
	}
	out := make([]ProviderState, 0, len(catalogueIDs))
	for _, id := range catalogueIDs {
		if order, ok := orderOf[id]; ok {
			out = append(out, ProviderState{ID: id, Enabled: true, Aggregate: true, SortOrder: order})
			continue
		}
		// Seeded disabled rows carry Aggregate=true: it is the
		// not-yet-configured participation default, kept distinct from an
		// explicit opt-out (false) so a later enable without an aggregate
		// choice participates, while a provider disabled through the panel
		// (which clears the flag) stays opted out after re-enabling.
		out = append(out, ProviderState{ID: id, Aggregate: true})
	}
	return out
}

// SeedProviderStates builds the first-sync seed for a catalogue, honouring
// a legacy config-key state when one exists: the legacy enabled list (known
// ids only, in legacy order) becomes the enabled set, and a legacy
// per-provider aggregate flag overrides the default participation. With no
// legacy list the zero-credential defaults apply; an explicitly empty
// legacy list disables everything, preserving the old opt-out.
func SeedProviderStates(catalogueIDs []string, legacyEnabled []string, legacyEnabledSet bool, legacyAggregate map[string]bool) []ProviderState {
	known := map[string]bool{}
	for _, id := range catalogueIDs {
		known[id] = true
	}
	if !legacyEnabledSet {
		return DefaultProviderStates(catalogueIDs)
	}
	orderOf := map[string]int{}
	for _, id := range legacyEnabled {
		if !known[id] {
			continue
		}
		if _, dup := orderOf[id]; dup {
			continue
		}
		orderOf[id] = len(orderOf) + 1
	}
	out := make([]ProviderState, 0, len(catalogueIDs))
	for _, id := range catalogueIDs {
		state := ProviderState{ID: id, Aggregate: true}
		if legacy, present := legacyAggregate[id]; present {
			state.Aggregate = legacy
		}
		if order, ok := orderOf[id]; ok {
			state.Enabled = true
			state.SortOrder = order
		}
		out = append(out, state)
	}
	return out
}

const (
	defaultSearchTimeoutMS      = 30_000
	defaultModelSearchTimeoutMS = 120_000
	defaultFetchTimeoutMS       = 30_000
	defaultMaxResults           = 5
	maxResultsCeiling           = 20
	defaultFetchMaxBytes        = 5 * 1024 * 1024
	defaultInlineContent        = 30_000
)

func providerAPIKeyConfig(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(strings.ReplaceAll(id, "-", "_")) + "_API_KEY"
}

func providerBaseURLConfig(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(strings.ReplaceAll(id, "-", "_")) + "_BASE_URL"
}

// providerModelConfigKey is the config key that overrides one model-search
// provider's default model. The descriptor declares the same key so the panel
// projection and the runtime lookup can never disagree.
func providerModelConfigKey(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(strings.ReplaceAll(id, "-", "_")) + "_MODEL"
}

// ProviderAggregateConfigKey is the pre-table config key that decided
// whether one provider participates in the aggregated web_search call. It
// is kept only so the first-sync migration can read and delete rows written
// by the old state; new state lives in web_tool_provider.
func ProviderAggregateConfigKey(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(strings.ReplaceAll(id, "-", "_")) + "_AGGREGATE"
}

// Service owns search provider dispatch and web_fetch execution.
type Service struct {
	opts        Options
	logger      *slog.Logger
	client      *http.Client
	fetchClient *http.Client
	now         func() time.Time

	// pluginMu guards pluginFn because the wiring sets it once at startup
	// assembly while dispatches read it concurrently.
	pluginMu sync.RWMutex
	pluginFn func() []Provider
}

// NewService builds a Service. Nil dependencies fall back to process defaults.
func NewService(opts Options) *Service {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	client := opts.HTTPClient
	if client == nil {
		// Provider APIs answer directly; a redirect would bounce a possibly
		// credentialed body to another host (possibly a private one), so the
		// shared client never follows one and the 3xx surfaces as a failure.
		client = &http.Client{CheckRedirect: noFollowRedirect}
	}
	s := &Service{
		opts:     opts,
		logger:   logger,
		client:   client,
		now:      now,
		pluginFn: opts.PluginProviders,
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	if opts.DialContext != nil {
		dial := opts.DialContext
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dial(ctx, network, addr)
		}
	}
	s.fetchClient = &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return s
}

// configLookup resolves env > DB > default. Empty values count as unset so an
// explicitly empty env var does not mask a DB setting.
func (s *Service) configLookup(ctx context.Context, key string) (string, bool) {
	if s == nil {
		return "", false
	}
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v), true
	}
	if s.opts.Config != nil {
		v, ok, err := s.opts.Config.GetConfigValue(ctx, key)
		if err != nil {
			s.logger.Warn("web tools config read failed", "key", key)
			return "", false
		}
		if ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v), true
		}
	}
	return "", false
}

func (s *Service) configString(ctx context.Context, key, def string) string {
	if v, ok := s.configLookup(ctx, key); ok {
		return v
	}
	return def
}

func (s *Service) configInt(ctx context.Context, key string, def int) int {
	v, ok := s.configLookup(ctx, key)
	if !ok {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return def
	}
	return n
}

func (s *Service) configBool(ctx context.Context, key string, def bool) bool {
	v, ok := s.configLookup(ctx, key)
	if !ok {
		return def
	}
	switch strings.ToLower(v) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return def
	}
}

func (s *Service) searchTimeout(ctx context.Context) time.Duration {
	return time.Duration(s.configInt(ctx, KeySearchTimeoutMS, defaultSearchTimeoutMS)) * time.Millisecond
}

// modelSearchTimeout is the budget for one model-inside search call. Model
// providers answer after reasoning plus searching, so they run on their own
// configuration instead of the ordinary search timeout.
func (s *Service) modelSearchTimeout(ctx context.Context) time.Duration {
	return time.Duration(s.configInt(ctx, KeyModelSearchTimeoutMS, defaultModelSearchTimeoutMS)) * time.Millisecond
}
func (s *Service) fetchTimeout(ctx context.Context) time.Duration {
	return time.Duration(s.configInt(ctx, KeyFetchTimeoutMS, defaultFetchTimeoutMS)) * time.Millisecond
}

func (s *Service) fetchMaxBytes(ctx context.Context) int64 {
	return int64(s.configInt(ctx, KeyFetchMaxBytes, defaultFetchMaxBytes))
}

func (s *Service) allowPrivateHosts(ctx context.Context) bool {
	return s.configBool(ctx, KeyAllowPrivateHosts, false)
}

func (s *Service) maxResults(ctx context.Context, requested int) int {
	if requested <= 0 {
		requested = s.configInt(ctx, KeyMaxResults, defaultMaxResults)
	}
	if requested < 1 {
		requested = 1
	}
	if requested > maxResultsCeiling {
		requested = maxResultsCeiling
	}
	return requested
}

// parseProviderList parses a comma-separated configured provider list.
func parseProviderList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make([]string, 0)
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		name := strings.ToLower(strings.TrimSpace(part))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// providerStateSnapshot is one dispatch-time read of the stored provider
// state: the enabled ids in dispatch order plus aggregate participation.
type providerStateSnapshot struct {
	enabled   []string
	aggregate map[string]bool
}

// providerStates resolves the stored states. A wired lister is the only
// source: a read failure or an empty table fails closed with no enabled
// provider, so a broken or not-yet-seeded store can never silently dispatch
// to the default providers. The zero-credential defaults apply only when no
// lister is wired at all (offline runs and unit tests).
func (s *Service) providerStates(ctx context.Context) []ProviderState {
	if s != nil && s.opts.ProviderStates != nil {
		states, err := s.opts.ProviderStates.ListProviderStates(ctx)
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("web tool provider state read failed; failing closed", "error", err.Error())
			}
			return nil
		}
		if states == nil {
			return nil
		}
		return states
	}
	if s == nil {
		return DefaultProviderStates(DefaultEnabledSearchProvidersList())
	}
	lookup := s.searchProviderLookup()
	ids := make([]string, 0, len(lookup))
	for id := range lookup {
		ids = append(ids, id)
	}
	return DefaultProviderStates(ids)
}

func (s *Service) providerStateSnapshot(ctx context.Context) providerStateSnapshot {
	states := s.providerStates(ctx)
	enabledStates := make([]ProviderState, 0, len(states))
	for _, state := range states {
		if state.Enabled {
			enabledStates = append(enabledStates, state)
		}
	}
	sort.SliceStable(enabledStates, func(i, j int) bool {
		a, b := enabledStates[i].SortOrder, enabledStates[j].SortOrder
		if a <= 0 {
			a = 1 << 30
		}
		if b <= 0 {
			b = 1 << 30
		}
		return a < b
	})
	snapshot := providerStateSnapshot{
		enabled:   make([]string, 0, len(enabledStates)),
		aggregate: map[string]bool{},
	}
	for _, state := range enabledStates {
		snapshot.enabled = append(snapshot.enabled, state.ID)
		snapshot.aggregate[state.ID] = state.Aggregate
	}
	return snapshot
}

// enabledSearchProviders is the enabled ids in dispatch order from one
// stored-state snapshot.
func (s *Service) enabledSearchProviders(ctx context.Context) []string {
	return s.providerStateSnapshot(ctx).enabled
}

func (s *Service) enabledFetchProviders(ctx context.Context) []string {
	raw, _ := s.configLookup(ctx, KeyFetchProviders)
	out := parseProviderList(raw)
	if len(out) == 0 {
		// The built-in HTTP fetcher is the zero-config default once fetch is
		// switched on; an explicit provider list still wins.
		return []string{"http"}
	}
	return out
}

func (s *Service) providerKey(ctx context.Context, id string) string {
	v, _ := s.configLookup(ctx, providerAPIKeyConfig(id))
	return v
}

// legacyBaseURLKeys keeps the pre-catalog configuration keys working for the
// self-hosted providers whose base URL predates the WEB_TOOLS_<ID>_BASE_URL
// naming
var legacyBaseURLKeys = map[string]string{
	"searxng": KeySearxngURL,
	"ollama":  KeyOllamaURL,
}

func (s *Service) providerBaseURL(ctx context.Context, id, def string) string {
	if key, ok := legacyBaseURLKeys[id]; ok {
		if v, ok := s.configLookup(ctx, key); ok {
			return v
		}
	}
	if v, ok := s.configLookup(ctx, providerBaseURLConfig(id)); ok {
		return v
	}
	return def
}
