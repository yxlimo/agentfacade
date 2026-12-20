package webaccess

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

const fetchURLConcurrency = 4

type fetchPage struct {
	URL      string
	Title    string
	Content  string
	MimeType string
	Status   int
}

type fetchProvider struct {
	ID        string
	Available func(ctx context.Context, s *Service) bool
	Extract   func(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error)
}

var fetchProviderRegistry = map[string]*fetchProvider{}

func registerFetchProvider(p *fetchProvider) {
	fetchProviderRegistry[p.ID] = p
}

// unsupportedFetchProviders are known fetch providers that this build does
// not implement yet; configuring them must produce an explicit error.
var unsupportedFetchProviders = map[string]bool{
	"crawl4ai": true, "brightdata": true, "gemini": true, "deepseek": true,
	"tabstack": true, "parallel-mcp": true, "custom": true,
	"search1api": true, "specstream": true,
}

// FetchAvailable reports whether web_fetch is enabled and at least one
// configured fetch provider is usable.
func (s *Service) FetchAvailable(ctx context.Context) bool {
	if s == nil {
		return false
	}
	if !s.configBool(ctx, KeyFetchEnabled, false) {
		return false
	}
	for _, id := range s.enabledFetchProviders(ctx) {
		p, ok := fetchProviderRegistry[id]
		if !ok {
			continue
		}
		if p.available(ctx, s) {
			return true
		}
	}
	return false
}

func (p *fetchProvider) available(ctx context.Context, s *Service) bool {
	if p.Available == nil {
		return true
	}
	return p.Available(ctx, s)
}

// Fetch executes web_fetch over one or more URLs; per-URL errors are reported
// in structuredContent and only an all-failed call is a tool error.
func (s *Service) Fetch(ctx context.Context, p FetchParams) FetchResult {
	if !s.configBool(ctx, KeyFetchEnabled, false) {
		return fetchErrorResult("web_fetch is disabled; set MCP_WEB_FETCH_ENABLED=true to enable it")
	}
	mode := strings.ToLower(strings.TrimSpace(p.Mode))
	if mode == "" {
		mode = "readable"
	}
	switch mode {
	case "readable", "raw":
	case "answer", "extract":
		return fetchErrorResult(fmt.Sprintf("mode %q is not supported in this version (only readable and raw)", mode))
	default:
		return fetchErrorResult(`mode must be "readable" or "raw"`)
	}
	if mode == "raw" && p.ForceClone {
		return fetchErrorResult("mode raw cannot be combined with forceClone")
	}
	urlList := normalizeFetchURLList(p)
	if len(urlList) == 0 {
		return fetchErrorResult("No URL provided. Use the 'url' parameter, or 'urls' for parallel fetches")
	}
	providers := s.enabledFetchProviders(ctx)
	if len(providers) == 0 {
		return fetchErrorResult(fmt.Sprintf("No fetch provider configured; set %s (e.g. \"http\")", KeyFetchProviders))
	}

	results := make([]fetchResultItem, len(urlList))
	sem := make(chan struct{}, fetchURLConcurrency)
	var wg sync.WaitGroup
	for i, rawURL := range urlList {
		wg.Add(1)
		go func(i int, rawURL string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				results[i] = fetchResultItem{URL: rawURL, Error: errAborted.Error()}
				return
			}
			results[i] = s.fetchOne(ctx, rawURL, mode, providers)
		}(i, rawURL)
	}
	wg.Wait()
	if ctx.Err() != nil {
		return fetchErrorResult("Aborted: " + ctx.Err().Error())
	}

	structured := &FetchStructuredContent{
		ResponseID: stringPtr(generateID()),
		URLs:       make([]FetchURLStructured, 0, len(results)),
	}
	sections := make([]string, 0, len(results))
	failures := make([]string, 0, len(results))
	succeeded := 0
	for _, item := range results {
		entry := FetchURLStructured{
			URL:      item.URL,
			Title:    item.Title,
			Content:  item.Content,
			MimeType: item.MimeType,
			Status:   item.Status,
			Duration: item.Duration,
		}
		if item.Error != "" {
			msg := item.Error
			entry.Error = &msg
			failures = append(failures, item.Error)
			sections = append(sections, "## "+item.URL+"\n\nError: "+item.Error)
		} else {
			succeeded++
			body := item.Content
			if len(urlList) == 1 {
				sections = append(sections, truncateChars(body, defaultInlineContent))
			} else {
				title := item.Title
				if title == "" {
					title = item.URL
				}
				sections = append(sections, "## "+title+"\n"+item.URL+"\n\n"+truncateChars(body, defaultInlineContent))
			}
		}
		structured.URLs = append(structured.URLs, entry)
	}
	res := FetchResult{
		Content:           []Content{{Type: "text", Text: strings.Join(sections, "\n\n---\n\n")}},
		StructuredContent: structured,
	}
	if succeeded == 0 {
		res.IsError = true
		res.Error = strings.Join(failures, "\n")
		if res.Error == "" {
			res.Error = "No URL was fetched"
		}
	}
	return res
}

func fetchErrorResult(msg string) FetchResult {
	return FetchResult{
		Content: []Content{{Type: "text", Text: "Error: " + msg}},
		IsError: true,
		Error:   msg,
	}
}

func normalizeFetchURLList(p FetchParams) []string {
	seen := map[string]bool{}
	out := make([]string, 0)
	add := func(s string) {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" || seen[trimmed] {
			return
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	for _, u := range p.URLs {
		add(u)
	}
	if len(out) == 0 {
		add(p.URL)
	}
	return out
}

type fetchResultItem struct {
	URL      string
	Title    string
	Content  string
	Error    string
	MimeType string
	Status   int
	Duration int64
}

func (s *Service) fetchOne(ctx context.Context, rawURL, mode string, providers []string) fetchResultItem {
	item := fetchResultItem{URL: rawURL}
	started := s.now()
	var firstErr, lastErr error
	for _, id := range providers {
		if ctx.Err() != nil {
			item.Error = errAborted.Error()
			item.Duration = s.now().Sub(started).Milliseconds()
			return item
		}
		if unsupportedFetchProviders[id] {
			err := fmt.Errorf("fetch provider %q is not implemented in this build", id)
			if firstErr == nil {
				firstErr = err
			}
			lastErr = err
			continue
		}
		p, ok := fetchProviderRegistry[id]
		if !ok {
			err := fmt.Errorf("Unknown fetch provider %q", id)
			if firstErr == nil {
				firstErr = err
			}
			lastErr = err
			continue
		}
		if !p.available(ctx, s) {
			continue
		}
		pctx, cancel := context.WithTimeout(ctx, s.fetchTimeout(ctx))
		page, err := p.Extract(pctx, s, rawURL, mode)
		cancel()
		if err == nil && strings.TrimSpace(page.Content) == "" {
			err = errors.New("fetch returned empty content")
		}
		if err == nil {
			item.Title = page.Title
			item.Content = page.Content
			item.MimeType = page.MimeType
			item.Status = page.Status
			item.Duration = s.now().Sub(started).Milliseconds()
			return item
		}
		if ctx.Err() != nil {
			item.Error = errAborted.Error()
			item.Duration = s.now().Sub(started).Milliseconds()
			return item
		}
		if firstErr == nil {
			firstErr = err
		}
		lastErr = err
	}
	if firstErr == nil {
		firstErr = lastErr
	}
	if firstErr == nil {
		firstErr = errors.New("No fetch provider available")
	}
	item.Error = firstErr.Error()
	item.Duration = s.now().Sub(started).Milliseconds()
	return item
}

func stringPtr(s string) *string {
	return &s
}

// enrichInlineContent fills includeContent results from provider-supplied
// inline content first, then fetches uncovered URLs through configured fetch
// providers (best effort; failures do not fail the search).
func (s *Service) enrichInlineContent(ctx context.Context, agg *searchedAggregate, opts providerSearchOptions) {
	if !opts.IncludeContent || len(agg.Results) == 0 {
		return
	}
	providers := s.enabledFetchProviders(ctx)
	if len(providers) == 0 {
		return
	}
	covered := map[string]bool{}
	for _, ic := range agg.InlineContent {
		covered[ic.URL] = true
	}
	missing := make([]string, 0, len(agg.Results))
	for _, hit := range agg.Results {
		if hit.URL == "" || covered[hit.URL] {
			continue
		}
		covered[hit.URL] = true
		missing = append(missing, hit.URL)
		if len(missing) >= 5 {
			break
		}
	}
	if len(missing) == 0 {
		return
	}
	results := make([]fetchResultItem, len(missing))
	var wg sync.WaitGroup
	for i, u := range missing {
		wg.Add(1)
		go func(i int, u string) {
			defer wg.Done()
			results[i] = s.fetchOne(ctx, u, "readable", providers)
		}(i, u)
	}
	wg.Wait()
	for _, item := range results {
		if item.Error == "" && item.Content != "" {
			agg.InlineContent = append(agg.InlineContent, inlineContent{URL: item.URL, Title: item.Title, Content: item.Content})
		}
	}
}

func isRedirectStatus(status int) bool {
	switch status {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	}
	return false
}

// extractHTTP is the built-in web_fetch provider: SSRF validation before the
// request and on every redirect hop, bounded body size, content-type gating,
// and readable HTML extraction.
func extractHTTP(ctx context.Context, s *Service, rawURL, mode string) (fetchPage, error) {
	cur, err := s.validateFetchURL(ctx, rawURL)
	if err != nil {
		return fetchPage{}, err
	}
	redirects := 0
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, cur.String(), nil)
		if err != nil {
			return fetchPage{}, fmt.Errorf("invalid request URL: %v", err)
		}
		if mode == "raw" {
			req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		} else {
			req.Header.Set("Accept", "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,*/*;q=0.7")
		}
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; AgentFacade/1.0)")
		resp, err := s.fetchClient.Do(req)
		if err != nil {
			return fetchPage{}, classifyRequestError(ctx, err)
		}
		if isRedirectStatus(resp.StatusCode) {
			location := resp.Header.Get("Location")
			resp.Body.Close()
			if location == "" {
				return fetchPage{}, fmt.Errorf("HTTP %d redirect without Location", resp.StatusCode)
			}
			if redirects >= maxFetchRedirects {
				return fetchPage{}, fmt.Errorf("Too many redirects fetching %s", cur.String())
			}
			next, parseErr := cur.Parse(location)
			if parseErr != nil {
				return fetchPage{}, fmt.Errorf("invalid redirect location: %v", parseErr)
			}
			validated, valErr := s.validateFetchURL(ctx, next.String())
			if valErr != nil {
				return fetchPage{}, valErr
			}
			cur = validated
			redirects++
			continue
		}
		page, err := s.buildHTTPFetchPage(ctx, resp, cur.String(), mode)
		resp.Body.Close()
		if err != nil {
			return fetchPage{}, err
		}
		return page, nil
	}
}

func (s *Service) buildHTTPFetchPage(ctx context.Context, resp *http.Response, finalURL, mode string) (fetchPage, error) {
	maxBytes := s.fetchMaxBytes(ctx)
	if rawLen := resp.Header.Get("Content-Length"); rawLen != "" {
		if n, err := strconv.ParseInt(strings.TrimSpace(rawLen), 10, 64); err == nil && n > maxBytes {
			return fetchPage{}, fmt.Errorf("Response too large (limit %d bytes)", maxBytes)
		}
	}
	body, tooLarge, readErr := readLimitedBytes(resp.Body, maxBytes)
	if tooLarge {
		return fetchPage{}, fmt.Errorf("Response too large (limit %d bytes)", maxBytes)
	}
	if readErr != nil {
		return fetchPage{}, classifyRequestError(ctx, readErr)
	}
	contentType := resp.Header.Get("Content-Type")
	mime := mediaType(contentType)
	if mode == "raw" {
		if resp.StatusCode >= 400 {
			return fetchPage{}, fmt.Errorf("HTTP %d: %s", resp.StatusCode, http.StatusText(resp.StatusCode))
		}
		if !isTextContentType(contentType) {
			if strings.HasPrefix(mime, "application/") {
				text, ok := decodeUTF8NoNUL(body)
				if !ok {
					return fetchPage{}, fmt.Errorf("Unsupported content type in raw mode: %s", contentTypeLabel(mime))
				}
				return fetchPage{
					URL:      finalURL,
					Title:    extractTextTitle(text, finalURL),
					Content:  text,
					MimeType: mime,
					Status:   resp.StatusCode,
				}, nil
			}
			return fetchPage{}, fmt.Errorf("Unsupported content type in raw mode: %s", contentTypeLabel(mime))
		}
		text := string(body)
		return fetchPage{
			URL:      finalURL,
			Title:    extractTextTitle(text, finalURL),
			Content:  text,
			MimeType: mime,
			Status:   resp.StatusCode,
		}, nil
	}
	if resp.StatusCode >= 400 {
		return fetchPage{}, fmt.Errorf("HTTP %d: %s", resp.StatusCode, http.StatusText(resp.StatusCode))
	}
	if isHTMLContentType(contentType) {
		title, md, err := extractReadable(finalURL, string(body))
		if err != nil {
			return fetchPage{}, err
		}
		return fetchPage{URL: finalURL, Title: title, Content: md, MimeType: mime, Status: resp.StatusCode}, nil
	}
	if isTextContentType(contentType) {
		text := string(body)
		return fetchPage{
			URL:      finalURL,
			Title:    extractTextTitle(text, finalURL),
			Content:  text,
			MimeType: mime,
			Status:   resp.StatusCode,
		}, nil
	}
	return fetchPage{}, fmt.Errorf("Unsupported content type: %s", contentTypeLabel(mime))
}

func contentTypeLabel(mime string) string {
	if mime == "" {
		return "missing"
	}
	return mime
}

func readLimitedBytes(r interface{ Read([]byte) (int, error) }, maxBytes int64) ([]byte, bool, error) {
	if maxBytes < 0 {
		maxBytes = 0
	}
	buf, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return buf, false, err
	}
	if int64(len(buf)) > maxBytes {
		return nil, true, nil
	}
	return buf, false, nil
}
func decodeUTF8NoNUL(body []byte) (string, bool) {
	text := string(body)
	if !isValidUTF8(body) || strings.ContainsRune(text, 0) {
		return "", false
	}
	return text, true
}

func isValidUTF8(b []byte) bool {
	for len(b) > 0 {
		if b[0] < 0x80 {
			b = b[1:]
			continue
		}
		// Reject invalid leading bytes and truncation with a compact UTF-8 check.
		var size int
		switch {
		case b[0]&0xE0 == 0xC0:
			size = 2
		case b[0]&0xF0 == 0xE0:
			size = 3
		case b[0]&0xF8 == 0xF0:
			size = 4
		default:
			return false
		}
		if len(b) < size {
			return false
		}
		for i := 1; i < size; i++ {
			if b[i]&0xC0 != 0x80 {
				return false
			}
		}
		b = b[size:]
	}
	return true
}

func classifyRequestError(ctx context.Context, err error) error {
	if errors.Is(err, context.Canceled) {
		return errors.New("Aborted")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("request timed out")
	}
	if ctx.Err() == context.DeadlineExceeded {
		return errors.New("request timed out")
	}
	if ctx.Err() == context.Canceled {
		return errors.New("Aborted")
	}
	return err
}

// FetchTool parses raw JSON tool arguments and runs Fetch.
func (s *Service) FetchTool(ctx context.Context, rawArgs []byte) FetchResult {
	var params FetchParams
	if len(strings.TrimSpace(string(rawArgs))) == 0 {
		rawArgs = []byte("{}")
	}
	if err := jsonUnmarshal(rawArgs, &params); err != nil {
		return fetchErrorResult("Invalid web_fetch arguments: " + err.Error())
	}
	return s.Fetch(ctx, params)
}

func init() {
	registerFetchProvider(&fetchProvider{
		ID:        "http",
		Available: func(context.Context, *Service) bool { return true },
		Extract:   extractHTTP,
	})
}
