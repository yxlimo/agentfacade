package store

import (
	"context"
	"testing"
)

// TestWebToolProviderSyncAndSet: sync seeds only missing ids, removes the
// legacy config rows in the same call, and a bulk set rewrites state
// wholesale without touching rows outside the batch.
func TestWebToolProviderSyncAndSet(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	if err := s.SetConfigValue(ctx, "WEB_TOOLS_SEARCH_PROVIDERS", "exa"); err != nil {
		t.Fatalf("seed legacy config: %v", err)
	}
	if err := s.SetConfigValue(ctx, "WEB_TOOLS_EXA_AGGREGATE", "false"); err != nil {
		t.Fatalf("seed legacy aggregate: %v", err)
	}

	seeds := []WebToolProviderSeed{
		{ID: "exa", Enabled: true, Aggregate: false, SortOrder: 1},
		{ID: "brave", Enabled: false, Aggregate: true, SortOrder: 0},
	}
	rows, err := s.SyncWebToolProviders(ctx, seeds, []string{"WEB_TOOLS_SEARCH_PROVIDERS", "WEB_TOOLS_EXA_AGGREGATE"})
	if err != nil {
		t.Fatalf("SyncWebToolProviders: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2 seeded", len(rows))
	}
	if _, found, err := s.GetConfigValue(ctx, "WEB_TOOLS_SEARCH_PROVIDERS"); err != nil || found {
		t.Fatalf("legacy enabled row after sync: found=%v err=%v, want deleted", found, err)
	}
	if _, found, err := s.GetConfigValue(ctx, "WEB_TOOLS_EXA_AGGREGATE"); err != nil || found {
		t.Fatalf("legacy aggregate row after sync: found=%v err=%v, want deleted", found, err)
	}

	// A second sync with different seed values must not overwrite rows.
	rows, err = s.SyncWebToolProviders(ctx, []WebToolProviderSeed{
		{ID: "exa", Enabled: false, Aggregate: true, SortOrder: 9},
		{ID: "tavily", Enabled: false, Aggregate: true, SortOrder: 0},
	}, nil)
	if err != nil {
		t.Fatalf("second SyncWebToolProviders: %v", err)
	}
	byID := map[string]WebToolProviderRow{}
	for _, r := range rows {
		byID[r.ID] = r
	}
	if got := byID["exa"]; !got.Enabled || got.SortOrder != 1 || got.Aggregate {
		t.Fatalf("exa after re-sync = %+v, want original seeded enabled order 1 aggregate false", got)
	}
	if _, ok := byID["tavily"]; !ok {
		t.Fatal("tavily seed missing after second sync")
	}

	// Bulk set rewrites the batch and leaves other rows alone.
	if err := s.SetWebToolProviderStates(ctx, []WebToolProviderRow{
		{ID: "brave", Enabled: true, Aggregate: true, SortOrder: 2},
		{ID: "exa", Enabled: true, Aggregate: true, SortOrder: 1},
	}); err != nil {
		t.Fatalf("SetWebToolProviderStates: %v", err)
	}
	rows, err = s.ListWebToolProviders(ctx)
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	if len(rows) != 3 || rows[0].ID != "exa" || rows[1].ID != "brave" || rows[2].ID != "tavily" {
		t.Fatalf("list order = %+v, want enabled exa,brave then disabled tavily", rows)
	}
	if !rows[1].Enabled || rows[1].SortOrder != 2 {
		t.Fatalf("brave row = %+v, want enabled sort_order 2", rows[1])
	}
}
