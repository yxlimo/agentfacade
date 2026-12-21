package webaccess

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const (
	tavilyEndpoint   = "https://api.tavily.com/search"
	exaEndpoint      = "https://api.exa.ai/search"
	braveEndpoint    = "https://api.search.brave.com/res/v1/web/search"
	openaiResponses  = "https://api.openai.com/v1/responses"
	geminiEndpoint   = "https://generativelanguage.googleapis.com/v1beta/models"
	parallelEndpoint = "https://api.parallel.ai/v1beta/search"
	tinyfishEndpoint = "https://api.search.tinyfish.ai"
)

func init() {
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("tavily"),
		Available:  keyRequiredAvailability("tavily"),
		Search:     legacySearch(searchTavily),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("exa"),
		Available:  keyRequiredAvailability("exa"),
		Search:     legacySearch(searchExa),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("brave"),
		Available:  keyRequiredAvailability("brave"),
		Search:     legacySearch(searchBrave),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("gemini"),
		Available:  keyRequiredAvailability("gemini"),
		Search:     legacySearch(searchGemini),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("openai"),
		Available:  keyRequiredAvailability("openai"),
		Search:     legacySearch(searchOpenAI),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("parallel"),
		Available:  keyRequiredAvailability("parallel"),
		Search:     legacySearch(searchParallel),
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("tinyfish"),
		Available:  keyRequiredAvailability("tinyfish"),
		Search:     legacySearch(searchTinyFish),
	})
}

func searchTavily(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "tavily", "Tavily")
	if err != nil {
		return providerSearchResponse{}, err
	}
	includeDomains, excludeDomains := domainFilterLists(opts.DomainFilter)
	payload := map[string]any{
		"api_key":        key,
		"query":          query,
		"max_results":    clampProviderCount(opts.NumResults),
		"search_depth":   "basic",
		"include_answer": true,
	}
	if opts.IncludeContent {
		payload["search_depth"] = "advanced"
		payload["include_raw_content"] = true
	}
	if opts.RecencyFilter != "" {
		payload["time_range"] = opts.RecencyFilter
	}
	if opts.Category == "news" {
		payload["topic"] = "news"
	}
	if len(includeDomains) > 0 {
		payload["include_domains"] = includeDomains
	}
	if len(excludeDomains) > 0 {
		payload["exclude_domains"] = excludeDomains
	}
	endpoint := s.providerBaseURL(ctx, "tavily", tavilyEndpoint)
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint = joinURLPath(endpoint, "/search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Tavily", nil, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Answer  string `json:"answer"`
		Results []struct {
			Title      string `json:"title"`
			URL        string `json:"url"`
			Content    string `json:"content"`
			RawContent string `json:"raw_content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Tavily response parse failed: %v", err)
	}
	resp := providerSearchResponse{Answer: strings.TrimSpace(decoded.Answer)}
	contents := make([][2]string, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: strings.TrimSpace(r.Content),
		})
		if opts.IncludeContent {
			content := r.RawContent
			if strings.TrimSpace(content) == "" {
				content = r.Content
			}
			contents = append(contents, [2]string{r.URL, content})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

func searchExa(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "exa", "Exa")
	if err != nil {
		return providerSearchResponse{}, err
	}
	includeDomains, excludeDomains := domainFilterLists(opts.DomainFilter)
	payload := map[string]any{
		"query":      query,
		"numResults": clampProviderCount(opts.NumResults),
	}
	if opts.Category != "" {
		payload["category"] = opts.Category
	}
	if opts.RecencyFilter != "" {
		cutoff := s.now().Add(-time.Duration(recencyDays(opts.RecencyFilter)) * 24 * time.Hour)
		payload["startPublishedDate"] = cutoff.UTC().Format(time.RFC3339)
	}
	if len(includeDomains) > 0 {
		payload["includeDomains"] = includeDomains
	}
	if len(excludeDomains) > 0 {
		payload["excludeDomains"] = excludeDomains
	}
	if opts.IncludeContent {
		payload["contents"] = map[string]any{"text": map[string]any{"maxCharacters": 2000}}
	}
	endpoint := s.providerBaseURL(ctx, "exa", exaEndpoint)
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint = joinURLPath(endpoint, "/search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Exa", map[string]string{"x-api-key": key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results []struct {
			Title         string   `json:"title"`
			URL           string   `json:"url"`
			Text          string   `json:"text"`
			Summary       string   `json:"summary"`
			Highlights    []string `json:"highlights"`
			PublishedDate string   `json:"publishedDate"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Exa response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		snippet := ""
		if len(r.Highlights) > 0 {
			snippet = r.Highlights[0]
		}
		snippet = cleanSnippet(snippet, r.Text, r.Summary)
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: snippet,
		})
		if opts.IncludeContent {
			content := cleanSnippet(r.Text, r.Summary, strings.Join(r.Highlights, "\n"))
			contents = append(contents, [2]string{r.URL, content})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

func searchBrave(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "brave", "Brave")
	if err != nil {
		return providerSearchResponse{}, err
	}
	q := buildDomainConstrainedQuery(query, opts.DomainFilter, "-")
	params := map[string]string{
		"q":     q,
		"count": fmt.Sprintf("%d", clampProviderCount(opts.NumResults)),
	}
	if opts.RecencyFilter != "" {
		params["freshness"] = opts.RecencyFilter
	}
	endpoint := s.providerBaseURL(ctx, "brave", braveEndpoint)
	if !strings.Contains(endpoint, "search") {
		endpoint = joinURLPath(endpoint, "/res/v1/web/search")
	}
	url := endpoint + "?" + encodeQuery(params)
	raw, err := providerGetJSON(ctx, s, url, "Brave", map[string]string{
		"X-Subscription-Token": key,
		"Accept":               "application/json",
	})
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Web struct {
			Results []struct {
				Title        string `json:"title"`
				URL          string `json:"url"`
				Description  string `json:"description"`
				ExtraSnippet string `json:"extra_snippets"`
			} `json:"results"`
		} `json:"web"`
		Grounding struct {
			Generic []struct {
				Title   string `json:"title"`
				URL     string `json:"url"`
				Snippet string `json:"snippet"`
			} `json:"generic"`
		} `json:"grounding"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Brave response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	for _, r := range decoded.Web.Results {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: strings.TrimSpace(r.Description),
		})
	}
	for _, g := range decoded.Grounding.Generic {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(g.Title, g.URL),
			URL:     g.URL,
			Snippet: strings.TrimSpace(g.Snippet),
		})
	}
	if len(resp.Results) == 0 {
		return providerSearchResponse{}, fmt.Errorf("Brave returned no results")
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	return resp, nil
}

func sanitizeGeminiModel(model string) string {
	model = strings.TrimSpace(model)
	if model == "" {
		return "gemini-2.0-flash"
	}
	for i := 0; i < len(model); i++ {
		c := model[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' {
			continue
		}
		return "gemini-2.0-flash"
	}
	return model
}

func searchGemini(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "gemini", "Gemini")
	if err != nil {
		return providerSearchResponse{}, err
	}
	model := sanitizeGeminiModel(opts.Model)
	prompt := query
	if len(opts.DomainFilter) > 0 {
		prompt = buildDomainConstrainedQuery(prompt, opts.DomainFilter, "-")
	}
	payload := map[string]any{
		"contents": []map[string]any{
			{"parts": []map[string]string{{"text": prompt}}},
		},
		"tools": []map[string]any{{"google_search": map[string]any{}}},
	}
	base := s.providerBaseURL(ctx, "gemini", geminiEndpoint)
	endpoint := strings.TrimRight(base, "/")
	if !strings.Contains(endpoint, "/models/") {
		endpoint = endpoint + "/" + model + ":generateContent"
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Gemini", map[string]string{"x-goog-api-key": key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
			GroundingMetadata struct {
				GroundingChunks []struct {
					Web struct {
						URI   string `json:"uri"`
						Title string `json:"title"`
					} `json:"web"`
				} `json:"groundingChunks"`
			} `json:"groundingMetadata"`
		} `json:"candidates"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Gemini response parse failed: %v", err)
	}
	resp := providerSearchResponse{}
	var answerParts []string
	for _, c := range decoded.Candidates {
		for _, part := range c.Content.Parts {
			if strings.TrimSpace(part.Text) != "" {
				answerParts = append(answerParts, part.Text)
			}
		}
		for _, chunk := range c.GroundingMetadata.GroundingChunks {
			if chunk.Web.URI == "" {
				continue
			}
			resp.Results = append(resp.Results, SearchHit{
				Title:   titleOrURL(chunk.Web.Title, chunk.Web.URI),
				URL:     chunk.Web.URI,
				Snippet: "",
			})
		}
	}
	resp.Answer = strings.TrimSpace(strings.Join(answerParts, "\n"))
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if resp.Answer == "" && len(resp.Results) == 0 {
		return providerSearchResponse{}, fmt.Errorf("Gemini returned no answer or grounding results")
	}
	return resp, nil
}

func searchOpenAI(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "openai", "OpenAI")
	if err != nil {
		return providerSearchResponse{}, err
	}
	model := strings.TrimSpace(opts.Model)
	if model == "" {
		model = "gpt-4o-mini"
	}
	prompt := query
	if len(opts.DomainFilter) > 0 {
		prompt = buildDomainConstrainedQuery(prompt, opts.DomainFilter, "-")
	}
	payload := map[string]any{
		"model": model,
		"input": prompt,
		"tools": []map[string]any{{"type": "web_search"}},
	}
	endpoint := s.providerBaseURL(ctx, "openai", openaiResponses)
	if !strings.HasSuffix(endpoint, "/responses") {
		endpoint = joinURLPath(endpoint, "/responses")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "OpenAI", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		OutputText string `json:"output_text"`
		Output     []struct {
			Type    string `json:"type"`
			Content []struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				Annotations []struct {
					Type  string `json:"type"`
					URL   string `json:"url"`
					Title string `json:"title"`
				} `json:"annotations"`
			} `json:"content"`
		} `json:"output"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("OpenAI response parse failed: %v", err)
	}
	if decoded.Error != nil && decoded.Error.Message != "" {
		return providerSearchResponse{}, fmt.Errorf("OpenAI response error: %s", decoded.Error.Message)
	}
	resp := providerSearchResponse{}
	var texts []string
	hasOutputText := strings.TrimSpace(decoded.OutputText) != ""
	if hasOutputText {
		texts = append(texts, decoded.OutputText)
	}
	for _, out := range decoded.Output {
		for _, content := range out.Content {
			if !hasOutputText && (content.Type == "output_text" || content.Type == "text") {
				if strings.TrimSpace(content.Text) != "" {
					texts = append(texts, content.Text)
				}
			}
			for _, ann := range content.Annotations {
				if ann.URL == "" {
					continue
				}
				resp.Results = append(resp.Results, SearchHit{
					Title:   titleOrURL(ann.Title, ann.URL),
					URL:     ann.URL,
					Snippet: "",
				})
			}
		}
	}
	resp.Answer = strings.TrimSpace(strings.Join(texts, "\n"))
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if resp.Answer == "" && len(resp.Results) == 0 {
		return providerSearchResponse{}, fmt.Errorf("OpenAI returned no answer or results")
	}
	return resp, nil
}

func searchParallel(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "parallel", "Parallel")
	if err != nil {
		return providerSearchResponse{}, err
	}
	objective := opts.Objective
	if objective == "" {
		objective = query
	}
	payload := map[string]any{
		"objective":      objective,
		"search_queries": []string{query},
		"processor":      "base",
		"max_results":    clampProviderCount(opts.NumResults),
	}
	endpoint := s.providerBaseURL(ctx, "parallel", parallelEndpoint)
	if !strings.HasSuffix(endpoint, "/search") {
		endpoint = joinURLPath(endpoint, "/search")
	}
	raw, err := providerPostJSON(ctx, s, endpoint, "Parallel", map[string]string{"x-api-key": key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results       []parallelSearchResult `json:"results"`
		SearchResults []parallelSearchResult `json:"search_results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("Parallel response parse failed: %v", err)
	}
	items := decoded.Results
	if len(items) == 0 {
		items = decoded.SearchResults
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(items))
	for _, r := range items {
		snippet := cleanSnippet(r.Excerpt, strings.Join(r.Excerpts, "\n"))
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: snippet,
		})
		if opts.IncludeContent {
			contents = append(contents, [2]string{r.URL, snippet})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

type parallelSearchResult struct {
	Title    string   `json:"title"`
	URL      string   `json:"url"`
	Excerpt  string   `json:"excerpt"`
	Excerpts []string `json:"excerpts"`
}

func searchTinyFish(ctx context.Context, s *Service, query string, opts providerSearchOptions) (providerSearchResponse, error) {
	key, err := s.requireKey(ctx, "tinyfish", "TinyFish")
	if err != nil {
		return providerSearchResponse{}, err
	}
	payload := map[string]any{
		"query":       query,
		"num_results": clampProviderCount(opts.NumResults),
	}
	endpoint := s.providerBaseURL(ctx, "tinyfish", tinyfishEndpoint)
	raw, err := providerPostJSON(ctx, s, endpoint, "TinyFish", map[string]string{"X-API-Key": key}, payload)
	if err != nil {
		return providerSearchResponse{}, err
	}
	var decoded struct {
		Results []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Snippet     string `json:"snippet"`
			Description string `json:"description"`
			Content     string `json:"content"`
		} `json:"results"`
		Data struct {
			Results []struct {
				Title       string `json:"title"`
				URL         string `json:"url"`
				Snippet     string `json:"snippet"`
				Description string `json:"description"`
				Content     string `json:"content"`
			} `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return providerSearchResponse{}, fmt.Errorf("TinyFish response parse failed: %v", err)
	}
	items := decoded.Results
	if len(items) == 0 {
		items = decoded.Data.Results
	}
	resp := providerSearchResponse{}
	contents := make([][2]string, 0, len(items))
	for _, r := range items {
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(r.Title, r.URL),
			URL:     r.URL,
			Snippet: cleanSnippet(r.Snippet, r.Description, r.Content),
		})
		if opts.IncludeContent {
			contents = append(contents, [2]string{r.URL, cleanSnippet(r.Content, r.Snippet, r.Description)})
		}
	}
	resp.Results = normalizeDisplayHits(resp.Results, opts.NumResults)
	if opts.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp, nil
}

func encodeQuery(params map[string]string) string {
	parts := make([]string, 0, len(params))
	for k, v := range params {
		if strings.TrimSpace(v) == "" {
			continue
		}
		parts = append(parts, queryEscape(k)+"="+queryEscape(v))
	}
	return strings.Join(parts, "&")
}

func queryEscape(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
			continue
		}
		if c == ' ' {
			b.WriteByte('+')
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&0x0F])
	}
	return b.String()
}
