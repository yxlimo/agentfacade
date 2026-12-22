package admin

import (
	"testing"

	"agentfacade/internal/store"
)

func TestUsageTTFTSummaryCountsOnlyMeasuredRows(t *testing.T) {
	var totals usageTotals
	for _, ttft := range []int64{-1, 0, 125, 40} {
		addToTotals(&totals, store.UsageEventRow{TTFTMs: ttft, LatencyMs: 500})
	}
	summary := totals.toProto()
	if summary.GetTtftMsSum() != 165 || summary.GetTtftSamples() != 3 {
		t.Fatalf("TTFT summary = sum %d / samples %d, want 165 / 3 (only measured rows, including zero)",
			summary.GetTtftMsSum(), summary.GetTtftSamples())
	}
	if summary.GetLatencyMsSum() != 2000 {
		t.Fatalf("latency sum = %d, want independent total of 2000", summary.GetLatencyMsSum())
	}
	event := usageEventToProto(store.UsageEventRow{LatencyMs: 500, TTFTMs: -1})
	if event.GetTtftMs() != -1 || event.GetLatencyMs() != 500 {
		t.Fatalf("event TTFT/latency = %d/%d, want -1/500", event.GetTtftMs(), event.GetLatencyMs())
	}
	event = usageEventToProto(store.UsageEventRow{LatencyMs: 500, TTFTMs: 0})
	if event.GetTtftMs() != 0 {
		t.Fatalf("event measured zero TTFT = %d, want 0", event.GetTtftMs())
	}
}
