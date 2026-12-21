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
)

// restSource names where one outbound parameter value comes from. Every source
// maps a SearchRequest field, so the description never carries a query itself.
type restSource string

const (
	restFromQuery          restSource = "query"
	restFromNumResults     restSource = "numResults"
	restFromIncludeContent restSource = "includeContent"
	restFromRecencyFilter  restSource = "recencyFilter"
	restFromDomainFilter   restSource = "domainFilter"
	restFromCategory       restSource = "category"
	restFromObjective      restSource = "objective"
	restFromModel          restSource = "model"
	restFromConstant       restSource = "constant"
)

// restDomainSide narrows a domain-filter mapping to the allow list or the deny
// list, because providers expose them as two separate parameters.
type restDomainSide string

const (
	restDomainInclude restDomainSide = "include"
	restDomainExclude restDomainSide = "exclude"
)

// restParam is one declared outbound parameter. Value is the constant payload
// for restFromConstant and the fallback used when the mapped field is empty.
// OnlyWhen emits the parameter only when that boolean source is true, which
// covers providers whose extra flags are conditional.
type restParam struct {
	Name     string
	Source   restSource
	Value    any
	Domains  restDomainSide
	OnlyWhen restSource
}

// restResults declares the candidate JSON paths for the result array and for
// each field. Several candidates are allowed because one provider family wraps
// results differently (results, data.results, data.web, ...) and the first
// non-empty wins.
type restResults struct {
	List    []string
	Title   []string
	URL     []string
	Snippet []string
	Content []string
}

// restSpec is a complete provider description for the REST/JSON adapter.
type restSpec struct {
	// BaseURL is the declared default endpoint; WEB_TOOLS_<ID>_BASE_URL wins.
	BaseURL      string
	Method       string
	Path         string
	Header       map[string]string
	Query        []restParam
	Body         []restParam
	ModelDefault string
	Results      restResults
	Answer       []string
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
	for _, param := range spec.Query {
		value, ok := resolveRESTParam(param, req)
		if !ok {
			continue
		}
		if outbound.Query == nil {
			outbound.Query = make(url.Values, len(spec.Query))
		}
		outbound.Query.Set(param.Name, renderRESTValue(value))
	}
	if len(spec.Body) > 0 {
		outbound.Body = map[string]any{}
		for _, param := range spec.Body {
			value, ok := resolveRESTParam(param, req)
			if !ok {
				continue
			}
			outbound.Body[param.Name] = value
		}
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
	return spec.parse(root, req), nil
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
func resolveRESTParam(param restParam, req SearchRequest) (any, bool) {
	if param.OnlyWhen != "" {
		flag, ok := boolRESTSource(param.OnlyWhen, req)
		if !ok || !flag {
			return nil, false
		}
	}
	switch param.Source {
	case restFromQuery:
		return restOrFallback(req.Query, param)
	case restFromNumResults:
		if req.NumResults > 0 {
			return req.NumResults, true
		}
		return param.Value, param.Value != nil
	case restFromIncludeContent:
		return req.IncludeContent, true
	case restFromRecencyFilter:
		return restOrFallback(req.RecencyFilter, param)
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
		return restOrFallback(req.Objective, param)
	case restFromModel:
		return restOrFallback(req.Model, param)
	case restFromConstant:
		return param.Value, param.Value != nil
	}
	return nil, false
}

func restOrFallback(value string, param restParam) (any, bool) {
	if strings.TrimSpace(value) != "" {
		return value, true
	}
	return param.Value, param.Value != nil
}

// boolRESTSource reads the boolean request flags a parameter can be gated on.
func boolRESTSource(source restSource, req SearchRequest) (bool, bool) {
	switch source {
	case restFromIncludeContent:
		return req.IncludeContent, true
	}
	return false, false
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
	default:
		return ""
	}
}

// parse maps a decoded JSON body onto the normalized response using the
// declared paths.
func (spec restSpec) parse(root any, req SearchRequest) SearchResponse {
	resp := SearchResponse{}
	if answer := firstStringAt(root, spec.Answer); answer != "" {
		resp.Answer = answer
	}
	items := firstListAt(root, spec.Results.List)
	if items == nil {
		return resp
	}
	for _, item := range items {
		url := strings.TrimSpace(firstStringAt(item, spec.Results.URL))
		if url == "" {
			continue
		}
		snippet := firstStringAt(item, spec.Results.Snippet)
		content := firstStringAt(item, spec.Results.Content)
		if strings.TrimSpace(snippet) == "" {
			snippet = content
		}
		resp.Results = append(resp.Results, SearchHit{
			Title:   titleOrURL(firstStringAt(item, spec.Results.Title), url),
			URL:     url,
			Snippet: strings.TrimSpace(snippet),
		})
		if req.IncludeContent {
			body := strings.TrimSpace(content)
			if body != "" {
				resp.InlineContent = append(resp.InlineContent, InlineContent{
					URL:     url,
					Title:   titleOrURL(firstStringAt(item, spec.Results.Title), url),
					Content: body,
				})
			}
		}
	}
	return resp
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
