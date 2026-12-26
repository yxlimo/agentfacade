package admin

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// platform_split_test.go — MCP/model platform separation at the admin
// face: an MCP server with its own account must never appear in the
// platform list (ListPlatforms/ListUpstreams), and UpdatePlatform must
// locate its row by primary_id alone (deprecated id/new_id ignored),
// so a route rename keeps the same primary key

func seedMcpServerWithAccount(t *testing.T, st *store.Store, id string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	if err := st.InsertMcpServer(ctx, store.McpServerRow{
		ID: id, Label: "MCP " + id, URL: "https://mcp.example/mcp/" + id,
		AuthMode: "api_key", Enabled: true, Headers: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertMcpServer(%s): %v", id, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: "mcp-acct-" + id, Platform: id, Alias: id, Enabled: true,
		Weight: 100, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("UpsertProvider(mcp %s): %v", id, err)
	}
}

func TestListUpstreamsExcludesMcpServers(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "model-plat", "https://example.com/v1", "")
	seedMcpServerWithAccount(t, st, "mcp-plat")

	plats, err := st.ListPlatforms(ctx)
	if err != nil {
		t.Fatalf("ListPlatforms: %v", err)
	}
	for _, p := range plats {
		if p.RouteAddress == "mcp-plat" {
			t.Fatalf("ListPlatforms leaked MCP server: %+v", plats)
		}
	}
	if len(plats) != 1 || plats[0].RouteAddress != "model-plat" || plats[0].ID == 0 {
		t.Fatalf("ListPlatforms = %+v, want only model-plat with a primary key", plats)
	}

	resp, err := svc.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		t.Fatalf("ListUpstreams: %v", err)
	}
	foundModel := false
	for _, up := range resp.Msg.GetUpstreams() {
		if up.GetId() == "mcp-plat" {
			t.Fatalf("ListUpstreams leaked MCP server as a platform: %+v", up)
		}
		if up.GetId() == "model-plat" {
			foundModel = true
			if up.GetPrimaryId() != plats[0].ID {
				t.Fatalf("Upstream.primary_id = %d, want platform PK %d", up.GetPrimaryId(), plats[0].ID)
			}
		}
	}
	if !foundModel {
		t.Fatalf("ListUpstreams missing model-plat: %+v", resp.Msg.GetUpstreams())
	}
}

func TestUpdatePlatformLocatesByPrimaryIDAndRenamesRoute(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "route-old", "https://example.com/v1", "")
	before, found, err := st.GetPlatformFull(ctx, "route-old")
	if err != nil || !found {
		t.Fatalf("seeded platform missing: found=%v err=%v", found, err)
	}

	// Deprecated id/new_id carry wrong values on purpose: locating and
	// renaming must come from primary_id + route_address alone
	staleID := "ignored-garbage-route"
	wrongNew := "should-be-ignored"
	newRoute := "route-new"
	resp, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: before.ID, Id: staleID, NewId: &wrongNew,
		RouteAddress: &newRoute, Label: "Renamed",
	}))
	if err != nil {
		t.Fatalf("UpdatePlatform(by primary_id): %v", err)
	}
	got := resp.Msg.GetPlatform()
	if got.GetPrimaryId() != before.ID {
		t.Fatalf("primary_id changed across rename: got %d want %d", got.GetPrimaryId(), before.ID)
	}
	if got.GetId() != "route-new" {
		t.Fatalf("renamed route = %q, want route-new (deprecated new_id must be ignored)", got.GetId())
	}
	after, found, err := st.GetPlatformByID(ctx, before.ID)
	if err != nil || !found || after.RouteAddress != "route-new" || after.Label != "Renamed" {
		t.Fatalf("row by PK after rename = %+v found=%v err=%v", after, found, err)
	}
	providers, err := st.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].Platform != "route-new" {
		t.Fatalf("provider.platform must cascade to the new route: %+v err=%v", providers, err)
	}

	// Missing primary_id is rejected even when the deprecated id names a row
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		Id: "route-new", Label: "No PK",
	})); err == nil {
		t.Fatalf("UpdatePlatform without primary_id must be rejected")
	}
}

func TestUpdatePlatformRejectsMcpRouteCollision(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	seedPlatformWithKey(t, st, "model-x", "https://example.com/v1", "")
	seedMcpServerWithAccount(t, st, "mcp-x")
	primaryID := primaryIDOf(t, st, "model-x")

	target := "mcp-x"
	if _, err := svc.UpdatePlatform(ctx, connect.NewRequest(&adminv1.UpdatePlatformRequest{
		PrimaryId: primaryID, RouteAddress: &target, Label: "Model X",
	})); err == nil {
		t.Fatalf("renaming a model platform onto an MCP route must be rejected")
	}
	if row, found, err := st.GetPlatformByID(ctx, primaryID); err != nil || !found || row.RouteAddress != "model-x" {
		t.Fatalf("rejected rename must not move the row: row=%+v found=%v err=%v", row, found, err)
	}
}
