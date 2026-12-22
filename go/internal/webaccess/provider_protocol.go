package webaccess

// provider_protocol.go holds the model-inside search protocols: a call is a
// model inference with a built-in search tool, so the answer is generated
// text and the sources are citations, not a result list. One adapter family
// serves every provider that speaks the same protocol; a provider only
// declares which protocol it speaks, where it lives and which model it
// defaults to.

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
)

const (
	openaiResponses      = "https://api.openai.com/v1/responses"
	xaiResponses         = "https://api.x.ai/v1/responses"
	geminiEndpoint       = "https://generativelanguage.googleapis.com/v1beta/models"
	mistralConversations = "https://api.mistral.ai/v1/conversations"
	defaultOpenAIModel   = "gpt-4o-mini"
	defaultGeminiModel   = "gemini-2.0-flash"
	defaultMistralModel  = "mistral-medium-latest"
)

// ModelSearchProtocol names one model-inside search protocol family.
type ModelSearchProtocol string

const (
	// ModelSearchOpenAIResponses is the Responses API with a web_search
	// tool, spoken by OpenAI and xAI alike.
	ModelSearchOpenAIResponses ModelSearchProtocol = "openai_responses"
	// ModelSearchGeminiGrounding is generateContent with the google_search
	// grounding tool.
	ModelSearchGeminiGrounding ModelSearchProtocol = "gemini_grounding"
	// ModelSearchMistralConversations is the Conversations API with a
	// web_search tool.
	ModelSearchMistralConversations ModelSearchProtocol = "mistral_conversations"
)

// ModelSearchAdapter runs one model-inside search protocol. The descriptor
// carries what the panel and the credential injector need; the adapter only
// carries the protocol shape and the fallback model.
type ModelSearchAdapter struct {
	Protocol        ModelSearchProtocol
	DefaultModel    string
	DefaultEndpoint string
}

// defaultString returns value when set, otherwise fallback. Model-search
// adapters keep their protocol default endpoint here so a provider without a
// configured base URL never inherits another provider's host.
func defaultString(value, fallback string) string {
	if strings.TrimSpace(value) != "" {
		return value
	}
	return fallback
}

func init() {
	registerProvider(ModelSearchAdapter{Protocol: ModelSearchOpenAIResponses, DefaultModel: defaultOpenAIModel, DefaultEndpoint: openaiResponses}.provider(builtinSearchDescriptor("openai")))
	registerProvider(ModelSearchAdapter{Protocol: ModelSearchGeminiGrounding, DefaultModel: defaultGeminiModel, DefaultEndpoint: geminiEndpoint}.provider(builtinSearchDescriptor("gemini")))
	registerProvider(ModelSearchAdapter{Protocol: ModelSearchOpenAIResponses, DefaultModel: "grok-3-mini", DefaultEndpoint: xaiResponses}.provider(builtinSearchDescriptor("xai")))
	registerProvider(ModelSearchAdapter{Protocol: ModelSearchMistralConversations, DefaultModel: defaultMistralModel, DefaultEndpoint: mistralConversations}.provider(builtinSearchDescriptor("mistral")))
}

// provider turns the adapter into a registered provider. The model-search
// marker is what routes the call onto the independent model-search timeout.
func (a ModelSearchAdapter) provider(d ProviderDescriptor) Provider {
	return Provider{
		Descriptor:  d,
		Available:   keyRequiredAvailability(d.ID),
		Search:      a.search,
		modelSearch: true,
	}
}

// search dispatches on the protocol family, never on a provider brand.
func (a ModelSearchAdapter) search(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	switch a.Protocol {
	case ModelSearchGeminiGrounding:
		return a.searchGeminiGrounding(ctx, call, req)
	case ModelSearchMistralConversations:
		return a.searchMistralConversations(ctx, call, req)
	default:
		return a.searchOpenAIResponses(ctx, call, req)
	}
}

// resolveModel picks the model for one call: the caller's model wins, then
// the provider MODEL configuration, then the adapter default.
func (a ModelSearchAdapter) resolveModel(ctx context.Context, call ProviderCall, req SearchRequest) string {
	if model := strings.TrimSpace(req.Model); model != "" {
		return model
	}
	if call.id != "" {
		if model, ok := call.Value(ctx, providerModelConfigKey(call.id)); ok && strings.TrimSpace(model) != "" {
			return strings.TrimSpace(model)
		}
	}
	return a.DefaultModel
}

// finishModelSearch applies the shared success rule for model-inside
// search: an answer with no citations is still a success because the
// generated answer is the payload, while an empty reply is a failure.
func finishModelSearch(label string, resp SearchResponse) (SearchResponse, error) {
	if strings.TrimSpace(resp.Answer) == "" && len(resp.Results) == 0 {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" returned no answer or citations")
	}
	return resp, nil
}

// searchOpenAIResponses speaks the Responses web_search tool: the model
// answers, url_citation annotations carry the sources, web_search_call
// actions repeat them as the search record, and some compatible endpoints
// also return a flat citations list. Every shape feeds the same hit list
// and the shared normalizer deduplicates by URL.
func (a ModelSearchAdapter) searchOpenAIResponses(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	model := a.resolveModel(ctx, call, req)
	endpoint := call.BaseURL(ctx, defaultString(a.DefaultEndpoint, openaiResponses))
	if !strings.HasSuffix(strings.TrimRight(endpoint, "/"), "/responses") {
		endpoint = joinURLPath(endpoint, "/responses")
	}
	body := map[string]any{
		"model":   model,
		"input":   domainConstrainedQuery(req.Query, req.DomainFilter, ""),
		"tools":   []any{map[string]any{"type": "web_search"}},
		"include": []any{"web_search_call.action.sources"},
	}
	raw, err := call.sendProtocol(ctx, label, endpoint, body, req.Query)
	if err != nil {
		return SearchResponse{}, err
	}
	var decoded struct {
		OutputText string   `json:"output_text"`
		Citations  []string `json:"citations"`
		Output     []struct {
			Type   string `json:"type"`
			Action *struct {
				Sources []struct {
					Type  string `json:"type"`
					URL   string `json:"url"`
					Title string `json:"title"`
				} `json:"sources"`
			} `json:"action"`
			Content []struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				Annotations []struct {
					Type  string `json:"type"`
					URL   string `json:"url"`
					Title string `json:"title"`
				} `json:"annotations"`
			} `json:"content"`
		} `json:"output"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := decodeJSONBody(label, raw, &decoded); err != nil {
		return SearchResponse{}, err
	}
	if decoded.Error != nil && decoded.Error.Message != "" {
		message := redactSecrets(decoded.Error.Message, providerRedactValues(ctx, call.svc, endpoint, map[string]any{"query": req.Query, "q": req.Query})...)
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response error: "+message)
	}
	resp := SearchResponse{}
	var texts []string
	hasOutputText := strings.TrimSpace(decoded.OutputText) != ""
	if hasOutputText {
		texts = append(texts, decoded.OutputText)
	}
	for _, out := range decoded.Output {
		if out.Action != nil {
			for _, source := range out.Action.Sources {
				if strings.TrimSpace(source.URL) == "" {
					continue
				}
				resp.Results = append(resp.Results, SearchHit{
					Title: titleOrURL(source.Title, source.URL),
					URL:   source.URL,
				})
			}
		}
		for _, content := range out.Content {
			if !hasOutputText && (content.Type == "output_text" || content.Type == "text") {
				if strings.TrimSpace(content.Text) != "" {
					texts = append(texts, content.Text)
				}
			}
			for _, annotation := range content.Annotations {
				if annotation.Type != "" && annotation.Type != "url_citation" {
					continue
				}
				if strings.TrimSpace(annotation.URL) == "" {
					continue
				}
				resp.Results = append(resp.Results, SearchHit{
					Title: titleOrURL(annotation.Title, annotation.URL),
					URL:   annotation.URL,
				})
			}
		}
	}
	for _, citation := range decoded.Citations {
		if strings.TrimSpace(citation) == "" {
			continue
		}
		resp.Results = append(resp.Results, SearchHit{Title: citation, URL: citation})
	}
	resp.Answer = strings.TrimSpace(strings.Join(texts, "\n"))
	resp.Results = normalizeDisplayHits(resp.Results, req.NumResults)
	return finishModelSearch(label, resp)
}

// sanitizeGeminiModel keeps a caller-supplied model usable as a URL path
// segment; anything else falls back to the declared default.
func sanitizeGeminiModel(model, fallback string) string {
	model = strings.TrimSpace(model)
	if fallback == "" {
		fallback = defaultGeminiModel
	}
	if model == "" {
		return fallback
	}
	for i := 0; i < len(model); i++ {
		c := model[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' {
			continue
		}
		return fallback
	}
	return model
}

// searchGeminiGrounding speaks generateContent plus google_search
// grounding: the answer text lives in candidates and the sources in
// groundingMetadata chunks.
func (a ModelSearchAdapter) searchGeminiGrounding(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	model := sanitizeGeminiModel(a.resolveModel(ctx, call, req), a.DefaultModel)
	endpoint := strings.TrimRight(call.BaseURL(ctx, defaultString(a.DefaultEndpoint, geminiEndpoint)), "/")
	switch {
	case strings.Contains(endpoint, "/models/"):
		// Already a full model endpoint: keep it as configured.
	case strings.HasSuffix(endpoint, "/models"):
		endpoint += "/" + model + ":generateContent"
	default:
		endpoint += "/models/" + model + ":generateContent"
	}
	body := map[string]any{
		"contents": []any{map[string]any{
			"parts": []any{map[string]any{"text": domainConstrainedQuery(req.Query, req.DomainFilter, "")}},
		}},
		"tools": []any{map[string]any{"google_search": map[string]any{}}},
	}
	raw, err := call.sendProtocol(ctx, label, endpoint, body, req.Query)
	if err != nil {
		return SearchResponse{}, err
	}
	var decoded struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
			GroundingMetadata struct {
				GroundingChunks []struct {
					Web struct {
						URI   string `json:"uri"`
						Title string `json:"title"`
					} `json:"web"`
				} `json:"groundingChunks"`
			} `json:"groundingMetadata"`
		} `json:"candidates"`
	}
	if err := decodeJSONBody(label, raw, &decoded); err != nil {
		return SearchResponse{}, err
	}
	resp := SearchResponse{}
	var answerParts []string
	for _, candidate := range decoded.Candidates {
		for _, part := range candidate.Content.Parts {
			if strings.TrimSpace(part.Text) != "" {
				answerParts = append(answerParts, part.Text)
			}
		}
		for _, chunk := range candidate.GroundingMetadata.GroundingChunks {
			if chunk.Web.URI == "" {
				continue
			}
			resp.Results = append(resp.Results, SearchHit{
				Title: titleOrURL(chunk.Web.Title, chunk.Web.URI),
				URL:   chunk.Web.URI,
			})
		}
	}
	resp.Answer = strings.TrimSpace(strings.Join(answerParts, "\n"))
	resp.Results = normalizeDisplayHits(resp.Results, req.NumResults)
	return finishModelSearch(label, resp)
}

// searchMistralConversations speaks the Conversations API with its
// web_search tool: output message text is the answer and tool_reference
// chunks are the sources. Recency and domain restrictions cannot be sent
// as tool parameters on this protocol, so the domain filter folds into the
// prompt text and the core filters the citations afterwards anyway.
func (a ModelSearchAdapter) searchMistralConversations(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	model := a.resolveModel(ctx, call, req)
	endpoint := call.BaseURL(ctx, defaultString(a.DefaultEndpoint, mistralConversations))
	if !strings.HasSuffix(strings.TrimRight(endpoint, "/"), "/conversations") {
		endpoint = joinURLPath(endpoint, "/conversations")
	}
	body := map[string]any{
		"model":  model,
		"inputs": domainConstrainedQuery(req.Query, req.DomainFilter, ""),
		"stream": false,
		"tools":  []any{map[string]any{"type": "web_search"}},
	}
	raw, err := call.sendProtocol(ctx, label, endpoint, body, req.Query)
	if err != nil {
		return SearchResponse{}, err
	}
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response parse failed: "+err.Error())
	}
	if message := mistralErrorMessage(root); message != "" {
		message = redactSecrets(message, providerRedactValues(ctx, call.svc, endpoint, map[string]any{"query": req.Query, "q": req.Query})...)
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response error: "+message)
	}
	var texts []string
	var hits []SearchHit
	if outputs, ok := lookupJSONPath(root, "outputs"); ok {
		collectMistralOutput(outputs, &texts, &hits)
	}
	resp := SearchResponse{
		Answer:  strings.TrimSpace(strings.Join(texts, "\n")),
		Results: normalizeDisplayHits(hits, req.NumResults),
	}
	return finishModelSearch(label, resp)
}

// mistralErrorMessage reads the message out of a Conversations error
// envelope. A missing envelope means the reply carried no error.
func mistralErrorMessage(root any) string {
	value, ok := lookupJSONPath(root, "error")
	if !ok {
		return ""
	}
	if text, isText := value.(string); isText {
		return strings.TrimSpace(text)
	}
	return strings.TrimSpace(firstStringAt(value, []string{"message", "detail"}))
}

// collectMistralOutput walks one Conversations output tree. Message text
// chunks contribute answer text; tool_reference chunks contribute one
// citation each. Walking the decoded tree instead of a fixed struct keeps
// the adapter stable across chunk spellings the API has shipped.
func collectMistralOutput(node any, texts *[]string, hits *[]SearchHit) {
	switch typed := node.(type) {
	case string:
		if strings.TrimSpace(typed) != "" {
			*texts = append(*texts, typed)
		}
	case []any:
		for _, item := range typed {
			collectMistralOutput(item, texts, hits)
		}
	case map[string]any:
		chunkType, _ := typed["type"].(string)
		if chunkType == "tool_reference" {
			if hit, ok := mistralReferenceHit(typed); ok {
				*hits = append(*hits, hit)
			}
			return
		}
		if content, ok := typed["content"]; ok {
			collectMistralOutput(content, texts, hits)
			return
		}
		if chunkType == "text" || chunkType == "output_text" || chunkType == "message.output" {
			if text, ok := typed["text"].(string); ok && strings.TrimSpace(text) != "" {
				*texts = append(*texts, text)
			}
			return
		}
		for key, value := range typed {
			if key == "arguments" {
				// Tool call arguments echo the prompt back; they are
				// never answer text or citations
				continue
			}
			collectMistralOutput(value, texts, hits)
		}
	}
}

// mistralReferenceHit builds one citation from a tool_reference chunk. The
// source object spells the address url, link, uri or href depending on the
// API revision, so the first present field wins.
func mistralReferenceHit(chunk map[string]any) (SearchHit, bool) {
	source := chunk
	if nested, ok := chunk["source"].(map[string]any); ok {
		source = nested
	}
	url := ""
	for _, field := range []string{"url", "link", "uri", "href"} {
		if value, ok := source[field].(string); ok && strings.TrimSpace(value) != "" {
			url = strings.TrimSpace(value)
			break
		}
	}
	if url == "" {
		return SearchHit{}, false
	}
	title := ""
	for _, field := range []string{"title", "name"} {
		if value, ok := source[field].(string); ok && strings.TrimSpace(value) != "" {
			title = strings.TrimSpace(value)
			break
		}
	}
	snippet := ""
	for _, field := range []string{"description", "snippet", "content"} {
		if value, ok := source[field].(string); ok && strings.TrimSpace(value) != "" {
			snippet = strings.TrimSpace(value)
			break
		}
	}
	return SearchHit{Title: titleOrURL(title, url), URL: url, Snippet: snippet}, true
}

// sendProtocol is the shared protocol-adapter outbound step: one JSON POST
// through the executor, with the query marked for redaction. Credentials are
// injected from the descriptor's auth rules, so no adapter sees a key.
func (c ProviderCall) sendProtocol(ctx context.Context, label, endpoint string, body map[string]any, query string) ([]byte, error) {
	outbound := outboundRequest{
		Label:  label,
		Method: http.MethodPost,
		URL:    endpoint,
		Body:   body,
	}
	if strings.TrimSpace(query) != "" {
		outbound.redact = append(outbound.redact, query)
	}
	if err := c.applyAuth(ctx, &outbound); err != nil {
		return nil, err
	}
	raw, _, err := c.send(ctx, outbound)
	return raw, err
}
