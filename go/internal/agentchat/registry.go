package agentchat

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

type toolFunc func(ctx context.Context, args json.RawMessage) (text string, isError bool)

// Tool is one registry entry frozen at run start.
type Tool struct {
	Name        string
	Description string
	Schema      json.RawMessage
	Kind        string
	LimitKind   string
	ServerID    string
	RemoteName  string
	execute     toolFunc
}

// Registry is the immutable tool snapshot of one run.
type Registry struct {
	tools     []Tool
	byName    map[string]Tool
	mcpNames  map[string]mcpToolRef
	usedNames map[string]bool
}

type mcpToolRef struct {
	ServerID string
	ToolName string
}

func newRegistry() *Registry {
	return &Registry{
		byName:    map[string]Tool{},
		mcpNames:  map[string]mcpToolRef{},
		usedNames: map[string]bool{},
	}
}

func (r *Registry) add(t Tool) {
	if t.Name == "" || r.usedNames[t.Name] {
		return
	}
	r.usedNames[t.Name] = true
	r.tools = append(r.tools, t)
	r.byName[t.Name] = t
	if t.ServerID != "" && t.RemoteName != "" {
		r.mcpNames[t.Name] = mcpToolRef{ServerID: t.ServerID, ToolName: t.RemoteName}
	}
}

func (r *Registry) list() []Tool {
	return append([]Tool(nil), r.tools...)
}

func (r *Registry) resolveMCP(name string) (string, string, bool) {
	ref, ok := r.mcpNames[name]
	return ref.ServerID, ref.ToolName, ok
}

func (r *Registry) irTools() []ir.Tool {
	out := make([]ir.Tool, 0, len(r.tools))
	for _, t := range r.tools {
		schema := t.Schema
		if len(bytes.TrimSpace(schema)) == 0 || !json.Valid(schema) {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		out = append(out, ir.Tool{Name: t.Name, Description: t.Description, Schema: schema})
	}
	return out
}

func sanitizeToolSegment(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

// assignMCPName maps (server, tool) to a stable model-facing name:
// mcp__<server>__<tool>, sanitized, max 64 chars, sha256 suffix on overflow
// or collision. The registry keeps the reverse mapping for execution.
func (r *Registry) assignMCPName(serverID, remoteName string) string {
	base := "mcp__" + sanitizeToolSegment(serverID) + "__" + sanitizeToolSegment(remoteName)
	if len(base) <= 64 && !r.usedNames[base] {
		return base
	}
	sum := sha256.Sum256([]byte(serverID + "\x00" + remoteName))
	digest := hex.EncodeToString(sum[:])
	for n := 8; n <= len(digest); n += 8 {
		suffix := "_" + digest[:n]
		prefix := base
		maxPrefix := 64 - len(suffix)
		if len(prefix) > maxPrefix {
			prefix = prefix[:maxPrefix]
		}
		candidate := prefix + suffix
		if !r.usedNames[candidate] {
			return candidate
		}
	}
	return base
}

func decodeArgs(raw json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		trimmed = []byte(`{}`)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return fmt.Errorf("args must be a JSON object")
	}
	if err := json.Unmarshal(trimmed, dst); err != nil {
		return fmt.Errorf("invalid arguments: %v", err)
	}
	return nil
}

func argsString(obj map[string]json.RawMessage, key string) string {
	raw, ok := obj[key]
	if !ok {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

func argsObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]json.RawMessage{}, nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return nil, fmt.Errorf("args must be a JSON object")
	}
	return obj, nil
}

const readOutputFileSchema = `{
  "type":"object",
  "properties":{
    "path":{"type":"string","description":"Absolute path of the saved output file"},
    "offset":{"type":"integer","description":"1-based first line to read (default 1)"},
    "limit":{"type":"integer","description":"Maximum lines to return (default 200)"}
  },
  "required":["path"]
}`

const webSearchSchema = `{
  "type":"object",
  "properties":{
    "query":{"type":"string","description":"Search query"},
    "queries":{"type":"array","items":{"type":"string"},"description":"Multiple search queries"},
    "numResults":{"type":"integer","description":"Number of results"},
    "includeContent":{"type":"boolean","description":"Include page content"},
    "recencyFilter":{"type":"string","description":"day, week, month or year"},
    "domainFilter":{"type":"array","items":{"type":"string"},"description":"Domain allow or deny list"},
    "category":{"type":"string","description":"Search category"},
    "objective":{"type":"string","description":"Search objective"},
    "model":{"type":"string","description":"Provider model hint"}
  }
}`

const webFetchSchema = `{
  "type":"object",
  "properties":{
    "url":{"type":"string","description":"URL to fetch"},
    "urls":{"type":"array","items":{"type":"string"},"description":"Multiple URLs to fetch"},
    "numResults":{"type":"integer","description":"Maximum number of results"},
    "includeContent":{"type":"boolean","description":"Include page content"},
    "objective":{"type":"string","description":"Fetch objective"},
    "model":{"type":"string","description":"Provider model hint"}
  }
}`

const emptyObjectSchema = `{"type":"object","properties":{},"additionalProperties":false}`

// buildMCPClient builds the client that calls the gateway's own /mcp entry.
// The base URL comes from the wiring only: a request-derived host would let
// a caller point the gateway key carrying Authorization at any host it names.
func (s *Service) buildMCPClient(r *http.Request, scrub func(string) string) (*mcpClient, error) {
	if s.MCPBaseURL == nil {
		return nil, fmt.Errorf("mcp callback base url is not configured")
	}
	baseURL := strings.TrimSpace(s.MCPBaseURL(r))
	if baseURL == "" {
		return nil, fmt.Errorf("mcp callback base url is empty")
	}
	apiKey := ""
	if s.RequireAPIKey != nil && s.RequireAPIKey(r.Context()) && s.GatewayAPIKeyOf != nil {
		apiKey = strings.TrimSpace(s.GatewayAPIKeyOf(r.Context()))
	}
	client := newMCPClient(baseURL, apiKey, s.HTTPClient, s.Logger)
	client.scrub = scrub
	return client, nil
}

// panelOriginOf returns the origin the operator used to open the panel:
// the browser's Origin header when present, otherwise the forwarded or
// direct host with the forwarded/TLS scheme. OAuth callbacks must land on
// that same domain, not on a hardcoded localhost
func panelOriginOf(r *http.Request) string {
	if r == nil {
		return ""
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		return origin
	}
	host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
	if host == "" {
		host = strings.TrimSpace(r.Host)
	}
	if host == "" {
		return ""
	}
	proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if i := strings.IndexByte(proto, ','); i >= 0 {
		proto = strings.TrimSpace(proto[:i])
	}
	if proto == "" {
		if r.TLS != nil {
			proto = "https"
		} else {
			proto = "http"
		}
	}
	return proto + "://" + host
}

// buildRegistry freezes the chat run's tool snapshot: web availability and
// external MCP tool catalogs are captured now; later config changes do not
// alter it. It is the model-facing aggregate for the chat loop only.
func (s *Service) buildRegistry(ctx context.Context, r *http.Request, out *outputStore, scrub func(string) string) (*Registry, []*mcpClient, error) {
	reg := newRegistry()
	reg.add(Tool{
		Name:        "read_output_file",
		Description: "Read lines of a full tool output file saved when a result was truncated. Use offset and limit to page.",
		Schema:      json.RawMessage(readOutputFileSchema),
		Kind:        "builtin",
		execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
			return s.execReadOutputFile(out, args)
		},
	})
	s.registerWebTools(ctx, reg)

	var clients []*mcpClient
	if s.Store != nil {
		base, err := s.buildMCPClient(r, scrub)
		if err != nil {
			return nil, nil, err
		}
		servers, err := s.Store.ListMcpServers(ctx)
		if err != nil {
			return nil, nil, fmt.Errorf("list mcp servers: %w", err)
		}
		for _, srv := range servers {
			if !srv.Enabled {
				continue
			}
			// Each MCP server gets its own independent connection: its own
			// session and its own tool list, never a shared aggregate client.
			conn := base.forServer(srv)
			clients = append(clients, conn)
			listCtx, cancel := context.WithTimeout(ctx, mcpServerTimeout(srv))
			tools, listErr := conn.listTools(listCtx)
			cancel()
			if listErr != nil {
				if s.Logger != nil {
					s.Logger.Warn("agentchat: mcp tools/list failed; skipping server", "server", srv.ID, "error", scrub(listErr.Error()))
				}
				continue
			}
			serverRow := srv
			for _, mt := range tools {
				if strings.TrimSpace(mt.Name) == "" {
					continue
				}
				internal := reg.assignMCPName(serverRow.ID, mt.Name)
				if reg.usedNames[internal] {
					continue
				}
				remote := mt.Name
				conn := conn
				reg.add(Tool{
					Name:        internal,
					Description: mt.Description,
					Schema:      mt.InputSchema,
					Kind:        "mcp",
					LimitKind:   "mcp",
					ServerID:    serverRow.ID,
					RemoteName:  remote,
					execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
						res, callErr := conn.callTool(tctx, remote, args, mt.params)
						if callErr != nil {
							return callErr.Error(), true
						}
						return res.Text, res.IsError
					},
				})
			}
		}
		s.registerMCPResourceTools(reg, base)
	}
	s.registerGatewayControlTools(reg, r)
	return reg, clients, nil
}

// registerWebTools adds the gateway's own web search/fetch tools when available.
func (s *Service) registerWebTools(ctx context.Context, reg *Registry) {
	if s.WebAccess == nil {
		return
	}
	if s.WebAccess.SearchAvailable(ctx) {
		reg.add(Tool{
			Name:        "web_search",
			Description: "Search the web and return aggregated results",
			Schema:      json.RawMessage(webSearchSchema),
			Kind:        "web",
			execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
				// Availability was frozen when the registry snapshot was built;
				// config changes mid-run must not remove an in-flight tool.
				return s.WebAccess.Search(tctx, args)
			},
		})
	}
	if s.WebAccess.FetchAvailable(ctx) {
		reg.add(Tool{
			Name:        "web_fetch",
			Description: "Fetch one or more URLs and return page content",
			Schema:      json.RawMessage(webFetchSchema),
			Kind:        "web",
			execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
				// Availability was frozen when the registry snapshot was built;
				// config changes mid-run must not remove an in-flight tool.
				return s.WebAccess.Fetch(tctx, args)
			},
		})
	}
}

const (
	adminQueryLimitDefault = 20
	adminQueryLimitMax     = 100
)

func queryLimitSchema(queryDesc string) string {
	return `{"type":"object","properties":{
		"query":{"type":"string","description":"` + queryDesc + `; case-insensitive substring"},
		"limit":{"type":"integer","minimum":1,"maximum":` + strconv.Itoa(adminQueryLimitMax) + `}
	}}`
}

func adminQueryArgs(raw json.RawMessage) (string, int, map[string]json.RawMessage, error) {
	obj, err := argsObject(raw)
	if err != nil {
		return "", 0, nil, err
	}
	limit := adminQueryLimitDefault
	if rawLimit, ok := obj["limit"]; ok {
		var n int
		if err := json.Unmarshal(rawLimit, &n); err != nil {
			return "", 0, nil, fmt.Errorf("limit must be an integer")
		}
		if n > 0 {
			limit = n
			if limit > adminQueryLimitMax {
				limit = adminQueryLimitMax
			}
		}
	}
	return strings.ToLower(strings.TrimSpace(argsString(obj, "query"))), limit, obj, nil
}

func adminQueryContains(haystack, needle string) bool {
	return needle == "" || strings.Contains(strings.ToLower(haystack), needle)
}

// registerGatewayControlTools adds the gateway's own MCP management, account
// and plugin tools (no external MCP server tools).
func (s *Service) registerGatewayControlTools(reg *Registry, r *http.Request) {
	if s.Admin != nil {
		s.registerMCPAdminTools(reg)
		s.registerMCPAccountTools(reg, panelOriginOf(r))
	}
	s.registerPluginTools(reg)
	s.registerAccountInferenceTool(reg)
}

func (s *Service) registerMCPResourceTools(reg *Registry, client *mcpClient) {
	serverSchema := `{"type":"string","description":"MCP server id; omit to query every enabled server"}`
	reg.add(Tool{
		Name:        "list_mcp_resources",
		Description: "List resources exposed by MCP servers",
		Schema:      json.RawMessage(`{"type":"object","properties":{"server":` + serverSchema + `}}`),
		Kind:        "resource",
		execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
			return s.execMCPResourcesList(tctx, client, "resources/list", "resources", args)
		},
	})
	reg.add(Tool{
		Name:        "list_mcp_resource_templates",
		Description: "List resource templates exposed by MCP servers",
		Schema:      json.RawMessage(`{"type":"object","properties":{"server":` + serverSchema + `}}`),
		Kind:        "resource",
		execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
			return s.execMCPResourcesList(tctx, client, "resources/templates/list", "resourceTemplates", args)
		},
	})
	reg.add(Tool{
		Name:        "read_mcp_resource",
		Description: "Read one MCP resource by server id and URI",
		Schema:      json.RawMessage(`{"type":"object","properties":{"server":{"type":"string"},"uri":{"type":"string"}},"required":["server","uri"]}`),
		Kind:        "resource",
		execute: func(tctx context.Context, args json.RawMessage) (string, bool) {
			return s.execMCPResourceRead(tctx, client, args)
		},
	})
}

func (s *Service) execMCPResourcesList(ctx context.Context, client *mcpClient, method, listKey string, args json.RawMessage) (string, bool) {
	obj, err := argsObject(args)
	if err != nil {
		return err.Error(), true
	}
	wantServer := strings.TrimSpace(argsString(obj, "server"))
	servers, err := s.Store.ListMcpServers(ctx)
	if err != nil {
		return "list mcp servers: " + err.Error(), true
	}
	callOne := func(srv store.McpServerRow) (json.RawMessage, error) {
		callCtx, cancel := context.WithTimeout(ctx, mcpServerTimeout(srv))
		defer cancel()
		return client.forServer(srv).resourceMethod(callCtx, method, json.RawMessage(`{}`), "")
	}
	if wantServer != "" {
		for _, srv := range servers {
			if srv.ID != wantServer {
				continue
			}
			if !srv.Enabled {
				return "mcp server " + wantServer + " is disabled", true
			}
			result, err := callOne(srv)
			if err != nil {
				return err.Error(), true
			}
			var buf bytes.Buffer
			if json.Compact(&buf, result) == nil {
				return buf.String(), false
			}
			return string(result), false
		}
		return "mcp server not found: " + wantServer, true
	}
	entries := []map[string]any{}
	anyOK := false
	for _, srv := range servers {
		if !srv.Enabled {
			continue
		}
		result, err := callOne(srv)
		entry := map[string]any{"server": srv.ID}
		if err != nil {
			entry["error"] = err.Error()
		} else {
			anyOK = true
			var parsed any
			if json.Unmarshal(result, &parsed) == nil {
				entry["result"] = parsed
				if m, ok := parsed.(map[string]any); ok {
					if items, ok := m[listKey]; ok {
						entry[listKey] = items
					}
				}
			} else {
				entry["result"] = json.RawMessage(result)
			}
		}
		entries = append(entries, entry)
	}
	encoded, _ := json.Marshal(entries)
	if len(entries) > 0 && !anyOK {
		return string(encoded), true
	}
	return string(encoded), false
}

func (s *Service) execMCPResourceRead(ctx context.Context, client *mcpClient, args json.RawMessage) (string, bool) {
	obj, err := argsObject(args)
	if err != nil {
		return err.Error(), true
	}
	serverID := strings.TrimSpace(argsString(obj, "server"))
	uri := argsString(obj, "uri")
	if serverID == "" || uri == "" {
		return "read_mcp_resource requires server and uri", true
	}
	servers, err := s.Store.ListMcpServers(ctx)
	if err != nil {
		return "list mcp servers: " + err.Error(), true
	}
	for _, srv := range servers {
		if srv.ID != serverID {
			continue
		}
		if !srv.Enabled {
			return "mcp server " + serverID + " is disabled", true
		}
		params, _ := json.Marshal(map[string]any{"uri": uri})
		callCtx, cancel := context.WithTimeout(ctx, mcpServerTimeout(srv))
		defer cancel()
		result, callErr := client.forServer(srv).resourceMethod(callCtx, "resources/read", params, uri)
		if callErr != nil {
			return callErr.Error(), true
		}
		text, isErr := decodeResourceRead(result)
		return text, isErr
	}
	return "mcp server not found: " + serverID, true
}

func (s *Service) registerMCPAdminTools(reg *Registry) {
	reg.add(Tool{
		Name:        "mcp_list_servers",
		Description: "List configured MCP servers with state, endpoint, primaryId and credentials masked; optional query and limit",
		Schema:      json.RawMessage(queryLimitSchema("MCP server id, label or URL")),
		Kind:        "mcp-admin",
		execute: func(ctx context.Context, raw json.RawMessage) (string, bool) {
			query, limit, _, err := adminQueryArgs(raw)
			if err != nil {
				return err.Error(), true
			}
			servers, err := s.Admin.ListMcpServers(ctx)
			if err != nil {
				return err.Error(), true
			}
			out := make([]MCPServerView, 0, len(servers))
			for _, srv := range servers {
				if !adminQueryContains(srv.ID, query) &&
					!adminQueryContains(srv.Label, query) &&
					!adminQueryContains(srv.URL, query) {
					continue
				}
				out = append(out, srv)
				if len(out) >= limit {
					break
				}
			}
			encoded, _ := json.Marshal(out)
			return string(encoded), false
		},
	})
	headerSchema := `{"type":"array","items":{"type":"object","properties":{"name":{"type":"string"},"value":{"type":"string"}},"required":["name","value"]}}`
	reg.add(Tool{
		Name:        "mcp_add_server",
		Description: "Register a new MCP server. Sensitive headers must use a reference template such as {api-key} or Bearer {api-key}, never literal credentials.",
		Schema: json.RawMessage(`{"type":"object","properties":{
			"id":{"type":"string"},"label":{"type":"string"},"url":{"type":"string"},
			"authMode":{"type":"string","enum":["api_key","oauth"]},"oauthClientProfile":{"type":"string","enum":["default","opencode","claude-code"]},
			"timeoutMs":{"type":"integer"},"maxResponseBytes":{"type":"integer"},
			"enabled":{"type":"boolean"},"headers":` + headerSchema + `,
			"pluginIds":{"type":"array","items":{"type":"string"}}
		},"required":["id","label","url"]}`),
		Kind: "mcp-admin",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			spec, err := decodeMCPServerSpec(args)
			if err != nil {
				return err.Error(), true
			}
			view, err := s.Admin.AddMcpServer(ctx, spec)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(view)
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "mcp_update_server",
		Description: "Update an MCP server; omitted fields keep their current values. Headers and pluginIds cannot be changed through this tool.",
		Schema: json.RawMessage(`{"type":"object","properties":{
			"id":{"type":"string"},"newId":{"type":"string"},"label":{"type":"string"},"url":{"type":"string"},
			"authMode":{"type":"string","enum":["api_key","oauth"]},"oauthClientProfile":{"type":"string","enum":["default","opencode","claude-code"]},
			"timeoutMs":{"type":"integer"},"maxResponseBytes":{"type":"integer"},
			"enabled":{"type":"boolean"}
		},"required":["id"]}`),
		Kind: "mcp-admin",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			id := strings.TrimSpace(argsString(obj, "id"))
			if id == "" {
				return "mcp_update_server requires id", true
			}
			spec, err := decodeMCPServerSpec(args)
			if err != nil {
				return err.Error(), true
			}
			view, err := s.Admin.UpdateMcpServer(ctx, id, spec)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(view)
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "mcp_delete_server",
		Description: "Delete an MCP server and all its accounts and credentials",
		Schema:      json.RawMessage(`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`),
		Kind:        "mcp-admin",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			id := strings.TrimSpace(argsString(obj, "id"))
			if id == "" {
				return "mcp_delete_server requires id", true
			}
			if err := s.Admin.DeleteMcpServer(ctx, id); err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(map[string]any{"deleted": true, "id": id})
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "list_platforms",
		Description: "List model platforms with primaryId, state, enabled and bounded model catalogue; query filters platform id/label/kind or model id",
		Schema:      json.RawMessage(queryLimitSchema("platform id, label, kind or model id")),
		Kind:        "mcp-admin",
		execute: func(ctx context.Context, raw json.RawMessage) (string, bool) {
			query, limit, _, err := adminQueryArgs(raw)
			if err != nil {
				return err.Error(), true
			}
			platforms, err := s.Admin.ListPlatforms(ctx, query, limit)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(platforms)
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "list_upstream_errors",
		Description: "List grouped upstream error statistics; query filters upstream/model/message (case-insensitive), with optional window, status and limit",
		Schema: json.RawMessage(`{"type":"object","properties":{
			"query":{"type":"string"},"limit":{"type":"integer"},
			"window":{"type":"string"},"status":{"type":"integer"}
		}}`),
		Kind: "mcp-admin",
		execute: func(ctx context.Context, raw json.RawMessage) (string, bool) {
			query, limit, obj, err := adminQueryArgs(raw)
			if err != nil {
				return err.Error(), true
			}
			var status int32
			if rawStatus, ok := obj["status"]; ok {
				var n int32
				if err := json.Unmarshal(rawStatus, &n); err != nil {
					return "list_upstream_errors status must be an integer", true
				}
				status = n
			}
			errors, err := s.Admin.ListUpstreamErrors(ctx, query, limit, argsString(obj, "window"), status)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(errors)
			return string(encoded), false
		},
	})
}

type mcpSpecArgs struct {
	ID                 string       `json:"id"`
	NewID              string       `json:"newId"`
	Label              string       `json:"label"`
	URL                string       `json:"url"`
	AuthMode           string       `json:"authMode"`
	TimeoutMs          int64        `json:"timeoutMs"`
	OAuthClientProfile *string      `json:"oauthClientProfile"`
	MaxResponseBytes   int64        `json:"maxResponseBytes"`
	Enabled            *bool        `json:"enabled"`
	Headers            []HeaderView `json:"headers"`
	PluginIDs          []string     `json:"pluginIds"`
}

func decodeMCPServerSpec(raw json.RawMessage) (MCPServerSpec, error) {
	var in mcpSpecArgs
	if err := decodeArgs(raw, &in); err != nil {
		return MCPServerSpec{}, err
	}
	if in.OAuthClientProfile != nil {
		trimmed := strings.TrimSpace(*in.OAuthClientProfile)
		in.OAuthClientProfile = &trimmed
	}
	return MCPServerSpec{
		ID:                 strings.TrimSpace(in.ID),
		NewID:              strings.TrimSpace(in.NewID),
		Label:              strings.TrimSpace(in.Label),
		URL:                strings.TrimSpace(in.URL),
		AuthMode:           strings.TrimSpace(in.AuthMode),
		OAuthClientProfile: in.OAuthClientProfile,
		TimeoutMs:          in.TimeoutMs,
		MaxResponseBytes:   in.MaxResponseBytes,
		Enabled:            in.Enabled,
		Headers:            in.Headers,
		PluginIDs:          in.PluginIDs,
	}, nil
}

// execReadOutputFile reads only files under the run's output dir with
// offset/limit paging.
func (s *Service) execReadOutputFile(out *outputStore, raw json.RawMessage) (string, bool) {
	var in struct {
		Path   string `json:"path"`
		Offset int    `json:"offset"`
		Limit  int    `json:"limit"`
	}
	if err := decodeArgs(raw, &in); err != nil {
		return err.Error(), true
	}
	if strings.TrimSpace(in.Path) == "" {
		return "read_output_file requires path", true
	}
	// Only files this run wrote are readable. The output dir may share its
	// parent with other processes, so a path alone never authorises a read.
	resolved, err := out.resolveReadable(in.Path)
	if err != nil {
		return err.Error(), true
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return "read output file: " + err.Error(), true
	}
	if in.Offset <= 0 {
		in.Offset = 1
	}
	if in.Limit <= 0 {
		in.Limit = 200
	}
	if in.Limit > 2000 {
		in.Limit = 2000
	}
	lines := strings.Split(string(data), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	total := len(lines)
	start := in.Offset - 1
	if start > total {
		start = total
	}
	end := start + in.Limit
	if end > total {
		end = total
	}
	slice := lines[start:end]
	payload := map[string]any{
		"path":       resolved,
		"offset":     in.Offset,
		"limit":      in.Limit,
		"totalLines": total,
		"truncated":  end < total,
		"content":    strings.Join(slice, "\n"),
	}
	encoded, _ := json.Marshal(payload)
	return string(encoded), false
}

var _ = strconv.Itoa
