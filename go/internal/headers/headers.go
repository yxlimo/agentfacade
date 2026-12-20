// Package headers renders upstream header templates. Placeholders are
// replaced only when the caller supplies a value; missing values stay as
// the literal placeholder instead of being guessed.
package headers

import "strings"

const (
	// SessionPlaceholder is filled from the routed account's session.
	SessionPlaceholder = "{session-id}"
	// APIKeyPlaceholder is filled from the routed account's API key.
	APIKeyPlaceholder = "{api-key}"
	// MaxTemplates is the shared cap on header templates per target.
	MaxTemplates = 20
)

// Template is one upstream header template (name + raw value).
type Template struct {
	Name  string
	Value string
}

// Vars carries the values a render call may substitute. The Has flags
// distinguish "known empty" from "not provided": absent values keep their
// placeholder verbatim.
type Vars struct {
	SessionID  string
	HasSession bool
	APIKey     string
	HasAPIKey  bool
}

// UsesSession reports whether a template value references the session.
func UsesSession(t Template) bool {
	return strings.Contains(t.Value, SessionPlaceholder)
}

// UsesAPIKey reports whether a template value references the API key.
func UsesAPIKey(t Template) bool {
	return strings.Contains(t.Value, APIKeyPlaceholder)
}

// Render returns a copy with known placeholders substituted in order.
func Render(templates []Template, vars Vars) []Template {
	out := make([]Template, len(templates))
	for i, t := range templates {
		value := t.Value
		if vars.HasSession {
			value = strings.ReplaceAll(value, SessionPlaceholder, vars.SessionID)
		}
		if vars.HasAPIKey {
			value = strings.ReplaceAll(value, APIKeyPlaceholder, vars.APIKey)
		}
		out[i] = Template{Name: t.Name, Value: value}
	}
	return out
}
