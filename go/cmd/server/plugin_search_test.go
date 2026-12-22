package main

// plugin_search_test.go — QuarantineConflicts is the startup assembly
// that keeps a conflicting webSearch provider id out of the directory by
// disabling the losing plugin outright. A plugin whose provider id
// collides with a built-in, and the later of two plugins sharing one
// provider id, must both land off with their ids returned; the winning
// plugin stays active and stays the directory's only synth-search
// provider. Deleting the quarantine logic must turn this red: the
// conflicts would stay active and the returned list would be empty.

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/pluginrt"
)

func writeSearchTestPlugin(t *testing.T, root, dirName, pluginID, providerID string) {
	t.Helper()
	dir := filepath.Join(root, dirName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	source := `
export const manifest = {
	id: "` + pluginID + `", api: "^1", label: "` + pluginID + `", login: "api_key",
	allowedHosts: ["api.example.com"],
	webSearch: { id: "` + providerID + `", label: "Search ` + providerID + `" },
	configFields: [
		{ key: "SYNTH_API_KEY", label: "API KEY", type: "string", secret: true },
	],
	auth: [{ field: "SYNTH_API_KEY", in: "header", name: "x-api-key" }],
};
export const webSearch = { async search(host, ctx) { return { results: [] }; } };
`
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(source), 0o644); err != nil {
		t.Fatalf("write %s: %v", dir, err)
	}
}

func TestQuarantineConflictsDisablesBuiltinAndDuplicateConflicts(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	// Sorted plugin order is the registration order the bridge walks:
	// aaa collides with the built-in tavily provider, bbb registers
	// synth-search first, ccc collides with bbb's earlier registration.
	writeSearchTestPlugin(t, root, "aaa", "aaa-conflict", "tavily")
	writeSearchTestPlugin(t, root, "bbb", "bbb-good", "synth-search")
	writeSearchTestPlugin(t, root, "ccc", "ccc-duplicate", "synth-search")

	var logs bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	host := pluginrt.NewHost([]string{root}, pluginrt.HostOptions{Logger: log})
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan: %v", err)
	}
	for _, id := range []string{"aaa-conflict", "bbb-good", "ccc-duplicate"} {
		if st, ok := host.PluginStateOf(id); !ok || st != pluginrt.StateActive {
			t.Fatalf("plugin %s state before quarantine = %v ok=%v, want active", id, st, ok)
		}
	}

	bridge := newPluginSearchBridge(host, log)
	disabled := bridge.QuarantineConflicts(ctx)

	if len(disabled) != 2 || disabled[0] != "aaa-conflict" || disabled[1] != "ccc-duplicate" {
		t.Fatalf("QuarantineConflicts = %v, want [aaa-conflict ccc-duplicate]", disabled)
	}
	for _, id := range []string{"aaa-conflict", "ccc-duplicate"} {
		if st, ok := host.PluginStateOf(id); !ok || st != pluginrt.StateOff {
			t.Fatalf("plugin %s state after quarantine = %v ok=%v, want off", id, st, ok)
		}
	}
	if st, ok := host.PluginStateOf("bbb-good"); !ok || st != pluginrt.StateActive {
		t.Fatalf("non-conflicting plugin state = %v ok=%v, want active", st, ok)
	}

	providers := bridge.Providers()
	if len(providers) != 1 || providers[0].Descriptor.ID != "synth-search" {
		t.Fatalf("Providers after quarantine = %+v, want only bbb's synth-search", providers)
	}

	logText := logs.String()
	for _, want := range []string{"quarantined", "aaa-conflict", "tavily", "ccc-duplicate", "synth-search"} {
		if !strings.Contains(logText, want) {
			t.Fatalf("quarantine log missing %q:\n%s", want, logText)
		}
	}
}
