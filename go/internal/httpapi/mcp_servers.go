package httpapi

import (
	"context"
	"net/http"
	"slices"
)

// McpServerInfo is the public projection of one available MCP server. It carries
// only the fields the public list is allowed to expose so internal server facts
// such as builtin/auth/urls can never leak through this face by accident
type McpServerInfo struct {
	ID   string
	Name string
}

// McpServerLister is the read face GET /v1/mcp/servers needs. The cmd/server
// adapter owns the availability judgement over store rows and accounts, and
// httpapi only renders the projected result — httpapi never imports admin
type McpServerLister interface {
	ListAvailableMcpServers(ctx context.Context) ([]McpServerInfo, error)
}

type mcpServerEntry struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Endpoint  string `json:"endpoint"`
	Transport string `json:"transport"`
}

// builtinMcpServerID is the reserved id of the gateway's own MCP entry. It
// must match agentchat.SelfMCPServerID and the admin-side reserved id.
const builtinMcpServerID = "agentfacade"

// handleMcpServers serves GET /v1/mcp/servers. The route is deliberately
// public because a client must discover servers before it can know it needs a
// key for the per-server proxy entry, so no gateway gate is mounted here
func (s *Server) handleMcpServers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeErr(w, http.StatusMethodNotAllowed, "invalid_request_error", "method not allowed")
		return
	}
	infos := []McpServerInfo{{ID: builtinMcpServerID, Name: "AgentFacade"}}
	if s.McpServers != nil {
		got, err := s.McpServers.ListAvailableMcpServers(r.Context())
		if err != nil {
			// The store error may name tables or paths, so the client only
			// ever sees the fixed envelope text
			s.logger().Warn("mcp servers list failed", "err", err)
			writeErr(w, http.StatusInternalServerError, "api_error", "mcp servers list failed")
			return
		}
		for _, info := range got {
			// The built-in entry above already carries the reserved id, so
			// an adapter row under it (a stale pre-reservation row) must
			// not produce a second entry with a different name.
			if info.ID == builtinMcpServerID {
				continue
			}
			infos = append(infos, info)
		}
	}
	// Sort here rather than trusting the adapter ordering because the public
	// contract promises ascending ids regardless of the backing read
	slices.SortFunc(infos, func(a, b McpServerInfo) int {
		switch {
		case a.ID < b.ID:
			return -1
		case a.ID > b.ID:
			return 1
		default:
			return 0
		}
	})
	data := make([]mcpServerEntry, 0, len(infos))
	for _, info := range infos {
		data = append(data, mcpServerEntry{
			ID:        info.ID,
			Name:      info.Name,
			Endpoint:  "/mcp/" + info.ID,
			Transport: "streamable-http",
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data":   data,
	})
}
