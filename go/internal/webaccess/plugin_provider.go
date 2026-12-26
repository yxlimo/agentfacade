package webaccess

// plugin_provider.go adapts plugin-exported webSearch.search functions to
// the plain Provider contract. The dispatch never learns a provider came
// from JS: the bridge only executes the plugin call and hands raw JSON
// back, while normalization, error classification, secret scrubbing and
// timeout handling stay in this package next to the other providers.

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"agentfacade/internal/pluginrt"
)

// PluginCaller executes one plugin webSearch.search call. timeout is the
// configured per-search budget from ProviderCall; zero means the caller
// context already carries the deadline.
type PluginCaller interface {
	CallWebSearch(ctx context.Context, pluginID string, req SearchRequest, timeout time.Duration) (json.RawMessage, error)
}

// DescriptorFromWebSearchPlugin projects one active plugin's manifest
// surface onto the provider descriptor the panel and the dispatch share.
// Config field types the panel does not know fall back to string so a
// plugin cannot smuggle an unrenderable kind into ListConfig.
func DescriptorFromWebSearchPlugin(wp pluginrt.WebSearchPlugin) ProviderDescriptor {
	desc := ProviderDescriptor{
		ID:    wp.ProviderID,
		Label: wp.Label,
	}
	for _, field := range wp.ConfigFields {
		fieldType := ConfigFieldType(field.Type)
		switch fieldType {
		case ConfigFieldString, ConfigFieldNumber, ConfigFieldBoolean:
		default:
			fieldType = ConfigFieldString
		}
		desc.Config = append(desc.Config, ConfigField{
			Key:         field.Key,
			Label:       field.Label,
			Type:        fieldType,
			Secret:      field.Secret,
			Fallback:    field.Fallback,
			Description: field.Description,
		})
	}
	for _, rule := range wp.Auth {
		desc.Auth = append(desc.Auth, AuthRule{
			Field:  rule.Field,
			In:     AuthIn(rule.In),
			Name:   rule.Name,
			Prefix: rule.Prefix,
		})
	}
	return desc
}

// NewPluginProvider wraps one plugin search export as a catalogue
// Provider. The returned SearchFunc owns every core-side duty the plugin
// cannot be trusted with: result normalization, the {kind,message,status}
// error shape, secret scrubbing and timeout classification.
func NewPluginProvider(desc ProviderDescriptor, pluginID string, caller PluginCaller) Provider {
	return Provider{
		Descriptor: desc,
		Search: func(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
			if caller == nil {
				return SearchResponse{}, newProviderError(ProviderErrorUnsupported, desc.Label+" plugin search bridge is not wired")
			}
			secrets := call.secretValues(ctx)
			raw, err := caller.CallWebSearch(ctx, pluginID, req, call.timeoutDuration())
			if err != nil {
				return SearchResponse{}, classifyPluginCallError(ctx, err, secrets)
			}
			resp, perr := parsePluginSearchResult(raw)
			if perr != nil {
				perr.Message = redactSecrets(perr.Message, secrets...)
				return SearchResponse{}, perr
			}
			resp.Answer = redactSecrets(resp.Answer, secrets...)
			for i := range resp.Results {
				resp.Results[i].Title = redactSecrets(resp.Results[i].Title, secrets...)
				resp.Results[i].URL = redactSecrets(resp.Results[i].URL, secrets...)
				resp.Results[i].Snippet = redactSecrets(resp.Results[i].Snippet, secrets...)
			}
			for i := range resp.InlineContent {
				resp.InlineContent[i].Title = redactSecrets(resp.InlineContent[i].Title, secrets...)
				resp.InlineContent[i].URL = redactSecrets(resp.InlineContent[i].URL, secrets...)
				resp.InlineContent[i].Content = redactSecrets(resp.InlineContent[i].Content, secrets...)
			}
			return resp, nil
		},
	}
}

// secretValues resolves the configured values behind this provider's auth
// rules for scrubbing. It reads through the Service config face only so
// plugin-originated text can be scrubbed; the values never leave the core.
func (c ProviderCall) secretValues(ctx context.Context) []string {
	if c.svc == nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, rule := range c.auth {
		if seen[rule.Field] {
			continue
		}
		seen[rule.Field] = true
		if value, ok := c.svc.configLookup(ctx, rule.Field); ok && value != "" {
			out = append(out, value)
		}
	}
	return out
}

// pluginSearchWire is the documented webSearch.search return shape after
// the plugin runtime's JSON round-trip.
type pluginSearchWire struct {
	Answer  string `json:"answer"`
	Results []struct {
		Title   string `json:"title"`
		URL     string `json:"url"`
		Snippet string `json:"snippet"`
		Content string `json:"content"`
	} `json:"results"`
	Error *struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
		Status  int    `json:"status"`
	} `json:"error"`
}

// parsePluginSearchResult normalizes one plugin return value. A structured
// error object becomes a classified ProviderError; anything that is not
// the documented shape is an invalid response rather than silent empty
// success, because a plugin returning garbage must not read as "no hits".
func parsePluginSearchResult(raw json.RawMessage) (SearchResponse, *ProviderError) {
	var wire pluginSearchWire
	if err := json.Unmarshal(raw, &wire); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, "plugin search returned an invalid response")
	}
	if wire.Error != nil {
		kind := ProviderErrorKind(strings.TrimSpace(wire.Error.Kind))
		if !knownPluginErrorKind(kind) {
			kind = ProviderErrorUnknown
		}
		message := strings.TrimSpace(wire.Error.Message)
		if message == "" {
			message = "plugin search failed"
		}
		perr := newProviderError(kind, message)
		perr.Status = wire.Error.Status
		return SearchResponse{}, perr
	}
	resp := SearchResponse{Answer: wire.Answer}
	for _, hit := range wire.Results {
		resp.Results = append(resp.Results, SearchHit{
			Title:   hit.Title,
			URL:     hit.URL,
			Snippet: hit.Snippet,
		})
		if strings.TrimSpace(hit.Content) != "" {
			resp.InlineContent = append(resp.InlineContent, InlineContent{
				URL:     hit.URL,
				Title:   hit.Title,
				Content: hit.Content,
			})
		}
	}
	return resp, nil
}

func knownPluginErrorKind(kind ProviderErrorKind) bool {
	switch kind {
	case ProviderErrorConfig, ProviderErrorAuth, ProviderErrorQuota, ProviderErrorRateLimit,
		ProviderErrorTransient, ProviderErrorNetwork, ProviderErrorTimeout,
		ProviderErrorInvalidRequest, ProviderErrorInvalidResponse, ProviderErrorUnsupported,
		ProviderErrorCancelled, ProviderErrorUnknown:
		return true
	}
	return false
}

// classifyPluginCallError maps a bridge failure onto the provider error
// taxonomy. The per-call context is the timeout authority: when it has
// expired the plugin was simply too slow, whatever the runtime wrapped
// the interruption in.
func classifyPluginCallError(ctx context.Context, err error, secrets []string) *ProviderError {
	if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return newProviderError(ProviderErrorTimeout, "request timed out")
	}
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return newProviderError(ProviderErrorCancelled, "Aborted")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return newProviderError(ProviderErrorTimeout, "request timed out")
	}
	if errors.Is(err, context.Canceled) {
		return newProviderError(ProviderErrorCancelled, "Aborted")
	}
	return &ProviderError{
		Kind:    ProviderErrorUnknown,
		Message: redactSecrets(err.Error(), secrets...),
	}
}

// SetPluginProviders wires the dynamic plugin provider source after
// construction, for assembly orders where the plugin host does not exist
// yet when the Service is built.
func (s *Service) SetPluginProviders(fn func() []Provider) {
	if s == nil {
		return
	}
	s.pluginMu.Lock()
	s.pluginFn = fn
	s.pluginMu.Unlock()
}

// pluginProvidersFiltered evaluates the bridge source and drops every
// provider whose id collides with a built-in or an earlier plugin
// provider. Built-ins win because they are compiled into the gateway and
// a plugin must never shadow one by choosing the same id.
func (s *Service) pluginProvidersFiltered() []Provider {
	if s == nil {
		return nil
	}
	s.pluginMu.RLock()
	fn := s.pluginFn
	s.pluginMu.RUnlock()
	if fn == nil {
		return nil
	}
	raw := fn()
	seen := make(map[string]bool, len(providerRegistry)+len(raw))
	for id := range providerRegistry {
		seen[id] = true
	}
	out := make([]Provider, 0, len(raw))
	for _, p := range raw {
		id := p.Descriptor.ID
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, p)
	}
	return out
}

// searchProviderLookup merges built-in and plugin providers into one
// dispatch-time lookup with the same collision rule as the descriptor
// projection, so the panel list and the actual call set cannot disagree.
func (s *Service) searchProviderLookup() map[string]*Provider {
	lookup := make(map[string]*Provider, len(providerRegistry))
	for id, p := range providerRegistry {
		lookup[id] = p
	}
	plugins := s.pluginProvidersFiltered()
	for i := range plugins {
		lookup[plugins[i].Descriptor.ID] = &plugins[i]
	}
	return lookup
}
