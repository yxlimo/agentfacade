package admin

import (
	"context"
	"errors"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func addTestMcp(t *testing.T, svc *service, ctx context.Context, id, authMode string) *adminv1.McpServer {
	t.Helper()
	resp, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: id, Label: "Label " + id, Url: "https://" + id + ".example/mcp", AuthMode: authMode,
	}))
	if err != nil {
		t.Fatalf("AddMcpServer(%s): %v", id, err)
	}
	srv := resp.Msg.GetServer()
	if srv.GetPrimaryId() <= 0 {
		t.Fatalf("AddMcpServer(%s) did not return positive primary_id: %+v", id, srv)
	}
	return srv
}

// TestMcpUpdateRequiresPrimaryID pins that update locates rows strictly by
// primary_id: 0 and unknown ids are NotFound+MCP_SERVER_NOT_FOUND, while the
// deprecated id/new_id fields cannot redirect or rename the row.
func TestMcpUpdateRequiresPrimaryID(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	target := addTestMcp(t, svc, ctx, "target", "api_key")

	for _, primaryID := range []int64{0, -1, 999999} {
		_, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
			PrimaryId: primaryID, Id: "target", Label: "v2",
			Url: "https://target.example/mcp", AuthMode: "api_key",
		}))
		if err == nil || mcpBuddyCode(t, err) != codeMcpServerNotFound {
			t.Fatalf("UpdateMcpServer(primary_id=%d) err = %v, want MCP_SERVER_NOT_FOUND", primaryID, err)
		}
		var ce *connect.Error
		if errors.As(err, &ce); ce.Code() != connect.CodeNotFound {
			t.Fatalf("UpdateMcpServer(primary_id=%d) code = %v, want NotFound", primaryID, ce.Code())
		}
	}

	wrongID := "does-not-exist"
	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: target.GetPrimaryId(), Id: wrongID, NewId: &wrongID,
		Label: "target v2", Url: "https://target.example/mcp", AuthMode: "api_key",
	}))
	if err != nil {
		t.Fatalf("UpdateMcpServer with deprecated id/new_id: %v", err)
	}
	got := resp.Msg.GetServer()
	if got.GetId() != "target" || got.GetPrimaryId() != target.GetPrimaryId() || got.GetLabel() != "target v2" {
		t.Fatalf("deprecated fields changed target row: %+v", got)
	}
	if _, found, err := st.GetMcpServer(ctx, wrongID); err != nil || found {
		t.Fatalf("deprecated new_id created a row: found=%v err=%v", found, err)
	}
	list, err := svc.ListMcpServers(ctx, connect.NewRequest(&adminv1.ListMcpServersRequest{}))
	if err != nil || len(list.Msg.GetServers()) != 1 || list.Msg.GetServers()[0].GetPrimaryId() != target.GetPrimaryId() {
		t.Fatalf("ListMcpServers primary_id mismatch: %+v err=%v", list, err)
	}
}

// TestMcpRenameByRouteAddress pins that renaming goes through primary_id and
// keeps that key while cascading account and cache references to the new route.
func TestMcpRenameByRouteAddress(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	target := addTestMcp(t, svc, ctx, "old-route", "api_key")

	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-1", Platform: "old-route", Alias: "work", Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if err := st.SetPlatformPolicy(ctx, "old-route", "fallback"); err != nil {
		t.Fatalf("SetPlatformPolicy: %v", err)
	}
	if err := st.SetCache(ctx, "catalog:old-route", `{}`); err != nil {
		t.Fatalf("SetCache: %v", err)
	}

	next := "new-route"
	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId:    target.GetPrimaryId(),
		Id:           "ignored-legacy-id",
		NewId:        &next,
		RouteAddress: &next,
		Label:        "Renamed",
		Url:          "https://new-route.example/mcp",
		AuthMode:     "api_key",
	}))
	if err != nil {
		t.Fatalf("rename via route_address: %v", err)
	}
	got := resp.Msg.GetServer()
	if got.GetId() != next || got.GetEndpoint() != "/mcp/"+next || got.GetPrimaryId() != target.GetPrimaryId() {
		t.Fatalf("rename response = %+v, want id=%s primary_id=%d", got, next, target.GetPrimaryId())
	}
	if _, found, err := st.GetMcpServer(ctx, "old-route"); err != nil || found {
		t.Fatalf("old route survived rename: found=%v err=%v", found, err)
	}
	byID, found, err := st.GetMcpServerByID(ctx, target.GetPrimaryId())
	if err != nil || !found || byID.ID != next || byID.Label != "Renamed" {
		t.Fatalf("GetMcpServerByID after rename: row=%+v found=%v err=%v", byID, found, err)
	}
	providers, err := st.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != next {
		t.Fatalf("account routing did not follow rename: %+v err=%v", providers, err)
	}
	if policy, err := st.GetPlatformPolicy(ctx, next); err != nil || policy != "fallback" {
		t.Fatalf("policy did not follow rename: %q err=%v", policy, err)
	}
	if _, found, err := st.GetCache(ctx, "catalog:"+next); err != nil || !found {
		t.Fatalf("cache did not follow rename: found=%v err=%v", found, err)
	}

	// Same route_address is a no-op rename, not a conflict.
	same := next
	noop, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: target.GetPrimaryId(), RouteAddress: &same,
		Label: "Renamed Again", Url: "https://new-route.example/mcp", AuthMode: "api_key",
	}))
	if err != nil || noop.Msg.GetServer().GetId() != next || noop.Msg.GetServer().GetLabel() != "Renamed Again" {
		t.Fatalf("same route_address should be treated as no rename: %+v err=%v", noop, err)
	}
}

// TestMcpRenameRejectsInvalidAndConflictingRoutes pins the refusal cases for
// route_address: empty, malformed, reserved self id, and collisions with
// another MCP server, a model platform, or an account id.
func TestMcpRenameRejectsInvalidAndConflictingRoutes(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	target := addTestMcp(t, svc, ctx, "from-route", "api_key")
	addTestMcp(t, svc, ctx, "other-mcp", "api_key")

	if _, err := svc.AddPlatform(ctx, connect.NewRequest(&adminv1.AddPlatformRequest{
		Id: "model-plat", Label: "Model", BaseUrl: "https://plat.example/v1", Kind: "api",
		Bases: map[string]string{"chat": "https://plat.example/v1"}, DefaultProtocol: "chat",
	})); err != nil {
		t.Fatalf("AddPlatform: %v", err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "acct-id", Platform: "model-plat", Alias: "a", Enabled: true, Weight: 10,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}

	cases := []struct {
		route string
		code  string
	}{
		{"", codeMcpServerIDInvalid},
		{"Bad Route", codeMcpServerIDInvalid},
		{reservedMcpServerID, codeMcpServerIDInvalid},
		{"other-mcp", codeMcpServerAlreadyExists},
		{"model-plat", codeMcpServerAlreadyExists},
		{"acct-id", codeMcpServerIDInvalid},
	}
	for _, tc := range cases {
		next := tc.route
		_, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
			PrimaryId: target.GetPrimaryId(), RouteAddress: &next,
			Label: "From", Url: "https://from-route.example/mcp", AuthMode: "api_key",
		}))
		if err == nil || mcpBuddyCode(t, err) != tc.code {
			t.Fatalf("rename to %q err = %v, want %s", tc.route, err, tc.code)
		}
	}
	row, found, err := st.GetMcpServerByID(ctx, target.GetPrimaryId())
	if err != nil || !found || row.ID != "from-route" {
		t.Fatalf("failed renames mutated row: %+v found=%v err=%v", row, found, err)
	}
}

// TestMcpRenameWithAuthModeSwitchUsesOldRouteForCleanup pins that credentials
// belonging to accounts under the old route are retired before the route moves.
func TestMcpRenameWithAuthModeSwitchUsesOldRouteForCleanup(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	target := addTestMcp(t, svc, ctx, "legacy-route", "api_key")
	seedMcpAccount(t, st, ctx, "acct-1", "legacy-route")
	seedAccountCredentialResidue(t, st, ctx, "acct-1")

	next := "oauth-route"
	resp, err := svc.UpdateMcpServer(ctx, connect.NewRequest(&adminv1.UpdateMcpServerRequest{
		PrimaryId: target.GetPrimaryId(), RouteAddress: &next,
		Label: "Switched", Url: "https://oauth-route.example/mcp", AuthMode: "oauth",
	}))
	if err != nil {
		t.Fatalf("rename + auth switch: %v", err)
	}
	if resp.Msg.GetServer().GetAuthMode() != "oauth" || resp.Msg.GetServer().GetId() != next {
		t.Fatalf("rename + auth switch result = %+v", resp.Msg.GetServer())
	}
	assertGone(t, st, ctx, "acct-1", "acct-1")
	providers, err := st.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != next {
		t.Fatalf("account platform = %+v err=%v, want %q", providers, err, next)
	}
}

// TestAgentUpdateMcpServerRenameForwardsPrimaryID pins the chat write path:
// it locates the row by id, forwards primary_id and passes spec.NewID as
// route_address so the rename preserves the primary key.
func TestAgentUpdateMcpServerRenameForwardsPrimaryID(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	target := addTestMcp(t, svc, ctx, "chat-old", "api_key")

	view, err := svc.AgentUpdateMcpServer(ctx, "chat-old", AgentMCPServerSpec{
		Label: "Chat Renamed", NewID: "chat-new",
	})
	if err != nil {
		t.Fatalf("AgentUpdateMcpServer rename: %v", err)
	}
	if view.ID != "chat-new" || view.Label != "Chat Renamed" {
		t.Fatalf("agent rename view = %+v", view)
	}
	row, found, err := st.GetMcpServerByID(ctx, target.GetPrimaryId())
	if err != nil || !found || row.ID != "chat-new" {
		t.Fatalf("agent rename changed primary id or lost row: row=%+v found=%v err=%v", row, found, err)
	}
	if _, found, err := st.GetMcpServer(ctx, "chat-old"); err != nil || found {
		t.Fatalf("old route survived agent rename: found=%v err=%v", found, err)
	}
}
