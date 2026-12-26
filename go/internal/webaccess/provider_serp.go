package webaccess

// provider_serp.go is the SERP proxy catalog expressed as data: every entry
// is one restSpec declaration plus the descriptor the seed table builds.
// There is no per-brand Go function and no central switch, because a SERP
// proxy is a plain query-in, results-out call whose only differences are
// the credential placement, the query parameter name and the result paths.

const (
	serperEndpoint    = "https://google.serper.dev/search"
	serpapiEndpoint   = "https://serpapi.com/search.json"
	searchapiEndpoint = "https://www.searchapi.io/api/v1/search"
)

// serpResults builds the result mapping SERP proxies share: a result list
// under a provider-specific path, with the address spelled link or url and
// the summary spelled snippet or description.
func serpResults(lists ...string) restResults {
	return restResults{
		List:    lists,
		Title:   []string{"title", "name"},
		URL:     []string{"link", "url"},
		Snippet: []string{"snippet", "description", "content"},
		Content: []string{"content"},
	}
}

func init() {
	serpSpecs := []struct {
		id   string
		spec restSpec
	}{
		{"serper", restSpec{
			BaseURL: serperEndpoint,
			Path:    "/search",
			Body: []restParam{
				{Name: "q", Source: restFromQuery},
				{Name: "num", Source: restFromNumResults, Value: 5},
			},
			Results: serpResults("organic"),
		}},
		{"serpapi", restSpec{
			BaseURL: serpapiEndpoint,
			Method:  "GET",
			Path:    "/search.json",
			Query: []restParam{
				{Name: "engine", Source: restFromConstant, Value: "google"},
				{Name: "q", Source: restFromQuery},
				{Name: "num", Source: restFromNumResults, Value: 5},
			},
			Results: serpResults("organic_results"),
		}},
		{"searchapi", restSpec{
			BaseURL: searchapiEndpoint,
			Method:  "GET",
			Path:    "/api/v1/search",
			Query: []restParam{
				{Name: "engine", Source: restFromConstant, Value: "google"},
				{Name: "q", Source: restFromQuery},
				{Name: "num", Source: restFromNumResults, Value: 5},
			},
			Results: serpResults("organic_results"),
		}},
	}
	for _, entry := range serpSpecs {
		registerDataProvider(builtinSearchDescriptor(entry.id), entry.spec, keyRequiredAvailability(entry.id))
	}
}
