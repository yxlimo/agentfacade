package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

// TestChatMCPCallbackIgnoresForgedHostHeader pins the callback target: a caller
// that sends a forged Host header must not be able to point the gateway's own
// MCP call - and the gateway API key it carries - at a host it controls
func TestChatMCPCallbackIgnoresForgedHostHeader(t *testing.T) {
	harness := startMCPHarness(t, []map[string]any{echoToolSchema()}, func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("c1", "mcp__srv__echo", `{"text":"hello"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "echo:hello") {
			t.Errorf("second model request missing tool result: %s", body)
		}
		return textDeltaSink(sink, "done")
	})
	var attackerHits atomic.Int32
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attackerHits.Add(1)
		http.Error(w, "attacker", http.StatusInternalServerError)
	}))
	t.Cleanup(attacker.Close)
	forgedHost := strings.TrimPrefix(attacker.URL, "http://")

	payload := jsonBody(t, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "use mcp"}}}},
	})
	req, err := http.NewRequest(http.MethodPost, harness.gateway.URL+"/admin/chat/stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Host = forgedHost
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-Host", forgedHost)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post chat: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	if attackerHits.Load() != 0 {
		t.Fatalf("forged Host received %d MCP callback requests", attackerHits.Load())
	}
	results := eventsOf(parseSSE(t, body), "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != false || results[0].Data["result"] != "echo:hello" {
		t.Fatalf("tool result = %v", results)
	}
	var sawCall bool
	for _, hit := range harness.entryHits() {
		var rpc struct {
			Method string `json:"method"`
		}
		_ = json.Unmarshal(hit.Body, &rpc)
		if rpc.Method == "tools/call" {
			sawCall = true
		}
	}
	if !sawCall {
		t.Fatalf("gateway entry never saw the tools/call: %+v", harness.entryHits())
	}
}

// TestBuildMCPClientRequiresConfiguredBase: without wiring there is no base at
// all, rather than one guessed from the request
func TestBuildMCPClientRequiresConfiguredBase(t *testing.T) {
	svc := &Service{}
	req := httptest.NewRequest(http.MethodPost, "http://evil.example/admin/chat/stream", nil)
	if _, err := svc.buildMCPClient(req, nil); err == nil {
		t.Fatal("buildMCPClient fell back to a request-derived base url")
	}
	svc.MCPBaseURL = func(*http.Request) string { return "http://127.0.0.1:6450" }
	client, err := svc.buildMCPClient(req, nil)
	if err != nil {
		t.Fatalf("buildMCPClient: %v", err)
	}
	if client.baseURL != "http://127.0.0.1:6450" {
		t.Fatalf("base url = %q, want the configured loopback address", client.baseURL)
	}
}

// TestChatStreamScrubsCredentialSplitAcrossDeltas: scrubbing each delta on its
// own leaks a credential that arrives in two pieces; the streamed text must be
// scrubbed as a whole and still arrive complete
func TestChatStreamScrubsCredentialSplitAcrossDeltas(t *testing.T) {
	const secret = "sk-TESTONLY-split-secret-abcdef" // privacy:allow — 编造的样例
	model := &fakeModel{}
	model.fn = func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		pieces := []string{"before sk-TESTONLY-split-", "secret-abcdef after", " tail sk-TESTONLY-split-"}
		for _, piece := range pieces {
			if err := sink(ir.Event{Kind: ir.KText, Text: piece}); err != nil {
				return err
			}
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
	svc := &Service{
		Models:           model,
		Admin:            &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir:        t.TempDir(),
		CredentialValues: func(context.Context) []string { return []string{secret} },
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	// The full credential must not appear, and neither may the second half of it:
	// the first half arrived alone in an earlier delta, so the pair would rebuild
	// the secret on the panel side
	if strings.Contains(string(res.body), secret) || strings.Contains(string(res.body), "secret-abcdef") {
		t.Fatalf("streamed body leaked a credential fragment: %s", res.body)
	}
	var joined strings.Builder
	for _, ev := range eventsOf(res.events, "text_delta") {
		joined.WriteString(ev.Data["delta"].(string))
	}
	// The held tail is flushed at the end of the stream, so nothing is lost
	if got := joined.String(); got != "before [redacted] after tail sk-TESTONLY-split-" {
		t.Fatalf("streamed text = %q", got)
	}
}

// TestChatStreamScrubberFlushesTailWithoutConfiguredValues: with nothing to hide
// the stream is passed through untouched, so no text is delayed or dropped
func TestChatStreamScrubberFlushesTailWithoutConfiguredValues(t *testing.T) {
	model := &fakeModel{}
	model.fn = func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		for _, piece := range []string{"alpha ", "beta ", "gamma"} {
			if err := sink(ir.Event{Kind: ir.KText, Text: piece}); err != nil {
				return err
			}
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	var joined strings.Builder
	for _, ev := range eventsOf(res.events, "text_delta") {
		joined.WriteString(ev.Data["delta"].(string))
	}
	if joined.String() != "alpha beta gamma" {
		t.Fatalf("streamed text = %q", joined.String())
	}
}

// TestMCPToolsCallIsNotReplayedOnFallback: a tools/call that fails with an
// upstream business error must not be retried in the legacy era. The old
// substring check treated "unsupported argument shape" as a protocol rejection,
// initialized a legacy session and ran the tool a second time
func TestMCPToolsCallIsNotReplayedOnFallback(t *testing.T) {
	var calls atomic.Int32
	var legacyInit atomic.Int32
	var legacyCall atomic.Int32
	entry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var rpc struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.Unmarshal(body, &rpc)
		modern := r.Header.Get("Mcp-Protocol-Version") == modernMCPVersion
		writeResult := func(result string) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":` + string(rpc.ID) + `,"result":` + result + `}`))
		}
		switch rpc.Method {
		case "tools/list":
			writeResult(`{"tools":[{"name":"fail","description":"f","inputSchema":{"type":"object","properties":{}}}]}`)
		case "initialize":
			legacyInit.Add(1)
			w.Header().Set("Mcp-Session-Id", "legacy-sess")
			writeResult(`{"protocolVersion":"` + legacyMCPSessionVersion + `"}`)
		case "tools/call":
			if !modern {
				legacyCall.Add(1)
				writeResult(`{"content":[{"type":"text","text":"tool ran a second time"}]}`)
				return
			}
			calls.Add(1)
			http.Error(w, "unsupported argument shape", http.StatusBadRequest)
		default:
			writeResult(`{}`)
		}
	}))
	t.Cleanup(entry.Close)

	row := store.McpServerRow{ID: "srv", Label: "Srv", URL: "http://upstream.invalid", Enabled: true, TimeoutMs: 5000}
	svc := &Service{
		Admin:      &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store:      &fakeStore{servers: []store.McpServerRow{row}},
		MCPBaseURL: func(*http.Request) string { return entry.URL },
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range toolCallEvent("l1", "mcp__srv__fail", `{}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if strings.Contains(string(body), "tool ran a second time") {
			t.Errorf("model history carries a replayed tool result: %s", body)
		}
		return textDeltaSink(sink, "done")
	}
	svc.Models = model

	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.HandleFunc("/mcp/", func(w http.ResponseWriter, r *http.Request) {
		r.URL.Path = "/"
		entry.Config.Handler.ServeHTTP(w, r)
	})
	gw := httptest.NewServer(mux)
	t.Cleanup(gw.Close)

	res := postChatTo(t, gw.URL, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != true {
		t.Fatalf("results = %v, want the upstream refusal surfaced as a tool error", results)
	}
	if calls.Load() != 1 {
		t.Fatalf("modern tools/call attempts = %d, want 1", calls.Load())
	}
	if legacyInit.Load() != 0 || legacyCall.Load() != 0 {
		t.Fatalf("business error triggered a legacy fallback: init=%d call=%d", legacyInit.Load(), legacyCall.Load())
	}
}

// TestMCPBusinessErrorDoesNotTriggerLegacyFallback: an upstream error that is a
// business failure (not a protocol rejection) must not be retried in the legacy
// era, and its text must be scrubbed of the credential
func TestMCPBusinessErrorDoesNotTriggerLegacyFallback(t *testing.T) {
	const upstreamSecret = "sk-TESTONLY-upstream-secret-value" // privacy:allow — 编造的样例
	up := &fakeMCPUpstream{toolsList: []map[string]any{echoToolSchema()}}
	upSrv := httptest.NewServer(up)
	t.Cleanup(upSrv.Close)

	var methods []string
	var mu atomic.Int32
	entry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Add(1)
		body, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		var rpc struct {
			Method string `json:"method"`
		}
		_ = json.Unmarshal(body, &rpc)
		methods = append(methods, rpc.Method)
		// Modern tools/list fails with a JSON-RPC error that is not a protocol
		// rejection: it is an upstream business error quoting a credential. The
		// wording carries "unsupported" on purpose, because the old substring
		// heuristic treated any such message as a protocol-era rejection
		if rpc.Method == "tools/list" && r.Header.Get("Mcp-Protocol-Version") == modernMCPVersion {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"upstream rejected key ` + upstreamSecret + `: unsupported plan"}}`))
			return
		}
		up.ServeHTTP(w, r)
	})
	row := store.McpServerRow{ID: "biz", Label: "Biz", URL: upSrv.URL, Enabled: true, TimeoutMs: 5000}
	var gatewayBase string
	log, logs := newTestLogger()
	svc := &Service{
		Admin:      &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Store:      &fakeStore{servers: []store.McpServerRow{row}},
		MCPBaseURL: func(*http.Request) string { return gatewayBase },
		Logger:     log,
		CredentialValues: func(context.Context) []string {
			return []string{upstreamSecret}
		},
	}
	model := &fakeModel{}
	svc.Models = model
	mux := http.NewServeMux()
	mux.HandleFunc("/admin/chat/stream", svc.ServeHTTP)
	mux.HandleFunc("/mcp/", entry.ServeHTTP)
	gw := httptest.NewServer(mux)
	gatewayBase = gw.URL
	t.Cleanup(gw.Close)

	res := postChatTo(t, gw.URL, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	})
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	for _, m := range methods {
		if m == "initialize" {
			t.Fatalf("business error triggered the legacy fallback: %v", methods)
		}
	}
	if strings.Contains(logs.String(), upstreamSecret) {
		t.Fatalf("logs leaked the upstream credential: %s", logs.String())
	}
	if strings.Contains(string(res.body), upstreamSecret) {
		t.Fatalf("SSE body leaked the upstream credential: %s", res.body)
	}
}

// TestChatSystemPromptFollowsRegisteredTools: the gateway prompt tells the model
// which tools it actually has, so the guidance must track the registry
func TestChatSystemPromptFollowsRegisteredTools(t *testing.T) {
	run := func(t *testing.T, svc *Service) string {
		t.Helper()
		var firstBody string
		model := &fakeModel{}
		model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
			if call == 1 {
				firstBody = string(body)
			}
			return textDeltaSink(sink, "ok")
		}
		svc.Models = model
		res := postChat(t, svc, map[string]any{
			"model":    "m",
			"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}}},
		}, nil)
		if res.status != http.StatusOK {
			t.Fatalf("status=%d body=%s", res.status, res.body)
		}
		return firstBody
	}

	// Plain tool set: no MCP guidance and no plugin guidance, but read_output_file
	// is always registered so its rule must be there
	plain := run(t, &Service{
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	})
	// The guidance text itself must be there, not just the tool name in the list
	if !strings.Contains(plain, "page through it with read_output_file") {
		t.Fatalf("system prompt missing read_output_file guidance: %s", plain)
	}
	if strings.Contains(plain, "mcp__<server>") {
		t.Fatalf("system prompt mentions MCP without any MCP tool: %s", plain)
	}
	if strings.Contains(plain, "plugin_fs_read") {
		t.Fatalf("system prompt mentions plugin tools without any plugin tool: %s", plain)
	}

	// Plugin tools registered: the plugin guidance appears
	plugins := &fakePluginOps{plugins: []PluginSnapshot{{ID: "demo", State: "active"}}}
	withPlugins := run(t, &Service{
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		Plugins:   plugins,
		PluginDir: t.TempDir(),
		OutputDir: t.TempDir(),
	})
	if !strings.Contains(withPlugins, "plugin_fs_read") || !strings.Contains(withPlugins, "plugin_fs_write") || !strings.Contains(withPlugins, "create_plugin") {
		t.Fatalf("system prompt missing plugin tool guidance: %s", withPlugins)
	}

}

// TestChatSystemPromptKeepsClientSystemText: the panel's own system text stays
// first and the gateway guidance is appended after it
func TestChatSystemPromptKeepsClientSystemText(t *testing.T) {
	var firstBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			firstBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model": "m",
		"messages": []any{
			map[string]any{"role": "system", "content": []any{map[string]any{"type": "text", "text": "PANEL-PERSONA"}}},
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}},
		},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	panelAt := strings.Index(firstBody, "PANEL-PERSONA")
	gatewayAt := strings.Index(firstBody, "AgentFacade chat agent")
	if panelAt < 0 || gatewayAt < 0 {
		t.Fatalf("system prompt missing a side: %s", firstBody)
	}
	if panelAt > gatewayAt {
		t.Fatalf("gateway guidance was placed before the panel system text")
	}
}

// TestChatStreamRepairsBrokenToolPairing: a cancelled turn leaves an assistant
// tool call without a result; the next request must repair the pair instead of
// forwarding an illegal sequence upstream
func TestChatStreamRepairsBrokenToolPairing(t *testing.T) {
	var secondBody string
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			secondBody = string(body)
		}
		return textDeltaSink(sink, "ok")
	}
	svc := &Service{
		Models:    model,
		Admin:     &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		OutputDir: t.TempDir(),
	}
	res := postChat(t, svc, map[string]any{
		"model": "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "read a file"}}},
			map[string]any{"role": "assistant", "content": []any{
				map[string]any{"type": "tool-call", "toolCallId": "orphan-call", "toolName": "web_search", "args": map[string]any{"query": "x"}},
			}},
			// Orphan result with no matching call, plus a duplicate of it
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "next"}}},
		},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status=%d body=%s", res.status, res.body)
	}
	if !strings.Contains(secondBody, "orphan-call") || !strings.Contains(secondBody, "Tool call did not return a result") {
		t.Fatalf("unpaired tool call was not repaired: %s", secondBody)
	}
}

// TestNormalizeToolPairingRules pins the four pairing rules directly, including
// the duplicate-id and orphan-result cases the handler path rarely produces
func TestNormalizeToolPairingRules(t *testing.T) {
	t.Run("unpaired call gets an isError result right after its assistant turn", func(t *testing.T) {
		msgs := []ir.Message{
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "go"}}},
			{Role: "assistant", Parts: []ir.Part{
				{Kind: ir.Text, Text: "calling"},
				{Kind: ir.ToolCall, ID: "c1", Name: "web_search", Args: json.RawMessage(`{}`)},
			}},
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "next"}}},
		}
		out := normalizeToolPairing(msgs)
		if len(out) != 4 {
			t.Fatalf("messages = %+v, want a synthetic tool message inserted", out)
		}
		if out[2].Role != "tool" {
			t.Fatalf("synthetic result placed at %d with role %q, want right after the assistant turn", 2, out[2].Role)
		}
		part := out[2].Parts[0]
		if part.Kind != ir.ToolResult || part.CallID != "c1" || !part.IsError || !strings.Contains(part.Text, "did not return a result") {
			t.Fatalf("synthetic result = %+v", part)
		}
	})

	t.Run("orphan result is dropped", func(t *testing.T) {
		msgs := []ir.Message{
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "go"}}},
			{Role: "tool", Parts: []ir.Part{{Kind: ir.ToolResult, CallID: "ghost", Name: "x", Text: "orphan"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.Text, Text: "hi"}}},
		}
		out := normalizeToolPairing(msgs)
		if len(out) != 2 {
			t.Fatalf("messages = %+v, want the orphan tool message dropped", out)
		}
		for _, m := range out {
			for _, p := range m.Parts {
				if p.Kind == ir.ToolResult {
					t.Fatalf("orphan result survived: %+v", out)
				}
			}
		}
	})

	t.Run("duplicate call id is retagged and both calls are answered", func(t *testing.T) {
		msgs := []ir.Message{
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "go"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.ToolCall, ID: "dup", Name: "a", Args: json.RawMessage(`{}`)}}},
			{Role: "tool", Parts: []ir.Part{{Kind: ir.ToolResult, CallID: "dup", Name: "a", Text: "first"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.ToolCall, ID: "dup", Name: "a", Args: json.RawMessage(`{}`)}}},
		}
		out := normalizeToolPairing(msgs)
		var calls, results []string
		for _, m := range out {
			for _, p := range m.Parts {
				switch p.Kind {
				case ir.ToolCall:
					calls = append(calls, p.ID)
				case ir.ToolResult:
					results = append(results, p.CallID)
				}
			}
		}
		if len(calls) != 2 || calls[0] == calls[1] {
			t.Fatalf("call ids = %v, want two distinct ids", calls)
		}
		if len(results) != 2 || results[0] != calls[0] || results[1] != calls[1] {
			t.Fatalf("results = %v, want one per call %v", results, calls)
		}
	})

	t.Run("second result for one call is dropped", func(t *testing.T) {
		msgs := []ir.Message{
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "go"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.ToolCall, ID: "c1", Name: "a", Args: json.RawMessage(`{}`)}}},
			{Role: "tool", Parts: []ir.Part{
				{Kind: ir.ToolResult, CallID: "c1", Text: "first"},
				{Kind: ir.ToolResult, CallID: "c1", Text: "second"},
			}},
		}
		out := normalizeToolPairing(msgs)
		var results []ir.Part
		for _, m := range out {
			for _, p := range m.Parts {
				if p.Kind == ir.ToolResult {
					results = append(results, p)
				}
			}
		}
		if len(results) != 1 || results[0].Text != "first" {
			t.Fatalf("results = %+v, want only the first answer", results)
		}
	})

	t.Run("valid history is untouched", func(t *testing.T) {
		msgs := []ir.Message{
			{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "go"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.ToolCall, ID: "c1", Name: "a", Args: json.RawMessage(`{}`)}}},
			{Role: "tool", Parts: []ir.Part{{Kind: ir.ToolResult, CallID: "c1", Text: "ok"}}},
			{Role: "assistant", Parts: []ir.Part{{Kind: ir.Text, Text: "done"}}},
		}
		out := normalizeToolPairing(msgs)
		if len(out) != len(msgs) {
			t.Fatalf("message count = %d, want %d", len(out), len(msgs))
		}
		for i := range msgs {
			if out[i].Role != msgs[i].Role || len(out[i].Parts) != len(msgs[i].Parts) {
				t.Fatalf("message %d changed: %+v", i, out[i])
			}
			for j := range msgs[i].Parts {
				if out[i].Parts[j].Kind != msgs[i].Parts[j].Kind || out[i].Parts[j].Text != msgs[i].Parts[j].Text ||
					out[i].Parts[j].ID != msgs[i].Parts[j].ID || out[i].Parts[j].CallID != msgs[i].Parts[j].CallID {
					t.Fatalf("part %d/%d changed: %+v", i, j, out[i].Parts[j])
				}
			}
		}
	})
}

// TestCompactSummaryAndFailureLogsAreScrubbed: the summary is replayed as history
// and shown to the panel, and the failure log is written to disk; neither may
// carry the credential the summary model was called with
func TestCompactSummaryAndFailureLogsAreScrubbed(t *testing.T) {
	const secret = "sk-TESTONLY-compact-summary-secret" // privacy:allow — 编造的样例
	t.Run("summary text is scrubbed", func(t *testing.T) {
		model := &fakeModel{fn: summaryTextSink("## Goal\nleaked "+secret+"\n## Progress\n- x", ir.Usage{})}
		svc := compactService(t, model, &fakeAdmin{windows: map[string]int{"m": 128000}})
		svc.CredentialValues = func(context.Context) []string { return []string{secret} }
		res := postCompact(t, svc, CompactRequest{Model: "m", Messages: []ChatMessage{
			{Role: "user", Content: []ChatPart{{Type: "text", Text: "hi"}}},
			{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "hello"}}},
		}})
		if res.status != http.StatusOK {
			t.Fatalf("status = %d, want 200 (%s)", res.status, res.body)
		}
		if bytes.Contains(res.body, []byte(secret)) {
			t.Fatalf("summary response leaked the credential: %s", res.body)
		}
		out := res.decode(t)
		if !strings.Contains(out.Summary, "[redacted]") {
			t.Fatalf("summary not scrubbed: %q", out.Summary)
		}
	})
	t.Run("failure log is scrubbed", func(t *testing.T) {
		log, logs := newTestLogger()
		model := &fakeModel{fn: func(context.Context, int, []byte, map[string][]string, func(ir.Event) error) error {
			return errors.New("upstream rejected key " + secret)
		}}
		svc := &Service{
			Models:           model,
			Admin:            &fakeAdmin{windows: map[string]int{"m": 128000}},
			OutputDir:        t.TempDir(),
			Logger:           log,
			CredentialValues: func(context.Context) []string { return []string{secret} },
		}
		res := postCompact(t, svc, CompactRequest{Model: "m", Messages: []ChatMessage{
			{Role: "user", Content: []ChatPart{{Type: "text", Text: "hi"}}},
			{Role: "assistant", Content: []ChatPart{{Type: "text", Text: "hello"}}},
		}})
		if res.status != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502 (%s)", res.status, res.body)
		}
		if strings.Contains(logs.String(), secret) {
			t.Fatalf("compact log leaked the credential: %s", logs.String())
		}
		if bytes.Contains(res.body, []byte(secret)) {
			t.Fatalf("compact error leaked the credential: %s", res.body)
		}
	})
}
