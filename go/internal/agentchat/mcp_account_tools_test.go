package agentchat

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMCPAccountToolsExposeLoginFlowWithoutSecrets(t *testing.T) {
	admin := &fakeAdmin{
		accounts: map[string][]MCPAccountView{
			"scys-mcp": {{ID: "acct-1", Platform: "scys-mcp", Alias: "main", Enabled: true, CredentialKind: "session", CredentialStatus: "missing"}},
		},
	}
	svc := &Service{Admin: admin}
	reg := newRegistry()
	svc.registerMCPAccountTools(reg, "https://panel.example")
	names := map[string]bool{}
	for _, tool := range reg.list() {
		names[tool.Name] = true
	}
	for _, want := range []string{"mcp_list_accounts", "mcp_add_account", "mcp_begin_login", "mcp_get_login_status", "mcp_cancel_login"} {
		if !names[want] {
			t.Fatalf("registry missing %s: %v", want, names)
		}
	}

	call := func(name, args string) (string, bool) {
		tool, ok := reg.byName[name]
		if !ok {
			t.Fatalf("tool %s missing", name)
		}
		return tool.execute(context.Background(), json.RawMessage(args))
	}

	accountsJSON, isErr := call("mcp_list_accounts", `{"serverId":"scys-mcp"}`)
	if isErr || !strings.Contains(accountsJSON, `"credentialStatus":"missing"`) {
		t.Fatalf("list accounts = %q err=%v", accountsJSON, isErr)
	}

	addedJSON, isErr := call("mcp_add_account", `{"serverId":"scys-mcp","alias":"work"}`)
	if isErr || !strings.Contains(addedJSON, `"alias":"work"`) {
		t.Fatalf("add account = %q err=%v", addedJSON, isErr)
	}

	loginJSON, isErr := call("mcp_begin_login", `{"serverId":"scys-mcp","accountId":"acct-1"}`)
	if isErr || !strings.Contains(loginJSON, `"authorizationUrl":"https://auth.example/authorize?state=s"`) {
		t.Fatalf("begin login = %q err=%v", loginJSON, isErr)
	}
	if admin.beginOrigin != "https://panel.example" {
		t.Fatalf("begin origin = %q, want panel origin", admin.beginOrigin)
	}
	if admin.loginCalls != 1 {
		t.Fatalf("begin login calls = %d, want 1", admin.loginCalls)
	}

	statusJSON, isErr := call("mcp_get_login_status", `{"loginId":"login-1"}`)
	if isErr || !strings.Contains(statusJSON, `"status":"pending"`) {
		t.Fatalf("login status = %q err=%v", statusJSON, isErr)
	}

	cancelJSON, isErr := call("mcp_cancel_login", `{"loginId":"login-1"}`)
	if isErr || !strings.Contains(cancelJSON, `"ok":true`) {
		t.Fatalf("cancel login = %q err=%v", cancelJSON, isErr)
	}
	if len(admin.cancelledLogins) != 1 || admin.cancelledLogins[0] != "login-1" {
		t.Fatalf("cancelled = %v", admin.cancelledLogins)
	}
}
func TestBuildRegistryPassesOriginToMCPLoginTools(t *testing.T) {
	admin := &fakeAdmin{}
	svc := &Service{Admin: admin}
	req := httptest.NewRequest("POST", "/admin/chat/stream", nil)
	req.Header.Set("Origin", "https://panel.example")
	reg, _, err := svc.buildRegistry(context.Background(), req, nil, func(s string) string { return s })
	if err != nil {
		t.Fatalf("buildRegistry: %v", err)
	}
	tool, ok := reg.byName["mcp_begin_login"]
	if !ok {
		t.Fatal("mcp_begin_login missing from buildRegistry")
	}
	if _, isErr := tool.execute(context.Background(), json.RawMessage(`{"serverId":"scys-mcp","accountId":"acct-1"}`)); isErr {
		t.Fatal("mcp_begin_login returned an error")
	}
	if admin.beginOrigin != "https://panel.example" {
		t.Fatalf("begin origin = %q, want panel origin", admin.beginOrigin)
	}
}

func TestBuildRegistryDerivesOriginFromForwardedHost(t *testing.T) {
	admin := &fakeAdmin{}
	svc := &Service{Admin: admin}
	req := httptest.NewRequest("POST", "/admin/chat/stream", nil)
	req.Host = "panel.example:6450"
	req.Header.Set("X-Forwarded-Proto", "https, http")
	req.Header.Set("X-Forwarded-Host", "panel.example")
	reg, _, err := svc.buildRegistry(context.Background(), req, nil, func(s string) string { return s })
	if err != nil {
		t.Fatalf("buildRegistry: %v", err)
	}
	tool, ok := reg.byName["mcp_begin_login"]
	if !ok {
		t.Fatal("mcp_begin_login missing from buildRegistry")
	}
	if _, isErr := tool.execute(context.Background(), json.RawMessage(`{"serverId":"scys-mcp","accountId":"acct-1"}`)); isErr {
		t.Fatal("mcp_begin_login returned an error")
	}
	if admin.beginOrigin != "https://panel.example" {
		t.Fatalf("begin origin = %q, want forwarded origin", admin.beginOrigin)
	}
}
func TestChatSystemPromptGuidesPanelMCPOAuth(t *testing.T) {
	reg := newRegistry()
	svc := &Service{Admin: &fakeAdmin{}}
	svc.registerMCPAccountTools(reg, "")
	prompt := chatSystemPrompt(reg)
	for _, want := range []string{
		"AgentFacade web panel chat",
		"no shell",
		"never ask the user to run a local CLI",
		"connection name as the server id",
		"stop and report the conflict",
		"mcp_begin_login once",
		"authorizationUrl",
		"next user message",
		"Never fall back to api_key",
		"localhost callback URL they cannot open",
		"handoff endpoint server-side",
		"localhost redirect_uri",
		"warn the user explicitly that the browser may fail to open the callback page",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("system prompt missing %q:\n%s", want, prompt)
		}
	}
}
