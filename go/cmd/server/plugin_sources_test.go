package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

func runGitTest(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	env := make([]string, 0, len(os.Environ())+4)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "GIT_") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.invalid",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.invalid",
	)
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
}

func TestPluginSourcePathsLoadsGithubAndPrunesStaleDirRow(t *testing.T) {
	ctx := context.Background()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	base := t.TempDir()
	work := filepath.Join(base, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	const pluginJS = `export const manifest = {
  id: "git-demo",
  api: "^1",
  version: "1.0.0",
  kind: "",
  label: "Git Demo",
  login: "api_key",
  inferWith: "api_key",
  configFields: [
    { key: "GIT_DEMO_FEATURE", label: "Feature", type: "string" },
    { key: "GIT_DEMO_FLAG", label: "Flag", type: "string" },
  ],
};
export async function credential() { return null; }
`
	if err := os.WriteFile(filepath.Join(work, "index.js"), []byte(pluginJS), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, work, "init")
	runGitTest(t, work, "add", "index.js")
	runGitTest(t, work, "commit", "-m", "init")

	repos := filepath.Join(base, "repos")
	if err := os.MkdirAll(filepath.Join(repos, "owner"), 0o755); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, base, "clone", "--bare", work, filepath.Join(repos, "owner", "demo.git"))
	t.Setenv("FACADE_GIT_BASE_URL", "file://"+filepath.ToSlash(repos)+"/")

	dataDir := t.TempDir()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "git-demo", Source: "github:owner/demo", State: "off", Manifest: "{}",
	}); err != nil {
		t.Fatalf("upsert github plugin row: %v", err)
	}
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "gone-plugin", Source: "dir:gone-plugin", State: "off", Manifest: "{}",
	}); err != nil {
		t.Fatalf("upsert stale dir row: %v", err)
	}

	paths := pluginSourcePaths(ctx, dataDir, st, log)
	wantCheckout := filepath.Join(dataDir, "plugins", "github", "owner", "demo")
	foundPath := false
	for _, p := range paths {
		if filepath.Clean(p) == wantCheckout {
			foundPath = true
		}
	}
	if !foundPath {
		t.Fatalf("pluginSourcePaths = %v, want checkout %s", paths, wantCheckout)
	}
	if _, err := os.Stat(filepath.Join(wantCheckout, "index.js")); err != nil {
		t.Fatalf("checkout missing index.js: %v", err)
	}
	// Second resolution must reuse the existing checkout.
	if paths2 := pluginSourcePaths(ctx, dataDir, st, log); len(paths2) == 0 {
		t.Fatal("second pluginSourcePaths returned no paths")
	}

	emptyRoot := t.TempDir()
	host := pluginrt.NewHost([]string{emptyRoot}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	if err := host.ScanWithPaths(ctx, paths); err != nil {
		t.Fatalf("ScanWithPaths: %v", err)
	}
	var loaded *pluginrt.Plugin
	for _, p := range host.List() {
		pl := p
		if p.Manifest.ID == "git-demo" {
			loaded = &pl
		}
	}
	if loaded == nil || loaded.State == pluginrt.StateFailed || loaded.Err != nil {
		t.Fatalf("git-sourced plugin failed to load: %+v", loaded)
	}
	if len(loaded.Manifest.ConfigFields) != 2 {
		t.Fatalf("git plugin configFields = %d, want 2 from its manifest", len(loaded.Manifest.ConfigFields))
	}

	registerScannedPlugins(ctx, st, host, []string{emptyRoot}, dataDir, log)
	row, found, err := st.GetPluginRow(ctx, "git-demo")
	if err != nil || !found {
		t.Fatalf("git-demo plugin row missing after register: found=%v err=%v", found, err)
	}
	if row.Source != "github:owner/demo" {
		t.Fatalf("git plugin source = %q, want github:owner/demo", row.Source)
	}
	if _, found, err := st.GetPluginRow(ctx, "gone-plugin"); err != nil {
		t.Fatalf("read stale row: %v", err)
	} else if found {
		t.Fatal("stale dir: plugin row must be pruned when its directory is gone")
	}

	// Config scoping comes from the loaded manifest, not a hardcoded prefix table.
	hostOf := func() *pluginrt.Host { return host }
	get := pluginConfigGet(st, hostOf)
	if err := st.SetConfigValue(ctx, "GIT_DEMO_FEATURE", "on"); err != nil {
		t.Fatalf("set feature: %v", err)
	}
	v, err := get(ctx, "git-demo", "GIT_DEMO_FEATURE")
	if err != nil || string(v) != `"on"` {
		t.Fatalf("manifest configGroups prefix read = %s, %v", v, err)
	}
	if err := st.SetConfigValue(ctx, "GIT_DEMO_FLAG", "yes"); err != nil {
		t.Fatalf("set flag: %v", err)
	}
	v, err = get(ctx, "git-demo", "GIT_DEMO_FLAG")
	if err != nil || string(v) != `"yes"` {
		t.Fatalf("manifest configGroups exact read = %s, %v", v, err)
	}
	t.Setenv("GIT_DEMO_FLAG", "env-must-not-win")
	v, err = get(ctx, "git-demo", "GIT_DEMO_FLAG")
	if err != nil || string(v) != `"yes"` {
		t.Fatalf("env must not override config: %s, %v", v, err)
	}
	if err := st.SetConfigValue(ctx, "UNRELATED_KEY", "leak"); err != nil {
		t.Fatalf("set unrelated: %v", err)
	}
	v, err = get(ctx, "git-demo", "UNRELATED_KEY")
	if err != nil {
		t.Fatalf("unrelated key error: %v", err)
	}
	if v != nil {
		t.Fatalf("manifest configGroups denied key returned %s, want nil", v)
	}
}

// TestPluginSourcePathsLoadsGitSubpathPlugin: a canonical git source with a
// subpath resolves to the plugin directory inside the checkout (not the
// repository root), the host loads the plugin from there, and registration
// preserves the stored source verbatim instead of rewriting it to dir:…
func TestPluginSourcePathsLoadsGitSubpathPlugin(t *testing.T) {
	ctx := context.Background()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	base := t.TempDir()
	work := filepath.Join(base, "work")
	pluginDir := filepath.Join(work, "packages", "git-submain")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	const pluginJS = `export const manifest = {
  id: "git-submain",
  api: "^1",
  version: "1.0.0",
  kind: "",
  label: "Git Subpath Demo",
  login: "api_key",
  inferWith: "api_key",
};
export async function credential() { return null; }
`
	if err := os.WriteFile(filepath.Join(pluginDir, "index.js"), []byte(pluginJS), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, work, "init")
	runGitTest(t, work, "add", "-A")
	runGitTest(t, work, "commit", "-m", "init")

	repos := filepath.Join(base, "repos")
	if err := os.MkdirAll(filepath.Join(repos, "subowner"), 0o755); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, base, "clone", "--bare", work, filepath.Join(repos, "subowner", "subdemo.git"))
	t.Setenv("FACADE_GIT_BASE_URL", "file://"+filepath.ToSlash(repos)+"/")

	dataDir := t.TempDir()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	const source = "github/subowner/subdemo/packages/git-submain"
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "git-submain", Source: source, State: "off", Manifest: "{}",
	}); err != nil {
		t.Fatalf("upsert subpath plugin row: %v", err)
	}

	paths := pluginSourcePaths(ctx, dataDir, st, log)
	wantPath := filepath.Join(dataDir, "plugins", "github", "subowner", "subdemo", "packages", "git-submain")
	foundPath := false
	for _, p := range paths {
		if filepath.Clean(p) == filepath.Clean(wantPath) {
			foundPath = true
		}
		// The repository root alone must not be handed to the host: it is
		// not the plugin directory for a subpath source
		if filepath.Clean(p) == filepath.Join(dataDir, "plugins", "github", "subowner", "subdemo") {
			t.Fatalf("pluginSourcePaths returned the repo root %s for a subpath source: %v", p, paths)
		}
	}
	if !foundPath {
		t.Fatalf("pluginSourcePaths = %v, want subpath checkout %s", paths, wantPath)
	}
	if _, err := os.Stat(filepath.Join(wantPath, "index.js")); err != nil {
		t.Fatalf("subpath checkout missing index.js: %v", err)
	}

	emptyRoot := t.TempDir()
	host := pluginrt.NewHost([]string{emptyRoot}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	if err := host.ScanWithPaths(ctx, paths); err != nil {
		t.Fatalf("ScanWithPaths: %v", err)
	}
	var loaded *pluginrt.Plugin
	for i := range host.List() {
		p := host.List()[i]
		if p.Manifest.ID == "git-submain" {
			loaded = &p
		}
	}
	if loaded == nil || loaded.State == pluginrt.StateFailed || loaded.Err != nil {
		t.Fatalf("subpath git plugin failed to load: %+v", loaded)
	}
	if filepath.Clean(loaded.Path) != filepath.Clean(wantPath) {
		t.Fatalf("loaded plugin path = %q, want %q", loaded.Path, wantPath)
	}

	registerScannedPlugins(ctx, st, host, []string{emptyRoot}, dataDir, log)
	row, found, err := st.GetPluginRow(ctx, "git-submain")
	if err != nil || !found {
		t.Fatalf("git-submain row missing after register: found=%v err=%v", found, err)
	}
	if row.Source != source {
		t.Fatalf("registered source = %q, want preserved %q", row.Source, source)
	}
}
