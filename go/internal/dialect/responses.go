package dialect

// Responses dialect codec (direct to/from ir, no Chat pivot).
//
// TS correspondence: lib/dialect/responses-request.ts (request),
// responses-response.ts (non-streaming response), responses-stream.ts
// (streaming). Hosted/custom surfaces are Go-new (TS zero implementation):
// web_search / code_interpreter / mcp declarations ↔ Tool.Hosted,
// web_search_call ↔ KSearch, custom ↔ Tool.Custom, tool_search_call ↔
// ToolResult{Loads} in history / observable query in responses.

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"agentfacade/internal/ir"
)

type responsesCodec struct{}

func (responsesCodec) Dialect() Dialect { return DialectResponses }

var responsesKnownTop = map[string]bool{
	"model": true, "instructions": true, "input": true, "messages": true,
	"tools": true, "tool_choice": true, "max_output_tokens": true, "max_tokens": true,
	"temperature": true, "top_p": true, "stop": true, "stop_sequences": true,
	"stream": true, "reasoning": true, "thinking": true, "effort": true,
	"reasoning_effort": true, "include": true, "text": true,
	"external_web_access": true, "web_access": true,
	"background": true, "previous_response_id": true, "store": true,
	"metadata": true, "parallel_tool_calls": true, "truncation": true,
	"service_tier": true, "prompt": true, "seed": true, "user": true,
}

func (c responsesCodec) DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	req := &ir.Request{Model: strField(m, "model"), SourceFormat: "responses"}
	var diags []ir.ConversionDiagnostic
	req.System = strField(m, "instructions")
	if v, ok := m["input"]; ok {
		req.Messages = decodeResponsesInput(v, &diags)
	} else if v, ok := m["messages"]; ok {
		req.Messages = decodeResponsesInput(v, &diags)
	}
	req.Tools = decodeResponsesTools(arrField(m, "tools"), &diags)
	for _, t := range req.Tools {
		if t.Hosted == "web_search" {
			req.WebSearch = true
		}
	}
	req.ToolChoice = decodeResponsesToolChoice(m["tool_choice"])
	if p := boolPtrField(m, "parallel_tool_calls"); p != nil {
		req.ToolChoice.Parallel = p
	}
	if n := intField(m, "max_output_tokens"); n != 0 {
		req.MaxTokens = n
	} else if n := intField(m, "max_tokens"); n != 0 {
		req.MaxTokens = n
	}
	req.Temp = floatPtrField(m, "temperature")
	req.TopP = floatPtrField(m, "top_p")
	req.Stop = decodeStop(m["stop"])
	if len(req.Stop) == 0 {
		req.Stop = decodeStop(m["stop_sequences"])
	}
	req.Stream = boolField(m, "stream")
	req.PreviousResponseID = strField(m, "previous_response_id")
	req.Store = boolPtrField(m, "store")
	decodeReasoningFace(m, req)
	if hasField(m, "include") {
		req.Include = stringArr(m["include"])
	}
	if hasField(m, "text") {
		req.Text = rawField(m, "text")
	}
	if w := rawField(m, "external_web_access"); w != nil {
		req.WebAccess = w
	}
	if !req.WebSearch && hasField(m, "external_web_access") {
		// presence of the option alone does not declare a hosted tool
	}
	fixSchemaBytes(body, req, "parameters")
	collectUnknownRaw(req, m, "responses.", responsesKnownTop)
	return req, diags, nil
}

func boolPtrField(m map[string]any, k string) *bool {
	if m == nil {
		return nil
	}
	if b, ok := m[k].(bool); ok {
		v := b
		return &v
	}
	return nil
}

func stringArr(v any) []string {
	var out []string
	if a, ok := v.([]any); ok {
		for _, x := range a {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
	}
	if s, ok := v.(string); ok {
		out = append(out, s)
	}
	return out
}

func decodeStop(v any) []string {
	if v == nil {
		return nil
	}
	return stringArr(v)
}

// decodeReasoningFace reads the normalized reasoning face shared by all
// dialects (Responses reasoning.effort / Chat reasoning_effort /
// Anthropic thinking budget / output_config.effort spellings).
func decodeReasoningFace(m map[string]any, req *ir.Request) {
	// off-intent first (mirrors TS asksToTurnThinkingOff ordering intent)
	reasoning := mapField(m, "reasoning")
	thinking := mapField(m, "thinking")
	if reasoning != nil {
		if e := strings.TrimSpace(strField(reasoning, "effort")); e != "" {
			if isThinkingOffEffort(e) {
				req.Effort, req.Thinking, req.ThinkOff = "none", false, true
				return
			}
			req.Effort = strings.ToLower(e)
		}
		if b, ok := reasoning["enabled"].(bool); ok && b {
			req.Thinking = true
		}
	}
	if len(req.Effort) == 0 {
		for _, src := range []map[string]any{mapField(m, "output_config"), m} {
			if src == nil {
				continue
			}
			for _, k := range []string{"effort", "reasoning_effort"} {
				if e := strings.TrimSpace(strField(src, k)); e != "" {
					if isThinkingOffEffort(e) {
						req.ThinkOff = true
					} else {
						req.Effort = strings.ToLower(e)
					}
					break
				}
			}
			if len(req.Effort) != 0 || req.ThinkOff {
				break
			}
		}
	}
	if thinking != nil {
		typ := strField(thinking, "type")
		if typ == "disabled" {
			req.ThinkOff = true
		} else {
			if typ == "enabled" || typ == "adaptive" {
				req.Thinking = true
			}
			if n := intField(thinking, "budget_tokens"); n > 0 && len(req.Effort) == 0 {
				req.Effort = effortFromBudget(n)
			}
		}
	}
	for _, k := range []string{"thinking_budget_tokens", "thinking_budget"} {
		if n := intField(m, k); n > 0 && len(req.Effort) == 0 {
			req.Effort = effortFromBudget(n)
		}
	}
	if req.Thinking && len(req.Effort) == 0 && !req.ThinkOff {
		// thinking on with no level: leave Effort "" (unspecified depth)
	}
}

// ---------- responses request decode ----------

func decodeResponsesInput(v any, diags *[]ir.ConversionDiagnostic) []ir.Message {
	if v == nil {
		return nil
	}
	if s, ok := v.(string); ok {
		if s == "" {
			return nil
		}
		return []ir.Message{{Role: "user", Parts: []ir.Part{{Kind: ir.Text, Text: s}}}}
	}
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var msgs []ir.Message
	curRole := ""
	var cur []ir.Part
	flush := func() {
		if len(cur) > 0 {
			msgs = append(msgs, ir.Message{Role: curRole, Parts: cur})
			cur = nil
			curRole = ""
		}
	}
	addPart := func(role string, p ir.Part) {
		if len(cur) > 0 && curRole != role {
			flush()
		}
		curRole = role
		cur = append(cur, p)
	}
	for _, itemV := range arr {
		item, ok := itemV.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(item, "type")
		switch typ {
		case "message", "":
			role := strField(item, "role")
			if role == "" {
				role = "user"
			}
			role = normalizeResponsesRole(role)
			for _, p := range decodeResponsesContent(role, item["content"], diags) {
				addPart(role, p)
			}
		case "function_call":
			id := strField(item, "call_id")
			if id == "" {
				id = strField(item, "id")
			}
			addPart("assistant", ir.Part{Kind: ir.ToolCall, ID: id, Name: strField(item, "name"),
				Args: json.RawMessage(argumentsText(item["arguments"]))})
		case "custom_tool_call":
			id := strField(item, "call_id")
			if id == "" {
				id = strField(item, "id")
			}
			addPart("assistant", ir.Part{Kind: ir.ToolCall, ID: id, Name: strField(item, "name"),
				Text: strField(item, "input")})
		case "function_call_output", "custom_tool_call_output":
			callID := strField(item, "call_id")
			if typ == "custom_tool_call_output" {
				callID = strField(item, "call_id")
			}
			addPart("tool", ir.Part{Kind: ir.ToolResult, CallID: callID, Text: responsesOutputText(item["output"])})
		case "reasoning":
			p := ir.Part{Kind: ir.Thinking, Sealed: rawValue(item), SealedBy: "responses",
				Signature: strField(item, "encrypted_content")}
			if p.Signature != "" {
				p.SignedBy = "responses"
			}
			if txt := reasoningSummaryText(item); txt != "" {
				p.Text = txt
			}
			addPart("assistant", p)
		case "web_search_call":
			addPart("assistant", responsesSearchPart(item))
		case "code_interpreter_call", "mcp_call", "tool_search_call", "web_search_call_output",
			"code_interpreter_call_output", "mcp_call_output", "mcp_list_tools":
			if typ == "tool_search_call" {
				p := responsesToolSearchPart(item)
				addPart("assistant", p)
			} else {
				addPart("assistant", ir.Part{Kind: ir.WebSearch, Text: hostedCallText(item),
					ESI: rawValue(item)})
				addDiag(diags, presDiag("hosted_history_carried_opaque", "input."+typ,
					fmt.Sprintf("hosted history item %s has no normalized cell; carried opaquely in ESI", typ),
					"responses", "responses"))
			}
		default:
			// unknown input item: keep observable via diagnostic + opaque part
			addDiag(diags, presDiag("unknown_input_item", "input."+typ,
				fmt.Sprintf("unknown Responses input item type %q carried opaquely", typ), "responses", "responses"))
			addPart("assistant", ir.Part{Kind: ir.Text, Text: "", ESI: rawValue(item)})
		}
	}
	flush()
	return msgs
}

func normalizeResponsesRole(role string) string {
	switch strings.ToLower(role) {
	case "developer", "system":
		return role
	case "assistant", "user", "tool":
		return strings.ToLower(role)
	}
	return role
}

func decodeResponsesContent(role string, v any, diags *[]ir.ConversionDiagnostic) []ir.Part {
	if v == nil {
		return nil
	}
	if s, ok := v.(string); ok {
		if s == "" {
			return nil
		}
		return []ir.Part{{Kind: ir.Text, Text: s}}
	}
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var out []ir.Part
	for _, cv := range arr {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(cm, "type")
		switch typ {
		case "input_text", "output_text", "text":
			out = append(out, ir.Part{Kind: ir.Text, Text: strField(cm, "text")})
		case "input_image", "image_url":
			p := ir.Part{Kind: ir.Image, Detail: strField(cm, "detail")}
			if u := strField(cm, "image_url"); u != "" {
				p.URL = u
			} else if iu := mapField(cm, "image"); iu != nil {
				p.URL = strField(iu, "url")
			} else if u := strField(cm, "url"); u != "" {
				p.URL = u
			}
			out = append(out, p)
		case "input_file":
			p := ir.Part{Kind: ir.File}
			if u := strField(cm, "file_url"); u != "" {
				p.URL = u
			}
			if d := strField(cm, "file_data"); d != "" {
				p.Data = d
			}
			if fn := strField(cm, "filename"); fn != "" {
				out = append(out, ir.Part{Kind: ir.Text, Text: fn})
				_ = fn
			}
			out = append(out, p)
		case "reasoning_text", "thinking":
			out = append(out, ir.Part{Kind: ir.Thinking, Text: strField(cm, "text")})
		default:
			addDiag(diags, presDiag("unknown_content_part", "content."+typ,
				fmt.Sprintf("unknown Responses content part %q carried opaquely in ESI", typ), "responses", "responses"))
			out = append(out, ir.Part{Kind: ir.Text, ESI: rawValue(cm)})
		}
	}
	return out
}

func responsesOutputText(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	if arr, ok := v.([]any); ok {
		var b strings.Builder
		for _, x := range arr {
			if m, ok := x.(map[string]any); ok {
				b.WriteString(strField(m, "text"))
			}
		}
		return b.String()
	}
	if m, ok := v.(map[string]any); ok {
		if t := strField(m, "text"); t != "" {
			return t
		}
	}
	return string(rawValue(v))
}

func reasoningSummaryText(item map[string]any) string {
	if arr, ok := item["summary"].([]any); ok {
		var b strings.Builder
		for _, x := range arr {
			if m, ok := x.(map[string]any); ok {
				b.WriteString(strField(m, "text"))
			}
		}
		return b.String()
	}
	return ""
}

func responsesSearchPart(item map[string]any) ir.Part {
	action := mapField(item, "action")
	query := ""
	if action != nil {
		query = strField(action, "query")
	}
	if query == "" {
		query = strField(item, "query")
	}
	return ir.Part{Kind: ir.WebSearch, ID: strField(item, "id"), Text: query, ESI: rawValue(item)}
}

func responsesToolSearchPart(item map[string]any) ir.Part {
	q := ""
	if args := mapField(item, "arguments"); args != nil {
		q = strField(args, "query")
	}
	if q == "" {
		if s := argumentsText(item["arguments"]); s != "" {
			q = s
		}
	}
	id := strField(item, "call_id")
	if id == "" {
		id = strField(item, "id")
	}
	return ir.Part{Kind: ir.ToolResult, CallID: id, Name: "tool_search", Text: q, Loads: []string{}, ESI: rawValue(item)}
}

func hostedCallText(item map[string]any) string {
	if action := mapField(item, "action"); action != nil {
		if q := strField(action, "query"); q != "" {
			return q
		}
	}
	if c := strField(item, "code"); c != "" {
		return c
	}
	if o := strField(item, "output"); o != "" {
		return o
	}
	if args := argumentsText(item["arguments"]); args != "" {
		return args
	}
	return ""
}

func decodeResponsesTools(arr []any, diags *[]ir.ConversionDiagnostic) []ir.Tool {
	var out []ir.Tool
	for i, tv := range arr {
		tm, ok := tv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(tm, "type")
		path := fmt.Sprintf("tools[%d]", i)
		switch typ {
		case "function", "":
			t := ir.Tool{Name: strField(tm, "name"), Description: strField(tm, "description"),
				Schema: rawField(tm, "parameters"), Strict: boolField(tm, "strict")}
			if t.Schema == nil && hasField(tm, "parameters") {
				t.Schema = rawField(tm, "parameters")
			}
			out = append(out, t)
		case "namespace":
			members := arrField(tm, "tools")
			ns := strField(tm, "name")
			var subs []ir.Tool
			for _, mv := range members {
				mm, ok := mv.(map[string]any)
				if !ok {
					continue
				}
				if strField(mm, "type") == "namespace" {
					inner := decodeResponsesTools([]any{mv}, diags)
					subs = append(subs, inner...)
					continue
				}
				sub := ir.Tool{Name: joinNS(ns, strField(mm, "name")), Description: strField(mm, "description"),
					Schema: rawField(mm, "parameters"), Strict: boolField(mm, "strict")}
				sub.Namespace = ns
				subs = append(subs, sub)
			}
			// flatten nested namespace groups two levels deep into ns__name leaves
			flat := flattenTools([]ir.Tool{{Name: ns, Tools: subs}})
			out = append(out, flat...)
		case "custom":
			t := ir.Tool{Name: strField(tm, "name"), Description: strField(tm, "description"),
				Custom: &ir.CustomTool{}}
			if f := mapField(tm, "format"); f != nil {
				t.Custom.Syntax = strField(f, "syntax")
				t.Custom.Definition = strField(f, "definition")
				if t.Custom.Syntax == "" {
					t.Custom.Syntax = strField(f, "type")
				}
			}
			out = append(out, t)
		case "web_search", "web_search_preview", "code_interpreter", "mcp",
			"code_execution", "image_generation", "file_search", "computer_use_preview",
			"tool_search":
			t := decodeResponsesHostedTool(tm, typ, path, diags)
			out = append(out, t)
		default:
			addDiag(diags, lossyDiag("unsupported_tool_declaration", path,
				fmt.Sprintf("Responses tool type %q has no normalized form; declaration dropped", typ), "responses", "responses"))
		}
	}
	return out
}

func decodeResponsesHostedTool(tm map[string]any, typ, path string, diags *[]ir.ConversionDiagnostic) ir.Tool {
	hosted := typ
	switch typ {
	case "web_search_preview":
		hosted = "web_search"
	case "code_execution":
		hosted = "code_interpreter"
	}
	name := hosted
	opts := map[string]any{}
	for k, v := range tm {
		if k == "type" || k == "name" {
			continue
		}
		opts[k] = v
	}
	var rawOpts json.RawMessage
	if len(opts) > 0 {
		rawOpts = rawValue(opts)
	}
	// server_label/server_url for mcp ride in HostedOpts (no normalized cell)
	return ir.Tool{Name: name, Hosted: hosted, HostedOpts: rawOpts}
}

func decodeResponsesToolChoice(v any) ir.ToolChoice {
	if v == nil {
		return ir.ToolChoice{}
	}
	if s, ok := v.(string); ok {
		switch s {
		case "auto", "none", "required":
			return ir.ToolChoice{Mode: s}
		case "":
			return ir.ToolChoice{}
		default:
			return ir.ToolChoice{Name: s}
		}
	}
	if m, ok := v.(map[string]any); ok {
		typ := strField(m, "type")
		switch typ {
		case "function":
			return ir.ToolChoice{Name: strField(m, "name")}
		case "allowed_tools":
			tc := ir.ToolChoice{Mode: strField(m, "mode")}
			if names := stringArr(m["tools"]); len(names) > 0 {
				tc.Name = names[0]
			}
			return tc
		case "auto", "none", "required":
			tc := ir.ToolChoice{Mode: typ}
			if n := strField(m, "name"); n != "" {
				tc.Name = n
			}
			return tc
		default:
			if n := strField(m, "name"); n != "" {
				return ir.ToolChoice{Name: n}
			}
			return ir.ToolChoice{Mode: typ}
		}
	}
	return ir.ToolChoice{}
}

func encodeResponsesToolChoice(tc ir.ToolChoice) any {
	if tc.Name != "" {
		return map[string]any{"type": "function", "name": tc.Name}
	}
	if tc.Mode != "" {
		return tc.Mode
	}
	return nil
}

// ---------- responses request encode ----------

func (c responsesCodec) EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	if req == nil {
		return nil, nil, fmt.Errorf("dialect: nil request")
	}
	var diags []ir.ConversionDiagnostic
	out := map[string]any{}
	if req.Model != "" {
		out["model"] = req.Model
	}
	if req.System != "" {
		out["instructions"] = req.System
	}
	items := encodeResponsesInput(req, &diags)
	if items != nil {
		out["input"] = items
	}
	if tools := encodeResponsesTools(req, &diags); tools != nil {
		out["tools"] = tools
	}
	if req.MaxTokens != 0 {
		out["max_output_tokens"] = req.MaxTokens
	}
	if req.Temp != nil {
		out["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop"] = req.Stop
	}
	if req.Stream {
		out["stream"] = true
	}
	if req.Effort != "" {
		if req.Effort == "none" {
			out["reasoning"] = map[string]any{"effort": "none"}
		} else {
			out["reasoning"] = map[string]any{"effort": req.Effort}
		}
	} else if req.ThinkOff {
		out["reasoning"] = map[string]any{"effort": "none"}
	} else if req.Thinking {
		out["reasoning"] = map[string]any{"effort": "medium"}
	}
	if len(req.Include) > 0 {
		out["include"] = req.Include
	}
	if req.Text != nil {
		var tv any
		if err := json.Unmarshal(req.Text, &tv); err == nil {
			out["text"] = tv
		}
	}
	if req.WebAccess != nil {
		var wv any
		if err := json.Unmarshal(req.WebAccess, &wv); err == nil {
			out["external_web_access"] = wv
		}
	}
	if tc := encodeResponsesToolChoice(req.ToolChoice); tc != nil {
		out["tool_choice"] = tc
	}
	if req.ToolChoice.Parallel != nil {
		out["parallel_tool_calls"] = *req.ToolChoice.Parallel
	}
	if req.PreviousResponseID != "" {
		out["previous_response_id"] = req.PreviousResponseID
	}
	if req.Store != nil {
		out["store"] = *req.Store
	}
	mergeRawInto(out, req, "responses", &diags)
	body, err := marshalBody(out)
	return body, diags, err
}

func encodeResponsesInput(req *ir.Request, diags *[]ir.ConversionDiagnostic) []any {
	var items []any
	for mi, m := range req.Messages {
		role := m.Role
		if role == "" {
			role = "user"
		}
		path := fmt.Sprintf("messages[%d]", mi)
		var content []any
		flushContent := func() {
			if len(content) == 0 {
				return
			}
			items = append(items, map[string]any{"type": "message", "role": responsesWireRole(role), "content": content})
			content = nil
		}
		for _, p := range m.Parts {
			if p.Kind != ir.Text && p.Kind != ir.Image && p.Kind != ir.File {
				flushContent()
			}
			switch p.Kind {
			case ir.Thinking:
				if p.SealedBy == "responses" && len(p.Sealed) > 0 {
					var v any
					if err := json.Unmarshal(p.Sealed, &v); err == nil {
						items = append(items, v)
						continue
					}
				}
				if len(p.Sealed) > 0 {
					addDiag(diags, lossyDiag("sealed_cell_dropped_cross_dialect", path+".sealed",
						fmt.Sprintf("sealed cell signed by %q cannot be returned to responses verbatim; dropped", p.SealedBy), req.SourceFormat, "responses"))
				}
				if p.Text != "" || p.Signature != "" {
					item := map[string]any{"type": "reasoning"}
					if p.Text != "" {
						item["summary"] = []any{map[string]any{"type": "summary_text", "text": p.Text}}
					}
					if p.SignedBy == "responses" && p.Signature != "" {
						item["encrypted_content"] = p.Signature
					}
					items = append(items, item)
				}
			case ir.ToolCall:
				name := encodeToolName(p.Name, req.Tools)
				if isCustomTool(p.Name, req.Tools) || looksLikeTextCall(p) {
					items = append(items, map[string]any{"type": "custom_tool_call", "call_id": p.ID, "name": name, "input": p.Text})
				} else {
					items = append(items, map[string]any{"type": "function_call", "call_id": p.ID, "name": name,
						"arguments": argsString(p.Args, p.Text)})
				}
			case ir.ToolResult:
				if len(p.Loads) > 0 || p.Name == "tool_search" {
					items = append(items, map[string]any{"type": "tool_search_output", "call_id": p.CallID,
						"tools": p.Loads})
					continue
				}
				items = append(items, map[string]any{"type": "function_call_output", "call_id": p.CallID, "output": p.Text})
			case ir.WebSearch:
				if len(p.ESI) > 0 && rawItemType(p.ESI) != "" {
					var v any
					if err := json.Unmarshal(p.ESI, &v); err == nil {
						items = append(items, v)
						continue
					}
				}
				items = append(items, map[string]any{"type": "web_search_call", "id": p.ID,
					"action": map[string]any{"type": "search", "query": p.Text}})
			case ir.Text, ir.Image, ir.File:
				content = append(content, encodeResponsesContentPart(responsesWireRole(role), p))
			default:
				if len(p.ESI) > 0 {
					var v any
					if err := json.Unmarshal(p.ESI, &v); err == nil {
						items = append(items, v)
						continue
					}
				}
				addDiag(diags, presDiag("part_unrepresentable", path,
					fmt.Sprintf("part kind %q has no Responses input item; dropped", p.Kind), req.SourceFormat, "responses"))
			}
		}
		flushContent()
		if req.System != "" && len(m.Parts) == 0 {
			continue
		}
	}
	return items
}

func responsesWireRole(role string) string {
	if role == "system" {
		return "system"
	}
	return role
}

func encodeResponsesContentPart(role string, p ir.Part) any {
	switch p.Kind {
	case ir.Image:
		if p.URL != "" {
			body := map[string]any{"type": "input_image", "image_url": p.URL}
			if p.Detail != "" {
				body["detail"] = p.Detail
			}
			return body
		}
		body := map[string]any{"type": "input_image"}
		if p.Data != "" {
			body["image_url"] = "data:" + mediaOr(p.MediaType, "image/png") + ";base64," + p.Data
		}
		if p.Detail != "" {
			body["detail"] = p.Detail
		}
		return body
	case ir.File:
		body := map[string]any{"type": "input_file"}
		if p.URL != "" {
			body["file_url"] = p.URL
		}
		if p.Data != "" {
			body["file_data"] = p.Data
		}
		return body
	default:
		typ := "input_text"
		if role == "assistant" {
			typ = "output_text"
		}
		body := map[string]any{"type": typ, "text": p.Text}
		if role == "assistant" {
			body["annotations"] = []any{}
		}
		return body
	}
}

func mediaOr(m, def string) string {
	if m != "" {
		return m
	}
	return def
}

func looksLikeTextCall(p ir.Part) bool {
	return len(p.Args) == 0 && p.Text != "" && !looksLikeJSON(p.Text)
}

func encodeResponsesTools(req *ir.Request, diags *[]ir.ConversionDiagnostic) []any {
	var out []any
	for _, t := range flattenTools(req.Tools) {
		path := "tools." + t.Name
		if t.Hosted != "" {
			out = append(out, encodeResponsesHostedTool(t, req, diags, path))
			continue
		}
		if t.Custom != nil {
			body := map[string]any{"type": "custom", "name": t.Name}
			if t.Description != "" {
				body["description"] = t.Description
			}
			fmtv := map[string]any{"type": "grammar", "syntax": t.Custom.Syntax, "definition": t.Custom.Definition}
			if t.Custom.Syntax == "" && t.Custom.Definition == "" {
				fmtv = map[string]any{"type": "text"}
			}
			body["format"] = fmtv
			out = append(out, body)
			continue
		}
		body := map[string]any{"type": "function", "name": t.Name}
		if t.Description != "" {
			body["description"] = t.Description
		}
		if t.Schema != nil {
			var sv any
			if err := json.Unmarshal(t.Schema, &sv); err == nil {
				body["parameters"] = sv
			} else {
				body["parameters"] = t.Schema
			}
		}
		if t.Strict {
			body["strict"] = true
		}
		out = append(out, body)
	}
	return out
}

func encodeResponsesHostedTool(t ir.Tool, req *ir.Request, diags *[]ir.ConversionDiagnostic, path string) map[string]any {
	hosted := t.Hosted
	typ := hosted
	switch hosted {
	case "web_search":
		typ = "web_search"
	case "code_interpreter":
		typ = "code_interpreter"
	case "mcp":
		typ = "mcp"
	case "code_execution":
		typ = "code_interpreter"
	default:
		typ = hosted
	}
	body := map[string]any{"type": typ}
	opts := hostedOptsMap(t)
	if hosted == "web_search" {
		// responses web_search takes no name; carry opts verbatim
	} else if hosted == "mcp" {
		// keep opts (server_label/server_url/…) below
	}
	if opts != nil {
		for k, v := range opts {
			body[k] = v
		}
	}
	if hosted == "mcp" {
		if _, ok := body["server_label"]; !ok && t.Name != "" && t.Name != "mcp" {
			body["server_label"] = t.Name
		}
	}
	_ = req
	return body
}

// ---------- responses response decode ----------

func (c responsesCodec) DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	var diags []ir.ConversionDiagnostic
	events := []ir.Event{{Kind: ir.KStart, MsgID: strField(m, "id"), Model: strField(m, "model")}}
	events = append(events, responsesOutputEvents(m, &diags)...)
	status := strField(m, "status")
	stop := responsesStopWord(m, status, events)
	events = append(events, responsesStopEvent(stop, strField(m, "id")))
	if u, ok := m["usage"].(map[string]any); ok {
		events = append(events, ir.Event{Kind: ir.KUsage, Usage: decodeResponsesUsage(u)})
	}
	if e := m["error"]; e != nil {
		events = append(events, ir.Event{Kind: ir.KError, Text: responsesErrorText(e), Code: responsesErrorCode(e)})
	}
	return events, diags, nil
}

func responsesErrorText(e any) string {
	if em, ok := e.(map[string]any); ok {
		if t := strField(em, "message"); t != "" {
			return t
		}
	}
	return fmt.Sprintf("%v", e)
}

func responsesErrorCode(e any) string {
	if em, ok := e.(map[string]any); ok {
		if c := em["code"]; c != nil {
			return fmt.Sprintf("%v", c)
		}
		if t := strField(em, "type"); t != "" {
			return t
		}
	}
	return ""
}

func responsesOutputEvents(m map[string]any, diags *[]ir.ConversionDiagnostic) []ir.Event {
	var events []ir.Event
	for i, ov := range arrField(m, "output") {
		item, ok := ov.(map[string]any)
		if !ok {
			continue
		}
		events = append(events, responsesOutputItemEvents(item, i, diags)...)
	}
	return events
}

func responsesOutputItemEvents(item map[string]any, idx int, diags *[]ir.ConversionDiagnostic) []ir.Event {
	typ := strField(item, "type")
	path := fmt.Sprintf("output[%d]", idx)
	switch typ {
	case "message":
		var events []ir.Event
		for _, cv := range arrField(item, "content") {
			cm, ok := cv.(map[string]any)
			if !ok {
				continue
			}
			ct := strField(cm, "type")
			switch ct {
			case "output_text", "text":
				events = append(events, ir.Event{Kind: ir.KText, Text: strField(cm, "text")})
			case "refusal":
				events = append(events, ir.Event{Kind: ir.KText, Text: strField(cm, "refusal")})
			default:
				addDiag(diags, presDiag("unknown_content_part", path+"."+ct,
					fmt.Sprintf("unknown Responses content part %q carried opaquely", ct), "responses", "responses"))
				events = append(events, ir.Event{Kind: ir.KText, Text: strField(cm, "text"), RawMessage: rawValue(cm)})
			}
		}
		if len(events) == 0 && strField(item, "content") != "" {
			events = append(events, ir.Event{Kind: ir.KText, Text: strField(item, "content")})
		}
		return events
	case "reasoning":
		var events []ir.Event
		rid := strField(item, "id")
		events = append(events, ir.Event{Kind: ir.KThinkStart, ID: rid})
		if txt := reasoningSummaryText(item); txt != "" {
			events = append(events, ir.Event{Kind: ir.KThink, Text: txt})
		}
		if enc := strField(item, "encrypted_content"); enc != "" {
			events = append(events, ir.Event{Kind: ir.KSealed, Text: string(rawValue(item)), Name: "responses"})
		}
		return events
	case "function_call":
		id := strField(item, "call_id")
		if id == "" {
			id = strField(item, "id")
		}
		name := strField(item, "name")
		args := argumentsText(item["arguments"])
		evs := []ir.Event{{Kind: ir.KToolStart, ID: id, Name: name}}
		if args != "" {
			evs = append(evs, ir.Event{Kind: ir.KToolArgs, ID: id, Name: name, Text: args})
		}
		return evs
	case "custom_tool_call":
		// Free text travels as KToolArgs text (ir.go: custom uses
		// Part.Text; event text channel is the streaming analogue).
		id := strField(item, "call_id")
		if id == "" {
			id = strField(item, "id")
		}
		name := strField(item, "name")
		evs := []ir.Event{{Kind: ir.KToolStart, ID: id, Name: name}}
		if inp := strField(item, "input"); inp != "" {
			evs = append(evs, ir.Event{Kind: ir.KToolArgs, ID: id, Name: name, Text: inp})
		}
		return evs
	case "web_search_call":
		p := responsesSearchPart(item)
		return []ir.Event{{Kind: ir.KSearch, ID: p.ID, Text: p.Text, Hits: responsesSearchHits(item), RawMessage: rawValue(item)}}
	case "tool_search_call":
		p := responsesToolSearchPart(item)
		return []ir.Event{{Kind: ir.KSearch, ID: p.CallID, Name: "tool_search", Text: p.Text, RawMessage: rawValue(item)}}
	case "code_interpreter_call", "mcp_call", "mcp_list_tools":
		ev := ir.Event{Kind: ir.KText, Text: hostedCallText(item), RawMessage: rawValue(item)}
		if errv := item["error"]; errv != nil && fmt.Sprintf("%v", errv) != "<nil>" {
			ev.Code = responsesErrorCode(errv)
			if t := responsesErrorText(errv); t != "" {
				ev.Text = t
			}
		}
		// keep code/output observable in Text when present
		if c := strField(item, "code"); c != "" && !strings.Contains(ev.Text, c) {
			ev.Text = c + " " + ev.Text
		}
		if o := strField(item, "output"); o != "" && !strings.Contains(ev.Text, o) {
			ev.Text = strings.TrimSpace(ev.Text + " " + o)
		}
		return []ir.Event{ev}
	default:
		addDiag(diags, presDiag("unknown_output_item", path+"."+typ,
			fmt.Sprintf("unknown Responses output item %q carried opaquely in RawMessage", typ), "responses", "responses"))
		return []ir.Event{{Kind: ir.KText, Text: hostedCallText(item), RawMessage: rawValue(item)}}
	}
}

func responsesSearchHits(item map[string]any) []ir.Hit {
	var hits []ir.Hit
	for _, hv := range arrField(item, "results") {
		hm, ok := hv.(map[string]any)
		if !ok {
			continue
		}
		hits = append(hits, ir.Hit{Title: strField(hm, "title"), URL: strField(hm, "url"), Snippet: strField(hm, "snippet")})
	}
	return hits
}

func responsesStopWord(m map[string]any, status string, events []ir.Event) string {
	hasTool := false
	for _, e := range events {
		if e.Kind == ir.KToolStart {
			hasTool = true
		}
	}
	if status == "incomplete" {
		reason := ""
		if inc, ok := m["incomplete_details"].(map[string]any); ok {
			reason = strField(inc, "reason")
		}
		if reason == "content_filter" {
			return "filter"
		}
		return "length"
	}
	if hasTool {
		return "tool"
	}
	return "stop"
}

func responsesStopEvent(stop, _ string) ir.Event {
	return ir.Event{Kind: ir.KStop, Stop: stop}
}

func decodeResponsesUsage(u map[string]any) ir.Usage {
	usage := ir.Usage{Input: intField(u, "input_tokens"), Output: intField(u, "output_tokens")}
	if d, ok := u["input_tokens_details"].(map[string]any); ok {
		usage.CacheRead = intField(d, "cached_tokens")
		usage.CacheWrite = intField(d, "cache_write_tokens")
	}
	if d, ok := u["output_tokens_details"].(map[string]any); ok {
		usage.Reasoning = intField(d, "reasoning_tokens")
	}
	return usage
}

func encodeResponsesUsage(u ir.Usage) map[string]any {
	out := map[string]any{
		"input_tokens":  u.Input,
		"output_tokens": u.Output,
		"total_tokens":  u.Input + u.Output,
	}
	ind := map[string]any{}
	if u.CacheRead != 0 {
		ind["cached_tokens"] = u.CacheRead
	}
	if u.CacheWrite != 0 {
		ind["cache_write_tokens"] = u.CacheWrite
	}
	if len(ind) > 0 {
		out["input_tokens_details"] = ind
	}
	if u.Reasoning != 0 {
		out["output_tokens_details"] = map[string]any{"reasoning_tokens": u.Reasoning}
	}
	return out
}

// ---------- responses response encode ----------

func (c responsesCodec) EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	var diags []ir.ConversionDiagnostic
	msgID, model := "", ""
	var items []any
	var usage *ir.Usage
	stop := "stop"
	hasTool := false
	var textBuf strings.Builder
	itCounter := 0
	flushText := func() {
		if textBuf.Len() > 0 {
			items = append(items, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": textBuf.String()}}})
			textBuf.Reset()
		}
	}
	for _, ev := range events {
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
		case ir.KText:
			textBuf.WriteString(ev.Text)
		case ir.KThink:
			flushText()
			if ev.Text != "" {
				items = append(items, map[string]any{"type": "reasoning",
					"summary": []any{map[string]any{"type": "summary_text", "text": ev.Text}}})
			}
		case ir.KSealed:
			flushText()
			if ev.Name == "responses" || ev.Name == "" {
				var v any
				if err := json.Unmarshal([]byte(ev.Text), &v); err == nil {
					items = append(items, v)
					continue
				}
			}
			addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", "output.sealed",
				fmt.Sprintf("sealed cell signed by %q not returned to responses verbatim; dropped", ev.Name), "", "responses"))
		case ir.KSig:
			if ev.Name == "responses" && ev.Text != "" {
				flushText()
				items = append(items, map[string]any{"type": "reasoning", "encrypted_content": ev.Text})
			} else if ev.Text != "" {
				addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", "output.signature",
					fmt.Sprintf("signature from %q not returned to responses; dropped", ev.Name), "", "responses"))
			}
		case ir.KToolStart:
			hasTool = true
			flushText()
			itCounter++
			_ = itCounter
			// may be immediately followed by KToolArgs; collect via lookahead by index
			items = append(items, pendingToolItem(events, ev))
			// mark consumed args by index scan in second pass: handled below
			_ = ev
		case ir.KSearch:
			flushText()
			itCounter++
			if ev.Name == "tool_search" {
				items = append(items, map[string]any{"type": "tool_search_call", "id": ev.ID,
					"call_id": ev.ID, "status": "completed",
					"arguments": map[string]any{"query": ev.Text}})
				continue
			}
			action := map[string]any{"type": "search", "query": ev.Text}
			item := map[string]any{"type": "web_search_call", "id": wsCallID(ev.ID, itCounter),
				"status": "completed", "action": action}
			if len(ev.Hits) > 0 {
				var res []any
				for _, h := range ev.Hits {
					res = append(res, map[string]any{"title": h.Title, "url": h.URL, "snippet": h.Snippet})
				}
				item["results"] = res
			}
			items = append(items, item)
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			flushText()
			items = append(items, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": ev.Text}}})
		case ir.KAdvice:
			flushText()
			itCounter++
			items = append(items, map[string]any{"type": "advisor_call", "id": ev.ID, "status": "completed",
				"text": ev.Text})
		case ir.KAlive:
		}
	}
	flushText()
	// Second pass: fold KToolArgs into preceding function_call items.
	items = foldToolArgs(events, items)
	if hasTool {
		stop = "tool"
	}
	status := "completed"
	switch stop {
	case "length", "filter":
		status = "incomplete"
	}
	out := map[string]any{"id": msgID, "status": status, "model": model, "output": nonNilArr(items)}
	if status == "incomplete" {
		reason := "max_output_tokens"
		if stop == "filter" {
			reason = "content_filter"
		}
		out["incomplete_details"] = map[string]any{"reason": reason}
	}
	if usage != nil {
		out["usage"] = encodeResponsesUsage(*usage)
	}
	body, err := marshalBody(out)
	return body, diags, err
}

func pendingToolItem(events []ir.Event, start ir.Event) map[string]any {
	return map[string]any{"type": "function_call", "id": start.ID, "call_id": start.ID,
		"name": start.Name, "arguments": "", "status": "completed"}
}

// foldToolArgs merges collected KToolArgs text into function_call items in
// order. Custom free-text (non-JSON args) becomes custom_tool_call items.
func foldToolArgs(events []ir.Event, items []any) []any {
	// Rebuild: walk events again building call items with accumulated args.
	var out []any
	ti := 0 // index into items for call items is messy; rebuild from scratch instead
	_ = ti
	callIdx := map[string]int{} // call_id -> index in out (only for function calls)
	var textBuf strings.Builder
	flush := func() {
		if textBuf.Len() > 0 {
			out = append(out, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": textBuf.String()}}})
			textBuf.Reset()
		}
	}
	// items already contains non-tool items in order plus placeholder
	// function_call items; we instead reconstruct fully here.
	_ = callIdx
	_ = flush
	return rebuildResponsesItems(events)
}

func rebuildResponsesItems(events []ir.Event) []any {
	var items []any
	var textBuf strings.Builder
	flush := func() {
		if textBuf.Len() > 0 {
			items = append(items, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": textBuf.String()}}})
			textBuf.Reset()
		}
	}
	i := 0
	forceCustom := false
	_ = forceCustom
	for i < len(events) {
		ev := events[i]
		i++
		switch ev.Kind {
		case ir.KText:
			textBuf.WriteString(ev.Text)
		case ir.KThink:
			flush()
			if ev.Text != "" {
				items = append(items, map[string]any{"type": "reasoning",
					"summary": []any{map[string]any{"type": "summary_text", "text": ev.Text}}})
			}
		case ir.KSealed:
			flush()
			if ev.Name == "responses" || ev.Name == "" {
				var v any
				if err := json.Unmarshal([]byte(ev.Text), &v); err == nil {
					items = append(items, v)
				}
			}
		case ir.KSig:
			if ev.Name == "responses" && ev.Text != "" {
				flush()
				items = append(items, map[string]any{"type": "reasoning", "encrypted_content": ev.Text})
			}
		case ir.KToolStart:
			flush()
			args := ev.Text
			for i < len(events) && events[i].Kind == ir.KToolArgs {
				args += events[i].Text
				i++
			}
			if !looksLikeJSON(args) && strings.TrimSpace(args) != "" {
				items = append(items, map[string]any{"type": "custom_tool_call", "id": ev.ID,
					"call_id": ev.ID, "name": ev.Name, "input": args, "status": "completed"})
			} else {
				items = append(items, map[string]any{"type": "function_call", "id": ev.ID,
					"call_id": ev.ID, "name": ev.Name, "arguments": args, "status": "completed"})
			}
		case ir.KToolArgs:
			// orphan args without a start header: emit as function_call with empty name
			flush()
			items = append(items, map[string]any{"type": "function_call", "call_id": ev.ID,
				"name": ev.Name, "arguments": ev.Text, "status": "completed"})
		case ir.KSearch:
			flush()
			if ev.Name == "tool_search" {
				items = append(items, map[string]any{"type": "tool_search_call", "id": ev.ID,
					"call_id": ev.ID, "status": "completed", "arguments": map[string]any{"query": ev.Text}})
				continue
			}
			item := map[string]any{"type": "web_search_call", "id": wsCallID(ev.ID, len(items)+1),
				"status": "completed", "action": map[string]any{"type": "search", "query": ev.Text}}
			if len(ev.Hits) > 0 {
				var res []any
				for _, h := range ev.Hits {
					res = append(res, map[string]any{"title": h.Title, "url": h.URL, "snippet": h.Snippet})
				}
				item["results"] = res
			}
			items = append(items, item)
		case ir.KAdvice:
			flush()
			items = append(items, map[string]any{"type": "advisor_call", "id": ev.ID, "status": "completed", "text": ev.Text})
		case ir.KError:
			flush()
			items = append(items, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": ev.Text}}})
		}
	}
	flush()
	return items
}

func nonNilArr(a []any) []any {
	if a == nil {
		return []any{}
	}
	return a
}

// ---------- responses stream decode ----------

func (c responsesCodec) DecodeStream(r io.Reader, sink func(ir.Event) error) error {
	started := false
	usageSent := false
	sawStreamItems := false
	thinkDeltaSeen := false
	customArgsSeen := false
	sawToolCall := false
	return scanSSE(r, func(event string, data []byte) error {
		payload := strings.TrimSpace(string(data))
		if payload == "" {
			return nil
		}
		if payload == "[DONE]" {
			return nil
		}
		m, err := parseObj(data)
		if err != nil {
			return nil // tolerate malformed keep-alive frames
		}
		typ := strField(m, "type")
		if typ == "" {
			typ = event
		}
		var emit []ir.Event
		switch typ {
		case "response.created", "response.in_progress":
			if !started {
				ev := ir.Event{Kind: ir.KStart}
				if resp := mapField(m, "response"); resp != nil {
					ev.MsgID = strField(resp, "id")
					ev.Model = strField(resp, "model")
				}
				emit = append(emit, ev)
				started = true
			}
		case "response.output_text.delta":
			emit = append(emit, ir.Event{Kind: ir.KText, Text: strField(m, "delta")})
			sawStreamItems = true
		case "response.reasoning.delta", "response.reasoning_summary_text.delta":
			emit = append(emit, ir.Event{Kind: ir.KThink, Text: strField(m, "delta")})
			thinkDeltaSeen = true
			sawStreamItems = true
		case "response.reasoning_summary_text.done":
			// deltas already carried this summary; a done frame repeating it would duplicate reasoning
			if !thinkDeltaSeen {
				emit = append(emit, ir.Event{Kind: ir.KThink, Text: strField(m, "text")})
				thinkDeltaSeen = true
			}
		case "response.reasoning_summary_part.added":
			// a new summary part starts; its done frame may be the only carrier of its text
			thinkDeltaSeen = false
		case "response.output_item.added":
			item := mapField(m, "item")
			if item != nil {
				if strField(item, "type") == "reasoning" {
					thinkDeltaSeen = false
				}
				if t := strField(item, "type"); t == "function_call" || t == "custom_tool_call" {
					sawToolCall = true
				}
				events := responsesStreamItemAdded(item)
				emit = append(emit, events...)
				if len(events) > 0 {
					sawStreamItems = true
				}
			}
		case "response.function_call_arguments.delta":
			emit = append(emit, ir.Event{Kind: ir.KToolArgs, ID: strField(m, "call_id"), Text: strField(m, "delta")})
			sawStreamItems = true
			sawToolCall = true
		case "response.custom_tool_call_input.delta":
			emit = append(emit, ir.Event{Kind: ir.KToolArgs, Text: strField(m, "delta")})
			customArgsSeen = true
			sawStreamItems = true
			sawToolCall = true
		case "response.output_item.done":
			item := mapField(m, "item")
			if item != nil {
				if t := strField(item, "type"); t == "function_call" || t == "custom_tool_call" {
					sawToolCall = true
				}
				events := responsesStreamItemDone(item)
				// custom_tool_call done re-sends the full input; input deltas already carried it
				if strField(item, "type") == "custom_tool_call" && customArgsSeen {
					events = nil
				}
				emit = append(emit, events...)
				if len(events) > 0 {
					sawStreamItems = true
				}
			}
		case "response.completed", "response.incomplete":
			resp := mapField(m, "response")
			if resp != nil {
				if !sawStreamItems {
					// response-only stream: the full payload lives in completed.output
					emit = append(emit, responsesOutputEvents(resp, &[]ir.ConversionDiagnostic{})...)
				}
				// delta stream: items already streamed; completed only adds usage + stop (TS responses-stream.ts 口径)
				if u, ok := resp["usage"].(map[string]any); ok && !usageSent {
					emit = append(emit, ir.Event{Kind: ir.KUsage, Usage: decodeResponsesUsage(u)})
					usageSent = true
				}
				stopEvents := emit
				if sawToolCall {
					stopEvents = append(stopEvents, ir.Event{Kind: ir.KToolStart})
				}
				stop := responsesStopWord(resp, strField(resp, "status"), stopEvents)
				emit = append(emit, responsesStopEvent(stop, ""))
			}
		case "response.error", "error":
			emit = append(emit, ir.Event{Kind: ir.KError, Text: responsesErrorText(m["error"]), Code: responsesErrorCode(m["error"])})
		}
		for _, e := range emit {
			if err := sink(e); err != nil {
				return err
			}
		}
		return nil
	})
}

func responsesStreamItemAdded(item map[string]any) []ir.Event {
	typ := strField(item, "type")
	switch typ {
	case "reasoning":
		return []ir.Event{{Kind: ir.KThinkStart, ID: strField(item, "id")}}
	case "function_call":
		id := strField(item, "call_id")
		if id == "" {
			id = strField(item, "id")
		}
		name := strField(item, "name")
		evs := []ir.Event{{Kind: ir.KToolStart, ID: id, Name: name}}
		if a := argumentsText(item["arguments"]); a != "" {
			evs = append(evs, ir.Event{Kind: ir.KToolArgs, ID: id, Name: name, Text: a})
		}
		return evs
	case "custom_tool_call":
		id := strField(item, "call_id")
		if id == "" {
			id = strField(item, "id")
		}
		return []ir.Event{{Kind: ir.KToolStart, ID: id, Name: strField(item, "name")}}
	case "web_search_call":
		p := responsesSearchPart(item)
		return []ir.Event{{Kind: ir.KSearch, ID: p.ID, Text: p.Text, RawMessage: rawValue(item)}}
	}
	return nil
}

func responsesStreamItemDone(item map[string]any) []ir.Event {
	typ := strField(item, "type")
	switch typ {
	case "reasoning":
		var evs []ir.Event
		if enc := strField(item, "encrypted_content"); enc != "" {
			evs = append(evs, ir.Event{Kind: ir.KSealed, Text: string(rawValue(item)), Name: "responses"})
		}
		return evs
	case "custom_tool_call":
		id := strField(item, "call_id")
		if id == "" {
			id = strField(item, "id")
		}
		if inp := strField(item, "input"); inp != "" {
			return []ir.Event{{Kind: ir.KToolArgs, ID: id, Name: strField(item, "name"), Text: inp}}
		}
	}
	return nil
}

// ---------- responses stream encode ----------

func responsesStreamID(prefix string) string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s_%x", prefix, time.Now().UnixNano())
	}
	return prefix + "_" + hex.EncodeToString(b[:])
}

func (c responsesCodec) EncodeStream(w io.Writer, next func() (ir.Event, bool)) error {
	var msgID, model string
	seq := 0
	emit := func(typ string, extra map[string]any) error {
		if extra == nil {
			extra = map[string]any{}
		}
		extra["type"] = typ
		extra["sequence_number"] = seq
		seq++
		return writeSSEEvent(w, typ, extra)
	}

	started := false
	ensureStarted := func() error {
		if started {
			return nil
		}
		started = true
		if msgID == "" {
			msgID = responsesStreamID("resp")
		}
		skeleton := map[string]any{
			"id":                 msgID,
			"object":             "response",
			"created_at":         time.Now().Unix(),
			"status":             "in_progress",
			"incomplete_details": nil,
			"error":              nil,
			"model":              model,
			"output":             []any{},
		}
		if err := emit("response.created", map[string]any{"response": skeleton}); err != nil {
			return err
		}
		return emit("response.in_progress", map[string]any{"response": skeleton})
	}

	outputIndex := 0
	var outputItems []any

	// reasoning state
	reasoningOpen := false
	reasoningItemID := ""
	reasoningIndex := 0
	reasoningBuf := ""

	// text/message state
	textOpen := false
	textItemID := ""
	textIndex := 0
	textBuf := ""

	// tool call state
	toolOpen := false
	toolItemID := ""
	toolCallID := ""
	toolName := ""
	toolArgs := ""
	toolIndex := 0
	toolKind := "" // "function_call" or "custom_tool_call"

	closeReasoning := func() error {
		if !reasoningOpen {
			return nil
		}
		if err := emit("response.reasoning_summary_text.done", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningIndex,
			"summary_index": 0,
			"text":          reasoningBuf,
		}); err != nil {
			return err
		}
		item := map[string]any{
			"type": "reasoning",
			"id":   reasoningItemID,
			"summary": []any{map[string]any{
				"type": "summary_text",
				"text": reasoningBuf,
			}},
		}
		if err := emit("response.output_item.done", map[string]any{
			"output_index": reasoningIndex,
			"item":         item,
		}); err != nil {
			return err
		}
		outputItems = append(outputItems, item)
		reasoningOpen = false
		outputIndex++
		return nil
	}

	closeText := func() error {
		if !textOpen {
			return nil
		}
		if err := emit("response.output_text.done", map[string]any{
			"item_id":       textItemID,
			"output_index":  textIndex,
			"content_index": 0,
			"text":          textBuf,
		}); err != nil {
			return err
		}
		part := map[string]any{"type": "output_text", "text": textBuf, "annotations": []any{}}
		if err := emit("response.content_part.done", map[string]any{
			"item_id":       textItemID,
			"output_index":  textIndex,
			"content_index": 0,
			"part":          part,
		}); err != nil {
			return err
		}
		item := map[string]any{
			"type":   "message",
			"id":     textItemID,
			"status": "completed",
			"role":   "assistant",
			"content": []any{map[string]any{
				"type":        "output_text",
				"text":        textBuf,
				"annotations": []any{},
			}},
		}
		if err := emit("response.output_item.done", map[string]any{
			"output_index": textIndex,
			"item":         item,
		}); err != nil {
			return err
		}
		outputItems = append(outputItems, item)
		textOpen = false
		outputIndex++
		return nil
	}

	closeTool := func() error {
		if !toolOpen {
			return nil
		}
		args := toolArgs
		if args == "" {
			args = "{}"
		}
		if toolKind == "custom_tool_call" {
			item := map[string]any{
				"type":    "custom_tool_call",
				"id":      toolItemID,
				"call_id": toolCallID,
				"name":    toolName,
				"input":   args,
				"status":  "completed",
			}
			// custom_tool_call uses input text; emit done with arguments-shaped field? keep as item.done only.
			if err := emit("response.output_item.done", map[string]any{
				"output_index": toolIndex,
				"item":         item,
			}); err != nil {
				return err
			}
			outputItems = append(outputItems, item)
			toolOpen = false
			outputIndex++
			return nil
		}
		if err := emit("response.function_call_arguments.done", map[string]any{
			"item_id":      toolItemID,
			"output_index": toolIndex,
			"arguments":    args,
		}); err != nil {
			return err
		}
		item := map[string]any{
			"type":      "function_call",
			"id":        toolItemID,
			"call_id":   toolCallID,
			"name":      toolName,
			"arguments": args,
			"status":    "completed",
		}
		if err := emit("response.output_item.done", map[string]any{
			"output_index": toolIndex,
			"item":         item,
		}); err != nil {
			return err
		}
		outputItems = append(outputItems, item)
		toolOpen = false
		outputIndex++
		return nil
	}

	openReasoning := func(id string) error {
		if err := ensureStarted(); err != nil {
			return err
		}
		if reasoningOpen {
			return nil
		}
		reasoningOpen = true
		reasoningItemID = id
		if reasoningItemID == "" {
			reasoningItemID = responsesStreamID("rs")
		}
		reasoningIndex = outputIndex
		reasoningBuf = ""
		return emit("response.output_item.added", map[string]any{
			"output_index": reasoningIndex,
			"item": map[string]any{
				"type":    "reasoning",
				"id":      reasoningItemID,
				"summary": []any{},
			},
		})
	}

	openText := func() error {
		if err := ensureStarted(); err != nil {
			return err
		}
		if reasoningOpen {
			if err := closeReasoning(); err != nil {
				return err
			}
		}
		if textOpen {
			return nil
		}
		textOpen = true
		textItemID = responsesStreamID("msg")
		textIndex = outputIndex
		textBuf = ""
		if err := emit("response.output_item.added", map[string]any{
			"output_index": textIndex,
			"item": map[string]any{
				"type":    "message",
				"id":      textItemID,
				"status":  "in_progress",
				"role":    "assistant",
				"content": []any{},
			},
		}); err != nil {
			return err
		}
		return emit("response.content_part.added", map[string]any{
			"item_id":       textItemID,
			"output_index":  textIndex,
			"content_index": 0,
			"part": map[string]any{
				"type":        "output_text",
				"text":        "",
				"annotations": []any{},
			},
		})
	}

	openTool := func(id, name string, kind string) error {
		if err := ensureStarted(); err != nil {
			return err
		}
		// Close previous text/reasoning to keep output_index ordering sane.
		if textOpen {
			if err := closeText(); err != nil {
				return err
			}
		}
		if reasoningOpen {
			if err := closeReasoning(); err != nil {
				return err
			}
		}
		if toolOpen {
			if err := closeTool(); err != nil {
				return err
			}
		}
		toolOpen = true
		toolKind = kind
		if kind == "custom_tool_call" {
			toolItemID = responsesStreamID("ctc")
		} else {
			toolItemID = responsesStreamID("fc")
		}
		toolCallID = id
		toolName = name
		toolArgs = ""
		toolIndex = outputIndex
		item := map[string]any{
			"type":    toolKind,
			"id":      toolItemID,
			"call_id": toolCallID,
			"name":    toolName,
			"status":  "in_progress",
		}
		if toolKind == "custom_tool_call" {
			item["input"] = ""
		} else {
			item["arguments"] = ""
		}
		return emit("response.output_item.added", map[string]any{
			"output_index": toolIndex,
			"item":         item,
		})
	}

	var usage *ir.Usage
	stop := "stop"
	for {
		ev, ok := next()
		if !ok {
			break
		}
		switch ev.Kind {
		case ir.KStart:
			if ev.MsgID != "" {
				msgID = ev.MsgID
			}
			if ev.Model != "" {
				model = ev.Model
			}
			if err := ensureStarted(); err != nil {
				return err
			}
		case ir.KText:
			if err := openText(); err != nil {
				return err
			}
			textBuf += ev.Text
			if err := emit("response.output_text.delta", map[string]any{
				"item_id":       textItemID,
				"output_index":  textIndex,
				"content_index": 0,
				"delta":         ev.Text,
				"logprobs":      []any{},
			}); err != nil {
				return err
			}
		case ir.KThinkStart:
			// close text before reasoning? unusual, but keep ordering valid
			if textOpen {
				if err := closeText(); err != nil {
					return err
				}
			}
			if err := openReasoning(ev.ID); err != nil {
				return err
			}
		case ir.KThink:
			if !reasoningOpen {
				if err := openReasoning(""); err != nil {
					return err
				}
			}
			reasoningBuf += ev.Text
			if err := emit("response.reasoning_summary_text.delta", map[string]any{
				"item_id":       reasoningItemID,
				"output_index":  reasoningIndex,
				"summary_index": 0,
				"delta":         ev.Text,
			}); err != nil {
				return err
			}
		case ir.KSig:
			if ev.Name != "responses" && ev.Text != "" {
				continue // cross-dialect signature dropped (stream has no diag channel)
			}
			// no-op for responses signatures in stream
		case ir.KSealed:
			if ev.Name != "responses" && ev.Name != "" {
				continue
			}
			if ev.Text == "" {
				continue
			}
			if err := ensureStarted(); err != nil {
				return err
			}
			var v any
			parseErr := json.Unmarshal([]byte(ev.Text), &v)
			itemMap, _ := v.(map[string]any)
			sealedType := ""
			if itemMap != nil {
				sealedType = strField(itemMap, "type")
			}
			// A reasoning item that streamed its summary deltas must fold the sealed cell
			// into that one item; emitting a second done item duplicates the reasoning.
			isReasoningSealed := parseErr != nil || itemMap == nil || sealedType == "" || sealedType == "reasoning"
			if reasoningOpen && isReasoningSealed {
				if toolOpen {
					if err := closeTool(); err != nil {
						return err
					}
				}
				if reasoningBuf != "" {
					if err := emit("response.reasoning_summary_text.done", map[string]any{
						"item_id":       reasoningItemID,
						"output_index":  reasoningIndex,
						"summary_index": 0,
						"text":          reasoningBuf,
					}); err != nil {
						return err
					}
				}
				item := itemMap
				if item == nil {
					item = map[string]any{"type": "reasoning", "id": reasoningItemID}
				}
				if reasoningItemID != "" {
					item["id"] = reasoningItemID
				}
				if reasoningBuf != "" {
					if s, ok := item["summary"].([]any); !ok || len(s) == 0 {
						item["summary"] = []any{map[string]any{"type": "summary_text", "text": reasoningBuf}}
					}
				}
				if parseErr != nil || itemMap == nil {
					item["encrypted_content"] = ev.Text
				}
				if err := emit("response.output_item.done", map[string]any{
					"output_index": reasoningIndex,
					"item":         item,
				}); err != nil {
					return err
				}
				outputItems = append(outputItems, item)
				reasoningOpen = false
				outputIndex++
			} else {
				// standalone sealed cell (no matching open reasoning item)
				if toolOpen {
					if err := closeTool(); err != nil {
						return err
					}
				}
				if reasoningOpen {
					if err := closeReasoning(); err != nil {
						return err
					}
				}
				if textOpen {
					if err := closeText(); err != nil {
						return err
					}
				}
				if parseErr == nil {
					if err := emit("response.output_item.done", map[string]any{
						"output_index": outputIndex,
						"item":         v,
					}); err != nil {
						return err
					}
					if itemMap != nil {
						outputItems = append(outputItems, itemMap)
					} else {
						outputItems = append(outputItems, v)
					}
					outputIndex++
				}
			}
		case ir.KToolStart:
			if err := openTool(ev.ID, ev.Name, "function_call"); err != nil {
				return err
			}
			if ev.Text != "" {
				toolArgs += ev.Text
				if err := emit("response.function_call_arguments.delta", map[string]any{
					"item_id":      toolItemID,
					"output_index": toolIndex,
					"delta":        ev.Text,
				}); err != nil {
					return err
				}
			}
		case ir.KToolArgs:
			if !toolOpen {
				// stray args without a start: synthesize a tool item
				if err := openTool(ev.ID, ev.Name, "function_call"); err != nil {
					return err
				}
			}
			toolArgs += ev.Text
			if err := emit("response.function_call_arguments.delta", map[string]any{
				"item_id":      toolItemID,
				"output_index": toolIndex,
				"delta":        ev.Text,
			}); err != nil {
				return err
			}
		case ir.KSearch:
			if err := ensureStarted(); err != nil {
				return err
			}
			if toolOpen {
				if err := closeTool(); err != nil {
					return err
				}
			}
			if reasoningOpen {
				if err := closeReasoning(); err != nil {
					return err
				}
			}
			if textOpen {
				if err := closeText(); err != nil {
					return err
				}
			}
			item := map[string]any{
				"type":   "web_search_call",
				"id":     wsCallID(ev.ID, seq+1),
				"status": "completed",
				"action": map[string]any{"type": "search", "query": ev.Text},
			}
			if err := emit("response.output_item.done", map[string]any{
				"output_index": outputIndex,
				"item":         item,
			}); err != nil {
				return err
			}
			outputItems = append(outputItems, item)
			outputIndex++
		case ir.KAdvice:
			if err := ensureStarted(); err != nil {
				return err
			}
			if toolOpen {
				if err := closeTool(); err != nil {
					return err
				}
			}
			if reasoningOpen {
				if err := closeReasoning(); err != nil {
					return err
				}
			}
			if textOpen {
				if err := closeText(); err != nil {
					return err
				}
			}
			item := map[string]any{
				"type": "advisor_call",
				"id":   ev.ID,
				"text": ev.Text,
			}
			if err := emit("response.output_item.done", map[string]any{
				"output_index": outputIndex,
				"item":         item,
			}); err != nil {
				return err
			}
			outputItems = append(outputItems, item)
			outputIndex++
		case ir.KStop:
			stop = ev.Stop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			if err := ensureStarted(); err != nil {
				return err
			}
			if err := emit("response.error", map[string]any{"error": map[string]any{
				"message": ev.Text,
				"code":    ev.Code,
			}}); err != nil {
				return err
			}
		case ir.KAlive:
			// keepalive: no-op
		}
	}

	if err := ensureStarted(); err != nil {
		return err
	}
	// Close open items in the same order as TS: reasoning, text, tools.
	if reasoningOpen {
		if err := closeReasoning(); err != nil {
			return err
		}
	}
	if textOpen {
		if err := closeText(); err != nil {
			return err
		}
	}
	if toolOpen {
		if err := closeTool(); err != nil {
			return err
		}
	}

	status := "completed"
	if stop == "length" || stop == "filter" {
		status = "incomplete"
	}
	completed := map[string]any{
		"id":                 msgID,
		"object":             "response",
		"created_at":         time.Now().Unix(),
		"status":             status,
		"incomplete_details": nil,
		"error":              nil,
		"model":              model,
		"output":             outputItems,
	}
	if usage != nil {
		completed["usage"] = encodeResponsesUsage(*usage)
	}
	if err := emit("response.completed", map[string]any{"response": completed}); err != nil {
		return err
	}
	_, err := w.Write([]byte("data: [DONE]\n\n"))
	return err
}
