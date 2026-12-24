package webaccess

import (
	"context"
	"encoding/json"
	"strings"
)

// searchFlight is one in-flight upstream search shared by callers with
// identical conditions. Waiters read res only after done is closed
type searchFlight struct {
	done chan struct{}
	res  SearchResult
}

// searchFlightKey carries every condition that can change the upstream calls
// and the merged result, so two calls never share a flight by accident
type searchFlightKey struct {
	Queries        []string
	NumResults     int
	IncludeContent bool
	RecencyFilter  string
	DomainFilter   []string
	Category       string
	Objective      string
	Model          string
	Providers      []string
	Aggregate      []string
}

func searchKeyOf(queries []string, p SearchParams, effectiveNumResults int, snapshot providerStateSnapshot) string {
	key := searchFlightKey{
		Queries:        queries,
		NumResults:     effectiveNumResults,
		IncludeContent: p.IncludeContent,
		RecencyFilter:  normalizeRecency(p.RecencyFilter),
		DomainFilter:   p.DomainFilter,
		Category:       strings.TrimSpace(p.Category),
		Objective:      strings.TrimSpace(p.Objective),
		Model:          strings.TrimSpace(p.Model),
		Providers:      snapshot.enabled,
		Aggregate:      make([]string, 0, len(snapshot.enabled)),
	}
	for _, id := range snapshot.enabled {
		if snapshot.aggregate[id] {
			key.Aggregate = append(key.Aggregate, id)
		}
	}
	raw, err := json.Marshal(key)
	if err != nil {
		return ""
	}
	return string(raw)
}

// Search collapses concurrent calls with identical conditions onto one
// upstream run. Each caller still observes its own context cancellation, and
// the shared run uses a context detached from the leader's cancellation so
// one aborted caller cannot cancel another caller waiting on the same flight
func (s *Service) Search(ctx context.Context, p SearchParams) SearchResult {
	queries := normalizeQueryList(p)
	if len(queries) == 0 {
		return searchErrorResult(noQueryMessage(p))
	}
	snapshot := s.providerStateSnapshot(ctx)
	effective := s.maxResults(ctx, p.NumResults)
	key := searchKeyOf(queries, p, effective, snapshot)
	if key == "" {
		return s.searchUnshared(ctx, queries, p, effective, snapshot)
	}

	s.searchMu.Lock()
	if s.searchFlights == nil {
		s.searchFlights = map[string]*searchFlight{}
	}
	if flight, ok := s.searchFlights[key]; ok {
		s.searchMu.Unlock()
		select {
		case <-flight.done:
			return flight.res
		case <-ctx.Done():
			return searchErrorResult("Aborted: " + ctx.Err().Error())
		}
	}
	flight := &searchFlight{done: make(chan struct{})}
	s.searchFlights[key] = flight
	s.searchMu.Unlock()

	done := make(chan struct{})
	go func() {
		defer close(done)
		res := s.searchUnshared(context.WithoutCancel(ctx), queries, p, effective, snapshot)
		s.searchMu.Lock()
		delete(s.searchFlights, key)
		s.searchMu.Unlock()
		flight.res = res
		close(flight.done)
	}()
	select {
	case <-done:
		return flight.res
	case <-ctx.Done():
		return searchErrorResult("Aborted: " + ctx.Err().Error())
	}
}
