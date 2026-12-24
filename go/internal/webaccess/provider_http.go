package webaccess

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

const providerResponseLimit = 8 << 20

// noFollowRedirect keeps every provider request on its configured host: a
// redirect response is returned as-is and classified as a failure by the
// executor instead of being followed to an arbitrary target.
func noFollowRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

var restrictedProviderClient = &http.Client{CheckRedirect: noFollowRedirect}

func (s *Service) providerHTTPClient() *http.Client {
	if s != nil && s.client != nil {
		return s.client
	}
	return restrictedProviderClient
}

// doProviderRequest is the legacy wrapper the built-in search functions call;
// the shared executor owns the limits, the failure classification and the
// redacted logging. The credential still comes from the caller until the
// migration onto restSpec descriptors lands.
func doProviderRequest(ctx context.Context, s *Service, method, endpoint, label string, headers map[string]string, body map[string]any) ([]byte, int, error) {
	outbound := outboundRequest{
		Label:  label,
		Method: method,
		URL:    endpoint,
		Header: headers,
		Body:   body,
	}
	outbound.redact = append(outbound.redact, providerRedactValues(ctx, s, endpoint, body)...)
	return s.sendOutbound(ctx, outbound, 0)
}

// providerRedactValues collects every configured search credential plus the
// user query shapes legacy providers embed, so an echoed upstream body can
// never carry either back to a caller or a log.
func providerRedactValues(ctx context.Context, s *Service, endpoint string, body map[string]any) []string {
	if s == nil {
		return nil
	}
	seen := map[string]bool{}
	values := make([]string, 0, len(DefaultSearchProviders)+3)
	add := func(value string) {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			return
		}
		seen[value] = true
		values = append(values, value)
	}
	for _, id := range DefaultSearchProviders {
		add(s.providerKey(ctx, id))
	}
	for _, key := range []string{"query", "q", "search_query"} {
		if value, ok := body[key].(string); ok {
			add(value)
		}
	}
	if parsed, err := url.Parse(endpoint); err == nil {
		for _, key := range []string{"q", "query"} {
			add(parsed.Query().Get(key))
		}
	}
	return values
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
		// Inline content for a hit that truncation or filtering already
		// dropped must not survive: the caller only asked for the visible
		// result set, so a dropped URL keeps neither its row nor its body.
		hit, ok := byURL[u]
		if !ok {
			continue
		}
		title := hit.Title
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
	headers := make(map[string]string, len(req.Header))
	for key := range req.Header {
		headers[key] = req.Header.Get(key)
	}
	outbound := outboundRequest{
		Label:  label,
		Method: req.Method,
		URL:    req.URL.String(),
		Header: headers,
	}
	outbound.redact = append(outbound.redact, providerRedactValues(ctx, s, req.URL.String(), nil)...)
	return s.sendOutbound(ctx, outbound, 0)
}

// encodeQuery renders query parameters for the fetch providers that build their
// endpoint by hand instead of declaring a restSpec query mapping.
func encodeQuery(params map[string]string) string {
	parts := make([]string, 0, len(params))
	for k, v := range params {
		if strings.TrimSpace(v) == "" {
			continue
		}
		parts = append(parts, queryEscape(k)+"="+queryEscape(v))
	}
	return strings.Join(parts, "&")
}

func queryEscape(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
			continue
		}
		if c == ' ' {
			b.WriteByte('+')
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&0x0F])
	}
	return b.String()
}
