package admin

import (
	"context"
	"errors"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

// TestMcpServerReservedIDRejected pins that the built-in self MCP id cannot
// be registered through either the panel RPC or the agent tool face, and
// that the rejection stays in the existing invalid-argument error family
// rather than persisting a row that would shadow /mcp/agentfacade.
func TestMcpServerReservedIDRejected(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	_, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "agentfacade", Label: "AgentFacade", Url: "https://self.example/mcp", AuthMode: "api_key",
	}))
	if err == nil {
		t.Fatal("AddMcpServer accepted the reserved agentfacade id")
	}
	var ce *connect.Error
	if errors.As(err, &ce) && ce.Code() != connect.CodeInvalidArgument {
		t.Fatalf("reserved id code = %v, want InvalidArgument (%v)", ce.Code(), err)
	}
	if code := mcpBuddyCode(t, err); code != codeMcpServerIDInvalid {
		t.Fatalf("machine code = %q, want %s", code, codeMcpServerIDInvalid)
	}
	if _, found, gerr := st.GetMcpServer(ctx, "agentfacade"); gerr != nil || found {
		t.Fatalf("reserved row persisted: found=%v err=%v", found, gerr)
	}

	_, err = svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
		ID: "agentfacade", Label: "AgentFacade", URL: "https://self.example/mcp", AuthMode: "api_key",
	})
	if err == nil {
		t.Fatal("AgentAddMcpServer accepted the reserved agentfacade id")
	}
	if _, found, gerr := st.GetMcpServer(ctx, "agentfacade"); gerr != nil || found {
		t.Fatalf("agent-face reserved row persisted: found=%v err=%v", found, gerr)
	}

	// A normal id still registers, proving the rejection is id-specific.
	if _, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "regular", Label: "Regular", Url: "https://regular.example/mcp", AuthMode: "api_key",
	})); err != nil {
		t.Fatalf("AddMcpServer regular id: %v", err)
	}
}
