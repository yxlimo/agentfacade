package webaccess

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// DefaultSearchProviders is the default pool in pi's ALL_SEARCH_PROVIDERS
// order, extended with duckduckgo (HTML parsing, no credential).
var DefaultSearchProviders = [...]string{
	"searxng", "openai", "exa", "brave", "parallel", "tinyfish",
	"searchinfinity", "querit", "tavily", "firecrawl", "jina", "kagi",
	"ollama", "perplexity", "gemini", "bocha", "duckduckgo",
}

// DefaultFetchProviders is pi's DEFAULT_FETCH_PROVIDER_ORDER.
var DefaultFetchProviders = [...]string{
	"http", "firecrawl", "crawl4ai", "jina", "tinyfish", "querit",
	"kagi", "ollama", "parallel", "brightdata", "gemini",
}

// unsupportedSearchProviders are providers pi supports that this build trims
// (browser cookies, ADC, Pi model registry, MCP clients). An explicit request
// for one must fail loudly instead of falling back to "auto".
var unsupportedSearchProviders = map[string]bool{
	"kimi": true, "parallel-mcp": true, "degoog": true, "anysearch": true,
	"xai": true, "mistral": true, "you": true, "valyu": true, "baizhi": true,
	"zai": true, "keenable": true, "ceramic": true, "deepseek": true,
	"linkup": true, "ninerouter": true, "cloudflare": true, "tabstack": true,
	"gemini-web": true, "gemini-adc": true,
	"serper": true, "serpapi": true, "serply": true, "searchapi": true,
	"serpbase": true, "autom": true, "cloro": true, "xcrawl": true,
	"serpdive": true, "search1api": true, "outcrawl": true, "sofya": true,
	"specstream": true, "brightdata": true,
}

type providerSearchOptions struct {
	NumResults     int
	IncludeContent bool
	RecencyFilter  string
	DomainFilter   []string
	Category       string
	Objective      string
	Model          string
}

type inlineContent struct {
	URL     string
	Title   string
	Content string
}

type providerSearchResponse struct {
	Answer        string
	Results       []SearchHit
	InlineContent []inlineContent
}

type searchProvider struct {
	ID        string
	Label     string
	Available func(ctx context.Context, s *Service) bool
	Search    func(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error)
}

var searchProviderRegistry = map[string]*searchProvider{}

func registerSearchProvider(p *searchProvider) {
	searchProviderRegistry[p.ID] = p
}

func isSupportedSearchProvider(id string) bool {
	_, ok := searchProviderRegistry[id]
	return ok
}

func searchProviderLabel(id string) string {
	if p, ok := searchProviderRegistry[id]; ok && p.Label != "" {
		return p.Label
	}
	return id
}

func (p *searchProvider) available(ctx context.Context, s *Service) bool {
	if p.Available == nil {
		return true
	}
	return p.Available(ctx, s)
}

// SearchAvailable reports whether at least one configured search provider is
// usable right now.
func (s *Service) SearchAvailable(ctx context.Context) bool {
	if s == nil {
		return false
	}
	for _, id := range s.enabledSearchProviders(ctx) {
		p, ok := searchProviderRegistry[id]
		if !ok {
			continue
		}
		if p.available(ctx, s) {
			return true
		}
	}
	return false
}

// keyRequiredAvailable is the common availability check for providers that
// must be configured with an API key.
func keyRequiredAvailable(id string) func(ctx context.Context, s *Service) bool {
	return func(ctx context.Context, s *Service) bool {
		return s.providerKey(ctx, id) != ""
	}
}

// requireKey returns the provider credential or a clear missing-key error.
func (s *Service) requireKey(ctx context.Context, id, label string) (string, error) {
	key := s.providerKey(ctx, id)
	if key == "" {
		return "", fmt.Errorf("%s API key not found: set %s", label, providerAPIKeyConfig(id))
	}
	return key, nil
}

func (s *Service) requireSelfHostedBase(ctx context.Context, id, label, def string) (string, error) {
	base := strings.TrimSpace(s.providerBaseURL(ctx, id, def))
	if base == "" {
		return "", fmt.Errorf("%s base URL is not configured: set %s", label, providerBaseURLConfig(id))
	}
	if !s.providerBaseHostAllowed(ctx, base) {
		return "", fmt.Errorf("%s base URL %q targets a private address; set %s=true to allow self-hosted endpoints", label, base, KeyAllowPrivateHosts)
	}
	return base, nil
}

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

func formatSearchResultsAnswer(results []SearchHit) string {
	parts := make([]string, 0, len(results))
	for _, r := range results {
		if r.Snippet != "" {
			parts = append(parts, r.Snippet+"\nSource: "+r.Title+" ("+r.URL+")")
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

var errAborted = errors.New("Aborted")
