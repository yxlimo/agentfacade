package webaccess

// providers.go is the provider registry plus the declared descriptions of the
// built-in search providers. The registry only knows Provider values: what a
// provider is made of (Go code, a data description, a plugin export) is not
// part of any lookup or dispatch decision.

import (
	"context"
	"errors"
	"net/url"
	"sort"
	"strings"
)

// DefaultSearchProviders is the default pool in pi's ALL_SEARCH_PROVIDERS
// order, extended with duckduckgo (HTML parsing, no credential), the xai and
// mistral model-search providers, and the SERP proxies expressed as data.
var DefaultSearchProviders = [...]string{
	"searxng", "openai", "exa", "brave", "parallel", "tinyfish",
	"searchinfinity", "querit", "tavily", "firecrawl", "jina", "kagi",
	"ollama", "perplexity", "gemini", "bocha", "duckduckgo",
	"xai", "mistral",
	"serper", "serpapi", "searchapi", "parallel-mcp", "keenable", "anysearch", "degoog",
}

// DefaultFetchProviders is pi's DEFAULT_FETCH_PROVIDER_ORDER.
var DefaultFetchProviders = [...]string{
	"http", "firecrawl", "crawl4ai", "jina", "tinyfish", "querit",
	"kagi", "ollama", "parallel", "brightdata", "gemini",
}

// unsupportedSearchProviders are providers pi supports that this build does not
// register (browser cookies, ADC, Pi model registry, MCP clients).
// The table records what is known but missing, so later stages can migrate
// entries deliberately instead of rediscovering them.
var unsupportedSearchProviders = map[string]bool{
	"kimi": true,
	"you":  true, "valyu": true, "baizhi": true,
	"zai": true, "ceramic": true, "deepseek": true,
	"linkup": true, "ninerouter": true, "cloudflare": true, "tabstack": true,
	"gemini-web": true, "gemini-adc": true,
	// autom, sofya and specstream stay unsupported because their public
	// endpoint, auth placement and response shape could not be verified
	// from any record in this repository, and a guessed description would
	// register a provider that fails against the real service
	"autom": true, "sofya": true, "specstream": true,
	// brightdata stays unsupported because its SERP call needs a zone and a
	// target-URL parameter wrapping the query, neither of which a plain
	// query-parameter description can express
	"brightdata": true,
	// serpbase, search1api, serply, cloro, xcrawl, serpdive and outcrawl stay
	// unsupported: their endpoint, auth placement and response shape have not
	// been verified against a recorded real response, and a guessed
	// declaration would register a provider that fails against the service.
	// Re-enable each one only after recording its real protocol.
	"serpbase": true, "search1api": true, "serply": true,
	"cloro": true, "xcrawl": true, "serpdive": true, "outcrawl": true,
}

var providerRegistry = map[string]*Provider{}

// registerProvider adds one provider to the registry. A duplicate id replaces
// the entry; ids are unique by construction in this build and plugin providers
// arrive with their own conflict handling in a later stage.
func registerProvider(p Provider) {
	id := p.Descriptor.ID
	if id == "" {
		return
	}
	providerRegistry[id] = &p
}

func providerByID(id string) (*Provider, bool) {
	p, ok := providerRegistry[id]
	return p, ok
}

// SearchProviderDescriptors returns every implemented search provider in the
// default pool order, followed by providers registered outside the pool in
// stable id order. Configuration panels project this list; nothing here says
// whether a provider is enabled.
func SearchProviderDescriptors() []ProviderDescriptor {
	out := make([]ProviderDescriptor, 0, len(providerRegistry))
	seen := map[string]bool{}
	for _, id := range DefaultSearchProviders[:] {
		if p, ok := providerRegistry[id]; ok {
			out = append(out, p.Descriptor)
			seen[id] = true
		}
	}
	extra := make([]string, 0)
	for id := range providerRegistry {
		if !seen[id] {
			extra = append(extra, id)
		}
	}
	sort.Strings(extra)
	for _, id := range extra {
		out = append(out, providerRegistry[id].Descriptor)
	}
	return out
}

// SecretConfigKeys lists every built-in provider config key whose stored
// value is a credential: descriptor fields declared secret plus every
// field an auth rule injects. The plugin host registers these keys so no
// plugin can read a gateway-owned credential through host.config.get —
// the values stay usable by the built-in providers that own them.
func SecretConfigKeys() []string {
	seen := map[string]bool{}
	var out []string
	add := func(key string) {
		if key != "" && !seen[key] {
			seen[key] = true
			out = append(out, key)
		}
	}
	for _, d := range SearchProviderDescriptors() {
		for _, f := range d.Config {
			if f.Secret {
				add(f.Key)
			}
		}
		for _, rule := range d.Auth {
			add(rule.Field)
		}
	}
	sort.Strings(out)
	return out
}

// callFor builds the per-call handle for one provider: config access, the
// declared auth rules and the search timeout all come from the Service.
func (s *Service) callFor(ctx context.Context, p *Provider) ProviderCall {
	timeout := s.searchTimeout(ctx)
	if p.modelSearch {
		timeout = s.modelSearchTimeout(ctx)
	}
	return ProviderCall{
		svc:       s,
		id:        p.Descriptor.ID,
		auth:      p.Descriptor.Auth,
		labelText: p.Descriptor.Label,
		timeout:   timeout,
	}
}

// SearchAvailable reports whether at least one enabled search provider is
// usable right now.
func (s *Service) SearchAvailable(ctx context.Context) bool {
	if s == nil {
		return false
	}
	lookup := s.searchProviderLookup()
	snapshot := s.providerStateSnapshot(ctx)
	for _, id := range snapshot.enabled {
		p, ok := lookup[id]
		if !ok {
			continue
		}
		if snapshot.aggregate[id] && p.available(ctx, s.callFor(ctx, p)).Available {
			return true
		}
	}
	return false
}

// builtinSearchSeed declares one built-in provider: its label, what it can
// honour from a request, where it lives and how its credential is injected.
// Everything else about the provider is its restSpec description, or - for the
// protocols that are not a REST/JSON mapping - a shared protocol adapter.
type builtinSearchSeed struct {
	label        string
	capabilities Capabilities
	baseURL      string
	baseURLKey   string
	apiKey       bool
	// optionalKey marks a credential that only upgrades the request: the
	// provider runs keyless without it instead of reporting unavailable
	optionalKey bool
	authIn      AuthIn
	authName    string
	authPrefix  string
	// defaultModel, when set, declares a WEB_TOOLS_<ID>_MODEL config field
	// whose fallback is the model the provider uses when neither the caller
	// nor the configuration names one
	defaultModel string
}

var builtinSearchSeeds = map[string]builtinSearchSeed{
	"searxng": {
		label:        "SearXNG",
		capabilities: Capabilities{CapabilityRecency, CapabilityDomain, CapabilityCategory},
		baseURLKey:   KeySearxngURL,
	},
	"openai": {
		label:        "OpenAI",
		capabilities: Capabilities{CapabilityAnswer, CapabilityDomain, CapabilityModel},
		baseURL:      openaiResponses,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
		defaultModel: "gpt-4o-mini",
	},
	"exa": {
		label:        "Exa",
		capabilities: Capabilities{CapabilityInlineContent, CapabilityRecency, CapabilityDomain, CapabilityCategory},
		baseURL:      exaEndpoint,
		apiKey:       true,
		optionalKey:  true,
		authIn:       AuthHeader,
		authName:     "x-api-key",
	},
	"brave": {
		label:        "Brave",
		capabilities: Capabilities{CapabilityRecency, CapabilityDomain},
		baseURL:      braveEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "X-Subscription-Token",
	},
	"parallel": {
		label:        "Parallel",
		capabilities: Capabilities{CapabilityObjective},
		baseURL:      parallelEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "x-api-key",
	},
	"tinyfish": {
		label:        "TinyFish",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      tinyfishEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "X-API-Key",
	},
	"searchinfinity": {
		label:        "SearchInfinity",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      searchInfinityEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"querit": {
		label:        "Querit",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      queritEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"tavily": {
		label:        "Tavily",
		capabilities: Capabilities{CapabilityAnswer, CapabilityInlineContent, CapabilityRecency, CapabilityDomain, CapabilityCategory},
		baseURL:      tavilyEndpoint,
		apiKey:       true,
		authIn:       AuthBody,
		authName:     "api_key",
	},
	"firecrawl": {
		label:        "Firecrawl",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      firecrawlBase,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"jina": {
		label:        "Jina",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      jinaSearchEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"kagi": {
		label:        "Kagi",
		capabilities: Capabilities{CapabilityRecency},
		baseURL:      kagiSearchEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bot ",
	},
	"ollama": {
		label:        "Ollama",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      ollamaBaseDefault,
		baseURLKey:   KeyOllamaURL,
	},
	"perplexity": {
		label:        "Perplexity",
		capabilities: Capabilities{CapabilityAnswer, CapabilityDomain, CapabilityModel},
		baseURL:      perplexityEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"gemini": {
		label:        "Gemini",
		capabilities: Capabilities{CapabilityAnswer, CapabilityDomain, CapabilityModel},
		baseURL:      geminiEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "x-goog-api-key",
		defaultModel: "gemini-2.0-flash",
	},
	"bocha": {
		label:        "Bocha",
		capabilities: Capabilities{CapabilityInlineContent},
		baseURL:      bochaEndpoint,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"duckduckgo": {
		label:        "DuckDuckGo",
		capabilities: Capabilities{CapabilityDomain},
		baseURL:      ddgEndpoint,
	},
	"xai": {
		label:        "xAI",
		capabilities: Capabilities{CapabilityAnswer, CapabilityDomain, CapabilityModel},
		baseURL:      xaiResponses,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
		defaultModel: "grok-3-mini",
	},
	"mistral": {
		label:        "Mistral",
		capabilities: Capabilities{CapabilityAnswer, CapabilityDomain, CapabilityModel},
		baseURL:      mistralConversations,
		apiKey:       true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
		defaultModel: "mistral-medium-latest",
	},
	"serper": {
		label:    "Serper",
		baseURL:  serperEndpoint,
		apiKey:   true,
		authIn:   AuthHeader,
		authName: "X-API-KEY",
	},
	"serpapi": {
		label:    "SerpAPI",
		baseURL:  serpapiEndpoint,
		apiKey:   true,
		authIn:   AuthQuery,
		authName: "api_key",
	},
	"searchapi": {
		label:    "SearchApi",
		baseURL:  searchapiEndpoint,
		apiKey:   true,
		authIn:   AuthQuery,
		authName: "api_key",
	},
	"parallel-mcp": {
		label:        "Parallel MCP",
		capabilities: Capabilities{CapabilityObjective, CapabilityRecency, CapabilityDomain},
		baseURL:      parallelMCPEndpoint,
		apiKey:       true,
		optionalKey:  true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"keenable": {
		label:        "Keenable",
		capabilities: Capabilities{CapabilityRecency, CapabilityDomain, CapabilityObjective},
		baseURL:      keenableEndpoint,
		apiKey:       true,
		optionalKey:  true,
		authIn:       AuthHeader,
		authName:     "X-API-Key",
	},
	"anysearch": {
		label:        "AnySearch",
		capabilities: Capabilities{CapabilityInlineContent, CapabilityDomain},
		baseURL:      anysearchEndpoint,
		apiKey:       true,
		optionalKey:  true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
	"degoog": {
		label:        "Degoog",
		capabilities: Capabilities{CapabilityRecency, CapabilityDomain, CapabilityInlineContent},
		baseURL:      degoogBaseDefault,
		apiKey:       true,
		optionalKey:  true,
		authIn:       AuthHeader,
		authName:     "Authorization",
		authPrefix:   "Bearer ",
	},
}

// builtinSearchDescriptor builds the declared description for one built-in
// provider. Every implemented provider must have one: a provider without a
// descriptor cannot be projected onto the configuration panel or injected.
func builtinSearchDescriptor(id string) ProviderDescriptor {
	seed, ok := builtinSearchSeeds[id]
	if !ok {
		return ProviderDescriptor{ID: id, Label: id}
	}
	descriptor := ProviderDescriptor{
		ID:           id,
		Label:        seed.label,
		Capabilities: append(Capabilities(nil), seed.capabilities...),
	}
	baseKey := seed.baseURLKey
	if baseKey == "" {
		baseKey = providerBaseURLConfig(id)
	}
	if seed.baseURL != "" || seed.baseURLKey != "" {
		descriptor.Config = append(descriptor.Config, ConfigField{
			Key:         baseKey,
			Label:       seed.label + " 服务地址",
			Type:        ConfigFieldString,
			Fallback:    seed.baseURL,
			Description: seed.label + " 服务的基础地址",
		})
	}
	if seed.defaultModel != "" {
		descriptor.Config = append(descriptor.Config, ConfigField{
			Key:         providerModelConfigKey(id),
			Label:       seed.label + " 模型",
			Type:        ConfigFieldString,
			Fallback:    seed.defaultModel,
			Description: seed.label + " 模型内搜索使用的默认模型",
		})
	}
	if seed.apiKey {
		key := providerAPIKeyConfig(id)
		descriptor.Config = append(descriptor.Config, ConfigField{
			Key:         key,
			Label:       seed.label + " API KEY",
			Type:        ConfigFieldString,
			Secret:      true,
			Description: seed.label + " 服务的 API KEY（只写不读）",
		})
		descriptor.Auth = append(descriptor.Auth, AuthRule{
			Field:    key,
			In:       seed.authIn,
			Name:     seed.authName,
			Prefix:   seed.authPrefix,
			Optional: seed.optionalKey,
		})
	}
	return descriptor
}

// providerLabelOf resolves the display label for one provider id.
func providerLabelOf(id string) string {
	if seed, ok := builtinSearchSeeds[id]; ok && seed.label != "" {
		return seed.label
	}
	if p, ok := providerByID(id); ok && p.Descriptor.Label != "" {
		return p.Descriptor.Label
	}
	return id
}

// keyRequiredAvailability reports a provider as usable once its credential is
// configured. The reason names the config key and never the value.
func keyRequiredAvailability(id string) AvailabilityCheck {
	label := providerLabelOf(id)
	key := providerAPIKeyConfig(id)
	return func(ctx context.Context, call ProviderCall) Availability {
		if call.hasSecret(ctx, key) {
			return Availability{Available: true}
		}
		return Availability{Reason: label + " API key not found: set " + key}
	}
}

// keyRequiredAvailable is the Service-based availability check the web_fetch
// provider registry still uses; web_search moved to descriptor availability,
// which can name the reason a provider cannot run.
func keyRequiredAvailable(id string) func(ctx context.Context, s *Service) bool {
	return func(ctx context.Context, s *Service) bool {
		if s == nil {
			return false
		}
		return strings.TrimSpace(s.providerKey(ctx, id)) != ""
	}
}

// baseConfiguredAvailability reports a provider as usable once its base URL
// is configured. Operators point self-hosted providers at loopback or
// private addresses on purpose, so no host-range check gates them.
func baseConfiguredAvailability(id string) AvailabilityCheck {
	label := providerLabelOf(id)
	baseKey := builtinSearchSeeds[id].baseURLKey
	return func(ctx context.Context, call ProviderCall) Availability {
		base := strings.TrimSpace(call.BaseURL(ctx, builtinSearchSeeds[id].baseURL))
		if base == "" {
			return Availability{Reason: label + " base URL is not configured: set " + baseKey}
		}
		return Availability{Available: true}
	}
}

// alwaysAvailable marks a provider that needs no configuration at all.
func alwaysAvailable() AvailabilityCheck {
	return func(context.Context, ProviderCall) Availability {
		return Availability{Available: true}
	}
}

// requireKey returns the provider credential or a clear missing-key error for
// the legacy search functions that build their own request.
func (s *Service) requireKey(ctx context.Context, id, label string) (string, error) {
	key := s.providerKey(ctx, id)
	if key == "" {
		return "", newProviderError(ProviderErrorConfig, label+" API key not found: set "+providerAPIKeyConfig(id))
	}
	return key, nil
}

var errAborted = errors.New("Aborted")

func normalizeRecency(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "day", "week", "month", "year":
		return strings.ToLower(strings.TrimSpace(value))
	default:
		return ""
	}
}

func normalizeSearchResultCount(value int) int {
	if value <= 0 {
		return 5
	}
	if value > 20 {
		return 20
	}
	return value
}

// collapseWhitespace folds every run of whitespace into one space because
// upstream markdown bodies otherwise repeat their line breaks and indent
// noise into the aggregated answer and the structured results alike
func collapseWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// truncateRunes cuts s at a rune boundary so a multibyte character is never
// split by a length cap, unlike a byte slice
func truncateRunes(s string, limit int) string {
	if limit <= 0 {
		return s
	}
	runes := []rune(s)
	if len(runes) <= limit {
		return s
	}
	return string(runes[:limit])
}

// boundedSnippet is the one snippet shape every provider converges on:
// whitespace collapsed first so the cap spends its budget on visible text
func boundedSnippet(s string, limit int) string {
	return truncateRunes(collapseWhitespace(s), limit)
}

// hostnameOf extracts the display hostname from a result URL for source
// labels, returning empty when the URL carries no host
func hostnameOf(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// stringListAt renders a JSON field that may be a string or a string array
// as a list, so excerpt and highlight fields keep their item boundaries
// instead of flattening into one newline-joined blob
func stringListAt(root any, paths ...string) []string {
	for _, path := range paths {
		value, ok := lookupJSONPath(root, path)
		if !ok {
			continue
		}
		switch typed := value.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return []string{typed}
			}
		case []any:
			parts := make([]string, 0, len(typed))
			for _, entry := range typed {
				if text := flattenJSONText(entry); strings.TrimSpace(text) != "" {
					parts = append(parts, text)
				}
			}
			if len(parts) > 0 {
				return parts
			}
		}
	}
	return nil
}

func formatSearchResultsAnswer(results []SearchHit) string {
	parts := make([]string, 0, len(results))
	for _, r := range results {
		snippet := boundedSnippet(r.Snippet, 500)
		if snippet != "" {
			parts = append(parts, snippet+"\nSource: "+r.Title+" ("+r.URL+")")
		} else {
			parts = append(parts, "Source: "+r.Title+" ("+r.URL+")")
		}
	}
	return strings.Join(parts, "\n\n")
}

func normalizeDisplayHits(hits []SearchHit, numResults int) []SearchHit {
	out := make([]SearchHit, 0, len(hits))
	seen := map[string]bool{}
	for _, h := range hits {
		url := strings.TrimSpace(h.URL)
		if url == "" || seen[url] {
			continue
		}
		seen[url] = true
		title := strings.TrimSpace(h.Title)
		if title == "" {
			title = url
		}
		out = append(out, SearchHit{Title: title, URL: url, Snippet: strings.TrimSpace(h.Snippet)})
		if len(out) >= numResults {
			break
		}
	}
	return out
}
