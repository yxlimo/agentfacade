package admin

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

func seedAgentPlatform(t *testing.T, st *store.Store, id, label, kind, models string) int64 {
	t.Helper()
	now := time.Now().UTC()
	if err := st.InsertPlatform(context.Background(), store.PlatformRow{
		RouteAddress: id, Label: label, Kind: kind, Enabled: true,
		Models: models, Bases: map[string]string{"chat": "https://" + id + ".example/v1"},
		DefaultProtocol: "chat", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("InsertPlatform(%s): %v", id, err)
	}
	row, found, err := st.GetPlatformFull(context.Background(), id)
	if err != nil || !found || row.ID <= 0 {
		t.Fatalf("GetPlatformFull(%s): row=%+v found=%v err=%v", id, row, found, err)
	}
	return row.ID
}

// TestAgentListPlatformsRealCatalogQueryAndLimit pins the platform+catalogue
// query against real platform rows: primaryId/state/models come from
// ListUpstreams, query filters id/label/kind/model ids, and limit stays bounded.
func TestAgentListPlatformsRealCatalogQueryAndLimit(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	p1 := seedAgentPlatform(t, st, "alpha-plat", "Alpha Platform", "api", `["gpt-4o","mini"]`)
	p2 := seedAgentPlatform(t, st, "beta-plat", "Beta Platform", "api", `["claude-sonnet","gpt-4o"]`)
	_ = seedAgentPlatform(t, st, "gamma-plat", "Gamma Platform", "api", `["gemini-pro"]`)

	all, err := svc.AgentListPlatforms(ctx, "", 0)
	if err != nil || len(all) != 3 {
		t.Fatalf("AgentListPlatforms all = %+v err=%v", all, err)
	}
	byID := map[string]AgentPlatformView{}
	for _, p := range all {
		byID[p.ID] = p
	}
	if byID["alpha-plat"].PrimaryID != p1 || byID["beta-plat"].PrimaryID != p2 || byID["alpha-plat"].State == "" {
		t.Fatalf("platform primaryId/state not sourced from store: %+v", all)
	}
	if len(byID["alpha-plat"].Models) != 2 || byID["alpha-plat"].ModelCount != 2 {
		t.Fatalf("model catalogue missing: %+v", byID["alpha-plat"])
	}

	cases := []struct {
		query string
		want  []string
	}{
		{"BETA", []string{"beta-plat"}},
		{"api", []string{"alpha-plat", "beta-plat", "gamma-plat"}},
		{"CLAUDE-SONNET", []string{"beta-plat"}},
		{"gpt-4o", []string{"alpha-plat", "beta-plat"}},
		{"nothing-matches", []string{}},
	}
	for _, tc := range cases {
		got, err := svc.AgentListPlatforms(ctx, tc.query, 100)
		if err != nil {
			t.Fatalf("AgentListPlatforms(%q): %v", tc.query, err)
		}
		ids := make([]string, 0, len(got))
		for _, p := range got {
			ids = append(ids, p.ID)
		}
		if strings.Join(ids, ",") != strings.Join(tc.want, ",") {
			t.Fatalf("query %q = %v, want %v", tc.query, ids, tc.want)
		}
	}
	// A model-id query narrows the returned model list to the matching model.
	byModel, err := svc.AgentListPlatforms(ctx, "claude-sonnet", 10)
	if err != nil || len(byModel) != 1 || len(byModel[0].Models) != 1 || byModel[0].Models[0] != "claude-sonnet" {
		t.Fatalf("model query did not narrow models: %+v err=%v", byModel, err)
	}

	limited, err := svc.AgentListPlatforms(ctx, "", 2)
	if err != nil || len(limited) != 2 {
		t.Fatalf("limit=2 = %+v err=%v", limited, err)
	}
	for i := 0; i < 25; i++ {
		seedAgentPlatform(t, st, fmt.Sprintf("many-%02d", i), "Many", "api", `["m-1","m-2"]`)
	}
	defaulted, err := svc.AgentListPlatforms(ctx, "", 0)
	if err != nil || len(defaulted) != agentQueryLimitDefault {
		t.Fatalf("default limit returned %d platforms, want %d (err=%v)", len(defaulted), agentQueryLimitDefault, err)
	}
	capped, err := svc.AgentListPlatforms(ctx, "", 9999)
	if err != nil {
		t.Fatalf("AgentListPlatforms with capped limit: %v", err)
	}
	if len(capped) != 28 || clampAgentQueryLimit(9999) != agentQueryLimitMax {
		t.Fatalf("limit cap = %d platforms, clamp(9999)=%d", len(capped), clampAgentQueryLimit(9999))
	}
}

// TestAgentListUpstreamErrorsRealGroupsQueryStatusWindowLimit pins that the
// agent error query reuses admin's grouped statistics with query/limit bounds.
func TestAgentListUpstreamErrorsRealGroupsQueryStatusWindowLimit(t *testing.T) {
	st := newUsageTestStore(t)
	svc := NewService(Server{Providers: st})
	ctx := context.Background()
	base := time.Now().Add(-10 * time.Minute)

	seedUpstreamFailure(t, st, base, "up-alpha", "gpt-4o", 429, "rate limited by provider")
	seedUpstreamFailure(t, st, base.Add(time.Second), "up-alpha", "gpt-4o", 429, "rate limited by provider")
	seedUpstreamFailure(t, st, base.Add(2*time.Second), "up-beta", "claude-sonnet", 500, "upstream overloaded")
	seedUpstreamFailure(t, st, base.Add(3*time.Second), "up-gamma", "gemini-pro", 403, "invalid api key")

	all, err := svc.AgentListUpstreamErrors(ctx, "", 0, "1h", 0)
	if err != nil || len(all.Groups) != 3 || all.ByStatus[429] != 2 || all.ByStatus[500] != 1 || all.ByStatus[403] != 1 {
		t.Fatalf("AgentListUpstreamErrors all = %+v err=%v", all, err)
	}
	byMessage := map[string]AgentUpstreamErrorGroupView{}
	for _, g := range all.Groups {
		byMessage[g.Message] = g
	}
	if byMessage["rate limited by provider"].Count != 2 {
		t.Fatalf("grouped count wrong: %+v", all.Groups)
	}

	for query, want := range map[string]string{
		"UP-ALPHA":    "rate limited by provider",
		"CLAUDE":      "upstream overloaded",
		"INVALID API": "invalid api key",
	} {
		got, err := svc.AgentListUpstreamErrors(ctx, query, 20, "1h", 0)
		if err != nil || len(got.Groups) != 1 || got.Groups[0].Message != want {
			t.Fatalf("query %q = %+v err=%v, want message %q", query, got, err, want)
		}
	}
	status429, err := svc.AgentListUpstreamErrors(ctx, "", 20, "1h", 429)
	if err != nil || len(status429.Groups) != 1 || status429.Groups[0].UpstreamStatus != 429 || status429.ByStatus[500] != 1 {
		t.Fatalf("status filter = %+v err=%v", status429, err)
	}
	old, err := svc.AgentListUpstreamErrors(ctx, "", 20, "1h", 0)
	// A 1-hour window includes recent rows; status/window are forwarded verbatim.
	if err != nil || len(old.Groups) != 3 {
		t.Fatalf("window=1h = %+v err=%v", old, err)
	}
	if err := st.SetSecret(ctx, "key:provider:acct-x:key", "key", `{"apiKey":"sk-TESTONLY-error-secret"}`); err != nil { // privacy:allow — synthetic fixture
		t.Fatalf("SetSecret: %v", err)
	}
	seedUpstreamFailure(t, st, base.Add(4*time.Second), "up-delta", "m-delta", 500, "failed with sk-TESTONLY-error-secret") // privacy:allow — synthetic fixture
	scrubbed, err := svc.AgentListUpstreamErrors(ctx, "up-delta", 20, "1h", 0)
	if err != nil || len(scrubbed.Groups) != 1 || strings.Contains(scrubbed.Groups[0].Message, "sk-TESTONLY-error-secret") { // privacy:allow — synthetic fixture
		t.Fatalf("error message leaked credential: %+v err=%v", scrubbed, err)
	}
}

// TestAgentListMcpServersExposesStateEndpointAndPrimaryID pins the MCP list
// fields the self MCP tool advertises, with sensitive header values masked.
func TestAgentListMcpServersExposesStateEndpointAndPrimaryID(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	resp, err := svc.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id: "srv-1", Label: "Srv 1", Url: "https://srv-1.example/mcp", AuthMode: "api_key",
		Headers: []*adminv1.HeaderTemplate{{Name: "Authorization", Value: "Bearer {api-key}"}},
	}))
	if err != nil {
		t.Fatalf("AddMcpServer: %v", err)
	}
	wantID := resp.Msg.GetServer().GetPrimaryId()
	views, err := svc.AgentListMcpServers(ctx)
	if err != nil || len(views) != 1 {
		t.Fatalf("AgentListMcpServers = %+v err=%v", views, err)
	}
	v := views[0]
	if v.PrimaryID != wantID || v.Endpoint != "/mcp/srv-1" || v.State != "NO_CREDENTIAL" {
		t.Fatalf("MCP view missing primaryId/endpoint/state: %+v", v)
	}
	// A literal credential planted directly in the store must never reach the model
	row, found, err := st.GetMcpServer(ctx, "srv-1")
	if err != nil || !found {
		t.Fatalf("GetMcpServer: row=%+v found=%v err=%v", row, found, err)
	}
	row.Headers = `[{"name":"Authorization","value":"Bearer sk-TESTONLY-literal-mcp-key"}]` // privacy:allow — synthetic fixture
	if err := st.UpdateMcpServer(ctx, row); err != nil {
		t.Fatalf("UpdateMcpServer: %v", err)
	}
	views, err = svc.AgentListMcpServers(ctx)
	if err != nil || len(views) != 1 || len(views[0].Headers) != 1 || views[0].Headers[0].Value != "[redacted]" {
		t.Fatalf("sensitive header not masked: %+v err=%v", views, err)
	}
}
