package webaccess

// provider_keyless.go holds the zero-credential search providers: Exa without
// a key speaks its free MCP endpoint, and Parallel MCP, Keenable, AnySearch
// and Degoog all run anonymously with an optional key that only upgrades the
// request. Every provider here is always available because a missing key
// never blocks the call — it only selects the keyless protocol shape

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	gostrings "strings"
	"time"
)

const (
	exaMCPEndpoint         = "https://mcp.exa.ai/mcp"
	parallelMCPEndpoint    = "https://search.parallel.ai/mcp"
	keenableEndpoint       = "https://api.keenable.ai/v1/search"
	keenablePublicEndpoint = "https://api.keenable.ai/v1/search/public"
	anysearchEndpoint      = "https://api.anysearch.com/v1/search"
	degoogBaseDefault      = "https://degoog.org"
)

func init() {
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("exa"),
		Available:  alwaysAvailable(),
		Search:     searchExa,
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("parallel-mcp"),
		Available:  alwaysAvailable(),
		Search:     searchParallelMCP,
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("keenable"),
		Available:  alwaysAvailable(),
		Search:     searchKeenable,
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("anysearch"),
		Available:  alwaysAvailable(),
		Search:     searchAnySearch,
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("degoog"),
		Available:  alwaysAvailable(),
		Search:     searchDegoog,
	})
}

// exaRESTSpec is the keyed Exa REST description, kept so the MCP fallback and
// the REST path share nothing but the normalized request and response shapes
func exaRESTSpec() restSpec {
	return restSpec{
		BaseURL: exaEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "numResults", Source: restFromNumResults, Value: 5},
			{Name: "category", Source: restFromCategory},
			{Name: "startPublishedDate", Source: restFromRecencyDate},
			{Name: "includeDomains", Source: restFromDomainFilter, Domains: restDomainInclude},
			{Name: "excludeDomains", Source: restFromDomainFilter, Domains: restDomainExclude},
			{Name: "contents", Source: restFromConstant, Value: map[string]any{"text": map[string]any{"maxCharacters": 2000}}, OnlyWhen: restFromIncludeContent},
		},
		Results: restResults{
			List:    []string{"results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"highlights.0", "text", "summary"},
			Content: []string{"text", "summary", "highlights"},
		},
	}
}

// searchExa keeps the REST behaviour when a key exists and falls back to the
// free MCP endpoint otherwise, so Exa is usable with zero configuration
func searchExa(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	if call.hasSecret(ctx, providerAPIKeyConfig("exa")) {
		return exaRESTSpec().search(ctx, call, req)
	}
	return searchExaMCP(ctx, call, req)
}

// resolveExaMCPEndpoint decides where a keyless Exa call goes. The one
// configured base URL serves both shapes, but a REST-shaped value such as
// https://api.exa.ai must never be suffixed into https://api.exa.ai/mcp: the
// free MCP endpoint lives on its own host. A configured base counts as an
// MCP base only when it already names an MCP path, uses the default MCP
// host, or targets a loopback/IP endpoint (a local MCP proxy or a test
// server). Anything else falls back to the default MCP endpoint.
func resolveExaMCPEndpoint(configured string) string {
	trimmed := gostrings.TrimSpace(configured)
	if trimmed == "" {
		return exaMCPEndpoint
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return exaMCPEndpoint
	}
	host := normalizeHostname(parsed.Hostname())
	path := gostrings.TrimRight(parsed.Path, "/")
	isLocal := net.ParseIP(parsed.Hostname()) != nil || host == "localhost" || gostrings.HasSuffix(host, ".localhost")
	if host == "mcp.exa.ai" || gostrings.HasSuffix(path, "/mcp") || isLocal {
		return ensurePathSuffix(trimmed, "/mcp")
	}
	return exaMCPEndpoint
}
func searchExaMCP(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	configured, _ := call.Value(ctx, providerBaseURLConfig("exa"))
	endpoint := resolveExaMCPEndpoint(configured)
	if exaWantsAdvanced(req) {
		root, err := callExaMCPTool(ctx, call, label, endpoint, "web_search_advanced_exa", exaAdvancedArguments(call, req), req)
		if err != nil {
			// A rate limit or an aborted call will not fare better on the
			// basic tool, so only other failures earn the fallback
			if noExaFallback(err) || ctx.Err() != nil {
				return SearchResponse{}, err
			}
			basicRoot, basicErr := callExaMCPTool(ctx, call, label, endpoint, "web_search_exa", exaBasicArguments(call, req), req)
			if basicErr != nil {
				return SearchResponse{}, basicErr
			}
			return parseExaMCPResult(basicRoot, req)
		}
		return parseExaMCPResult(root, req)
	}
	root, err := callExaMCPTool(ctx, call, label, endpoint, "web_search_exa", exaBasicArguments(call, req), req)
	if err != nil {
		return SearchResponse{}, err
	}
	return parseExaMCPResult(root, req)
}

// callExaMCPTool performs one Exa MCP tools/call round trip, keeping the
// agentfacade source header on both the basic and the advanced shapes
func callExaMCPTool(ctx context.Context, call ProviderCall, label, endpoint, tool string, arguments map[string]any, req SearchRequest) (any, error) {
	body := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      tool,
			"arguments": arguments,
		},
	}
	headers := map[string]string{
		"Accept":       "application/json, text/event-stream",
		"x-exa-source": "agentfacade",
		"Content-Type": "application/json",
	}
	query := url.Values{"tools": {tool}}
	root, err := sendMCP(ctx, call, label, endpoint, query, headers, body, req.Query, "")
	if err != nil {
		return nil, err
	}
	if err := mcpFailure(label, root, req.Query, ""); err != nil {
		return nil, err
	}
	return root, nil
}

// exaWantsAdvanced reports whether the request asks for anything the basic
// tool cannot express, which is what sends the call to the advanced tool
func exaWantsAdvanced(req SearchRequest) bool {
	if req.IncludeContent {
		return true
	}
	if normalizeRecency(req.RecencyFilter) != "" {
		return true
	}
	if gostrings.TrimSpace(req.Category) != "" {
		return true
	}
	include, exclude := domainFilterLists(req.DomainFilter)
	return len(include) > 0 || len(exclude) > 0
}

// exaBasicArguments is the basic tool shape: only a query and a count go
// out, so every filter folds into the query text instead
func exaBasicArguments(call ProviderCall, req SearchRequest) map[string]any {
	return map[string]any{"query": foldExaBasicQuery(call, req), "numResults": req.NumResults}
}

// foldExaBasicQuery embeds domains, recency and category into the query
// because the basic tool takes no structured filter fields
func foldExaBasicQuery(call ProviderCall, req SearchRequest) string {
	folded := buildDomainConstrainedQuery(req.Query, req.DomainFilter, "-")
	if phrase := exaRecencyPhrase(call.Now(), normalizeRecency(req.RecencyFilter)); phrase != "" {
		folded = gostrings.TrimSpace(folded + " " + phrase)
	}
	if category := gostrings.TrimSpace(req.Category); category != "" {
		folded = gostrings.TrimSpace(folded + " " + category)
	}
	return folded
}

func exaRecencyPhrase(now time.Time, recency string) string {
	switch recency {
	case "day":
		return "past 24 hours"
	case "week":
		return "past week"
	case "month":
		return now.Month().String() + " " + fmt.Sprint(now.Year())
	case "year":
		return fmt.Sprint(now.Year())
	default:
		return ""
	}
}

// exaAdvancedArguments carries the filters as structured fields because the
// advanced tool accepts them natively
func exaAdvancedArguments(call ProviderCall, req SearchRequest) map[string]any {
	textMaxCharacters := 3000
	if req.IncludeContent {
		textMaxCharacters = 50000
	}
	arguments := map[string]any{
		"query":             req.Query,
		"type":              "auto",
		"numResults":        req.NumResults,
		"enableHighlights":  true,
		"textMaxCharacters": textMaxCharacters,
	}
	include, exclude := domainFilterLists(req.DomainFilter)
	if len(include) > 0 {
		arguments["includeDomains"] = include
	}
	if len(exclude) > 0 {
		arguments["excludeDomains"] = exclude
	}
	if category := gostrings.TrimSpace(req.Category); category != "" {
		arguments["category"] = category
	}
	if days := recencyDays(normalizeRecency(req.RecencyFilter)); days > 0 {
		arguments["startPublishedDate"] = call.Now().Add(-time.Duration(days) * 24 * time.Hour).UTC().Format(time.RFC3339)
	}
	return arguments
}

// noExaFallback reports failures the basic tool must not retry after an
// advanced call: a rate limit stays a rate limit, and an abort stays aborted
func noExaFallback(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	pe := providerErrorOf(err)
	return pe.Kind == ProviderErrorRateLimit || pe.Status == 429 || pe.Kind == ProviderErrorCancelled
}

// boundedEntry is one parsed hit before display shaping: Body feeds the
// bounded answer, Inline is the full text kept only for includeContent,
// and RawTitle stays empty when the upstream sent no title
type boundedEntry struct {
	RawTitle string
	URL      string
	Body     string
	Inline   string
	Snippet  string
}

// truncateBoundedEntries applies the same dedupe and cap normalizeDisplayHits
// applies to hits, so answer and inline entries stay aligned with the
// visible result rows
func truncateBoundedEntries(entries []boundedEntry, numResults int) []boundedEntry {
	out := make([]boundedEntry, 0, len(entries))
	seen := map[string]bool{}
	for _, entry := range entries {
		entry.URL = gostrings.TrimSpace(entry.URL)
		if entry.URL == "" || seen[entry.URL] {
			continue
		}
		seen[entry.URL] = true
		out = append(out, entry)
		if len(out) >= numResults {
			break
		}
	}
	return out
}

// buildBoundedSourceAnswer renders the shared answer segment shape: one
// collapsed, capped body per kept hit plus its source line, with empty
// bodies skipped so a bare link never reads as evidence
func buildBoundedSourceAnswer(entries []boundedEntry, fallbackLabel func(index int, entry boundedEntry) string) string {
	parts := make([]string, 0, len(entries))
	for i, entry := range entries {
		body := boundedSnippet(entry.Body, 500)
		if body == "" {
			continue
		}
		label := gostrings.TrimSpace(entry.RawTitle)
		if label == "" && fallbackLabel != nil {
			label = fallbackLabel(i, entry)
		}
		if label == "" {
			label = entry.URL
		}
		parts = append(parts, body+"\nSource: "+label+" ("+entry.URL+")")
	}
	return gostrings.Join(parts, "\n\n")
}

// finishBoundedEntries shapes parsed entries into a SearchResponse: the
// caller supplies hits aligned with entries, the answer is built from the
// entries that survive truncation, and inline content follows the same cut
func finishBoundedEntries(entries []boundedEntry, hits []SearchHit, req SearchRequest, fallbackLabel func(index int, entry boundedEntry) string) SearchResponse {
	resp := SearchResponse{Results: finishHits(hits, req)}
	kept := truncateBoundedEntries(entries, req.NumResults)
	resp.Answer = buildBoundedSourceAnswer(kept, fallbackLabel)
	if req.IncludeContent {
		contents := make([][2]string, 0, len(kept))
		for _, entry := range kept {
			contents = append(contents, [2]string{entry.URL, entry.Inline})
		}
		applyInline(&resp, contents, true)
	}
	return resp
}

func exaSourceLabel(_ int, entry boundedEntry) string {
	if host := hostnameOf(entry.URL); host != "" {
		return host
	}
	return entry.URL
}

// parseExaMCPResult reads every Exa MCP result shape pi accepts: a
// structured results list, a JSON text payload, or labelled text blocks.
// Structured results never carry a snippet because the answer segments
// already carry the bounded body for each hit
func parseExaMCPResult(root any, req SearchRequest) (SearchResponse, error) {
	var entries []boundedEntry
	if items := firstListAt(root, []string{"result.structuredContent.results"}); len(items) > 0 {
		entries = exaEntriesFromJSONItems(items)
	} else if text := mcpResultText(root); gostrings.HasPrefix(gostrings.TrimSpace(text), "{") {
		var decoded any
		if err := json.Unmarshal([]byte(text), &decoded); err == nil {
			if items := firstListAt(decoded, []string{"results"}); len(items) > 0 {
				entries = exaEntriesFromJSONItems(items)
			}
		}
		if entries == nil {
			entries = parseExaTextBlocks(text)
		}
	} else {
		entries = parseExaTextBlocks(text)
	}
	hits := make([]SearchHit, 0, len(entries))
	for _, entry := range entries {
		hits = append(hits, SearchHit{Title: titleOrURL(entry.RawTitle, entry.URL), URL: entry.URL})
	}
	return finishBoundedEntries(entries, hits, req, exaSourceLabel), nil
}

// exaEntriesFromJSONItems maps the advanced tool JSON shape onto entries:
// highlights are the answer body, text is the inline body, and neither
// leaks into the result snippet
func exaEntriesFromJSONItems(items []any) []boundedEntry {
	entries := make([]boundedEntry, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, []string{"url"}))
		if u == "" {
			continue
		}
		highlights := gostrings.Join(stringListAt(item, "highlights"), " ")
		text := gostrings.TrimSpace(firstStringAt(item, []string{"text"}))
		body := highlights
		if gostrings.TrimSpace(body) == "" {
			body = truncateRunes(text, 1000)
		}
		inline := text
		if inline == "" {
			inline = highlights
		}
		entries = append(entries, boundedEntry{
			RawTitle: firstStringAt(item, []string{"title"}),
			URL:      u,
			Body:     body,
			Inline:   inline,
		})
	}
	return entries
}

// parseExaTextBlocks splits the basic tool text at line-start Title:
// markers, takes the body after the Text: or Highlights: marker, and
// drops the trailing separator so the next block never bleeds in
func parseExaTextBlocks(text string) []boundedEntry {
	var entries []boundedEntry
	var title, rawURL string
	var bodyLines []string
	inBody := false
	seenBlock := false
	flush := func() {
		if !seenBlock {
			return
		}
		u := cleanBlockURL(rawURL)
		if u == "" {
			return
		}
		body := gostrings.TrimSpace(gostrings.Join(bodyLines, "\n"))
		body = gostrings.TrimSpace(gostrings.TrimSuffix(body, "---"))
		entries = append(entries, boundedEntry{
			RawTitle: gostrings.TrimSpace(title),
			URL:      u,
			Body:     body,
			Inline:   body,
		})
	}
	for _, rawLine := range gostrings.Split(text, "\n") {
		line := gostrings.TrimRight(rawLine, "\r")
		if gostrings.HasPrefix(line, "Title:") {
			flush()
			seenBlock = true
			title = gostrings.TrimSpace(gostrings.TrimPrefix(line, "Title:"))
			rawURL = ""
			bodyLines = nil
			inBody = false
			continue
		}
		if !seenBlock {
			continue
		}
		if !inBody && gostrings.HasPrefix(line, "URL:") {
			rawURL = gostrings.TrimSpace(gostrings.TrimPrefix(line, "URL:"))
			continue
		}
		if !inBody {
			if _, rest, ok := exaBodyMarker(line); ok {
				inBody = true
				if gostrings.TrimSpace(rest) != "" {
					bodyLines = append(bodyLines, rest)
				}
				continue
			}
			continue
		}
		bodyLines = append(bodyLines, line)
	}
	flush()
	return entries
}

// exaBodyMarker recognises the Text: and Highlights: lines that start the
// body of an Exa text block, returning any same-line remainder as body
func exaBodyMarker(line string) (string, string, bool) {
	for _, marker := range []string{"Text:", "Highlights:"} {
		if line == marker {
			return marker, "", true
		}
		if gostrings.HasPrefix(line, marker+" ") {
			return marker, gostrings.TrimSpace(gostrings.TrimPrefix(line, marker)), true
		}
	}
	return "", "", false
}

func cleanBlockURL(raw string) string {
	fields := gostrings.Fields(raw)
	if len(fields) == 0 {
		return ""
	}
	return gostrings.Trim(fields[0], "()<>[]\"'")
}

func searchParallelMCP(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	endpoint := ensurePathSuffix(call.BaseURL(ctx, parallelMCPEndpoint), "/mcp")
	folded := domainConstrainedQuery(req.Query, req.DomainFilter, "-")
	if recency := normalizeRecency(req.RecencyFilter); recency != "" {
		folded = gostrings.TrimSpace(folded + " recency:" + recency)
	}
	objective := gostrings.TrimSpace(req.Objective)
	if objective == "" {
		objective = req.Query
	}
	body := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "web_search",
			"arguments": map[string]any{
				"objective":      objective,
				"search_queries": []any{folded},
			},
		},
	}
	key := call.secretValue(ctx, providerAPIKeyConfig("parallel-mcp"))
	headers := map[string]string{
		"Accept":       "application/json, text/event-stream",
		"Content-Type": "application/json",
		"User-Agent":   "agentfacade",
	}
	if key != "" {
		headers["Authorization"] = "Bearer " + key
	}
	root, err := sendMCP(ctx, call, label, endpoint, nil, headers, body, req.Query, key)
	if err != nil {
		return SearchResponse{}, err
	}
	if err := mcpFailure(label, root, req.Query, key); err != nil {
		return SearchResponse{}, err
	}
	return parseParallelMCPResult(label, root, req)
}

// parseParallelMCPResult reads the structured, JSON-text and labelled-text
// shapes Parallel MCP can return. The upstream answer field is never the
// final answer because it duplicates the excerpts at full length; the
// answer is rebuilt from each kept hit instead
func parseParallelMCPResult(label string, root any, req SearchRequest) (SearchResponse, error) {
	var entries []boundedEntry
	if structured, ok := lookupJSONPath(root, "result.structuredContent"); ok {
		if items := firstListAt(structured, []string{"results"}); len(items) > 0 {
			entries = parallelEntriesFromJSONItems(items)
		}
	}
	if entries == nil {
		text := mcpResultText(root)
		if gostrings.HasPrefix(gostrings.TrimSpace(text), "{") {
			var decoded any
			if err := json.Unmarshal([]byte(text), &decoded); err == nil {
				if items := firstListAt(decoded, []string{"results"}); len(items) > 0 {
					entries = parallelEntriesFromJSONItems(items)
				}
			}
		}
		if entries == nil {
			entries = parallelEntriesFromTextBlocks(text)
		}
	}
	hits := make([]SearchHit, 0, len(entries))
	for _, entry := range entries {
		hits = append(hits, SearchHit{
			Title:   titleOrURL(entry.RawTitle, entry.URL),
			URL:     entry.URL,
			Snippet: entry.Snippet,
		})
	}
	return finishBoundedEntries(entries, hits, req, parallelSourceLabel), nil
}

func parallelSourceLabel(index int, entry boundedEntry) string {
	return fmt.Sprintf("Source %d", index+1)
}

// parallelEntriesFromJSONItems maps one Parallel result onto its three
// text roles: the joined excerpts feed the answer, the first excerpt is
// the snippet, and the full excerpts are the inline body
func parallelEntriesFromJSONItems(items []any) []boundedEntry {
	entries := make([]boundedEntry, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, []string{"url"}))
		if u == "" {
			continue
		}
		excerpts := stringListAt(item, "excerpts", "excerpt")
		body := gostrings.Join(excerpts, " ")
		snippet := ""
		if len(excerpts) > 0 {
			snippet = excerpts[0]
		}
		inline := gostrings.Join(excerpts, "\n\n")
		if len(excerpts) == 0 {
			fallback := firstStringAt(item, []string{"snippet", "content", "text"})
			body = fallback
			snippet = fallback
			inline = fallback
		}
		entries = append(entries, boundedEntry{
			RawTitle: firstStringAt(item, []string{"title", "name"}),
			URL:      u,
			Body:     body,
			Inline:   inline,
			Snippet:  boundedSnippet(snippet, 200),
		})
	}
	return entries
}

// parallelEntriesFromTextBlocks maps labelled text blocks onto the same
// entry shape, keeping the first body line as the snippet excerpt
func parallelEntriesFromTextBlocks(text string) []boundedEntry {
	blocks := parseLabelledBlocks(text)
	entries := make([]boundedEntry, 0, len(blocks))
	for _, block := range blocks {
		body := gostrings.TrimSpace(block.Content)
		entries = append(entries, boundedEntry{
			RawTitle: block.Title,
			URL:      block.URL,
			Body:     body,
			Inline:   body,
			Snippet:  boundedSnippet(block.Snippet, 200),
		})
	}
	return entries
}

func searchKeenable(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	key := call.secretValue(ctx, providerAPIKeyConfig("keenable"))
	base := call.BaseURL(ctx, keenableEndpoint)
	var endpoint string
	if key != "" {
		endpoint = ensurePathSuffix(base, "/v1/search")
		if gostrings.HasSuffix(gostrings.TrimRight(base, "/"), "/search/public") {
			endpoint = gostrings.TrimSuffix(gostrings.TrimRight(base, "/"), "/public")
		}
	} else {
		endpoint = keenablePublicURL(base)
	}
	maxResults := req.NumResults
	if maxResults <= 0 {
		maxResults = 5
	}
	body := map[string]any{
		"query":              req.Query,
		"max_results":        maxResults,
		"snippet_max_length": 500,
	}
	include, _ := domainFilterLists(req.DomainFilter)
	if len(include) > 0 {
		body["site"] = include[0]
	}
	if days := recencyDays(normalizeRecency(req.RecencyFilter)); days > 0 {
		body["published_after"] = call.Now().Add(-time.Duration(days) * 24 * time.Hour).UTC().Format(time.RFC3339)
	}
	if objective := gostrings.TrimSpace(req.Objective); objective != "" {
		body["objective"] = objective
	}
	headers := map[string]string{
		"X-Keenable-Title": "agentfacade",
		"Content-Type":     "application/json",
	}
	if key != "" {
		headers["X-API-Key"] = key
	}
	raw, status, err := sendRawPost(ctx, call, label, endpoint, headers, body, req.Query, key)
	if err != nil {
		if status == http.StatusTooManyRequests && key == "" {
			return SearchResponse{}, newProviderError(ProviderErrorRateLimit, label+" keyless rate limit: the public Keenable endpoint returned 429; configure WEB_TOOLS_KEENABLE_API_KEY for a higher limit").withStatus(status)
		}
		return SearchResponse{}, err
	}
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	items := firstListAt(root, []string{"results"})
	// Keenable snippets are already length-requested upstream, but the
	// public endpoint does not guarantee the cap, so the collapse and
	// bound apply here before the answer is rendered from them
	hits := make([]SearchHit, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, []string{"url"}))
		if u == "" {
			continue
		}
		snippet := boundedSnippet(firstStringAt(item, []string{"snippet", "description"}), 500)
		hits = append(hits, SearchHit{
			Title:   titleOrURL(firstStringAt(item, []string{"title"}), u),
			URL:     u,
			Snippet: snippet,
		})
	}
	hits = finishHits(hits, req)
	// The answer is rendered here rather than left to the aggregator
	// fallback so the snippet bound is decided by this provider
	resp := SearchResponse{Results: hits, Answer: formatSearchResultsAnswer(hits)}
	return resp, nil
}

// keenablePublicURL maps a configured base onto the keyless public path so a
// test server root and the real API root both land on /v1/search/public
func keenablePublicURL(base string) string {
	trimmed := gostrings.TrimRight(gostrings.TrimSpace(base), "/")
	if gostrings.HasSuffix(trimmed, "/v1/search/public") {
		return trimmed
	}
	if gostrings.HasSuffix(trimmed, "/v1/search") {
		return trimmed + "/public"
	}
	return joinURLPath(trimmed, "/v1/search/public")
}

func searchAnySearch(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	endpoint := ensurePathSuffix(call.BaseURL(ctx, anysearchEndpoint), "/v1/search")
	maxResults := req.NumResults
	if maxResults <= 0 {
		maxResults = 5
	}
	if maxResults > 10 {
		maxResults = 10
	}
	body := map[string]any{"query": req.Query, "max_results": maxResults}
	key := call.secretValue(ctx, providerAPIKeyConfig("anysearch"))
	headers := map[string]string{"Content-Type": "application/json"}
	if key != "" {
		headers["Authorization"] = "Bearer " + key
	}
	raw, _, err := sendRawPost(ctx, call, label, endpoint, headers, body, req.Query, key)
	if err != nil {
		return SearchResponse{}, err
	}
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	if code, ok := lookupJSONPath(root, "code"); ok && !jsonTruthySuccessCode(code) {
		reason := firstStringAt(root, []string{"message", "msg", "error"})
		reason = redactSecrets(reason, key, req.Query)
		if reason == "" {
			reason = "upstream reported a failure"
		}
		kind, status := upstreamCodeKind(code)
		return SearchResponse{}, newProviderError(kind, label+" API error: "+reason).withStatus(status)
	}
	items := firstListAt(root, []string{"data.results", "results"})
	// The snippet field is the only snippet source because the content
	// field carries the full page, which belongs in inline content only
	hits := make([]SearchHit, 0, len(items))
	contents := make([][2]string, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, []string{"url"}))
		if u == "" {
			continue
		}
		hits = append(hits, SearchHit{
			Title:   titleOrURL(firstStringAt(item, []string{"title"}), u),
			URL:     u,
			Snippet: boundedSnippet(firstStringAt(item, []string{"snippet"}), 500),
		})
		contents = append(contents, [2]string{u, gostrings.TrimSpace(firstStringAt(item, []string{"content"}))})
	}
	hits = finishHits(hits, req)
	resp := SearchResponse{Results: hits, Answer: formatSearchResultsAnswer(hits)}
	applyInline(&resp, contents, req.IncludeContent)
	return resp, nil
}

func jsonTruthySuccessCode(code any) bool {
	switch typed := code.(type) {
	case float64:
		return typed == 0 || typed == 200
	case string:
		return typed == "0" || typed == "200"
	case bool:
		return typed
	default:
		return false
	}
}

func searchDegoog(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	base := call.BaseURL(ctx, degoogBaseDefault)
	endpoint := gostrings.TrimRight(base, "/")
	if !gostrings.HasSuffix(endpoint, "/api/search") {
		endpoint = joinURLPath(endpoint, "/api/search")
	}
	body := map[string]any{
		"query": domainConstrainedQuery(req.Query, req.DomainFilter, "-"),
		"type":  "web",
		"page":  1,
	}
	if recency := normalizeRecency(req.RecencyFilter); recency != "" {
		body["time"] = recency
	}
	key := call.secretValue(ctx, providerAPIKeyConfig("degoog"))
	headers := map[string]string{"Content-Type": "application/json"}
	if key != "" {
		headers["Authorization"] = "Bearer " + key
	}
	raw, _, err := sendRawPost(ctx, call, label, endpoint, headers, body, req.Query, key)
	if err != nil {
		return SearchResponse{}, err
	}
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	items := firstListAt(root, []string{"results"})
	// Snippets and titles are whitespace-collapsed because Degoog echoes
	// page-derived spacing that would otherwise bloat every assembled
	// answer, and content only fills an absent snippet in collapsed form
	hits := make([]SearchHit, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, []string{"url"}))
		if u == "" {
			continue
		}
		snippet := collapseWhitespace(firstStringAt(item, []string{"snippet"}))
		if snippet == "" {
			snippet = collapseWhitespace(firstStringAt(item, []string{"content"}))
		}
		hits = append(hits, SearchHit{
			Title:   titleOrURL(collapseWhitespace(firstStringAt(item, []string{"title"})), u),
			URL:     u,
			Snippet: snippet,
		})
	}
	// Degoog folds the domain restriction into the query, but local filtering
	// before truncation keeps out-of-domain hits from crowding in-domain ones
	hits = applyDomainFilter(hits, req.DomainFilter)
	hits = finishHits(hits, req)
	resp := SearchResponse{Results: hits, Answer: formatSearchResultsAnswer(hits)}
	return resp, nil
}

// ensurePathSuffix appends suffix unless the base already ends with it, so a
// configured server root and a full default endpoint resolve to one path
func ensurePathSuffix(base, suffix string) string {
	trimmed := gostrings.TrimRight(gostrings.TrimSpace(base), "/")
	if gostrings.HasSuffix(trimmed, suffix) {
		return trimmed
	}
	return joinURLPath(trimmed, suffix)
}

func sendRawPost(ctx context.Context, call ProviderCall, label, endpoint string, headers map[string]string, body map[string]any, query, secret string) ([]byte, int, error) {
	outbound := outboundRequest{
		Label:  label,
		Method: http.MethodPost,
		URL:    endpoint,
		Header: headers,
		Body:   body,
	}
	if gostrings.TrimSpace(query) != "" {
		outbound.redact = append(outbound.redact, query)
	}
	if secret != "" {
		outbound.redact = append(outbound.redact, secret)
	}
	return call.send(ctx, outbound)
}

func sendMCP(ctx context.Context, call ProviderCall, label, endpoint string, query url.Values, headers map[string]string, body map[string]any, redactQuery, secret string) (any, error) {
	outbound := outboundRequest{
		Label:  label,
		Method: http.MethodPost,
		URL:    endpoint,
		Query:  query,
		Header: headers,
		Body:   body,
	}
	if gostrings.TrimSpace(redactQuery) != "" {
		outbound.redact = append(outbound.redact, redactQuery)
	}
	if secret != "" {
		outbound.redact = append(outbound.redact, secret)
	}
	raw, _, err := call.send(ctx, outbound)
	if err != nil {
		return nil, err
	}
	root, err := decodeMCPResponse(raw)
	if err != nil {
		return nil, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	return root, nil
}

// decodeMCPResponse accepts a plain JSON body or an SSE stream whose data
// frames each carry one JSON-RPC message; the frame that holds a result or an
// error is the reply, earlier frames are progress noise
func decodeMCPResponse(raw []byte) (any, error) {
	text := gostrings.TrimSpace(string(raw))
	if text == "" {
		return nil, fmt.Errorf("empty response")
	}
	if gostrings.HasPrefix(text, "{") {
		var root any
		if err := json.Unmarshal([]byte(text), &root); err != nil {
			return nil, err
		}
		return root, nil
	}
	var chosen any
	for _, line := range gostrings.Split(text, "\n") {
		line = gostrings.TrimSpace(line)
		if !gostrings.HasPrefix(line, "data:") {
			continue
		}
		payload := gostrings.TrimSpace(gostrings.TrimPrefix(line, "data:"))
		if payload == "" || payload == "[DONE]" {
			continue
		}
		var candidate any
		if err := json.Unmarshal([]byte(payload), &candidate); err != nil {
			continue
		}
		if _, hasResult := lookupJSONPath(candidate, "result"); hasResult {
			chosen = candidate
			continue
		}
		if _, hasError := lookupJSONPath(candidate, "error"); hasError {
			chosen = candidate
		}
	}
	if chosen == nil {
		return nil, fmt.Errorf("no data frame in SSE response")
	}
	return chosen, nil
}

// mcpFailure classifies JSON-RPC and tool-level errors without ever echoing
// the tool content, which may carry a query or a credential fragment
func mcpFailure(label string, root any, query, secret string) error {
	// The meta key itself contains a dot, so it cannot be addressed through
	// the dotted path walker and must be read from the _meta map directly
	if meta, ok := lookupJSONPath(root, "result._meta"); ok {
		if metaMap, isMap := meta.(map[string]any); isMap && jsonTruthy(metaMap["ai.exa/rateLimited"]) {
			return newProviderError(ProviderErrorRateLimit, label+" rate limited")
		}
		if metaMap, isMap := meta.(map[string]any); isMap {
			if nested, ok := metaMap["ai.exa"].(map[string]any); ok && jsonTruthy(nested["rateLimited"]) {
				return newProviderError(ProviderErrorRateLimit, label+" rate limited")
			}
		}
	}
	// An HTTP-shaped code on either error surface classifies the failure the
	// same way an HTTP status would, so a 401 or 429 inside a 200 envelope
	// is not flattened to a generic invalid response. Tool content stays
	// unread either way: it may carry a query or a credential fragment.
	codeKind := func() (ProviderErrorKind, int) {
		for _, path := range []string{"error.code", "result.error.code"} {
			if code, present := lookupJSONPath(root, path); present {
				return upstreamCodeKind(code)
			}
		}
		return ProviderErrorInvalidResponse, 0
	}
	if isError, ok := lookupJSONPath(root, "result.isError"); ok && jsonTruthy(isError) {
		kind, status := codeKind()
		return newProviderError(kind, label+" tool returned an error").withStatus(status)
	}
	if rpcErr, ok := lookupJSONPath(root, "error"); ok && rpcErr != nil {
		reason := firstStringAt(root, []string{"error.message", "error"})
		reason = redactSecrets(reason, query, secret)
		if reason == "" {
			reason = "upstream reported a failure"
		}
		kind, status := codeKind()
		return newProviderError(kind, label+" API error: "+reason).withStatus(status)
	}
	return nil
}

func mcpResultText(root any) string {
	if text := firstStringAt(root, []string{"result.content.0.text"}); text != "" {
		return text
	}
	// Some MCP servers split the text over several content blocks
	if items := firstListAt(root, []string{"result.content"}); len(items) > 0 {
		var texts []string
		for _, item := range items {
			if text := firstStringAt(item, []string{"text"}); text != "" {
				texts = append(texts, text)
			}
		}
		return gostrings.Join(texts, "\n")
	}
	return ""
}

type textHit struct {
	Title   string
	URL     string
	Snippet string
	Content string
}

// parseLabelledBlocks reads Title:/URL: blocks whose body starts at a
// Text:, Excerpts:, Highlights:, Snippet:, Summary: or Content: label.
// Lines before the first block and between fields are ignored, so an
// introductory passage never becomes a hit and never breaks a block apart
func parseLabelledBlocks(text string) []textHit {
	var blocks []textHit
	var current *textHit
	inBody := false
	appendBody := func(value string) {
		clean := gostrings.TrimSpace(gostrings.TrimPrefix(value, "- "))
		if clean == "" || current == nil {
			return
		}
		// The first body segment is the snippet excerpt; later segments
		// only extend the full content so the two never duplicate each
		// other line by line
		if current.Snippet == "" {
			current.Snippet = clean
		}
		if current.Content != "" {
			current.Content += "\n" + clean
		} else {
			current.Content = clean
		}
	}
	for _, rawLine := range gostrings.Split(text, "\n") {
		line := gostrings.TrimSpace(rawLine)
		lower := gostrings.ToLower(line)
		switch {
		case gostrings.HasPrefix(lower, "title:"):
			if current != nil {
				blocks = append(blocks, *current)
			}
			current = &textHit{Title: gostrings.TrimSpace(line[len("Title:"):])}
			inBody = false
		case gostrings.HasPrefix(lower, "url:"):
			if current == nil {
				current = &textHit{}
			}
			current.URL = cleanBlockURL(gostrings.TrimSpace(line[len("URL:"):]))
			inBody = false
		case hasTextLabel(lower):
			if current == nil {
				current = &textHit{}
			}
			appendBody(gostrings.TrimSpace(line[gostrings.Index(line, ":")+1:]))
			inBody = true
		default:
			if current != nil && inBody {
				appendBody(line)
			}
		}
	}
	if current != nil {
		blocks = append(blocks, *current)
	}
	hits := make([]textHit, 0, len(blocks))
	for _, block := range blocks {
		if gostrings.TrimSpace(block.URL) == "" {
			continue
		}
		hits = append(hits, block)
	}
	return hits
}

func hasTextLabel(lower string) bool {
	for _, prefix := range []string{"text:", "excerpts:", "excerpt:", "highlights:", "snippet:", "summary:", "content:"} {
		if gostrings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func finishHits(hits []SearchHit, req SearchRequest) []SearchHit {
	return normalizeDisplayHits(hits, req.NumResults)
}

func applyInline(resp *SearchResponse, contents [][2]string, include bool) {
	if !include {
		return
	}
	resp.InlineContent = inlineFromResults(resp.Results, contents)
}
