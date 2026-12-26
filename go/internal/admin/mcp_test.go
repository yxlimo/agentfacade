package admin

import (
	"context"
	"errors"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func mcpBuddyCode(t *testing.T, err error) string {
	t.Helper()
	var ce *connect.Error
	if !errors.As(err, &ce) {
		t.Fatalf("want connect error, got %T: %v", err, err)
	}
	return ce.Meta().Get(buddyErrorHeader)
}

func mcpPrimaryID(t *testing.T, st *store.Store, ctx context.Context, id string) int64 {
	t.Helper()
	row, found, err := st.GetMcpServer(ctx, id)
	if err != nil || !found || row.PrimaryID <= 0 {
		t.Fatalf("GetMcpServer(%s): row=%+v found=%v err=%v", id, row, found, err)
	}
	return row.PrimaryID
}

func TestMcpServerAdminLifecycleHeadersAndValidation(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	enabled := false
	addResp, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "github", Label: "GitHub", Url: "https://mcp.example.com/mcp",
		AuthMode: "oauth", OauthClientProfile: " opencode ", Enabled: &enabled,
		Headers: []*adminv1.HeaderTemplate{
			{Name: "X-API-Key", Value: "{api-key}"},
		},
		PluginIds: []string{" mcp-oauth ", "mcp-oauth", "web-tools", ""},
	}))
	if err != nil {
		t.Fatalf("AddMcpServer: %v", err)
	}
	server := addResp.Msg.GetServer()
	if server.GetId() != "github" || server.GetEndpoint() != "/mcp/github" {
		t.Fatalf("added server id/endpoint = %q/%q", server.GetId(), server.GetEndpoint())
	}
	if server.GetAuthMode() != "oauth" || server.GetEnabled() {
		t.Fatalf("auth/enabled = %q/%v", server.GetAuthMode(), server.GetEnabled())
	}
	if server.GetOauthClientProfile() != "opencode" {
		t.Fatalf("oauth_client_profile = %q, want trimmed opencode", server.GetOauthClientProfile())
	}
	if len(server.GetHeaders()) != 1 || server.GetHeaders()[0].GetValue() != "{api-key}" {
		t.Fatalf("headers not persisted: %+v", server.GetHeaders())
	}
	if got := server.GetPluginIds(); len(got) != 2 || got[0] != "mcp-oauth" || got[1] != "web-tools" {
		t.Fatalf("pluginIds = %v", got)
	}
	defaulted, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "defaulted", Label: "Defaulted", Url: "https://def.example.com/mcp", AuthMode: "api_key",
	}))
	if err != nil {
		t.Fatalf("AddMcpServer defaulted: %v", err)
	}
	def := defaulted.Msg.GetServer()
	if def.GetTimeoutMs() != 30000 || def.GetMaxResponseBytes() != 10485760 || !def.GetEnabled() {
		t.Fatalf("default limits/enabled = %d/%d/%v", def.GetTimeoutMs(), def.GetMaxResponseBytes(), def.GetEnabled())
	}
	if def.GetOauthClientProfile() != "default" {
		t.Fatalf("defaulted oauth_client_profile = %q, want the persisted default profile", def.GetOauthClientProfile())
	}
	if h := def.GetHeaders(); len(h) != 1 || h[0].GetName() != "Authorization" || h[0].GetValue() != "Bearer {api-key}" {
		t.Fatalf("default api_key header = %+v", h)
	}

	// MCP rows must stay out of ListUpstreams (model platform list).
	upResp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	for _, up := range upResp.Msg.GetUpstreams() {
		if up.GetId() == "github" {
			t.Fatalf("MCP server leaked into ListUpstreams: %+v", up)
		}
	}

	// Duplicate id maps to AlreadyExists + machine code.
	_, err = svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "github", Label: "Dup", Url: "https://dup.example.com/mcp", AuthMode: "api_key",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_ALREADY_EXISTS" {
		t.Fatalf("duplicate AddMcpServer err = %v", err)
	}
	var ce *connect.Error
	if errors.As(err, &ce); ce.Code() != connect.CodeAlreadyExists {
		t.Fatalf("duplicate code = %v, want AlreadyExists", ce.Code())
	}

	// Invalid inputs are InvalidArgument with their machine codes.
	for _, req := range []*adminv1.AddMcpServerRequest{
		{Id: "Bad ID", Label: "x", Url: "https://x.example/mcp", AuthMode: "api_key"},
		{Id: "empty-label", Label: " ", Url: "https://x.example/mcp", AuthMode: "api_key"},
		{Id: "bad-url", Label: "x", Url: "not-a-url", AuthMode: "api_key"},
		{Id: "bad-auth", Label: "x", Url: "https://x.example/mcp", AuthMode: "bogus"},
		{Id: "bad-headers", Label: "x", Url: "https://x.example/mcp", AuthMode: "api_key",
			Headers: []*adminv1.HeaderTemplate{{Name: "bad name", Value: "v"}}},
	} {
		_, err := svc.AddMcpServer(ctx, connect.NewRequest(req))
		if err == nil {
			t.Fatalf("AddMcpServer(%s) accepted invalid request", req.GetId())
		}
		if errors.As(err, &ce); ce.Code() != connect.CodeInvalidArgument {
			t.Fatalf("invalid code for %s = %v", req.GetId(), ce.Code())
		}
		if mcpBuddyCode(t, err) == "" {
			t.Fatalf("invalid response for %s missing buddy-error header", req.GetId())
		}
	}

	// An unknown profile is InvalidArgument with its own machine code, on add and on update alike
	_, err = svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "bad-profile", Label: "x", Url: "https://x.example/mcp", AuthMode: "oauth", OauthClientProfile: "bogus",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID" {
		t.Fatalf("add with bogus oauth_client_profile err = %v", err)
	}
	if errors.As(err, &ce); ce.Code() != connect.CodeInvalidArgument {
		t.Fatalf("bogus profile code = %v, want InvalidArgument", ce.Code())
	}
	bogusProfile := "bogus"
	_, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "github"),
		Id:        "github", Label: "GitHub", Url: "https://mcp.example.com/mcp", AuthMode: "oauth",
		OauthClientProfile: &bogusProfile, TimeoutMs: 5000, MaxResponseBytes: 2048,
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID" {
		t.Fatalf("update with bogus oauth_client_profile err = %v", err)
	}
	if errors.As(err, &ce); ce.Code() != connect.CodeInvalidArgument {
		t.Fatalf("bogus profile update code = %v, want InvalidArgument", ce.Code())
	}

	// Update preserves bindings and only changes present enabled flag.
	figmaClient := "claude-code"
	updResp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "github"),
		Id:        "github", Label: "GitHub v2", Url: "https://mcp2.example.com/mcp",
		AuthMode: "api_key", OauthClientProfile: &figmaClient, TimeoutMs: 5000, MaxResponseBytes: 2048,
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer: %v", err)
	}
	updated := updResp.Msg.GetServer()
	if updated.GetLabel() != "GitHub v2" || updated.GetUrl() != "https://mcp2.example.com/mcp" ||
		updated.GetAuthMode() != "api_key" || updated.GetTimeoutMs() != 5000 ||
		updated.GetMaxResponseBytes() != 2048 {
		t.Fatalf("update fields wrong: %+v", updated)
	}
	if updated.GetOauthClientProfile() != "claude-code" {
		t.Fatalf("update oauth_client_profile = %q, want claude-code", updated.GetOauthClientProfile())
	}
	if updated.GetEnabled() {
		t.Fatal("omitted enabled must preserve the stored false value")
	}
	if len(updated.GetHeaders()) != 1 || len(updated.GetPluginIds()) != 2 {
		t.Fatalf("update dropped headers/pluginIds: %+v", updated)
	}
	flag := true
	updResp, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "github"),
		Id:        "github", Label: "GitHub v3", Url: "https://mcp2.example.com/mcp",
		AuthMode: "api_key", TimeoutMs: 5000, MaxResponseBytes: 2048, Enabled: &flag,
	}))
	if err != nil || !updResp.Msg.GetServer().GetEnabled() {
		t.Fatalf("explicit enabled=true not applied: %+v err=%v", updResp, err)
	}
	updResp, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "github"),
		Id:        "github", Label: "GitHub v4", Url: "https://mcp2.example.com/mcp", AuthMode: "api_key",
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer omitted limits: %v", err)
	}
	kept := updResp.Msg.GetServer()
	if kept.GetTimeoutMs() != 5000 || kept.GetMaxResponseBytes() != 2048 || !kept.GetEnabled() {
		t.Fatalf("omitted limits/enabled changed stored values: %+v", kept)
	}
	if kept.GetOauthClientProfile() != "claude-code" {
		t.Fatalf("omitted oauth_client_profile must preserve the stored profile, got %q", kept.GetOauthClientProfile())
	}
	emptyName := ""
	updResp, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: mcpPrimaryID(t, st, ctx, "github"),
		Id:        "github", Label: "GitHub v5", Url: "https://mcp2.example.com/mcp", AuthMode: "api_key",
		OauthClientProfile: &emptyName, TimeoutMs: 5000, MaxResponseBytes: 2048,
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer explicit empty oauth_client_profile: %v", err)
	}
	if got := updResp.Msg.GetServer().GetOauthClientProfile(); got != "default" {
		t.Fatalf("explicit empty oauth_client_profile must reset to the default profile, got %q", got)
	}

	// Missing id paths are NotFound with machine code.
	_, err = svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: 999999, Id: "missing", Label: "x", Url: "https://x.example/mcp", AuthMode: "api_key",
	}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_NOT_FOUND" {
		t.Fatalf("update missing err = %v", err)
	}
	_, err = svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "missing"}))
	if err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_NOT_FOUND" {
		t.Fatalf("delete missing err = %v", err)
	}

	// Delete removes the row.
	if _, err := svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "github"})); err != nil {
		t.Fatalf("DeleteMcpServer: %v", err)
	}
	if _, found, err := st.GetMcpServer(ctx, "github"); err != nil || found {
		t.Fatalf("server survived delete: found=%v err=%v", found, err)
	}
}

func TestMcpServerAccountAndKeyCleanup(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	if _, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "github", Label: "GitHub", Url: "https://mcp.example.com/mcp", AuthMode: "api_key",
	})); err != nil {
		t.Fatalf("AddMcpServer: %v", err)
	}
	accResp, err := svc.AddAccount(ctx, connect.NewRequest(&adminv1.AddAccountRequest{
		Platform: "github", Alias: "work",
	}))
	if err != nil {
		t.Fatalf("AddAccount on MCP platform: %v", err)
	}
	accountID := accResp.Msg.GetId()
	keyResp, err := svc.SetProviderKeys(ctx, connect.NewRequest(&adminv1.SetProviderKeysRequest{
		UpstreamId: accountID, Keys: []string{"sk-test-not-real-mcp-key"}, // privacy:allow — synthetic test value
	}))
	if err != nil {
		t.Fatalf("SetProviderKeys on MCP account: %v", err)
	}
	if keyResp.Msg.GetCount() != 1 {
		t.Fatalf("SetProviderKeys count = %d, want 1", keyResp.Msg.GetCount())
	}
	if _, found, err := st.GetProvider(ctx, accountID); err != nil || !found {
		t.Fatalf("account row missing before delete: found=%v err=%v", found, err)
	}
	secrets, err := st.ListSecrets(ctx, "key:provider:"+accountID)
	if err != nil || len(secrets) == 0 {
		t.Fatalf("key secret missing before delete: %+v err=%v", secrets, err)
	}

	if _, err := svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "github"})); err != nil {
		t.Fatalf("DeleteMcpServer: %v", err)
	}
	if _, found, err := st.GetProvider(ctx, accountID); err != nil || found {
		t.Fatalf("account survived MCP delete: found=%v err=%v", found, err)
	}
	secrets, err = st.ListSecrets(ctx, "key:provider:"+accountID)
	if err != nil || len(secrets) != 0 {
		t.Fatalf("credentials survived MCP delete: %+v err=%v", secrets, err)
	}
	// Other model rows are unaffected by the MCP deletion.
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: "model-keep", Label: "M", BaseURL: "https://m.example/v1", Models: "[]",
		Kind: "openai", Headers: "[]", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("InsertPlatform: %v", err)
	}
	if _, err := svc.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: "model-keep"})); err == nil {
		t.Fatal("DeleteMcpServer must reject non-MCP platform")
	}
	if _, found, err := st.GetPlatformFull(ctx, "model-keep"); err != nil || !found {
		t.Fatalf("model platform was touched: found=%v err=%v", found, err)
	}
}
