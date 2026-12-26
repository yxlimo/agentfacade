package webaccess

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	tinyfishFetchDefault = "https://api.tinyfish.ai/fetch"
	queritFetchDefault   = "https://api.querit.ai/v1/fetch"
	kagiExtractEndpoint  = "https://kagi.com/api/v0/extract"
	parallelExtract      = "https://api.parallel.ai/v1beta/extract"
	jinaReaderBase       = "https://r.jina.ai/"
)

func init() {
	registerFetchProvider(&fetchProvider{
		ID:        "firecrawl",
		Available: keyRequiredAvailable("firecrawl"),
		Extract:   fetchFirecrawl,
	})
	registerFetchProvider(&fetchProvider{
		ID:        "jina",
		Available: func(context.Context, *Service) bool { return true },
		Extract:   fetchJina,
	})
	registerFetchProvider(&fetchProvider{
		ID:        "tinyfish",
		Available: keyRequiredAvailable("tinyfish"),
		Extract:   fetchTinyFish,
	})
	registerFetchProvider(&fetchProvider{
		ID:        "querit",
		Available: keyRequiredAvailable("querit"),
		Extract:   fetchQuerit,
	})
	registerFetchProvider(&fetchProvider{
		ID:        "kagi",
		Available: keyRequiredAvailable("kagi"),
		Extract:   fetchKagi,
	})
	registerFetchProvider(&fetchProvider{
		ID:        "parallel",
		Available: keyRequiredAvailable("parallel"),
		Extract:   fetchParallel,
	})
	registerFetchProvider(&fetchProvider{
		ID: "ollama",
		Available: func(ctx context.Context, s *Service) bool {
			base := strings.TrimSpace(s.providerBaseURL(ctx, "ollama", ollamaBaseDefault))
			if base == "" {
				return false
			}
			return base != ""
		},
		Extract: fetchOllama,
	})
}

func fetchFirecrawl(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	key, err := s.requireKey(ctx, "firecrawl", "Firecrawl")
	if err != nil {
		return fetchPage{}, err
	}
	format := "markdown"
	if mode == "raw" {
		format = "rawHtml"
	}
	payload := map[string]any{
		"url":     rawURL,
		"formats": []string{format},
	}
	if mode != "raw" {
		payload["onlyMainContent"] = true
	}
	base := strings.TrimRight(s.providerBaseURL(ctx, "firecrawl", firecrawlBase), "/")
	if !strings.HasSuffix(base, "/v1") {
		base += "/v1"
	}
	raw, err := providerPostJSON(ctx, s, base+"/scrape", "Firecrawl", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Success *bool  `json:"success"`
		Error   string `json:"error"`
		Data    struct {
			Markdown string `json:"markdown"`
			HTML     string `json:"html"`
			RawHTML  string `json:"rawHtml"`
			Title    string `json:"title"`
			Metadata struct {
				Title      string `json:"title"`
				MimeType   string `json:"mimeType"`
				StatusCode int    `json:"statusCode"`
				SourceURL  string `json:"sourceURL"`
			} `json:"metadata"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("Firecrawl response parse failed: %v", err)
	}
	if decoded.Success != nil && !*decoded.Success {
		msg := decoded.Error
		if msg == "" {
			msg = "request was not successful"
		}
		return fetchPage{}, fmt.Errorf("Firecrawl API error: %s", msg)
	}
	content := decoded.Data.Markdown
	if mode == "raw" {
		content = cleanSnippet(decoded.Data.RawHTML, decoded.Data.HTML, decoded.Data.Markdown)
	}
	if strings.TrimSpace(content) == "" {
		return fetchPage{}, fmt.Errorf("Firecrawl returned no content")
	}
	title := cleanSnippet(decoded.Data.Title, decoded.Data.Metadata.Title)
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{
		URL:      rawURL,
		Title:    title,
		Content:  content,
		MimeType: decoded.Data.Metadata.MimeType,
		Status:   decoded.Data.Metadata.StatusCode,
	}, nil
}

func fetchJina(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	base := s.providerBaseURL(ctx, "jina", jinaReaderBase)
	endpoint := strings.TrimRight(base, "/") + "/" + strings.TrimSpace(rawURL)
	headers := map[string]string{
		"Accept": "text/plain",
	}
	if key := s.providerKey(ctx, "jina"); key != "" {
		headers["Authorization"] = "Bearer " + key
	}
	if mode == "raw" {
		headers["X-Respond-With"] = "html"
	}
	req, err := newProviderGetRequest(ctx, endpoint, "Jina", headers)
	if err != nil {
		return fetchPage{}, err
	}
	raw, status, err := doRawProviderRequest(ctx, s, req, "Jina")
	if err != nil {
		return fetchPage{}, err
	}
	if status < 200 || status >= 300 {
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return fetchPage{}, fmt.Errorf("Jina API error %d: %s", status, msg)
	}
	content := strings.TrimSpace(string(raw))
	if content == "" {
		return fetchPage{}, fmt.Errorf("Jina returned no content")
	}
	return fetchPage{
		URL:      rawURL,
		Title:    extractTextTitle(content, rawURL),
		Content:  content,
		MimeType: "text/plain",
		Status:   status,
	}, nil
}

func fetchTinyFish(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	key, err := s.requireKey(ctx, "tinyfish", "TinyFish")
	if err != nil {
		return fetchPage{}, err
	}
	endpoint := s.providerBaseURL(ctx, "tinyfish", tinyfishFetchDefault)
	if !strings.HasSuffix(endpoint, "/fetch") {
		endpoint = joinURLPath(endpoint, "/fetch")
	}
	payload := map[string]any{"url": rawURL, "format": mode}
	raw, err := providerPostJSON(ctx, s, endpoint, "TinyFish", map[string]string{"X-API-Key": key}, payload)
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Title    string `json:"title"`
		Content  string `json:"content"`
		Markdown string `json:"markdown"`
		Data     struct {
			Title    string `json:"title"`
			Content  string `json:"content"`
			Markdown string `json:"markdown"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("TinyFish response parse failed: %v", err)
	}
	content := cleanSnippet(decoded.Content, decoded.Markdown, decoded.Data.Content, decoded.Data.Markdown)
	if content == "" {
		return fetchPage{}, fmt.Errorf("TinyFish returned no content")
	}
	title := cleanSnippet(decoded.Title, decoded.Data.Title)
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{URL: rawURL, Title: title, Content: content, Status: 200}, nil
}

func fetchQuerit(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	key, err := s.requireKey(ctx, "querit", "Querit")
	if err != nil {
		return fetchPage{}, err
	}
	endpoint := s.providerBaseURL(ctx, "querit", queritFetchDefault)
	if !strings.HasSuffix(endpoint, "/fetch") {
		endpoint = joinURLPath(endpoint, "/fetch")
	}
	payload := map[string]any{"url": rawURL, "format": mode}
	raw, err := providerPostJSON(ctx, s, endpoint, "Querit", map[string]string{"Authorization": "Bearer " + key}, payload)
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Title    string `json:"title"`
		Content  string `json:"content"`
		Markdown string `json:"markdown"`
		Data     struct {
			Title    string `json:"title"`
			Content  string `json:"content"`
			Markdown string `json:"markdown"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("Querit response parse failed: %v", err)
	}
	content := cleanSnippet(decoded.Content, decoded.Markdown, decoded.Data.Content, decoded.Data.Markdown)
	if content == "" {
		return fetchPage{}, fmt.Errorf("Querit returned no content")
	}
	title := cleanSnippet(decoded.Title, decoded.Data.Title)
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{URL: rawURL, Title: title, Content: content, Status: 200}, nil
}

func fetchKagi(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	key, err := s.requireKey(ctx, "kagi", "Kagi")
	if err != nil {
		return fetchPage{}, err
	}
	endpoint := s.providerBaseURL(ctx, "kagi", kagiExtractEndpoint)
	url := endpoint + "?" + encodeQuery(map[string]string{"url": rawURL})
	raw, err := providerGetJSON(ctx, s, url, "Kagi", map[string]string{"Authorization": "Bot " + key})
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Data []struct {
			URL     string `json:"url"`
			Title   string `json:"title"`
			Content string `json:"content"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("Kagi response parse failed: %v", err)
	}
	if len(decoded.Data) == 0 {
		return fetchPage{}, fmt.Errorf("Kagi returned no content")
	}
	entry := decoded.Data[0]
	content := strings.TrimSpace(entry.Content)
	if content == "" {
		return fetchPage{}, fmt.Errorf("Kagi returned no content")
	}
	title := strings.TrimSpace(entry.Title)
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{URL: rawURL, Title: title, Content: content, MimeType: "text/markdown", Status: 200}, nil
}

func fetchParallel(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	key, err := s.requireKey(ctx, "parallel", "Parallel")
	if err != nil {
		return fetchPage{}, err
	}
	endpoint := s.providerBaseURL(ctx, "parallel", parallelExtract)
	if !strings.HasSuffix(endpoint, "/extract") {
		endpoint = joinURLPath(endpoint, "/extract")
	}
	payload := map[string]any{"urls": []string{rawURL}}
	raw, err := providerPostJSON(ctx, s, endpoint, "Parallel", map[string]string{"x-api-key": key}, payload)
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Results []struct {
			URL      string   `json:"url"`
			Title    string   `json:"title"`
			Content  string   `json:"content"`
			Excerpts []string `json:"excerpts"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("Parallel response parse failed: %v", err)
	}
	if len(decoded.Results) == 0 {
		return fetchPage{}, fmt.Errorf("Parallel returned no content")
	}
	entry := decoded.Results[0]
	content := cleanSnippet(entry.Content, strings.Join(entry.Excerpts, "\n\n"))
	if content == "" {
		return fetchPage{}, fmt.Errorf("Parallel returned no content")
	}
	title := strings.TrimSpace(entry.Title)
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{URL: rawURL, Title: title, Content: content, MimeType: "text/markdown", Status: 200}, nil
}

func fetchOllama(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	base := strings.TrimSpace(s.providerBaseURL(ctx, "ollama", ollamaBaseDefault))
	if base == "" {
		return fetchPage{}, newProviderError(ProviderErrorConfig, "Ollama base URL is not configured: set "+providerBaseURLConfig("ollama"))
	}
	format := "markdown"
	if mode == "raw" {
		format = "raw"
	}
	payload := map[string]any{"url": rawURL, "format": format}
	raw, err := providerPostJSON(ctx, s, joinURLPath(base, "/api/web_fetch"), "Ollama", nil, payload)
	if err != nil {
		return fetchPage{}, err
	}
	var decoded struct {
		Title    string `json:"title"`
		Content  string `json:"content"`
		Markdown string `json:"markdown"`
		Results  []struct {
			Title    string `json:"title"`
			Content  string `json:"content"`
			Markdown string `json:"markdown"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fetchPage{}, fmt.Errorf("Ollama response parse failed: %v", err)
	}
	content := cleanSnippet(decoded.Content, decoded.Markdown)
	title := strings.TrimSpace(decoded.Title)
	if content == "" && len(decoded.Results) > 0 {
		content = cleanSnippet(decoded.Results[0].Content, decoded.Results[0].Markdown)
		title = cleanSnippet(title, decoded.Results[0].Title)
	}
	if content == "" {
		return fetchPage{}, fmt.Errorf("Ollama returned no content")
	}
	if title == "" {
		title = extractTextTitle(content, rawURL)
	}
	return fetchPage{URL: rawURL, Title: title, Content: content, MimeType: "text/markdown", Status: 200}, nil
}
