package pluginrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A platform kind is globally unique: when one scan batch carries two
// plugins declaring the same entry kind, the second must fail to load
// instead of silently shadowing the first.
func TestScanRejectsDuplicatePlatformKindInOneBatch(t *testing.T) {
	root := t.TempDir()
	for _, id := range []string{"pa", "pb"} {
		dir := filepath.Join(root, id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		src := `export const manifest = { id: "` + id + `", api: "^1", platforms: [{ kind: "dupkind", label: "Dup" }] };` + `
export async function forward() { return { status: 200 }; }
`
	
		if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(src), 0o644); err != nil {
			t.Fatalf("write plugin: %v", err)
		}
	}

	h := NewHost([]string{root}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	list := h.List()
	if len(list) != 2 {
		t.Fatalf("scanned plugins = %d, want 2 (%+v)", len(list), list)
	}
	failed, loaded := 0, 0
	for _, p := range list {
		if p.State == StateFailed {
			failed++
			if p.Err == nil || !strings.Contains(p.Err.Error(), `"dupkind" already registered`) {
				t.Fatalf("plugin %s failed for wrong reason: %v", p.Manifest.ID, p.Err)
			}
		} else {
			loaded++
		}
	}
	if failed != 1 || loaded != 1 {
		t.Fatalf("failed=%d loaded=%d, want exactly one of each: %+v", failed, loaded, list)
	}
}
