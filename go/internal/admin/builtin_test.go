package admin

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

func TestSeedBuiltinWebToolsAndAdminGuards(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools: %v", err)
	}
	// Idempotent across restarts: second seed keeps exactly one builtin row.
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
	if len(servers) != 1 {
		t.Fatalf("builtin seed should create one server, got %+v", servers)
	}
	builtin := servers[0]
	if builtin.ID != DefaultBuiltinMcpServerID || !builtin.Builtin || !builtin.Enabled {
		t.Fatalf("builtin server row = %+v", builtin)
	}
	if len(builtin.PluginIDs) != 1 || builtin.PluginIDs[0] != WebToolsPluginID {
		t.Fatalf("builtin server pluginIds = %v", builtin.PluginIDs)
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

	// Built-in MCP server cannot be deleted; machine code is pinned.
	_, err = svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: DefaultBuiltinMcpServerID}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_BUILTIN_UNDELETABLE" {
		t.Fatalf("DeleteMcpServer builtin err = %v", err)
	}
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != connect.CodeInvalidArgument {
		t.Fatalf("DeleteMcpServer builtin code = %v", err)
	}
	if _, found, gerr := st.GetMcpServer(ctx, DefaultBuiltinMcpServerID); gerr != nil || !found {
		t.Fatalf("builtin server disappeared after rejected delete: found=%v err=%v", found, gerr)
	}

	// AddMcpServer cannot occupy the reserved builtin default id.
	_, err = svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: DefaultBuiltinMcpServerID, Label: "claim", Url: "https://claim.example/mcp", AuthMode: "api_key",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_ALREADY_EXISTS" {
		t.Fatalf("AddMcpServer web err = %v", err)
	}
	if !errors.As(err, &ce) || ce.Code() != connect.CodeAlreadyExists {
		t.Fatalf("AddMcpServer web code = %v", err)
	}

	// Binding web-tools to a user server does not turn it into the builtin row.
	if _, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "user-mcp", Label: "User", Url: "https://user.example/mcp", AuthMode: "api_key",
		PluginIds: []string{WebToolsPluginID},
	})); err != nil {
		t.Fatalf("AddMcpServer user-mcp: %v", err)
	}
	userRow, _, err := st.GetMcpServer(ctx, "user-mcp")
	if err != nil || userRow.Builtin {
		t.Fatalf("user-mcp should not be builtin: row=%+v err=%v", userRow, err)
	}
	userRenamed := "user-renamed"
	_, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		Id: "user-mcp", NewId: &userRenamed, Label: "User", Url: "https://user.example/mcp", AuthMode: "api_key",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_ID_IMMUTABLE" {
		t.Fatalf("non-builtin rename err = %v", err)
	}

	// Builtin rename conflict is refused and leaves the row untouched.
	conflictID := "user-mcp"
	_, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		Id: DefaultBuiltinMcpServerID, NewId: &conflictID, Label: builtin.Label, Url: builtin.URL, AuthMode: builtin.AuthMode,
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_ALREADY_EXISTS" {
		t.Fatalf("builtin rename conflict err = %v", err)
	}
	if got, _, gerr := st.GetMcpServer(ctx, DefaultBuiltinMcpServerID); gerr != nil || got.ID != DefaultBuiltinMcpServerID {
		t.Fatalf("builtin row moved on conflict: row=%+v err=%v", got, gerr)
	}

	// Builtin rename succeeds and keeps the builtin flag.
	webRenamed := "web-renamed"
	renameResp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		Id: DefaultBuiltinMcpServerID, NewId: &webRenamed, Label: builtin.Label, Url: builtin.URL, AuthMode: builtin.AuthMode,
	}))
	if err != nil {
		t.Fatalf("builtin rename: %v", err)
	}
	renamed := renameResp.Msg.GetServer()
	if renamed.GetId() != "web-renamed" || !renamed.GetBuiltin() || renamed.GetEndpoint() != "/mcp/web-renamed" {
		t.Fatalf("renamed builtin = %+v", renamed)
	}
	if _, found, gerr := st.GetMcpServer(ctx, DefaultBuiltinMcpServerID); gerr != nil || found {
		t.Fatalf("old builtin id survived rename: found=%v err=%v", found, gerr)
	}
	// Re-seeding after a rename does not create a second default server.
	if err := SeedBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("SeedBuiltinWebTools after rename: %v", err)
	}
	if _, found, gerr := st.GetMcpServer(ctx, DefaultBuiltinMcpServerID); gerr != nil || found {
		t.Fatalf("reseed created a new default row after rename: found=%v err=%v", found, gerr)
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
	for _, key := range []string{"WEB_TOOLS_KIMI_API_KEY", "WEB_TOOLS_SERPER_API_KEY"} {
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
