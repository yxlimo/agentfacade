package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
)

// selectorForStrategy maps a (nested child's) root strategy onto the
// routing selector its candidates run under. Schedule has already been
// resolved to a single selected target at catalog time, so it runs as
// single here; balance keeps the session-affinity rendezvous.
func (s *Server) selectorForStrategy(strategy, label string, sessionKey string, hasSession bool) (routing.Selector, error) {
	switch strategy {
	case "single", "schedule":
		return routing.Selector{Order: routing.OrderSingle, Affinity: routing.AffinityOff}, nil
	case "fallback", "":
		return pipeline.DefaultRoutingSelector(), nil
	case "balance":
		if !hasSession {
			return routing.Selector{}, &pipeline.ModelError{Status: 400, Type: "invalid_request_error", Message: "model " + label + " requires a session id", Hint: balanceSessionHint()}
		}
		return routing.Selector{Order: routing.OrderBalance, Affinity: routing.AffinitySessionKey(sessionKey), Degrade: routing.RootDegradeAll}, nil
	default:
		return routing.Selector{}, &pipeline.ModelError{Status: 500, Type: "api_error", Message: "unknown selection strategy: " + strategy}
	}
}

// writeModelError writes a classified ModelError in TS sendError shape
// ({"error":{"type","message"},"hint":...}).
func writeModelError(w http.ResponseWriter, me *pipeline.ModelError) {
	body := map[string]any{
		"error": map[string]string{
			"type":    me.Type,
			"message": me.Message,
		},
	}
	if me.Hint != "" {
		body["hint"] = me.Hint
	}
	if me.RetryAfterUntilMs > 0 {
		diff := me.RetryAfterUntilMs - time.Now().UnixMilli()
		secs := (diff + 999) / 1000
		if secs < 1 {
			secs = 1
		}
		w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
	}
	writeJSON(w, me.Status, body)
}

// runPlatformAccounts applies the platform-level account policy
// (single / fallback / expiry_first) to one aggregate target's accounts
// (TS provider-selection + platform policy). Root strategy only chooses
// targets; the account choice always lives here.
func (s *Server) runPlatformAccounts(ctx context.Context, t pipeline.Target, attempt func(pipeline.Target) error) error {
	return pipeline.SelectPlatformAccounts(ctx, s.Routing, t, attempt)
}

// modelErrorOf extracts a *pipeline.ModelError from err, if any.
func modelErrorOf(err error) (*pipeline.ModelError, bool) {
	var me *pipeline.ModelError
	if errors.As(err, &me) {
		return me, true
	}
	return nil, false
}
