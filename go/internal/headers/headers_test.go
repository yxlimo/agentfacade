package headers

import (
	"strings"
	"testing"
)

func TestRenderReplacesKnownPlaceholdersAndKeepsMissing(t *testing.T) {
	templates := []Template{
		{Name: "Authorization", Value: "Bearer {api-key}"},
		{Name: "X-Session", Value: "sid-{session-id}"},
		{Name: "X-Both", Value: "{api-key}:{session-id}:{literal}"},
	}

	got := Render(templates, Vars{
		APIKey:    "sk-test-not-real-key", // privacy:allow — synthetic test value
		HasAPIKey: true,
	})
	if got[0].Value != "Bearer sk-test-not-real-key" { // privacy:allow — synthetic test value
		t.Fatalf("api-key placeholder not replaced: %q", got[0].Value)
	}
	if got[1].Value != "sid-{session-id}" {
		t.Fatalf("missing session value must keep placeholder, got %q", got[1].Value)
	}
	if got[2].Value != "sk-test-not-real-key:{session-id}:{literal}" { // privacy:allow — synthetic test value
		t.Fatalf("mixed placeholders rendered wrong: %q", got[2].Value)
	}
	if strings.Contains(got[2].Value, "{api-key}") {
		t.Fatalf("known api-key placeholder was not replaced: %q", got[2].Value)
	}

	both := Render(templates, Vars{
		APIKey:     "k",
		HasAPIKey:  true,
		SessionID:  "sess-1",
		HasSession: true,
	})
	if both[2].Value != "k:sess-1:{literal}" {
		t.Fatalf("both placeholders rendered wrong: %q", both[2].Value)
	}
	// Input templates are copied, never mutated in place.
	if templates[0].Value != "Bearer {api-key}" {
		t.Fatalf("Render mutated its input: %q", templates[0].Value)
	}
}

func TestRenderFalseHasFlagsKeepPlaceholders(t *testing.T) {
	got := Render([]Template{{Name: "X-Key", Value: "{api-key}"}}, Vars{
		APIKey: "ignored-without-has-flag",
	})
	if got[0].Value != APIKeyPlaceholder {
		t.Fatalf("HasAPIKey=false must keep placeholder, got %q", got[0].Value)
	}
}
