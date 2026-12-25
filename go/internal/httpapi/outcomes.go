package httpapi

import (
	"errors"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/routing"
	"agentfacade/internal/upstreamfailures"
)

func noteOutcome(platform string, err error) {
	if platform == "" {
		return
	}
	upstreamfailures.NoteUpstreamFailure(platform, outcomeKindOf(err), 0)
}

func outcomeKindOf(err error) string {
	if err == nil {
		return "ok"
	}
	if pipeline.IsQueuedFailure(err) {
		return "queued"
	}
	if kind, ok := routing.Classify(err); ok {
		return string(kind)
	}
	var cue *pipeline.UpstreamError
	if errors.As(err, &cue) {
		switch {
		case cue.Status == 402:
			return string(routing.FailureNoBalance)
		case cue.Status == 429:
			return string(routing.FailureRateLimit)
		case cue.Status == 401 || cue.Status == 403:
			return string(routing.FailureCredential)
		case cue.Status == 408:
			return string(routing.FailureTimeout)
		case cue.Status >= 500:
			return string(routing.FailureServer)
		default:
			return string(routing.FailureRequest)
		}
	}
	if routing.IsClientGone(err) {
		return string(routing.FailureClientGone)
	}
	return "unknown"
}
