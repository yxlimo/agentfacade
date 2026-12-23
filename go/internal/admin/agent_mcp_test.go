package admin

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

type fakeSecretLister struct {
	rows []store.SecretRow
	err  error
}

func (f fakeSecretLister) ListSecrets(context.Context, string) ([]store.SecretRow, error) {
	return f.rows, f.err
}

func TestAgentMCPServerAdminToolsValidationAndMasking(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()

	// Literal sensitive header values must be refused before admin Add runs.
	_, err := svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
		ID: "literal", Label: "Literal", URL: "https://literal.example/mcp", AuthMode: "api_key",
		Headers: []AgentHeaderView{{Name: "Authorization", Value: "Bearer sk-literal-secret"}}, // privacy:allow — 编造的样例
	})
	if err == nil {
		t.Fatal("AgentAddMcpServer accepted literal Authorization credential")
	}
	if code := mcpBuddyCode(t, err); code == "" {
		t.Fatalf("literal header rejection missing machine code: %v", err)
	}
	if _, found, gerr := st.GetMcpServer(ctx, "literal"); gerr != nil || found {
		t.Fatalf("rejected server was persisted: found=%v err=%v", found, gerr)
	}
	// A literal credential smuggled next to the placeholder must be refused too:
	// the masked list view only knows to redact the exact reference templates
	for _, smuggled := range []string{
		"Bearer {api-key} sk-literal-secret", // privacy:allow — 编造的样例
		"{api-key} sk-literal-secret",        // privacy:allow — 编造的样例
		"Bearer sk-literal-secret {api-key}", // privacy:allow — 编造的样例
	} {
		if _, err := svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
			ID: "smuggled", Label: "Smuggled", URL: "https://smuggled.example/mcp", AuthMode: "api_key",
			Headers: []AgentHeaderView{{Name: "Authorization", Value: smuggled}},
		}); err == nil {
			t.Fatalf("AgentAddMcpServer accepted smuggled literal %q", smuggled)
		}
	}

	// Placeholder references are allowed and round-trip unmasked.
	view, err := svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
		ID: "managed", Label: "Managed", URL: "https://managed.example/mcp", AuthMode: "api_key",
		Headers: []AgentHeaderView{
			{Name: "Authorization", Value: "Bearer {api-key}"},
			{Name: "X-Custom", Value: "public-value"},
		},
		PluginIDs: []string{"mcp-oauth", "mcp-oauth", " "},
	})
	if err != nil {
		t.Fatalf("AgentAddMcpServer placeholder: %v", err)
	}
	if len(view.Headers) != 2 || view.Headers[0].Value != "Bearer {api-key}" || view.Headers[1].Value != "public-value" {
		t.Fatalf("AgentAddMcpServer view headers = %+v", view.Headers)
	}

	// Admin accepts literal header templates; AgentListMcpServers must mask them.
	if _, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "raw", Label: "Raw", Url: "https://raw.example/mcp", AuthMode: "api_key",
		Headers: []*adminv1.HeaderTemplate{
			{Name: "Authorization", Value: "Bearer sk-raw-secret"},
			{Name: "X-Api-Key", Value: "sk-key-secret"},
			// A stored row can still carry a literal next to the placeholder
			// (written before this rule existed); it must be masked like any
			// other literal credential
			{Name: "X-Signature-Key", Value: "Bearer {api-key} sk-smuggled-secret"}, // privacy:allow — 编造的样例
			{Name: "X-Custom", Value: "visible"},
		},
	})); err != nil {
		t.Fatalf("AddMcpServer raw: %v", err)
	}
	list, err := svc.AgentListMcpServers(ctx)
	if err != nil {
		t.Fatalf("AgentListMcpServers: %v", err)
	}
	var raw *AgentMCPServerView
	for i := range list {
		if list[i].ID == "raw" {
			raw = &list[i]
		}
	}
	if raw == nil {
		t.Fatalf("raw server missing from list: %+v", list)
	}
	var authValue, apiKeyValue, smuggledValue, customValue string
	for _, h := range raw.Headers {
		switch h.Name {
		case "Authorization":
			authValue = h.Value
		case "X-Api-Key":
			apiKeyValue = h.Value
		case "X-Signature-Key":
			smuggledValue = h.Value
		case "X-Custom":
			customValue = h.Value
		}
	}
	if authValue != "[redacted]" || apiKeyValue != "[redacted]" || smuggledValue != "[redacted]" {
		t.Fatalf("sensitive headers not masked: auth=%q apiKey=%q smuggled=%q", authValue, apiKeyValue, smuggledValue)
	}
	if customValue != "visible" {
		t.Fatalf("non-sensitive header masked: %q", customValue)
	}
	encoded, _ := json.Marshal(list)
	if strings.Contains(string(encoded), "sk-raw-secret") || strings.Contains(string(encoded), "sk-key-secret") ||
		strings.Contains(string(encoded), "sk-smuggled-secret") {
		t.Fatalf("literal credential leaked through AgentListMcpServers: %s", encoded)
	}
	if len(raw.HeaderNames) != 4 {
		t.Fatalf("HeaderNames = %v", raw.HeaderNames)
	}

	// Update fills omitted fields from the stored row and preserves bindings.
	updated, err := svc.AgentUpdateMcpServer(ctx, "managed", AgentMCPServerSpec{Label: "Managed v2"})
	if err != nil {
		t.Fatalf("AgentUpdateMcpServer omitted fields: %v", err)
	}
	if updated.Label != "Managed v2" || updated.URL != "https://managed.example/mcp" || updated.AuthMode != "api_key" {
		t.Fatalf("agent update lost stored fields: %+v", updated)
	}
	stored, found, err := st.GetMcpServer(ctx, "managed")
	if err != nil || !found {
		t.Fatalf("managed row missing after update: found=%v err=%v", found, err)
	}
	if stored.URL != "https://managed.example/mcp" || len(stored.PluginIDs) != 1 || stored.PluginIDs[0] != "mcp-oauth" {
		t.Fatalf("update changed preserved fields: %+v", stored)
	}
	if len(stored.Headers) == 0 || !strings.Contains(stored.Headers, "{api-key}") {
		t.Fatalf("update dropped headers: %s", stored.Headers)
	}

	// Header/plugin binding changes are unsupported and must not be silently dropped.
	if _, err := svc.AgentUpdateMcpServer(ctx, "managed", AgentMCPServerSpec{
		Label: "Managed v3", Headers: []AgentHeaderView{{Name: "X-Custom", Value: "new"}},
	}); err == nil {
		t.Fatal("AgentUpdateMcpServer silently ignored headers")
	}
	if _, err := svc.AgentUpdateMcpServer(ctx, "managed", AgentMCPServerSpec{
		Label: "Managed v3", PluginIDs: []string{"web-tools"},
	}); err == nil {
		t.Fatal("AgentUpdateMcpServer silently ignored pluginIds")
	}
	// Literal sensitive headers on add are rejected even when admin-level rules allow them.
	if _, err := svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
		ID: "literal2", Label: "L2", URL: "https://l2.example/mcp", AuthMode: "oauth",
		Headers: []AgentHeaderView{{Name: "X-Auth-Token", Value: "plain-token"}},
	}); err == nil {
		t.Fatal("AgentAddMcpServer accepted literal token header")
	}

	// Delete reuses admin NotFound behavior and removes the row.
	if err := svc.AgentDeleteMcpServer(ctx, "missing"); err == nil || mcpBuddyCode(t, err) != "MCP_SERVER_NOT_FOUND" {
		t.Fatalf("AgentDeleteMcpServer missing err = %v", err)
	}
	if err := svc.AgentDeleteMcpServer(ctx, "managed"); err != nil {
		t.Fatalf("AgentDeleteMcpServer: %v", err)
	}
	if _, found, err := st.GetMcpServer(ctx, "managed"); err != nil || found {
		t.Fatalf("managed survived agent delete: found=%v err=%v", found, err)
	}
}

func TestAgentModelInfoUnknownAndSeeded(t *testing.T) {
	svc, _ := seedModelsURLService(t)
	ctx := context.Background()
	exists, supports, err := svc.AgentModelInfo(ctx, "definitely-not-a-model")
	if err != nil {
		t.Fatalf("AgentModelInfo unknown: %v", err)
	}
	if exists || supports {
		t.Fatalf("unknown model reported exists=%v supports=%v", exists, supports)
	}
}

func TestAgentCredentialValuesAndScrubber(t *testing.T) {
	lister := fakeSecretLister{rows: []store.SecretRow{
		{Data: `{"apiKey":"sk-secret-1234","extra":"short"}`},
		{Data: `{"value":"sk-secret-1234","other":"abcdef"}`},
		{Data: `not-json`},
	}}
	values := AgentCredentialValues(context.Background(), lister, []string{"gw-key-9999", "", "gw-key-9999"})
	want := []string{"gw-key-9999", "sk-secret-1234", "short", "abcdef"}
	if len(values) != len(want) {
		t.Fatalf("values = %v, want %v", values, want)
	}
	seen := map[string]bool{}
	for _, v := range values {
		seen[v] = true
	}
	for _, w := range want {
		if !seen[w] {
			t.Fatalf("values = %v, missing %q", values, w)
		}
	}
	if errLister := (fakeSecretLister{err: errors.New("boom")}); len(AgentCredentialValues(context.Background(), errLister, []string{"gw"})) != 1 {
		t.Fatal("secret lister error should still yield gateway keys")
	}
	scrubbed := AgentScrubCredentialText("leak sk-secret-1234 and gw-key-9999", want)
	if strings.Contains(scrubbed, "sk-secret-1234") || strings.Contains(scrubbed, "gw-key-9999") {
		t.Fatalf("scrubbed text leaked credentials: %q", scrubbed)
	}
}

// TestAgentMCPOAuthClientProfileStates pins nil=keep, empty=reset-to-default, value=set
func TestAgentMCPOAuthClientProfileStates(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	opencode := " opencode "
	view, err := svc.AgentAddMcpServer(ctx, AgentMCPServerSpec{
		ID: "figma", Label: "Figma", URL: "https://figma.example/mcp", AuthMode: "oauth",
		OAuthClientProfile: &opencode,
	})
	if err != nil {
		t.Fatalf("AgentAddMcpServer: %v", err)
	}
	if view.OAuthClientProfile != "opencode" {
		t.Fatalf("added view oauthClientProfile = %q, want trimmed opencode", view.OAuthClientProfile)
	}
	// omitted (nil) keeps the stored name
	view, err = svc.AgentUpdateMcpServer(ctx, "figma", AgentMCPServerSpec{Label: "Figma 2"})
	if err != nil || view.OAuthClientProfile != "opencode" {
		t.Fatalf("omitted update = %+v err=%v, want name kept", view, err)
	}
	// explicit empty resets it to the persisted default
	empty := ""
	view, err = svc.AgentUpdateMcpServer(ctx, "figma", AgentMCPServerSpec{OAuthClientProfile: &empty})
	if err != nil || view.OAuthClientProfile != "default" {
		t.Fatalf("clearing update = %+v err=%v, want the default profile", view, err)
	}
	// explicit value sets it again and the list view shows it
	other := "claude-code"
	if view, err = svc.AgentUpdateMcpServer(ctx, "figma", AgentMCPServerSpec{OAuthClientProfile: &other}); err != nil || view.OAuthClientProfile != "claude-code" {
		t.Fatalf("setting update = %+v err=%v", view, err)
	}
	stored, found, err := st.GetMcpServer(ctx, "figma")
	if err != nil || !found || stored.OAuthClientProfile != "claude-code" {
		t.Fatalf("stored row = %+v found=%v err=%v", stored, found, err)
	}
}
