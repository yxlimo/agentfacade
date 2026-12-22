package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"

	"agentfacade/internal/webaccess"
)

// WebTools is the webaccess face POST /v1/web/search and POST /v1/web/fetch
// need. *webaccess.Service satisfies it directly so main.go can hand the same
// instance to httpapi that the MCP proxy already uses for its built-in tools
type WebTools interface {
	Search(ctx context.Context, p webaccess.SearchParams) webaccess.SearchResult
	Fetch(ctx context.Context, p webaccess.FetchParams) webaccess.FetchResult
}

// readWebBody reads one JSON request body. A missing or empty body is a client
// error at this HTTP face because the tool layer would otherwise turn it into a
// search/fetch failure and the caller could not tell bad input from a bad call
func readWebBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid request body")
		return nil, false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "request body is required")
		return nil, false
	}
	return body, true
}

// handleWebSearch serves POST /v1/web/search behind the gateway key gate. The
// success body is the webaccess structured content itself, and a tool error is
// surfaced as a 502 envelope carrying the already-scrubbed webaccess text so
// HTTP callers and tool callers read the same failure words
func (s *Server) handleWebSearch(w http.ResponseWriter, r *http.Request) {
	if s.WebTools == nil {
		writeErr(w, http.StatusServiceUnavailable, "api_error", "web search unavailable")
		return
	}
	body, ok := readWebBody(w, r)
	if !ok {
		return
	}
	var params webaccess.SearchParams
	if err := json.Unmarshal(body, &params); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid request body")
		return
	}
	result := s.WebTools.Search(r.Context(), params)
	if result.IsError {
		msg := result.Error
		if msg == "" {
			msg = "web search failed"
		}
		writeErr(w, http.StatusBadGateway, "api_error", msg)
		return
	}
	if result.StructuredContent == nil {
		writeErr(w, http.StatusBadGateway, "api_error", "web search failed")
		return
	}
	writeJSON(w, http.StatusOK, result.StructuredContent)
}

// handleWebFetch serves POST /v1/web/fetch with the same contract as search:
// structured content on success, a 502 envelope on a webaccess tool error
func (s *Server) handleWebFetch(w http.ResponseWriter, r *http.Request) {
	if s.WebTools == nil {
		writeErr(w, http.StatusServiceUnavailable, "api_error", "web fetch unavailable")
		return
	}
	body, ok := readWebBody(w, r)
	if !ok {
		return
	}
	var params webaccess.FetchParams
	if err := json.Unmarshal(body, &params); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid request body")
		return
	}
	result := s.WebTools.Fetch(r.Context(), params)
	if result.IsError {
		msg := result.Error
		if msg == "" {
			msg = "web fetch failed"
		}
		writeErr(w, http.StatusBadGateway, "api_error", msg)
		return
	}
	if result.StructuredContent == nil {
		writeErr(w, http.StatusBadGateway, "api_error", "web fetch failed")
		return
	}
	writeJSON(w, http.StatusOK, result.StructuredContent)
}
