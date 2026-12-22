package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"

	"agentfacade/internal/dialect"
)

// TestResponsesReencodeAssistantContentUsesOutputText pins the Responses
// wire shape after the gateway's same-dialect decode→encode pass: assistant
// history parts must be output_text, never input_text. Strict upstreams
// reject input_text on assistant messages with HTTP 400.
func TestResponsesReencodeAssistantContentUsesOutputText(t *testing.T) {
	fake := &fakeUpstream{status: 200, body: responsesUpstreamBody}
	gw := gatewayOn(t, fake, dialect.DialectResponses)
	clientBody := `{"model":"m","input":[` +
		`{"type":"message","role":"user","content":[{"type":"input_text","text":"你好"}]},` +
		`{"type":"message","role":"assistant","content":[{"type":"output_text","text":"上一轮回答"}]},` +
		`{"type":"message","role":"user","content":[{"type":"input_text","text":"继续"}]}` +
		`]}`

	status, _, body := doReq(t, http.MethodPost, gw.URL+"/openai/v1/responses", clientBody, nil)
	if status != http.StatusOK {
		t.Fatalf("POST /openai/v1/responses = %d, want 200 (body %s)", status, body)
	}

	var sent map[string]any
	if err := json.Unmarshal(fake.bodyBytes, &sent); err != nil {
		t.Fatalf("upstream body not JSON: %v (%s)", err, fake.bodyBytes)
	}
	input, ok := sent["input"].([]any)
	if !ok {
		t.Fatalf("upstream input = %v, want array (body %s)", sent["input"], fake.bodyBytes)
	}
	checks := []struct {
		role     string
		text     string
		wantType string
	}{
		{"user", "你好", "input_text"},
		{"assistant", "上一轮回答", "output_text"},
		{"user", "继续", "input_text"},
	}
	for _, want := range checks {
		found := false
		for _, raw := range input {
			item, _ := raw.(map[string]any)
			if item["role"] != want.role {
				continue
			}
			content, _ := item["content"].([]any)
			for _, rawPart := range content {
				part, _ := rawPart.(map[string]any)
				if part["text"] != want.text {
					continue
				}
				found = true
				if part["type"] != want.wantType {
					t.Fatalf("%s part %q type = %v, want %s (upstream body %s)",
						want.role, want.text, part["type"], want.wantType, fake.bodyBytes)
				}
			}
		}
		if !found {
			t.Fatalf("%s part %q not sent upstream (body %s)", want.role, want.text, fake.bodyBytes)
		}
	}
}
