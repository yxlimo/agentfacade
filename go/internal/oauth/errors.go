package oauth

// Error mapping for the host.oauth surface. Every error leaving this package is
// safe to hand to a plugin, a log and a panel: it may name the operation, the
// HTTP status and the OAuth error code, and never carries a token, an
// authorization code, a client secret or a response body.

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"unicode"

	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

var (
	// ErrConfig: a required endpoint or value is missing or not an absolute URL.
	ErrConfig = errors.New("oauth: invalid request")
	// ErrMetadataUnavailable: no discovery document answered or the SDK rejected
	// every candidate.
	ErrMetadataUnavailable = errors.New("oauth: metadata unavailable")
	// ErrResourceMismatch: the protected resource document describes another
	// resource than the target, so its tokens would be minted for someone else.
	ErrResourceMismatch = errors.New("oauth: protected resource metadata is for another resource")
	// ErrUnsupportedMetadata: a client registration metadata key the SDK type
	// does not model.
	ErrUnsupportedMetadata = errors.New("oauth: unsupported client metadata field")
)

// respUnavailable is the 401 status of the RFC 9728 challenge probe.
const respUnavailable = http.StatusUnauthorized

// StatusError is a failed token or registration request described by its status
// and OAuth error code only.
type StatusError struct {
	Op     string
	Status int
	Code   string
}

func (e *StatusError) Error() string {
	var b strings.Builder
	b.WriteString("oauth: ")
	b.WriteString(e.Op)
	b.WriteString(" failed")
	if e.Status > 0 {
		fmt.Fprintf(&b, " (status %d)", e.Status)
	}
	if code := safeToken(e.Code); code != "" {
		b.WriteString(": ")
		b.WriteString(code)
	}
	return b.String()
}

// tokenError maps an x/oauth2 token failure. oauth2.RetrieveError carries the
// upstream response body, which must not travel further, so only its status and
// error code are kept.
func tokenError(op string, err error) error {
	var re *oauth2.RetrieveError
	if errors.As(err, &re) {
		status := 0
		if re.Response != nil {
			status = re.Response.StatusCode
		}
		return &StatusError{Op: op, Status: status, Code: re.ErrorCode}
	}
	// Transport failures (sandbox refusal, dial errors, context cancellation)
	// are wrapped in *url.Error and carry no response body; keep the scrubbed
	// cause so callers can tell a refused target from an OAuth error.
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("oauth: %s failed: %w", op, scrub(ue.Err))
	}
	// Decode failures can embed raw response fragments; keep only the
	// operation category.
	return &StatusError{Op: op}
}

// registrationError maps oauthex.RegisterClient's failure. The SDK returns the
// RFC 7591 error document; only its error code is kept.
func registrationError(err error) error {
	var re *oauthex.ClientRegistrationError
	if errors.As(err, &re) {
		return &StatusError{Op: "client registration", Code: re.ErrorCode}
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("oauth: client registration failed: %w", scrub(ue.Err))
	}
	// oauthex embeds the raw response body in decode/status errors, which can
	// contain a client_secret. Never forward those strings.
	return &StatusError{Op: "client registration"}
}

// safeToken keeps only a short protocol token (error codes are ASCII identifiers
// like invalid_grant). Anything else is dropped rather than echoed.
func safeToken(s string) string {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > 64 {
		return ""
	}
	for _, r := range s {
		if r > unicode.MaxASCII || !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == '.') {
			return ""
		}
	}
	return s
}

// scrub renders a transport or decoding failure without its response payload.
// x/oauth2 and oauthex errors describe URLs, statuses and validation verdicts;
// anything that looks like it embeds a response body is cut at the first body
// marker.
func scrub(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	for _, marker := range []string{"Body: ", "Body=", "body: "} {
		if i := strings.Index(msg, marker); i > 0 {
			msg = msg[:i]
		}
	}
	if len(msg) > 256 {
		msg = msg[:256] + "…"
	}
	return errors.New(strings.TrimSpace(msg))
}
