package testharness_test

// plugin_config_e2e_test.go — real-binary e2e for host config.get / store /
// benefits wiring, driven by synthetic plugins written to temp dirs (no real
// vendor plugin directories):
//   - a forward plugin reads its upstream base via host.config.get and its
//     session via host.store, self-fetches the local fake upstream, emits
//     Anthropic-shaped usage (cache cells counted) and lands usage_event;
//   - a benefits plugin reads its base via host.config.get, fetches the fake
//     check-in upstream and its outcome shows on /health benefits.lastOutcome.
//
// 每条都 spawn 真 gateway binary、走真 HTTP、独立 t.TempDir 作数据目录。

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

const (
	pluginCfgSynthToken = "sk-synth-session-not-real-0123456789" // privacy:allow — 编造的样例
)

// writeSynthPlugin writes a minimal JS plugin to <root>/<id>/index.js so a
// plugin host scanning root loads it with manifest id <id>.
func writeSynthPlugin(t *testing.T, root, id, src string) {
	t.Helper()
	pdir := filepath.Join(root, id)
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatalf("mkdir synth plugin %s: %v", id, err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "index.js"), []byte(src), 0o644); err != nil {
		t.Fatalf("write synth plugin %s: %v", id, err)
	}
}

// pluginCfgSeedSession writes a plugin session both to the secrets table (routing
// availability reads session:provider:<acct>) and to the account-scoped cache
// slot the plugin host.store reads (host.store.secrets.get("session:provider:<acct>")
// maps to cache row "<acct>:session:provider:<acct>").
func pluginCfgSeedSession(t *testing.T, ctx context.Context, st *store.Store, accountID, sessionJSON string) {
	t.Helper()
	id := "session:provider:" + accountID
	if err := st.SetSecret(ctx, id, "session", sessionJSON); err != nil {
		t.Fatalf("seed session secret %s: %v", id, err)
	}
	if err := st.SetCache(ctx, accountID+":"+id, sessionJSON); err != nil {
		t.Fatalf("seed plugin session cache %s: %v", accountID+":"+id, err)
	}
}

func pluginCfgSeedActivePlugin(t *testing.T, ctx context.Context, st *store.Store, id, kind string) {
	t.Helper()
	manifest := fmt.Sprintf(`{"id":%q,"kind":%q,"configFields":[{"key":"SYNTH_API_BASE","label":"API Base","type":"string"}]}`, id, kind)
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: id, Source: "dir:" + id, State: "active",
		Manifest: manifest, UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed plugin %s active: %v", id, err)
	}
}

func pluginCfgUsageEvent(t *testing.T, dataDir string) store.UsageEventRow {
	t.Helper()
	var out store.UsageEventRow
	found := false
	usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
		evs := usagePinListEvents(t, st)
		if len(evs) != 1 {
			t.Fatalf("usage_event rows = %d, want 1", len(evs))
		}
		out = evs[0]
		found = true
	})
	if !found {
		t.Fatal("usage_event read did not run")
	}
	return out
}

const pluginCfgForwardJS = `export const manifest = { id: "synthcfg", api: "^1", kind: "anthropic", label: "Synth Cfg", login: "key", configFields: [{ key: "SYNTH_API_BASE", label: "API Base", type: "string" }] };
export async function handle(ctx, call) {
  const base = await host.config.get("SYNTH_API_BASE");
  if (!base) throw new Error("missing SYNTH_API_BASE");
  const accountId = String(ctx?.account?.id ?? "");
  const session = await host.store.secrets.get("session:provider:" + accountId);
  const token = session?.token ?? session?.accessToken ?? "";
  const res = await fetch(base + "/synth/forward", {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": "Bearer " + token },
    body: JSON.stringify({ model: call?.modelId ?? "", messages: call?.body?.messages ?? [] }),
  });
  if (res.status !== 200) {
    return Response.json({ type: "error", error: { type: "api_error", message: "upstream failed" } }, { status: res.status });
  }
  return Response.json({
    id: "msg_synth",
    type: "message",
    role: "assistant",
    model: call?.modelId ?? "",
    content: [{ type: "text", text: "cfg-ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
  }, { status: 200 });
}
`

// TestE2EPluginConfigForwardCachedUsage: env SYNTH_API_BASE reaches the
// synthetic plugin forward via host.config.get; host.store carries the
// session token to the fake upstream; Anthropic-shaped usage lands as
// prompt_tokens=17 (10+5+2) / completion=5 / ok=1.
func TestE2EPluginConfigForwardCachedUsage(t *testing.T) {
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    `{"ok":true}`,
		}
	})
	root := t.TempDir()
	writeSynthPlugin(t, root, "synthcfg", pluginCfgForwardJS)
	dataDir := t.TempDir()
	session := fmt.Sprintf(
		`{"token":%q,"expiresAtMs":%d,"userId":"uid-synth-fake","generation":1}`,
		pluginCfgSynthToken, time.Now().Add(time.Hour).UnixMilli())
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{{
		id: "synthcfg", label: "Synth Cfg", kind: "anthropic", baseURL: up.URL(),
		models: `{"items":["m"]}`,
	}}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "synthcfg", "anthropic")
		pluginCfgSeedSession(t, ctx, st, "synthcfg-acct", session)
		if err := st.SetConfigValue(ctx, "SYNTH_API_BASE", up.URL()); err != nil {
			t.Fatalf("seed SYNTH_API_BASE config: %v", err)
		}
	})
	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR": root,
	})
	defer gw.Stop()

	status, _, body := doJSON(t, http.MethodPost, gw.Base+"/v1/chat/completions", map[string]any{
		"model":    "m",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("POST chat via synth plugin = %d (%s), want 200\n--- child log ---\n%s", status, body, gw.Log())
	}
	if !strings.Contains(string(body), "cfg-ok") {
		t.Fatalf("reply = %s, want plugin-emitted text cfg-ok", body)
	}
	reqs := up.Requests()
	if len(reqs) != 1 {
		t.Fatalf("fake upstream got %d requests, want 1 (ConfigGet must route the plugin here)", len(reqs))
	}
	if reqs[0].Path != "/synth/forward" {
		t.Fatalf("upstream path = %q, want /synth/forward", reqs[0].Path)
	}
	if got := e2eHeader(reqs[0].Headers, "Authorization"); got != "Bearer "+pluginCfgSynthToken {
		t.Fatalf("upstream Authorization = %q, want session bearer token", got)
	}
	if !strings.Contains(reqs[0].Body, `"model":"m"`) {
		t.Fatalf("upstream body = %s, want model m", reqs[0].Body)
	}
	ev := pluginCfgUsageEvent(t, dataDir)
	if ev.PromptTokens != 17 || ev.CompletionTokens != 5 || !ev.Ok {
		t.Fatalf("usage_event = %+v, want prompt_tokens=17 completion=5 ok=true", ev)
	}
	if ev.Client != "API 开放平台" {
		t.Fatalf("usage_event client = %q, want Anthropic 兼容", ev.Client)
	}
}

const pluginCfgBenefitsJS = `export const manifest = { id: "synthben", api: "^1", kind: "openai", label: "Synth Benefits", configFields: [{ key: "SYNTH_BENEFITS_BASE", label: "Benefits Base", type: "string" }] };
export async function benefits(accountRef) {
  const upstream = String(accountRef?.accountId ?? "");
  const base = await host.config.get("SYNTH_BENEFITS_BASE");
  if (!base) return { upstream, ok: false, credits: 0, report: ["missing SYNTH_BENEFITS_BASE"] };
  const res = await host.http.fetch(base + "/benefits/claim", { method: "POST" });
  if (res.status !== 200) return { upstream, ok: false, credits: 0, report: ["upstream " + res.status] };
  const body = JSON.parse(res.body);
  const credits = Number(body.credits ?? 0);
  return { upstream, ok: true, signedIn: true, credits, report: ["签到 +" + credits + " 点"] };
}
`

// TestE2EBenefitsSuccessViaFakeUpstream: the synthetic benefits hook runs
// against a local fake (SYNTH_BENEFITS_BASE), claims today's check-in and
// reports success on /health benefits.lastOutcome with a non-empty ISO
// lastRunAt.
