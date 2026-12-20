package mcp

// builtin.go serves the in-gateway MCP entry for the built-in web-tools server.
// It never forwards to an upstream and never asks for an account credential:
// initialize, tools/list and tools/call are answered from the shared webaccess
// service, with tool availability evaluated on every request.

import (
	"encoding/json"
	"net/http"
	"strings"

	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

func isBuiltinMcpServer(srv store.McpServerRow) bool {
	return srv.Builtin
}
func (p *Proxy) serveBuiltin(w http.ResponseWriter, r *http.Request, srv store.McpServerRow, req rpcRequest, requestEra era) {
	switch req.method {
	case "initialize":
		version := ""
		if params, perr := paramsObject(req.params); perr == nil {
			version = stringAt(params, "protocolVersion")
		}
		if version == "" {
			version = legacyProtocolVersions[len(legacyProtocolVersions)-1]
		}
		entry := p.sessionStore().Create(srv.ID, "")
		w.Header().Set(HeaderSessionID, entry.id)
		writeBuiltinResult(w, req.id, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "web-tools", "version": "1.0.0"},
		})
	case "ping":
		writeBuiltinResult(w, req.id, map[string]any{})
	case "tools/list":
		tools := make([]map[string]any, 0, 2)
		if p.Tools != nil {
			if p.Tools.SearchAvailable(r.Context()) {
				tools = append(tools, webSearchToolDef())
			}
			if p.Tools.FetchAvailable(r.Context()) {
				tools = append(tools, webFetchToolDef())
			}
		}
		writeBuiltinResult(w, req.id, map[string]any{"tools": tools})
	case "tools/call":
		p.callBuiltinTool(w, r, req)
	default:
		writeRPCError(w, http.StatusBadRequest, req.id, codeInvalidRequest,
			"method not supported by built-in server", nil)
	}
}

func (p *Proxy) callBuiltinTool(w http.ResponseWriter, r *http.Request, req rpcRequest) {
	params, perr := paramsObject(req.params)
	if perr != nil {
		perr.write(w, req.id)
		return
	}
	name := stringAt(params, "name")
	rawArgs := params["arguments"]
	if len(rawArgs) == 0 || strings.EqualFold(strings.TrimSpace(string(rawArgs)), "null") {
		rawArgs = []byte("{}")
	}
	ctx := r.Context()
	switch name {
	case "web_search":
		if p.Tools == nil || !p.Tools.SearchAvailable(ctx) {
			writeBuiltinResult(w, req.id, builtinToolError("web_search is not available: no search provider is configured"))
			return
		}
		res := p.Tools.SearchTool(ctx, rawArgs)
		result := map[string]any{"content": nonEmptyContent(res.Content, res.Error)}
		if res.StructuredContent != nil {
			result["structuredContent"] = res.StructuredContent
		}
		if res.IsError {
			result["isError"] = true
		}
		writeBuiltinResult(w, req.id, result)
	case "web_fetch":
		if p.Tools == nil || !p.Tools.FetchAvailable(ctx) {
			writeBuiltinResult(w, req.id, builtinToolError("web_fetch is not available: enable MCP_WEB_FETCH_ENABLED and configure a fetch provider"))
			return
		}
		res := p.Tools.FetchTool(ctx, rawArgs)
		result := map[string]any{"content": nonEmptyContent(res.Content, res.Error)}
		if res.StructuredContent != nil {
			result["structuredContent"] = res.StructuredContent
		}
		if res.IsError {
			result["isError"] = true
		}
		writeBuiltinResult(w, req.id, result)
	default:
		writeBuiltinResult(w, req.id, builtinToolError("Unknown tool: "+name))
	}
}

func nonEmptyContent(content []webaccess.Content, errText string) []webaccess.Content {
	if len(content) > 0 {
		return content
	}
	text := strings.TrimSpace(errText)
	if text == "" {
		text = "tool call failed"
	}
	return []webaccess.Content{{Type: "text", Text: "Error: " + text}}
}

func builtinToolError(message string) map[string]any {
	return map[string]any{
		"content": []webaccess.Content{{Type: "text", Text: "Error: " + message}},
		"isError": true,
	}
}

func writeBuiltinResult(w http.ResponseWriter, id json.RawMessage, result any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      rpcID(id),
		"result":  result,
	})
}

func webSearchToolDef() map[string]any {
	return map[string]any{
		"name":        "web_search",
		"description": "Search the web and return aggregated results",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query":          map[string]any{"type": "string", "description": "Search query"},
				"queries":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Multiple search queries"},
				"numResults":     map[string]any{"type": "integer", "description": "Number of results"},
				"includeContent": map[string]any{"type": "boolean", "description": "Include page content"},
				"recencyFilter":  map[string]any{"type": "string", "description": "day, week, month or year"},
				"domainFilter":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Domain allow or deny list"},
				"category":       map[string]any{"type": "string", "description": "Search category"},
				"objective":      map[string]any{"type": "string", "description": "Search objective"},
				"model":          map[string]any{"type": "string", "description": "Provider model hint"},
				"provider": map[string]any{
					"anyOf": []any{
						map[string]any{"type": "string"},
						map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					},
					"description": "Provider name, comma list, auto, all or array",
				},
			},
		},
	}
}

func webFetchToolDef() map[string]any {
	return map[string]any{
		"name":        "web_fetch",
		"description": "Fetch a web page as readable text or raw content",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"url":        map[string]any{"type": "string", "description": "URL to fetch"},
				"urls":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "URLs to fetch"},
				"mode":       map[string]any{"type": "string", "enum": []string{"readable", "raw"}, "description": "Extraction mode"},
				"forceClone": map[string]any{"type": "boolean", "description": "Force clone extraction"},
			},
		},
	}
}

