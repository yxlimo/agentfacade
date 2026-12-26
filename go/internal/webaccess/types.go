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

// ProviderState is one search provider's stored panel state. SortOrder is
// 1..N over enabled providers in dispatch order and 0 for disabled ones.
type ProviderState struct {
	ID        string
	Enabled   bool
	Aggregate bool
	SortOrder int
}

// ProviderStateLister is the stored-state read face the dispatch resolves
// enabled providers and aggregate participation from. The web_tool_provider
// table is the only source; neither the environment nor config keys carry
// this state any more.
type ProviderStateLister interface {
	ListProviderStates(ctx context.Context) ([]ProviderState, error)
}

// Options injects all external dependencies so tests stay offline.
type Options struct {
	Config      Config
	HTTPClient  *http.Client
	Logger      *slog.Logger
	LookupIP    func(ctx context.Context, host string) ([]net.IP, error)
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	Now         func() time.Time
	// ProviderStates, when set, supplies the stored per-provider state on
	// each dispatch. Nil means no store is wired (tests, offline runs) and
	// the zero-credential defaults apply.
	ProviderStates ProviderStateLister
	// PluginProviders, when set, supplies plugin search providers on each
	// dispatch. It is a function rather than a static list because plugins
	// enable, disable and reload at runtime, and the directory must follow
	// those transitions without a restart.
	PluginProviders func() []Provider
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
}

// UnmarshalJSON repairs the shapes models commonly send: stringified
// queries/domainFilter arrays are parsed by the shared tool-argument repair.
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
