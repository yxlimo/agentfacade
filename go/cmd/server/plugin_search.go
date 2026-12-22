package main

// plugin_search.go bridges active pluginrt webSearch exports into the
// webaccess provider directory. The bridge translates only identity and
// transport: descriptor projection, result normalization, error
// classification and scrubbing live in webaccess, so a JS plugin and a
// built-in provider are indistinguishable to the dispatch.

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/webaccess"
)

// pluginSearchBridge executes webSearch.search calls on the plugin host
// and enumerates the active providers the directory should see.
type pluginSearchBridge struct {
	host *pluginrt.Host
	log  *slog.Logger
}

func newPluginSearchBridge(host *pluginrt.Host, log *slog.Logger) *pluginSearchBridge {
	if log == nil {
		log = slog.Default()
	}
	return &pluginSearchBridge{host: host, log: log}
}

// Providers lists every active webSearch plugin as a dispatchable
// provider. A provider id that collides with a built-in or with an
// earlier plugin is skipped with the reason logged: registering it would
// silently shadow the winner or make the configured id ambiguous.
func (b *pluginSearchBridge) Providers() []webaccess.Provider {
	if b == nil || b.host == nil {
		return nil
	}
	seen := map[string]bool{}
	for _, d := range webaccess.SearchProviderDescriptors() {
		seen[d.ID] = true
	}
	var out []webaccess.Provider
	for _, wp := range b.host.ActiveWebSearchPlugins() {
		if seen[wp.ProviderID] {
			b.log.Warn("plugin web-search provider skipped: id conflicts with an existing provider",
				"plugin", wp.PluginID, "provider", wp.ProviderID)
			continue
		}
		seen[wp.ProviderID] = true
		desc := webaccess.DescriptorFromWebSearchPlugin(wp)
		out = append(out, webaccess.NewPluginProvider(desc, wp.PluginID, b))
	}
	return out
}

// QuarantineConflicts disables every active webSearch plugin whose
// provider id collides with a built-in or an earlier plugin, at startup
// assembly. The losing plugin leaves the directory entirely instead of
// being skipped on every dispatch, and the WARN names both ids so the
// operator can find the collision without enabling anything.
func (b *pluginSearchBridge) QuarantineConflicts(ctx context.Context) []string {
	if b == nil || b.host == nil {
		return nil
	}
	seen := map[string]bool{}
	for _, d := range webaccess.SearchProviderDescriptors() {
		seen[d.ID] = true
	}
	var disabled []string
	for _, wp := range b.host.ActiveWebSearchPlugins() {
		if !seen[wp.ProviderID] {
			seen[wp.ProviderID] = true
			continue
		}
		b.log.Warn("plugin web-search provider quarantined: provider id conflicts with an existing provider",
			"plugin", wp.PluginID, "provider", wp.ProviderID)
		if err := b.host.SetPluginEnabled(ctx, wp.PluginID, false); err != nil {
			b.log.Warn("plugin web-search provider quarantine failed",
				"plugin", wp.PluginID, "provider", wp.ProviderID, "error", err.Error())
			continue
		}
		disabled = append(disabled, wp.PluginID)
	}
	return disabled
}

// pluginSearchArg is the documented search context shape. Field order
// follows the contract; domainFilter is always a JSON array because
// plugins branch on null versus empty.
type pluginSearchArg struct {
	Query          string   `json:"query"`
	NumResults     int      `json:"numResults"`
	IncludeContent bool     `json:"includeContent"`
	RecencyFilter  string   `json:"recencyFilter"`
	DomainFilter   []string `json:"domainFilter"`
	Category       string   `json:"category"`
	Objective      string   `json:"objective"`
	Model          string   `json:"model"`
}

// CallWebSearch implements webaccess.PluginCaller. The first positional
// argument is the bound host object (HostArg), matching the documented
// webSearch.search(host, ctx) contract; legacy hooks keep the null host
// placeholder and resolve __bindHost/global host themselves.
func (b *pluginSearchBridge) CallWebSearch(ctx context.Context, pluginID string, req webaccess.SearchRequest, timeout time.Duration) (json.RawMessage, error) {
	domainFilter := req.DomainFilter
	if domainFilter == nil {
		domainFilter = []string{}
	}
	arg := pluginSearchArg{
		Query:          req.Query,
		NumResults:     req.NumResults,
		IncludeContent: req.IncludeContent,
		RecencyFilter:  req.RecencyFilter,
		DomainFilter:   domainFilter,
		Category:       req.Category,
		Objective:      req.Objective,
		Model:          req.Model,
	}
	return b.host.CallMultiWithTimeout(ctx, pluginID, "", "webSearch.search", timeout, pluginrt.HostArg{}, arg)
}
