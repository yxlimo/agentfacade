package admin

// builtin.go owns the process-shipped web-tools plugin and its built-in
// /mcp/web MCP server. Both rows are seeded idempotently at startup: the
// plugin row is the discovery face, the MCP row is the public entry, and
// neither may be deleted or disabled by the user.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/store"
)

const (
	// WebToolsPluginID is the reserved id of the built-in web-tools plugin
	WebToolsPluginID = "web-tools"
	// DefaultBuiltinMcpServerID is the default id of the built-in web MCP server
	DefaultBuiltinMcpServerID = "web"
)

// BuiltinSeedStore is the store face SeedBuiltinWebTools writes through.
type BuiltinSeedStore interface {
	PluginStore
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
	InsertMcpServer(ctx context.Context, r store.McpServerRow) error
}

// IsBuiltinPluginRow reports whether a plugin row is shipped with the gateway.
func IsBuiltinPluginRow(r store.PluginRow) bool {
	return r.ID == WebToolsPluginID || r.Source == "builtin"
}

// IsBuiltinMcpServerRow reports whether an MCP row is the built-in web server
func IsBuiltinMcpServerRow(r store.McpServerRow) bool {
	return r.Builtin
}

// SeedBuiltinWebTools ensures the built-in plugin row and MCP server row
// exist. It is idempotent across restarts and preserves a renamed built-in
// server: any existing web-tools-owned row satisfies the seed.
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

	servers, err := st.ListMcpServers(ctx)
	if err != nil {
		return fmt.Errorf("admin: list mcp servers for builtin seed: %w", err)
	}
	for _, row := range servers {
		if IsBuiltinMcpServerRow(row) {
			return nil
		}
	}
	id := DefaultBuiltinMcpServerID
	if _, found, err := st.GetMcpServer(ctx, id); err != nil {
		return fmt.Errorf("admin: read mcp server %s for builtin seed: %w", id, err)
	} else if found {
		// A pre-existing user server already owns the default id. Never
		// overwrite it; fall back to a free built-in id instead.
		id = ""
		for i := 0; i < 100; i++ {
			candidate := "web-tools"
			if i > 0 {
				candidate = fmt.Sprintf("web-tools-%d", i+1)
			}
			if _, used, gerr := st.GetMcpServer(ctx, candidate); gerr != nil {
				return fmt.Errorf("admin: probe builtin mcp id %s: %w", candidate, gerr)
			} else if !used {
				id = candidate
				break
			}
		}
		if id == "" {
			return fmt.Errorf("admin: seed builtin mcp server: no free id for %s", WebToolsPluginID)
		}
	}
	row := store.McpServerRow{
		ID:               id,
		Label:            "Web 工具",
		URL:              "http://builtin.local/mcp/" + id,
		AuthMode:         defaultMcpAuthMode,
		TimeoutMs:        defaultMcpTimeoutMs,
		MaxResponseBytes: defaultMcpMaxResponseBytes,
		Enabled:          true,
		Builtin:          true,
		Headers:          "[]",
		PluginIDs:        []string{WebToolsPluginID},
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := st.InsertMcpServer(ctx, row); err != nil {
		if errorsIsNoRows(err) {
			return nil
		}
		return fmt.Errorf("admin: seed builtin mcp server %s: %w", id, err)
	}
	return nil
}

func errorsIsNoRows(err error) bool {
	return err == sql.ErrNoRows || strings.Contains(strings.ToLower(err.Error()), "unique")
}
