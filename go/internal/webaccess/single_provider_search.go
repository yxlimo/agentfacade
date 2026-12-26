package webaccess

import (
	"context"
	"strings"
)

// SearchOneProvider runs one named provider directly for a single query,
// ignoring the panel's enabled and aggregate switches so the admin test dialog
// can verify a provider's configuration before switching it on. Text, result
// limits and error classification follow the same rules as Search
func (s *Service) SearchOneProvider(ctx context.Context, id string, p SearchParams) SearchResult {
	id = strings.ToLower(strings.TrimSpace(id))
	prov, ok := s.searchProviderLookup()[id]
	if !ok {
		return searchErrorResult("Unknown search provider: " + id)
	}
	queries := normalizeQueryList(p)
	if len(queries) == 0 {
		return searchErrorResult(noQueryMessage(p))
	}
	query := queries[0]
	req := SearchRequest{
		Query:          query,
		NumResults:     s.maxResults(ctx, p.NumResults),
		IncludeContent: p.IncludeContent,
		RecencyFilter:  normalizeRecency(p.RecencyFilter),
		DomainFilter:   p.DomainFilter,
		Category:       strings.TrimSpace(p.Category),
		Objective:      strings.TrimSpace(p.Objective),
		Model:          strings.TrimSpace(p.Model),
	}
	call := s.callFor(ctx, prov)
	pctx, cancel := s.providerContextFor(ctx, prov)
	defer cancel()
	resp, err := prov.Search(pctx, call, req)
	if ctx.Err() != nil {
		return searchErrorResult("Aborted: " + ctx.Err().Error())
	}
	if err != nil {
		msg := redactSecrets(providerErrorOf(err).Error(), call.secretValues(ctx)...)
		return searchErrorResult(msg)
	}

	seenURLs := map[string]bool{}
	merged := make([]SearchHit, 0, len(resp.Results))
	for _, hit := range applyDomainFilter(resp.Results, req.DomainFilter) {
		if hit.URL == "" || seenURLs[hit.URL] {
			continue
		}
		seenURLs[hit.URL] = true
		merged = append(merged, hit)
	}
	answer := strings.TrimSpace(resp.Answer)
	if answer == "" {
		if len(merged) > 0 {
			answer = formatSearchResultsAnswer(merged)
		} else {
			answer = "(No answer text returned.)"
		}
	}
	agg := searchedAggregate{
		Providers:     []string{prov.Descriptor.ID},
		Answer:        answer,
		Results:       truncateHits(merged, req.NumResults),
		InlineContent: resp.InlineContent,
	}
	structured := &SearchStructuredContent{
		ResponseID: generateID(),
		Queries: []SearchQueryStructured{{
			Query:     query,
			Answer:    agg.Answer,
			Providers: agg.Providers,
			Results:   agg.Results,
		}},
	}
	return SearchResult{
		Content:           []Content{{Type: "text", Text: buildQueryAnswerText(query, agg, req)}},
		StructuredContent: structured,
	}
}
