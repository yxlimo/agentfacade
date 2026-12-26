package pipeline

import (
	"context"
	"fmt"

	"agentfacade/internal/toolsearch"
	"agentfacade/internal/webaccess"
)

type webAccessSearcher struct {
	svc *webaccess.Service
}

// NewWebAccessSearcher adapts the shared webaccess service to the pipeline's
// toolsearch seam so intercepted web_search calls use the same providers and
// configuration as the built-in MCP tools. Nil service keeps interception
// disabled.
func NewWebAccessSearcher(svc *webaccess.Service) toolsearch.Searcher {
	if svc == nil {
		return nil
	}
	return webAccessSearcher{svc: svc}
}

func (s webAccessSearcher) Search(ctx context.Context, query string, limit int) ([]toolsearch.Hit, error) {
	if !s.svc.SearchAvailable(ctx) {
		return nil, fmt.Errorf("webaccess: no search provider configured")
	}
	params := webaccess.SearchParams{Query: query}
	if limit > 0 {
		params.NumResults = limit
	}
	res := s.svc.Search(ctx, params)
	if res.IsError {
		if res.Error != "" {
			return nil, fmt.Errorf("webaccess: %s", res.Error)
		}
		return nil, fmt.Errorf("webaccess: search failed")
	}
	var hits []toolsearch.Hit
	if res.StructuredContent != nil {
		for _, q := range res.StructuredContent.Queries {
			for _, h := range q.Results {
				hits = append(hits, toolsearch.Hit{
					Title:   h.Title,
					URL:     h.URL,
					Snippet: h.Snippet,
				})
			}
		}
	}
	if limit > 0 && len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}
