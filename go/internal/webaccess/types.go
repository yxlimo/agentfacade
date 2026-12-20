package webaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"
)

// Config is the gateway config read face (env > DB > default is applied by
// Service; the implementation only answers the DB layer lookup).
type Config interface {
	GetConfigValue(ctx context.Context, key string) (string, bool, error)
}

// Options injects all external dependencies so tests stay offline.
type Options struct {
	Config      Config
	HTTPClient  *http.Client
	Logger      *slog.Logger
	LookupIP    func(ctx context.Context, host string) ([]net.IP, error)
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	Now         func() time.Time
}

// Content is one MCP tool result content block (text only in this version).
type Content struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

// SearchParams is the web_search tool input contract, mirroring pi's
// WebSearchCallParams minus proxy (the gateway owns outbound policy).
type SearchParams struct {
	Model          string   `json:"model,omitempty"`
	Objective      string   `json:"objective,omitempty"`
	Query          string   `json:"query,omitempty"`
	Queries        []string `json:"queries,omitempty"`
	NumResults     int      `json:"numResults,omitempty"`
	IncludeContent bool     `json:"includeContent,omitempty"`
	RecencyFilter  string   `json:"recencyFilter,omitempty"`
	DomainFilter   []string `json:"domainFilter,omitempty"`
	Category       string   `json:"category,omitempty"`
	// Provider accepts a string ("auto", "all", comma-separated names, JSON
	// string array) or a string array. Direct Go callers may set either shape.
	Provider any `json:"provider,omitempty"`
}

// UnmarshalJSON repairs the shapes models commonly send: provider may be a
// JSON-stringified array or a comma list, and stringified queries/domainFilter
// arrays are parsed by the shared tool-argument repair.
func (p *SearchParams) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] != '{' {
		return fmt.Errorf("web_search arguments must be a JSON object")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return err
	}
	fixed, err := parseStringifiedArrays(obj, "queries", "domainFilter")
	if err != nil {
		return err
	}
	type alias SearchParams
	var out alias
	if raw, ok := fixed["provider"]; ok {
		decoded, perr := decodeProviderRaw(raw)
		if perr != nil {
			return perr
		}
		if decoded != nil {
			out.Provider = decoded
		}
		delete(fixed, "provider")
	}
	rest, err := json.Marshal(fixed)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(rest, &out); err != nil {
		return err
	}
	*p = SearchParams(out)
	return nil
}

func decodeProviderRaw(raw json.RawMessage) (any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return nil, fmt.Errorf("provider must be a string or array of strings")
		}
		return s, nil
	}
	if trimmed[0] == '[' {
		var arr []string
		if err := json.Unmarshal(trimmed, &arr); err != nil {
			return nil, fmt.Errorf("provider must be a string or array of strings")
		}
		return arr, nil
	}
	return nil, fmt.Errorf("provider must be a string or array of strings")
}

// FetchParams is the web_fetch tool input contract. Only readable and raw
// modes are implemented in this version; answer/extract are explicit errors.
type FetchParams struct {
	URL        string   `json:"url,omitempty"`
	URLs       []string `json:"urls,omitempty"`
	Mode       string   `json:"mode,omitempty"`
	ForceClone bool     `json:"forceClone,omitempty"`
}

// UnmarshalJSON repairs a stringified urls array and rejects non-object args.
func (p *FetchParams) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] != '{' {
		return fmt.Errorf("web_fetch arguments must be a JSON object")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return err
	}
	fixed, err := parseStringifiedArrays(obj, "urls")
	if err != nil {
		return err
	}
	rest, err := json.Marshal(fixed)
	if err != nil {
		return err
	}
	type alias FetchParams
	var out alias
	if err := json.Unmarshal(rest, &out); err != nil {
		return err
	}
	*p = FetchParams(out)
	return nil
}

// SearchHit is one normalized search result.
type SearchHit struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet"`
}

// SearchQueryStructured is one query entry of structuredContent.
type SearchQueryStructured struct {
	Query     string      `json:"query"`
	Answer    string      `json:"answer"`
	Error     *string     `json:"error"`
	Provider  string      `json:"provider,omitempty"`
	Providers []string    `json:"providers,omitempty"`
	Results   []SearchHit `json:"results"`
}

// SearchStructuredContent matches pi's WebSearchStructuredContent shape.
type SearchStructuredContent struct {
	ResponseID string                  `json:"responseId"`
	FetchID    *string                 `json:"fetchId"`
	Queries    []SearchQueryStructured `json:"queries"`
}

// SearchResult is the web_search tool result.
type SearchResult struct {
	Content           []Content
	StructuredContent *SearchStructuredContent
	IsError           bool
	Error             string
}

// FetchURLStructured is one URL entry of structuredContent.
type FetchURLStructured struct {
	URL      string  `json:"url"`
	Title    string  `json:"title"`
	Content  string  `json:"content"`
	Error    *string `json:"error"`
	MimeType string  `json:"mimeType,omitempty"`
	Status   int     `json:"status,omitempty"`
	Duration int64   `json:"duration,omitempty"`
}

// FetchStructuredContent matches pi's FetchContentStructuredContent shape.
type FetchStructuredContent struct {
	ResponseID *string              `json:"responseId"`
	URLs       []FetchURLStructured `json:"urls"`
}

// FetchResult is the web_fetch tool result.
type FetchResult struct {
	Content           []Content
	StructuredContent *FetchStructuredContent
	IsError           bool
	Error             string
}

// parseStringifiedArrays mirrors pi's tool-arguments.ts: a string value that
// starts with "[" must be a JSON array of strings and is parsed back into an
// array; invalid JSON is a tool error; anything else is left untouched.
func parseStringifiedArrays(args map[string]json.RawMessage, keys ...string) (map[string]json.RawMessage, error) {
	out := args
	copied := false
	for _, key := range keys {
		raw, ok := out[key]
		if !ok {
			continue
		}
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			continue
		}
		if !strings.HasPrefix(strings.TrimSpace(s), "[") {
			continue
		}
		var parsed []string
		if err := json.Unmarshal([]byte(s), &parsed); err != nil {
			return nil, fmt.Errorf("%s must be an array of strings; the given value is not valid JSON", key)
		}
		replaced, err := json.Marshal(parsed)
		if err != nil {
			return nil, err
		}
		if !copied {
			out = make(map[string]json.RawMessage, len(args))
			for k, v := range args {
				out[k] = v
			}
			copied = true
		}
		out[key] = replaced
	}
	return out, nil
}

// GetConfigValue satisfies Config for tests that want a static map.
type MapConfig map[string]string

func (m MapConfig) GetConfigValue(_ context.Context, key string) (string, bool, error) {
	v, ok := m[key]
	return v, ok, nil
}

func jsonUnmarshal(data []byte, v any) error {
	return json.Unmarshal(data, v)
}
