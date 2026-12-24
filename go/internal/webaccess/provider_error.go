package webaccess

// provider_error.go types every failure a provider can hand back, so the core
// can aggregate, log and later surface them without parsing message text.
// Errors carry a message only: never a credential, query or page body.

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// ProviderErrorKind is the machine-readable failure class.
type ProviderErrorKind string

const (
	ProviderErrorConfig          ProviderErrorKind = "config"
	ProviderErrorAuth            ProviderErrorKind = "auth"
	ProviderErrorQuota           ProviderErrorKind = "quota"
	ProviderErrorRateLimit       ProviderErrorKind = "rate_limit"
	ProviderErrorTransient       ProviderErrorKind = "transient"
	ProviderErrorNetwork         ProviderErrorKind = "network"
	ProviderErrorTimeout         ProviderErrorKind = "timeout"
	ProviderErrorInvalidRequest  ProviderErrorKind = "invalid_request"
	ProviderErrorInvalidResponse ProviderErrorKind = "invalid_response"
	ProviderErrorUnsupported     ProviderErrorKind = "unsupported"
	ProviderErrorCancelled       ProviderErrorKind = "cancelled"
	ProviderErrorUnknown         ProviderErrorKind = "unknown"
)

// ProviderError is a classified provider failure. Status is the upstream HTTP
// status when the failure came from a response, and 0 otherwise.
type ProviderError struct {
	Kind    ProviderErrorKind
	Message string
	Status  int
}

func (e *ProviderError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// newProviderError builds a classified error.
func newProviderError(kind ProviderErrorKind, message string) *ProviderError {
	return &ProviderError{Kind: kind, Message: message}
}

// withStatus attaches the upstream status.
func (e *ProviderError) withStatus(status int) *ProviderError {
	e.Status = status
	return e
}

// providerErrorOf unwraps a classified error, wrapping anything else as
// unknown so callers never have to branch on the concrete type.
func providerErrorOf(err error) *ProviderError {
	if err == nil {
		return nil
	}
	var pe *ProviderError
	if errors.As(err, &pe) {
		return pe
	}
	return &ProviderError{Kind: ProviderErrorUnknown, Message: err.Error()}
}

// classifyHTTPStatus maps an upstream status onto a failure class. 4xx classes
// stay distinct on purpose: a 401 means the credential is wrong, a 429 means
// retry later, and neither is a transient 5xx.
func classifyHTTPStatus(status int) ProviderErrorKind {
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return ProviderErrorAuth
	case http.StatusPaymentRequired:
		return ProviderErrorQuota
	case http.StatusTooManyRequests:
		return ProviderErrorRateLimit
	case http.StatusRequestTimeout, http.StatusGatewayTimeout:
		return ProviderErrorTimeout
	case http.StatusBadRequest, http.StatusNotFound, http.StatusMethodNotAllowed,
		http.StatusNotAcceptable, http.StatusConflict, http.StatusGone,
		http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType,
		http.StatusUnprocessableEntity:
		return ProviderErrorInvalidRequest
	}
	if status >= 500 && status < 600 {
		return ProviderErrorTransient
	}
	return ProviderErrorUnknown
}

// upstreamCodeKind maps a JSON error code carried inside a 200 response (an
// MCP JSON-RPC error code, or AnySearch's business code) onto the same
// failure classes HTTP statuses use, so a credential rejection or a rate
// limit hiding in a success envelope is not flattened to a generic invalid
// response. Only HTTP-shaped codes (100-599) classify this way; anything
// else keeps the invalid-response class and reports no status.
func upstreamCodeKind(code any) (ProviderErrorKind, int) {
	var numeric int
	switch typed := code.(type) {
	case float64:
		if typed != float64(int(typed)) {
			return ProviderErrorInvalidResponse, 0
		}
		numeric = int(typed)
	case string:
		parsed, err := strconv.Atoi(strings.TrimSpace(typed))
		if err != nil {
			return ProviderErrorInvalidResponse, 0
		}
		numeric = parsed
	default:
		return ProviderErrorInvalidResponse, 0
	}
	if numeric < 100 || numeric > 599 {
		return ProviderErrorInvalidResponse, 0
	}
	return classifyHTTPStatus(numeric), numeric
}

// classifyTransportError maps a request error onto timeout, cancelled or
// network. The caller's context wins over the transport's own error text.
func classifyTransportError(ctx context.Context, err error) *ProviderError {
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return newProviderError(ProviderErrorCancelled, "Aborted")
	}
	if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return newProviderError(ProviderErrorTimeout, "request timed out")
	}
	if errors.Is(err, context.Canceled) {
		return newProviderError(ProviderErrorCancelled, "Aborted")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return newProviderError(ProviderErrorTimeout, "request timed out")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return newProviderError(ProviderErrorTimeout, "request timed out")
	}
	cause := err
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		cause = urlErr.Err
	}
	return &ProviderError{Kind: ProviderErrorNetwork, Message: cause.Error()}
}

// redactSecrets replaces every known credential value in text with a fixed
// marker. Upstream error bodies are echoed back to callers for diagnostics, so
// they pass through here first.
func redactSecrets(text string, secrets ...string) string {
	out := text
	for _, secret := range secrets {
		if strings.TrimSpace(secret) == "" {
			continue
		}
		out = strings.ReplaceAll(out, secret, "[redacted]")
	}
	return out
}
