package agentchat

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"agentfacade/internal/ir"
)

func TestChatStreamToolLoopAndEventOrder(t *testing.T) {
	web := &fakeWeb{
		searchAvailable: true,
		searchFn: func(_ context.Context, args json.RawMessage) (string, bool) {
			var in struct {
				Query string `json:"query"`
			}
			_ = json.Unmarshal(args, &in)
			return "result:" + in.Query, false
		},
	}
	model := &fakeModel{}
	model.fn = func(ctx context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			events := append(toolCallEvent("call_1", "web_search", `{"query":"alpha"}`), toolCallEvent("call_2", "web_search", `{"query":"beta"}`)...)
			events = append(events,
				ir.Event{Kind: ir.KStop, Stop: "tool_calls"},
				ir.Event{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
			)
			for _, ev := range events {
				if err := sink(ev); err != nil {
					return err
				}
			}
			return nil
		}
		if !strings.Contains(string(body), "result:alpha") || !strings.Contains(string(body), "result:beta") {
			t.Errorf("second model request missing tool results: %s", body)
		}
		if err := sink(ir.Event{Kind: ir.KText, Text: "final "}); err != nil {
			return err
		}
		if err := sink(ir.Event{Kind: ir.KText, Text: "answer"}); err != nil {
			return err
		}
		if err := sink(ir.Event{Kind: ir.KUsage, Usage: ir.Usage{Input: 20, Output: 7}}); err != nil {
			return err
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
	res := postChat(t, svc, map[string]any{
		"model": "m",
		"messages": []any{
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}},
		},
	}, map[string]string{"X-Test": "forwarded"})
	if res.status != http.StatusOK {
		t.Fatalf("status = %d, body=%s", res.status, res.body)
	}
	if ct := res.header.Get("Content-Type"); ct != "text/event-stream; charset=utf-8" {
		t.Fatalf("content-type = %q", ct)
	}
	if res.header.Get("Cache-Control") != "no-cache" || res.header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("missing anti-buffering headers: %v", res.header)
	}
	wantNames := []string{"start", "step", "tool_call", "tool_call", "tool_result", "tool_result", "step", "text_delta", "text_delta", "finish"}
	gotNames := eventNames(res.events)
	if strings.Join(gotNames, ",") != strings.Join(wantNames, ",") {
		t.Fatalf("event order = %v, want %v", gotNames, wantNames)
	}
	if _, ok := lastEventOf(res.events, "start"); !ok {
		t.Fatal("missing start event")
	}
	start := res.events[0]
	if start.Data["runId"] == "" || start.Data["model"] != "m" {
		t.Fatalf("start payload = %v", start.Data)
	}
	steps := eventsOf(res.events, "step")
	if len(steps) != 2 || steps[0].Data["index"].(float64) != 1 || steps[1].Data["index"].(float64) != 2 {
		t.Fatalf("steps = %v", steps)
	}
	calls := eventsOf(res.events, "tool_call")
	if calls[0].Data["toolCallId"] != "call_1" || calls[0].Data["toolName"] != "web_search" || calls[1].Data["toolCallId"] != "call_2" {
		t.Fatalf("tool_call events = %v", calls)
	}
	results := eventsOf(res.events, "tool_result")
	if results[0].Data["toolCallId"] != "call_1" || results[0].Data["result"] != "result:alpha" || results[0].Data["isError"] != false {
		t.Fatalf("tool_result[0] = %v", results[0].Data)
	}
	if results[1].Data["toolCallId"] != "call_2" || results[1].Data["result"] != "result:beta" {
		t.Fatalf("tool_result[1] = %v", results[1].Data)
	}
	finish := res.events[len(res.events)-1]
	if finish.Data["reason"] != "stop" {
		t.Fatalf("finish reason = %v", finish.Data["reason"])
	}
	usage := finish.Data["usage"].(map[string]any)
	if usage["inputTokens"].(float64) != 30 || usage["outputTokens"].(float64) != 12 {
		t.Fatalf("usage = %v", usage)
	}
	if got := model.headersOfCall(0).Get("X-Test"); got != "forwarded" {
		t.Fatalf("forwarded header = %q", got)
	}
	if model.callCount() != 2 {
		t.Fatalf("model calls = %d, want 2", model.callCount())
	}
}

func TestChatStreamParallelDefaultAndResultOrder(t *testing.T) {
	fetchStarted := make(chan struct{})
	var overlap bool
	var overlapMu sync.Mutex
	web := &fakeWeb{
		searchAvailable: true,
		fetchAvailable:  true,
		searchFn: func(ctx context.Context, _ json.RawMessage) (string, bool) {
			select {
			case <-fetchStarted:
				overlapMu.Lock()
				overlap = true
				overlapMu.Unlock()
			case <-time.After(2 * time.Second):
			}
			return "search-done", false
		},
		fetchFn: func(context.Context, json.RawMessage) (string, bool) {
			close(fetchStarted)
			return "fetch-done", false
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range append(toolCallEvent("c-search", "web_search", `{"query":"q"}`), toolCallEvent("c-fetch", "web_fetch", `{"url":"https://example.test"}`)...) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d body=%s", res.status, res.body)
	}
	overlapMu.Lock()
	sawOverlap := overlap
	overlapMu.Unlock()
	if !sawOverlap {
		t.Fatal("default execution mode did not run tool calls in parallel")
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("tool_result count = %d", len(results))
	}
	if results[0].Data["toolCallId"] != "c-search" || results[1].Data["toolCallId"] != "c-fetch" {
		t.Fatalf("result order = %v, %v", results[0].Data["toolCallId"], results[1].Data["toolCallId"])
	}
	if results[0].Data["result"] != "search-done" || results[1].Data["result"] != "fetch-done" {
		t.Fatalf("result payloads = %v", results)
	}
}

func TestChatStreamSequentialExecutionForcesSerial(t *testing.T) {
	var mu sync.Mutex
	var order []string
	searchEnded := false
	fetchStartedAfterSearch := false
	web := &fakeWeb{
		searchAvailable: true,
		fetchAvailable:  true,
		searchFn: func(context.Context, json.RawMessage) (string, bool) {
			mu.Lock()
			order = append(order, "search-start")
			mu.Unlock()
			time.Sleep(20 * time.Millisecond)
			mu.Lock()
			searchEnded = true
			order = append(order, "search-end")
			mu.Unlock()
			return "s", false
		},
		fetchFn: func(context.Context, json.RawMessage) (string, bool) {
			mu.Lock()
			if searchEnded {
				fetchStartedAfterSearch = true
			}
			order = append(order, "fetch-start")
			mu.Unlock()
			return "f", false
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range append(toolCallEvent("s", "web_search", `{"query":"q"}`), toolCallEvent("f", "web_fetch", `{"url":"https://x"}`)...) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		return textDeltaSink(sink, "done")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
	res := postChat(t, svc, map[string]any{
		"model":         "m",
		"executionMode": "sequential",
		"messages":      []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d body=%s", res.status, res.body)
	}
	mu.Lock()
	defer mu.Unlock()
	if !fetchStartedAfterSearch {
		t.Fatalf("sequential mode overlapped tools; order=%v", order)
	}
	if strings.Join(order, ",") != "search-start,search-end,fetch-start" {
		t.Fatalf("order = %v", order)
	}
}

func TestChatStreamLengthStopSkipsToolExecution(t *testing.T) {
	web := &fakeWeb{searchAvailable: true}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			_ = sink(ir.Event{Kind: ir.KToolStart, ID: "cut", Name: "web_search"})
			_ = sink(ir.Event{Kind: ir.KToolArgs, ID: "cut", Text: `{"query":"half`})
			return sink(ir.Event{Kind: ir.KStop, Stop: "length"})
		}
		if !strings.Contains(string(body), "truncated") {
			t.Errorf("second request missing truncated tool error: %s", body)
		}
		return textDeltaSink(sink, "after truncation")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d body=%s", res.status, res.body)
	}
	if web.searchCalls.Load() != 0 {
		t.Fatalf("tool executed despite stopReason length: calls=%d", web.searchCalls.Load())
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || results[0].Data["isError"] != true {
		t.Fatalf("tool_result = %v", results)
	}
	if !strings.Contains(results[0].Data["result"].(string), "truncated") {
		t.Fatalf("result text = %v", results[0].Data["result"])
	}
	finish, ok := lastEventOf(res.events, "finish")
	if !ok || finish.Data["reason"] != "stop" {
		t.Fatalf("finish = %+v ok=%v", finish, ok)
	}
	if model.callCount() != 2 {
		t.Fatalf("model calls = %d, want 2", model.callCount())
	}
}

func TestChatStreamMaxStepsAndCap(t *testing.T) {
	t.Run("finishes at configured maxSteps", func(t *testing.T) {
		web := &fakeWeb{searchAvailable: true}
		model := &fakeModel{}
		model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
			for _, ev := range toolCallEvent("c"+string(rune('0'+call)), "web_search", `{"query":"x"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
		res := postChat(t, svc, map[string]any{
			"model":    "m",
			"maxSteps": 3,
			"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
		}, nil)
		if res.status != http.StatusOK {
			t.Fatalf("status = %d body=%s", res.status, res.body)
		}
		finish, ok := lastEventOf(res.events, "finish")
		if !ok || finish.Data["reason"] != "max-steps" {
			t.Fatalf("finish = %+v ok=%v", finish, ok)
		}
		if model.callCount() != 3 || web.searchCalls.Load() != 3 {
			t.Fatalf("model calls=%d tool calls=%d, want 3/3", model.callCount(), web.searchCalls.Load())
		}
	})
	t.Run("caps at 32", func(t *testing.T) {
		web := &fakeWeb{searchAvailable: true}
		model := &fakeModel{}
		model.fn = func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
			for _, ev := range toolCallEvent("c", "web_search", `{"query":"x"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
		res := postChat(t, svc, map[string]any{
			"model":    "m",
			"maxSteps": 999,
			"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
		}, nil)
		if res.status != http.StatusOK {
			t.Fatalf("status = %d body=%s", res.status, res.body)
		}
		finish, _ := lastEventOf(res.events, "finish")
		if finish.Data["reason"] != "max-steps" {
			t.Fatalf("finish reason = %v", finish.Data["reason"])
		}
		if model.callCount() != 32 {
			t.Fatalf("model calls = %d, want cap 32", model.callCount())
		}
	})
}

func TestChatStreamToolErrorContinues(t *testing.T) {
	t.Run("tool isError result", func(t *testing.T) {
		web := &fakeWeb{
			searchAvailable: true,
			searchFn: func(context.Context, json.RawMessage) (string, bool) {
				return "boom", true
			},
		}
		model := &fakeModel{}
		model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
			if call == 1 {
				for _, ev := range toolCallEvent("bad", "web_search", `{"query":"x"}`) {
					_ = sink(ev)
				}
				return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
			}
			if !strings.Contains(string(body), "boom") {
				t.Errorf("second request missing error result: %s", body)
			}
			return textDeltaSink(sink, "recovered")
		}
		svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
		res := postChat(t, svc, map[string]any{
			"model":    "m",
			"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
		}, nil)
		if res.status != http.StatusOK {
			t.Fatalf("status = %d", res.status)
		}
		results := eventsOf(res.events, "tool_result")
		if len(results) != 1 || results[0].Data["isError"] != true || results[0].Data["result"] != "boom" {
			t.Fatalf("results = %v", results)
		}
		finish, _ := lastEventOf(res.events, "finish")
		if finish.Data["reason"] != "stop" || model.callCount() != 2 {
			t.Fatalf("finish=%v calls=%d", finish.Data, model.callCount())
		}
	})
	t.Run("unknown tool and malformed args become isError", func(t *testing.T) {
		web := &fakeWeb{searchAvailable: true}
		model := &fakeModel{}
		model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
			if call == 1 {
				for _, ev := range toolCallEvent("u", "ghost_tool", `{"a":1}`) {
					_ = sink(ev)
				}
				for _, ev := range toolCallEvent("p", "web_search", `{"q":`) {
					_ = sink(ev)
				}
				return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
			}
			return textDeltaSink(sink, "ok")
		}
		svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
		res := postChat(t, svc, map[string]any{
			"model":    "m",
			"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
		}, nil)
		if res.status != http.StatusOK {
			t.Fatalf("status = %d", res.status)
		}
		results := eventsOf(res.events, "tool_result")
		if len(results) != 2 {
			t.Fatalf("results = %v", results)
		}
		if results[0].Data["isError"] != true || !strings.Contains(results[0].Data["result"].(string), "unknown tool") {
			t.Fatalf("unknown tool result = %v", results[0].Data)
		}
		if results[1].Data["isError"] != true || !strings.Contains(results[1].Data["result"].(string), "invalid tool arguments") {
			t.Fatalf("malformed args result = %v", results[1].Data)
		}
		if web.searchCalls.Load() != 0 {
			t.Fatalf("tool executed with malformed args")
		}
		finish, _ := lastEventOf(res.events, "finish")
		if finish.Data["reason"] != "stop" {
			t.Fatalf("finish = %v", finish.Data)
		}
	})
}

func TestChatStreamValidationBeforeSSE(t *testing.T) {
	model := &fakeModel{}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: &fakeWeb{searchAvailable: true, fetchAvailable: true}}
	validMsg := []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}}}
	cases := []struct {
		name   string
		body   any
		status int
		want   string
	}{
		{"invalid json", `{`, http.StatusBadRequest, "invalid_request_error"},
		{"missing model", map[string]any{"messages": validMsg}, http.StatusBadRequest, "model is required"},
		{"unknown model", map[string]any{"model": "missing-model", "messages": validMsg}, http.StatusNotFound, "model not found"},
		{"tools unsupported", map[string]any{"model": "no-tools-model", "messages": validMsg}, http.StatusBadRequest, "does not support tool calling"},
		{"bad message role", map[string]any{"model": "m", "messages": []any{map[string]any{"role": "bogus", "content": []any{map[string]any{"type": "text", "text": "x"}}}}}, http.StatusBadRequest, "unsupported role"},
		{"empty messages content", map[string]any{"model": "m", "messages": []any{map[string]any{"role": "user", "content": []any{}}}}, http.StatusBadRequest, "non-empty"},
		{"bad execution mode", map[string]any{"model": "m", "executionMode": "weird", "messages": validMsg}, http.StatusBadRequest, "executionMode"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := postChat(t, svc, tc.body, nil)
			if res.status != tc.status {
				t.Fatalf("status = %d, want %d, body=%s", res.status, tc.status, res.body)
			}
			if ct := res.header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("content-type = %q, want JSON preflight error", ct)
			}
			if strings.Contains(string(res.body), "event: start") {
				t.Fatalf("preflight error leaked SSE stream: %s", res.body)
			}
			if !strings.Contains(string(res.body), tc.want) {
				t.Fatalf("body = %s, want %q", res.body, tc.want)
			}
		})
	}
	if model.callCount() != 0 {
		t.Fatalf("model called %d times during preflight rejections", model.callCount())
	}
}

func TestChatStreamCredentialsScrubbedFromSSEHistoryAndLogs(t *testing.T) {
	const secret = "top-secret-123"
	web := &fakeWeb{
		searchAvailable: true,
		searchFn: func(context.Context, json.RawMessage) (string, bool) {
			return "tool saw " + secret, false
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			_ = sink(ir.Event{Kind: ir.KText, Text: "model leaks " + secret})
			for _, ev := range toolCallEvent("c1", "web_search", `{"query":"`+secret+`"}`) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if strings.Contains(string(body), secret) {
			t.Errorf("second model request contains secret: %s", body)
		}
		return sink(ir.Event{Kind: ir.KError, Text: "upstream failed with " + secret})
	}
	log, logs := newTestLogger()
	svc := &Service{
		Models:           model,
		Admin:            &fakeAdmin{info: map[string]ModelInfo{"m": {Exists: true, SupportsTools: true}}},
		WebAccess:        web,
		Logger:           log,
		CredentialValues: func(context.Context) []string { return []string{secret} },
	}
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d body=%s", res.status, res.body)
	}
	if strings.Contains(string(res.body), secret) {
		t.Fatalf("SSE body leaked secret: %s", res.body)
	}
	if strings.Contains(logs.String(), secret) {
		t.Fatalf("logs leaked secret: %s", logs.String())
	}
	texts := eventsOf(res.events, "text_delta")
	if len(texts) != 1 || !strings.Contains(texts[0].Data["delta"].(string), "[redacted]") {
		t.Fatalf("text_delta not scrubbed: %v", texts)
	}
	calls := eventsOf(res.events, "tool_call")
	if len(calls) != 1 || !strings.Contains(string(calls[0].Raw), "[redacted]") {
		t.Fatalf("tool_call args not scrubbed: %v", calls)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 1 || !strings.Contains(results[0].Data["result"].(string), "[redacted]") {
		t.Fatalf("tool_result not scrubbed: %v", results)
	}
	errEvents := eventsOf(res.events, "error")
	if len(errEvents) != 1 || !strings.Contains(errEvents[0].Data["message"].(string), "[redacted]") {
		t.Fatalf("error event not scrubbed: %v", errEvents)
	}

	// Preflight errors that echo the model name are scrubbed too.
	secretModelRes := postChat(t, svc, map[string]any{
		"model":    secret,
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}}},
	}, nil)
	if secretModelRes.status != http.StatusNotFound {
		t.Fatalf("secret-model preflight status = %d", secretModelRes.status)
	}
	if strings.Contains(string(secretModelRes.body), secret) {
		t.Fatalf("preflight error leaked secret: %s", secretModelRes.body)
	}
}

func TestChatStreamToolTimeoutIsolated(t *testing.T) {
	web := &fakeWeb{
		searchAvailable: true,
		fetchAvailable:  true,
		searchFn: func(ctx context.Context, _ json.RawMessage) (string, bool) {
			<-ctx.Done()
			return ctx.Err().Error(), true
		},
		fetchFn: func(context.Context, json.RawMessage) (string, bool) {
			return "fast-ok", false
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, body []byte, _ map[string][]string, sink func(ir.Event) error) error {
		if call == 1 {
			for _, ev := range append(toolCallEvent("slow", "web_search", `{"query":"x"}`), toolCallEvent("fast", "web_fetch", `{"url":"https://x"}`)...) {
				_ = sink(ev)
			}
			return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
		}
		if !strings.Contains(string(body), "fast-ok") || !strings.Contains(string(body), "timed out") {
			t.Errorf("second request missing mixed results: %s", body)
		}
		return textDeltaSink(sink, "continued")
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web, ToolTimeout: 30 * time.Millisecond}
	started := time.Now()
	res := postChat(t, svc, map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "go"}}}},
	}, nil)
	if res.status != http.StatusOK {
		t.Fatalf("status = %d body=%s", res.status, res.body)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("timeout not isolated, elapsed=%v", elapsed)
	}
	results := eventsOf(res.events, "tool_result")
	if len(results) != 2 {
		t.Fatalf("results = %v", results)
	}
	if results[0].Data["isError"] != true || !strings.Contains(results[0].Data["result"].(string), "timed out") {
		t.Fatalf("timed out result = %v", results[0].Data)
	}
	if results[1].Data["isError"] != false || results[1].Data["result"] != "fast-ok" {
		t.Fatalf("fast result = %v", results[1].Data)
	}
	finish, _ := lastEventOf(res.events, "finish")
	if finish.Data["reason"] != "stop" {
		t.Fatalf("finish = %v", finish.Data)
	}
}

func TestChatStreamModelCancellationPropagates(t *testing.T) {
	modelStarted := make(chan struct{})
	modelCtxErr := make(chan error, 1)
	model := &fakeModel{}
	model.fn = func(ctx context.Context, _ int, _ []byte, _ map[string][]string, _ func(ir.Event) error) error {
		close(modelStarted)
		<-ctx.Done()
		modelCtxErr <- ctx.Err()
		return ctx.Err()
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}}
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "http://example.test/admin/chat/stream",
		strings.NewReader(`{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"go"}]}]}`))
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		svc.ServeHTTP(rec, req)
		close(done)
	}()
	select {
	case <-modelStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("model call did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeHTTP did not return after cancel")
	}
	if err := <-modelCtxErr; err == nil {
		t.Fatal("model context not canceled")
	}
	events := parseSSE(t, rec.Body.Bytes())
	finish, ok := lastEventOf(events, "finish")
	if !ok || finish.Data["reason"] != "cancelled" {
		t.Fatalf("finish = %+v ok=%v events=%s", finish, ok, rec.Body.String())
	}
}

type fakePluginOps struct {
	mu          sync.Mutex
	plugins     []PluginSnapshot
	reloadFn    func(ctx context.Context, id string) (PluginSnapshot, error)
	reloadCalls atomicInt32
}

type atomicInt32 struct{ v int }

func (a *atomicInt32) add() { a.v++ }

func (f *fakePluginOps) List(context.Context) ([]PluginSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]PluginSnapshot(nil), f.plugins...), nil
}

func (f *fakePluginOps) Reload(ctx context.Context, id string) (PluginSnapshot, error) {
	f.mu.Lock()
	f.reloadCalls.v++
	f.mu.Unlock()
	if f.reloadFn != nil {
		return f.reloadFn(ctx, id)
	}
	return PluginSnapshot{ID: id, State: "active"}, nil
}

func TestChatStreamToolCancellationPropagatesToTool(t *testing.T) {
	toolStarted := make(chan struct{})
	toolCanceled := make(chan struct{})
	web := &fakeWeb{
		searchAvailable: true,
		searchFn: func(ctx context.Context, _ json.RawMessage) (string, bool) {
			close(toolStarted)
			<-ctx.Done()
			close(toolCanceled)
			return ctx.Err().Error(), true
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, call int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		for _, ev := range toolCallEvent("c", "web_search", `{"query":"x"}`) {
			_ = sink(ev)
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, WebAccess: web}
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "http://example.test/admin/chat/stream",
		strings.NewReader(`{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"go"}]}]}`))
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		svc.ServeHTTP(rec, req)
		close(done)
	}()
	select {
	case <-toolStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("tool did not start")
	}
	cancel()
	select {
	case <-toolCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("tool context not canceled")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeHTTP did not return after tool cancel")
	}
	events := parseSSE(t, rec.Body.Bytes())
	finish, ok := lastEventOf(events, "finish")
	if !ok || finish.Data["reason"] != "cancelled" {
		t.Fatalf("finish = %+v ok=%v body=%s", finish, ok, rec.Body.String())
	}
	if model.callCount() != 1 {
		t.Fatalf("model calls = %d, want 1 (cancelled loop must not continue)", model.callCount())
	}
}

func TestChatStreamPluginReloadCancellationPropagates(t *testing.T) {
	toolStarted := make(chan struct{})
	toolCanceled := make(chan struct{})
	plugins := &fakePluginOps{
		reloadFn: func(ctx context.Context, id string) (PluginSnapshot, error) {
			close(toolStarted)
			<-ctx.Done()
			close(toolCanceled)
			return PluginSnapshot{}, ctx.Err()
		},
	}
	model := &fakeModel{}
	model.fn = func(_ context.Context, _ int, _ []byte, _ map[string][]string, sink func(ir.Event) error) error {
		for _, ev := range toolCallEvent("r", "plugin_reload", `{"plugin_id":"demo"}`) {
			_ = sink(ev)
		}
		return sink(ir.Event{Kind: ir.KStop, Stop: "tool_calls"})
	}
	svc := &Service{Models: model, Admin: &fakeAdmin{}, Plugins: plugins}
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodPost, "http://example.test/admin/chat/stream",
		strings.NewReader(`{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"go"}]}]}`))
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		svc.ServeHTTP(rec, req)
		close(done)
	}()
	select {
	case <-toolStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("plugin reload did not start")
	}
	cancel()
	select {
	case <-toolCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("plugin reload context not canceled")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeHTTP did not return after cancel")
	}
	events := parseSSE(t, rec.Body.Bytes())
	finish, ok := lastEventOf(events, "finish")
	if !ok || finish.Data["reason"] != "cancelled" {
		t.Fatalf("finish = %+v ok=%v body=%s", finish, ok, rec.Body.String())
	}
}
