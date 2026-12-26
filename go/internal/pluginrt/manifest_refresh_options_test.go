package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// manifest_refresh_options_test.go — manifest.platforms[] catalogue options:
// modelRefreshIntervalMs must be a positive integer when present, and
// manualModelRefreshDisabled is read through PlatformEntryForKind

func TestPlatformEntryCatalogRefreshOptions(t *testing.T) {
	root := t.TempDir()
	good := `export const manifest = {
  id: "catalog-good", api: "^1",
  platforms: [{kind: "goodkind", modelRefreshIntervalMs: 5000, manualModelRefreshDisabled: true}]
};
export async function catalogRefresh() { return []; }
`
	bad := `export const manifest = {
  id: "catalog-bad", api: "^1",
  platforms: [{kind: "badkind", modelRefreshIntervalMs: -1}]
};
export async function catalogRefresh() { return []; }
`
	for name, src := range map[string]string{"catalog-good": good, "catalog-bad": bad} {
		dir := filepath.Join(root, name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", name, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(src), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	host := NewHost([]string{root}, HostOptions{})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	byID := map[string]Plugin{}
	for _, p := range host.List() {
		byID[p.Manifest.ID] = p
	}
	goodPlugin := byID["catalog-good"]
	if goodPlugin.State != StateActive {
		t.Fatalf("catalog-good state = %s err=%v, want active", goodPlugin.State, goodPlugin.Err)
	}
	entry, ok := goodPlugin.Manifest.PlatformEntryForKind("goodkind")
	if !ok || entry.ModelRefreshIntervalMs != 5000 || !entry.ManualModelRefreshDisabled {
		t.Fatalf("goodkind entry = %+v ok=%v, want interval 5000 and manual disabled", entry, ok)
	}
	badPlugin := byID["catalog-bad"]
	if badPlugin.State != StateFailed || badPlugin.Err == nil || !strings.Contains(badPlugin.Err.Error(), "modelRefreshIntervalMs") {
		t.Fatalf("negative modelRefreshIntervalMs state = %s err=%v, want failed validation", badPlugin.State, badPlugin.Err)
	}
}
