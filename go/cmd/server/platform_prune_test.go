package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func writePrunePlugin(t *testing.T, root, id, body string) {
	t.Helper()
	dir := filepath.Join(root, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	src := `export const manifest = { id: "` + id + `", api: "^1", version: "1.0.0", kind: "", label: "` + id + `" };
` + body
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestPruneSeededPlatformsWithoutForward pins the startup cleanup: an
// orphan seeded row (blank base_url/kind, no accounts) of a non-forward
// plugin is removed; a user-created row with a base URL, a row with
// accounts, and a row of a plugin that still exports forward are kept.
func TestPruneSeededPlatformsWithoutForward(t *testing.T) {
	ctx := context.Background()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	root := t.TempDir()
	writePrunePlugin(t, root, "nonfwd-empty", "")
	writePrunePlugin(t, root, "nonfwd-used", "")
	writePrunePlugin(t, root, "nonfwd-set", "")
	writePrunePlugin(t, root, "fwd-plugin", `export function forward(req, emit) { return { status: 200 }; }`)

	host := pluginrt.NewHost([]string{root}, pluginrt.HostOptions{})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan: %v", err)
	}
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	now := time.Now()
	insert := func(id, baseURL string, pluginIDs []string) {
		if err := st.InsertPlatform(ctx, store.PlatformRow{
			RouteAddress: id, Label: id, BaseURL: baseURL, Models: "{}", Kind: "",
			Headers: "[]", PluginIDs: pluginIDs, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("insert platform %s: %v", id, err)
		}
	}
	insert("nonfwd-empty", "", []string{"nonfwd-empty"})
	insert("nonfwd-used", "", []string{"nonfwd-used"})
	insert("nonfwd-set", "https://custom.example/v1", []string{"nonfwd-set"})
	insert("fwd-plugin", "", []string{"fwd-plugin"})
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "used-acct", Platform: "nonfwd-used", Alias: "used-acct",
		Enabled: true, Weight: 1, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider: %v", err)
	}

	pruneSeededPlatformsWithoutForward(ctx, st, host, log)

	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("list platforms: %v", err)
	}
	got := map[string]bool{}
	for _, row := range rows {
		got[row.RouteAddress] = true
	}
	if got["nonfwd-empty"] {
		t.Fatalf("orphan seeded row of non-forward plugin was not pruned: %v", got)
	}
	for _, keep := range []string{"nonfwd-used", "nonfwd-set", "fwd-plugin"} {
		if !got[keep] {
			t.Fatalf("platform %s must be kept, got %v", keep, got)
		}
	}
}
