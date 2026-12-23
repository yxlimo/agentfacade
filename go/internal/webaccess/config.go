package webaccess

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Configuration keys, all WEB_TOOLS_* except the legacy MCP_WEB_FETCH_ENABLED
// compatibility key, which no longer gates any web capability
const (
	KeySearchProviders = "WEB_TOOLS_SEARCH_PROVIDERS"
	// DefaultSearchProvider is the zero-credential provider a fresh install
	// runs without any configuration, so web_search works out of the box
	// instead of answering that no search provider is available. An explicit
	// empty configuration still means no provider at all — the default only
	// fills the slot where nothing was ever configured
	DefaultSearchProvider   = "duckduckgo"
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
	return "WEB_TOOLS_" + strings.ToUpper(id) + "_API_KEY"
}

func providerBaseURLConfig(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(id) + "_BASE_URL"
}

// providerModelConfigKey is the config key that overrides one model-search
// provider's default model. The descriptor declares the same key so the panel
// projection and the runtime lookup can never disagree.
func providerModelConfigKey(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(id) + "_MODEL"
}

// ProviderAggregateConfigKey is the config key that decides whether one
// provider participates in the aggregated web_search call. The admin panel
// writes it through the same key the dispatch reads, so the two faces can
// never disagree about where the setting lives.
func ProviderAggregateConfigKey(id string) string {
	return "WEB_TOOLS_" + strings.ToUpper(id) + "_AGGREGATE"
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
		client = &http.Client{}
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

// enabledSearchProviders resolves the effective search provider list:
// a non-empty env value wins, then a DB row when one exists (even an
// empty one, which is the explicit opt-out that disables every
// provider), and only when nothing was ever configured does the
// zero-credential default apply. configLookup cannot express this
// because it folds an empty DB value into "unset", which would resurrect
// the default after a user explicitly disabled every provider
func (s *Service) enabledSearchProviders(ctx context.Context) []string {
	if s == nil {
		return nil
	}
	if v, ok := os.LookupEnv(KeySearchProviders); ok && strings.TrimSpace(v) != "" {
		return parseProviderList(v)
	}
	if s.opts.Config != nil {
		v, found, err := s.opts.Config.GetConfigValue(ctx, KeySearchProviders)
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("web tools config read failed", "key", KeySearchProviders)
			}
			return []string{DefaultSearchProvider}
		}
		if found {
			return parseProviderList(v)
		}
	}
	return []string{DefaultSearchProvider}
}

// aggregateEnabled reports whether one enabled provider participates in the
// aggregated web_search call. Unset means enabled providers participate, so
// configurations written before the panel switch existed keep their meaning.
func (s *Service) aggregateEnabled(ctx context.Context, id string) bool {
	return s.configBool(ctx, ProviderAggregateConfigKey(id), true)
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
