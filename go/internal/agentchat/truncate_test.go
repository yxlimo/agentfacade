package agentchat

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"agentfacade/internal/ir"
)

var outputFilePathRE = regexp.MustCompile(`/[^\s"\\]+/agentchat-output-[0-9a-f]{32}\.txt`)

func linesText(n int) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "line-%04d\n", i)
	}
	return b.String()
}

func TestChatStreamGenericTruncationSavesFullOutputAndReadsBack(t *testing.T) {
	outDir := t.TempDir()
	full := linesText(2500)
	web := &fakeWeb{
		searchAvailable: true,
		searchFn: func(context.Context, json.RawMessage) (string, bool) {
			return full, false
		},
	}
	var mu sync.Mutex
	var savedPath string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		switch call {
		case 1:
			for _, ev := range toolCallEvent("g1", "web_search", `{"query":"big"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		case 2:
			if !strings.Contains(string(body), "output truncated") || !strings.Contains(string(body), "read_output_file") {
				t.Errorf("generic truncated result missing marker/pointer: %s", body)
			}
			path := outputFilePathRE.FindString(string(body))
			if path == "" {
				t.Errorf("no saved output path in model history: %s", body)
			}
			mu.Lock()
			savedPath = path
			mu.Unlock()
			args, _ := json.Marshal(map[string]any{"path": path, "offset": 3, "limit": 4})
			for _, ev := range toolCallEvent("r1", "read_output_file", string(args)) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		default:
			if !strings.Contains(string(body), "line-0003") || !strings.Contains(string(body), "line-0006") {
				t.Errorf("read_output_file content missing expected lines: %s", body)
			}
			return textDeltaSink(sink, "done")
		}
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web, OutputDir: outDir}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("tool results = %v", results)
	}
	first := results[0].Data["result"].(string)
	if !strings.Contains(first, "line-2000") || strings.Contains(first, "line-2001\n") {
		t.Fatalf("generic result not cut at 2000 lines: tail=%q", tailSafe(first, 300))
	}
	if !strings.Contains(first, "full output saved to") || !strings.Contains(first, "limit 2000 lines / 51200 bytes") {
		t.Fatalf("generic result marker missing details: %q", tailSafe(first, 400))
	}
	read := results[1].Data["result"].(string)
	if results[1].Data["isError"] != false || !strings.Contains(read, "line-0003") || !strings.Contains(read, "line-0006") {
		t.Fatalf("read_output_file result = %v %q", results[1].Data["isError"], read)
	}
	if strings.Contains(read, "line-0002") || strings.Contains(read, "line-0007") {
		t.Fatalf("read_output_file ignored offset/limit: %q", read)
	}
	mu.Lock()
	path := savedPath
	mu.Unlock()
	if path == "" {
		t.Fatal("no saved path captured")
	}
	if filepath.Dir(path) != outDir {
		t.Fatalf("saved path %q not under OutputDir %q", path, outDir)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat saved output: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("saved output mode = %o, want 600", perm)
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read saved output: %v", err)
	}
	if string(saved) != full {
		t.Fatalf("saved full output differs: len=%d want=%d", len(saved), len(full))
	}
	entries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatalf("readdir: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected one output file, got %d", len(entries))
	}
}

func tailSafe(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func TestChatStreamMCPTruncationKeepsHeadTailAndPointer(t *testing.T) {
	var b strings.Builder
	for i := 1; i <= 1000; i++ {
		fmt.Fprintf(&b, "mcp-line-%04d-%s\n", i, strings.Repeat("x", 20))
	}
	full := b.String()
	if len(full) <= mcpMaxBytes {
		t.Fatalf("test fixture too small: %d", len(full))
	}
	harness := startMCPHarness(t, []map[string]any{{
		"name":        "long",
		"description": "returns long text",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	}}, nil)
	harness.upstream.mu.Lock()
	harness.upstream.longText = full
	harness.upstream.mu.Unlock()

	var mu sync.Mutex
	var savedPath string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		switch call {
		case 1:
			for _, ev := range toolCallEvent("long1", "mcp__srv__long", `{}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		case 2:
			if !strings.Contains(string(body), "bytes omitted; full output saved to") {
				t.Errorf("MCP truncated result missing head/tail pointer marker: %s", body)
			}
			path := outputFilePathRE.FindString(string(body))
			if path == "" {
				t.Errorf("no saved output path in model history: %s", body)
			}
			mu.Lock()
			savedPath = path
			mu.Unlock()
			args, _ := json.Marshal(map[string]any{"path": path, "offset": 500, "limit": 3})
			for _, ev := range toolCallEvent("readmcp", "read_output_file", string(args)) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		default:
			if !strings.Contains(string(body), "mcp-line-0500") || !strings.Contains(string(body), "mcp-line-0502") {
				t.Errorf("read back of MCP full output missing lines: %s", body)
			}
			return textDeltaSink(sink, "mcp trunc done")
		}
	}
	harness.svc.Models = model
	res := postChatTo(t, harness.gateway.URL, harness.svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("tool results = %v", results)
	}
	truncated := results[0].Data["result"].(string)
	if !strings.Contains(truncated, "mcp-line-0001") || !strings.Contains(truncated, "mcp-line-1000") {
		t.Fatalf("MCP truncation lost head or tail: head=%q tail=%q", truncated[:minInt(len(truncated), 120)], tailSafe(truncated, 120))
	}
	if len(truncated) >= len(full) {
		t.Fatalf("MCP result not shortened: got=%d full=%d", len(truncated), len(full))
	}
	if !utf8.ValidString(truncated) {
		t.Fatal("MCP truncated result is not valid UTF-8")
	}
	mcpRead := results[1].Data["result"].(string)
	if results[1].Data["isError"] != false || !strings.Contains(mcpRead, "mcp-line-0500") || !strings.Contains(mcpRead, "mcp-line-0502") {
		t.Fatalf("read_output_file after MCP truncation = %v %q", results[1].Data["isError"], mcpRead)
	}
	if strings.Contains(mcpRead, "mcp-line-0503") || strings.Contains(mcpRead, "mcp-line-0499") {
		t.Fatalf("read_output_file after MCP truncation ignored offset/limit: %q", mcpRead)
	}
	mu.Lock()
	path := savedPath
	mu.Unlock()
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read saved MCP output: %v", err)
	}
	if string(saved) != full {
		t.Fatalf("saved MCP output differs from full result: len=%d want=%d", len(saved), len(full))
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("saved MCP output mode = %o", info.Mode().Perm())
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func TestReadOutputFileRejectsEscapePathsAndSymlinks(t *testing.T) {
	outDir := t.TempDir()
	outsideDir := t.TempDir()
	secretPath := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretPath, []byte("SECRET-OUTSIDE\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(outDir, "link.txt")
	if err := os.Symlink(secretPath, linkPath); err != nil {
		t.Fatal(err)
	}
	goodPath := filepath.Join(outDir, "good.txt")
	if err := os.WriteFile(goodPath, []byte("good-line-1\ngood-line-2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Relative traversal target that actually exists from outDir.
	relSecret := "../" + filepath.Base(outsideDir) + "/secret.txt"

	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			calls := [][2]string{
				{"abs-out", `{"path":` + mustJSONQuote(secretPath) + `}`},
				{"rel-out", `{"path":` + mustJSONQuote(relSecret) + `}`},
				{"symlink", `{"path":` + mustJSONQuote(linkPath) + `}`},
				{"good", `{"path":` + mustJSONQuote(goodPath) + `,"offset":1,"limit":1}`},
			}
			for _, c := range calls {
				for _, ev := range toolCallEvent(c[0], "read_output_file", c[1]) {
					_ = sink(ev)
				}
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "checked")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, OutputDir: outDir}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 4 {
		t.Fatalf("results = %v", results)
	}
	// Every one of these is refused: an outside file, a traversal, a symlink and
	// a sibling file in the output dir that this run did not write. A path alone
	// never authorises a read, the store's own write record does
	for i := 0; i < 4; i++ {
		text, _ := results[i].Data["result"].(string)
		if results[i].Data["isError"] != true {
			t.Fatalf("%s was not rejected: %v", results[i].Data["toolCallId"], results[i].Data)
		}
		if strings.Contains(text, "SECRET-OUTSIDE") || strings.Contains(text, "good-line-1") {
			t.Fatalf("%s leaked file content: %q", results[i].Data["toolCallId"], text)
		}
	}
}

// TestOutputStoreDefaultDirIsPrivateAndTracked pins the default root: without
// a configured OutputDir the store must not share the temp root with every
// other process, and a read must be authorised by the store's own write record
func TestOutputStoreDefaultDirIsPrivateAndTracked(t *testing.T) {
	decoy := filepath.Join(os.TempDir(), "agentchat-decoy-"+randomHex(6)+".txt")
	if err := os.WriteFile(decoy, []byte("DECOY\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(decoy) })

	out, err := newOutputStore("")
	if err != nil {
		t.Fatalf("newOutputStore: %v", err)
	}
	t.Cleanup(out.close)
	if out.dir == os.TempDir() {
		t.Fatalf("default output dir is the shared temp root: %q", out.dir)
	}
	dirInfo, err := os.Stat(out.dir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("output dir perm = %o, want 700", perm)
	}
	if _, err := out.resolveReadable(decoy); err == nil {
		t.Fatalf("a file in the shared temp root was readable")
	}
	stray := filepath.Join(out.dir, "agentchat-output-stray.txt")
	if err := os.WriteFile(stray, []byte("STRAY\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := out.resolveReadable(stray); err == nil {
		t.Fatalf("an untracked file inside the output dir was readable")
	}

	written, err := out.writeFull("line-1\nline-2\n")
	if err != nil {
		t.Fatalf("writeFull: %v", err)
	}
	fileInfo, err := os.Stat(written)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("output file perm = %o, want 600", perm)
	}
	if resolved, err := out.resolveReadable(written); err != nil || filepath.Base(resolved) != filepath.Base(written) {
		t.Fatalf("tracked file not readable: %q %v", resolved, err)
	}
	if _, err := out.resolveReadable(filepath.Base(written)); err != nil {
		t.Fatalf("tracked file not readable by base name: %v", err)
	}

	out.close()
	if _, err := os.Stat(out.dir); !os.IsNotExist(err) {
		t.Fatalf("close left the private dir behind: %v", err)
	}
}
func mustJSONQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestApplyResultLimitsBoundariesAndUniqueFiles(t *testing.T) {
	dir := t.TempDir()
	out, err := newOutputStore(dir)
	if err != nil {
		t.Fatalf("newOutputStore: %v", err)
	}
	exactLines := linesText(2000)
	if got := applyResultLimits(out, "web", exactLines, nil); got != exactLines {
		t.Fatalf("exact 2000 lines should not truncate: len got=%d want=%d", len(got), len(exactLines))
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("untruncated result wrote %d files", len(entries))
	}

	overLines := linesText(2001)
	got := applyResultLimits(out, "web", overLines, nil)
	if !strings.Contains(got, "line-2000") || strings.Contains(got, "line-2001\n") {
		t.Fatalf("2001 lines not truncated at 2000: %q", tailSafe(got, 250))
	}
	if len(got) > generalMaxBytes+512 {
		t.Fatalf("truncated generic output exceeded byte budget: %d", len(got))
	}

	// Single long line over byte limit: prefix must stay <=50KB and valid UTF-8.
	longLine := strings.Repeat("é", 30*1024) // 60KB in UTF-8
	gotBytes := applyResultLimits(out, "web", longLine, nil)
	idx := strings.Index(gotBytes, "\n\n[... output truncated")
	if idx < 0 {
		t.Fatalf("byte truncation marker missing")
	}
	prefix := gotBytes[:idx]
	if len(prefix) > generalMaxBytes {
		t.Fatalf("prefix bytes = %d, want <= %d", len(prefix), generalMaxBytes)
	}
	if !utf8.ValidString(prefix) {
		t.Fatal("generic prefix split a UTF-8 rune")
	}

	exactMCP := strings.Repeat("a", mcpMaxBytes)
	if got := applyResultLimits(out, "mcp", exactMCP, nil); got != exactMCP {
		t.Fatalf("exact 20KB MCP output should not truncate: len=%d", len(got))
	}
	mcpBig := strings.Repeat("é", 12*1024) // 24KB
	gotMCP := applyResultLimits(out, "mcp", mcpBig, nil)
	if !strings.Contains(gotMCP, "bytes omitted; full output saved to") {
		t.Fatalf("MCP truncation marker missing: len=%d", len(gotMCP))
	}
	if !utf8.ValidString(gotMCP) {
		t.Fatal("MCP head/tail split a UTF-8 rune")
	}
	markerIdx := strings.Index(gotMCP, "\n\n[... ")
	if markerIdx < 0 {
		t.Fatalf("MCP truncation marker missing: len=%d", len(gotMCP))
	}
	head := gotMCP[:markerIdx]
	tailStart := strings.Index(gotMCP[markerIdx:], " ...]\n\n")
	if tailStart < 0 {
		t.Fatalf("malformed MCP marker tail: %q", tailSafe(gotMCP, 200))
	}
	tail := gotMCP[markerIdx+tailStart+len(" ...]\n\n"):]
	if len(head) > mcpKeepBytes || len(tail) > mcpKeepBytes {
		t.Fatalf("MCP head=%d tail=%d exceed keep budget %d", len(head), len(tail), mcpKeepBytes)
	}

	files, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 3 {
		t.Fatalf("expected a unique saved file per truncation, got %d", len(files))
	}
	seenNames := map[string]bool{}
	for _, f := range files {
		if seenNames[f.Name()] {
			t.Fatalf("duplicate saved output filename %q", f.Name())
		}
		seenNames[f.Name()] = true
		info, err := f.Info()
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("file %s mode = %o, want 600", f.Name(), info.Mode().Perm())
		}
	}
}

func TestChatStreamRegistrySnapshotIgnoresMidRunChanges(t *testing.T) {
	// Web availability turns off after the registry snapshot; the in-flight run
	// must still execute the already-registered web_search tool.
	web := &fakeWeb{
		searchAvailable: true,
		fetchAvailable:  true,
		searchFn: func(context.Context, json.RawMessage) (string, bool) {
			return "snapshot-search-ok", false
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			web.searchAvailable = false
			web.fetchAvailable = false
			for _, ev := range toolCallEvent("snap", "web_search", `{"query":"x"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "snapshot-search-ok") {
			t.Errorf("tool result missing after availability flip: %s", body)
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web, OutputDir: t.TempDir()}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != 200 {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != false || results[0].Data["result"] != "snapshot-search-ok" {
		t.Fatalf("snapshot tool result = %v", results)
	}

	// MCP catalog/store changes after run start must not remove an in-flight tool.
	harness := startMCPHarness(t, []map[string]any{echoToolSchema()}, nil)
	model2 := &fakeModel{}
	model2.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			harness.store.setServers(nil)
			for _, ev := range toolCallEvent("snap2", "mcp__srv__echo", `{"text":"still here"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "echo:still here") {
			t.Errorf("MCP result missing after store change: %s", body)
		}
		return textDeltaSink(sink, "done")
	}
	harness.svc.Models = model2
	res2 := postChatTo(t, harness.gateway.URL, harness.svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res2.status != 200 {
		t.Fatalf("status=%d body=%s", res2.status, res2.body)
	}
	results2 := eventsOf(res2.events, "tool_result")
	if len(results2) != 1 || results2[0].Data["isError"] != false || results2[0].Data["result"] != "echo:still here" {
		t.Fatalf("snapshot MCP result = %v", results2)
	}
}
