package httpapi

import (
	"context"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pipeline"
)

func TestTTFTMeasuresFirstContentAndKeepsUnknown(t *testing.T) {
	empty := []ir.Event{
		{Kind: ir.KStart, MsgID: "m", Model: "m"},
		{Kind: ir.KThinkStart, ID: "t"},
		{Kind: ir.KText, Text: ""},
		{Kind: ir.KToolArgs, Text: ""},
		{Kind: ir.KUsage},
		{Kind: ir.KStop, Stop: "stop"},
		{Kind: ir.KAlive},
		{Kind: ir.KError, Text: "upstream failed"},
	}
	for _, ev := range empty {
		if isFirstContentEvent(ev) {
			t.Fatalf("content-free event %+v must not measure TTFT", ev)
		}
	}
	content := []ir.Event{
		{Kind: ir.KText, Text: "hi"},
		{Kind: ir.KThink, Text: "thinking"},
		{Kind: ir.KToolStart, ID: "call-1", Name: "lookup"},
		{Kind: ir.KToolArgs, Text: `{"q":"x"}`},
		{Kind: ir.KSearch, Text: "query"},
		{Kind: ir.KAdvice, Text: "advice"},
	}
	for _, ev := range content {
		if !isFirstContentEvent(ev) {
			t.Fatalf("content event %+v should measure TTFT", ev)
		}
	}

	tokens := tokenTotals{}
	if got := tokens.TTFTMs(); got != -1 {
		t.Fatalf("unknown TTFT = %d, want -1", got)
	}
	started := time.Unix(1000, 0)
	tokens.observe(ir.Event{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 2}})
	if got := tokens.TTFTMs(); got != -1 {
		t.Fatalf("usage event alone measured TTFT = %d, want -1", got)
	}
	tokens.markFirstContentAt(started, started.Add(125*time.Millisecond))
	tokens.markFirstContentAt(started, started.Add(900*time.Millisecond))
	if got := tokens.TTFTMs(); got != 125 {
		t.Fatalf("latched TTFT = %d, want 125", got)
	}
	rec := &captureUsage{}
	s := &Server{Usage: rec}
	s.recordAttempt(context.Background(), usageMeta{RequestedModel: "m"},
		pipeline.Target{PlatformID: "p", Dialect: dialect.DialectChat}, started, 200, nil, tokens)
	s.recordAttempt(context.Background(), usageMeta{RequestedModel: "m"},
		pipeline.Target{PlatformID: "p", Dialect: dialect.DialectChat}, started, 200, nil, tokenTotals{})
	if len(rec.rows) != 2 {
		t.Fatalf("usage rows = %d, want 2", len(rec.rows))
	}
	if rec.rows[0].TTFTMs == nil || *rec.rows[0].TTFTMs != 125 {
		t.Fatalf("measured row TTFTMs = %v, want 125", rec.rows[0].TTFTMs)
	}
	if rec.rows[1].TTFTMs == nil || *rec.rows[1].TTFTMs != -1 {
		t.Fatalf("unmeasured row TTFTMs = %v, want -1", rec.rows[1].TTFTMs)
	}

	zero := tokenTotals{}
	zero.markFirstContentAt(started, started)
	if got := zero.TTFTMs(); got != 0 {
		t.Fatalf("measured zero TTFT = %d, want 0 (distinct from unknown)", got)
	}
}

func TestTTFTLatchesAcrossStreamingAccountRetry(t *testing.T) {
	started := time.Unix(1000, 0)
	meter := &firstContentMeter{}
	firstAttempt := tokenTotals{anthropic: true, ttft: meter}
	firstAttempt.markFirstContentAt(started, started.Add(80*time.Millisecond))
	// The next account gets fresh usage totals but shares the request meter.
	retryAttempt := tokenTotals{anthropic: true, ttft: meter}
	retryAttempt.markFirstContentAt(started, started.Add(700*time.Millisecond))
	if got := firstAttempt.TTFTMs(); got != 80 {
		t.Fatalf("first attempt TTFT = %d, want 80", got)
	}
	if got := retryAttempt.TTFTMs(); got != 80 {
		t.Fatalf("retry attempt TTFT = %d, want latched 80 rather than later 700", got)
	}
	if retryAttempt.Prompt != 0 || retryAttempt.Completion != 0 {
		t.Fatalf("retry usage should remain independent of first attempt: %+v", retryAttempt)
	}
}
