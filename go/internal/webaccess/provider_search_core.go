package webaccess

// provider_search_core.go holds the data descriptions of the search providers
// that are fully expressible as a REST/JSON call. Nothing here branches on a
// provider id: a declaration plus the shared adapter is the whole provider, so
// a new source of the same shape needs no Go code.

const (
	tavilyEndpoint   = "https://api.tavily.com/search"
	exaEndpoint      = "https://api.exa.ai/search"
	braveEndpoint    = "https://api.search.brave.com/res/v1/web/search"
	parallelEndpoint = "https://api.parallel.ai/v1beta/search"
	tinyfishEndpoint = "https://api.search.tinyfish.ai"
)

// registerDataProvider registers one description together with its runnability
// check. Availability stays separate from the declaration because it reads
// configuration the descriptor only names.
func registerDataProvider(d ProviderDescriptor, spec restSpec, available AvailabilityCheck) {
	provider := newRESTProvider(d, spec)
	provider.Available = available
	registerProvider(provider)
}

func init() {
	// Tavily takes the credential in the body, so the descriptor's body auth
	// rule injects it and the declaration carries no key parameter
	registerDataProvider(builtinSearchDescriptor("tavily"), restSpec{
		BaseURL: tavilyEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "max_results", Source: restFromNumResults, Value: 5},
			{Name: "search_depth", Source: restFromConstant, Value: "basic"},
			{Name: "search_depth", Source: restFromConstant, Value: "advanced", OnlyWhen: restFromIncludeContent},
			{Name: "include_answer", Source: restFromConstant, Value: true},
			{Name: "include_raw_content", Source: restFromConstant, Value: true, OnlyWhen: restFromIncludeContent},
			{Name: "time_range", Source: restFromRecencyFilter},
			{Name: "topic", Source: restFromConstant, Value: "news", OnlyWhen: restFromCategory, OnlyWhenIn: []string{"news"}},
			{Name: "include_domains", Source: restFromDomainFilter, Domains: restDomainInclude},
			{Name: "exclude_domains", Source: restFromDomainFilter, Domains: restDomainExclude},
		},
		Results: restResults{
			List:    []string{"results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"content"},
			Content: []string{"raw_content", "content"},
		},
		Answer: []string{"answer"},
	}, keyRequiredAvailability("tavily"))

	registerDataProvider(builtinSearchDescriptor("exa"), restSpec{
		BaseURL: exaEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "numResults", Source: restFromNumResults, Value: 5},
			{Name: "category", Source: restFromCategory},
			{Name: "startPublishedDate", Source: restFromRecencyDate},
			{Name: "includeDomains", Source: restFromDomainFilter, Domains: restDomainInclude},
			{Name: "excludeDomains", Source: restFromDomainFilter, Domains: restDomainExclude},
			{Name: "contents", Source: restFromConstant, Value: map[string]any{"text": map[string]any{"maxCharacters": 2000}}, OnlyWhen: restFromIncludeContent},
		},
		Results: restResults{
			List:    []string{"results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"highlights.0", "text", "summary"},
			Content: []string{"text", "summary", "highlights"},
		},
	}, keyRequiredAvailability("exa"))

	registerDataProvider(builtinSearchDescriptor("brave"), restSpec{
		BaseURL: braveEndpoint,
		Method:  "GET",
		Path:    "/res/v1/web/search",
		Query: []restParam{
			{Name: "q", Source: restFromQueryConstrained},
			{Name: "count", Source: restFromNumResults, Value: 5},
			{Name: "freshness", Source: restFromRecencyFilter},
		},
		Results: restResults{
			// Grounding hits arrive in their own array and follow the web ones
			List:    []string{"web.results"},
			Extra:   []string{"grounding.generic"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"description", "snippet", "extra_snippets"},
		},
		EmptyResultsError: "Brave returned no results",
	}, keyRequiredAvailability("brave"))

	registerDataProvider(builtinSearchDescriptor("parallel"), restSpec{
		BaseURL: parallelEndpoint,
		Path:    "/search",
		Body: []restParam{
			{Name: "objective", Source: restFromObjective},
			{Name: "search_queries", Source: restFromQuery, Array: true},
			{Name: "processor", Source: restFromConstant, Value: "base"},
			{Name: "max_results", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:     []string{"results"},
			Fallback: []string{"search_results"},
			Title:    []string{"title"},
			URL:      []string{"url"},
			Snippet:  []string{"excerpt", "excerpts"},
			Content:  []string{"excerpt", "excerpts"},
		},
	}, keyRequiredAvailability("parallel"))

	registerDataProvider(builtinSearchDescriptor("tinyfish"), restSpec{
		BaseURL: tinyfishEndpoint,
		Body: []restParam{
			{Name: "query", Source: restFromQuery},
			{Name: "num_results", Source: restFromNumResults, Value: 5},
		},
		Results: restResults{
			List:    []string{"results", "data.results"},
			Title:   []string{"title"},
			URL:     []string{"url"},
			Snippet: []string{"snippet", "description", "content"},
			Content: []string{"content"},
		},
	}, keyRequiredAvailability("tinyfish"))
}
