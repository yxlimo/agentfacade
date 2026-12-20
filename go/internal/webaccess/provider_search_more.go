package webaccess

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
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
	registerSearchProvider(&searchProvider{
		ID:        "searchinfinity",
		Label:     "SearchInfinity",
		Available: keyRequiredAvailable("searchinfinity"),
		Search:    searchInfinity,
	})
	registerSearchProvider(&searchProvider{
		ID:        "querit",
		Label:     "Querit",
		Available: keyRequiredAvailable("querit"),
		Search:    searchQuerit,
	})
	registerSearchProvider(&searchProvider{
		ID:        "firecrawl",
		Label:     "Firecrawl",
		Available: keyRequiredAvailable("firecrawl"),
		Search:    searchFirecrawl,
	})
	registerSearchProvider(&searchProvider{
		ID:        "jina",
		Label:     "Jina",
		Available: keyRequiredAvailable("jina"),
		Search:    searchJina,
	})
	registerSearchProvider(&searchProvider{
		ID:        "kagi",
		Label:     "Kagi",
		Available: keyRequiredAvailable("kagi"),
		Search:    searchKagi,
	})
	registerSearchProvider(&searchProvider{
		ID:    "ollama",
		Label: "Ollama",
		Available: func(ctx context.Context, s *Service) bool {
			base := strings.TrimSpace(s.providerBaseURL(ctx, "ollama", ollamaBaseDefault))
			if base == "" {
				return false
			}
			return s.providerBaseHostAllowed(ctx, base)
		},
		Search: searchOllama,
	})
	registerSearchProvider(&searchProvider{
		ID:        "perplexity",
		Label:     "Perplexity",
		Available: keyRequiredAvailable("perplexity"),
		Search:    searchPerplexity,
	})
	registerSearchProvider(&searchProvider{
		ID:        "bocha",
		Label:     "Bocha",
		Available: keyRequiredAvailable("bocha"),
		Search:    searchBocha,
	})
	registerSearchProvider(&searchProvider{
		ID:        "duckduckgo",
		Label:     "DuckDuckGo",
		Available: func(context.Context, *Service) bool { return true },
		Search:    searchDuckDuckGo,
	})
	registerSearchProvider(&searchProvider{
		ID:    "searxng",
		Label: "SearXNG",
		Available: func(ctx context.Context, s *Service) bool {
			base := strings.TrimSpace(s.providerBaseURL(ctx, "searxng", searxngBaseDefault))
			if base == "" {
				return false
			}
			return s.providerBaseHostAllowed(ctx, base)
		},
		Search: searchSearxng,
	})
}

func searchInfinity(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "searchinfinity", "SearchInfinity")
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{"query": query, "max_results": clampProviderCount(opts.NumResults)}
	endpoint := s.providerBaseURL(ctx, "searchinfinity", searchInfinityEndpoint)
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint = joinURLPath(endpoint, "/search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "SearchInfinity", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Snippet string `json:"snippet"`
			Content string `json:"content"`
		} `json:"results"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("SearchInfinity response parse failed: %v", err)
	}
	type item struct {
		Title   string `json:"title"`
		URL     string `json:"url"`
		Snippet string `json:"snippet"`
		Content string `json:"content"`
	}
	items := make([]item, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		items = append(items, item{Title: r.Title, URL: r.URL, Snippet: r.Snippet, Content: r.Content})
	}
	if len(items) == 0 && len(decoded.Data) > 0 {
		var direct []item
		if err := json.Unmarshal(decoded.Data, &direct); err == nil {
			items = direct
		} else {
			var wrapped struct {
				Results []item `json:"results"`
			}
			if err := json.Unmarshal(decoded.Data, &wrapped); err == nil {
				items = wrapped.Results
			}
		}
	}
	resp := providerSearchResponse{}
	for _, r := range items {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Snippet, r.Content),
		})
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}

func searchQuerit(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "querit", "Querit")
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{"query": query, "count": clampProviderCount(opts.NumResults)}
	endpoint := s.providerBaseURL(ctx, "querit", queritEndpoint)
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint = joinURLPath(endpoint, "/search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Querit", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	type item struct {
		Title   string `json:"title"`
		URL     string `json:"url"`
		Snippet string `json:"snippet"`
		Content string `json:"content"`
	}
	var decoded struct {
		Results []item          `json:"results"`
		Data    json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Querit response parse failed: %v", err)
	}
	items := decoded.Results
	if len(items) == 0 && len(decoded.Data) > 0 {
		var wrapped struct {
			Results []item `json:"results"`
		}
		if err := json.Unmarshal(decoded.Data, &wrapped); err == nil {
			items = wrapped.Results
		}
	}
	resp := providerSearchResponse{}
	for _, r := range items {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Snippet, r.Content),
		})
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}

func searchFirecrawl(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "firecrawl", "Firecrawl")
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{
		"query":   query,
		"limit":   clampProviderCount(opts.NumResults),
		"sources": []string{"web"},
	}
	if opts.IncludeContent {
		payload["scrapeOptions"] = map[string]any{"formats": []string{"markdown"}}
	}
	base := strings.TrimRight(s.providerBaseURL(ctx, "firecrawl", firecrawlBase), "/")
	if !strings.HasSuffix(base, "/v1") {
		base += "/v1"
	}
	endpoint := base + "/search"
	raw, err := providerPostJSON(ctx, s, endpoint, "Firecrawl", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	type item struct {
		Title       string `json:"title"`
		URL         string `json:"url"`
		Description string `json:"description"`
		Snippet     string `json:"snippet"`
		Markdown    string `json:"markdown"`
		Content     string `json:"content"`
	}
	var decoded struct {
		Success *bool           `json:"success"`
		Data    json.RawMessage `json:"data"`
		Error   string          `json:"error"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Firecrawl response parse failed: %v", err)
	}
	if decoded.Success != nil && !*decoded.Success {
		msg := decoded.Error
		if msg == "" {
			msg = "request was not successful"
		}
		return providerSearchResponse{}, fmt.Errorf("Firecrawl API error: %s", msg)
	}
	items := make([]item, 0)
	if len(decoded.Data) > 0 {
		var web struct {
			Web []item `json:"web"`
		}
		if err := json.Unmarshal(decoded.Data, &web); err == nil && len(web.Web) > 0 {
			items = web.Web
		} else {
			var direct []item
			if err := json.Unmarshal(decoded.Data, &direct); err == nil {
				items = direct
			}
		}
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(items))
	for _, r := range items {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Description, r.Snippet, r.Content, r.Markdown),
		})
		if opts.IncludeContent {
			contents = append(contents, [2]string{r.URL, cleanSnippet(r.Markdown, r.Content)})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

func searchJina(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "jina", "Jina")
	if err != nil {
		return providerSearchResponse{}, err
	}
	endpoint := s.providerBaseURL(ctx, "jina", jinaSearchEndpoint)
	url := endpoint + "?" + encodeQuery(map[string]string{"q": query})
	raw, err := providerGetJSON(ctx, s, url, "Jina", map[string]string{
		"Authorization": "Bearer " + key,
		"Accept":        "application/json",
	})
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Data []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Description string `json:"description"`
			Content     string `json:"content"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Jina response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	for _, r := range decoded.Data {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Description, r.Content),
		})
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}

func searchKagi(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "kagi", "Kagi")
	if err != nil {
		return providerSearchResponse{}, err
	}
	endpoint := s.providerBaseURL(ctx, "kagi", kagiSearchEndpoint)
	url := endpoint + "?" + encodeQuery(map[string]string{
		"q":     query,
		"limit": fmt.Sprintf("%d", clampProviderCount(opts.NumResults)),
	})
	raw, err := providerGetJSON(ctx, s, url, "Kagi", map[string]string{"Authorization": "Bot " + key})
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Kagi response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	for _, entry := range decoded.Data {
		var item struct {
			T       int    `json:"t"`
			Title   string `json:"title"`
			URL     string `json:"url"`
			Snippet string `json:"snippet"`
		}
		if err := json.Unmarshal(entry, &item); err != nil {
			continue
		}
		if item.T != 0 || item.URL == "" {
			continue
		}
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(item.Title, item.URL),
			URL:     item.URL,
			Snippet: strings.TrimSpace(item.Snippet),
		})
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}

func searchOllama(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	base, err := s.requireSelfHostedBase(ctx, "ollama", "Ollama", ollamaBaseDefault)
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{"query": query, "max_results": clampProviderCount(opts.NumResults)}
	raw, err := providerPostJSON(ctx, s, joinURLPath(base, "/api/web_search"), "Ollama", nil, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
			Snippet string `json:"snippet"`
		} `json:"results"`
		Web struct {
			Results []struct {
				Title   string `json:"title"`
				URL     string `json:"url"`
				Content string `json:"content"`
				Snippet string `json:"snippet"`
			} `json:"results"`
		} `json:"web"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Ollama response parse failed: %v", err)
	}
	items := decoded.Results
	if len(items) == 0 {
		items = decoded.Web.Results
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(items))
	for _, r := range items {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Snippet, r.Content),
		})
		if opts.IncludeContent {
			contents = append(contents, [2]string{r.URL, cleanSnippet(r.Content, r.Snippet)})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

func searchPerplexity(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "perplexity", "Perplexity")
	if err != nil {
		return providerSearchResponse{}, err
	}
	model := strings.TrimSpace(opts.Model)
	if model == "" {
		model = "sonar"
	}
	prompt := query
	if len(opts.DomainFilter) > 0 {
		prompt = buildDomainConstrainedQuery(prompt, opts.DomainFilter, "-")
	}
	payload := map[string]any{
		"model":    model,
		"messages": []map[string]string{{"role": "user", "content": prompt}},
	}
	endpoint := s.providerBaseURL(ctx, "perplexity", perplexityEndpoint)
	if !strings.HasSuffix(endpoint, "/chat/completions") {
		endpoint = joinURLPath(endpoint, "/chat/completions")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Perplexity", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		SearchResults []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Snippet string `json:"snippet"`
			Date    string `json:"date"`
		} `json:"search_results"`
		Citations []string `json:"citations"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Perplexity response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	if len(decoded.Choices) > 0 {
		resp.Answer = strings.TrimSpace(decoded.Choices[0].Message.Content)
	}
	for _, r := range decoded.SearchResults {
		if r.URL == "" {
			continue
		}
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: strings.TrimSpace(r.Snippet),
		})
	}
	if len(resp.Results) == 0 {
		for _, citation := range decoded.Citations {
			if strings.TrimSpace(citation) == "" {
				continue
			}
			resp.Results = append(resp.Results, SearchHit{
				Title:   citation,
				URL:     citation,
				Snippet: "",
			})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if resp.Answer == "" && len(resp.Results) == 0 {
		return providerSearchResponse{}, fmt.Errorf("Perplexity returned no answer or citations")
	}
	return resp, nil
}

func searchBocha(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "bocha", "Bocha")
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{
		"query":   query,
		"count":   clampProviderCount(opts.NumResults),
		"summary": opts.IncludeContent,
	}
	endpoint := s.providerBaseURL(ctx, "bocha", bochaEndpoint)
	if !strings.HasSuffix(endpoint, "/web-search") {
		endpoint = joinURLPath(endpoint, "/v1/web-search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Bocha", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			WebPages struct {
				Value []struct {
					Name     string `json:"name"`
					URL      string `json:"url"`
					Snippet  string `json:"snippet"`
					Summary  string `json:"summary"`
					SiteName string `json:"siteName"`
				} `json:"value"`
			} `json:"webPages"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Bocha response parse failed: %v", err)
	}
	if decoded.Code != 0 && decoded.Code != 200 {
		return providerSearchResponse{}, fmt.Errorf("Bocha API error %d: %s", decoded.Code, strings.TrimSpace(decoded.Msg))
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(decoded.Data.WebPages.Value))
	for _, r := range decoded.Data.WebPages.Value {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Name, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Snippet, r.Summary),
		})
		if opts.IncludeContent {
			contents = append(contents, [2]string{r.URL, cleanSnippet(r.Summary, r.Snippet)})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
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

func searchDuckDuckGo(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	endpoint := s.providerBaseURL(ctx, "duckduckgo", ddgEndpoint)
	url := endpoint + "?" + encodeQuery(map[string]string{"q": query})
	req, err := newProviderGetRequest(ctx, url, "DuckDuckGo", map[string]string{
		"Accept":     "text/html,application/xhtml+xml",
		"User-Agent": "Mozilla/5.0 (compatible; AgentFacade/1.0)",
	})
	if err != nil {
		return providerSearchResponse{}, err
	}
	raw, status, err := doRawProviderRequest(ctx, s, req, "DuckDuckGo")
	if err != nil {
		return providerSearchResponse{}, err
	}
	if status < 200 || status >= 300 {
		if status == 429 || status == 403 {
			return providerSearchResponse{}, fmt.Errorf("DuckDuckGo API error %d: request blocked or rate limited", status)
		}
		return providerSearchResponse{}, fmt.Errorf("DuckDuckGo API error %d", status)
	}
	body := string(raw)
	links := ddgLinkPattern.FindAllStringSubmatch(body, -1)
	snippets := ddgSnippetPattern.FindAllStringSubmatch(body, -1)
	resp := providerSearchResponse{}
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
			Snippet: snippet,
		})
	}
	resp.Results = applyDomainFilter(resp.Results, opts.DomainFilter)
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if len(resp.Results) == 0 {
		return providerSearchResponse{}, fmt.Errorf("DuckDuckGo returned no results (the HTML endpoint may be rate limiting or blocking requests)")
	}
	return resp, nil
}

func searchSearxng(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	base, err := s.requireSelfHostedBase(ctx, "searxng", "SearXNG", searxngBaseDefault)
	if err != nil {
		return providerSearchResponse{}, err
	}
	q := buildDomainConstrainedQuery(query, opts.DomainFilter, "-")
	params := map[string]string{
		"q":      q,
		"format": "json",
	}
	if opts.Category != "" {
		params["categories"] = opts.Category
	}
	if opts.RecencyFilter != "" {
		params["time_range"] = opts.RecencyFilter
	}
	endpoint := base
	if !strings.HasSuffix(strings.TrimRight(endpoint, "/"), "/search") {
		endpoint = joinURLPath(base, "/search")
	}
	endpoint += "?" + encodeQuery(params)
	raw, err := providerGetJSON(ctx, s, endpoint, "SearXNG", nil)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("SearXNG response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	for _, r := range decoded.Results {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: strings.TrimSpace(r.Content),
		})
	}
	resp.Results = applyDomainFilter(resp.Results, opts.DomainFilter)
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}
