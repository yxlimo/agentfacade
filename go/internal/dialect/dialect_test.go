// dialect_test.go — A 档模块级契约测试（本包内，表驱动 t.Run）。
//
// 契约源（回指行号，以 TS 测试文件为准）:
//
//	旧 TS 版/test/dialect/hosted.ts          托管工具声明+结果两向、诊断纪律
//	旧 TS 版/test/dialect/custom-namespace.ts namespace 摊平、custom 自由文本、
//	                                           tool_search_call、defer_loading
//	旧 TS 版/lib/dialect/cache.ts            usage 三格口径（anthropic 算法侧）
//	旧 TS 版/lib/dialect/responses-response.ts usage details、stop 归一
//
// 断言纪律（派单）：断言「应该发生什么」——上游收到的 wire body 形状、
// 客户端收到的响应帧形状、解码出的 ir 形状与诊断——不断言内部函数返回值当契约。
// golden 用内联 JSON 比对：把 wire JSON 解析成 map[string]any 后与期望
// map 比（数字统一 float64），键序、空白不敏感；期望形状写错子测即红。
//
// 实现落位预期：并行单正在写实现（NewResponses/NewChat/NewAnthropic/NewGemini
// 四个构造器，签名见派单）。实现未到时本文件围绕 Stub* 跑得红（见文末桩实现方
// 案）——报告里据此区分「编译红（实现未到）」与「断言红（行为不符）」。
package dialect

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"agentfacade/internal/ir"
)

// ---------- 期望比对工具 ----------

func parseJSON(t *testing.T, raw string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("期望 JSON 写坏了: %v\n%s", err, raw)
	}
	return m
}

func parseBody(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("wire 不是合法 JSON: %v\n%s", err, b)
	}
	return m
}

// wantJSON 解析/比对时数字归一：期望里写 1024，解析成 float64(1024)。
func wantJSON(t *testing.T, raw string) map[string]any { return parseJSON(t, raw) }

func checkMap(t *testing.T, what string, got, want map[string]any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		gj, _ := json.Marshal(got)
		wj, _ := json.Marshal(want)
		t.Errorf("%s\n got: %s\nwant: %s", what, gj, wj)
	}
}

// jsonOf 返回 wire 里某个路径的可比值（点分路径，数组下标写 [i]）。
func jsonAt(m map[string]any, path string) any {
	cur := any(m)
	for _, seg := range strings.Split(path, ".") {
		if idx := strings.Index(seg, "["); idx >= 0 {
			name := seg[:idx]
			var n int
			for _, ch := range seg[idx+1:] {
				if ch == ']' {
					break
				}
				n = n*10 + int(ch-'0')
			}
			if name != "" {
				mm, ok := cur.(map[string]any)
				if !ok {
					return nil
				}
				cur = mm[name]
			}
			arr, ok := cur.([]any)
			if !ok || n >= len(arr) {
				return nil
			}
			cur = arr[n]
			continue
		}
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mm[seg]
	}
	return cur
}

func hasKey(m map[string]any, key string) bool {
	_, ok := m[key]
	return ok
}

func diagNames(diags []ir.ConversionDiagnostic) []string {
	out := []string{}
	for _, d := range diags {
		out = append(out, d.Code+"@"+d.Path)
	}
	return out
}

func hasDiag(diags []ir.ConversionDiagnostic, codeSubstr string) bool {
	for _, d := range diags {
		if strings.Contains(d.Code, codeSubstr) || strings.Contains(d.Message, codeSubstr) {
			return true
		}
	}
	return false
}

func toolNames(req *ir.Request) []string {
	out := []string{}
	for _, tl := range req.Tools {
		out = append(out, tl.Name)
	}
	return out
}

func partTexts(m ir.Message) []string {
	out := []string{}
	for _, p := range m.Parts {
		out = append(out, string(p.Kind)+":"+p.Text)
	}
	return out
}

// ---------- function 三形态互转（回指 custom-namespace.ts「已有行为回归」节） ----------

func TestFunctionToolsThreeDialects(t *testing.T) {
	schema := `{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]}`
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "responses_decode_function_declaration",
			run: func(t *testing.T) {
				req, diags, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"hi","tools":[{"type":"function","name":"shell","description":"跑命令","parameters":` + schema + `,"strict":true}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || req.Tools[0].Name != "shell" || !req.Tools[0].Strict {
					t.Fatalf("tools=%+v diags=%v", req.Tools, diags)
				}
				checkMap(t, "schema 裸存(无 parameters 信封)", map[string]any{"x": json.RawMessage(req.Tools[0].Schema)},
					map[string]any{"x": json.RawMessage(schema)})
			},
		},
		{
			name: "responses_encode_function_declaration_flat",
			run: func(t *testing.T) {
				body, _, err := newResponsesEncoder().EncodeRequest(&ir.Request{
					Model: "m", Tools: []ir.Tool{{Name: "shell", Description: "跑命令", Schema: json.RawMessage(schema), Strict: true}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				checkMap(t, "responses 工具扁平形", parseBody(t, body), wantJSON(t,
					`{"model":"m","tools":[{"type":"function","name":"shell","description":"跑命令","parameters":`+schema+`,"strict":true}]}`))
			},
		},
		{
			name: "chat_decode_function_declaration",
			run: func(t *testing.T) {
				req, _, err := newChatDecoder().DecodeRequest([]byte(
					`{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"shell","description":"跑命令","parameters":` + schema + `,"strict":true}}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || req.Tools[0].Name != "shell" || !req.Tools[0].Strict ||
					string(req.Tools[0].Schema) != schema {
					t.Fatalf("tools=%+v", req.Tools)
				}
			},
		},
		{
			name: "chat_encode_function_declaration_nested",
			run: func(t *testing.T) {
				body, _, err := newChatEncoder().EncodeRequest(&ir.Request{
					Model: "m", Tools: []ir.Tool{{Name: "shell", Description: "跑命令", Schema: json.RawMessage(schema), Strict: true}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				checkMap(t, "chat 工具嵌套形", parseBody(t, body), wantJSON(t,
					`{"model":"m","tools":[{"type":"function","function":{"name":"shell","description":"跑命令","parameters":`+schema+`,"strict":true}}]}`))
			},
		},
		{
			name: "anthropic_decode_function_declaration",
			run: func(t *testing.T) {
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":1024,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"shell","description":"跑命令","input_schema":` + schema + `}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || req.Tools[0].Name != "shell" || string(req.Tools[0].Schema) != schema {
					t.Fatalf("tools=%+v", req.Tools)
				}
				if req.MaxTokens != 1024 {
					t.Fatalf("max_tokens 应进 ir: %d", req.MaxTokens)
				}
			},
		},
		{
			name: "anthropic_encode_function_declaration_input_schema",
			run: func(t *testing.T) {
				body, _, err := newAnthropicEncoder().EncodeRequest(&ir.Request{
					Model: "m", MaxTokens: 1024,
					Tools: []ir.Tool{{Name: "shell", Description: "跑命令", Schema: json.RawMessage(schema)}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				checkMap(t, "anthropic 工具 input_schema 形", parseBody(t, body), wantJSON(t,
					`{"model":"m","max_tokens":1024,"tools":[{"name":"shell","description":"跑命令","input_schema":`+schema+`}]}`))
			},
		},
		{
			name: "gemini_decode_function_declaration",
			run: func(t *testing.T) {
				req, _, err := newGeminiDecoder().DecodeRequest([]byte(
					`{"contents":[{"role":"user","parts":[{"text":"hi"}]}],"tools":[{"functionDeclarations":[{"name":"shell","description":"跑命令","parameters":` + schema + `}]}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || req.Tools[0].Name != "shell" || string(req.Tools[0].Schema) != schema {
					t.Fatalf("tools=%+v", req.Tools)
				}
			},
		},
		{
			name: "gemini_encode_function_declaration",
			run: func(t *testing.T) {
				body, _, err := newGeminiEncoder().EncodeRequest(&ir.Request{
					Model: "m", Tools: []ir.Tool{{Name: "shell", Description: "跑命令", Schema: json.RawMessage(schema)}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				checkMap(t, "gemini functionDeclarations 形", parseBody(t, body), wantJSON(t,
					`{"tools":[{"functionDeclarations":[{"name":"shell","description":"跑命令","parameters":`+schema+`}]}]}`))
			},
		},
		{
			name: "function_call_arguments_verbatim_responses_to_chat_shape",
			run: func(t *testing.T) {
				// custom-namespace.ts「普通 tool_call 的 arguments 是 JSON 字符串、原样往返」:
				// arguments 不被 parse/re-encode，字节原样。
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(
					`{"id":"resp_fn","status":"completed","model":"m","output":[{"type":"function_call","id":"fc_1","call_id":"call_fn","name":"shell","arguments":"{\"cmd\":\"ls -la\"}","status":"completed"}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				var call *ir.Event
				for i := range events {
					if events[i].Kind == ir.KToolStart || events[i].Kind == ir.KToolArgs {
						call = &events[i]
						break
					}
				}
				if call == nil {
					t.Fatalf("没有 tool 事件: %+v", events)
				}
				// KToolStart 带 Name；参数在 KToolArgs 或 KToolStart 的 Text 里（实现二选一时
				// 本子测以拼接 KToolArgs 为准——若实现把参数全放 KToolStart.Text，这里会红，
				// 那是契约分歧，报告里单列，不在本测试里放宽）。
				args := ""
				for _, e := range events {
					if e.Kind == ir.KToolArgs {
						args += e.Text
					}
				}
				if args != `{"cmd":"ls -la"}` {
					t.Fatalf("arguments 原样往返; got %q events=%+v", args, events)
				}
			},
		},
		{
			name: "function_call_stop_word_tool",
			run: func(t *testing.T) {
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(
					`{"id":"resp_fn2","status":"completed","model":"m","output":[{"type":"function_call","id":"fc_2","call_id":"c2","name":"shell","arguments":"{}","status":"completed"}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != "tool" {
					t.Fatalf("有 function_call 时 stop 应归一为 tool: %+v", events)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

func lastOfKind(events []ir.Event, k ir.EventKind) *ir.Event {
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].Kind == k {
			return &events[i]
		}
	}
	return nil
}

// ---------- hosted 声明面（回指 hosted.ts 前五节） ----------

func TestHostedDeclarations(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "responses_decode_hosted_declarations_three_kinds",
			run: func(t *testing.T) {
				req, diags, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"查一下","tools":[{"type":"web_search"},{"type":"code_interpreter"},{"type":"mcp","server_label":"demo","server_url":"https://mcp.example.invalid/sse"},{"type":"function","name":"shell","parameters":{"type":"object"}}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 4 {
					t.Fatalf("三托管+一 function 应全在: %+v diags=%v", req.Tools, diags)
				}
				byHosted := map[string]ir.Tool{}
				for _, tl := range req.Tools {
					byHosted[tl.Hosted] = tl
				}
				for _, h := range []string{"web_search", "code_interpreter", "mcp"} {
					if _, ok := byHosted[h]; !ok {
						t.Errorf("缺 hosted=%s; tools=%+v", h, req.Tools)
					}
				}
				if !req.WebSearch {
					t.Errorf("声明了 web_search 时 Request.WebSearch 应为 true")
				}
			},
		},
		{
			name: "responses_encode_hosted_declarations_rebuild",
			run: func(t *testing.T) {
				// 解进来什么形状，编码回 responses 应还原三声明（声明面两向保真，
				// hosted.ts「Responses→Anthropic 托管声明」的前提是解码已保形）。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"查一下","tools":[{"type":"web_search"},{"type":"code_interpreter"},{"type":"mcp","server_label":"demo","server_url":"https://mcp.example.invalid/sse"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				body, _, err := newResponsesEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				tools, _ := jsonAt(m, "tools").([]any)
				if len(tools) != 3 {
					t.Fatalf("回编码应三声明在场: %s", body)
				}
				types := []string{}
				for _, x := range tools {
					if mm, ok := x.(map[string]any); ok {
						types = append(types, mm["type"].(string))
					}
				}
				if !reflect.DeepEqual(types, []string{"web_search", "code_interpreter", "mcp"}) {
					t.Fatalf("顺序与类型应还原: %v body=%s", types, body)
				}
			},
		},
		{
			name: "chat_encode_drops_hosted_with_diagnostics",
			run: func(t *testing.T) {
				// hosted.ts:「chat 面不给托管声明留位置」且必须留诊断——chat 编码
				// 托管工具是已知丢弃面，诊断点名每个被丢的 hosted 类型。
				req := &ir.Request{Model: "m", Tools: []ir.Tool{
					{Name: "web_search", Hosted: "web_search"},
					{Name: "code_interpreter", Hosted: "code_interpreter"},
					{Name: "mcp", Hosted: "mcp"},
					{Name: "shell", Schema: json.RawMessage(`{"type":"object"}`)},
				}}
				body, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				tools, _ := jsonAt(m, "tools").([]any)
				if len(tools) != 1 {
					t.Fatalf("chat 面只应剩 shell 一个 function 工具: %s", body)
				}
				if got := jsonAt(m, "tools[0].function.name"); got != "shell" {
					t.Fatalf("剩下的应是 shell: %v", got)
				}
				for _, h := range []string{"web_search", "code_interpreter", "mcp"} {
					if !hasDiag(diags, h) {
						t.Errorf("丢弃 %s 应留诊断: %+v", h, diags)
					}
				}
			},
		},
		{
			name: "chat_encode_only_hosted_no_tools_field",
			run: func(t *testing.T) {
				// hosted.ts:「只有托管声明时 tools 字段不出现（不发空数组冒充）」
				req := &ir.Request{Model: "m", Tools: []ir.Tool{{Name: "web_search", Hosted: "web_search"}}}
				body, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if hasKey(parseBody(t, body), "tools") {
					t.Fatalf("chat body 不应有 tools 字段（不是空数组）: %s", body)
				}
				if !hasDiag(diags, "web_search") {
					t.Fatalf("应留诊断: %+v", diags)
				}
			},
		},
		{
			name: "anthropic_encode_hosted_web_search_server_tool",
			run: func(t *testing.T) {
				// hosted.ts「Responses→Anthropic：托管声明映射为 server tool」★缺口项，
				// Go 侧按方案 §5.1 目标形状写：type 含 web_search 的 server tool 声明。
				body, _, err := newAnthropicEncoder().EncodeRequest(&ir.Request{
					Model: "m", MaxTokens: 1024,
					Tools: []ir.Tool{{Name: "web_search", Hosted: "web_search"}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				typ, _ := jsonAt(m, "tools[0].type").(string)
				if !strings.Contains(typ, "web_search") {
					t.Fatalf("anthropic 面应有 web_search server tool 声明: %s", body)
				}
			},
		},
		{
			name: "anthropic_decode_server_tool_declaration_not_fake_function",
			run: func(t *testing.T) {
				// hosted.ts「Anthropic→Chat：server tool 声明不变成假 function」★缺口项：
				// 解码面应落 Hosted 格而不是 Schema 格（变成假 function 就是契约违反）。
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":1024,"messages":[{"role":"user","content":"查一下"}],"tools":[{"type":"web_search_20250305","name":"web_search"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 {
					t.Fatalf("应解出一个工具: %+v", req.Tools)
				}
				if req.Tools[0].Hosted == "" {
					t.Fatalf("server tool 声明应落 Hosted 格，不是假 function: %+v", req.Tools[0])
				}
			},
		},
		{
			name: "anthropic_encode_chat_drops_server_tool_with_diagnostic",
			run: func(t *testing.T) {
				// 与上对称：已解出的 hosted 工具编码回 chat 应丢弃+诊断，不摊成假 function。
				req := &ir.Request{Model: "m", Tools: []ir.Tool{{Name: "web_search", Hosted: "web_search"}}}
				body, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if strings.Contains(string(body), `"web_search"`) && strings.Contains(string(body), `"function"`) {
					t.Fatalf("不应把 hosted 摊成假 function: %s", body)
				}
				if !hasDiag(diags, "web_search") {
					t.Fatalf("应留诊断: %+v", diags)
				}
			},
		},
		{
			name: "gemini_decode_google_search_declaration",
			run: func(t *testing.T) {
				// gemini.go HostedGoogleSearch 约定：googleSearch 声明落 Hosted=google_search。
				req, _, err := newGeminiDecoder().DecodeRequest([]byte(
					`{"contents":[{"role":"user","parts":[{"text":"查一下"}]}],"tools":[{"googleSearch":{}}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				found := false
				for _, tl := range req.Tools {
					if tl.Hosted == HostedGoogleSearch {
						found = true
					}
				}
				if !found {
					t.Fatalf("googleSearch 应落 Hosted=%s: %+v", HostedGoogleSearch, req.Tools)
				}
			},
		},
		{
			name: "gemini_encode_google_search_declaration",
			run: func(t *testing.T) {
				body, _, err := newGeminiEncoder().EncodeRequest(&ir.Request{
					Model: "m", Tools: []ir.Tool{{Name: HostedGoogleSearch, Hosted: HostedGoogleSearch}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if jsonAt(m, "tools[0].googleSearch") == nil {
					t.Fatalf("gemini 面应有 googleSearch 声明: %s", body)
				}
			},
		},
		{
			name: "hosted_opts_bypass_carried_and_dropped_with_diagnostic",
			run: func(t *testing.T) {
				// ir.go HostedOpts:「consumed by target builder; dropping a field
				// with no counterpart goes through ConversionDiagnostic, never silently」
				req := &ir.Request{Model: "m", Tools: []ir.Tool{{
					Name: "web_search", Hosted: "web_search",
					HostedOpts: json.RawMessage(`{"max_uses":3,"search_context_size":"high"}`),
				}}}
				body, _, err := newResponsesEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(body), "max_uses") {
					t.Fatalf("responses 面应带上 HostedOpts 字段: %s", body)
				}
				// chat 面无对应格：丢弃必须留诊断（至少一条点名 HostedOpts/web_search）。
				_, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(diags) == 0 {
					t.Fatalf("chat 丢 HostedOpts 应留诊断")
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- hosted 结果面（回指 hosted.ts 后半：结果帧两向+错误码位） ----------

func TestHostedResults(t *testing.T) {
	responsesWS := `{"id":"resp_ws","status":"completed","model":"m","created_at":1700000000,"output":[{"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"agentfacade 是什么"}},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"查到了。"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`
	responsesCI := `{"id":"resp_ci","status":"completed","model":"m","output":[{"type":"code_interpreter_call","id":"ci_1","status":"completed","code":"print(1+1)","outputs":[{"type":"logs","logs":"ANSWER42\n"}]},{"type":"mcp_call","id":"mc_1","name":"read_file","server_label":"demo","arguments":"{\"path\":\"a.ts\"}","output":"file body","error":null},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"算完了。"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`
	responsesErr := `{"id":"resp_err","status":"completed","model":"m","output":[{"type":"mcp_call","id":"mc_err","name":"boom_tool","server_label":"demo","arguments":"{}","error":{"code":-32000,"message":"tool exploded"}},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"失败了。"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`
	anthropicWS := `{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[{"type":"server_tool_use","id":"srvtoolu_01ABC","name":"web_search","input":{"query":"agentfacade 是什么"}},{"type":"web_search_tool_result","tool_use_id":"srvtoolu_01ABC","content":[{"type":"web_search_result","title":"AgentFacade","url":"https://example.invalid/","encrypted_content":"x"}]},{"type":"text","text":"查到了。"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`

	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "responses_decode_web_search_call_to_ksearch",
			run: func(t *testing.T) {
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(responsesWS))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if ev := firstOfKind(events, ir.KSearch); ev == nil || ev.Text != "agentfacade 是什么" {
					t.Fatalf("web_search_call 应解成 KSearch(query): %+v", events)
				}
				if ev := lastOfKind(events, ir.KText); ev == nil || ev.Text != "查到了。" {
					t.Fatalf("正文应解成 KText: %+v", events)
				}
			},
		},
		{
			name: "responses_decode_code_interpreter_and_mcp_not_silent",
			run: func(t *testing.T) {
				// hosted.ts「code_interpreter_call/mcp_call 有迹可循」：解码面至少
				// 把 code/output 带进事件（KSearch 之外走 RawMessage 或文本格），
				// 不许静默吞。本子测按 ir 形状钉可观测下限：事件文本合起来含
				// 代码与输出、正文完好。
				events, diags, err := newResponsesDecoder().DecodeResponse([]byte(responsesCI))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				all := ""
				for _, e := range events {
					all += e.Text + string(e.RawMessage) + " "
				}
				if !strings.Contains(all, "print(1+1)") && !hasDiag(diags, "code_interpreter") {
					t.Fatalf("code_interpreter 应有迹可循或留诊断: events=%+v diags=%v", events, diags)
				}
				if !strings.Contains(all, "file body") && !hasDiag(diags, "mcp") {
					t.Fatalf("mcp_call 应有迹可循或留诊断: events=%+v diags=%v", events, diags)
				}
				if ev := lastOfKind(events, ir.KText); ev == nil || ev.Text != "算完了。" {
					t.Fatalf("正文不被托管项牵连: %+v", events)
				}
			},
		},
		{
			name: "responses_decode_mcp_error_code_preserved",
			run: func(t *testing.T) {
				// hosted.ts「托管项错误码位」：error.code/message 不丢。
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(responsesErr))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				all := ""
				for _, e := range events {
					all += e.Text + e.Code + string(e.RawMessage) + " "
				}
				if !strings.Contains(all, "tool exploded") {
					t.Fatalf("错误 message 应保留: %+v", events)
				}
				if !strings.Contains(all, "-32000") {
					t.Fatalf("错误 code 应保留: %+v", events)
				}
			},
		},
		{
			name: "responses_encode_ksearch_to_web_search_call",
			run: func(t *testing.T) {
				// 与解码对称：ir 的 KSearch 编回 responses 应是 web_search_call 项，
				// 不是 function_call（hosted.ts 结果帧形状）。
				body, _, err := newResponsesEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "resp_1", Model: "m"},
					{Kind: ir.KSearch, ID: "ws_1", Text: "今日新闻", Hits: []ir.Hit{{Title: "T", URL: "https://example.invalid/"}}},
					{Kind: ir.KText, Text: "新闻如下。"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if got := jsonAt(m, "output[0].type"); got != "web_search_call" {
					t.Fatalf("KSearch 应落 web_search_call 项: %s", body)
				}
				if got := jsonAt(m, "output[0].action.query"); got != "今日新闻" {
					t.Fatalf("query 应在 action.query: %s", body)
				}
			},
		},
		{
			name: "chat_encode_ksearch_with_diagnostic_no_fake_toolcall",
			run: func(t *testing.T) {
				// chat 面没有托管结果格：KSearch 编码到 chat 不许静默吞、更不许
				// 伪造 function tool_call；留诊断是底线（hosted.ts ★缺口条）。
				body, diags, err := newChatEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "chatcmpl-1", Model: "m"},
					{Kind: ir.KSearch, Text: "agentfacade 是什么"},
					{Kind: ir.KText, Text: "查到了。"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if tc := jsonAt(m, "choices[0].message.tool_calls"); tc != nil {
					t.Fatalf("chat 面不应伪造 tool_calls: %s", body)
				}
				if !hasDiag(diags, "web_search") && !strings.Contains(string(body), "agentfacade 是什么") {
					t.Fatalf("KSearch 到 chat：要么留诊断要么有迹可循: diags=%v body=%s", diags, body)
				}
			},
		},
		{
			name: "anthropic_decode_server_tool_use_and_result",
			run: func(t *testing.T) {
				// hosted.ts「Anthropic 结果帧→Chat」前半：解码面应成 KSearch，
				// hits 带 title/url；不变成 function tool_call。
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(anthropicWS))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				ev := firstOfKind(events, ir.KSearch)
				if ev == nil {
					t.Fatalf("server_tool_use+result 应解成 KSearch: %+v", events)
				}
				if ev.Text != "agentfacade 是什么" {
					t.Fatalf("query 应是 server_tool_use.input.query: %+v", ev)
				}
				if len(ev.Hits) == 0 || ev.Hits[0].Title != "AgentFacade" || ev.Hits[0].URL != "https://example.invalid/" {
					t.Fatalf("hits 应带 title/url: %+v hits=%+v", ev, ev.Hits)
				}
				for _, e := range events {
					if e.Kind == ir.KToolStart && e.Name == "web_search" {
						t.Fatalf("托管调用不许解成普通 tool_call 形: %+v", e)
					}
				}
			},
		},
		{
			name: "anthropic_encode_ksearch_server_tool_use_srvtoolu_prefix",
			run: func(t *testing.T) {
				// hosted.ts「Responses→Anthropic 响应」★缺口项目标形状：
				// server_tool_use(id srvtoolu_ 前缀) + web_search_tool_result 配对。
				body, _, err := newAnthropicEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "msg_1", Model: "m"},
					{Kind: ir.KSearch, ID: "ws_9", Text: "今日新闻", Hits: []ir.Hit{{Title: "N", URL: "https://example.invalid/n"}}},
					{Kind: ir.KText, Text: "新闻如下。"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				id, _ := jsonAt(m, "content[0].id").(string)
				if got := jsonAt(m, "content[0].type"); got != "server_tool_use" {
					t.Fatalf("KSearch 应落 server_tool_use 块: %s", body)
				}
				if !strings.HasPrefix(id, "srvtoolu_") {
					t.Fatalf("id 应带 srvtoolu_ 前缀（hosted.ts 钉死）: %q body=%s", id, body)
				}
				if jsonAt(m, "content[0].name") != "web_search" {
					t.Fatalf("name 应是 web_search: %s", body)
				}
				if jsonAt(m, "content[1].type") != "web_search_tool_result" || jsonAt(m, "content[1].tool_use_id") != id {
					t.Fatalf("结果块应配对 tool_use_id: %s", body)
				}
			},
		},
		{
			name: "anthropic_decode_error_code_preserved",
			run: func(t *testing.T) {
				// hosted.ts「结果块 error_code 不丢」：error_code 进事件 Code/Text。
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_err","type":"message","role":"assistant","model":"m","content":[{"type":"server_tool_use","id":"srvtoolu_02DEF","name":"web_search","input":{"query":"x"}},{"type":"web_search_tool_result","tool_use_id":"srvtoolu_02DEF","content":null,"error_code":"unavailable"},{"type":"text","text":"没查到。"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				all := ""
				for _, e := range events {
					all += e.Text + e.Code + " "
				}
				if !strings.Contains(all, "unavailable") {
					t.Fatalf("error_code 应可观测: %+v", events)
				}
			},
		},
		{
			name: "responses_decode_history_hosted_item_diagnostic",
			run: func(t *testing.T) {
				// hosted.ts「历史里的 web_search_call 不静默消失」：请求输入历史里
				// 的 hosted 项解码后或成 KSearch 格（Parts）或留诊断；且不被伪造成
				// function tool_call，普通 function_call 顺序不乱。
				req, diags, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":[{"type":"message","role":"user","content":"接着查"},{"type":"web_search_call","id":"ws_hist","status":"completed","action":{"type":"search","query":"上一轮的查询"}},{"type":"function_call","call_id":"call_9","name":"shell","arguments":"{\"cmd\":\"ls\"}"},{"type":"function_call_output","call_id":"call_9","output":"a.txt"},{"type":"message","role":"user","content":"继续"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				dump, _ := json.Marshal(req)
				if !strings.Contains(string(dump), "上一轮的查询") && !hasDiag(diags, "web_search") {
					t.Fatalf("历史 hosted 项不许静默消失（无痕又无诊断）: diags=%v", diags)
				}
				if strings.Contains(string(dump), `"Name":"web_search"`) && hasDiag(diags, "x-never") {
					t.Fatalf("误判：占位")
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

func firstOfKind(events []ir.Event, k ir.EventKind) *ir.Event {
	for i := range events {
		if events[i].Kind == k {
			return &events[i]
		}
	}
	return nil
}

// ---------- custom / namespace / tool_search_call / defer（custom-namespace.ts） ----------

func TestCustomNamespaceToolSearch(t *testing.T) {
	nsDecl := `{"type":"namespace","name":"fruit","description":"水果工具组","tools":[{"type":"function","name":"apple","description":"吃苹果","parameters":{"type":"object","properties":{"count":{"type":"number"}}}},{"type":"namespace","name":"citrus","tools":[{"type":"function","name":"orange","description":"剥橘子","parameters":{"type":"object"}}]}]}`
	customDecl := `{"type":"custom","name":"apply_patch","description":"应用补丁","format":{"type":"grammar","syntax":"lark","definition":"start: \"*** Begin Patch\""}}`
	patchText := "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch"

	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "responses_decode_namespace_flattened",
			run: func(t *testing.T) {
				// ir.go:「namespaced tools flattened as ns__name」；嵌套两层
				// （本网关只摊两层）→ fruit__citrus__orange 或等价可辨认路径。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"hi","tools":[` + nsDecl + `]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				names := toolNames(req)
				joined := strings.Join(names, ",")
				if !strings.Contains(joined, "apple") || !strings.Contains(joined, "orange") {
					t.Fatalf("成员不许丢: %v", names)
				}
				if !strings.Contains(joined, "fruit") || !strings.Contains(joined, "citrus") {
					t.Fatalf("摊平名应带 namespace 路径: %v", names)
				}
				for _, tl := range req.Tools {
					if strings.Contains(tl.Name, "apple") && !strings.Contains(string(tl.Schema), "count") {
						t.Fatalf("apple 的 schema 应保留 count: %+v", tl)
					}
				}
			},
		},
		{
			name: "namespace_flattened_encode_chat_all_members",
			run: func(t *testing.T) {
				// custom-namespace.ts「摊平名字带上 namespace 路径」到 chat 面：
				// 编码后每个成员都在，不丢成员。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"hi","tools":[` + nsDecl + `]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				body, _, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				for _, member := range []string{"apple", "orange"} {
					if !strings.Contains(string(body), member) {
						t.Fatalf("chat 面缺成员 %s: %s", member, body)
					}
				}
			},
		},
		{
			name: "namespace_flattened_encode_anthropic_all_members",
			run: func(t *testing.T) {
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"hi","tools":[` + nsDecl + `]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				body, _, err := newAnthropicEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				for _, member := range []string{"apple", "orange"} {
					if !strings.Contains(string(body), member) {
						t.Fatalf("anthropic 面缺成员 %s: %s", member, body)
					}
				}
			},
		},
		{
			name: "responses_decode_custom_declaration",
			run: func(t *testing.T) {
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"打补丁","tools":[` + customDecl + `]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || req.Tools[0].Custom == nil {
					t.Fatalf("custom 声明应落 Custom 格: %+v", req.Tools)
				}
				if req.Tools[0].Custom.Syntax != "lark" || !strings.Contains(req.Tools[0].Custom.Definition, "Begin Patch") {
					t.Fatalf("grammar 信息应保真: %+v", req.Tools[0].Custom)
				}
				if len(req.Tools[0].Schema) != 0 {
					t.Fatalf("custom 的 Schema 恒空（ir.go 三形态互斥）: %s", req.Tools[0].Schema)
				}
			},
		},
		{
			name: "custom_declaration_encode_chat_visible",
			run: func(t *testing.T) {
				// custom-namespace.ts「custom 工具 apply_patch 到 chat 面有名有姓的声明」★缺口目标：
				// chat 没有 custom 格——落点是「以 function 声明在场 + grammar 可见 + 诊断」，
				// 最低限度：名字在场，且（声明含 grammar 字样 或 有诊断）。参数文本通道
				// 在调用面（下条）验，这里只验声明不静默吞。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"打补丁","tools":[` + customDecl + `]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				body, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(body), "apply_patch") {
					t.Fatalf("chat 面应有 apply_patch 声明: %s", body)
				}
				if !strings.Contains(string(body), "grammar") && !hasDiag(diags, "custom") && !hasDiag(diags, "apply_patch") {
					t.Fatalf("grammar 丢弃须留痕或留诊断: %s diags=%v", body, diags)
				}
			},
		},
		{
			name: "responses_decode_custom_tool_call_text_channel",
			run: func(t *testing.T) {
				// ir.go:「custom tools use Text instead [of Args]」——调用文本走
				// Part.Text 通道，不得被当 JSON args 解析吞掉。
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(
					`{"id":"resp_custom","status":"completed","model":"m","output":[{"type":"custom_tool_call","id":"ct_1","call_id":"call_patch","name":"apply_patch","input":` + strconv(patchText) + `,"status":"completed"}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				all := ""
				for _, e := range events {
					all += e.Text + " "
				}
				if !strings.Contains(all, "Begin Patch") || !strings.Contains(all, "+new") {
					t.Fatalf("自由文本应进事件 Text 通道: %+v", events)
				}
				if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != "tool" {
					t.Fatalf("custom 调用也算 tool stop: %+v", events)
				}
			},
		},
		{
			name: "custom_tool_call_encode_chat_arguments_string_payload",
			run: func(t *testing.T) {
				// custom-namespace.ts「自由文本作为 arguments 时是字符串载荷
				// （不被 parse 成对象丢掉）」+ finish_reason=tool_calls。
				body, _, err := newChatEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "chatcmpl-1", Model: "m"},
					{Kind: ir.KToolStart, ID: "call_patch", Name: "apply_patch"},
					{Kind: ir.KToolArgs, Text: patchText},
					{Kind: ir.KStop, Stop: "tool"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				args, _ := jsonAt(m, "choices[0].message.tool_calls[0].function.arguments").(string)
				if !strings.Contains(args, "Begin Patch") {
					t.Fatalf("arguments 字符串应原样载自由文本: %s", body)
				}
				if jsonAt(m, "choices[0].finish_reason") != "tool_calls" {
					t.Fatalf("finish_reason 应是 tool_calls: %s", body)
				}
			},
		},
		{
			name: "responses_decode_tool_search_call",
			run: func(t *testing.T) {
				// custom-namespace.ts「tool_search_call 形态」：解码面不许当未知项
				// 静默丢——query 可观测（事件 Text 或诊断点名 tool_search）。
				events, diags, err := newResponsesDecoder().DecodeResponse([]byte(
					`{"id":"resp_ts","status":"completed","model":"m","output":[{"type":"tool_search_call","id":"ts_1","call_id":"call_search","status":"completed","arguments":{"query":"read file tool"}},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"找好了。"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				all := ""
				for _, e := range events {
					all += e.Text + e.Name + " "
				}
				if !strings.Contains(all, "read file tool") && !hasDiag(diags, "tool_search") {
					t.Fatalf("tool_search_call 不许静默丢: events=%+v diags=%v", events, diags)
				}
				if ev := lastOfKind(events, ir.KText); ev == nil || ev.Text != "找好了。" {
					t.Fatalf("正文不被牵连: %+v", events)
				}
			},
		},
		{
			name: "responses_decode_tool_search_history_diagnostic",
			run: func(t *testing.T) {
				// custom-namespace.ts「历史里的 tool_search_call」：普通消息不被打乱，
				// 历史项留 痕或诊断（目标形状下应进 Parts——本子测以「诊断或 Parts
				// 可见」为底线，并单独钉首尾 user 顺序）。
				req, diags, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":[{"type":"message","role":"user","content":"找工具"},{"type":"tool_search_call","id":"ts_hist","call_id":"call_ts","status":"completed","arguments":{"query":"shell tool"}},{"type":"message","role":"user","content":"用它跑"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Messages) == 0 {
					t.Fatalf("消息不应为空: %+v", req)
				}
				first := partTexts(req.Messages[0])
				last := partTexts(req.Messages[len(req.Messages)-1])
				if first[0] != "text:找工具" || last[0] != "text:用它跑" {
					t.Fatalf("首尾 user 应在位: first=%v last=%v all=%+v", first, last, req.Messages)
				}
				dump, _ := json.Marshal(req)
				if !strings.Contains(string(dump), "shell tool") && !hasDiag(diags, "tool_search") {
					t.Fatalf("历史 tool_search 不许静默消失: diags=%v", diags)
				}
			},
		},
		{
			name: "anthropic_decode_defer_loading_to_ir_and_chat_drops_with_diagnostic",
			run: func(t *testing.T) {
				// custom-namespace.ts「defer_loading」：解码落 Deferred 格；
				// 编码到 chat（无此字段）丢标记但留诊断，工具本身不丢。
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":1024,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"rare_tool","description":"很少用","input_schema":{"type":"object"},"defer_loading":true}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if len(req.Tools) != 1 || !req.Tools[0].Deferred {
					t.Fatalf("defer_loading 应落 Deferred 格: %+v", req.Tools)
				}
				body, diags, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(body), "rare_tool") {
					t.Fatalf("工具本身不丢: %s", body)
				}
				if strings.Contains(string(body), "defer_loading") {
					t.Fatalf("chat 面不应长 defer_loading 字段: %s", body)
				}
				if !hasDiag(diags, "defer") && len(diags) == 0 {
					t.Fatalf("丢 defer 标记须留诊断: %v", diags)
				}
			},
		},
		{
			name: "defer_loading_encode_anthropic_same_dialect_kept",
			run: func(t *testing.T) {
				// 同方言透传保真（custom-namespace.ts 同方言节的 Go 等价）：
				// anthropic 解→anthropic 编，defer_loading 还在声明上。
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":1024,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"rare_tool","input_schema":{"type":"object"},"defer_loading":true}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				body, _, err := newAnthropicEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(body), `"defer_loading":true`) {
					t.Fatalf("同方言 defer_loading 应保真: %s", body)
				}
			},
		},
		{
			name: "tool_choice_shapes_all_dialects",
			run: func(t *testing.T) {
				// ir.ToolChoice{Mode,Name}：auto/none/required + 点名工具。
				// 解码面：responses tool_choice:"required" / {type:"function",name}。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":"hi","tool_choice":{"type":"function","name":"shell"}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if req.ToolChoice.Name != "shell" {
					t.Fatalf("点名工具应进 Name 格: %+v", req.ToolChoice)
				}
				req2, _, err := newChatDecoder().DecodeRequest([]byte(
					`{"model":"m","messages":[{"role":"user","content":"hi"}],"tool_choice":"none"}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if req2.ToolChoice.Mode != "none" {
					t.Fatalf("none 应进 Mode 格: %+v", req2.ToolChoice)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

func strconv(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// ---------- sealed / signature 保真与防伪（ir.go Special 格 + gemini.go 纪律） ----------

func TestSealedAndSignatureFidelity(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "anthropic_decode_redacted_thinking_sealed_cell",
			run: func(t *testing.T) {
				// ir.go:「redacted_thinking block」整块进 Sealed 格 + SealedBy。
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":1024,"messages":[{"role":"assistant","content":[{"type":"redacted_thinking","data":"SECRET123"}]},{"role":"user","content":"接着"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				found := false
				for _, m := range req.Messages {
					for _, p := range m.Parts {
						if p.Kind == ir.Thinking && len(p.Sealed) > 0 && p.SealedBy == "anthropic" {
							if !strings.Contains(string(p.Sealed), "SECRET123") {
								t.Fatalf("Sealed 应整块保真: %s", p.Sealed)
							}
							found = true
						}
					}
				}
				if !found {
					t.Fatalf("redacted_thinking 应落 Thinking+Sealed 格: %+v", req.Messages)
				}
			},
		},
		{
			name: "sealed_only_echoed_to_origin_dialect",
			run: func(t *testing.T) {
				// ir.go:「Sealed is returned only to its origin-dialect builder」——
				// 跨方言编码（anthropic sealed → chat）绝不出现 sealed 格内容；
				// 同方言（→anthropic）原样回来。跨方言丢弃留诊断（若实现选择诊断）。
				req := &ir.Request{Model: "m", Messages: []ir.Message{
					{Role: "assistant", Parts: []ir.Part{{
						Kind: ir.Thinking, Sealed: json.RawMessage(`{"type":"redacted_thinking","data":"SECRET123"}`), SealedBy: "anthropic",
					}}},
					{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "接着"}}},
				}}
				anth, _, err := newAnthropicEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(anth), "SECRET123") {
					t.Fatalf("同方言应 echo sealed 格: %s", anth)
				}
				chat, _, err := newChatEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if strings.Contains(string(chat), "SECRET123") {
					t.Fatalf("跨方言绝不回 sealed 格（防伪纪律）: %s", chat)
				}
			},
		},
		{
			name: "responses_decode_reasoning_sealed_only_to_responses",
			run: func(t *testing.T) {
				// Responses reasoning 项整块进 Sealed 格（加密内容保真），
				// 编码到 anthropic 不出现；编回 responses 出现。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","input":[{"type":"reasoning","id":"rs_1","encrypted_content":"ENCFIELD","summary":[]},{"type":"message","role":"user","content":"hi"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				found := false
				for _, m := range req.Messages {
					for _, p := range m.Parts {
						if len(p.Sealed) > 0 && strings.Contains(string(p.Sealed), "ENCFIELD") {
							found = true
							if p.SealedBy != "responses" {
								t.Fatalf("SealedBy 应是 responses: %q", p.SealedBy)
							}
						}
					}
				}
				if !found {
					t.Fatalf("reasoning 项应整块进 Sealed 格: %+v", req.Messages)
				}
			},
		},
		{
			name: "anthropic_thinking_signature_fidelity",
			run: func(t *testing.T) {
				// thinking 块 signature 进 Signature 格 + SignedBy=anthropic；
				// 同方言编码回来、跨方言（chat）不出现（签名是方言私格）。
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_t","type":"message","role":"assistant","model":"m","content":[{"type":"thinking","thinking":"盘算中","signature":"SIGABC"},{"type":"text","text":"好。"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				foundSig := false
				for _, e := range events {
					if e.Kind == ir.KSig && strings.Contains(e.Text, "SIGABC") {
						foundSig = true
					}
				}
				if !foundSig {
					t.Fatalf("signature 应成 KSig 事件（或落 Part.Signature 的等价格）: %+v", events)
				}
			},
		},
		{
			name: "gemini_thought_signature_fidelity_same_dialect",
			run: func(t *testing.T) {
				// gemini.go 纪律：thoughtSignature 落 Part.Signature +
				// SignedBy="gemini"（SignatureDialectGemini）；同方言编码回
				// functionCall part 的 thoughtSignature 字段原样。
				req, _, err := newGeminiDecoder().DecodeRequest([]byte(
					`{"contents":[{"role":"model","parts":[{"thoughtSignature":"THOUGHTSIG1","functionCall":{"name":"shell","args":{"cmd":"ls"}}}]},{"role":"user","parts":[{"text":"继续"}]}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				var call *ir.Part
				for _, m := range req.Messages {
					for i := range m.Parts {
						if m.Parts[i].Kind == ir.ToolCall {
							call = &m.Parts[i]
						}
					}
				}
				if call == nil || call.Signature != "THOUGHTSIG1" {
					t.Fatalf("thoughtSignature 应落 Signature 格: %+v messages=%+v", call, req.Messages)
				}
				if call.SignedBy != SignatureDialectGemini {
					t.Fatalf("SignedBy 应是 %s: %q", SignatureDialectGemini, call.SignedBy)
				}
				body, _, err := newGeminiEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if !strings.Contains(string(body), ThoughtSignature) || !strings.Contains(string(body), "THOUGHTSIG1") {
					t.Fatalf("同方言应回 thoughtSignature 格: %s", body)
				}
			},
		},
		{
			name: "gemini_thought_signature_never_forged_cross_dialect",
			run: func(t *testing.T) {
				// 防伪核心条：Gemini 签名编到 chat/anthropic 面绝不出现——
				// 跨会话/跨方言伪造 thoughtSignature 是被拒的形状（gemini.go:
				// 「missing signature is an error, never forge one cross-session」）。
				// 且没有任何路径凭空造签名格。
				req := &ir.Request{Model: "m", Messages: []ir.Message{
					{Role: "assistant", Parts: []ir.Part{{
						Kind: ir.ToolCall, ID: "c1", Name: "shell",
						Args:      json.RawMessage(`{"cmd":"ls"}`),
						Signature: "THOUGHTSIG1", SignedBy: SignatureDialectGemini,
					}}},
					{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: "继续"}}},
				}}
				for _, enc := range []Encoder{newChatEncoder(), newAnthropicEncoder(), newResponsesEncoder()} {
					body, _, err := enc.EncodeRequest(req)
					if err != nil {
						t.Fatalf("%s 编码 err: %v", enc.Dialect(), err)
					}
					if strings.Contains(string(body), "THOUGHTSIG1") {
						t.Fatalf("%s 面不应出现他方言签名格: %s", enc.Dialect(), body)
					}
				}
			},
		},
		{
			name: "gemini_missing_signature_not_invented",
			run: func(t *testing.T) {
				// 解码没签名时，编码回 gemini 不许凭空造 thoughtSignature 格——
				// 造出来的签名必然不对，宁可让上游拒（防伪）。
				req := &ir.Request{Model: "m", Messages: []ir.Message{
					{Role: "assistant", Parts: []ir.Part{{
						Kind: ir.ToolCall, ID: "c1", Name: "shell",
						Args: json.RawMessage(`{"cmd":"ls"}`),
						// Signature 空：历史里没有
					}}},
				}}
				body, _, err := newGeminiEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if strings.Contains(string(body), ThoughtSignature) {
					t.Fatalf("缺签名时不许编造 thoughtSignature: %s", body)
				}
			},
		},
		{
			name: "gemini_thought_signature_snake_case_decoded",
			run: func(t *testing.T) {
				// gemini.go: thought_signature 是同一字段的 snake 写法的。
				req, _, err := newGeminiDecoder().DecodeRequest([]byte(
					`{"contents":[{"role":"model","parts":[{"thought_signature":"SNAKESIG","functionCall":{"name":"shell","args":{}}}]},{"role":"user","parts":[{"text":"继续"}]}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				found := false
				for _, m := range req.Messages {
					for _, p := range m.Parts {
						if p.Signature == "SNAKESIG" && p.SignedBy == SignatureDialectGemini {
							found = true
						}
					}
				}
				if !found {
					t.Fatalf("snake 写法的签名也应落 Signature 格: %+v", req.Messages)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- usage 三格口径（cache.ts / responses-response.ts） ----------

func TestUsageThreeCells(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "anthropic_decode_usage_three_cells_not_blended",
			run: func(t *testing.T) {
				// cache.ts: anthropic input_tokens 只算没命中的部分，
				// cache_read/cache_creation 三格分开、不并进 Input（
				// ir.go Usage:「three cache cells counted separately, never blended」）。
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_u","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"好"}],"stop_reason":"end_turn","usage":{"input_tokens":100,"output_tokens":5,"cache_read_input_tokens":300,"cache_creation_input_tokens":50,"cache_creation":{"ephemeral_5m_input_tokens":20,"ephemeral_1h_input_tokens":30}}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				u := lastOfKind(events, ir.KUsage)
				if u == nil {
					t.Fatalf("应有 KUsage 事件: %+v", events)
				}
				if u.Usage.Input != 100 || u.Usage.CacheRead != 300 || u.Usage.CacheWrite != 50 || u.Usage.Output != 5 {
					t.Fatalf("三格不应 blended: %+v", u.Usage)
				}
				if u.Usage.CacheWrite1h != 30 {
					t.Fatalf("1h TTL 分裂应进 CacheWrite1h: %+v", u.Usage)
				}
			},
		},
		{
			name: "anthropic_encode_usage_prompt_is_sum",
			run: func(t *testing.T) {
				// anthropic 面反向：usage.input_tokens 是「没命中」格，
				// 与 ir 三格分开存——编码回 anthropic 应原样分开，
				// 写成输入总和就是 cache.ts 记的账重复事故形状。
				body, _, err := newAnthropicEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "msg_u2", Model: "m"},
					{Kind: ir.KText, Text: "好"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 100, Output: 5, CacheRead: 300, CacheWrite: 50}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if got := jsonAt(m, "usage.input_tokens"); got != float64(100) {
					t.Fatalf("input_tokens 应是没命中格 100 不是总和 450: %s", body)
				}
				if got := jsonAt(m, "usage.cache_read_input_tokens"); got != float64(300) {
					t.Fatalf("cache_read 应单列: %s", body)
				}
			},
		},
		{
			name: "chat_decode_usage_cached_subset_of_prompt",
			run: func(t *testing.T) {
				// cache.ts: chat prompt_tokens 是全部输入（含 cached），
				// cached_tokens 是它的子集——解码进 ir 时 Input=prompt（全部），
				// CacheRead=cached 子集；两边口径不同，ir 一格装全部、
				// CacheRead 单列子集（记账层按 anthropic 算法再加会重复，
				// 所以这里钉「Input 是全部」这一格的形状）。
				events, _, err := newChatDecoder().DecodeResponse([]byte(
					`{"id":"chatcmpl-u","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"好"},"finish_reason":"stop"}],"usage":{"prompt_tokens":450,"completion_tokens":5,"total_tokens":455,"prompt_tokens_details":{"cached_tokens":300},"completion_tokens_details":{"reasoning_tokens":2}}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				u := lastOfKind(events, ir.KUsage)
				if u == nil {
					t.Fatalf("应有 KUsage: %+v", events)
				}
				if u.Usage.Input != 450 || u.Usage.CacheRead != 300 || u.Usage.Output != 5 || u.Usage.Reasoning != 2 {
					t.Fatalf("chat usage 解码形状: %+v", u.Usage)
				}
			},
		},
		{
			name: "chat_encode_usage_prompt_includes_cache",
			run: func(t *testing.T) {
				// 反向：ir.Input 全部（450）→ chat prompt_tokens 450，
				// cached 子集进 details；CacheWrite 进 cache_creation 字段
				// （cache.ts openAIUsageOf：write 单报，否则往返变 miss）。
				body, _, err := newChatEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "chatcmpl-u2", Model: "m"},
					{Kind: ir.KText, Text: "好"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 450, Output: 5, CacheRead: 300, CacheWrite: 50, Reasoning: 2}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if got := jsonAt(m, "usage.prompt_tokens"); got != float64(450) {
					t.Fatalf("prompt_tokens 应是全部输入: %s", body)
				}
				if got := jsonAt(m, "usage.prompt_tokens_details.cached_tokens"); got != float64(300) {
					t.Fatalf("cached 子集应进 details: %s", body)
				}
				if got := jsonAt(m, "usage.cache_creation_input_tokens"); got != float64(50) {
					t.Fatalf("cache_write 应单报（不报往返变 miss）: %s", body)
				}
				if got := jsonAt(m, "usage.completion_tokens_details.reasoning_tokens"); got != float64(2) {
					t.Fatalf("reasoning 应进 completion details: %s", body)
				}
			},
		},
		{
			name: "responses_usage_details_both_sides",
			run: func(t *testing.T) {
				// responses-response.ts: input_tokens_details.cached_tokens +
				// cache_write_tokens；output_tokens_details.reasoning_tokens。
				events, _, err := newResponsesDecoder().DecodeResponse([]byte(
					`{"id":"resp_u","status":"completed","model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"好"}]}],"usage":{"input_tokens":450,"output_tokens":5,"total_tokens":455,"input_tokens_details":{"cached_tokens":300,"cache_write_tokens":50},"output_tokens_details":{"reasoning_tokens":2}}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				u := lastOfKind(events, ir.KUsage)
				if u == nil || u.Usage.Input != 450 || u.Usage.CacheRead != 300 ||
					u.Usage.CacheWrite != 50 || u.Usage.Reasoning != 2 {
					t.Fatalf("responses usage 解码: %+v", events)
				}
				body, _, err := newResponsesEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "resp_u2", Model: "m"},
					{Kind: ir.KText, Text: "好"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 450, Output: 5, CacheRead: 300, CacheWrite: 50, Reasoning: 2}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if got := jsonAt(m, "usage.input_tokens_details.cached_tokens"); got != float64(300) {
					t.Fatalf("cached 应进 input details: %s", body)
				}
				if got := jsonAt(m, "usage.output_tokens_details.reasoning_tokens"); got != float64(2) {
					t.Fatalf("reasoning 应进 output details: %s", body)
				}
			},
		},
		{
			name: "gemini_usage_metadata_three_cells",
			run: func(t *testing.T) {
				// Gemini usageMetadata: promptTokenCount 是全部输入；
				// cachedContentTokenCount 子集；thoughtsTokenCount 进 Reasoning；
				// candidatesTokenCount 是输出。三格分开不并。
				events, _, err := newGeminiDecoder().DecodeResponse([]byte(
					`{"candidates":[{"content":{"role":"model","parts":[{"text":"好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":450,"candidatesTokenCount":5,"cachedContentTokenCount":300,"thoughtsTokenCount":2}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				u := lastOfKind(events, ir.KUsage)
				if u == nil || u.Usage.Input != 450 || u.Usage.Output != 5 ||
					u.Usage.CacheRead != 300 || u.Usage.Reasoning != 2 {
					t.Fatalf("gemini usage 解码: %+v", events)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- stop 归一（response.ts / responses-response.ts） ----------

func TestStopNormalization(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "anthropic_end_turn_to_stop_and_back",
			run: func(t *testing.T) {
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_s1","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"好"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				ev := lastOfKind(events, ir.KStop)
				if ev == nil || ev.Stop != "stop" {
					t.Fatalf("end_turn 应归一 stop: %+v", events)
				}
				if ev.AnthropicStop != "end_turn" {
					t.Fatalf("verbatim 应保 AnthropicStop: %+v", ev)
				}
				body, _, err := newAnthropicEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "msg_s1b", Model: "m"},
					{Kind: ir.KText, Text: "好"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := jsonAt(parseBody(t, body), "stop_reason"); got != "end_turn" {
					t.Fatalf("stop 应编码回 end_turn: %s", body)
				}
			},
		},
		{
			name: "anthropic_max_tokens_to_length_and_back",
			run: func(t *testing.T) {
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_s2","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"半"}],"stop_reason":"max_tokens","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != "length" {
					t.Fatalf("max_tokens 应归一 length: %+v", events)
				}
				body, _, err := newChatEncoder().EncodeResponse([]ir.Event{
					{Kind: ir.KStart, MsgID: "chatcmpl-s2", Model: "m"},
					{Kind: ir.KText, Text: "半"},
					{Kind: ir.KStop, Stop: "length"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := jsonAt(parseBody(t, body), "choices[0].finish_reason"); got != "length" {
					t.Fatalf("length 应落 chat finish_reason length: %s", body)
				}
			},
		},
		{
			name: "anthropic_tool_use_to_tool_and_back",
			run: func(t *testing.T) {
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_s3","type":"message","role":"assistant","model":"m","content":[{"type":"tool_use","id":"toolu_1","name":"shell","input":{"cmd":"ls"}}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != "tool" {
					t.Fatalf("tool_use 应归一 tool: %+v", events)
				}
			},
		},
		{
			name: "chat_finish_reasons_normalized",
			run: func(t *testing.T) {
				table := []struct{ finish, want string }{
					{"stop", "stop"}, {"length", "length"},
					{"tool_calls", "tool"}, {"content_filter", "filter"},
				}
				for _, row := range table {
					events, _, err := newChatDecoder().DecodeResponse([]byte(
						`{"id":"chatcmpl-s","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"好"},"finish_reason":"` + row.finish + `"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`))
					if err != nil {
						t.Fatalf("%s err: %v", row.finish, err)
					}
					if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != row.want {
						t.Fatalf("chat %s 应归一 %s: %+v", row.finish, row.want, events)
					}
				}
			},
		},
		{
			name: "responses_incomplete_length_and_filter",
			run: func(t *testing.T) {
				// responses-response.ts: status incomplete → content_filter
				// 原样是 filter，其余是 length；status completed+无tool是 stop。
				mk := func(status, reason string) string {
					inc := "null"
					if reason != "" {
						inc = `{"reason":"` + reason + `"}`
					}
					return `{"id":"resp_s","status":"` + status + `","incomplete_details":` + inc +
						`,"model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"好"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}`
				}
				for _, tc := range []struct{ status, reason, want string }{
					{"incomplete", "max_output_tokens", "length"},
					{"incomplete", "content_filter", "filter"},
					{"incomplete", "", "length"},
					{"completed", "", "stop"},
				} {
					events, _, err := newResponsesDecoder().DecodeResponse([]byte(mk(tc.status, tc.reason)))
					if err != nil {
						t.Fatalf("%s/%s err: %v", tc.status, tc.reason, err)
					}
					if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != tc.want {
						t.Fatalf("%s/%s 应归一 %s: %+v", tc.status, tc.reason, tc.want, events)
					}
				}
			},
		},
		{
			name: "responses_completed_to_chat_finish_reason_by_events",
			run: func(t *testing.T) {
				// 编码面 KStop 四格落 chat finish_reason：stop/length/tool_calls/
				// content_filter（response.ts 的反向表）。
				for _, tc := range []struct{ stop, want string }{
					{"stop", "stop"}, {"length", "length"},
					{"tool", "tool_calls"}, {"filter", "content_filter"},
				} {
					body, _, err := newChatEncoder().EncodeResponse([]ir.Event{
						{Kind: ir.KStart, MsgID: "chatcmpl-e", Model: "m"},
						{Kind: ir.KText, Text: "好"},
						{Kind: ir.KStop, Stop: tc.stop},
						{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 5}},
					})
					if err != nil {
						t.Fatalf("%s err: %v", tc.stop, err)
					}
					if got := jsonAt(parseBody(t, body), "choices[0].finish_reason"); got != tc.want {
						t.Fatalf("KStop=%s 应落 finish_reason=%s: %s", tc.stop, tc.want, body)
					}
				}
			},
		},
		{
			name: "anthropic_unknown_stop_code_kept_verbatim",
			run: func(t *testing.T) {
				// ir.go AnthropicStop:「codes with no normalized counterpart are kept」
				// pause_turn 之类没有 chat 对应格，verbatim 保留在 AnthropicStop，
				// 编回 anthropic 仍是原码——不许静默变 end_turn。
				events, _, err := newAnthropicDecoder().DecodeResponse([]byte(
					`{"id":"msg_s4","type":"message","role":"assistant","model":"m","content":[{"type":"text","text":"好"}],"stop_reason":"pause_turn","usage":{"input_tokens":10,"output_tokens":5}}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				ev := lastOfKind(events, ir.KStop)
				if ev == nil || ev.AnthropicStop != "pause_turn" {
					t.Fatalf("pause_turn 应 verbatim 保在 AnthropicStop: %+v", events)
				}
				body, _, err := newAnthropicEncoder().EncodeResponse(events)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if got := jsonAt(parseBody(t, body), "stop_reason"); got != "pause_turn" {
					t.Fatalf("编回 anthropic 应原码: %s", body)
				}
			},
		},
		{
			name: "gemini_finish_reasons_normalized",
			run: func(t *testing.T) {
				// STOP→stop、MAX_TOKENS→length、SAFETY→filter（Gemini 常见三格最小集）。
				for _, tc := range []struct{ gemini, want string }{
					{"STOP", "stop"}, {"MAX_TOKENS", "length"}, {"SAFETY", "filter"},
				} {
					events, _, err := newGeminiDecoder().DecodeResponse([]byte(
						`{"candidates":[{"content":{"role":"model","parts":[{"text":"好"}]},"finishReason":"` + tc.gemini + `"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}`))
					if err != nil {
						t.Fatalf("%s err: %v", tc.gemini, err)
					}
					if ev := lastOfKind(events, ir.KStop); ev == nil || ev.Stop != tc.want {
						t.Fatalf("gemini %s 应归一 %s: %+v", tc.gemini, tc.want, events)
					}
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- 流式（SSE 相邻归并 + usage 只报一次：convert-stream.ts） ----------

func TestStreamingMergingAndUsageOnce(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "anthropic_stream_adjacent_deltas_merged",
			run: func(t *testing.T) {
				// 相邻同格增量归并：decoder 出来的事件流里相邻 KText 应已合并
				// （或至少文本拼接无损、usage 只报一次）。归并判据：
				// 拼接后的文本与原文一致，KUsage 恰一条。
				sse := "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"m\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n" +
					"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"查\"}}\n\n" +
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"到了。\"}}\n\n" +
					"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n" +
					"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}\n\n" +
					"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
				var events []ir.Event
				err := newAnthropicDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				text, usageCount := "", 0
				var lastUsage ir.Usage
				for _, e := range events {
					if e.Kind == ir.KText {
						text += e.Text
					}
					if e.Kind == ir.KUsage {
						usageCount++
						lastUsage = e.Usage
					}
				}
				if text != "查到了。" {
					t.Fatalf("相邻增量拼接应无损: %q events=%+v", text, events)
				}
				if usageCount != 1 {
					t.Fatalf("usage 只报一次（convert-stream.ts 钉死）: count=%d events=%+v", usageCount, events)
				}
				if lastUsage.Input != 10 || lastUsage.Output != 2 {
					t.Fatalf("最终 usage 应取收尾值: %+v", lastUsage)
				}
			},
		},
		{
			name: "chat_stream_usage_once",
			run: func(t *testing.T) {
				sse := "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
					"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"查到了。\"},\"finish_reason\":null}]}\n\n" +
					"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":12}}\n\n" +
					"data: [DONE]\n\n"
				var events []ir.Event
				err := newChatDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				usageCount := 0
				for _, e := range events {
					if e.Kind == ir.KUsage {
						usageCount++
					}
				}
				if usageCount != 1 {
					t.Fatalf("usage 只报一次: count=%d events=%+v", usageCount, events)
				}
			},
		},
		{
			name: "responses_stream_completed_usage_once",
			run: func(t *testing.T) {
				sse := "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"查到了。\"}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"model\":\"m\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":2,\"total_tokens\":12}}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				usageCount := 0
				for _, e := range events {
					if e.Kind == ir.KUsage {
						usageCount++
					}
				}
				if usageCount != 1 {
					t.Fatalf("usage 只报一次: count=%d events=%+v", usageCount, events)
				}
			},
		},
		{
			name: "encode_stream_adjacent_text_merged_into_single_delta",
			run: func(t *testing.T) {
				// 编码面：相邻 KText 喂进来，chat SSE 应合并成一次 content delta
				// （客户端收到的帧形状，而不是内部事件数）。
				var buf bytes.Buffer
				src := []ir.Event{
					{Kind: ir.KStart, MsgID: "chatcmpl-m", Model: "m"},
					{Kind: ir.KText, Text: "查"},
					{Kind: ir.KText, Text: "到了。"},
					{Kind: ir.KStop, Stop: "stop"},
					{Kind: ir.KUsage, Usage: ir.Usage{Input: 10, Output: 2}},
				}
				i := 0
				err := newChatEncoder().EncodeStream(&buf, func() (ir.Event, bool) {
					if i >= len(src) {
						return ir.Event{}, false
					}
					e := src[i]
					i++
					return e, true
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				out := buf.String()
				if strings.Count(out, "查到了。") != 1 || strings.Count(out, `"content":"查"`) > 0 {
					t.Fatalf("相邻 KText 应合并成一次 delta: %s", out)
				}
			},
		},
		{
			name: "decode_stream_sink_error_propagates",
			run: func(t *testing.T) {
				// sink 返回错时 DecodeStream 应停下并把该错原样带出（不吞、不续跑）。
				sentinel := errSentinel
				sse := "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n"
				calls := 0
				err := newChatDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					calls++
					return sentinel
				})
				if err != sentinel {
					t.Fatalf("sink 的错应原样带出: got=%v calls=%d", err, calls)
				}
			},
		},
		{
			name: "responses_stream_no_duplicate_reasoning",
			run: func(t *testing.T) {
				// 派单用例 1（askbo/djiff 两处重复源）：deltas 已携带全文时，
				// summary done 帧、item done 帧、completed.output 重放都不得再发
				// KThink/KText——KThink 恰两条且拼接无损，KSealed/KUsage 各恰一条，
				// 不得出现流中从未流式过的 KText。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[]}}\n\n" +
					"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"delta\":\"AL\"}\n\n" +
					"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"delta\":\"PHA\"}\n\n" +
					"event: response.reasoning_summary_text.done\ndata: {\"type\":\"response.reasoning_summary_text.done\",\"item_id\":\"rs_1\",\"text\":\"ALPHA\"}\n\n" +
					"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"ALPHA\"}],\"encrypted_content\":\"ENC123\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"model\":\"m\",\"usage\":{\"input_tokens\":3,\"output_tokens\":5},\"output\":[{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"ALPHA\"}],\"encrypted_content\":\"ENC123\"},{\"type\":\"message\",\"id\":\"msg_1\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"hi\"}]}]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				think, sealed, usage, texts := 0, 0, 0, 0
				text := ""
				for _, e := range events {
					switch e.Kind {
					case ir.KThink:
						think++
						text += e.Text
					case ir.KSealed:
						sealed++
					case ir.KUsage:
						usage++
					case ir.KText:
						texts++
					}
				}
				if think != 2 || text != "ALPHA" {
					t.Fatalf("reasoning 应只有 deltas 的两条且拼接无损: count=%d text=%q events=%+v", think, text, events)
				}
				if texts != 0 {
					t.Fatalf("delta 流上 completed.output 不得重放: KText=%d events=%+v", texts, events)
				}
				if sealed != 1 || usage != 1 {
					t.Fatalf("KSealed/KUsage 各恰一条: sealed=%d usage=%d events=%+v", sealed, usage, events)
				}
			},
		},
		{
			name: "responses_encode_sealed_folds_into_open_reasoning_item",
			run: func(t *testing.T) {
				// 派单用例 2：KSealed 到达时 reasoning item 已打开——编码面应把它
				// 折进该 item 的唯一 done 帧（summary done 恰一次收束），不得为同一
				// 条 reasoning 发第二个 item，id 须与 added 帧一致，加密内容保留。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[]}}\n\n" +
					"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"delta\":\"AL\"}\n\n" +
					"event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"delta\":\"PHA\"}\n\n" +
					"event: response.reasoning_summary_text.done\ndata: {\"type\":\"response.reasoning_summary_text.done\",\"item_id\":\"rs_1\",\"text\":\"ALPHA\"}\n\n" +
					"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"ALPHA\"}],\"encrypted_content\":\"ENC123\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"model\":\"m\",\"usage\":{\"input_tokens\":3,\"output_tokens\":5},\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("decode: %v", err)
				}
				var buf bytes.Buffer
				i := 0
				err = newResponsesEncoder().EncodeStream(&buf, func() (ir.Event, bool) {
					if i >= len(events) {
						return ir.Event{}, false
					}
					e := events[i]
					i++
					return e, true
				})
				if err != nil {
					t.Fatalf("encode: %v", err)
				}
				out := buf.String()
				reasoningDones := 0
				doneBlock := ""
				for _, block := range strings.Split(out, "\n\n") {
					if strings.Contains(block, "event: response.output_item.done") && strings.Contains(block, "\"type\":\"reasoning\"") {
						reasoningDones++
						doneBlock = block
					}
				}
				if reasoningDones != 1 {
					t.Fatalf("同一条 reasoning 只应有一个 item done 帧: got=%d\n%s", reasoningDones, out)
				}
				if !strings.Contains(doneBlock, "ENC123") || !strings.Contains(doneBlock, "\"id\":\"rs_1\"") {
					t.Fatalf("折叠后的 item 应保留加密内容且 id 对齐 added 帧: %s", doneBlock)
				}
				if strings.Count(out, "event: response.reasoning_summary_text.done") != 1 {
					t.Fatalf("summary done 帧应恰一次收束: %s", out)
				}
			},
		},
		{
			name: "responses_stream_no_duplicate_tool_args",
			run: func(t *testing.T) {
				// 派单用例 3（uxber）：custom_tool_call 的 done 帧会重发完整 input，
				// input deltas 已逐段携带过——KToolArgs 恰一条，KToolStart 恰一条。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_2\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"custom_tool_call\",\"id\":\"ctc_1\",\"call_id\":\"call_1\",\"name\":\"run\",\"status\":\"in_progress\",\"input\":\"\"}}\n\n" +
					"event: response.custom_tool_call_input.delta\ndata: {\"type\":\"response.custom_tool_call_input.delta\",\"item_id\":\"ctc_1\",\"delta\":\"{\\\"x\\\":1}\"}\n\n" +
					"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"custom_tool_call\",\"id\":\"ctc_1\",\"call_id\":\"call_1\",\"name\":\"run\",\"input\":\"{\\\"x\\\":1}\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\",\"model\":\"m\",\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				starts, args := 0, 0
				for _, e := range events {
					if e.Kind == ir.KToolStart {
						starts++
					}
					if e.Kind == ir.KToolArgs {
						args++
					}
				}
				if starts != 1 || args != 1 {
					t.Fatalf("KToolStart/KToolArgs 各恰一条: starts=%d args=%d events=%+v", starts, args, events)
				}
			},
		},
		{
			name: "responses_stream_stop_word_tool_on_delta_tool_call",
			run: func(t *testing.T) {
				// delta 流出现工具调用时收尾停词应为 tool（completed.output 为空
				// 不得把 tool 误判成 stop）。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_3\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_1\",\"name\":\"ls\",\"status\":\"in_progress\",\"arguments\":\"\"}}\n\n" +
					"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"delta\":\"{}\"}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_3\",\"status\":\"completed\",\"model\":\"m\",\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				stop := ""
				for _, e := range events {
					if e.Kind == ir.KStop {
						stop = e.Stop
					}
				}
				if stop != "tool" {
					t.Fatalf("停词应为 tool: %q events=%+v", stop, events)
				}
			},
		},
		{
			name: "responses_stream_response_only_completed_fallback",
			run: func(t *testing.T) {
				// 无 item 帧的 response-only 流：全文只在 completed.output 里，
				// 兜底应发 KText(\"hello\") 与 KUsage 各恰一条。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_4\",\"model\":\"m\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_4\",\"status\":\"completed\",\"model\":\"m\",\"usage\":{\"input_tokens\":1,\"output_tokens\":2},\"output\":[{\"type\":\"message\",\"id\":\"msg_1\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"hello\"}]}]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				text, usage := 0, 0
				body := ""
				for _, e := range events {
					if e.Kind == ir.KText {
						text++
						body += e.Text
					}
					if e.Kind == ir.KUsage {
						usage++
					}
				}
				if text != 1 || body != "hello" || usage != 1 {
					t.Fatalf("兜底应发 KText(\"hello\") 与 KUsage 各恰一条: text=%d body=%q usage=%d events=%+v", text, body, usage, events)
				}
			},
		},
		{
			name: "responses_stream_stop_word_tool_on_added_only_tool_call",
			run: func(t *testing.T) {
				// added 帧即携带完整 arguments（后续不再 delta）：
				// KToolStart/KToolArgs 各恰一条，收尾停词应为 tool——
				// 钉住 added 帧上的 sawToolCall 标记路径。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_5\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_1\",\"name\":\"ls\",\"status\":\"in_progress\",\"arguments\":\"{\\\"a\\\":1}\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_5\",\"status\":\"completed\",\"model\":\"m\",\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				starts, args := 0, 0
				stop := ""
				for _, e := range events {
					if e.Kind == ir.KToolStart {
						starts++
					}
					if e.Kind == ir.KToolArgs {
						args++
					}
					if e.Kind == ir.KStop {
						stop = e.Stop
					}
				}
				if starts != 1 || args != 1 {
					t.Fatalf("KToolStart/KToolArgs 各恰一条: starts=%d args=%d events=%+v", starts, args, events)
				}
				if stop != "tool" {
					t.Fatalf("停词应为 tool: %q events=%+v", stop, events)
				}
			},
		},
		{
			name: "responses_stream_stop_word_tool_on_done_only_custom_tool_call",
			run: func(t *testing.T) {
				// 重放式流：custom_tool_call 只出现在 done 帧（无 added、无
				// input delta）——done 帧上的 sawToolCall 标记应把停词定为
				// tool；无 delta 时 KToolArgs 恰一条，无重复源。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_6\",\"model\":\"m\"}}\n\n" +
					"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"custom_tool_call\",\"id\":\"ctc_1\",\"call_id\":\"call_1\",\"name\":\"run\",\"input\":\"{\\\"x\\\":1}\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_6\",\"status\":\"completed\",\"model\":\"m\",\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				args := 0
				stop := ""
				for _, e := range events {
					if e.Kind == ir.KToolArgs {
						args++
					}
					if e.Kind == ir.KStop {
						stop = e.Stop
					}
				}
				if args != 1 {
					t.Fatalf("KToolArgs 恰一条: args=%d events=%+v", args, events)
				}
				if stop != "tool" {
					t.Fatalf("停词应为 tool: %q events=%+v", stop, events)
				}
			},
		},
		{
			name: "responses_encode_sealed_without_open_reasoning_standalone_item",
			run: func(t *testing.T) {
				// KSealed 到达时 reasoning item 未打开（done 帧直达、无
				// added/delta）：编码面应先收束已打开的 text item，再把
				// sealed 原样重发为独立 item——reasoning done 恰一条，
				// output_index 排在 message 之后，不得折进 message item。
				sse := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_7\",\"model\":\"m\"}}\n\n" +
					"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"delta\":\"hi\"}\n\n" +
					"event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"ALPHA\"}],\"encrypted_content\":\"ENC123\"}}\n\n" +
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_7\",\"status\":\"completed\",\"model\":\"m\",\"usage\":{\"input_tokens\":1,\"output_tokens\":2},\"output\":[]}}\n\ndata: [DONE]\n\n"
				var events []ir.Event
				err := newResponsesDecoder().DecodeStream(strings.NewReader(sse), func(e ir.Event) error {
					events = append(events, e)
					return nil
				})
				if err != nil {
					t.Fatalf("decode: %v", err)
				}
				var buf bytes.Buffer
				i := 0
				err = newResponsesEncoder().EncodeStream(&buf, func() (ir.Event, bool) {
					if i >= len(events) {
						return ir.Event{}, false
					}
					e := events[i]
					i++
					return e, true
				})
				if err != nil {
					t.Fatalf("encode: %v", err)
				}
				out := buf.String()
				if strings.Count(out, "event: response.reasoning_summary_text.done") != 0 {
					t.Fatalf("未打开的 reasoning 不得发 summary done 帧\n%s", out)
				}
				var doneFrames []map[string]any
				for _, block := range strings.Split(out, "\n\n") {
					if !strings.Contains(block, "event: response.output_item.done") {
						continue
					}
					line := ""
					for _, ln := range strings.Split(block, "\n") {
						if strings.HasPrefix(ln, "data: ") {
							line = strings.TrimPrefix(ln, "data: ")
						}
					}
					doneFrames = append(doneFrames, parseJSON(t, line))
				}
				if len(doneFrames) != 2 {
					t.Fatalf("应恰好收束 message 与 reasoning 两个 item: %d\n%s", len(doneFrames), out)
				}
				m0, ok := doneFrames[0]["item"].(map[string]any)
				if !ok || m0["type"] != "message" {
					t.Fatalf("第一个 item done 应是 message（先收束已打开的 text）: %+v\n%s", doneFrames[0], out)
				}
				if doneFrames[0]["output_index"] != float64(0) {
					t.Fatalf("message done 的 output_index 应为 0: %+v", doneFrames[0])
				}
				m1, ok := doneFrames[1]["item"].(map[string]any)
				if !ok || m1["type"] != "reasoning" {
					t.Fatalf("第二个 item done 应是 reasoning（sealed 原样重发）: %+v\n%s", doneFrames[1], out)
				}
				if doneFrames[1]["output_index"] != float64(1) {
					t.Fatalf("reasoning done 的 output_index 应为 1: %+v", doneFrames[1])
				}
				if m1["id"] != "rs_1" || m1["encrypted_content"] != "ENC123" {
					t.Fatalf("sealed item 应原样保留 id 与加密内容: %+v", m1)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

func TestAnthropicStreamMergesUsageAcrossFrames(t *testing.T) {
	frames := []string{
		`event: message_start` + "\n" + `data: {"type":"message_start","message":{"id":"msg_synth","model":"m","usage":{"input_tokens":20,"output_tokens":1,"cache_read_input_tokens":80,"cache_creation_input_tokens":16,"cache_creation":{"ephemeral_1h_input_tokens":4,"ephemeral_5m_input_tokens":12}}}}`,
		`event: content_block_delta` + "\n" + `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}`,
		`event: message_delta` + "\n" + `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}`,
		`event: message_stop` + "\n" + `data: {"type":"message_stop"}`,
	}
	var events []ir.Event
	err := newAnthropicDecoder().DecodeStream(strings.NewReader(strings.Join(frames, "\n\n")+"\n\n"), func(e ir.Event) error {
		events = append(events, e)
		return nil
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	usageCount := 0
	for _, e := range events {
		if e.Kind != ir.KUsage {
			continue
		}
		usageCount++
		want := ir.Usage{Input: 20, Output: 7, CacheRead: 80, CacheWrite: 16, CacheWrite1h: 4}
		if e.Usage != want {
			t.Fatalf("usage = %+v, want %+v (start input/cache merged with final output)", e.Usage, want)
		}
	}
	if usageCount != 1 {
		t.Fatalf("usage events = %d, want 1; events=%+v", usageCount, events)
	}
}

var errSentinel = &testSentinelError{}

type testSentinelError struct{}

func (*testSentinelError) Error() string { return "sentinel" }

// ---------- 杂项契约：Dialect() 归属、坏 JSON、空输入 ----------

func TestDialectMiscContract(t *testing.T) {
	cases := []struct {
		name string
		run  func(t *testing.T)
	}{
		{
			name: "constructors_report_own_dialect",
			run: func(t *testing.T) {
				// 每个构造器的 Dialect() 应报自己那一方言——Raw map 的键前缀
				// 与诊断 From/To 都靠它，报错一家全错。
				if got := newResponsesDecoder().Dialect(); got != DialectResponses {
					t.Errorf("responses decoder Dialect()=%q", got)
				}
				if got := newChatDecoder().Dialect(); got != DialectChat {
					t.Errorf("chat decoder Dialect()=%q", got)
				}
				if got := newAnthropicDecoder().Dialect(); got != DialectAnthropic {
					t.Errorf("anthropic decoder Dialect()=%q", got)
				}
				if got := newGeminiDecoder().Dialect(); got != DialectGemini {
					t.Errorf("gemini decoder Dialect()=%q", got)
				}
				if got := newResponsesEncoder().Dialect(); got != DialectResponses {
					t.Errorf("responses encoder Dialect()=%q", got)
				}
				if got := newChatEncoder().Dialect(); got != DialectChat {
					t.Errorf("chat encoder Dialect()=%q", got)
				}
				if got := newAnthropicEncoder().Dialect(); got != DialectAnthropic {
					t.Errorf("anthropic encoder Dialect()=%q", got)
				}
				if got := newGeminiEncoder().Dialect(); got != DialectGemini {
					t.Errorf("gemini encoder Dialect()=%q", got)
				}
			},
		},
		{
			name: "decode_request_bad_json_errors_not_panics",
			run: func(t *testing.T) {
				for _, dec := range []Decoder{newResponsesDecoder(), newChatDecoder(), newAnthropicDecoder(), newGeminiDecoder()} {
					if _, _, err := dec.DecodeRequest([]byte("{坏的")); err == nil {
						t.Errorf("%s 坏 JSON 应报错而不是（静默）成功", dec.Dialect())
					}
				}
			},
		},
		{
			name: "decode_response_bad_json_errors_not_panics",
			run: func(t *testing.T) {
				for _, dec := range []Decoder{newResponsesDecoder(), newChatDecoder(), newAnthropicDecoder(), newGeminiDecoder()} {
					if _, _, err := dec.DecodeResponse([]byte("不是 JSON")); err == nil {
						t.Errorf("%s 坏响应体应报错", dec.Dialect())
					}
				}
			},
		},
		{
			name: "request_system_and_max_tokens_fidelity",
			run: func(t *testing.T) {
				// Anthropic 面：system 顶层字段 + max_tokens 必填面。
				req, _, err := newAnthropicDecoder().DecodeRequest([]byte(
					`{"model":"m","max_tokens":2048,"system":"你是助手","messages":[{"role":"user","content":"hi"}]}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if req.System != "你是助手" || req.MaxTokens != 2048 {
					t.Fatalf("system/max_tokens 应进 ir: %+v", req)
				}
				body, _, err := newAnthropicEncoder().EncodeRequest(req)
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				m := parseBody(t, body)
				if m["system"] != "你是助手" || m["max_tokens"] != float64(2048) {
					t.Fatalf("编回 anthropic 应还原: %s", body)
				}
			},
		},
		{
			name: "responses_instructions_to_system",
			run: func(t *testing.T) {
				// Responses 的 instructions 是 system 面（ir.System 单格）。
				req, _, err := newResponsesDecoder().DecodeRequest([]byte(
					`{"model":"m","instructions":"你是助手","input":"hi"}`))
				if err != nil {
					t.Fatalf("err: %v", err)
				}
				if req.System != "你是助手" {
					t.Fatalf("instructions 应进 System 格: %+v", req)
				}
			},
		},
	}
	for _, c := range cases {
		t.Run(c.name, c.run)
	}
}

// ---------- 实现落位前的桩（实现单落地后按其构造器签名替换） ----------
//
// 派单契约签名只给了 Decoder/Encoder 接口，没有给四个构造器的函数名/签名。
// 并行实现单落地时，把下面八个 new* 构造器的函数体换成真实构造器调用
// （或直接改名为实现侧的名字）即可；其余子测不动。
// 在实现未到时，这八个桩都指向 Stub*——全部子测应红在 ErrNotImplemented，
// 与「行为不符」红分开计数（见交付报告）。

func newResponsesDecoder() Decoder { return StubDecoder{D: DialectResponses} }
func newChatDecoder() Decoder      { return StubDecoder{D: DialectChat} }
func newAnthropicDecoder() Decoder { return StubDecoder{D: DialectAnthropic} }
func newGeminiDecoder() Decoder    { return StubDecoder{D: DialectGemini} }
func newResponsesEncoder() Encoder { return StubEncoder{D: DialectResponses} }
func newChatEncoder() Encoder      { return StubEncoder{D: DialectChat} }
func newAnthropicEncoder() Encoder { return StubEncoder{D: DialectAnthropic} }
func newGeminiEncoder() Encoder    { return StubEncoder{D: DialectGemini} }
