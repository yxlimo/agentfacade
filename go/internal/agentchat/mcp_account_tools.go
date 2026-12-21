package agentchat

import (
	"context"
	"encoding/json"
	"strings"
)

const mcpAccountListSchema = `{
  "type":"object",
  "properties":{
    "serverId":{"type":"string","description":"MCP server id"}
  },
  "required":["serverId"]
}`

const mcpAddAccountSchema = `{
  "type":"object",
  "properties":{
    "serverId":{"type":"string","description":"MCP server id"},
    "alias":{"type":"string","description":"Optional account alias shown in the panel"}
  },
  "required":["serverId"]
}`

const mcpBeginLoginSchema = `{
  "type":"object",
  "properties":{
    "serverId":{"type":"string","description":"MCP server id"},
    "accountId":{"type":"string","description":"Account id to sign in"}
  },
  "required":["serverId","accountId"]
}`

const mcpLoginIDOnlySchema = `{
  "type":"object",
  "properties":{
    "loginId":{"type":"string","description":"Login window id returned by mcp_begin_login"}
  },
  "required":["loginId"]
}`

// registerMCPAccountTools adds the MCP account and OAuth login tools. The
// panel origin is captured from the chat request so the OAuth plugin can
// derive its callback URI without the model ever handling it.
func (s *Service) registerMCPAccountTools(reg *Registry, origin string) {
	if s.Admin == nil {
		return
	}
	reg.add(Tool{
		Name:        "mcp_list_accounts",
		Description: "List accounts under one MCP server with credential kind/status and expiry; no credential values are returned.",
		Schema:      json.RawMessage(mcpAccountListSchema),
		Kind:        "mcp-login",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			serverID := strings.TrimSpace(argsString(obj, "serverId"))
			if serverID == "" {
				return "mcp_list_accounts requires serverId", true
			}
			accounts, err := s.Admin.ListMcpAccounts(ctx, serverID)
			if err != nil {
				return err.Error(), true
			}
			if accounts == nil {
				accounts = []MCPAccountView{}
			}
			encoded, _ := json.Marshal(accounts)
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "mcp_add_account",
		Description: "Create an account row under an MCP server. For OAuth servers the account starts signed out; sign in with mcp_begin_login.",
		Schema:      json.RawMessage(mcpAddAccountSchema),
		Kind:        "mcp-login",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			serverID := strings.TrimSpace(argsString(obj, "serverId"))
			if serverID == "" {
				return "mcp_add_account requires serverId", true
			}
			view, err := s.Admin.AddMcpAccount(ctx, serverID, argsString(obj, "alias"))
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(view)
			return string(encoded), false
		},
	})
	reg.add(Tool{
		Name:        "mcp_begin_login",
		Description: "Start one OAuth login window for an MCP account and return its authorizationUrl. Give that URL to the user to open in a browser; do not call again while a login is pending or already signed in.",
		Schema:      json.RawMessage(mcpBeginLoginSchema),
		Kind:        "mcp-login",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			serverID := strings.TrimSpace(argsString(obj, "serverId"))
			accountID := strings.TrimSpace(argsString(obj, "accountId"))
			if serverID == "" || accountID == "" {
				return "mcp_begin_login requires serverId and accountId", true
			}
			view, err := s.Admin.BeginLogin(ctx, serverID, accountID, origin)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(view)
			return string(encoded), !view.OK
		},
	})
	reg.add(Tool{
		Name:        "mcp_get_login_status",
		Description: "Check one MCP login window and advance its OAuth polling once. Call when the user says authorization is done; do not spam it in a loop.",
		Schema:      json.RawMessage(mcpLoginIDOnlySchema),
		Kind:        "mcp-login",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			loginID := strings.TrimSpace(argsString(obj, "loginId"))
			if loginID == "" {
				return "mcp_get_login_status requires loginId", true
			}
			view, err := s.Admin.GetLoginStatus(ctx, loginID)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(view)
			return string(encoded), !view.OK
		},
	})
	reg.add(Tool{
		Name:        "mcp_cancel_login",
		Description: "Cancel a pending MCP login window.",
		Schema:      json.RawMessage(mcpLoginIDOnlySchema),
		Kind:        "mcp-login",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			obj, err := argsObject(args)
			if err != nil {
				return err.Error(), true
			}
			loginID := strings.TrimSpace(argsString(obj, "loginId"))
			if loginID == "" {
				return "mcp_cancel_login requires loginId", true
			}
			ok, message, err := s.Admin.CancelLogin(ctx, loginID)
			if err != nil {
				return err.Error(), true
			}
			encoded, _ := json.Marshal(map[string]any{"ok": ok, "message": message})
			return string(encoded), !ok
		},
	})
}
