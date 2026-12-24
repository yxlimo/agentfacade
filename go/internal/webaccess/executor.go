package webaccess

// executor.go is the single outbound path for provider requests. It owns the
// limits (timeout, request and response body size), the credential injection
// hook driven by AuthRule, the failure classification and the redaction, so a
// provider cannot bypass any of them by building its own request.
// Logs record provider id, method, status and duration only: never a query,
// URL, header or credential.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maxOutboundBodyBytes = 1 << 20

// outboundRequest is one provider request before the shared limits apply.
type outboundRequest struct {
	Label  string
	Method string
	URL    string
	Query  url.Values
	Header map[string]string
	Body   map[string]any
	// redact holds credential values that must not survive into echoed error
	// text.
	redact []string
}

// endpoint renders the final request URL with the declared query parameters.
func (r outboundRequest) endpoint() string {
	if len(r.Query) == 0 {
		return r.URL
	}
	joined := r.URL
	if strings.Contains(joined, "?") {
		joined += "&" + r.Query.Encode()
	} else {
		joined += "?" + r.Query.Encode()
	}
	return joined
}

// send runs the request through the shared executor under the call's timeout.
func (c ProviderCall) send(ctx context.Context, req outboundRequest) ([]byte, int, error) {
	return c.svc.sendOutbound(ctx, req, c.timeoutDuration())
}

// sendOutbound performs one provider request. A non-2xx status becomes a
// classified error whose message keeps the upstream body for diagnostics after
// redaction; every transport failure is classified too, so callers never parse
// text.
func (s *Service) sendOutbound(ctx context.Context, req outboundRequest, timeout time.Duration) ([]byte, int, error) {
	if s == nil {
		return nil, 0, newProviderError(ProviderErrorConfig, "web tools service is not configured")
	}
	runCtx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		runCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	label := req.Label
	if label == "" {
		label = "provider"
	}
	var reader io.Reader
	if req.Body != nil {
		encoded, err := json.Marshal(req.Body)
		if err != nil {
			return nil, 0, newProviderError(ProviderErrorInvalidRequest, label+" request encoding failed: "+err.Error())
		}
		if len(encoded) > maxOutboundBodyBytes {
			return nil, 0, newProviderError(ProviderErrorInvalidRequest, label+" request body exceeds the size limit")
		}
		reader = bytes.NewReader(encoded)
	}
	httpReq, err := http.NewRequestWithContext(runCtx, req.Method, req.endpoint(), reader)
	if err != nil {
		return nil, 0, newProviderError(ProviderErrorInvalidRequest, label+" request failed: "+err.Error())
	}
	if req.Body != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	httpReq.Header.Set("Accept", "application/json")
	for k, v := range req.Header {
		if v != "" {
			httpReq.Header.Set(k, v)
		}
	}
	started := time.Now()
	resp, err := s.providerHTTPClient().Do(httpReq)
	if err != nil {
		failure := classifyTransportError(ctx, err)
		failure.Message = label + " " + failure.Message
		s.logProviderRequest(label, req.Method, 0, time.Since(started), failure.Kind)
		return nil, 0, failure
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, providerResponseLimit))
	if readErr != nil {
		failure := classifyTransportError(ctx, readErr)
		failure.Message = label + " " + failure.Message
		s.logProviderRequest(label, req.Method, resp.StatusCode, time.Since(started), failure.Kind)
		return nil, resp.StatusCode, failure
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		kind := classifyHTTPStatus(resp.StatusCode)
		message := strings.TrimSpace(redactSecrets(string(raw), req.redact...))
		if len(message) > 300 {
			message = message[:300]
		}
		failure := &ProviderError{Kind: kind, Status: resp.StatusCode}
		if message == "" {
			failure.Message = label + " API error " + strconv.Itoa(resp.StatusCode)
		} else {
			failure.Message = label + " API error " + strconv.Itoa(resp.StatusCode) + ": " + message
		}
		s.logProviderRequest(label, req.Method, resp.StatusCode, time.Since(started), kind)
		return raw, resp.StatusCode, failure
	}
	s.logProviderRequest(label, req.Method, resp.StatusCode, time.Since(started), "")
	return raw, resp.StatusCode, nil
}

// logProviderRequest records the observable facts of one call. The query, the
// URL and the headers are deliberately absent: they carry both user input and
// provider credentials.
func (s *Service) logProviderRequest(label, method string, status int, elapsed time.Duration, kind ProviderErrorKind) {
	if s == nil || s.logger == nil {
		return
	}
	attrs := []any{"provider", label, "method", method, "status", status,
		"duration_ms", elapsed.Milliseconds()}
	if kind != "" {
		attrs = append(attrs, "error_kind", string(kind))
	}
	s.logger.Debug("web tools provider request", attrs...)
}

// secretValue reads one credential for outbound injection. It exists so the
// only consumer of a secret field is the executor: no search function and no
// plugin ever gets the value.
func (c ProviderCall) secretValue(ctx context.Context, key string) string {
	if c.svc == nil {
		return ""
	}
	value, _ := c.svc.configLookup(ctx, key)
	return value
}

// hasSecret reports whether a secret field holds a value without returning it,
// so an availability check can name a missing key without ever seeing one.
func (c ProviderCall) hasSecret(ctx context.Context, key string) bool {
	return strings.TrimSpace(c.secretValue(ctx, key)) != ""
}

// baseHostAllowed applies the self-hosted endpoint policy to a configured
// provider base URL.
func (c ProviderCall) baseHostAllowed(ctx context.Context, base string) bool {
	if c.svc == nil {
		return false
	}
	return c.svc.providerBaseHostAllowed(ctx, base)
}

// applyAuth injects the descriptor's declared credentials into one outbound
// request. A body rule only applies to a JSON object body; anything else is a
// descriptor bug and fails loudly instead of sending an unauthenticated call.
func (c ProviderCall) applyAuth(ctx context.Context, req *outboundRequest) error {
	for _, rule := range c.auth {
		value := strings.TrimSpace(c.secretValue(ctx, rule.Field))
		if value == "" {
			if rule.Optional {
				continue
			}
			return newProviderError(ProviderErrorConfig, rule.Field+" is not configured")
		}
		injected := rule.Prefix + value
		switch rule.In {
		case AuthHeader:
			if req.Header == nil {
				req.Header = map[string]string{}
			}
			req.Header[rule.Name] = injected
		case AuthQuery:
			if req.Query == nil {
				req.Query = url.Values{}
			}
			req.Query.Set(rule.Name, injected)
		case AuthBody:
			if req.Body == nil {
				return newProviderError(ProviderErrorConfig, rule.Field+" cannot be injected: the request has no JSON object body")
			}
			req.Body[rule.Name] = injected
		default:
			return newProviderError(ProviderErrorConfig, rule.Field+" declares an unknown auth location "+string(rule.In))
		}
		req.redact = append(req.redact, value)
	}
	return nil
}
