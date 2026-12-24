package admin

// builtin.go owns the process-shipped web-tools plugin row. The plugin row
// stays because the web-tools configuration catalog projects through it,
// but there is no built-in MCP server any more: web_search and web_fetch
// are independent gateway capabilities, not MCP tools, so MCP entries
// exist only for real registered upstream servers. Any builtin MCP server
// row seeded by an older build is deleted at startup instead of served.

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// WebToolsPluginID is the reserved id of the built-in web-tools plugin
const WebToolsPluginID = "web-tools"

// BuiltinSeedStore is the store face SeedBuiltinWebTools writes through.
type BuiltinSeedStore interface {
	PluginStore
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	DeleteMcpServer(ctx context.Context, id string) (bool, error)
}

// IsBuiltinPluginRow reports whether a plugin row is shipped with the gateway.
func IsBuiltinPluginRow(r store.PluginRow) bool {
	return r.ID == WebToolsPluginID || r.Source == "builtin"
}

// SeedBuiltinWebTools ensures the built-in web-tools plugin row exists and
// removes any legacy builtin MCP server rows. It is idempotent across restarts.
func SeedBuiltinWebTools(ctx context.Context, st BuiltinSeedStore) error {
	if st == nil {
		return nil
	}
	now := time.Now().UTC()
	manifest, err := json.Marshal(struct {
		ID      string `json:"id"`
		Label   string `json:"label"`
		Version string `json:"version"`
	}{ID: WebToolsPluginID, Label: "Web 工具", Version: "builtin"})
	if err != nil {
		return fmt.Errorf("admin: seed builtin plugin manifest: %w", err)
	}
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID:        WebToolsPluginID,
		Source:    "builtin",
		State:     "active",
		Manifest:  string(manifest),
		UpdatedAt: now,
	}); err != nil {
		return fmt.Errorf("admin: seed builtin plugin %s: %w", WebToolsPluginID, err)
	}
	// UpsertPluginRow never touches state, so a stale row from an earlier
	// run could sit at off; a built-in plugin is always active.
	if err := st.SetPluginRowState(ctx, WebToolsPluginID, "active"); err != nil {
		return fmt.Errorf("admin: activate builtin plugin %s: %w", WebToolsPluginID, err)
	}
	// Seed the provider state table from the built-in catalogue at startup
	// so dispatch sees the fresh defaults (and any legacy config-key state
	// migrates) before the panel is ever opened. Plugin providers join the
	// same sync through the admin face once their plugin is active.
	if syncStore, ok := st.(webToolProviderSyncStore); ok {
		if _, err := syncWebToolProviderCatalogue(ctx, syncStore, webaccess.SearchProviderDescriptors()); err != nil {
			return fmt.Errorf("admin: seed web tool provider state: %w", err)
		}
	}
	// Legacy cleanup: older builds seeded a builtin MCP server row for the
	// web tools. Web capabilities are not MCP servers, so delete those rows
	// rather than letting them appear in any MCP listing.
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
