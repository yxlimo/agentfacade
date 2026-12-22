package admin

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func TestSeedBuiltinWebToolsAndAdminGuards(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	// Idempotent across restarts: second seed keeps the plugin row and
	// still creates no MCP server row, because web tools are not MCP.
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools second: %v", err)
	}

	pluginRow, found, err := st.GetPluginRow(ctx, WebToolsPluginID)
	if err != nil || !found {
		t.Fatalf("builtin plugin row missing: found=%v err=%v", found, err)
	}
	if pluginRow.Source != "builtin" || pluginRow.State != "active" {
		t.Fatalf("builtin plugin row source/state = %q/%q", pluginRow.Source, pluginRow.State)
	}
	servers, err := st.ListMcpServers(ctx)
	if err != nil {
		t.Fatalf("ListMcpServers: %v", err)
	}
	if len(servers) != 0 {
		t.Fatalf("seed must not create any MCP server row, got %+v", servers)
	}

	// A legacy builtin MCP row from an older build is deleted by the next
	// seed while the plugin row and real user servers survive untouched.
	now := time.Now().UTC()
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "web", Label: "Web 工具", URL: "http://builtin.local/mcp/web",
		AuthMode: defaultMcpAuthMode, TimeoutMs: defaultMcpTimeoutMs,
		MaxResponseBytes: defaultMcpMaxResponseBytes, Enabled: true, Builtin: true,
		Headers: "[]", PluginIDs: []string{WebToolsPluginID}, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert legacy builtin row: %v", err)
	}
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "real-mcp", Label: "Real", URL: "https://real.example/mcp",
		AuthMode: defaultMcpAuthMode, TimeoutMs: defaultMcpTimeoutMs,
		MaxResponseBytes: defaultMcpMaxResponseBytes, Enabled: true,
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert real row: %v", err)
	}
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools cleanup: %v", err)
	}
	if _, found, gerr := st.GetMcpServer(ctx, "web"); gerr != nil || found {
		t.Fatalf("legacy builtin MCP row survived seed cleanup: found=%v err=%v", found, gerr)
	}
	if _, found, gerr := st.GetMcpServer(ctx, "real-mcp"); gerr != nil || !found {
		t.Fatalf("seed cleanup removed a real MCP server: found=%v err=%v", found, gerr)
	}
	if _, found, gerr := st.GetPluginRow(ctx, WebToolsPluginID); gerr != nil || !found {
		t.Fatalf("seed cleanup removed the web-tools plugin row: found=%v err=%v", found, gerr)
	}

	listPlugins, err := svc.ListPlugins(ctx, connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	var webPlugin *adminv1.Plugin
	for _, p := range listPlugins.Msg.GetPlugins() {
		if p.GetId() == WebToolsPluginID {
			webPlugin = p
		} else if p.GetBuiltin() {
			t.Fatalf("non-web-tools plugin marked builtin: %+v", p)
		}
	}
	if webPlugin == nil || !webPlugin.GetBuiltin() || webPlugin.GetState() != adminv1.PluginState_PLUGIN_STATE_ACTIVE {
		t.Fatalf("ListPlugins web-tools = %+v", webPlugin)
	}

	// Built-in plugin cannot be switched off; state stays active.
	offResp, err := svc.SetPluginState(ctx, connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: WebToolsPluginID,
		State:    adminv1.PluginState_PLUGIN_STATE_OFF,
	}))
	if err != nil {
		t.Fatalf("SetPluginState OFF: %v", err)
	}
	if offResp.Msg.GetOk() || strings.TrimSpace(offResp.Msg.GetMessage()) == "" {
		t.Fatalf("SetPluginState OFF should be rejected with a message: %+v", offResp.Msg)
	}
	rowAfter, _, err := st.GetPluginRow(ctx, WebToolsPluginID)
	if err != nil || rowAfter.State != "active" {
		t.Fatalf("builtin plugin state changed: row=%+v err=%v", rowAfter, err)
	}

	// The id "web" is no longer reserved: a user may register a real MCP
	// server under it, rename stays immutable for every server, and the
	// row can be deleted like any other real server.
	addResp, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "web", Label: "Web", Url: "https://user-web.example/mcp", AuthMode: "api_key",
	}))
	if err != nil {
		t.Fatalf("AddMcpServer web as a real server: %v", err)
	}
	if addResp.Msg.GetServer().GetBuiltin() {
		t.Fatalf("user-registered web server must not be builtin: %+v", addResp.Msg.GetServer())
	}
	renamed := "web-renamed"
	_, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		Id: "web", NewId: &renamed, Label: "Web", Url: "https://user-web.example/mcp", AuthMode: "api_key",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_ID_IMMUTABLE" {
		t.Fatalf("rename of a real web server err = %v, want MCP_SERVER_ID_IMMUTABLE", err)
	}
	if _, err := svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "web"})); err != nil {
		t.Fatalf("DeleteMcpServer real web server: %v", err)
	}
	if _, found, gerr := st.GetMcpServer(ctx, "web"); gerr != nil || found {
		t.Fatalf("real web server survived delete: found=%v err=%v", found, gerr)
	}
	// The admin MCP listing now contains only the real server.
	listResp, err := svc.ListMcpServers(ctx, connect.NewRequest(&adminv1.ListMcpServersRequest{}))
	if err != nil {
		t.Fatalf("ListMcpServers rpc: %v", err)
	}
	for _, srv := range listResp.Msg.GetServers() {
		if srv.GetBuiltin() {
			t.Fatalf("admin MCP listing still contains a builtin server: %+v", srv)
		}
	}
}

func TestWebToolsConfigRegistrationAndSecretEcho(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	const secret = "web-tools-synthetic-secret-value" // privacy:allow — synthetic test fixture

	listed, err := svc.ListConfig(ctx, connect.NewRequest(&adminv1.ListConfigRequest{}))
	if err != nil {
		t.Fatalf("ListConfig: %v", err)
	}
	byKey := map[string]*adminv1.ConfigItem{}
	for _, item := range listed.Msg.GetItems() {
		byKey[item.GetKey()] = item
	}
	for _, key := range []string{
		"WEB_TOOLS_SEARCH_PROVIDERS", "WEB_TOOLS_FETCH_PROVIDERS", "WEB_TOOLS_SEARXNG_URL",
		"WEB_TOOLS_ALLOW_PRIVATE_HOSTS", "MCP_WEB_FETCH_ENABLED", "WEB_TOOLS_TAVILY_API_KEY",
	} {
		item := byKey[key]
		if item == nil {
			t.Fatalf("ListConfig missing %s", key)
		}
		if item.GetPluginId() != WebToolsPluginID || item.GetGroup() != "gateway" {
			t.Fatalf("%s plugin/group = %q/%q", key, item.GetPluginId(), item.GetGroup())
		}
		if strings.TrimSpace(item.GetLabel()) == "" {
			t.Fatalf("%s label is empty", key)
		}
	}
	if got := byKey["WEB_TOOLS_SEARCH_PROVIDERS"].GetValue(); got != "" {
		t.Fatalf("search providers default = %q, want empty", got)
	}
	if got := byKey["WEB_TOOLS_FETCH_PROVIDERS"].GetValue(); got != "" {
		t.Fatalf("fetch providers default = %q, want empty", got)
	}
	if got := byKey["MCP_WEB_FETCH_ENABLED"].GetValue(); got != "false" {
		t.Fatalf("MCP_WEB_FETCH_ENABLED default = %q, want false", got)
	}
	if got := byKey["WEB_TOOLS_ALLOW_PRIVATE_HOSTS"].GetValue(); got != "false" {
		t.Fatalf("ALLOW_PRIVATE_HOSTS default = %q, want false", got)
	}
	secretItem := byKey["WEB_TOOLS_TAVILY_API_KEY"]
	if !secretItem.GetSecret() || secretItem.GetHasValue() || secretItem.GetValue() != "" {
		t.Fatalf("secret before write = %+v", secretItem)
	}

	setResp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{
		Key:   "WEB_TOOLS_TAVILY_API_KEY",
		Value: secret,
	}))
	if err != nil || !setResp.Msg.GetOk() {
		t.Fatalf("SetConfig secret: resp=%+v err=%v", setResp, err)
	}
	if strings.Contains(setResp.Msg.GetMessage(), secret) {
		t.Fatalf("SetConfig response echoed secret: %q", setResp.Msg.GetMessage())
	}
	listed, err = svc.ListConfig(ctx, connect.NewRequest(&adminv1.ListConfigRequest{}))
	if err != nil {
		t.Fatalf("ListConfig after secret: %v", err)
	}
	var afterSecret *adminv1.ConfigItem
	for _, item := range listed.Msg.GetItems() {
		if item.GetKey() == "WEB_TOOLS_TAVILY_API_KEY" {
			afterSecret = item
		}
	}
	if afterSecret == nil || !afterSecret.GetSecret() || !afterSecret.GetHasValue() || afterSecret.GetValue() != "" {
		t.Fatalf("secret after write = %+v", afterSecret)
	}
	raw, _ := json.Marshal(listed.Msg)
	if strings.Contains(string(raw), secret) {
		t.Fatalf("ListConfig wire data contains secret")
	}
}

// A projected base URL key round-trips through SetConfig and ListConfig, and
// clearing it falls back to the default the provider catalog declares. Keys
// no implemented provider declares stay absent from ListConfig and are
// refused by SetConfig instead of being stored as unknown settings
func TestWebToolsProjectedBaseURLRoundTripAndUnsupportedKeys(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	const (
		exaKey          = "WEB_TOOLS_EXA_BASE_URL"
		fakeOrigin      = "https://exa.invalid"
		declaredDefault = "https://api.exa.ai/search"
	)
	byKey := func() map[string]*adminv1.ConfigItem {
		return configByKey(listConfigItems(t, svc))
	}
	if item := byKey()[exaKey]; item == nil || item.GetValue() != declaredDefault {
		t.Fatalf("EXA base URL before write = %+v, want default %q", item, declaredDefault)
	}
	resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{Key: exaKey, Value: fakeOrigin}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetConfig %s: resp=%+v err=%v", exaKey, resp.Msg, err)
	}
	item := byKey()[exaKey]
	if item == nil || item.GetValue() != fakeOrigin {
		t.Fatalf("EXA base URL after write = %+v, want %q", item, fakeOrigin)
	}
	if item.GetFallback() != declaredDefault {
		t.Fatalf("EXA base URL fallback = %q, want declared default %q", item.GetFallback(), declaredDefault)
	}
	resp, err = svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{Key: exaKey, Clear: true}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetConfig clear %s: resp=%+v err=%v", exaKey, resp.Msg, err)
	}
	if item = byKey()[exaKey]; item == nil || item.GetValue() != declaredDefault {
		t.Fatalf("EXA base URL after clear = %+v, want declared default %q", item, declaredDefault)
	}
	for _, key := range []string{"WEB_TOOLS_KIMI_API_KEY", "WEB_TOOLS_AUTOM_API_KEY"} {
		if _, ok := byKey()[key]; ok {
			t.Fatalf("%s must not appear in ListConfig", key)
		}
		resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{Key: key, Value: "synthetic-test-value"}))
		if err != nil {
			t.Fatalf("SetConfig %s: %v", key, err)
		}
		if resp.Msg.GetOk() {
			t.Fatalf("SetConfig %s must be refused for an undeclared key", key)
		}
		if _, ok := byKey()[key]; ok {
			t.Fatalf("%s must stay absent from ListConfig after the refused write", key)
		}
	}
}
