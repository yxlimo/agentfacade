package webaccess

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const providerResponseLimit = 8 << 20

func (s *Service) providerHTTPClient() *http.Client {
	if s != nil && s.client != nil {
		return s.client
	}
	return http.DefaultClient
}

// doProviderRequest is the legacy wrapper the built-in search functions call;
// the shared executor owns the limits, the failure classification and the
// redacted logging. The credential still comes from the caller until the
// migration onto restSpec descriptors lands.
func doProviderRequest(ctx context.Context, s *Service, method, endpoint, label string, headers map[string]string, body map[string]any) ([]byte, int, error) {
	return s.sendOutbound(ctx, outboundRequest{
		Label:  label,
		Method: method,
		URL:    endpoint,
		Header: headers,
		Body:   body,
	}, 0)
}

func providerPostJSON(ctx context.Context, s *Service, endpoint, label string, headers map[string]string, payload map[string]any) ([]byte, error) {
	raw, _, err := doProviderRequest(ctx, s, http.MethodPost, endpoint, label, headers, payload)
	return raw, err
}

func providerGetJSON(ctx context.Context, s *Service, endpoint, label string, headers map[string]string) ([]byte, error) {
	raw, _, err := doProviderRequest(ctx, s, http.MethodGet, endpoint, label, headers, nil)
	return raw, err
}

func clampProviderCount(n int) int {
	if n < 1 {
		return 5
	}
	if n > 20 {
		return 20
	}
	return n
}

func recencyDays(recency string) int {
	switch recency {
	case "day":
		return 1
	case "week":
		return 7
	case "month":
		return 30
	case "year":
		return 365
	default:
		return 0
	}
}

func titleOrURL(title, url string) string {
	if t := strings.TrimSpace(title); t != "" {
		return t
	}
	return url
}

func cleanSnippet(parts ...string) string {
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			return t
		}
	}
	return ""
}

func domainFilterLists(raw []string) (include, exclude []string) {
	filters := parseDomainFilter(raw)
	return filters.allowed, filters.blocked
}

func inlineFromResults(results []SearchHit, contents [][2]string) []inlineContent {
	if len(contents) == 0 {
		return nil
	}
	byURL := map[string]SearchHit{}
	for _, r := range results {
		byURL[r.URL] = r
	}
	out := make([]inlineContent, 0, len(contents))
	for _, pair := range contents {
		u := strings.TrimSpace(pair[0])
		content := strings.TrimSpace(pair[1])
		if u == "" || content == "" {
			continue
		}
		title := ""
		if hit, ok := byURL[u]; ok {
			title = hit.Title
		}
		out = append(out, inlineContent{URL: u, Title: title, Content: content})
	}
	return out
}

func appendErrorSnippet(err error, _ []byte) error {
	return err
}

func newProviderGetRequest(ctx context.Context, endpoint, label string, headers map[string]string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("%s request failed: %v", label, err)
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	return req, nil
}

func doRawProviderRequest(ctx context.Context, s *Service, req *http.Request, label string) ([]byte, int, error) {
	resp, err := s.providerHTTPClient().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, 0, classifyRequestError(ctx, err)
		}
		return nil, 0, fmt.Errorf("%s request failed: %v", label, err)
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, providerResponseLimit))
	if readErr != nil {
		if ctx.Err() != nil {
			return nil, resp.StatusCode, classifyRequestError(ctx, readErr)
		}
		return nil, resp.StatusCode, fmt.Errorf("%s response read failed: %v", label, readErr)
	}
	return raw, resp.StatusCode, nil
}
