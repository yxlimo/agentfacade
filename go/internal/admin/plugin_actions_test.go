package admin

// plugin_actions_test.go — InvokePluginAction host-side contract: the
// validation chain (plugin exists/active/ACTIONS/declared, account exists
// and belongs to a platform using the plugin), verbatim JSON return,
// scrubbed plugin errors, and the rememberPassword begin wire.

import (
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

const synthActionsBody = `
export const actions = {
  async echo(ctx, input) {
    return { ok: true, echo: input, accountId: ctx.account?.id ?? "", platform: ctx.platform?.platformId ?? "", kind: ctx.platform?.kind ?? "", baseUrl: ctx.platform?.baseUrl ?? "" };
  },
  async boom(ctx, input) {
    throw new Error("cookie=synth-secret-1234 blew up");
  },
};
`

func synthActionsSpec() synthPluginSpec {
	return synthPluginSpec{
		ID: "synth-actions", Kind: "synthactions", Label: "Synth Actions",
		Actions: []pluginrt.ActionManifest{
			{ID: "echo", Label: "Echo"},
			{ID: "boom", Label: "Boom"},
		},
		Body: synthActionsBody,
	}
}

// seedActionAccount inserts a platform (with the given plugin_ids) and one
// enabled account row under it.
func seedActionAccount(t *testing.T, st *store.Store, ctx context.Context, platformID, accountID string, pluginIDs []string) {
	t.Helper()
	now := time.Now()
	if err := st.InsertPlatform(ctx, store.PlatformRow{
		RouteAddress: platformID, Label: platformID, BaseURL: "https://" + platformID + ".example",
		Kind: "synthactions", Models: "[]", PluginIDs: pluginIDs,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("insert platform %s: %v", platformID, err)
	}
	if err := st.UpsertProvider(ctx, store.ProviderRow{
		ID: accountID, Platform: platformID, Kind: "synthactions", Enabled: true, Weight: 1,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("upsert provider %s: %v", accountID, err)
	}
}

func newActionsTestService(t *testing.T) (*service, *store.Store, context.Context, *pluginrt.Host) {
	t.Helper()
	st, ctx := openHealthTestStore(t)
	host := newSynthHost(t, []synthPluginSpec{synthActionsSpec()}, pluginrt.HostOptions{
		Store: newLoginFlowMemStore(),
	})
	svc := NewService(Server{Providers: st, Plugins: host})
	return svc, st, ctx, host
}

func TestInvokePluginActionHappyPath(t *testing.T) {
	svc, st, ctx, _ := newActionsTestService(t)
	seedActionAccount(t, st, ctx, "plat-a", "acct-a", []string{"synth-actions"})

	resp, err := svc.InvokePluginAction(ctx, connect.NewRequest(&adminv1.InvokePluginActionRequest{
		PluginId: "synth-actions", AccountId: "acct-a", Action: "echo",
		InputJson: `{"hello":"world","n":2}`,
	}))
	if err != nil {
		t.Fatalf("InvokePluginAction: %v", err)
	}
	out := resp.Msg.GetOutputJson()
	if !strings.Contains(out, `"hello":"world"`) || !strings.Contains(out, `"accountId":"acct-a"`) || !strings.Contains(out, `"baseUrl":"https://plat-a.example"`) {
		t.Fatalf("output_json = %s, want echoed input bound to acct-a", out)
	}
}

func TestInvokePluginActionAccountlessAndEmptyInput(t *testing.T) {
	svc, _, ctx, _ := newActionsTestService(t)

	resp, err := svc.InvokePluginAction(ctx, connect.NewRequest(&adminv1.InvokePluginActionRequest{
		PluginId: "synth-actions", Action: "echo", InputJson: ``,
	}))
	if err != nil {
		t.Fatalf("accountless InvokePluginAction with empty input: %v", err)
	}
	out := resp.Msg.GetOutputJson()
	if !strings.Contains(out, `"accountId":""`) || !strings.Contains(out, `"platform":""`) ||
		!strings.Contains(out, `"baseUrl":""`) || !strings.Contains(out, `"echo":{}`) {
		t.Fatalf("output_json = %s, want empty account context and {} input", out)
	}
}

func TestInvokePluginActionAccountOwnershipRefuses(t *testing.T) {
	svc, st, ctx, _ := newActionsTestService(t)
	// Same plugin and action as the happy path; only the platform's
	// plugin_ids lacks the plugin, so the call must be refused before the
	// plugin ever runs.
	seedActionAccount(t, st, ctx, "plat-b", "acct-b", []string{"someone-else"})

	_, err := svc.InvokePluginAction(ctx, connect.NewRequest(&adminv1.InvokePluginActionRequest{
		PluginId: "synth-actions", AccountId: "acct-b", Action: "echo",
		InputJson: `{}`,
	}))
	if err == nil {
		t.Fatal("account under a platform not using the plugin must be refused")
	}
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("code = %v, want FailedPrecondition (err=%v)", connect.CodeOf(err), err)
	}
}

func TestInvokePluginActionValidation(t *testing.T) {
	svc, st, ctx, _ := newActionsTestService(t)
	seedActionAccount(t, st, ctx, "plat-a", "acct-a", []string{"synth-actions"})

	cases := []struct {
		name string
		req  *adminv1.InvokePluginActionRequest
		code connect.Code
	}{
		{"missing plugin id", &adminv1.InvokePluginActionRequest{AccountId: "acct-a", Action: "echo", InputJson: `{}`}, connect.CodeInvalidArgument},
		{"missing action", &adminv1.InvokePluginActionRequest{PluginId: "synth-actions", AccountId: "acct-a", InputJson: `{}`}, connect.CodeInvalidArgument},
		{"input not json", &adminv1.InvokePluginActionRequest{PluginId: "synth-actions", AccountId: "acct-a", Action: "echo", InputJson: `nope`}, connect.CodeInvalidArgument},
		{"input array", &adminv1.InvokePluginActionRequest{PluginId: "synth-actions", AccountId: "acct-a", Action: "echo", InputJson: `[1,2]`}, connect.CodeInvalidArgument},
		{"unknown plugin", &adminv1.InvokePluginActionRequest{PluginId: "no-such-plugin", AccountId: "acct-a", Action: "echo", InputJson: `{}`}, connect.CodeNotFound},
		{"undeclared action", &adminv1.InvokePluginActionRequest{PluginId: "synth-actions", AccountId: "acct-a", Action: "nope", InputJson: `{}`}, connect.CodeInvalidArgument},
		{"unknown account", &adminv1.InvokePluginActionRequest{PluginId: "synth-actions", AccountId: "acct-ghost", Action: "echo", InputJson: `{}`}, connect.CodeNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.InvokePluginAction(ctx, connect.NewRequest(tc.req))
			if err == nil {
				t.Fatalf("want error %v, got success", tc.code)
			}
			if got := connect.CodeOf(err); got != tc.code {
				t.Fatalf("code = %v, want %v (err=%v)", got, tc.code, err)
			}
		})
	}
}

func TestInvokePluginActionScrubsPluginError(t *testing.T) {
	svc, st, ctx, _ := newActionsTestService(t)
	seedActionAccount(t, st, ctx, "plat-a", "acct-a", []string{"synth-actions"})

	_, err := svc.InvokePluginAction(ctx, connect.NewRequest(&adminv1.InvokePluginActionRequest{
		PluginId: "synth-actions", AccountId: "acct-a", Action: "boom",
		InputJson: `{"captchaVerifyParam":"synth-captcha-param"}`,
	}))
	if err == nil {
		t.Fatal("plugin error must surface as an error, not a silent refusal")
	}
	msg := err.Error()
	if strings.Contains(msg, "synth-secret-1234") {
		t.Fatalf("error leaked credential shape: %q", msg)
	}
	if !strings.Contains(msg, "[redacted]") {
		t.Fatalf("error = %q, want scrubbed marker", msg)
	}
}

func TestInvokePluginActionPluginOffRefuses(t *testing.T) {
	svc, st, ctx, host := newActionsTestService(t)
	seedActionAccount(t, st, ctx, "plat-a", "acct-a", []string{"synth-actions"})
	if err := host.SetPluginEnabled(ctx, "synth-actions", false); err != nil {
		t.Fatalf("disable plugin: %v", err)
	}

	_, err := svc.InvokePluginAction(ctx, connect.NewRequest(&adminv1.InvokePluginActionRequest{
		PluginId: "synth-actions", AccountId: "acct-a", Action: "echo",
		InputJson: `{}`,
	}))
	if err == nil {
		t.Fatal("off plugin must refuse action invocation")
	}
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("code = %v, want FailedPrecondition (err=%v)", connect.CodeOf(err), err)
	}
}

func TestPluginProjectionCarriesActionsAndCapability(t *testing.T) {
	svc, _, ctx, _ := newActionsTestService(t)
	p := svc.pluginToProto(ctx, store.PluginRow{ID: "synth-actions", State: "active"}, nil)
	if len(p.GetActions()) != 2 || p.GetActions()[0].GetId() != "echo" || p.GetActions()[1].GetId() != "boom" {
		t.Fatalf("actions = %+v, want echo/boom declarations", p.GetActions())
	}
	found := false
	for _, c := range p.GetCapabilities() {
		if c == adminv1.PluginCapability_PLUGIN_CAPABILITY_ACTIONS {
			found = true
		}
	}
	if !found {
		t.Fatalf("capabilities = %v, want ACTIONS", p.GetCapabilities())
	}
}

const synthNoRememberBody = `
export const loginFlow = {
  method: "password",
  async begin(ctx) {
    return { method: "password", message: "请输入账号密码", rememberPassword: false, state: {} };
  },
  async submit(ctx, input) { return { session: {} }; },
  async commit(ctx, input) {
    const id = "session:provider:" + ctx.account.id;
    await host.store.secrets.set(id, input.session, "session");
    return id;
  },
};
`

func TestBeginLoginRememberPasswordWire(t *testing.T) {
	st, ctx := openHealthTestStore(t)
	seedLoginTestAccount(t, st, ctx, "nr-acct", "synth-noremember", "synthnoremember", "")
	host := newSynthHost(t, []synthPluginSpec{
		{ID: "synth-noremember", Kind: "synthnoremember", Label: "Synth NoRemember", Login: "password", Body: synthNoRememberBody},
		synthPasswordLoginSpec(),
	}, pluginrt.HostOptions{Store: newLoginFlowMemStore()})
	svc := NewService(Server{Providers: st, Plugins: host})

	begin, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-noremember", AccountId: "nr-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin: %v", err)
	}
	if !begin.Msg.GetOk() || begin.Msg.GetSession() == nil {
		t.Fatalf("BeginLogin = ok:%v msg:%q, want ok session", begin.Msg.GetOk(), begin.Msg.GetMessage())
	}
	// The plugin id is not sensenova: the flag must come from the wire,
	// not from a vendor-name check host-side.
	if !begin.Msg.GetSession().GetPasswordRememberDisabled() {
		t.Fatal("rememberPassword:false on the wire must map to password_remember_disabled")
	}

	// Absent on the wire keeps the historic default (remember allowed).
	seedLoginTestAccount(t, st, ctx, "pw-acct", "synth-password", "synthpassword", "")
	begin2, err := svc.BeginLogin(ctx, connect.NewRequest(&adminv1.BeginLoginRequest{
		UpstreamId: "synth-password", AccountId: "pw-acct",
	}))
	if err != nil {
		t.Fatalf("BeginLogin default: %v", err)
	}
	if begin2.Msg.GetSession() == nil || begin2.Msg.GetSession().GetPasswordRememberDisabled() {
		t.Fatalf("absent rememberPassword must default to remembering, got %+v", begin2.Msg.GetSession())
	}
}
