package webaccess

// provider_keyless.go holds the zero-credential search providers: Exa without
// a key speaks its free MCP endpoint, and Parallel MCP, Keenable, AnySearch
// and Degoog all run anonymously with an optional key that only upgrades the
// request. Every provider here is always available because a missing key
// never blocks the call — it only selects the keyless protocol shape

import (
	"context"
	"encoding/json"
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
	arguments := map[string]any{"query": req.Query, "numResults": req.NumResults}
	// The MCP tool accepts the same category and recency fields as the REST
	// API, so a keyless call honours them instead of silently dropping them.
	if category := gostrings.TrimSpace(req.Category); category != "" {
		arguments["category"] = category
	}
	if days := recencyDays(normalizeRecency(req.RecencyFilter)); days > 0 {
		arguments["startPublishedDate"] = call.Now().Add(-time.Duration(days) * 24 * time.Hour).UTC().Format(time.RFC3339)
	}
	body := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "web_search_exa",
			"arguments": arguments,
		},
	}
	headers := map[string]string{
		"Accept":       "application/json, text/event-stream",
		"x-exa-source": "agentfacade",
		"Content-Type": "application/json",
	}
	query := url.Values{"tools": {"web_search_exa"}}
	root, err := sendMCP(ctx, call, label, endpoint, query, headers, body, req.Query, "")
	if err != nil {
		return SearchResponse{}, err
	}
	if err := mcpFailure(label, root, req.Query, ""); err != nil {
		return SearchResponse{}, err
	}
	text := mcpResultText(root)
	hits, contents := parseTextBlocks(text)
	return finishTextHits(label, hits, contents, req)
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

func parseParallelMCPResult(label string, root any, req SearchRequest) (SearchResponse, error) {
	resp := SearchResponse{}
	if structured, ok := lookupJSONPath(root, "result.structuredContent"); ok {
		if answer := firstStringAt(structured, []string{"answer"}); answer != "" {
			resp.Answer = answer
		}
		if items := firstListAt(structured, []string{"results"}); len(items) > 0 {
			hits, contents := hitsFromItems(items, []string{"title"}, []string{"url"}, []string{"snippet", "excerpt", "excerpts", "content"}, []string{"excerpts", "excerpt", "content", "snippet"})
			resp.Results = finishHits(hits, req)
			applyInline(&resp, contents, req.IncludeContent)
			return resp, nil
		}
	}
	text := mcpResultText(root)
	if gostrings.HasPrefix(gostrings.TrimSpace(text), "{") {
		var decoded any
		if err := json.Unmarshal([]byte(text), &decoded); err == nil {
			if answer := firstStringAt(decoded, []string{"answer"}); answer != "" {
				resp.Answer = answer
			}
			if items := firstListAt(decoded, []string{"results"}); len(items) > 0 {
				hits, contents := hitsFromItems(items, []string{"title"}, []string{"url"}, []string{"snippet", "excerpt", "excerpts", "content"}, []string{"excerpts", "excerpt", "content", "snippet"})
				resp.Results = finishHits(hits, req)
				applyInline(&resp, contents, req.IncludeContent)
				return resp, nil
			}
		}
	}
	hits, contents := parseTextBlocks(text)
	resp.Results = finishHits(hits, req)
	applyInline(&resp, contents, req.IncludeContent)
	return resp, nil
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
	hits, contents := hitsFromItems(items, []string{"title"}, []string{"url"}, []string{"snippet", "description"}, []string{"snippet", "description"})
	resp := SearchResponse{Results: hits}
	resp.Results = finishHits(resp.Results, req)
	applyInline(&resp, contents, req.IncludeContent)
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
	hits, contents := hitsFromItems(items, []string{"title"}, []string{"url"}, []string{"snippet", "content"}, []string{"content", "snippet"})
	resp := SearchResponse{Results: hits}
	resp.Results = finishHits(resp.Results, req)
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
	hits, contents := hitsFromItems(items, []string{"title"}, []string{"url"}, []string{"snippet", "content"}, []string{"content", "snippet"})
	// Degoog folds the domain restriction into the query, but local filtering
	// before truncation keeps out-of-domain hits from crowding in-domain ones
	hits = applyDomainFilter(hits, req.DomainFilter)
	// contents stay aligned only when filtering kept every row; rebuild the
	// inline set from the filtered hits so a dropped URL never leaks content
	filteredContents := make([][2]string, 0, len(hits))
	for _, hit := range hits {
		for _, pair := range contents {
			if pair[0] == hit.URL {
				filteredContents = append(filteredContents, pair)
				break
			}
		}
	}
	resp := SearchResponse{Results: hits}
	applyInline(&resp, filteredContents, req.IncludeContent)
	resp.Results = finishHits(resp.Results, req)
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

// keylessBaseGate applies the self-hosted endpoint policy to keyless
// providers: their default public hosts always pass, while a configured
// base pointing at a private or loopback address needs the explicit
// allow-private switch, exactly like searxng and ollama. The endpoint value
// itself is never echoed into the error.
func keylessBaseGate(ctx context.Context, call ProviderCall, label, endpoint string) error {
	if !call.baseHostAllowed(ctx, endpoint) {
		return newProviderError(ProviderErrorConfig, label+" configured base URL targets a private address; set "+KeyAllowPrivateHosts+"=true to allow it")
	}
	return nil
}

func sendRawPost(ctx context.Context, call ProviderCall, label, endpoint string, headers map[string]string, body map[string]any, query, secret string) ([]byte, int, error) {
	if err := keylessBaseGate(ctx, call, label, endpoint); err != nil {
		return nil, 0, err
	}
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
	if err := keylessBaseGate(ctx, call, label, endpoint); err != nil {
		return nil, err
	}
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

// parseTextBlocks reads Title:/URL:/Text:-style blocks that MCP text content
// carries, tolerating extra labelled lines (dates, authors) between fields
func parseTextBlocks(text string) ([]SearchHit, [][2]string) {
	var blocks []textHit
	var current *textHit
	mode := ""
	for _, rawLine := range gostrings.Split(text, "\n") {
		line := gostrings.TrimSpace(rawLine)
		lower := gostrings.ToLower(line)
		switch {
		case gostrings.HasPrefix(lower, "title:"):
			if current != nil {
				blocks = append(blocks, *current)
			}
			current = &textHit{Title: gostrings.TrimSpace(line[len("Title:"):])}
			mode = ""
		case gostrings.HasPrefix(lower, "url:"):
			if current == nil {
				current = &textHit{}
			}
			u := gostrings.TrimSpace(line[len("URL:"):])
			if fields := gostrings.Fields(u); len(fields) > 0 {
				u = fields[0]
			}
			u = gostrings.Trim(u, "()<>[]\"'")
			current.URL = u
			mode = ""
		case hasTextLabel(lower):
			if current == nil {
				current = &textHit{}
			}
			value := gostrings.TrimSpace(line[gostrings.Index(line, ":")+1:])
			appendText(current, value)
			mode = "text"
		default:
			if current != nil && mode == "text" && line != "" {
				clean := gostrings.TrimSpace(gostrings.TrimPrefix(line, "- "))
				appendText(current, clean)
			}
		}
	}
	if current != nil {
		blocks = append(blocks, *current)
	}
	hits := make([]SearchHit, 0, len(blocks))
	contents := make([][2]string, 0, len(blocks))
	for _, block := range blocks {
		if gostrings.TrimSpace(block.URL) == "" {
			continue
		}
		snippet := gostrings.TrimSpace(block.Snippet)
		content := gostrings.TrimSpace(block.Content)
		if content == "" {
			content = snippet
		}
		hits = append(hits, SearchHit{
			Title:   titleOrURL(block.Title, block.URL),
			URL:     block.URL,
			Snippet: snippet,
		})
		contents = append(contents, [2]string{block.URL, content})
	}
	return hits, contents
}

func hasTextLabel(lower string) bool {
	for _, prefix := range []string{"text:", "excerpts:", "excerpt:", "highlights:", "snippet:", "summary:", "content:"} {
		if gostrings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func appendText(hit *textHit, value string) {
	if gostrings.TrimSpace(value) == "" {
		return
	}
	if hit.Snippet != "" {
		hit.Snippet += "\n" + value
	} else {
		hit.Snippet = value
	}
	if hit.Content != "" {
		hit.Content += "\n" + value
	} else {
		hit.Content = value
	}
}

func hitsFromItems(items []any, titlePaths, urlPaths, snippetPaths, contentPaths []string) ([]SearchHit, [][2]string) {
	hits := make([]SearchHit, 0, len(items))
	contents := make([][2]string, 0, len(items))
	for _, item := range items {
		u := gostrings.TrimSpace(firstStringAt(item, urlPaths))
		if u == "" {
			continue
		}
		snippet := firstStringAt(item, snippetPaths)
		content := firstStringAt(item, contentPaths)
		if gostrings.TrimSpace(snippet) == "" {
			snippet = content
		}
		hits = append(hits, SearchHit{
			Title:   titleOrURL(firstStringAt(item, titlePaths), u),
			URL:     u,
			Snippet: gostrings.TrimSpace(snippet),
		})
		contents = append(contents, [2]string{u, gostrings.TrimSpace(content)})
	}
	return hits, contents
}

func finishHits(hits []SearchHit, req SearchRequest) []SearchHit {
	return normalizeDisplayHits(hits, req.NumResults)
}

func finishTextHits(label string, hits []SearchHit, contents [][2]string, req SearchRequest) (SearchResponse, error) {
	resp := SearchResponse{Results: finishHits(hits, req)}
	applyInline(&resp, contents, req.IncludeContent)
	return resp, nil
}

func applyInline(resp *SearchResponse, contents [][2]string, include bool) {
	if !include {
		return
	}
	resp.InlineContent = inlineFromResults(resp.Results, contents)
}
