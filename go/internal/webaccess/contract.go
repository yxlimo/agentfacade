package webaccess

// contract.go defines the provider-neutral surface: what a provider declares
// (descriptor, config fields, auth rules, capabilities), what it receives per
// call (ProviderCall), and what it returns (SearchResponse). Selection,
// aggregation, merging, limits and credential injection stay in the core, so a
// provider never decides itself whether or how it is called.

import (
	"context"
	"time"

	"log/slog"
)

// Capability names one search request knob a provider can honour. The
// vocabulary matches the admin contract, so a descriptor projects onto the
// panel without a translation table.
type Capability string

const (
	CapabilityAnswer        Capability = "answer"
	CapabilityInlineContent Capability = "inline_content"
	CapabilityRecency       Capability = "recency"
	CapabilityDomain        Capability = "domain"
	CapabilityCategory      Capability = "category"
	CapabilityObjective     Capability = "objective"
	CapabilityModel         Capability = "model"
)

// Capabilities is a declared capability set in descriptor order, so a
// projection stays stable across runs.
type Capabilities []Capability

// Has reports whether c is declared.
func (caps Capabilities) Has(c Capability) bool {
	for _, have := range caps {
		if have == c {
			return true
		}
	}
	return false
}

// ConfigFieldType is the value shape a ConfigField declares for the panel.
type ConfigFieldType string

const (
	ConfigFieldString  ConfigFieldType = "string"
	ConfigFieldNumber  ConfigFieldType = "number"
	ConfigFieldBoolean ConfigFieldType = "boolean"
)

// ConfigField describes one provider configuration value. Secret fields are
// write-only: the value never reaches a search function, it is injected into
// outbound requests through the declared AuthRule instead.
type ConfigField struct {
	Key         string
	Label       string
	Type        ConfigFieldType
	Secret      bool
	Fallback    string
	Description string
}

// AuthIn is where one credential is injected into an outbound request.
type AuthIn string

const (
	AuthHeader AuthIn = "header"
	AuthQuery  AuthIn = "query"
	AuthBody   AuthIn = "body"
)

// AuthRule binds one secret ConfigField to one outbound request location. A
// provider that needs an unusual signature (a nonce, a multi-step handshake)
// cannot express it here and belongs in a plugin instead.
type AuthRule struct {
	Field  string
	In     AuthIn
	Name   string
	Prefix string
	// Optional means a missing value skips injection instead of failing,
	// for providers that also run anonymously with a keyless protocol shape
	Optional bool
}

// ProviderDescriptor is everything the core and the config panel need to know
// about a provider without knowing what it is made of: Go code, an adapter
// reading a data description, or a plugin export downstream.
type ProviderDescriptor struct {
	ID           string
	Label        string
	Capabilities Capabilities
	Config       []ConfigField
	Auth         []AuthRule
}

// SearchRequest is the provider-neutral search input. Every provider receives
// the same normalized request; its descriptor capabilities say which fields it
// can honour, and the core applies domain filtering and truncation afterwards
// regardless.
type SearchRequest struct {
	Query          string
	NumResults     int
	IncludeContent bool
	RecencyFilter  string
	DomainFilter   []string
	Category       string
	Objective      string
	Model          string
}

// InlineContent is one page body a provider returned alongside a result.
type InlineContent struct {
	URL     string
	Title   string
	Content string
}

// SearchResponse is a provider's normalized output before core merging. A
// provider may return an answer, results, inline content, or any mix of them.
type SearchResponse struct {
	Answer        string
	Results       []SearchHit
	InlineContent []InlineContent
}

// SearchFunc is the single provider call contract. The core only looks up a
// SearchFunc by provider id; whether it runs Go code, a data description or a
// plugin export is invisible here.
type SearchFunc func(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error)

// Availability is a provider's runnability right now. Reason names the missing
// configuration key and never echoes a value, so a skip stays diagnosable.
type Availability struct {
	Available bool
	Reason    string
}

// AvailabilityCheck reports runnability for one provider call.
type AvailabilityCheck func(ctx context.Context, call ProviderCall) Availability

// Provider is one registry entry: what it declares, how it runs, and whether
// it can run at all right now.
type Provider struct {
	Descriptor ProviderDescriptor
	Search     SearchFunc
	Available  AvailabilityCheck
	// modelSearch marks a provider whose call is a model inference with a
	// built-in search tool. Those calls run on the model-search timeout
	// instead of the ordinary search timeout, because reasoning plus
	// searching routinely takes longer than a plain search request.
	modelSearch bool
}

// available reports runnability, treating a missing check as always available.
func (p *Provider) available(ctx context.Context, call ProviderCall) Availability {
	if p.Available == nil {
		return Availability{Available: true}
	}
	return p.Available(ctx, call)
}

// ProviderCall is the per-call handle a provider gets. Everything a provider
// may touch is reachable from here, so a provider never reads the process
// environment or builds its own HTTP client.
type ProviderCall struct {
	svc       *Service
	id        string
	auth      []AuthRule
	timeout   time.Duration
	labelText string
}

// Value reads a non-secret configuration value (env > DB > default applies in
// the Service layer).
func (c ProviderCall) Value(ctx context.Context, key string) (string, bool) {
	if c.svc == nil {
		return "", false
	}
	return c.svc.configLookup(ctx, key)
}

// BaseURL resolves a provider base URL: dedicated legacy keys first, then the
// generic WEB_TOOLS_<ID>_BASE_URL key, then the declared default.
func (c ProviderCall) BaseURL(ctx context.Context, def string) string {
	if c.svc == nil {
		return def
	}
	return c.svc.providerBaseURL(ctx, c.id, def)
}

// APIKey resolves a provider credential for legacy providers that still build
// their own request. New providers declare AuthRule instead and never see the
// value; the missing-key error names the config key only.
func (c ProviderCall) APIKey(ctx context.Context, id, label string) (string, error) {
	if c.svc == nil {
		return "", newProviderError(ProviderErrorConfig, label+" API key not found: set "+providerAPIKeyConfig(id))
	}
	return c.svc.requireKey(ctx, id, label)
}

// Now is the provider clock; tests inject a fixed one.
func (c ProviderCall) Now() time.Time {
	if c.svc == nil {
		return time.Now()
	}
	return c.svc.now()
}

// Logger is the shared logger. Providers log provider id, duration and status
// only: never a query, URL, header or credential.
func (c ProviderCall) Logger() *slog.Logger {
	if c.svc == nil {
		return slog.Default()
	}
	return c.svc.logger
}

// timeoutDuration is the per-call budget for one outbound provider request.
func (c ProviderCall) timeoutDuration() time.Duration {
	if c.timeout > 0 {
		return c.timeout
	}
	return 0
}

// label is the text a provider's failures and log records carry.
func (c ProviderCall) label() string {
	if c.labelText != "" {
		return c.labelText
	}
	if c.id != "" {
		return c.id
	}
	return "provider"
}

// Short aliases for the names the package has used internally since before the
// descriptor contract: inlineFromResults still returns []inlineContent, and the
// tests' synthetic providers speak the older call shape.
type providerSearchResponse = SearchResponse
type providerSearchOptions = SearchRequest
type inlineContent = InlineContent
