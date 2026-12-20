package agentchat

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
)

func toolCallArgs(t *testing.T, id, name string, args any) []ir.Event {
	t.Helper()
	payload, err := json.Marshal(args)
	if err != nil {
		t.Fatalf("marshal tool args: %v", err)
	}
	return toolCallEvent(id, name, string(payload))
}

func TestPluginWorkspaceToolsConfinementReloadAndAudit(t *testing.T) {
	root := t.TempDir()
	pluginDir := filepath.Join(root, "plugins")
	if err := os.MkdirAll(filepath.Join(pluginDir, "demo"), 0o755); err != nil {
		t.Fatal(err)
	}
	readme := filepath.Join(pluginDir, "demo", "readme.md")
	if err := os.WriteFile(readme, []byte("# Demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(pluginDir, "demo", "blob.bin")
	if err := os.WriteFile(binary, []byte{0x00, 0x01, 0x02}, 0o644); err != nil {
		t.Fatal(err)
	}
	badUTF8 := filepath.Join(pluginDir, "demo", "bad.txt")
	if err := os.WriteFile(badUTF8, []byte{0xff, 0xfe}, 0o644); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "outside.txt")
	if err := os.WriteFile(outside, []byte("OUTSIDE-SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(pluginDir, "demo", "escape.md")); err != nil {
		t.Fatal(err)
	}
	outsideWrite := filepath.Join(root, "evil.js")
	if err := os.Symlink(outsideWrite, filepath.Join(pluginDir, "demo", "escape.js")); err != nil {
		t.Fatal(err)
	}
	outsideBefore, _ := os.ReadFile(outside)

	plugins := &fakePluginOps{
		plugins: []PluginSnapshot{{ID: "demo", State: "active"}},
		reloadFn: func(_ context.Context, id string) (PluginSnapshot, error) {
			if id == "bad" {
				return PluginSnapshot{}, errors.New("reload exploded")
			}
			return PluginSnapshot{ID: id, State: "reloaded"}, nil
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			emits := [][]ir.Event{
				toolCallArgs(t, "r1", "plugin_read_file", map[string]any{"path": "demo/readme.md"}),
				toolCallArgs(t, "r2", "plugin_read_file", map[string]any{"pluginId": "demo", "path": "readme.md"}),
				toolCallArgs(t, "r3", "plugin_read_file", map[string]any{"path": "../outside.txt"}),
				toolCallArgs(t, "r4", "plugin_read_file", map[string]any{"path": outside}),
				toolCallArgs(t, "r5", "plugin_read_file", map[string]any{"pluginId": "demo", "path": "/etc/passwd"}),
				toolCallArgs(t, "r6", "plugin_read_file", map[string]any{"path": "demo/blob.bin"}),
				toolCallArgs(t, "r7", "plugin_read_file", map[string]any{"path": "demo/bad.txt"}),
				toolCallArgs(t, "r8", "plugin_read_file", map[string]any{"path": "demo/escape.md"}),
				toolCallArgs(t, "w1", "plugin_write_file", map[string]any{"path": "../evil.js", "content": "x"}),
				toolCallArgs(t, "w2", "plugin_write_file", map[string]any{"path": "demo/run.sh", "content": "#!/bin/sh"}),
				toolCallArgs(t, "w3", "plugin_write_file", map[string]any{"path": "demo/bin.js", "content": "a\x00b"}),
				toolCallArgs(t, "w4", "plugin_write_file", map[string]any{"path": "demo/escape.js", "content": "console.log(2)"}),
				toolCallArgs(t, "w5", "plugin_write_file", map[string]any{"path": "demo/new.js", "content": "console.log('ok')\n"}),
				toolCallArgs(t, "w6", "plugin_write_file", map[string]any{"pluginId": "demo", "path": "nested.txt", "content": "hello"}),
				toolCallArgs(t, "l1", "plugin_list", map[string]any{}),
				toolCallArgs(t, "p1", "plugin_reload", map[string]any{"id": "demo"}),
				toolCallArgs(t, "p2", "plugin_reload", map[string]any{"id": "bad"}),
				toolCallArgs(t, "l2", "plugin_list", map[string]any{}),
			}
			for _, evs := range emits {
				for _, ev := range evs {
					_ = sink(ev)
				}
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "# Demo") {
			t.Errorf("second request missing plugin file content: %s", body)
		}
		return textDeltaSink(sink, "plugin done")
	}
	log, logs := newTestLogger()
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{},
		Plugins:   plugins,
		PluginDir: pluginDir,
		OutputDir: t.TempDir(),
		Logger:    log,
	}
	res := postChat(t, svc, map[string]any{
		"model":         "m",
		"executionMode": "sequential",
		"messages":      []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "plugins"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 18 {
		t.Fatalf("result count = %d, want 18", len(results))
	}
	byID := map[string]map[string]any{}
	for _, ev := range results {
		byID[ev.Data["toolCallId"].(string)] = ev.Data
	}
	expectSuccess := map[string]string{
		"r1": "# Demo\n",
		"r2": "# Demo\n",
		"w5": "wrote 18 bytes to demo/new.js",
		"w6": "wrote 5 bytes to demo/nested.txt",
		"p1": `"reloaded"`,
	}
	for id, want := range expectSuccess {
		d := byID[id]
		if d == nil {
			t.Fatalf("missing result %s", id)
		}
		if d["isError"] != false || !strings.Contains(d["result"].(string), want) {
			t.Fatalf("result %s = %v, want success containing %q", id, d, want)
		}
	}
	for _, id := range []string{"l1", "l2"} {
		d := byID[id]
		if d["isError"] != false || !strings.Contains(d["result"].(string), `"demo"`) || !strings.Contains(d["result"].(string), "active") {
			t.Fatalf("plugin_list result = %v", d)
		}
	}
	for _, id := range []string{"r3", "r4", "r5", "r6", "r7", "r8", "w1", "w2", "w3", "w4", "p2"} {
		d := byID[id]
		if d == nil {
			t.Fatalf("missing result %s", id)
		}
		if d["isError"] != true {
			t.Fatalf("result %s unexpectedly succeeded: %v", id, d)
		}
		text := d["result"].(string)
		if strings.Contains(text, "OUTSIDE-SECRET") {
			t.Fatalf("result %s leaked outside content: %q", id, text)
		}
	}
	for _, id := range []string{"r3", "r4", "r5", "r8"} {
		text := byID[id]["result"].(string)
		if !strings.Contains(text, "escape") && !strings.Contains(text, "absolute") && !strings.Contains(text, "not allowed") {
			t.Fatalf("path rejection %s message = %q", id, text)
		}
	}
	if text := byID["r6"]["result"].(string); !strings.Contains(text, "binary") && !strings.Contains(text, "UTF-8") {
		t.Fatalf("binary rejection message = %q", text)
	}
	if text := byID["r7"]["result"].(string); !strings.Contains(text, "binary") && !strings.Contains(text, "UTF-8") {
		t.Fatalf("invalid UTF-8 rejection message = %q", text)
	}
	if text := byID["w2"]["result"].(string); !strings.Contains(text, "non-source") {
		t.Fatalf("non-source rejection message = %q", text)
	}
	if text := byID["w3"]["result"].(string); !strings.Contains(text, "binary") && !strings.Contains(text, "UTF-8") {
		t.Fatalf("binary write rejection message = %q", text)
	}
	if text := byID["p2"]["result"].(string); !strings.Contains(text, "reload exploded") {
		t.Fatalf("reload failure message = %q", text)
	}

	// No write escaped and no auto-reload happened on file writes.
	if _, err := os.Stat(filepath.Join(root, "evil.js")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("traversal write escaped plugins dir: err=%v", err)
	}
	if _, err := os.Stat(outsideWrite); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("symlink write escaped plugins dir: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginDir, "demo", "run.sh")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("non-source write created file: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginDir, "demo", "bin.js")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("binary write created file: err=%v", err)
	}
	written, err := os.ReadFile(filepath.Join(pluginDir, "demo", "new.js"))
	if err != nil || string(written) != "console.log('ok')\n" {
		t.Fatalf("written file = %q err=%v", written, err)
	}
	written2, err := os.ReadFile(filepath.Join(pluginDir, "demo", "nested.txt"))
	if err != nil || string(written2) != "hello" {
		t.Fatalf("nested written file = %q err=%v", written2, err)
	}
	outsideAfter, _ := os.ReadFile(outside)
	if string(outsideAfter) != string(outsideBefore) {
		t.Fatal("outside symlink target modified")
	}
	plugins.mu.Lock()
	reloadCalls := plugins.reloadCalls.v
	plugins.mu.Unlock()
	if reloadCalls != 2 {
		t.Fatalf("reload calls = %d, want exactly 2 plugin_reload invocations (writes must not auto-reload)", reloadCalls)
	}
	// Failed reload left the previously loaded plugin listing untouched.
	listResult := byID["l2"]["result"].(string)
	if strings.Contains(listResult, `"bad"`) {
		t.Fatalf("failed reload half-applied plugin state: %s", listResult)
	}

	// File ops (including rejected attempts) and reloads are audit-logged.
	logText := logs.String()
	for _, want := range []string{"tool=plugin_read_file", "tool=plugin_write_file", "tool=plugin_reload"} {
		if !strings.Contains(logText, want) {
			t.Fatalf("audit log missing %q: %s", want, logText)
		}
	}
	if strings.Count(logText, `msg="agentchat plugin tool" tool=plugin_read_file`) < 8 {
		t.Fatalf("read audit entries too few: %s", logText)
	}
	if strings.Count(logText, "tool=plugin_write_file") < 6 {
		t.Fatalf("write audit entries too few: %s", logText)
	}
	if !strings.Contains(logText, "reload exploded") {
		t.Fatalf("reload failure not audit-logged: %s", logText)
	}
	if strings.Contains(logText, "OUTSIDE-SECRET") {
		t.Fatalf("audit log leaked file contents: %s", logText)
	}
}

type blockingPluginOps struct {
	mu      sync.Mutex
	plugins []PluginSnapshot
}

func (b *blockingPluginOps) List(context.Context) ([]PluginSnapshot, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]PluginSnapshot(nil), b.plugins...), nil
}

func (b *blockingPluginOps) Reload(_ context.Context, id string) (PluginSnapshot, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return PluginSnapshot{ID: id, State: "still-active"}, errors.New("failed reload")
}

func TestPluginReloadFailureKeepsPriorState(t *testing.T) {
	plugins := &blockingPluginOps{plugins: []PluginSnapshot{{ID: "demo", State: "active"}}}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, evs := range [][]ir.Event{
				toolCallArgs(t, "p1", "plugin_reload", map[string]any{"id": "demo"}),
				toolCallArgs(t, "l1", "plugin_list", map[string]any{}),
			} {
				for _, ev := range evs {
					_ = sink(ev)
				}
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, Plugins: plugins, OutputDir: t.TempDir()}
	res := postChat(t, svc, map[string]any{
		"model":         "m",
		"executionMode": "sequential",
		"messages":      []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("results = %v", results)
	}
	if results[0].Data["isError"] != true || !strings.Contains(results[0].Data["result"].(string), "failed reload") {
		t.Fatalf("reload failure result = %v", results[0].Data)
	}
	if results[1].Data["isError"] != false || !strings.Contains(results[1].Data["result"].(string), "active") {
		t.Fatalf("plugin_list after failed reload = %v", results[1].Data)
	}
}

// TestHostPluginOpsReloadRealPluginHost pins the adapter against the real
// pluginrt semantics: the id is trimmed for both the reload and the lookup, and
// a failed reload leaves the plugin failed instead of still active
func TestHostPluginOpsReloadRealPluginHost(t *testing.T) {
	root := t.TempDir()
	pdir := filepath.Join(root, "demo")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	const src = `export const manifest = { id: "demo", api: "^1", kind: "demokind", label: "Demo" };`
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	host := pluginrt.NewHost([]string{root}, pluginrt.HostOptions{})
	ctx := context.Background()
	if err := host.Scan(ctx); err != nil {
		t.Fatalf("scan plugins: %v", err)
	}
	ops := HostPluginOps{Host: host}

	snap, err := ops.Reload(ctx, "  demo  ")
	if err != nil {
		t.Fatalf("Reload with padded id: %v", err)
	}
	if snap.ID != "demo" || snap.State != "active" {
		t.Fatalf("snapshot = %+v, want the demo plugin active", snap)
	}

	// A plugin that no longer compiles becomes failed: pluginrt keeps the entry
	// in the registry, so the adapter must not claim the old one is still there
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte("export const manifest = {"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ops.Reload(ctx, "demo"); err == nil {
		t.Fatal("reload of a broken plugin succeeded")
	}
	var found bool
	for _, p := range host.List() {
		if p.Manifest.ID != "demo" {
			continue
		}
		found = true
		if p.State == pluginrt.StateActive {
			t.Fatalf("failed reload left the plugin active: %+v", p)
		}
	}
	if !found {
		t.Fatalf("failed reload removed the plugin from the host: %+v", host.List())
	}
}
