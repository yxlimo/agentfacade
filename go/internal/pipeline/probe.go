// Inference probe: one short non-streaming inference request for a fixed
// account, using the same forwarding paths the gateway serves real traffic
// with.
//
//   - Plugin platforms (simulated clients) take ForwardViaPlugin: the
//     plugin's forward hook owns the whole request (vendor headers, session
//     read from the account-bound host store), never a hand-written header
//     bypass.
//   - Open platforms take Forward with the target rendered by
//     Target.Upstream: the client-dialect body is decoded to ir, re-encoded
//     for the platform dialect; targetURL appends the dialect path to base
//     verbatim (no folding or guessing).
//
// The probe always addresses ONE concrete Target (account ID + credential
// key resolved by the caller); it never consults routing, so a fixed account
// cannot leak to another.

package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
)

// ProbeResult is the outcome of one ProbeInference call: the upstream
// status, the collected reply text and the normalized usage totals.
type ProbeResult struct {
	Status int
	Reply  string
	Usage  ir.Usage
}

// ProbeInference sends one short non-streaming chat request (model/prompt,
// maxTokens capped by the caller) to the given target and returns the reply
// text plus usage. Failures are returned raw: an upstream HTTP error stays an
// *UpstreamError carrying its untouched body, plugin errors keep their full
// original text. Callers scrub credentials before display; they do not wrap
// the upstream's own words in synthetic sentences.
func (p *Pipe) ProbeInference(ctx context.Context, target Target, model, prompt, effort string, maxTokens int) (ProbeResult, error) {
	if maxTokens <= 0 {
		maxTokens = 32
	}
	// Gemini carries the model in the path ({model}); thread it through ctx
	// so targetURL can substitute the placeholder.
	runCtx := WithPathModel(ctx, model)
	runCtx = WithTarget(runCtx, target)
	usePlugin := target.UsePlugin(p.Host)
	up := target.Upstream(p.Upstream)
	if usePlugin {
		up = p.pluginUpstream(runCtx, target.PluginID)
	}
	payload := map[string]any{
		"model": model,
		"messages": []map[string]any{
			{"role": "user", "content": prompt},
		},
		"max_tokens": maxTokens,
		"stream":     false,
	}
	if e := strings.TrimSpace(effort); e != "" && !strings.EqualFold(e, "default") {
		payload["reasoning_effort"] = e
	}
	body, err := json.Marshal(payload)
	if err != nil {
		werr := fmt.Errorf("pipeline: probe request: %w", err)
		return ProbeResult{}, werr
	}

	var (
		status int
		events []ir.Event
	)
	if usePlugin {
		status, events, _, err = p.ForwardViaPlugin(runCtx, dialect.DialectChat, body, target.PluginID, target.AccountRef)
	} else {
		status, events, _, err = p.Forward(runCtx, dialect.DialectChat, body, up)
	}
	if err != nil {
		st := status
		var ue *UpstreamError
		if errors.As(err, &ue) && st == 0 {
			st = ue.Status
		}
		return ProbeResult{Status: st}, err
	}
	if status < 200 || status >= 300 {
		return ProbeResult{Status: status}, fmt.Errorf("HTTP %d", status)
	}

	var (
		reply   strings.Builder
		usage   ir.Usage
		kerr    *ir.Event
		evUsage ir.Usage
	)
	for i := range events {
		ev := events[i]
		switch ev.Kind {
		case ir.KText:
			reply.WriteString(ev.Text)
		case ir.KUsage:
			evUsage = ev.Usage
			if evUsage.Input > usage.Input {
				usage.Input = evUsage.Input
			}
			if evUsage.Output > usage.Output {
				usage.Output = evUsage.Output
			}
			if evUsage.CacheRead > usage.CacheRead {
				usage.CacheRead = evUsage.CacheRead
			}
			if evUsage.CacheWrite > usage.CacheWrite {
				usage.CacheWrite = evUsage.CacheWrite
			}
			if evUsage.CacheWrite1h > usage.CacheWrite1h {
				usage.CacheWrite1h = evUsage.CacheWrite1h
			}
			if evUsage.Reasoning > usage.Reasoning {
				usage.Reasoning = evUsage.Reasoning
			}
		case ir.KError:
			if kerr == nil {
				e := ev
				kerr = &e
			}
		}
	}
	if kerr != nil {
		st := kerr.Status
		if st <= 0 || (st >= 200 && st < 300) {
			st = 502
		}
		msg := kerr.Text
		if strings.TrimSpace(msg) == "" {
			msg = kerr.Code
		}
		if strings.TrimSpace(msg) == "" {
			msg = fmt.Sprintf("HTTP %d", st)
		}
		return ProbeResult{Status: st}, errors.New(msg)
	}
	return ProbeResult{Status: status, Reply: reply.String(), Usage: usage}, nil
}
