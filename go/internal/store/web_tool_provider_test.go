package store

import (
	"context"
	"strconv"
	"testing"
)

// openUnmigrated opens a store whose schema has not been applied yet, so a
// test can stage a pre-migration database (old-shape rows, legacy config
// keys, a pinned user_version) before calling Migrate exactly once.
func openUnmigrated(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	if _, err := s.db.ExecContext(context.Background(), schemaSQL); err != nil {
		t.Fatalf("stage schema: %v", err)
	}
	return s
}

func insertWebToolProviderRow(t *testing.T, s *Store, id string, enabled, aggregate, order int) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(), `
		INSERT INTO web_tool_provider (id, enabled, aggregate, sort_order, updated_at)
		VALUES (?, ?, ?, ?, 1)`, id, enabled, aggregate, order); err != nil {
		t.Fatalf("stage provider row %s: %v", id, err)
	}
}

func setUserVersion(t *testing.T, s *Store, v int) {
	t.Helper()
	if _, err := s.db.ExecContext(context.Background(), "PRAGMA user_version = "+strconv.Itoa(v)); err != nil {
		t.Fatalf("set user_version: %v", err)
	}
}

func providerRowsByID(t *testing.T, s *Store) map[string]WebToolProviderRow {
	t.Helper()
	rows, err := s.ListWebToolProviders(context.Background())
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	byID := make(map[string]WebToolProviderRow, len(rows))
	for _, r := range rows {
		byID[r.ID] = r
	}
	return byID
}

// A fresh database seeds exactly the six zero-credential defaults as added
// rows, enabled in order, and nothing else: the other template providers
// stay out of the table until they are added.
func TestFreshDatabaseSeedsOnlySixDefaultAddedRows(t *testing.T) {
	s := openMigrated(t)
	rows, err := s.ListWebToolProviders(context.Background())
	if err != nil {
		t.Fatalf("ListWebToolProviders: %v", err)
	}
	if len(rows) != 6 {
		t.Fatalf("fresh rows = %d, want exactly the 6 seeded defaults (%+v)", len(rows), rows)
	}
	for i, id := range defaultAddedWebToolProviders {
		r := rows[i]
		if r.ID != id || !r.Enabled || !r.Aggregate || r.SortOrder != i+1 {
			t.Fatalf("fresh row %d = %+v, want %s enabled aggregate order %d", i, r, id, i+1)
		}
	}
}

// Insert adds one row at the end of the enabled order and refuses a second
// insert of the same id without touching the row. Remove deletes the row
// and renumbers the remaining enabled rows 1..N in one transaction, while
// disabled rows keep their row and zero order.
func TestWebToolProviderInsertRemoveAndRenumber(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	already, err := s.InsertWebToolProvider(ctx, "brave")
	if err != nil || already {
		t.Fatalf("first insert brave: already=%v err=%v, want false/nil", already, err)
	}
	byID := providerRowsByID(t, s)
	if got := byID["brave"]; !got.Enabled || !got.Aggregate || got.SortOrder != 7 {
		t.Fatalf("brave after insert = %+v, want enabled aggregate order 7", got)
	}

	already, err = s.InsertWebToolProvider(ctx, "brave")
	if err != nil || !already {
		t.Fatalf("second insert brave: already=%v err=%v, want true/nil", already, err)
	}
	byID = providerRowsByID(t, s)
	if got := byID["brave"]; !got.Enabled || got.SortOrder != 7 {
		t.Fatalf("brave after duplicate insert = %+v, want unchanged order 7", got)
	}
	if len(byID) != 7 {
		t.Fatalf("rows after duplicate insert = %d, want 7", len(byID))
	}

	// Park tavily as a disabled added row so the remove below can prove
	// disabled rows survive a renumber untouched.
	if _, err := s.InsertWebToolProvider(ctx, "tavily"); err != nil {
		t.Fatalf("insert tavily: %v", err)
	}
	tavily, err := s.ListWebToolProviders(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, r := range tavily {
		if r.ID == "tavily" {
			r.Enabled = false
			r.Aggregate = false
			r.SortOrder = 0
			if err := s.SetWebToolProviderStates(ctx, []WebToolProviderRow{r}); err != nil {
				t.Fatalf("disable tavily row: %v", err)
			}
		}
	}

	removed, err := s.RemoveWebToolProvider(ctx, "nope")
	if err != nil || removed {
		t.Fatalf("remove missing id: removed=%v err=%v, want false/nil", removed, err)
	}

	removed, err = s.RemoveWebToolProvider(ctx, "parallel-mcp")
	if err != nil || !removed {
		t.Fatalf("remove parallel-mcp: removed=%v err=%v, want true/nil", removed, err)
	}
	rows, err := s.ListWebToolProviders(ctx)
	if err != nil {
		t.Fatalf("list after remove: %v", err)
	}
	wantEnabled := []string{"exa", "keenable", "anysearch", "degoog", "duckduckgo", "brave"}
	if len(rows) != 7 {
		t.Fatalf("rows after remove = %+v, want 6 enabled + disabled tavily", rows)
	}
	for i, id := range wantEnabled {
		if rows[i].ID != id || !rows[i].Enabled || rows[i].SortOrder != i+1 {
			t.Fatalf("row %d after remove = %+v, want %s enabled order %d", i, rows[i], id, i+1)
		}
	}
	if last := rows[6]; last.ID != "tavily" || last.Enabled || last.SortOrder != 0 {
		t.Fatalf("disabled tavily after renumber = %+v, want disabled order 0 untouched", last)
	}
	if _, present := providerRowsByID(t, s)["parallel-mcp"]; present {
		t.Fatal("parallel-mcp row survived RemoveWebToolProvider")
	}
}

// SetWebToolProviderStates updates only existing rows: a batch naming a
// missing row fails whole and changes nothing, so a state write can never
// resurrect a template or a removed provider.
func TestSetWebToolProviderStatesRejectsMissingRowAtomically(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	err := s.SetWebToolProviderStates(ctx, []WebToolProviderRow{
		{ID: "exa", Enabled: true, Aggregate: false, SortOrder: 3},
		{ID: "brave", Enabled: true, Aggregate: true, SortOrder: 7},
	})
	if err == nil {
		t.Fatal("set with a missing row should fail")
	}
	byID := providerRowsByID(t, s)
	if got := byID["exa"]; !got.Enabled || !got.Aggregate || got.SortOrder != 1 {
		t.Fatalf("exa after rejected batch = %+v, want unchanged enabled aggregate order 1", got)
	}
	if _, present := byID["brave"]; present {
		t.Fatal("rejected batch resurrected a brave row")
	}
}

// A v1 database upgrades exactly once: auto-materialised disabled template
// placeholders (enabled=0, aggregate=1, sort_order=0) are deleted, while
// enabled rows and user-disabled rows (aggregate cleared by the disable)
// survive. The six defaults are not re-seeded on upgrade, so a default the
// user removed after the upgrade stays removed across later restarts.
func TestV1MigrationDeletesPlaceholdersKeepsUserRows(t *testing.T) {
	s := openUnmigrated(t)
	ctx := context.Background()
	setUserVersion(t, s, 1)
	insertWebToolProviderRow(t, s, "exa", 1, 1, 1)
	insertWebToolProviderRow(t, s, "duckduckgo", 1, 0, 2)
	insertWebToolProviderRow(t, s, "brave", 0, 1, 0)
	insertWebToolProviderRow(t, s, "tavily", 0, 0, 0)

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("v1->v2 Migrate: %v", err)
	}
	byID := providerRowsByID(t, s)
	if _, present := byID["brave"]; present {
		t.Fatal("placeholder brave row survived the v2 migration")
	}
	if got := byID["tavily"]; got.Enabled || got.Aggregate || got.SortOrder != 0 {
		t.Fatalf("user-disabled tavily = %+v, want kept disabled aggregate false order 0", got)
	}
	if got := byID["exa"]; !got.Enabled || got.SortOrder != 1 {
		t.Fatalf("exa = %+v, want kept enabled order 1", got)
	}
	if got := byID["duckduckgo"]; !got.Enabled || got.Aggregate || got.SortOrder != 2 {
		t.Fatalf("duckduckgo = %+v, want kept enabled aggregate false order 2", got)
	}
	if len(byID) != 3 {
		t.Fatalf("rows after v2 migration = %d, want 3 (no default re-seed on upgrade)", len(byID))
	}

	// Removing a default after the upgrade must stick: later Migrate runs
	// (schema already v2) never resurrect it or the deleted placeholder.
	if removed, err := s.RemoveWebToolProvider(ctx, "exa"); err != nil || !removed {
		t.Fatalf("remove exa: removed=%v err=%v", removed, err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	byID = providerRowsByID(t, s)
	if _, present := byID["exa"]; present {
		t.Fatal("removed default exa resurrected on re-migrate")
	}
	if _, present := byID["brave"]; present {
		t.Fatal("deleted placeholder brave resurrected on re-migrate")
	}
}

// Legacy config-key state migrates into added rows in the same one-time
// migration: the legacy enabled list becomes enabled rows in legacy order
// with per-provider legacy aggregate flags (default true, and unparsable
// meaning true), the legacy keys are deleted, and the fresh defaults are
// not seeded alongside it. A plugin provider id named only by the legacy
// list migrates by id, with no catalogue present at migration time.
func TestLegacyConfigMigratesIntoAddedRows(t *testing.T) {
	s := openUnmigrated(t)
	ctx := context.Background()
	setUserVersion(t, s, 1)
	seedConfig := func(key, value string) {
		t.Helper()
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, 1)`, key, value); err != nil {
			t.Fatalf("seed legacy config %s: %v", key, err)
		}
	}
	seedConfig("WEB_TOOLS_SEARCH_PROVIDERS", "searxng,synth-search,ollama")
	seedConfig("WEB_TOOLS_SEARXNG_AGGREGATE", "false")
	seedConfig("WEB_TOOLS_SYNTH_SEARCH_AGGREGATE", "false")
	seedConfig("WEB_TOOLS_OLLAMA_AGGREGATE", "not-a-bool")

	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("legacy Migrate: %v", err)
	}
	byID := providerRowsByID(t, s)
	if got := byID["searxng"]; !got.Enabled || got.Aggregate || got.SortOrder != 1 {
		t.Fatalf("searxng = %+v, want enabled order 1 aggregate false", got)
	}
	if got := byID["synth-search"]; !got.Enabled || got.Aggregate || got.SortOrder != 2 {
		t.Fatalf("synth-search = %+v, want enabled order 2 aggregate false (migrated by id)", got)
	}
	if got := byID["ollama"]; !got.Enabled || !got.Aggregate {
		t.Fatalf("ollama = %+v, want enabled aggregate true (unparsable legacy flag)", got)
	}
	if _, present := byID["exa"]; present {
		t.Fatal("fresh defaults were seeded alongside legacy state")
	}
	var left int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM config
		WHERE key = 'WEB_TOOLS_SEARCH_PROVIDERS' OR key LIKE 'WEB_TOOLS_%\_AGGREGATE' ESCAPE '\'`).Scan(&left); err != nil {
		t.Fatalf("count legacy keys: %v", err)
	}
	if left != 0 {
		t.Fatalf("legacy config keys left after migration = %d, want 0", left)
	}

	// A second Migrate must not re-apply anything.
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	if got := providerRowsByID(t, s); len(got) != 3 {
		t.Fatalf("rows after second migrate = %d, want 3", len(got))
	}
}
