package webaccess

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"crypto/rand"
	"encoding/hex"
)

const searchQueryConcurrency = 3

type selectionKind int

const (
	selAll selectionKind = iota
	selAuto
	selSingle
	selList
)

type providerSelection struct {
	kind   selectionKind
	single string
	names  []string
}

type searchedAggregate struct {
	Provider      string
	Providers     []string
	Answer        string
	Results       []SearchHit
	InlineContent []inlineContent
}

type providerFailure struct {
	Provider string
	Err      string
}

// Search executes web_search across one or more queries. Query concurrency is
// capped at 3; inside a query providers run concurrently and a failing source
// is recorded in its own error field without dragging down the rest.
func (s *Service) Search(ctx context.Context, p SearchParams) SearchResult {
	queries := normalizeQueryList(p)
	if len(queries) == 0 {
		return searchErrorResult(noQueryMessage(p))
	}
	selection, err := s.resolveSelection(ctx, p.Provider)
	if err != nil {
		return searchErrorResult(err.Error())
	}
	opts := providerSearchOptions{
		NumResults:     s.maxResults(ctx, p.NumResults),
		IncludeContent: p.IncludeContent,
		RecencyFilter:  normalizeRecency(p.RecencyFilter),
		DomainFilter:   p.DomainFilter,
		Category:       strings.TrimSpace(p.Category),
		Objective:      strings.TrimSpace(p.Objective),
		Model:          strings.TrimSpace(p.Model),
	}

	type queryOutcome struct {
		result     SearchQueryStructured
		answerText string
	}
	outcomes := make([]queryOutcome, len(queries))
	sem := make(chan struct{}, searchQueryConcurrency)
	var wg sync.WaitGroup
	for i, query := range queries {
		wg.Add(1)
		go func(i int, query string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				outcomes[i] = queryOutcome{result: failedQueryResult(query, selection, errAborted.Error())}
				return
			}
			if ctx.Err() != nil {
				outcomes[i] = queryOutcome{result: failedQueryResult(query, selection, errAborted.Error())}
				return
			}
			agg, runErr := s.runSelection(ctx, query, opts, selection)
			if runErr != nil {
				outcomes[i] = queryOutcome{result: failedQueryResult(query, selection, runErr.Error())}
				return
			}
			if opts.IncludeContent {
				s.enrichInlineContent(ctx, &agg, opts)
			}
			hits := agg.Results
			if hits == nil {
				hits = []SearchHit{}
			}
			providers := agg.Providers
			if providers == nil {
				providers = []string{}
			}
			entry := SearchQueryStructured{
				Query:     query,
				Answer:    agg.Answer,
				Error:     nil,
				Provider:  agg.Provider,
				Providers: providers,
				Results:   hits,
			}
			outcomes[i] = queryOutcome{result: entry, answerText: buildQueryAnswerText(query, agg, opts)}
		}(i, query)
	}
	wg.Wait()

	if ctx.Err() != nil {
		return searchErrorResult("Aborted: " + ctx.Err().Error())
	}

	structured := &SearchStructuredContent{
		ResponseID: generateID(),
		FetchID:    nil,
		Queries:    make([]SearchQueryStructured, 0, len(queries)),
	}
	sections := make([]string, 0, len(queries))
	failures := make([]string, 0)
	succeeded := 0
	for _, outcome := range outcomes {
		structured.Queries = append(structured.Queries, outcome.result)
		if outcome.result.Error != nil {
			failures = append(failures, *outcome.result.Error)
			text := "## Query: " + outcome.result.Query + "\n\nError: " + *outcome.result.Error
			sections = append(sections, text)
			continue
		}
		succeeded++
		sections = append(sections, outcome.answerText)
	}
	text := strings.Join(sections, "\n\n")
	res := SearchResult{
		Content:           []Content{{Type: "text", Text: text}},
		StructuredContent: structured,
	}
	if succeeded == 0 {
		res.IsError = true
		res.Error = strings.Join(failures, "\n")
		if res.Error == "" {
			res.Error = "No query succeeded"
		}
	}
	return res
}

func searchErrorResult(msg string) SearchResult {
	return SearchResult{
		Content: []Content{{Type: "text", Text: "Error: " + msg}},
		IsError: true,
		Error:   msg,
	}
}

func failedQueryResult(query string, selection providerSelection, msg string) SearchQueryStructured {
	return SearchQueryStructured{
		Query:    query,
		Answer:   "",
		Error:    &msg,
		Provider: failedProviderLabel(selection),
		Results:  []SearchHit{},
	}
}

func failedProviderLabel(sel providerSelection) string {
	switch sel.kind {
	case selSingle:
		if sel.single != "" {
			return sel.single
		}
		return "all"
	case selAuto:
		return ""
	default:
		return "all"
	}
}

func normalizeQueryList(p SearchParams) []string {
	raw := p.Queries
	if len(raw) == 0 && strings.TrimSpace(p.Query) != "" {
		raw = expandQueryString(p.Query)
	}
	out := make([]string, 0, len(raw))
	for _, q := range raw {
		trimmed := strings.TrimSpace(q)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// expandQueryString mirrors pi: some models serialize a multi-query list into
// the single-string query field as a JSON string array.
func expandQueryString(query string) []string {
	trimmed := strings.TrimSpace(query)
	if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
		var parsed []string
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
			out := make([]string, 0, len(parsed))
			for _, entry := range parsed {
				if t := strings.TrimSpace(entry); t != "" {
					out = append(out, t)
				}
			}
			return out
		}
	}
	return []string{query}
}

func noQueryMessage(p SearchParams) string {
	problem := "No query provided"
	if p.Query != "" || len(p.Queries) > 0 {
		problem = "No usable query"
	}
	return problem + `. Send queries as an array of non-empty strings, e.g. {"queries":["first angle","second angle"]}.`
}

// resolveSelection parses provider into all/auto/single/list and validates
// names against the implemented pool and the enabled provider list.
func (s *Service) resolveSelection(ctx context.Context, raw any) (providerSelection, error) {
	enabled := s.enabledSearchProviders(ctx)
	implementedEnabled := make([]string, 0, len(enabled))
	for _, id := range enabled {
		if isSupportedSearchProvider(id) {
			implementedEnabled = append(implementedEnabled, id)
		}
	}
	parsed, err := parseProviderArg(raw)
	if err != nil {
		return providerSelection{}, err
	}
	switch parsed.kind {
	case selAll, selAuto:
		if len(implementedEnabled) == 0 {
			return providerSelection{}, fmt.Errorf("No configured search provider available. Set %s to one or more of: %s", KeySearchProviders, strings.Join(DefaultSearchProviders[:], ", "))
		}
		return providerSelection{kind: parsed.kind, names: implementedEnabled}, nil
	case selSingle:
		if err := s.validateExplicitProvider(parsed.single, enabled); err != nil {
			return providerSelection{}, err
		}
		return providerSelection{kind: selSingle, single: parsed.single, names: []string{parsed.single}}, nil
	case selList:
		for _, name := range parsed.names {
			if err := s.validateExplicitProvider(name, enabled); err != nil {
				return providerSelection{}, err
			}
		}
		return providerSelection{kind: selList, names: parsed.names}, nil
	}
	return providerSelection{}, fmt.Errorf("No configured search provider available")
}

func (s *Service) validateExplicitProvider(name string, enabled []string) error {
	if !isSupportedSearchProvider(name) {
		if unsupportedSearchProviders[name] {
			return fmt.Errorf("search provider %q is not supported in this build (trimmed from the Go port)", name)
		}
		return fmt.Errorf("Unknown search provider %q. Use auto, all, or one or more of: %s", name, strings.Join(DefaultSearchProviders[:], ", "))
	}
	for _, e := range enabled {
		if e == name {
			return nil
		}
	}
	return fmt.Errorf("search provider %q is not enabled; add it to %s", name, KeySearchProviders)
}

type parsedProviderArg struct {
	kind   selectionKind
	single string
	names  []string
}

func parseProviderArg(raw any) (parsedProviderArg, error) {
	if raw == nil {
		return parsedProviderArg{kind: selAll}, nil
	}
	switch v := raw.(type) {
	case string:
		return parseProviderString(v)
	case []string:
		return providerNameList(v)
	case []any:
		names := make([]string, 0, len(v))
		for _, item := range v {
			str, ok := item.(string)
			if !ok {
				return parsedProviderArg{}, fmt.Errorf("provider must be a string or array of strings")
			}
			names = append(names, str)
		}
		return providerNameList(names)
	default:
		return parsedProviderArg{}, fmt.Errorf("provider must be a string or array of strings")
	}
}

func parseProviderString(raw string) (parsedProviderArg, error) {
	trimmed := strings.TrimSpace(strings.ToLower(raw))
	if trimmed == "" {
		return parsedProviderArg{kind: selAll}, nil
	}
	if trimmed == "auto" {
		return parsedProviderArg{kind: selAuto}, nil
	}
	if trimmed == "all" {
		return parsedProviderArg{kind: selAll}, nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var names []string
		if err := json.Unmarshal([]byte(trimmed), &names); err != nil {
			return parsedProviderArg{}, fmt.Errorf("provider must be a provider name or comma-separated names; the given value is not valid JSON")
		}
		return providerNameList(names)
	}
	if strings.Contains(trimmed, ",") {
		parts := strings.Split(trimmed, ",")
		names := make([]string, 0, len(parts))
		for _, part := range parts {
			if name := strings.TrimSpace(part); name != "" {
				names = append(names, name)
			}
		}
		return providerNameList(names)
	}
	return parsedProviderArg{kind: selSingle, single: trimmed, names: []string{trimmed}}, nil
}

func providerNameList(names []string) (parsedProviderArg, error) {
	clean := make([]string, 0, len(names))
	for _, raw := range names {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" {
			continue
		}
		if name == "auto" || name == "all" {
			return parsedProviderArg{}, fmt.Errorf(`"auto" and "all" cannot be combined with provider names`)
		}
		clean = append(clean, name)
	}
	if len(clean) == 0 {
		return parsedProviderArg{}, fmt.Errorf("provider list must not be empty")
	}
	return parsedProviderArg{kind: selList, names: clean}, nil
}

func (s *Service) runSelection(ctx context.Context, query string, opts providerSearchOptions, sel providerSelection) (searchedAggregate, error) {
	switch sel.kind {
	case selSingle:
		return s.runSingleProvider(ctx, query, opts, sel.names[0])
	case selAuto:
		return s.runAutoProviders(ctx, query, opts, sel.names)
	case selList:
		return s.runProvidersConcurrently(ctx, query, opts, sel.names, false)
	default:
		return s.runProvidersConcurrently(ctx, query, opts, sel.names, true)
	}
}

func (s *Service) providerContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.searchTimeout(ctx))
}

func (s *Service) runSingleProvider(ctx context.Context, query string, opts providerSearchOptions, id string) (searchedAggregate, error) {
	p, ok := searchProviderRegistry[id]
	if !ok {
		return searchedAggregate{}, fmt.Errorf("Unknown search provider %q", id)
	}
	pctx, cancel := s.providerContext(ctx)
	defer cancel()
	resp, err := p.Search(pctx, s, query, opts)
	if err != nil {
		if ctx.Err() != nil {
			return searchedAggregate{}, errAborted
		}
		return searchedAggregate{}, err
	}
	hits := applyDomainFilter(resp.Results, opts.DomainFilter)
	if hits == nil {
		hits = []SearchHit{}
	}
	return searchedAggregate{
		Provider:      id,
		Providers:     []string{id},
		Answer:        resp.Answer,
		Results:       hits,
		InlineContent: resp.InlineContent,
	}, nil
}

func (s *Service) runAutoProviders(ctx context.Context, query string, opts providerSearchOptions, names []string) (searchedAggregate, error) {
	failures := make([]providerFailure, 0)
	var firstEmpty *searchedAggregate
	for _, id := range names {
		if ctx.Err() != nil {
			return searchedAggregate{}, errAborted
		}
		p, ok := searchProviderRegistry[id]
		if !ok || !p.available(ctx, s) {
			continue
		}
		pctx, cancel := s.providerContext(ctx)
		resp, err := p.Search(pctx, s, query, opts)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return searchedAggregate{}, errAborted
			}
			failures = append(failures, providerFailure{Provider: id, Err: err.Error()})
			continue
		}
		hits := applyDomainFilter(resp.Results, opts.DomainFilter)
		if hits == nil {
			hits = []SearchHit{}
		}
		agg := searchedAggregate{
			Provider:      id,
			Providers:     []string{id},
			Answer:        resp.Answer,
			Results:       hits,
			InlineContent: resp.InlineContent,
		}
		if len(hits) > 0 || strings.TrimSpace(resp.Answer) != "" {
			return agg, nil
		}
		if firstEmpty == nil {
			copyAgg := agg
			firstEmpty = &copyAgg
		}
	}
	if firstEmpty != nil {
		return *firstEmpty, nil
	}
	if len(failures) > 0 {
		return searchedAggregate{}, fmt.Errorf("Auto provider search failed:\n  - %s", formatProviderFailures(failures))
	}
	return searchedAggregate{}, fmt.Errorf("No search provider available. Set %s and configure at least one provider credential", KeySearchProviders)
}

func (s *Service) runProvidersConcurrently(ctx context.Context, query string, opts providerSearchOptions, names []string, filterAvailable bool) (searchedAggregate, error) {
	type slot struct {
		id   string
		resp providerSearchResponse
		err  error
		ran  bool
	}
	providers := names
	if filterAvailable {
		providers = make([]string, 0, len(names))
		for _, id := range names {
			p, ok := searchProviderRegistry[id]
			if !ok {
				continue
			}
			if p.available(ctx, s) {
				providers = append(providers, id)
			}
		}
	}
	if len(providers) == 0 {
		if filterAvailable {
			return searchedAggregate{}, fmt.Errorf("No configured search provider available for provider \"all\"")
		}
		return searchedAggregate{}, fmt.Errorf("Selected-provider search failed: no providers selected")
	}
	slots := make([]slot, len(providers))
	var wg sync.WaitGroup
	for i, id := range providers {
		p, ok := searchProviderRegistry[id]
		if !ok {
			slots[i] = slot{id: id, err: fmt.Errorf("Unknown search provider %q", id)}
			continue
		}
		wg.Add(1)
		go func(i int, id string, p *searchProvider) {
			defer wg.Done()
			pctx, cancel := s.providerContext(ctx)
			defer cancel()
			resp, err := p.Search(pctx, s, query, opts)
			slots[i] = slot{id: id, resp: resp, err: err, ran: true}
		}(i, id, p)
	}
	wg.Wait()
	if ctx.Err() != nil {
		return searchedAggregate{}, errAborted
	}
	successes := make([]slot, 0, len(slots))
	failures := make([]providerFailure, 0)
	for _, sl := range slots {
		if sl.err != nil {
			failures = append(failures, providerFailure{Provider: sl.id, Err: sl.err.Error()})
			continue
		}
		successes = append(successes, sl)
	}
	if len(successes) == 0 {
		label := "All-provider"
		if !filterAvailable {
			label = "Selected-provider"
		}
		return searchedAggregate{}, fmt.Errorf("%s search failed:\n  - %s", label, formatProviderFailures(failures))
	}

	var merged []SearchHit
	seenURLs := map[string]bool{}
	inline := make([]inlineContent, 0)
	seenInline := map[string]bool{}
	providerIDs := make([]string, 0, len(successes))
	answerSections := make([]string, 0, len(successes)+1)
	for _, sl := range successes {
		providerIDs = append(providerIDs, sl.id)
		label := searchProviderLabel(sl.id)
		answer := sl.resp.Answer
		if strings.TrimSpace(answer) == "" {
			if len(sl.resp.Results) > 0 {
				answer = formatSearchResultsAnswer(sl.resp.Results)
			} else {
				answer = "(No answer text returned.)"
			}
		}
		answerSections = append(answerSections, "## "+label+"\n\n"+answer)
		for _, hit := range applyDomainFilter(sl.resp.Results, opts.DomainFilter) {
			if hit.URL == "" || seenURLs[hit.URL] {
				continue
			}
			seenURLs[hit.URL] = true
			merged = append(merged, hit)
		}
		for _, ic := range sl.resp.InlineContent {
			if ic.URL == "" || seenInline[ic.URL] {
				continue
			}
			seenInline[ic.URL] = true
			inline = append(inline, ic)
		}
	}
	if len(failures) > 0 {
		lines := make([]string, 0, len(failures))
		for _, f := range failures {
			lines = append(lines, "- **"+searchProviderLabel(f.Provider)+":** "+f.Err)
		}
		answerSections = append(answerSections, "## Provider errors\n\n"+strings.Join(lines, "\n"))
	}
	if merged == nil {
		merged = []SearchHit{}
	}
	return searchedAggregate{
		Provider:      "all",
		Providers:     providerIDs,
		Answer:        strings.Join(answerSections, "\n\n"),
		Results:       merged,
		InlineContent: inline,
	}, nil
}

func formatProviderFailures(failures []providerFailure) string {
	lines := make([]string, 0, len(failures))
	for _, f := range failures {
		lines = append(lines, searchProviderLabel(f.Provider)+": "+f.Err)
	}
	return strings.Join(lines, "\n  - ")
}

func buildQueryAnswerText(query string, agg searchedAggregate, opts providerSearchOptions) string {
	body := agg.Answer
	if len(agg.InlineContent) > 0 && opts.IncludeContent {
		sections := make([]string, 0, len(agg.InlineContent))
		for _, ic := range agg.InlineContent {
			content := truncateChars(ic.Content, defaultInlineContent)
			title := ic.Title
			if title == "" {
				title = ic.URL
			}
			sections = append(sections, "### "+title+" ("+ic.URL+")\n\n"+content)
		}
		if body != "" {
			body += "\n\n"
		}
		body += "## Inline content\n\n" + strings.Join(sections, "\n\n")
	}
	if strings.TrimSpace(body) == "" && len(agg.Results) > 0 {
		body = formatSearchResultsAnswer(agg.Results)
	}
	return "## Query: " + query + "\n\n" + body
}

func truncateChars(s string, limit int) string {
	if limit <= 0 || len(s) <= limit {
		return s
	}
	return s[:limit] + "\n\n[Content truncated]"
}

func generateID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

// SearchTool parses raw JSON tool arguments, applies pi's stringified-array
// repair for queries/domainFilter, and runs Search.
func (s *Service) SearchTool(ctx context.Context, rawArgs []byte) SearchResult {
	var params SearchParams
	if len(strings.TrimSpace(string(rawArgs))) == 0 {
		rawArgs = []byte("{}")
	}
	if err := json.Unmarshal(rawArgs, &params); err != nil {
		return searchErrorResult("Invalid web_search arguments: " + err.Error())
	}
	return s.Search(ctx, params)
}
