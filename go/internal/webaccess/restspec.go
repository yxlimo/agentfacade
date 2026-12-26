package webaccess

// restspec.go is the data-description adapter: one restSpec value declares how
// a provider maps the normalized SearchRequest onto an upstream REST/JSON call
// and how the response maps back onto SearchResponse. A provider that fits this
// shape needs no brand code, no dedicated Go file and no entry in a central
// switch.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// restSource names where one outbound parameter value comes from. Every source
// maps a SearchRequest field, so the description never carries a query itself.
type restSource string

const (
	restFromQuery restSource = "query"
	// restFromQueryConstrained embeds the domain filter into the query as
	// site:/NOT site: operators, which is how providers that only take a
	// free-text query honour a domain restriction
	restFromQueryConstrained restSource = "queryConstrained"
	restFromNumResults       restSource = "numResults"
	restFromIncludeContent   restSource = "includeContent"
	restFromRecencyFilter    restSource = "recencyFilter"
	// restFromRecencyDate renders the recency filter as an absolute RFC3339
	// timestamp, for APIs that ask for a published-date cut-off instead of a
	// relative window
	restFromRecencyDate  restSource = "recencyDate"
	restFromDomainFilter restSource = "domainFilter"
	restFromCategory     restSource = "category"
	restFromObjective    restSource = "objective"
	restFromModel        restSource = "model"
	restFromConstant     restSource = "constant"
)

// restDomainSide narrows a domain-filter mapping to the allow list or the deny
// list, because providers expose them as two separate parameters.
type restDomainSide string

const (
	// restDomainInclude maps only the allow list, restDomainExclude only the
	// deny list; leaving Domains empty maps both sides at once
	restDomainInclude restDomainSide = "include"
	restDomainExclude restDomainSide = "exclude"
)

// restParam is one declared outbound parameter. Value is the constant payload
// for restFromConstant and the fallback used when the mapped field is empty.
// OnlyWhen gates the parameter on another source, and OnlyWhenIn narrows that
// gate to a set of accepted values. Array wraps a scalar value in a JSON array,
// which providers that take a list of queries require. Name may be a dotted
// path for a JSON body parameter, with numeric segments addressing list items.
type restParam struct {
	Name       string
	Source     restSource
	Value      any
	Domains    restDomainSide
	OnlyWhen   restSource
	OnlyWhenIn []string
	Array      bool
}

// restResults declares the candidate JSON paths for the result array and for
// each field. Several candidates are allowed because one provider family wraps
// results differently (results, data.results, data.web, ...) and the first
// non-empty wins. Fallback lists are consulted only when List yields no items,
// for providers that name the same result set two ways. Extra lists are
// appended after List unconditionally, for providers that split results
// across two arrays that both contribute. SkipWhenTruthy drops list items
// whose declared field is set, which is how a provider flags non-result
// entries.
type restResults struct {
	List           []string
	Fallback       []string
	Extra          []string
	Title          []string
	URL            []string
	Snippet        []string
	Content        []string
	SkipWhenTruthy []string
}

// restFailure declares an error envelope that arrives with HTTP 200. Paths hold
// the status code or flag; Success lists the accepted values, and an empty list
// means the value must be truthy. Message names the human-readable reason.
// A missing path means the provider did not report a failure.
type restFailure struct {
	Paths   []string
	Success []string
	Message []string
}

// restSpec is a complete provider description for the REST/JSON adapter.
type restSpec struct {
	// BaseURL is the declared default endpoint; WEB_TOOLS_<ID>_BASE_URL wins.
	// Path is the suffix joined onto the configured base, and {model} inside
	// it is replaced by the request model or the declared default.
	BaseURL      string
	Method       string
	Path         string
	Header       map[string]string
	Query        []restParam
	Body         []restParam
	ModelDefault string
	Results      restResults
	Answer       []string
	Failure      []restFailure
	// EmptyResultsError, when set, turns a reply with no results into a
	// provider error carrying this text. A declared Answer softens it: an
	// answer with no results still succeeds, mirroring providers whose
	// answer is the payload and whose citations are only a fallback
	EmptyResultsError string
	// FilterDomainsBeforeTruncate applies the domain filter inside the
	// provider before the result count caps the list, so out-of-domain
	// hits cannot crowd out in-domain ones that arrived later
	FilterDomainsBeforeTruncate bool
}

// newRESTProvider turns one description into a registered provider. The auth
// rules come from the descriptor and are injected by the shared executor, so
// the search function never holds a credential.
func newRESTProvider(d ProviderDescriptor, spec restSpec) Provider {
	return Provider{
		Descriptor: d,
		Search: func(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
			return spec.search(ctx, call, req)
		},
	}
}

// search builds the upstream request from the description, injects the
// declared credentials, sends it through the shared executor and maps the
// response back.
func (spec restSpec) search(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	outbound := outboundRequest{
		Label:  label,
		Method: defaultRESTMethod(spec.Method),
		URL:    spec.endpoint(ctx, call, req),
		Header: map[string]string{},
	}
	if strings.TrimSpace(req.Query) != "" {
		outbound.redact = append(outbound.redact, req.Query)
	}
	for k, v := range spec.Header {
		outbound.Header[k] = v
	}
	now := call.Now()
	for _, param := range spec.Query {
		value, ok := resolveRESTParam(param, req, now)
		if !ok {
			continue
		}
		if outbound.Query == nil {
			outbound.Query = make(url.Values, len(spec.Query))
		}
		outbound.Query.Set(param.Name, renderRESTValue(value))
	}
	if len(spec.Body) > 0 {
		var body any = map[string]any{}
		for _, param := range spec.Body {
			value, ok := resolveRESTParam(param, req, now)
			if !ok {
				continue
			}
			if param.Array {
				value = restArrayValue(value)
			}
			body = setJSONPath(body, strings.Split(param.Name, "."), value)
		}
		typed, ok := body.(map[string]any)
		if !ok {
			return SearchResponse{}, newProviderError(ProviderErrorInvalidRequest, label+" request body is not a JSON object")
		}
		outbound.Body = typed
	}
	if err := call.applyAuth(ctx, &outbound); err != nil {
		return SearchResponse{}, err
	}
	raw, _, err := call.send(ctx, outbound)
	if err != nil {
		return SearchResponse{}, err
	}
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	if reason := spec.failure(root); reason != "" {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" API error: "+reason)
	}
	resp := spec.parse(root, req)
	if spec.EmptyResultsError != "" && len(resp.Results) == 0 && (len(spec.Answer) == 0 || resp.Answer == "") {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, spec.EmptyResultsError)
	}
	return resp, nil
}

// endpoint resolves the base URL and appends the declared path, substituting
// the model when the path names it.
func (spec restSpec) endpoint(ctx context.Context, call ProviderCall, req SearchRequest) string {
	base := call.BaseURL(ctx, spec.BaseURL)
	path := spec.Path
	if strings.Contains(path, "{model}") {
		model := strings.TrimSpace(req.Model)
		if model == "" {
			model = spec.ModelDefault
		}
		path = strings.ReplaceAll(path, "{model}", model)
	}
	if path == "" {
		return base
	}
	if strings.HasSuffix(strings.TrimRight(base, "/"), path) {
		return base
	}
	return joinURLPath(base, path)
}

// resolveRESTParam maps one declared parameter onto a value from the request.
func resolveRESTParam(param restParam, req SearchRequest, now time.Time) (any, bool) {
	if param.OnlyWhen != "" {
		gate, ok := restGate(param, req)
		if !ok || !gate {
			return nil, false
		}
	}
	switch param.Source {
	case restFromQuery:
		return restOrFallback(req.Query, param)
	case restFromQueryConstrained:
		constrained := domainConstrainedQuery(req.Query, req.DomainFilter, param.Domains)
		if strings.TrimSpace(constrained) == "" {
			return param.Value, param.Value != nil
		}
		return constrained, true
	case restFromNumResults:
		if req.NumResults > 0 {
			return req.NumResults, true
		}
		return param.Value, param.Value != nil
	case restFromIncludeContent:
		return req.IncludeContent, true
	case restFromRecencyFilter:
		return restOrFallback(req.RecencyFilter, param)
	case restFromRecencyDate:
		days := recencyDays(req.RecencyFilter)
		if days <= 0 {
			return param.Value, param.Value != nil
		}
		return now.Add(-time.Duration(days) * 24 * time.Hour).UTC().Format(time.RFC3339), true
	case restFromDomainFilter:
		include, exclude := domainFilterLists(req.DomainFilter)
		picked := append(append([]string(nil), include...), exclude...)
		switch param.Domains {
		case restDomainInclude:
			picked = include
		case restDomainExclude:
			picked = exclude
		}
		if len(picked) == 0 {
			return param.Value, param.Value != nil
		}
		return picked, true
	case restFromCategory:
		return restOrFallback(req.Category, param)
	case restFromObjective:
		// An objective is the caller's statement of what the search is for;
		// with none given the query itself is the only sane objective
		if objective := strings.TrimSpace(req.Objective); objective != "" {
			return objective, true
		}
		return restOrFallback(req.Query, param)
	case restFromModel:
		return restOrFallback(req.Model, param)
	case restFromConstant:
		return param.Value, param.Value != nil
	}
	return nil, false
}

// domainConstrainedQuery embeds the domain filter into a free-text query. An
// unset side keeps both allow and deny operators in one parameter.
func domainConstrainedQuery(query string, raw []string, side restDomainSide) string {
	include, exclude := domainFilterLists(raw)
	switch side {
	case restDomainInclude:
		return buildDomainConstrainedQuery(query, include, "-")
	case restDomainExclude:
		// Marking the deny list keeps one operator renderer in charge of the
		// site:/NOT site: spelling
		blocked := make([]string, 0, len(exclude))
		for _, domain := range exclude {
			blocked = append(blocked, "-"+domain)
		}
		return buildDomainConstrainedQuery(query, blocked, "-")
	default:
		return buildDomainConstrainedQuery(query, raw, "-")
	}
}

func restOrFallback(value string, param restParam) (any, bool) {
	if strings.TrimSpace(value) != "" {
		return value, true
	}
	return param.Value, param.Value != nil
}

// restGate reports whether a parameter's OnlyWhen condition holds. A boolean
// gate is used as-is; a text gate holds while its source is set, or while it
// carries one of the declared accepted values.
func restGate(param restParam, req SearchRequest) (bool, bool) {
	if param.OnlyWhen == restFromIncludeContent {
		return req.IncludeContent, true
	}
	text, ok := restTextSource(param.OnlyWhen, req)
	if !ok {
		return false, false
	}
	if len(param.OnlyWhenIn) > 0 {
		for _, accepted := range param.OnlyWhenIn {
			if strings.EqualFold(strings.TrimSpace(text), accepted) {
				return true, true
			}
		}
		return false, true
	}
	return strings.TrimSpace(text) != "", true
}

// restTextSource reads the text sources a parameter can be gated on.
func restTextSource(source restSource, req SearchRequest) (string, bool) {
	switch source {
	case restFromQuery:
		return req.Query, true
	case restFromCategory:
		return req.Category, true
	case restFromRecencyFilter:
		return req.RecencyFilter, true
	case restFromObjective:
		return req.Objective, true
	case restFromModel:
		return req.Model, true
	}
	return "", false
}

// restArrayValue wraps a scalar in a JSON array so a provider that takes a
// query list receives one; an existing list is left alone.
func restArrayValue(value any) any {
	switch value.(type) {
	case []any, []string:
		return value
	}
	return []any{value}
}

// setJSONPath writes one value at a dotted body path, creating the containers
// the path names. Numeric segments address list items, so a description can
// express the nested request bodies chat-style APIs require.
func setJSONPath(container any, segments []string, value any) any {
	if len(segments) == 0 {
		return value
	}
	head := segments[0]
	rest := segments[1:]
	if index, isIndex := jsonPathIndex(head); isIndex {
		list, _ := container.([]any)
		for len(list) <= index {
			list = append(list, nil)
		}
		list[index] = setJSONPath(list[index], rest, value)
		return list
	}
	object, _ := container.(map[string]any)
	if object == nil {
		object = map[string]any{}
	}
	object[head] = setJSONPath(object[head], rest, value)
	return object
}

// jsonPathIndex reports whether a path segment addresses a list item.
func jsonPathIndex(segment string) (int, bool) {
	index, err := strconv.Atoi(segment)
	if err != nil || index < 0 {
		return 0, false
	}
	return index, true
}

// renderRESTValue renders a resolved parameter for a query string; JSON bodies
// keep their native types.
func renderRESTValue(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case bool:
		return strconv.FormatBool(typed)
	case int:
		return strconv.Itoa(typed)
	case []string:
		return strings.Join(typed, ",")
	case []any:
		parts := make([]string, 0, len(typed))
		for _, entry := range typed {
			parts = append(parts, renderRESTValue(entry))
		}
		return strings.Join(parts, ",")
	default:
		return ""
	}
}

// failure reports the upstream error reason carried inside a successful HTTP
// response, or the empty string when the body declares no failure.
func (spec restSpec) failure(root any) string {
	for _, declared := range spec.Failure {
		value, found := firstJSONValue(root, declared.Paths)
		if !found {
			continue
		}
		if len(declared.Success) > 0 {
			if containsJSONValue(declared.Success, flattenJSONText(value)) {
				continue
			}
		} else if jsonTruthy(value) {
			continue
		}
		if reason := strings.TrimSpace(firstStringAt(root, declared.Message)); reason != "" {
			return reason
		}
		return "upstream reported a failure"
	}
	return ""
}

// parse maps a decoded JSON body onto the normalized response using the
// declared paths. Only the results that survive deduplication and truncation
// contribute inline content, so a provider never decides how much body text a
// caller sees.
func (spec restSpec) parse(root any, req SearchRequest) SearchResponse {
	resp := SearchResponse{}
	if answer := firstStringAt(root, spec.Answer); answer != "" {
		resp.Answer = answer
	}
	items := firstListAt(root, spec.Results.List)
	if len(items) == 0 {
		items = firstListAt(root, spec.Results.Fallback)
	}
	for _, extra := range spec.Results.Extra {
		items = append(items, firstListAt(root, []string{extra})...)
	}
	if len(items) == 0 {
		return resp
	}
	hits := make([]SearchHit, 0, len(items))
	contents := make([][2]string, 0, len(items))
	for _, item := range items {
		if truthyJSONAt(item, spec.Results.SkipWhenTruthy) {
			continue
		}
		url := strings.TrimSpace(firstStringAt(item, spec.Results.URL))
		if url == "" {
			// A citation list carries bare URLs, so the item itself is the URL
			if text, ok := item.(string); ok {
				url = strings.TrimSpace(text)
			}
		}
		if url == "" {
			continue
		}
		snippet := firstStringAt(item, spec.Results.Snippet)
		content := firstStringAt(item, spec.Results.Content)
		if strings.TrimSpace(snippet) == "" {
			snippet = content
		}
		// A spec whose snippet path falls back to a full-text field must
		// not swallow the whole page into the structured results, so
		// every REST snippet converges on the same collapsed bound
		hits = append(hits, SearchHit{
			Title:   titleOrURL(firstStringAt(item, spec.Results.Title), url),
			URL:     url,
			Snippet: boundedSnippet(snippet, 500),
		})
		contents = append(contents, [2]string{url, strings.TrimSpace(content)})
	}
	if spec.FilterDomainsBeforeTruncate {
		filters := parseDomainFilter(req.DomainFilter)
		if filters.active() {
			kept := make([]SearchHit, 0, len(hits))
			keptContents := make([][2]string, 0, len(contents))
			for i, hit := range hits {
				if filters.matchesURL(hit.URL) {
					kept = append(kept, hit)
					if i < len(contents) {
						keptContents = append(keptContents, contents[i])
					}
				}
			}
			hits = kept
			contents = keptContents
		}
	}
	resp.Results = normalizeDisplayHits(hits, req.NumResults)
	if req.IncludeContent {
		resp.InlineContent = inlineFromResults(resp.Results, contents)
	}
	return resp
}

// firstJSONValue walks the candidate paths and returns the first value that is
// present, which is how a declared failure envelope is detected.
func firstJSONValue(root any, paths []string) (any, bool) {
	for _, path := range paths {
		if value, ok := lookupJSONPath(root, path); ok {
			return value, true
		}
	}
	return nil, false
}

// containsJSONValue reports whether the rendered value is one of the accepted
// status literals.
func containsJSONValue(accepted []string, text string) bool {
	for _, want := range accepted {
		if strings.EqualFold(strings.TrimSpace(want), strings.TrimSpace(text)) {
			return true
		}
	}
	return false
}

// jsonTruthy reports whether a JSON scalar counts as a positive status.
func jsonTruthy(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case float64:
		return typed != 0
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "", "false", "0", "no", "off":
			return false
		}
		return true
	case []any:
		return len(typed) > 0
	case map[string]any:
		return len(typed) > 0
	}
	return false
}

// truthyJSONAt reports whether any declared path on one result item is set.
func truthyJSONAt(item any, paths []string) bool {
	for _, path := range paths {
		value, ok := lookupJSONPath(item, path)
		if !ok {
			continue
		}
		if jsonTruthy(value) {
			return true
		}
	}
	return false
}

// firstListAt walks the candidate paths and returns the first JSON array.
func firstListAt(root any, paths []string) []any {
	for _, path := range paths {
		value, ok := lookupJSONPath(root, path)
		if !ok {
			continue
		}
		if list, ok := value.([]any); ok && len(list) > 0 {
			return list
		}
	}
	return nil
}

// firstStringAt walks the candidate paths and returns the first usable text.
// An array of strings joins its non-empty entries, which covers providers that
// return highlights as a list.
func firstStringAt(root any, paths []string) string {
	for _, path := range paths {
		value, ok := lookupJSONPath(root, path)
		if !ok {
			continue
		}
		if text := flattenJSONText(value); strings.TrimSpace(text) != "" {
			return text
		}
	}
	return ""
}

// flattenJSONText renders the scalar JSON shapes a result field can take.
func flattenJSONText(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case bool:
		return strconv.FormatBool(typed)
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	case []any:
		parts := make([]string, 0, len(typed))
		for _, entry := range typed {
			if text := flattenJSONText(entry); strings.TrimSpace(text) != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, "\n")
	default:
		return ""
	}
}

// lookupJSONPath walks a dotted path; a numeric segment indexes an array so a
// description can address the first candidate of a fixed-shape response.
func lookupJSONPath(root any, path string) (any, bool) {
	if path == "" {
		return root, true
	}
	current := root
	for _, segment := range strings.Split(path, ".") {
		switch typed := current.(type) {
		case map[string]any:
			next, ok := typed[segment]
			if !ok {
				return nil, false
			}
			current = next
		case []any:
			index, err := strconv.Atoi(segment)
			if err != nil || index < 0 || index >= len(typed) {
				return nil, false
			}
			current = typed[index]
		default:
			return nil, false
		}
	}
	return current, true
}

// defaultRESTMethod keeps every description without an explicit method on POST,
// which is what all current search providers use.
func defaultRESTMethod(method string) string {
	if strings.TrimSpace(method) == "" {
		return http.MethodPost
	}
	return method
}
