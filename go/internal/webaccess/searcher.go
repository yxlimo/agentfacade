package webaccess

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"agentfacade/internal/toolsearch"
)

// ToolSearcher adapts Service to toolsearch.Searcher (and Fetcher) so the
// hosted web_search interception path and /mcp/{web} share one implementation.
type ToolSearcher struct {
	Service    *Service
	Provider   any
	NumResults int
}

// Searcher returns the standard adapter for this Service.
func (s *Service) Searcher() *ToolSearcher {
	return &ToolSearcher{Service: s}
}

// Search implements toolsearch.Searcher.
func (t *ToolSearcher) Search(ctx context.Context, query string, limit int) ([]toolsearch.Hit, error) {
	if t == nil || t.Service == nil {
		return nil, errors.New("webaccess: ToolSearcher has no Service")
	}
	params := SearchParams{Query: query, Provider: t.Provider}
	switch {
	case limit > 0:
		params.NumResults = limit
	case t.NumResults > 0:
		params.NumResults = t.NumResults
	}
	res := t.Service.Search(ctx, params)
	if res.IsError {
		msg := res.Error
		if msg == "" {
			msg = "web search failed"
		}
		return nil, errors.New(msg)
	}
	hits := make([]toolsearch.Hit, 0)
	if res.StructuredContent != nil {
		for _, q := range res.StructuredContent.Queries {
			for _, h := range q.Results {
				hits = append(hits, toolsearch.Hit{Title: h.Title, URL: h.URL, Snippet: h.Snippet})
			}
		}
	}
	if limit > 0 && len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

// Fetch implements toolsearch.Fetcher using readable extraction.
func (t *ToolSearcher) Fetch(ctx context.Context, url string) (string, error) {
	if t == nil || t.Service == nil {
		return "", errors.New("webaccess: ToolSearcher has no Service")
	}
	res := t.Service.Fetch(ctx, FetchParams{URL: url, Mode: "readable"})
	if res.IsError {
		msg := res.Error
		if msg == "" {
			msg = "web fetch failed"
		}
		return "", errors.New(msg)
	}
	if res.StructuredContent != nil && len(res.StructuredContent.URLs) > 0 {
		return res.StructuredContent.URLs[0].Content, nil
	}
	if len(res.Content) > 0 {
		return res.Content[0].Text, nil
	}
	return "", fmt.Errorf("web fetch returned no content for %s", strings.TrimSpace(url))
}

var _ toolsearch.Searcher = (*ToolSearcher)(nil)
var _ toolsearch.Fetcher = (*ToolSearcher)(nil)
