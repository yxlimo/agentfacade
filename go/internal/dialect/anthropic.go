package dialect

// Anthropic (Messages) dialect codec (direct to/from ir).
//
// TS correspondence: lib/dialect/request.ts (chat→anthropic request body),
// response.ts (anthropic→chat usage/stop), stream.ts (SSE frames),
// cache.ts (usage three-cell accounting: input_tokens is the miss-only
// cell, cache_read/cache_creation reported separately).
//
// Hosted surface (Go-new; TS zero implementation): web_search server tool
// {"type":"web_search_20250305","name":"web_search"} ↔ Tool.Hosted=web_search;
// server_tool_use(srvtoolu_) + web_search_tool_result ↔ KSearch with Hits.

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"agentfacade/internal/ir"
)

type anthropicCodec struct{}

func (anthropicCodec) Dialect() Dialect { return DialectAnthropic }

// defaultAnthropicMaxTokens fills the required max_tokens when the client
// omitted it (TS contract: openaiToAnthropic caller supplies a default;
// 8192 is the medium-effort budget, the least surprising constant).
const defaultAnthropicMaxTokens = 8192

var anthropicKnownTop = map[string]bool{
	"model": true, "max_tokens": true, "system": true, "messages": true,
	"tools": true, "tool_choice": true, "temperature": true, "top_p": true,
	"top_k": true, "stop_sequences": true, "stream": true, "thinking": true,
	"output_config": true, "metadata": true, "service_tier": true,
	"context_management": true, "mcp_servers": true, "container": true,
}

func (c anthropicCodec) DecodeRequest(body []byte) (*ir.Request, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	req := &ir.Request{Model: strField(m, "model"), SourceFormat: "anthropic"}
	var diags []ir.ConversionDiagnostic
	req.System = decodeAnthropicSystem(m["system"])
	req.MaxTokens = intField(m, "max_tokens")
	if req.MaxTokens == 0 {
		req.MaxTokens = intField(m, "max_completion_tokens")
	}
	req.Temp = floatPtrField(m, "temperature")
	req.TopP = floatPtrField(m, "top_p")
	req.Stop = decodeStop(m["stop_sequences"])
	req.Stream = boolField(m, "stream")
	decodeReasoningFace(m, req)
	for _, mv := range arrField(m, "messages") {
		mm, ok := mv.(map[string]any)
		if !ok {
			continue
		}
		msg, d := decodeAnthropicMessage(mm)
		diags = append(diags, d...)
		req.Messages = append(req.Messages, msg)
	}
	req.Tools = decodeAnthropicTools(arrField(m, "tools"), &diags)
	for _, t := range req.Tools {
		if t.Hosted == "web_search" {
			req.WebSearch = true
		}
	}
	req.ToolChoice = decodeAnthropicToolChoice(m["tool_choice"])
	fixSchemaBytes(body, req, "input_schema")
	collectUnknownRaw(req, m, "anthropic.", anthropicKnownTop)
	return req, diags, nil
}

func decodeAnthropicSystem(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	if arr, ok := v.([]any); ok {
		var parts []string
		for _, x := range arr {
			if m, ok := x.(map[string]any); ok {
				if t := strField(m, "text"); t != "" {
					parts = append(parts, t)
				}
			}
		}
		return strings.Join(parts, "\n\n")
	}
	return ""
}

func decodeAnthropicMessage(mm map[string]any) (ir.Message, []ir.ConversionDiagnostic) {
	role := strField(mm, "role")
	if role == "" {
		role = "user"
	}
	var diags []ir.ConversionDiagnostic
	var parts []ir.Part
	v := mm["content"]
	if v == nil {
		return ir.Message{Role: role, Parts: nil}, diags
	}
	if s, ok := v.(string); ok {
		if s != "" {
			parts = append(parts, ir.Part{Kind: ir.Text, Text: s})
		}
		return ir.Message{Role: role, Parts: parts}, diags
	}
	arr, ok := v.([]any)
	if !ok {
		return ir.Message{Role: role, Parts: parts}, diags
	}
	// server_tool_use blocks are collected and paired with results below
	type pendingSearch struct {
		idx   int
		query string
		id    string
	}
	var pending []pendingSearch
	for bi, bv := range arr {
		bm, ok := bv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(bm, "type")
		switch typ {
		case "text":
			parts = append(parts, ir.Part{Kind: ir.Text, Text: strField(bm, "text")})
		case "image":
			p := ir.Part{Kind: ir.Image}
			if src := mapField(bm, "source"); src != nil {
				switch strField(src, "type") {
				case "base64":
					p.MediaType = strField(src, "media_type")
					p.Data = strField(src, "data")
				case "url":
					p.URL = strField(src, "url")
				}
			}
			parts = append(parts, p)
		case "document":
			p := ir.Part{Kind: ir.File}
			if src := mapField(bm, "source"); src != nil {
				switch strField(src, "type") {
				case "base64":
					p.MediaType = strField(src, "media_type")
					p.Data = strField(src, "data")
				case "url":
					p.URL = strField(src, "url")
				}
			}
			parts = append(parts, p)
		case "thinking":
			p := ir.Part{Kind: ir.Thinking, Text: strField(bm, "thinking")}
			if sig := strField(bm, "signature"); sig != "" {
				p.Signature = sig
				p.SignedBy = "anthropic"
			}
			parts = append(parts, p)
		case "redacted_thinking":
			parts = append(parts, ir.Part{Kind: ir.Thinking,
				Sealed: rawValue(bm), SealedBy: "anthropic"})
		case "tool_use":
			parts = append(parts, ir.Part{Kind: ir.ToolCall, ID: strField(bm, "id"),
				Name: strField(bm, "name"), Args: rawField(bm, "input")})
		case "server_tool_use":
			name := strField(bm, "name")
			if name == "web_search" {
				q := ""
				if inp := mapField(bm, "input"); inp != nil {
					q = strField(inp, "query")
				}
				pending = append(pending, pendingSearch{idx: len(parts), query: q, id: strField(bm, "id")})
				parts = append(parts, ir.Part{Kind: ir.WebSearch, ID: strField(bm, "id"), Text: q, ESI: rawValue(bm)})
			} else {
				parts = append(parts, ir.Part{Kind: ir.ToolCall, ID: strField(bm, "id"),
					Name: name, Args: rawField(bm, "input"), ESI: rawValue(bm)})
				addDiag(&diags, presDiag("server_tool_use_history", fmt.Sprintf("messages.content[%d]", bi),
					fmt.Sprintf("historical server_tool_use %q carried as tool call with ESI (no normalized cell)", name), "anthropic", "anthropic"))
			}
		case "web_search_tool_result", "web_search_result", "code_execution_tool_result", "mcp_tool_result":
			// attach hits to the pending search part when pairable
			attached := false
			for i := len(pending) - 1; i >= 0; i-- {
				if strField(bm, "tool_use_id") == pending[i].id || pending[i].id == "" {
					parts[pending[i].idx].Hits = append(parts[pending[i].idx].Hits, anthropicHitsFromResult(bm)...)
					if ec := strField(bm, "error_code"); ec != "" {
						parts[pending[i].idx].Text = ec
					}
					attached = true
					break
				}
			}
			if !attached {
				parts = append(parts, ir.Part{Kind: ir.WebSearch, Text: strField(bm, "error_code"),
					Hits: anthropicHitsFromResult(bm), ESI: rawValue(bm)})
			}
		case "tool_result":
			text, images := anthropicToolResultText(bm)
			parts = append(parts, ir.Part{Kind: ir.ToolResult, CallID: strField(bm, "tool_use_id"),
				Text: text, IsError: boolField(bm, "is_error"), Images: images})
		case "advisor_tool_result":
			parts = append(parts, ir.Part{Kind: ir.Advice, ID: strField(bm, "tool_use_id"),
				Text: anthropicBlockText(bm), ESI: rawValue(bm)})
		case "input_json_delta", "signature_delta":
			// stream-only fragment types; carry opaquely
			parts = append(parts, ir.Part{Kind: ir.Text, ESI: rawValue(bm)})
		default:
			addDiag(&diags, presDiag("unknown_content_block", "content."+typ,
				fmt.Sprintf("unknown anthropic content block %q carried opaquely in ESI", typ), "anthropic", "anthropic"))
			parts = append(parts, ir.Part{Kind: ir.Text, ESI: rawValue(bm)})
		}
	}
	_ = biUnused
	return ir.Message{Role: role, Parts: parts}, diags
}

var biUnused = 0

func anthropicBlockText(bm map[string]any) string {
	if s := strField(bm, "text"); s != "" {
		return s
	}
	return responsesOutputText(bm["content"])
}

func anthropicToolResultText(bm map[string]any) (string, []ir.Part) {
	v := bm["content"]
	if v == nil {
		return "", nil
	}
	if s, ok := v.(string); ok {
		return s, nil
	}
	arr, ok := v.([]any)
	if !ok {
		return fmt.Sprintf("%v", v), nil
	}
	var text strings.Builder
	var images []ir.Part
	for _, cv := range arr {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		switch strField(cm, "type") {
		case "text":
			text.WriteString(strField(cm, "text"))
		case "image":
			p := ir.Part{Kind: ir.Image}
			if src := mapField(cm, "source"); src != nil {
				if strField(src, "type") == "base64" {
					p.MediaType = strField(src, "media_type")
					p.Data = strField(src, "data")
				} else {
					p.URL = strField(src, "url")
				}
			}
			images = append(images, p)
		default:
			text.WriteString(strField(cm, "text"))
		}
	}
	return text.String(), images
}

func anthropicHitsFromResult(bm map[string]any) []ir.Hit {
	var hits []ir.Hit
	for _, cv := range arrField(bm, "content") {
		cm, ok := cv.(map[string]any)
		if !ok {
			continue
		}
		if strField(cm, "type") == "web_search_result" || strField(cm, "title") != "" || strField(cm, "url") != "" {
			hits = append(hits, ir.Hit{
				Title:   strField(cm, "title"),
				URL:     strField(cm, "url"),
				Snippet: strField(cm, "encrypted_content"),
				PageAge: strField(cm, "page_age"),
			})
		}
	}
	return hits
}

func decodeAnthropicTools(arr []any, diags *[]ir.ConversionDiagnostic) []ir.Tool {
	var out []ir.Tool
	for i, tv := range arr {
		tm, ok := tv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(tm, "type")
		path := fmt.Sprintf("tools[%d]", i)
		if isAnthropicServerToolType(typ) {
			hosted := anthropicHostedOf(typ, tm)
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
			out = append(out, ir.Tool{Name: hosted, Hosted: hosted, HostedOpts: rawOpts})
			continue
		}
		if typ == "code_execution_20250522" || typ == "code_interpreter" {
			out = append(out, ir.Tool{Name: "code_interpreter", Hosted: "code_interpreter"})
			continue
		}
		// plain user tool: name/description/input_schema
		name := strField(tm, "name")
		if name == "" {
			addDiag(diags, lossyDiag("unsupported_tool_declaration", path,
				fmt.Sprintf("anthropic tool type %q without a name; declaration dropped", typ), "anthropic", "anthropic"))
			continue
		}
		t := ir.Tool{Name: name, Description: strField(tm, "description"),
			Schema: rawField(tm, "input_schema"), Deferred: boolField(tm, "defer_loading")}
		if t.Schema == nil {
			t.Schema = rawField(tm, "input_schema")
		}
		out = append(out, t)
	}
	return out
}

func isAnthropicServerToolType(typ string) bool {
	return strings.HasPrefix(typ, "web_search") ||
		strings.HasPrefix(typ, "code_execution") ||
		strings.HasPrefix(typ, "code_interpreter") ||
		strings.HasPrefix(typ, "mcp_") ||
		typ == "advisor_20260301" || strings.HasPrefix(typ, "advisor")
}

func anthropicHostedOf(typ string, tm map[string]any) string {
	name := strField(tm, "name")
	switch {
	case strings.HasPrefix(typ, "web_search") || name == "web_search":
		return "web_search"
	case strings.HasPrefix(typ, "code_execution") || strings.HasPrefix(typ, "code_interpreter"):
		return "code_interpreter"
	case strings.HasPrefix(typ, "mcp_"):
		return "mcp"
	case strings.HasPrefix(typ, "advisor"):
		return "advisor"
	default:
		if name != "" {
			return name
		}
		return typ
	}
}

func decodeAnthropicToolChoice(v any) ir.ToolChoice {
	if v == nil {
		return ir.ToolChoice{}
	}
	m, ok := v.(map[string]any)
	if !ok {
		if s, ok := v.(string); ok {
			return ir.ToolChoice{Mode: s}
		}
		return ir.ToolChoice{}
	}
	typ := strField(m, "type")
	switch typ {
	case "auto", "none", "required":
		tc := ir.ToolChoice{Mode: typ}
		if b, ok := m["disable_parallel_tool_use"].(bool); ok {
			bb := !b
			tc.Parallel = &bb
		}
		return tc
	case "tool":
		tc := ir.ToolChoice{Name: strField(m, "name")}
		if b, ok := m["disable_parallel_tool_use"].(bool); ok {
			bb := !b
			tc.Parallel = &bb
		}
		return tc
	case "any":
		return ir.ToolChoice{Mode: "required"}
	default:
		if n := strField(m, "name"); n != "" {
			return ir.ToolChoice{Name: n}
		}
		return ir.ToolChoice{Mode: typ}
	}
}

func encodeAnthropicToolChoice(tc ir.ToolChoice) any {
	if tc.Name != "" {
		body := map[string]any{"type": "tool", "name": tc.Name}
		if tc.Parallel != nil {
			body["disable_parallel_tool_use"] = !*tc.Parallel
		}
		return body
	}
	switch tc.Mode {
	case "auto", "none":
		body := map[string]any{"type": tc.Mode}
		if tc.Parallel != nil {
			body["disable_parallel_tool_use"] = !*tc.Parallel
		}
		return body
	case "required":
		return map[string]any{"type": "any"}
	}
	return nil
}

// ---------- anthropic request encode ----------

func (c anthropicCodec) EncodeRequest(req *ir.Request) ([]byte, []ir.ConversionDiagnostic, error) {
	if req == nil {
		return nil, nil, fmt.Errorf("dialect: nil request")
	}
	var diags []ir.ConversionDiagnostic
	out := map[string]any{}
	if req.Model != "" {
		out["model"] = req.Model
	}
	maxTok := req.MaxTokens
	if maxTok == 0 {
		maxTok = defaultAnthropicMaxTokens
	}
	out["max_tokens"] = maxTok
	if req.System != "" {
		out["system"] = req.System
	}
	var msgs []any
	for mi, m := range req.Messages {
		enc, d := encodeAnthropicMessage(m, req, mi)
		diags = append(diags, d...)
		msgs = append(msgs, enc)
	}
	if msgs != nil {
		out["messages"] = msgs
	}
	if tools := encodeAnthropicTools(req, &diags); tools != nil {
		out["tools"] = tools
	}
	if req.Temp != nil {
		out["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop_sequences"] = req.Stop
	}
	if req.Stream {
		out["stream"] = true
	}
	if req.ThinkOff || req.Effort == "none" {
		out["thinking"] = map[string]any{"type": "disabled"}
	} else if req.Effort != "" {
		out["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budgetFromEffort(req.Effort)}
		out["output_config"] = map[string]any{"effort": req.Effort}
	} else if req.Thinking {
		out["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budgetFromEffort("")}
	}
	if tc := encodeAnthropicToolChoice(req.ToolChoice); tc != nil {
		out["tool_choice"] = tc
	}
	mergeRawInto(out, req, "anthropic", &diags)
	body, err := marshalBody(out)
	return body, diags, err
}

func encodeAnthropicTools(req *ir.Request, diags *[]ir.ConversionDiagnostic) []any {
	var out []any
	for _, t := range flattenTools(req.Tools) {
		if t.Hosted != "" {
			body := encodeAnthropicHostedTool(t, req, diags)
			if body != nil {
				out = append(out, body)
			}
			continue
		}
		if t.Custom != nil {
			addDiag(diags, lossyDiag("custom_tool_unrepresentable", "tools."+t.Name,
				fmt.Sprintf("custom tool %q has no anthropic counterpart; declared as tool with grammar in description", t.Name), req.SourceFormat, "anthropic"))
			desc := t.Description
			if t.Custom.Definition != "" {
				desc += fmt.Sprintf("\n\nGrammar (%s):\n%s", t.Custom.Syntax, t.Custom.Definition)
			}
			body := map[string]any{"name": t.Name, "description": desc,
				"input_schema": map[string]any{"type": "object", "properties": map[string]any{"input": map[string]any{"type": "string"}}}}
			out = append(out, body)
			continue
		}
		body := map[string]any{"name": toolFlatName(t)}
		if t.Description != "" {
			body["description"] = t.Description
		}
		if t.Schema != nil {
			var sv any
			if err := json.Unmarshal(t.Schema, &sv); err == nil {
				body["input_schema"] = sv
			} else {
				body["input_schema"] = t.Schema
			}
		} else {
			body["input_schema"] = map[string]any{"type": "object"}
		}
		if t.Deferred {
			body["defer_loading"] = true
		}
		out = append(out, body)
	}
	return out
}

func encodeAnthropicHostedTool(t ir.Tool, req *ir.Request, diags *[]ir.ConversionDiagnostic) map[string]any {
	hosted := t.Hosted
	opts := hostedOptsMap(t)
	switch hosted {
	case "web_search":
		body := map[string]any{"type": "web_search_20250305", "name": "web_search"}
		mergeHostedOpts(body, opts, nil)
		return body
	case "code_interpreter", "code_execution":
		body := map[string]any{"type": "code_execution_20250522", "name": "code_execution"}
		mergeHostedOpts(body, opts, nil)
		return body
	case "mcp":
		addDiag(diags, lossyDiag("unsupported_hosted_tool", "tools.mcp",
			"mcp hosted declaration has no anthropic server-tool counterpart; dropped", req.SourceFormat, "anthropic"))
		diagDroppedOpts(diags, req.SourceFormat, "anthropic", hosted, sortedKeys(opts))
		return nil
	default:
		addDiag(diags, lossyDiag("unsupported_hosted_tool", "tools."+hosted,
			fmt.Sprintf("hosted tool %s has no anthropic counterpart; dropped", hosted), req.SourceFormat, "anthropic"))
		diagDroppedOpts(diags, req.SourceFormat, "anthropic", hosted, sortedKeys(opts))
		return nil
	}
}

func encodeAnthropicMessage(m ir.Message, req *ir.Request, mi int) (map[string]any, []ir.ConversionDiagnostic) {
	var diags []ir.ConversionDiagnostic
	role := m.Role
	if role == "" {
		role = "user"
	}
	path := fmt.Sprintf("messages[%d]", mi)
	var blocks []any
	appendBlock := func(b map[string]any) { blocks = append(blocks, b) }
	// consecutive tool results group into one user turn (anthropic shape)
	for _, p := range m.Parts {
		switch p.Kind {
		case ir.Text:
			if p.Text != "" {
				appendBlock(map[string]any{"type": "text", "text": p.Text})
			}
		case ir.Image:
			appendBlock(encodeAnthropicMediaBlock(p, "image"))
		case ir.File:
			appendBlock(encodeAnthropicMediaBlock(p, "document"))
		case ir.Thinking:
			if p.SealedBy == "anthropic" && len(p.Sealed) > 0 {
				var v any
				if err := json.Unmarshal(p.Sealed, &v); err == nil {
					appendBlock(v.(map[string]any))
					continue
				}
			}
			if len(p.Sealed) > 0 {
				addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", path+".sealed",
					fmt.Sprintf("sealed cell signed by %q has no anthropic counterpart; dropped", p.SealedBy), req.SourceFormat, "anthropic"))
			}
			if p.Text != "" || p.Signature != "" {
				b := map[string]any{"type": "thinking", "thinking": p.Text}
				if p.SignedBy == "anthropic" && p.Signature != "" {
					b["signature"] = p.Signature
				}
				appendBlock(b)
			} else if p.Signature != "" && p.SignedBy != "anthropic" {
				addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", path+".signature",
					fmt.Sprintf("signature signed by %q has no anthropic counterpart; dropped", p.SignedBy), req.SourceFormat, "anthropic"))
			}
		case ir.ToolCall:
			name := encodeToolName(p.Name, req.Tools)
			var input any
			if isCustomTool(p.Name, req.Tools) {
				input = map[string]any{"input": p.Text}
			} else {
				input = argsObjectValue(argsString(p.Args, p.Text))
			}
			appendBlock(map[string]any{"type": "tool_use", "id": p.ID, "name": name, "input": input})
		case ir.ToolResult:
			if len(p.Loads) > 0 || p.Name == "tool_search" {
				// defer-loading chain: carried as text so the names stay observable
				appendBlock(map[string]any{"type": "tool_result", "tool_use_id": p.CallID,
					"content": strings.Join(p.Loads, ",")})
				continue
			}
			b := map[string]any{"type": "tool_result", "tool_use_id": p.CallID, "content": p.Text}
			if p.IsError {
				b["is_error"] = true
			}
			if len(p.Images) > 0 {
				var content []any
				if p.Text != "" {
					content = append(content, map[string]any{"type": "text", "text": p.Text})
				}
				for _, img := range p.Images {
					content = append(content, encodeAnthropicMediaBlock(img, "image"))
				}
				b["content"] = content
			}
			appendBlock(b)
		case ir.WebSearch:
			if len(p.ESI) > 0 && rawItemType(p.ESI) == "server_tool_use" {
				var v any
				if err := json.Unmarshal(p.ESI, &v); err == nil {
					if vm, ok := v.(map[string]any); ok {
						appendBlock(vm)
						if len(p.Hits) > 0 {
							appendBlock(map[string]any{"type": "web_search_tool_result",
								"tool_use_id": p.ID, "content": anthropicResultBlocks(p.Hits)})
						}
						continue
					}
				}
			}
			sid := serverToolID(p.ID)
			appendBlock(map[string]any{"type": "server_tool_use", "id": sid, "name": "web_search",
				"input": map[string]any{"query": p.Text}})
			if len(p.Hits) > 0 {
				appendBlock(map[string]any{"type": "web_search_tool_result",
					"tool_use_id": sid, "content": anthropicResultBlocks(p.Hits)})
			}
		case ir.Advice:
			appendBlock(map[string]any{"type": "advisor_tool_result", "tool_use_id": p.ID, "content": p.Text})
		case ir.CodeExec:
			addDiag(&diags, lossyDiag("code_execution_unrepresentable", path+".code_execution",
				"code execution cell has no anthropic request counterpart; dropped", req.SourceFormat, "anthropic"))
		default:
			if len(p.ESI) > 0 {
				var v any
				if err := json.Unmarshal(p.ESI, &v); err == nil {
					if vm, ok := v.(map[string]any); ok {
						appendBlock(vm)
						continue
					}
				}
			}
			addDiag(&diags, presDiag("part_unrepresentable", path,
				fmt.Sprintf("part kind %q has no anthropic counterpart; dropped", p.Kind), req.SourceFormat, "anthropic"))
		}
	}
	msg := map[string]any{"role": role, "content": blocks}
	return msg, diags
}

func anthropicResultBlocks(hits []ir.Hit) []any {
	var out []any
	for _, h := range hits {
		b := map[string]any{"type": "web_search_result", "title": h.Title, "url": h.URL}
		if h.Snippet != "" {
			b["encrypted_content"] = h.Snippet
		}
		if h.PageAge != "" {
			b["page_age"] = h.PageAge
		}
		out = append(out, b)
	}
	return out
}

func encodeAnthropicMediaBlock(p ir.Part, typ string) map[string]any {
	var src map[string]any
	if p.URL != "" {
		src = map[string]any{"type": "url", "url": p.URL}
	} else {
		src = map[string]any{"type": "base64", "media_type": mediaOr(p.MediaType, "image/png"), "data": p.Data}
	}
	return map[string]any{"type": typ, "source": src}
}

// ---------- anthropic response decode ----------

func (c anthropicCodec) DecodeResponse(body []byte) ([]ir.Event, []ir.ConversionDiagnostic, error) {
	m, err := parseObj(body)
	if err != nil {
		return nil, nil, err
	}
	var diags []ir.ConversionDiagnostic
	events := []ir.Event{{Kind: ir.KStart, MsgID: strField(m, "id"), Model: strField(m, "model")}}
	queries := map[string]string{}
	toolUse := false
	for bi, bv := range arrField(m, "content") {
		bm, ok := bv.(map[string]any)
		if !ok {
			continue
		}
		typ := strField(bm, "type")
		path := fmt.Sprintf("content[%d]", bi)
		switch typ {
		case "text":
			events = append(events, ir.Event{Kind: ir.KText, Text: strField(bm, "text")})
		case "thinking":
			events = append(events, ir.Event{Kind: ir.KThinkStart, ID: strField(bm, "id")})
			if t := strField(bm, "thinking"); t != "" {
				events = append(events, ir.Event{Kind: ir.KThink, Text: t})
			}
			if sig := strField(bm, "signature"); sig != "" {
				events = append(events, ir.Event{Kind: ir.KSig, Text: sig, Name: "anthropic"})
			}
		case "redacted_thinking":
			events = append(events, ir.Event{Kind: ir.KSealed, Text: string(rawValue(bm)), Name: "anthropic"})
		case "tool_use":
			toolUse = true
			events = append(events, ir.Event{Kind: ir.KToolStart, ID: strField(bm, "id"), Name: strField(bm, "name")})
			if inp := bm["input"]; inp != nil {
				events = append(events, ir.Event{Kind: ir.KToolArgs, ID: strField(bm, "id"),
					Name: strField(bm, "name"), Text: string(rawValue(inp))})
			}
		case "server_tool_use":
			name := strField(bm, "name")
			if name == "web_search" {
				q := ""
				if inp := mapField(bm, "input"); inp != nil {
					q = strField(inp, "query")
				}
				queries[strField(bm, "id")] = q
				// KSearch emitted when the result block arrives (or at end)
			} else if name == "code_execution" || strings.HasPrefix(name, "code_") {
				events = append(events, ir.Event{Kind: ir.KText, Text: string(rawValue(bm)), RawMessage: rawValue(bm)})
			} else {
				toolUse = true
				events = append(events, ir.Event{Kind: ir.KToolStart, ID: strField(bm, "id"), Name: name})
				if inp := bm["input"]; inp != nil {
					events = append(events, ir.Event{Kind: ir.KToolArgs, ID: strField(bm, "id"), Name: name, Text: string(rawValue(inp))})
				}
			}
		case "web_search_tool_result":
			ev := anthropicSearchEvent(bm, queries)
			events = append(events, ev)
		case "advisor_tool_result":
			events = append(events, ir.Event{Kind: ir.KAdvice, ID: strField(bm, "tool_use_id"),
				Text: anthropicBlockText(bm), Code: strField(bm, "error_code")})
		default:
			addDiag(&diags, presDiag("unknown_content_block", path+"."+typ,
				fmt.Sprintf("unknown anthropic content block %q carried opaquely", typ), "anthropic", "anthropic"))
			events = append(events, ir.Event{Kind: ir.KText, Text: strField(bm, "text"), RawMessage: rawValue(bm)})
		}
	}
	// unpaired server_tool_use blocks still surface as KSearch
	// unpaired server_tool_use blocks still surface as KSearch
	for id, q := range queries {
		seen := false
		for _, e := range events {
			if e.Kind == ir.KSearch && (e.ID == id || e.Text == q) {
				seen = true
				break
			}
		}
		if !seen {
			events = append(events, ir.Event{Kind: ir.KSearch, ID: id, Text: q})
		}
	}
	stop, verbatim := anthropicStopOf(m, toolUse)
	events = append(events, ir.Event{Kind: ir.KStop, Stop: stop, AnthropicStop: verbatim})
	if u, ok := m["usage"].(map[string]any); ok {
		events = append(events, ir.Event{Kind: ir.KUsage, Usage: decodeAnthropicUsage(u)})
	}
	return events, diags, nil
}

func anthropicSearchEvent(bm map[string]any, queries map[string]string) ir.Event {
	ev := ir.Event{Kind: ir.KSearch, ID: strField(bm, "tool_use_id"),
		Hits: anthropicHitsFromResult(bm)}
	if q, ok := queries[ev.ID]; ok {
		ev.Text = q
	}
	if ec := strField(bm, "error_code"); ec != "" {
		ev.Code = ec
		ev.Text = ec
	}
	ev.RawMessage = rawValue(bm)
	return ev
}

func anthropicStopOf(m map[string]any, toolUse bool) (string, string) {
	verbatim := strField(m, "stop_reason")
	switch verbatim {
	case "end_turn":
		return "stop", verbatim
	case "max_tokens":
		return "length", verbatim
	case "tool_use":
		return "tool", verbatim
	case "stop_sequence":
		return "stop", verbatim
	case "refusal":
		return "filter", verbatim
	case "":
		if toolUse {
			return "tool", verbatim
		}
		return "stop", verbatim
	default:
		// codes with no normalized counterpart (pause_turn etc.) keep
		// verbatim in AnthropicStop; normalized Stop is the closest cell
		return "stop", verbatim
	}
}

func anthropicWireStop(stop, verbatim string) string {
	if verbatim != "" {
		return verbatim
	}
	switch stop {
	case "length":
		return "max_tokens"
	case "tool":
		return "tool_use"
	case "filter":
		return "refusal"
	default:
		return "end_turn"
	}
}

func decodeAnthropicUsage(u map[string]any) ir.Usage {
	usage := ir.Usage{
		Input:      intField(u, "input_tokens"),
		Output:     intField(u, "output_tokens"),
		CacheRead:  intField(u, "cache_read_input_tokens"),
		CacheWrite: intField(u, "cache_creation_input_tokens"),
	}
	if cc := mapField(u, "cache_creation"); cc != nil {
		usage.CacheWrite1h = intField(cc, "ephemeral_1h_input_tokens")
		if usage.CacheWrite == 0 {
			usage.CacheWrite = intField(cc, "ephemeral_5m_input_tokens") + usage.CacheWrite1h
		}
	}
	return usage
}

func mergeMaxUsage(a, b ir.Usage) ir.Usage {
	if b.Input > a.Input {
		a.Input = b.Input
	}
	if b.Output > a.Output {
		a.Output = b.Output
	}
	if b.CacheRead > a.CacheRead {
		a.CacheRead = b.CacheRead
	}
	if b.CacheWrite > a.CacheWrite {
		a.CacheWrite = b.CacheWrite
	}
	if b.CacheWrite1h > a.CacheWrite1h {
		a.CacheWrite1h = b.CacheWrite1h
	}
	if b.Reasoning > a.Reasoning {
		a.Reasoning = b.Reasoning
	}
	return a
}

func encodeAnthropicUsage(u ir.Usage) map[string]any {
	out := map[string]any{"input_tokens": u.Input, "output_tokens": u.Output}
	if u.CacheRead != 0 {
		out["cache_read_input_tokens"] = u.CacheRead
	}
	if u.CacheWrite != 0 {
		out["cache_creation_input_tokens"] = u.CacheWrite
	}
	if u.CacheWrite1h != 0 {
		cc := map[string]any{"ephemeral_1h_input_tokens": u.CacheWrite1h}
		if u.CacheWrite-u.CacheWrite1h > 0 {
			cc["ephemeral_5m_input_tokens"] = u.CacheWrite - u.CacheWrite1h
		}
		out["cache_creation"] = cc
	}
	return out
}

// ---------- anthropic response encode ----------

func (c anthropicCodec) EncodeResponse(events []ir.Event) ([]byte, []ir.ConversionDiagnostic, error) {
	var diags []ir.ConversionDiagnostic
	msgID, model := "", ""
	var blocks []any
	stop := "stop"
	verbatim := ""
	var usage *ir.Usage
	var textBuf strings.Builder
	idx := 0
	pendingToolIDs := map[string]int{}
	argText := map[string]string{}
	flushText := func() {
		if textBuf.Len() > 0 {
			blocks = append(blocks, map[string]any{"type": "text", "text": textBuf.String()})
			idx++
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
			blocks = append(blocks, map[string]any{"type": "thinking", "thinking": ev.Text})
			idx++
		case ir.KThinkStart:
			flushText()
		case ir.KSig:
			if ev.Name != "anthropic" {
				if ev.Text != "" {
					addDiag(&diags, lossyDiag("signature_dropped_cross_dialect", "content.signature",
						fmt.Sprintf("signature from %q has no anthropic counterpart; dropped", ev.Name), "", "anthropic"))
				}
				continue
			}
			if len(blocks) > 0 {
				if lb, ok := blocks[len(blocks)-1].(map[string]any); ok && lb["type"] == "thinking" {
					lb["signature"] = ev.Text
					continue
				}
			}
			flushText()
			blocks = append(blocks, map[string]any{"type": "thinking", "thinking": "", "signature": ev.Text})
			idx++
		case ir.KSealed:
			flushText()
			if ev.Name == "anthropic" {
				var v any
				if err := json.Unmarshal([]byte(ev.Text), &v); err == nil {
					if vm, ok := v.(map[string]any); ok {
						blocks = append(blocks, vm)
						idx++
						continue
					}
				}
			}
			addDiag(&diags, lossyDiag("sealed_cell_dropped_cross_dialect", "content.sealed",
				fmt.Sprintf("sealed cell signed by %q has no anthropic counterpart; dropped", ev.Name), "", "anthropic"))
		case ir.KToolStart:
			flushText()
			blocks = append(blocks, map[string]any{"type": "tool_use", "id": ev.ID, "name": ev.Name, "input": map[string]any{}})
			idx++
			pendingToolIDs[ev.ID] = len(blocks) - 1
			if ev.Text != "" {
				argText[ev.ID] += ev.Text
			}
		case ir.KToolArgs:
			if pos, ok := pendingToolIDs[ev.ID]; ok {
				if ev.Text != "" {
					argText[ev.ID] += ev.Text
				}
				_ = pos
			} else if ev.Text != "" {
				flushText()
				blocks = append(blocks, map[string]any{"type": "tool_use", "id": ev.ID, "name": ev.Name, "input": argsObjectValue(ev.Text)})
				idx++
				pendingToolIDs[ev.ID] = len(blocks) - 1
			}
		case ir.KSearch:
			flushText()
			if ev.Name == "tool_search" {
				addDiag(&diags, lossyDiag("tool_search_unrepresentable", "content.tool_search",
					"tool_search result has no anthropic counterpart; dropped", "", "anthropic"))
				continue
			}
			sid := serverToolID(ev.ID)
			if ev.ID == "" {
				sid = serverToolID(fmt.Sprintf("ws_%d", idx+1))
			}
			blocks = append(blocks, map[string]any{"type": "server_tool_use", "id": sid, "name": "web_search",
				"input": map[string]any{"query": ev.Text}})
			idx++
			result := map[string]any{"type": "web_search_tool_result", "tool_use_id": sid}
			if ev.Code != "" {
				result["content"] = nil
				result["error_code"] = ev.Code
			} else if len(ev.Hits) > 0 {
				result["content"] = anthropicResultBlocks(ev.Hits)
			} else {
				result["content"] = []any{}
			}
			blocks = append(blocks, result)
			idx++
		case ir.KAdvice:
			flushText()
			b := map[string]any{"type": "advisor_tool_result", "tool_use_id": ev.ID, "content": ev.Text}
			if ev.Code != "" {
				b["error_code"] = ev.Code
			}
			blocks = append(blocks, b)
			idx++
		case ir.KStop:
			stop = ev.Stop
			verbatim = ev.AnthropicStop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			flushText()
			blocks = append(blocks, map[string]any{"type": "text", "text": ev.Text})
			idx++
		case ir.KAlive:
		}
	}
	flushText()
	for id, pos := range pendingToolIDs {
		if txt, ok := argText[id]; ok && txt != "" {
			if bm, ok := blocks[pos].(map[string]any); ok {
				bm["input"] = argsObjectValue(txt)
			}
		}
	}
	out := map[string]any{
		"id": msgID, "type": "message", "role": "assistant", "model": model,
		"content": blocks, "stop_reason": anthropicWireStop(stop, verbatim),
	}
	if blocks == nil {
		out["content"] = []any{}
	}
	if usage != nil {
		out["usage"] = encodeAnthropicUsage(*usage)
	}
	body, err := marshalBody(out)
	return body, diags, err
}

// ---------- anthropic stream decode ----------

func (c anthropicCodec) DecodeStream(r io.Reader, sink func(ir.Event) error) error {
	started := false
	usageSent := false
	var startUsage ir.Usage
	blockType := map[int]string{}
	blockID := map[int]string{}
	blockName := map[int]string{}
	searchQuery := map[int]string{}
	return scanSSE(r, func(_ string, data []byte) error {
		payload := strings.TrimSpace(string(data))
		if payload == "" {
			return nil
		}
		m, err := parseObj(data)
		if err != nil {
			return nil
		}
		typ := strField(m, "type")
		var emit []ir.Event
		switch typ {
		case "message_start":
			msg := mapField(m, "message")
			if msg != nil {
				emit = append(emit, ir.Event{Kind: ir.KStart, MsgID: strField(msg, "id"), Model: strField(msg, "model")})
				started = true
				if u, ok := msg["usage"].(map[string]any); ok {
					startUsage = decodeAnthropicUsage(u)
				}
			}
		case "content_block_start":
			idx := intField(m, "index")
			cb := mapField(m, "content_block")
			if cb == nil {
				break
			}
			bt := strField(cb, "type")
			blockType[idx] = bt
			blockID[idx] = strField(cb, "id")
			blockName[idx] = strField(cb, "name")
			switch bt {
			case "thinking":
				emit = append(emit, ir.Event{Kind: ir.KThinkStart, ID: strField(cb, "id")})
				if t := strField(cb, "thinking"); t != "" {
					emit = append(emit, ir.Event{Kind: ir.KThink, Text: t})
				}
			case "redacted_thinking":
				emit = append(emit, ir.Event{Kind: ir.KSealed, Text: string(rawValue(cb)), Name: "anthropic"})
			case "text":
				if t := strField(cb, "text"); t != "" {
					emit = append(emit, ir.Event{Kind: ir.KText, Text: t})
				}
			case "tool_use":
				if strField(cb, "name") == "web_search" {
					// server tool: hold until input_json_delta completes it
					blockType[idx] = "server_tool_use"
				} else {
					emit = append(emit, ir.Event{Kind: ir.KToolStart, ID: strField(cb, "id"), Name: strField(cb, "name")})
					if inp := cb["input"]; inp != nil && fmt.Sprintf("%v", inp) != "map[]" {
						emit = append(emit, ir.Event{Kind: ir.KToolArgs, ID: strField(cb, "id"), Name: strField(cb, "name"), Text: string(rawValue(inp))})
					}
				}
			case "server_tool_use":
				blockType[idx] = "server_tool_use"
			}
		case "content_block_delta":
			idx := intField(m, "index")
			delta := mapField(m, "delta")
			if delta == nil {
				break
			}
			dt := strField(delta, "type")
			switch dt {
			case "text_delta":
				emit = append(emit, ir.Event{Kind: ir.KText, Text: strField(delta, "text")})
			case "thinking_delta":
				emit = append(emit, ir.Event{Kind: ir.KThink, Text: strField(delta, "thinking")})
			case "signature_delta":
				emit = append(emit, ir.Event{Kind: ir.KSig, Text: strField(delta, "signature"), Name: "anthropic"})
			case "input_json_delta":
				frag := strField(delta, "partial_json")
				if blockType[idx] == "server_tool_use" {
					searchQuery[idx] += frag
				} else {
					emit = append(emit, ir.Event{Kind: ir.KToolArgs, ID: blockID[idx], Name: blockName[idx], Text: frag})
				}
			}
		case "content_block_stop":
			idx := intField(m, "index")
			if blockType[idx] == "server_tool_use" {
				q := ""
				if inp := parseJSONValue(searchQuery[idx]); inp != nil {
					if im, ok := inp.(map[string]any); ok {
						q = strField(im, "query")
					}
				}
				emit = append(emit, ir.Event{Kind: ir.KSearch, ID: blockID[idx], Text: q})
			}
		case "message_delta":
			delta := mapField(m, "delta")
			stop := ""
			verbatim := ""
			if delta != nil {
				verbatim = strField(delta, "stop_reason")
			}
			hasTool := false
			for _, bt := range blockType {
				if bt == "tool_use" {
					hasTool = true
				}
			}
			stop, _ = anthropicStopOf(map[string]any{"stop_reason": verbatim}, hasTool)
			emit = append(emit, ir.Event{Kind: ir.KStop, Stop: stop, AnthropicStop: verbatim})
			if u, ok := m["usage"].(map[string]any); ok && !usageSent {
				emit = append(emit, ir.Event{Kind: ir.KUsage, Usage: mergeMaxUsage(startUsage, decodeAnthropicUsage(u))})
				usageSent = true
			}
		case "message_stop":
			if !usageSent && startUsage != (ir.Usage{}) {
				emit = append(emit, ir.Event{Kind: ir.KUsage, Usage: startUsage})
				usageSent = true
			}
		case "ping":
		case "error":
			emit = append(emit, ir.Event{Kind: ir.KError, Text: responsesErrorText(m["error"]), Code: responsesErrorCode(m["error"])})
		}
		_ = started
		for _, e := range emit {
			if err := sink(e); err != nil {
				return err
			}
		}
		return nil
	})
}

// ---------- anthropic stream encode ----------

func (c anthropicCodec) EncodeStream(w io.Writer, next func() (ir.Event, bool)) error {
	src := &evSource{next: next}
	var msgID, model string
	started := false
	blockIndex := -1
	currentBlock := -1
	var pendingText strings.Builder
	flushText := func() error {
		if pendingText.Len() == 0 {
			return nil
		}
		blockIndex++
		currentBlock = blockIndex
		if err := writeSSEEvent(w, "content_block_start", map[string]any{
			"type": "content_block_start", "index": blockIndex,
			"content_block": map[string]any{"type": "text", "text": ""}}); err != nil {
			return err
		}
		text := pendingText.String()
		pendingText.Reset()
		if err := writeSSEEvent(w, "content_block_delta", map[string]any{
			"type": "content_block_delta", "index": blockIndex,
			"delta": map[string]any{"type": "text_delta", "text": text}}); err != nil {
			return err
		}
		return writeSSEEvent(w, "content_block_stop", map[string]any{
			"type": "content_block_stop", "index": blockIndex})
	}
	var usage *ir.Usage
	stop := "stop"
	verbatim := ""
	for {
		ev, ok := src.get()
		if !ok {
			break
		}
		switch ev.Kind {
		case ir.KStart:
			msgID, model = ev.MsgID, ev.Model
			started = true
			msg := map[string]any{"id": msgID, "type": "message", "role": "assistant",
				"model": model, "content": []any{}, "stop_reason": nil}
			if err := writeSSEEvent(w, "message_start", map[string]any{
				"type": "message_start", "message": msg}); err != nil {
				return err
			}
		case ir.KText:
			pendingText.WriteString(src.mergedText(ev))
		case ir.KThink:
			if err := flushText(); err != nil {
				return err
			}
			text := src.mergedText(ev)
			blockIndex++
			currentBlock = blockIndex
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "thinking", "thinking": ""}}); err != nil {
				return err
			}
			if err := writeSSEEvent(w, "content_block_delta", map[string]any{
				"type": "content_block_delta", "index": blockIndex,
				"delta": map[string]any{"type": "thinking_delta", "thinking": text}}); err != nil {
				return err
			}
			// a following KSig/KSealed is handled on the next iteration;
			// signature_delta must precede content_block_stop
			if p, ok := src.peek(); ok && p.Kind == ir.KSig && p.Name == "anthropic" {
				src.get()
				if err := writeSSEEvent(w, "content_block_delta", map[string]any{
					"type": "content_block_delta", "index": blockIndex,
					"delta": map[string]any{"type": "signature_delta", "signature": p.Text}}); err != nil {
					return err
				}
			}
			if err := writeSSEEvent(w, "content_block_stop", map[string]any{
				"type": "content_block_stop", "index": blockIndex}); err != nil {
				return err
			}
		case ir.KThinkStart:
			if err := flushText(); err != nil {
				return err
			}
			blockIndex++
			currentBlock = blockIndex
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "thinking", "thinking": ""}}); err != nil {
				return err
			}
		case ir.KSig:
			if ev.Name != "anthropic" {
				continue
			}
			if currentBlock < 0 {
				continue
			}
			if err := writeSSEEvent(w, "content_block_delta", map[string]any{
				"type": "content_block_delta", "index": currentBlock,
				"delta": map[string]any{"type": "signature_delta", "signature": ev.Text}}); err != nil {
				return err
			}
		case ir.KSealed:
			if err := flushText(); err != nil {
				return err
			}
			if ev.Name == "anthropic" && ev.Text != "" {
				var v any
				if err := json.Unmarshal([]byte(ev.Text), &v); err == nil {
					blockIndex++
					if err := writeSSEEvent(w, "content_block_start", map[string]any{
						"type": "content_block_start", "index": blockIndex,
						"content_block": v}); err != nil {
						return err
					}
					if err := writeSSEEvent(w, "content_block_stop", map[string]any{
						"type": "content_block_stop", "index": blockIndex}); err != nil {
						return err
					}
				}
			}
		case ir.KToolStart:
			if err := flushText(); err != nil {
				return err
			}
			args := ev.Text
			if p, ok := src.peek(); ok && p.Kind == ir.KToolArgs {
				src.get()
				args += p.Text
				for {
					p2, ok2 := src.peek()
					if !ok2 || p2.Kind != ir.KToolArgs {
						break
					}
					src.get()
					args += p2.Text
				}
			}
			blockIndex++
			currentBlock = blockIndex
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "tool_use", "id": ev.ID, "name": ev.Name, "input": map[string]any{}}}); err != nil {
				return err
			}
			if args != "" {
				if err := writeSSEEvent(w, "content_block_delta", map[string]any{
					"type": "content_block_delta", "index": blockIndex,
					"delta": map[string]any{"type": "input_json_delta", "partial_json": args}}); err != nil {
					return err
				}
			}
			if err := writeSSEEvent(w, "content_block_stop", map[string]any{
				"type": "content_block_stop", "index": blockIndex}); err != nil {
				return err
			}
		case ir.KToolArgs:
			text := src.mergedText(ev)
			blockIndex++
			currentBlock = blockIndex
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "tool_use", "id": ev.ID, "name": ev.Name, "input": map[string]any{}}}); err != nil {
				return err
			}
			if err := writeSSEEvent(w, "content_block_delta", map[string]any{
				"type": "content_block_delta", "index": blockIndex,
				"delta": map[string]any{"type": "input_json_delta", "partial_json": text}}); err != nil {
				return err
			}
			if err := writeSSEEvent(w, "content_block_stop", map[string]any{
				"type": "content_block_stop", "index": blockIndex}); err != nil {
				return err
			}
		case ir.KSearch:
			if err := flushText(); err != nil {
				return err
			}
			sid := serverToolID(ev.ID)
			blockIndex++
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "server_tool_use", "id": sid, "name": "web_search",
					"input": map[string]any{}}}); err != nil {
				return err
			}
			q := ev.Text
			inp, _ := json.Marshal(map[string]any{"query": q})
			if err := writeSSEEvent(w, "content_block_delta", map[string]any{
				"type": "content_block_delta", "index": blockIndex,
				"delta": map[string]any{"type": "input_json_delta", "partial_json": string(inp)}}); err != nil {
				return err
			}
			if err := writeSSEEvent(w, "content_block_stop", map[string]any{
				"type": "content_block_stop", "index": blockIndex}); err != nil {
				return err
			}
			if len(ev.Hits) > 0 || ev.Code != "" {
				blockIndex++
				result := map[string]any{"type": "web_search_tool_result", "tool_use_id": sid}
				if ev.Code != "" {
					result["content"] = nil
					result["error_code"] = ev.Code
				} else {
					result["content"] = anthropicResultBlocks(ev.Hits)
				}
				if err := writeSSEEvent(w, "content_block_start", map[string]any{
					"type": "content_block_start", "index": blockIndex,
					"content_block": result}); err != nil {
					return err
				}
				if err := writeSSEEvent(w, "content_block_stop", map[string]any{
					"type": "content_block_stop", "index": blockIndex}); err != nil {
					return err
				}
			}
		case ir.KAdvice:
			if err := flushText(); err != nil {
				return err
			}
			blockIndex++
			if err := writeSSEEvent(w, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIndex,
				"content_block": map[string]any{"type": "advisor_tool_result", "tool_use_id": ev.ID, "content": ev.Text}}); err != nil {
				return err
			}
			if err := writeSSEEvent(w, "content_block_stop", map[string]any{
				"type": "content_block_stop", "index": blockIndex}); err != nil {
				return err
			}
		case ir.KStop:
			stop = ev.Stop
			verbatim = ev.AnthropicStop
		case ir.KUsage:
			u := ev.Usage
			usage = &u
		case ir.KError:
			if err := writeSSEEvent(w, "error", map[string]any{
				"type": "error", "error": map[string]any{"message": ev.Text, "type": ev.Code}}); err != nil {
				return err
			}
		case ir.KAlive:
		}
		_ = started
	}
	if err := flushText(); err != nil {
		return err
	}
	delta := map[string]any{"stop_reason": anthropicWireStop(stop, verbatim), "stop_sequence": nil}
	md := map[string]any{"type": "message_delta", "delta": delta}
	if usage != nil {
		md["usage"] = encodeAnthropicUsage(*usage)
	}
	if err := writeSSEEvent(w, "message_delta", md); err != nil {
		return err
	}
	return writeSSEEvent(w, "message_stop", map[string]any{"type": "message_stop"})
}
