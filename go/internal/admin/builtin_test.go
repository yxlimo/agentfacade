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

// TestCleanupLegacyBuiltinWebToolsAndListPlugins pins that the retired
// web-tools pseudo-plugin is removed from old installs and never reappears
// in ListPlugins, while real plugins and MCP servers survive untouched
func TestCleanupLegacyBuiltinWebToolsAndListPlugins(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: WebToolsPluginID, Source: "builtin", State: "active",
		Manifest: `{"id":"web-tools"}`, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert legacy web-tools row: %v", err)
	}
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "real-plugin", Source: "dir:real-plugin", State: "active",
		Manifest: `{"id":"real-plugin"}`, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert real plugin row: %v", err)
	}
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "web", Label: "Web 工具", URL: "http://builtin.local/mcp/web",
		AuthMode: defaultMcpAuthMode, TimeoutMs: defaultMcpTimeoutMs,
		MaxResponseBytes: defaultMcpMaxResponseBytes, Enabled: true, Builtin: true,
		Headers: "[]", PluginIDs: []string{WebToolsPluginID}, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert legacy builtin MCP row: %v", err)
	}
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: "real-mcp", Label: "Real", URL: "https://real.example/mcp",
		AuthMode: defaultMcpAuthMode, TimeoutMs: defaultMcpTimeoutMs,
		MaxResponseBytes: defaultMcpMaxResponseBytes, Enabled: true,
		Headers: "[]", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert real MCP row: %v", err)
	}

	// Idempotent cleanup: no rows seeded, legacy rows deleted
	for i := 0; i < 2; i++ {
		if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
			t.Fatalf("CleanupLegacyBuiltinWebTools #%d: %v", i+1, err)
		}
	}
	if _, found, err := st.GetPluginRow(ctx, WebToolsPluginID); err != nil || found {
		t.Fatalf("legacy web-tools plugin row survived cleanup: found=%v err=%v", found, err)
	}
	if _, found, err := st.GetPluginRow(ctx, "real-plugin"); err != nil || !found {
		t.Fatalf("cleanup removed a real plugin row: found=%v err=%v", found, err)
	}
	if _, found, err := st.GetMcpServer(ctx, "web"); err != nil || found {
		t.Fatalf("legacy builtin MCP row survived cleanup: found=%v err=%v", found, err)
	}
	if _, found, err := st.GetMcpServer(ctx, "real-mcp"); err != nil || !found {
		t.Fatalf("cleanup removed a real MCP server: found=%v err=%v", found, err)
	}

	listPlugins, err := svc.ListPlugins(ctx, connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins: %v", err)
	}
	if len(listPlugins.Msg.GetPlugins()) != 1 || listPlugins.Msg.GetPlugins()[0].GetId() != "real-plugin" {
		t.Fatalf("ListPlugins = %+v, want only real-plugin", listPlugins.Msg.GetPlugins())
	}
	for _, p := range listPlugins.Msg.GetPlugins() {
		if p.GetBuiltin() {
			t.Fatalf("ListPlugins marked a real plugin builtin: %+v", p)
		}
	}

	// Even before startup cleanup, ListPlugins hides a legacy builtin row
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: WebToolsPluginID, Source: "builtin", State: "active",
		Manifest: `{"id":"web-tools"}`, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("reinsert legacy web-tools row: %v", err)
	}
	listPlugins, err = svc.ListPlugins(ctx, connect.NewRequest(&adminv1.ListPluginsRequest{}))
	if err != nil {
		t.Fatalf("ListPlugins before cleanup: %v", err)
	}
	for _, p := range listPlugins.Msg.GetPlugins() {
		if p.GetId() == WebToolsPluginID || p.GetBuiltin() {
			t.Fatalf("ListPlugins leaked the legacy builtin row: %+v", p)
		}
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
	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: addResp.Msg.GetServer().GetPrimaryId(),
		Id:        "web", NewId: &renamed, Label: "Web", Url: "https://user-web.example/mcp", AuthMode: "api_key",
	}))
	if err != nil || resp.Msg.GetServer().GetId() != "web" {
		t.Fatalf("deprecated new_id must be ignored, got %+v err=%v", resp, err)
	}
	if _, err := svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "web"})); err != nil {
		t.Fatalf("DeleteMcpServer real web server: %v", err)
	}
	if _, found, err := st.GetMcpServer(ctx, "web"); err != nil || found {
		t.Fatalf("real web server survived delete: found=%v err=%v", found, err)
	}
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
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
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
		"WEB_TOOLS_FETCH_PROVIDERS", "WEB_TOOLS_SEARXNG_URL",
		"WEB_TOOLS_TAVILY_API_KEY",
	} {
		item := byKey[key]
		if item == nil {
			t.Fatalf("ListConfig missing %s", key)
		}
		if item.GetPluginId() != "" || item.GetGroup() != "gateway" {
			t.Fatalf("%s plugin/group = %q/%q, want empty/gateway", key, item.GetPluginId(), item.GetGroup())
		}
		if strings.TrimSpace(item.GetLabel()) == "" {
			t.Fatalf("%s label is empty", key)
		}
	}
	if byKey["WEB_TOOLS_SEARCH_PROVIDERS"] != nil {
		t.Fatal("WEB_TOOLS_SEARCH_PROVIDERS must not be projected: provider state lives in the web_tool_provider table")
	}
	if got := byKey["WEB_TOOLS_FETCH_PROVIDERS"].GetValue(); got != "" {
		t.Fatalf("fetch providers default = %q, want empty", got)
	}
	if byKey["MCP_WEB_FETCH_ENABLED"] != nil {
		t.Fatal("MCP_WEB_FETCH_ENABLED must not be projected: web tools are not MCP")
	}
	if byKey["WEB_TOOLS_ALLOW_PRIVATE_HOSTS"] != nil {
		t.Fatal("WEB_TOOLS_ALLOW_PRIVATE_HOSTS must not be projected: provider bases carry no private-host gate")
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
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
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
