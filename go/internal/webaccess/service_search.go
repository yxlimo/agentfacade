package webaccess

// service_search.go owns web_search dispatch. Which providers run, in what
// order and whether they run concurrently is stored panel state
// (web_tool_provider), never a call argument: the model sees one aggregated
// tool and a normalized result list.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

const searchQueryConcurrency = 3

type searchedAggregate struct {
	Providers     []string
	Answer        string
	Results       []SearchHit
	InlineContent []InlineContent
}

type providerFailure struct {
	Provider string
	// Label is the provider descriptor's display label captured at failure
	// time: plugin providers are not in the built-in label table, so the
	// failure summary must carry the descriptor label itself instead of
	// falling back to the bare provider id.
	Label string
	Err   string
}

// searchUnshared executes the search itself after the single-flight layer has
// deduplicated identical concurrent calls. Query concurrency is capped at 3;
// inside a query every participating provider runs concurrently and a failing
// source is recorded in its own error field without dragging down the others
func (s *Service) searchUnshared(
	ctx context.Context,
	queries []string,
	p SearchParams,
	effectiveNumResults int,
	snapshot providerStateSnapshot,
) SearchResult {
	providers, selectionErr := s.aggregateProvidersFromSnapshot(ctx, snapshot)
	if selectionErr != nil {
		return searchErrorResult(selectionErr.Error())
	}
	req := SearchRequest{
		NumResults:     effectiveNumResults,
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
	// One dedup set spans every provider and query in this search, so answer
	// text and structured results drop the same duplicate URLs
	dedup := &searchURLDedup{results: map[string]bool{}, inline: map[string]bool{}}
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
				outcomes[i] = queryOutcome{result: failedQueryResult(query, providers, errAborted.Error())}
				return
			}
			if ctx.Err() != nil {
				outcomes[i] = queryOutcome{result: failedQueryResult(query, providers, errAborted.Error())}
				return
			}
			agg, runErr := s.runAggregate(ctx, query, req, providers, dedup)
			if runErr != nil {
				outcomes[i] = queryOutcome{result: failedQueryResult(query, providers, runErr.Error())}
				return
			}
			if req.IncludeContent {
				s.enrichInlineContent(ctx, &agg, req)
			}
			hits := agg.Results
			if hits == nil {
				hits = []SearchHit{}
			}
			providerIDs := agg.Providers
			if providerIDs == nil {
				providerIDs = []string{}
			}
			entry := SearchQueryStructured{
				Query:     query,
				Answer:    agg.Answer,
				Error:     nil,
				Providers: providerIDs,
				Results:   hits,
			}
			outcomes[i] = queryOutcome{result: entry, answerText: buildQueryAnswerText(query, agg, req)}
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
			sections = append(sections, "## Query: "+outcome.result.Query+"\n\nError: "+*outcome.result.Error)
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

func failedQueryResult(query string, providers []*Provider, msg string) SearchQueryStructured {
	ids := make([]string, 0, len(providers))
	for _, p := range providers {
		ids = append(ids, p.Descriptor.ID)
	}
	return SearchQueryStructured{
		Query:     query,
		Answer:    "",
		Error:     &msg,
		Providers: ids,
		Results:   []SearchHit{},
	}
}

func normalizeQueryList(p SearchParams) []string {
	raw := p.Queries
	if len(raw) == 0 && strings.TrimSpace(p.Query) != "" {
		raw = expandQueryString(p.Query)
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, q := range raw {
		trimmed := strings.TrimSpace(q)
		if trimmed != "" && !seen[trimmed] {
			seen[trimmed] = true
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

// aggregateProviders resolves the concurrent provider set from configuration.
// The enabled list decides the order and the membership; an unimplemented id is
// skipped, an unusable one is skipped with its reason kept for the error that
// fires when nothing at all can run
func (s *Service) aggregateProviders(ctx context.Context) ([]*Provider, error) {
	return s.aggregateProvidersFromSnapshot(ctx, s.providerStateSnapshot(ctx))
}

func (s *Service) aggregateProvidersFromSnapshot(ctx context.Context, snapshot providerStateSnapshot) ([]*Provider, error) {
	enabled := snapshot.enabled
	// Only providers the panel marked for aggregation take part in the
	// concurrent call; an enabled provider with aggregation off stays
	// configured but is not invoked by web_search.
	participating := make([]string, 0, len(enabled))
	for _, id := range enabled {
		if snapshot.aggregate[id] {
			participating = append(participating, id)
		}
	}
	if len(enabled) > 0 && len(participating) == 0 {
		return nil, fmt.Errorf("No enabled search provider participates in aggregation. Enable aggregation for at least one of: %s", strings.Join(enabled, ", "))
	}
	enabled = participating
	lookup := s.searchProviderLookup()
	implemented := make([]*Provider, 0, len(enabled))
	for _, id := range enabled {
		if p, ok := lookup[id]; ok {
			implemented = append(implemented, p)
		}
	}
	if len(implemented) == 0 {
		return nil, fmt.Errorf("No configured search provider available. Enable a search provider in the panel (Web 工具) or register one; built-in providers: %s", strings.Join(DefaultSearchProviders[:], ", "))
	}
	usable := make([]*Provider, 0, len(implemented))
	reasons := make([]string, 0, len(implemented))
	for _, p := range implemented {
		availability := p.available(ctx, s.callFor(ctx, p))
		if availability.Available {
			usable = append(usable, p)
			continue
		}
		reason := availability.Reason
		if reason == "" {
			reason = descriptorLabelOf(p.Descriptor) + ": not available"
		}
		reasons = append(reasons, reason)
	}
	if len(usable) == 0 {
		return nil, fmt.Errorf("No enabled search provider is usable:\n  - %s", strings.Join(reasons, "\n  - "))
	}
	return usable, nil
}

func (s *Service) providerContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.searchTimeout(ctx))
}

// providerContextFor bounds one provider call by the timeout that matches
// how the provider answers: model-inside search providers get the longer
// model-search budget so the ordinary search timeout cannot cut a call
// that is still reasoning.
func (s *Service) providerContextFor(ctx context.Context, p *Provider) (context.Context, context.CancelFunc) {
	if p != nil && p.modelSearch {
		return context.WithTimeout(ctx, s.modelSearchTimeout(ctx))
	}
	return s.providerContext(ctx)
}

// searchURLDedup claims result and inline URLs across every provider and
// query in one search so answer text and structured results agree
type searchURLDedup struct {
	mu      sync.Mutex
	results map[string]bool
	inline  map[string]bool
}

func (d *searchURLDedup) claimResults(hits []SearchHit) []SearchHit {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]SearchHit, 0, len(hits))
	for _, hit := range hits {
		if hit.URL == "" || d.results[hit.URL] {
			continue
		}
		d.results[hit.URL] = true
		out = append(out, hit)
	}
	return out
}

func (d *searchURLDedup) claimInline(inline []InlineContent) []InlineContent {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]InlineContent, 0, len(inline))
	for _, ic := range inline {
		if ic.URL == "" || d.inline[ic.URL] {
			continue
		}
		d.inline[ic.URL] = true
		out = append(out, ic)
	}
	return out
}

// runAggregate calls every provider in the concurrent set for one query, merges
// their results by URL, applies the domain filter and truncates to the requested
// count. One failing provider never removes another provider's results.
func (s *Service) runAggregate(ctx context.Context, query string, req SearchRequest, providers []*Provider, dedup *searchURLDedup) (searchedAggregate, error) {
	req.Query = query
	type slot struct {
		provider *Provider
		resp     SearchResponse
		err      error
	}
	slots := make([]slot, len(providers))
	var wg sync.WaitGroup
	for i, p := range providers {
		wg.Add(1)
		go func(i int, p *Provider) {
			defer wg.Done()
			call := s.callFor(ctx, p)
			pctx, cancel := s.providerContextFor(ctx, p)
			defer cancel()
			resp, err := p.Search(pctx, call, req)
			slots[i] = slot{provider: p, resp: resp, err: err}
		}(i, p)
	}
	wg.Wait()
	if ctx.Err() != nil {
		return searchedAggregate{}, errAborted
	}

	successes := make([]slot, 0, len(slots))
	failures := make([]providerFailure, 0)
	for _, sl := range slots {
		if sl.err != nil {
			failures = append(failures, providerFailure{Provider: sl.provider.Descriptor.ID, Label: descriptorLabelOf(sl.provider.Descriptor), Err: sl.err.Error()})
			continue
		}
		successes = append(successes, sl)
	}
	if len(successes) == 0 {
		return searchedAggregate{}, fmt.Errorf("All search providers failed:\n  - %s", formatProviderFailures(failures))
	}

	merged := make([]SearchHit, 0)
	inline := make([]InlineContent, 0)
	providerIDs := make([]string, 0, len(successes))
	answerSections := make([]string, 0, len(successes)+1)
	// A single contributing provider reads as the plain answer; several are
	// labelled so a caller can tell which source said what
	labelSections := len(successes) > 1 || len(failures) > 0
	for _, sl := range successes {
		providerIDs = append(providerIDs, sl.provider.Descriptor.ID)
		label := sl.provider.Descriptor.Label
		if label == "" {
			label = providerLabelOf(sl.provider.Descriptor.ID)
		}
		hits := dedup.claimResults(applyDomainFilter(sl.resp.Results, req.DomainFilter))
		ic := dedup.claimInline(sl.resp.InlineContent)
		answer := sl.resp.Answer
		if strings.TrimSpace(answer) == "" {
			if len(hits) > 0 {
				answer = formatSearchResultsAnswer(hits)
			} else {
				answer = "(No answer text returned.)"
			}
		}
		if labelSections {
			answerSections = append(answerSections, "## "+label+"\n\n"+answer)
		} else {
			answerSections = append(answerSections, answer)
		}
		merged = append(merged, hits...)
		inline = append(inline, ic...)
	}
	if len(failures) > 0 {
		lines := make([]string, 0, len(failures))
		for _, f := range failures {
			lines = append(lines, "- **"+f.label()+":** "+f.Err)
		}
		answerSections = append(answerSections, "## Provider errors\n\n"+strings.Join(lines, "\n"))
	}
	return searchedAggregate{
		Providers:     providerIDs,
		Answer:        strings.Join(answerSections, "\n\n"),
		Results:       truncateHits(merged, req.NumResults),
		InlineContent: inline,
	}, nil
}

// truncateHits caps the merged result list at the requested count.
func truncateHits(hits []SearchHit, limit int) []SearchHit {
	if limit <= 0 || len(hits) <= limit {
		return hits
	}
	return hits[:limit]
}

// descriptorLabelOf resolves one provider's display label from its own
// descriptor, falling back to the built-in label table only when the
// descriptor carries no label. Plugin providers never enter the built-in
// table, so routing their failure rows through the table alone printed
// the bare provider id where every other source shows its label.
func descriptorLabelOf(d ProviderDescriptor) string {
	if d.Label != "" {
		return d.Label
	}
	return providerLabelOf(d.ID)
}

// label resolves the display label for one recorded failure, preferring
// the descriptor label captured when the failure was recorded.
func (f providerFailure) label() string {
	if f.Label != "" {
		return f.Label
	}
	return providerLabelOf(f.Provider)
}

func formatProviderFailures(failures []providerFailure) string {
	lines := make([]string, 0, len(failures))
	for _, f := range failures {
		lines = append(lines, f.label()+": "+f.Err)
	}
	return strings.Join(lines, "\n  - ")
}

func buildQueryAnswerText(query string, agg searchedAggregate, req SearchRequest) string {
	body := agg.Answer
	if len(agg.InlineContent) > 0 && req.IncludeContent {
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
	if limit <= 0 {
		return s
	}
	// A byte slice can split a multibyte rune at the boundary, so the
	// output cap cuts on runes instead
	if runes := []rune(s); len(runes) > limit {
		return string(runes[:limit]) + "\n\n[Content truncated]"
	}
	return s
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
