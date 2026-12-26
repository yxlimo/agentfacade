package webaccess

// provider_search_more.go holds the remaining search data descriptions plus the
// one protocol that is not a REST/JSON mapping: DuckDuckGo's HTML endpoint, which
// is parsed as a shared HTML-SERP adapter. No branch here selects a provider by
// id.

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

const (
	searchInfinityEndpoint = "https://api.searchinfinity.ai/v1/search"
	queritEndpoint         = "https://api.querit.ai/v1/search"
	firecrawlBase          = "https://api.firecrawl.dev"
	jinaSearchEndpoint     = "https://s.jina.ai/"
	kagiSearchEndpoint     = "https://kagi.com/api/v0/search"
	ollamaBaseDefault      = "http://localhost:11434"
	perplexityEndpoint     = "https://api.perplexity.ai/chat/completions"
	bochaEndpoint          = "https://api.bochaai.com/v1/web-search"
	searxngBaseDefault     = ""
	ddgEndpoint            = "https://html.duckduckgo.com/html/"
)

func init() {
	registerDataProvider(builtinSearchDescriptor("searchinfinity"), restSpec{
		BaseURL: searchInfinityEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "max_results", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:    []string{"results", "data", "data.results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "content"},
			Content: []string{"content"},
		},
	}, keyRequiredAvailability("searchinfinity"))

	registerDataProvider(builtinSearchDescriptor("querit"), restSpec{
		BaseURL: queritEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "count", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:    []string{"results", "data", "data.results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "content"},
			Content: []string{"content"},
		},
	}, keyRequiredAvailability("querit"))

	registerDataProvider(builtinSearchDescriptor("firecrawl"), restSpec{
		BaseURL: firecrawlBase,
		Path:    "/v1/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "limit", Source: restFromNumResults, Value: 5},
			{Name: "sources", Source: restFromConstant, Value: []any{"web"}},
			{Name: "scrapeOptions", Source: restFromConstant, Value: map[string]any{"formats": []any{"markdown"}}, OnlyWhen: restFromIncludeContent},
		},
		// Firecrawl reports failures inside a 200 body; a missing success flag
		// means the request was not rejected
		Failure: []restFailure{{Paths: []string{"success"}, Message: []string{"error"}}},
		Results: restResults{
			List:    []string{"data.web", "data"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"description", "snippet", "content", "markdown"},
			Content: []string{"markdown", "content"},
		},
	}, keyRequiredAvailability("firecrawl"))

	registerDataProvider(builtinSearchDescriptor("jina"), restSpec{
		BaseURL: jinaSearchEndpoint,
		Method:  "GET",
		Query: []restParam{
			{Name: "q", Source: restFromQuery},
		},
		Results: restResults{
			List:    []string{"data"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"description", "content"},
			Content: []string{"content"},
		},
	}, keyRequiredAvailability("jina"))

	registerDataProvider(builtinSearchDescriptor("kagi"), restSpec{
		BaseURL: kagiSearchEndpoint,
		Method:  "GET",
		Query: []restParam{
			{Name: "q", Source: restFromQuery},
			{Name: "limit", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List: []string{"data"},
			// Kagi interleaves non-result entries into the same array and
			// flags them with a non-zero type
			SkipWhenTruthy: []string{"t"},
			Title:          []string{"title"},
			URL:            []string{"url"},
			Snippet:        []string{"snippet"},
		},
	}, keyRequiredAvailability("kagi"))

	registerDataProvider(builtinSearchDescriptor("ollama"), restSpec{
		BaseURL: ollamaBaseDefault,
		Path:    "/api/web_search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "max_results", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:    []string{"results", "web.results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "content"},
			Content: []string{"content", "snippet"},
		},
	}, baseConfiguredAvailability("ollama"))

	registerDataProvider(builtinSearchDescriptor("perplexity"), restSpec{
		BaseURL: perplexityEndpoint,
		Path:    "/chat/completions",
		Body: []restParam{
			{Name: "model", Source: restFromModel, Value: "sonar"},
			{Name: "messages.0.role", Source: restFromConstant, Value: "user"},
			{Name: "messages.0.content", Source: restFromQueryConstrained},
		},
		Results: restResults{
			// A response may carry search results, bare citation URLs, or both
			List:     []string{"search_results"},
			Fallback: []string{"citations"},
			Title:    []string{"title"},
			URL:      []string{"url"},
			Snippet:  []string{"snippet"},
		},
		Answer:            []string{"choices.0.message.content"},
		EmptyResultsError: "Perplexity returned no answer or citations",
	}, keyRequiredAvailability("perplexity"))

	registerDataProvider(builtinSearchDescriptor("bocha"), restSpec{
		BaseURL: bochaEndpoint,
		Path:    "/v1/web-search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "count", Source: restFromNumResults, Value: 5},
			{Name: "summary", Source: restFromIncludeContent},
		},
		Failure: []restFailure{{Paths: []string{"code"}, Success: []string{"0", "200"}, Message: []string{"msg"}}},
		Results: restResults{
			List:    []string{"data.webPages.value"},
			Title:   []string{"name", "title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "summary"},
			Content: []string{"summary", "snippet"},
		},
	}, keyRequiredAvailability("bocha"))

	registerDataProvider(builtinSearchDescriptor("searxng"), restSpec{
		BaseURL: searxngBaseDefault,
		Method:  "GET",
		Path:    "/search",
		Query: []restParam{
			{Name: "q", Source: restFromQueryConstrained},
			{Name: "format", Source: restFromConstant, Value: "json"},
			{Name: "categories", Source: restFromCategory},
			{Name: "time_range", Source: restFromRecencyFilter},
		},
		Results: restResults{
			List:    []string{"results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"content"},
		},
		FilterDomainsBeforeTruncate: true,
	}, baseConfiguredAvailability("searxng"))

	// The HTML endpoint cannot be described as a JSON mapping, so its search
	// function is the shared HTML-SERP parser rather than a data description
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("duckduckgo"),
		Available:  alwaysAvailable(),
		Search:     searchDuckDuckGoHTML,
	})
}

var (
	ddgLinkPattern    = regexp.MustCompile(`(?s)<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>`)
	ddgSnippetPattern = regexp.MustCompile(`(?s)<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</a>`)
	htmlTagPattern    = regexp.MustCompile(`(?s)<[^>]*>`)
)

func stripHTMLTags(fragment string) string {
	text := htmlTagPattern.ReplaceAllString(fragment, "")
	text = html.UnescapeString(text)
	return strings.TrimSpace(strings.Join(strings.Fields(text), " "))
}

func resolveDDGLink(raw string) string {
	decoded := html.UnescapeString(strings.TrimSpace(raw))
	if strings.HasPrefix(decoded, "//") {
		decoded = "https:" + decoded
	}
	u, err := url.Parse(decoded)
	if err != nil {
		return decoded
	}
	if strings.Contains(strings.ToLower(u.Hostname()), "duckduckgo.com") {
		if target := u.Query().Get("uddg"); target != "" {
			return target
		}
	}
	return decoded
}

// searchDuckDuckGoHTML reads the HTML search page. Only the page's own markup
// decides the fields, so this stays a protocol adapter for HTML SERP endpoints
// rather than a data description.
func searchDuckDuckGoHTML(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	outbound := outboundRequest{
		Label:  call.label(),
		Method: http.MethodGet,
		URL:    call.BaseURL(ctx, ddgEndpoint),
		Query:  url.Values{"q": {req.Query}},
		Header: map[string]string{
			"Accept":     "text/html,application/xhtml+xml",
			"User-Agent": "Mozilla/5.0 (compatible; AgentFacade/1.0)",
		},
	}
	if strings.TrimSpace(req.Query) != "" {
		outbound.redact = append(outbound.redact, req.Query)
	}
	raw, _, err := call.send(ctx, outbound)
	if err != nil {
		return SearchResponse{}, err
	}
	body := string(raw)
	links := ddgLinkPattern.FindAllStringSubmatch(body, -1)
	snippets := ddgSnippetPattern.FindAllStringSubmatch(body, -1)
	resp := SearchResponse{}
	for i, match := range links {
		linkURL := resolveDDGLink(match[1])
		if linkURL == "" || strings.Contains(linkURL, "duckduckgo.com/y.js") {
			continue
		}
		title := stripHTMLTags(match[2])
		snippet := ""
		if i < len(snippets) {
			snippet = stripHTMLTags(snippets[i][1])
		}
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(title, linkURL),
			URL:     linkURL,
			Snippet: collapseWhitespace(snippet),
		})
	}
	resp.Results = applyDomainFilter(resp.Results, req.DomainFilter)
	resp.Results = normalizeDisplayHits(resp.Results, req.NumResults)
	if len(resp.Results) == 0 {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, call.label()+" returned no results (the HTML endpoint may be rate limiting or blocking requests)")
	}
	// The answer is rendered here so a caller never sees the aggregator
	// fallback rebuild it from unbounded snippets
	resp.Answer = formatSearchResultsAnswer(resp.Results)
	return resp, nil
}

// decodeJSONBody is the protocol-adapter decode step: a non-JSON body is an
// invalid response, classified so callers never parse text.
func decodeJSONBody(label string, raw []byte, target any) error {
	if err := json.Unmarshal(raw, target); err != nil {
		return newProviderError(ProviderErrorInvalidResponse, fmt.Sprintf("%s response parse failed: %v", label, err))
	}
	return nil
}
