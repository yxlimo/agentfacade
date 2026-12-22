package webaccess

// provider_protocol.go holds the search protocols that are not plain REST/JSON
// mappings: a model answers with citations instead of a result list, so the
// request body and the answer/citation extraction are protocol-shaped. Both
// adapters stay brand-neutral: any endpoint speaking the same protocol can be
// registered with its own descriptor.

import (
	"context"
	"net/http"
	"strings"
)

const (
	openaiResponses = "https://api.openai.com/v1/responses"
	geminiEndpoint  = "https://generativelanguage.googleapis.com/v1beta/models"
)

func init() {
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("openai"),
		Available:  keyRequiredAvailability("openai"),
		Search:     searchOpenAIResponsesProtocol,
	})
	registerProvider(Provider{
		Descriptor: builtinSearchDescriptor("gemini"),
		Available:  keyRequiredAvailability("gemini"),
		Search:     searchGeminiGroundingProtocol,
	})
}

// searchOpenAIResponsesProtocol speaks the Responses web_search tool: the model
// answers, and url_citation annotations carry the sources. A citation-free
// answer is still a success because the answer is the payload.
func searchOpenAIResponsesProtocol(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = "gpt-4o-mini"
	}
	endpoint := call.BaseURL(ctx, openaiResponses)
	if !strings.HasSuffix(strings.TrimRight(endpoint, "/"), "/responses") {
		endpoint = joinURLPath(endpoint, "/responses")
	}
	body := map[string]any{
		"model": model,
		"input": domainConstrainedQuery(req.Query, req.DomainFilter, ""),
		"tools": []any{map[string]any{"type": "web_search"}},
	}
	raw, err := call.sendProtocol(ctx, label, endpoint, body, req.Query)
	if err != nil {
		return SearchResponse{}, err
	}
	var decoded struct {
		OutputText string `json:"output_text"`
		Output     []struct {
			Type    string `json:"type"`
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
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" response error: "+decoded.Error.Message)
	}
	resp := SearchResponse{}
	var texts []string
	hasOutputText := strings.TrimSpace(decoded.OutputText) != ""
	if hasOutputText {
		texts = append(texts, decoded.OutputText)
	}
	for _, out := range decoded.Output {
		for _, content := range out.Content {
			if !hasOutputText && (content.Type == "output_text" || content.Type == "text") {
				if strings.TrimSpace(content.Text) != "" {
					texts = append(texts, content.Text)
				}
			}
			for _, annotation := range content.Annotations {
				if annotation.URL == "" {
					continue
				}
				resp.Results = append(resp.Results, SearchHit{
					Title: titleOrURL(annotation.Title, annotation.URL),
					URL:   annotation.URL,
				})
			}
		}
	}
	resp.Answer = strings.TrimSpace(strings.Join(texts, "\n"))
	resp.Results = normalizeDisplayHits(resp.Results, req.NumResults)
	if resp.Answer == "" && len(resp.Results) == 0 {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" returned no answer or results")
	}
	return resp, nil
}

// sanitizeGeminiModel keeps a caller-supplied model usable as a URL path
// segment; anything else falls back to the declared default.
func sanitizeGeminiModel(model string) string {
	model = strings.TrimSpace(model)
	if model == "" {
		return "gemini-2.0-flash"
	}
	for i := 0; i < len(model); i++ {
		c := model[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' {
			continue
		}
		return "gemini-2.0-flash"
	}
	return model
}

// searchGeminiGroundingProtocol speaks generateContent plus google_search
// grounding: the answer text lives in candidates and the sources in
// groundingMetadata chunks.
func searchGeminiGroundingProtocol(ctx context.Context, call ProviderCall, req SearchRequest) (SearchResponse, error) {
	label := call.label()
	model := sanitizeGeminiModel(req.Model)
	endpoint := strings.TrimRight(call.BaseURL(ctx, geminiEndpoint), "/")
	if !strings.Contains(endpoint, "/models/") {
		endpoint += "/" + model + ":generateContent"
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
	if resp.Answer == "" && len(resp.Results) == 0 {
		return SearchResponse{}, newProviderError(ProviderErrorInvalidResponse, label+" returned no answer or grounding results")
	}
	return resp, nil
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
