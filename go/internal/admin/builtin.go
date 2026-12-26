package admin

// builtin.go removes legacy built-in web-tools artifacts from older installs.
// web_search and web_fetch are gateway capabilities, not a plugin or an MCP
// server, so neither a web-tools plugin row nor a builtin MCP server row may
// survive startup

import (
	"context"
	"fmt"

	"agentfacade/internal/store"
)

// WebToolsPluginID is the retired id of the built-in web-tools plugin
const WebToolsPluginID = "web-tools"

// BuiltinCleanupStore is the store face CleanupLegacyBuiltinWebTools writes through.
type BuiltinCleanupStore interface {
	PluginStore
	DeletePluginRow(ctx context.Context, id string) error
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	DeleteMcpServer(ctx context.Context, id string) (bool, error)
}

// IsBuiltinPluginRow reports whether a plugin row is a leftover built-in seed
func IsBuiltinPluginRow(r store.PluginRow) bool {
	return r.ID == WebToolsPluginID || r.Source == "builtin"
}

// CleanupLegacyBuiltinWebTools deletes the retired built-in plugin row and any
// builtin MCP server row seeded by older builds. It is idempotent across restarts
func CleanupLegacyBuiltinWebTools(ctx context.Context, st BuiltinCleanupStore) error {
	if st == nil {
		return nil
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		return fmt.Errorf("admin: list plugins for builtin cleanup: %w", err)
	}
	for _, row := range rows {
		if !IsBuiltinPluginRow(row) {
			continue
		}
		if err := st.DeletePluginRow(ctx, row.ID); err != nil {
			return fmt.Errorf("admin: delete legacy builtin plugin %s: %w", row.ID, err)
		}
	}
	servers, err := st.ListMcpServers(ctx)
	if err != nil {
		return fmt.Errorf("admin: list mcp servers for builtin cleanup: %w", err)
	}
	for _, row := range servers {
		if !row.Builtin {
			continue
		}
		if _, err := st.DeleteMcpServer(ctx, row.ID); err != nil {
			return fmt.Errorf("admin: delete legacy builtin mcp server %s: %w", row.ID, err)
		}
	}
	return nil
}
