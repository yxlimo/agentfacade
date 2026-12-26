package pluginrt

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/store"
)

const hostStoreProbePlugin = `
export const manifest = { id: "storeprobe", api: "^1", platforms: [{ kind: "storeprobe", login: "key", allowedHosts: [] }] };
export async function run(ctx) {
  const out = {};
  out.oldGetType = typeof host.store.get;
  out.oldSetType = typeof host.store.set;
  // account namespace: a secret-shaped key stays in plugin_store only
  await host.store.account.set("session:provider:acct-1", { tok: "a" });
  out.accountSession = await host.store.account.get("session:provider:acct-1");
  out.secretsFormAccountKey = await host.store.secrets.get("session:provider:acct-1");
  // secrets namespace: nothing lands in plugin_store
  await host.store.secrets.set("session:provider:act", { tok: "s" }, "session");
  await host.store.secrets.set("plain-default-kind", { v: 9 });
  out.secretRead = await host.store.secrets.get("session:provider:acct-1");
  out.accountFormSecretKey = await host.store.account.get("session:provider:act");
  // plugin namespace + updater read-modify-write
  out.pluginSetMissing = await host.store.plugin.get("members");
  const made = await host.store.plugin.set("members", (cur) => [...(cur ?? []), "m1"]);
  out.updaterMade = made;
  const appended = await host.store.plugin.set("members", (cur) => [...cur, "m2"]);
  out.updaterAppended = appended;
  out.members = await host.store.plugin.get("members");
  out.accountMembers = await host.store.account.get("members");
  // async updater must reject and roll back
  try {
    await host.store.plugin.set("members", async (cur) => [...cur, "bad"]);
    out.asyncUpdater = "no-error";
  } catch (e) {
    out.asyncUpdater = String(e);
  }
  out.membersAfterAsync = await host.store.plugin.get("members");
  // throwing updater must reject and roll back
  try {
    await host.store.plugin.set("members", () => { throw new Error("updater-boom"); });
    out.throwUpdater = "no-error";
  } catch (e) {
    out.throwUpdater = String(e);
  }
  out.membersAfterThrow = await host.store.plugin.get("members");
  // list + delete in the plugin namespace
  await host.store.plugin.set("pre/a", 1);
  await host.store.plugin.set("pre/b", 2);
  out.listed = await host.store.plugin.list("pre/");
  out.deleted = await host.store.plugin.delete("pre/a");
  out.deletedAgain = await host.store.plugin.delete("pre/a");
  out.listedAfter = await host.store.plugin.list("pre/");
  out.secretDeleted = await host.store.secrets.delete("session:provider:act");
  out.secretAfterDelete = await host.store.secrets.get("session:provider:act");
  // account namespace list + delete
  await host.store.account.set("pre/a", 1);
  await host.store.account.set("pre/b", 2);
  out.accountListed = await host.store.account.list("pre/");
  out.accountDeleted = await host.store.account.delete("pre/a");
  out.accountDeletedAgain = await host.store.account.delete("pre/a");
  out.accountListedAfter = await host.store.account.list("pre/");
  // a custom thenable updater must reject like a native Promise
  try {
    await host.store.plugin.set("members", () => ({ then() {} }));
    out.thenableUpdater = "no-error";
  } catch (e) {
    out.thenableUpdater = String(e);
  }
  out.membersAfterThenable = await host.store.plugin.get("members");
  // a throwing then getter must reject, not pass as plain data
  try {
    await host.store.plugin.set("members", () => {
      const evil = {};
      Object.defineProperty(evil, "then", { get() { throw new Error("getter-boom"); } });
      return evil;
    });
    out.getterUpdater = "no-error";
  } catch (e) {
    out.getterUpdater = String(e);
  }
  // a forged Promise constructor without a callable then is plain data
  out.fakeCtor = await host.store.plugin.set("fake-ctor", () => ({ constructor: { name: "Promise" }, value: 7 }));
  out.fakeCtorRead = await host.store.plugin.get("fake-ctor");
  // a non-callable then is plain data too
  out.thenData = await host.store.plugin.set("then-data", () => ({ then: 1, v: 2 }));
  return out;
}
export async function read(ctx) {
  return {
    accountSession: await host.store.account.get("session:provider:acct-1"),
    members: await host.store.plugin.get("members"),
  };
}
`

func TestHostStoreNamespacesAndUpdater(t *testing.T) {
	st := &memProbeStore{}
	h := buildOAuthHost(t, hostStoreProbePlugin, HostOptions{Store: st})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	raw, err := h.CallHook(context.Background(), "storeprobe", "acct-1", "run", map[string]any{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("result not object: %v (%s)", err, raw)
	}
	if out["oldGetType"] != "undefined" || out["oldSetType"] != "undefined" {
		t.Fatalf("legacy host.store.get/set still present: get=%v set=%v", out["oldGetType"], out["oldSetType"])
	}
	assertEq := func(name string, got, want any) {
		t.Helper()
		gj, _ := json.Marshal(got)
		wj, _ := json.Marshal(want)
		if string(gj) != string(wj) {
			t.Fatalf("%s = %s, want %s (full out=%s)", name, gj, wj, raw)
		}
	}
	assertEq("accountSession", out["accountSession"], map[string]any{"tok": "a"})
	assertEq("secretsFormAccountKey", out["secretsFormAccountKey"], nil)
	assertEq("secretRead", out["secretRead"], nil)
	assertEq("accountFormSecretKey", out["accountFormSecretKey"], nil)
	assertEq("pluginSetMissing", out["pluginSetMissing"], nil)
	assertEq("updaterMade", out["updaterMade"], []any{"m1"})
	assertEq("updaterAppended", out["updaterAppended"], []any{"m1", "m2"})
	assertEq("members", out["members"], []any{"m1", "m2"})
	assertEq("accountMembers", out["accountMembers"], nil)
	if s, _ := out["asyncUpdater"].(string); !strings.Contains(s, "synchronous") {
		t.Fatalf("async updater error = %v, want synchronous rejection", out["asyncUpdater"])
	}
	assertEq("membersAfterAsync", out["membersAfterAsync"], []any{"m1", "m2"})
	if s, _ := out["throwUpdater"].(string); !strings.Contains(s, "updater-boom") {
		t.Fatalf("throwing updater error = %v, want updater-boom", out["throwUpdater"])
	}
	assertEq("membersAfterThrow", out["membersAfterThrow"], []any{"m1", "m2"})
	assertEq("listed", out["listed"], []any{"pre/a", "pre/b"})
	assertEq("deleted", out["deleted"], true)
	assertEq("deletedAgain", out["deletedAgain"], false)
	assertEq("listedAfter", out["listedAfter"], []any{"pre/b"})
	assertEq("secretDeleted", out["secretDeleted"], true)
	assertEq("secretAfterDelete", out["secretAfterDelete"], nil)

	assertEq("accountListed", out["accountListed"], []any{"pre/a", "pre/b"})
	assertEq("accountDeleted", out["accountDeleted"], true)
	assertEq("accountDeletedAgain", out["accountDeletedAgain"], false)
	assertEq("accountListedAfter", out["accountListedAfter"], []any{"pre/b"})
	if s, _ := out["thenableUpdater"].(string); !strings.Contains(s, "synchronous") {
		t.Fatalf("thenable updater error = %v, want synchronous rejection", out["thenableUpdater"])
	}
	assertEq("membersAfterThenable", out["membersAfterThenable"], []any{"m1", "m2"})
	if s, _ := out["getterUpdater"].(string); !strings.Contains(s, "synchronous") {
		t.Fatalf("throwing-getter updater error = %v, want synchronous rejection", out["getterUpdater"])
	}
	assertEq("fakeCtor", out["fakeCtor"], map[string]any{"constructor": map[string]any{"name": "Promise"}, "value": float64(7)})
	assertEq("fakeCtorRead", out["fakeCtorRead"], map[string]any{"constructor": map[string]any{"name": "Promise"}, "value": float64(7)})
	assertEq("thenData", out["thenData"], map[string]any{"then": float64(1), "v": float64(2)})
	// Go-side: secrets landed only in the secrets map with the passed
	// kind (and the default kind when none was passed)
	func() {
		st.mu.Lock()
		defer st.mu.Unlock()
		if _, ok := st.secrets["session:provider:act"]; ok {
			t.Fatal("deleted secret still in secrets map")
		}
		if _, ok := st.secrets["plain-default-kind"]; !ok {
			t.Fatal("secrets.set with default kind did not land in secrets map")
		}
		if kind := st.secretKinds["plain-default-kind"]; kind != "secret" {
			t.Fatalf("default secret kind = %q, want secret", kind)
		}
		for nsKey := range st.data {
			if strings.Contains(nsKey, "session:provider:act") || strings.Contains(nsKey, "plain-default-kind") {
				t.Fatalf("secrets write leaked into plugin_store namespace: %q", nsKey)
			}
		}
	}()

	// A different account cannot read acct-1 account rows, but the
	// plugin-level rows are visible without any account binding
	raw2, err := h.CallHook(context.Background(), "storeprobe", "acct-2", "read", map[string]any{})
	if err != nil {
		t.Fatalf("read acct-2: %v", err)
	}
	var out2 map[string]any
	if err := json.Unmarshal(raw2, &out2); err != nil {
		t.Fatal(err)
	}
	if out2["accountSession"] != nil {
		t.Fatalf("cross-account leak: %v", out2["accountSession"])
	}
	gj, _ := json.Marshal(out2["members"])
	if string(gj) != `["m1","m2"]` {
		t.Fatalf("plugin-level read without own account = %s, want [\"m1\",\"m2\"]", gj)
	}
}

// TestHostStoreCrossPluginIsolation pins that two plugins writing the same
// plugin-level key under the same account cannot see each other's rows:
// the plugin id is part of every plugin_store row's scope
func TestHostStoreCrossPluginIsolation(t *testing.T) {
	st := &memProbeStore{}
	template := `
export const manifest = { id: "__ID__", api: "^1", platforms: [{ kind: "__ID__", login: "key", allowedHosts: [] }] };
export async function run(ctx) {
  await host.store.plugin.set("k", "__VAL__");
  await host.store.account.set("k", "__VAL__");
  return {
    plugin: await host.store.plugin.get("k"),
    account: await host.store.account.get("k"),
  };
}
`
	run := func(id, val string) map[string]any {
		t.Helper()
		src := strings.NewReplacer("__ID__", id, "__VAL__", val).Replace(template)
		h := buildOAuthHost(t, src, HostOptions{Store: st})
		if err := h.Scan(context.Background()); err != nil {
			t.Fatalf("scan %s: %v", id, err)
		}
		raw, err := h.CallHook(context.Background(), id, "acct-1", "run", map[string]any{})
		if err != nil {
			t.Fatalf("run %s: %v", id, err)
		}
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("run %s result not object: %v (%s)", id, err, raw)
		}
		return out
	}
	one := run("plug-one", "one")
	if one["plugin"] != "one" || one["account"] != "one" {
		t.Fatalf("plug-one readback = %v, want its own values", one)
	}
	two := run("plug-two", "two")
	if two["plugin"] != "two" || two["account"] != "two" {
		t.Fatalf("plug-two readback = %v, want its own values (cross-plugin leak)", two)
	}
	// Re-running plug-one must still see "one", never plug-two's write
	again := run("plug-one", "one-again")
	if again["plugin"] != "one-again" {
		t.Fatalf("plug-one second run = %v, want its own new value", again)
	}
}

// realStoreAdapter binds a real store.Store to StoreIface exactly as the
// server binary does, so the reentry test exercises the production
// single-connection transaction instead of a permissive fake
type realStoreAdapter struct{ st *store.Store }

func (a realStoreAdapter) Get(ctx context.Context, pluginID, accountID, key string) (json.RawMessage, error) {
	value, ok, err := a.st.GetPluginStore(ctx, pluginID, accountID, key)
	if err != nil || !ok {
		return nil, err
	}
	return json.RawMessage(value), nil
}
func (a realStoreAdapter) Set(ctx context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	return a.st.SetPluginStore(ctx, pluginID, accountID, key, v, updater)
}
func (a realStoreAdapter) List(ctx context.Context, pluginID, accountID, prefix string) ([]string, error) {
	return a.st.ListPluginStore(ctx, pluginID, accountID, prefix)
}
func (a realStoreAdapter) Delete(ctx context.Context, pluginID, accountID, key string) (bool, error) {
	return a.st.DeletePluginStore(ctx, pluginID, accountID, key)
}
func (a realStoreAdapter) SecretGet(ctx context.Context, key string) (json.RawMessage, error) {
	sec, ok, err := a.st.GetSecret(ctx, key)
	if err != nil || !ok {
		return nil, err
	}
	return json.RawMessage(sec.Data), nil
}
func (a realStoreAdapter) SecretSet(ctx context.Context, key, kind string, v json.RawMessage) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(v))
	if trimmed == "" || trimmed == "null" {
		if _, err := a.st.DeleteSecret(ctx, key); err != nil {
			return nil, err
		}
		return json.RawMessage("null"), nil
	}
	if err := a.st.SetSecret(ctx, key, kind, trimmed); err != nil {
		return nil, err
	}
	return json.RawMessage(trimmed), nil
}
func (a realStoreAdapter) SecretDelete(ctx context.Context, key string) (bool, error) {
	n, err := a.st.DeleteSecret(ctx, key)
	return n > 0, err
}

const hostStoreReentryPlugin = `
export const manifest = { id: "realprobe", api: "^1", platforms: [{ kind: "realprobe", login: "key", allowedHosts: [] }] };
export async function run(ctx) {
  const out = {};
  let innerAccount, innerPlugin, innerSecrets;
  try {
    await host.store.plugin.set("members", (cur) => {
      innerAccount = host.store.account.get("k").catch((e) => String(e));
      innerPlugin = host.store.plugin.get("members").catch((e) => String(e));
      innerSecrets = host.store.secrets.get("s").catch((e) => String(e));
      return [...(cur ?? []), "m1"];
    });
    out.outer = "ok";
  } catch (e) {
    out.outer = String(e);
  }
  out.reentryAccount = await innerAccount;
  out.reentryPlugin = await innerPlugin;
  out.reentrySecrets = await innerSecrets;
  out.members = await host.store.plugin.get("members");
  out.afterThrow = "unset";
  try {
    await host.store.plugin.set("members", () => { throw new Error("boom"); });
  } catch (e) {
    out.afterThrow = String(e);
  }
  out.after = await host.store.plugin.set("members", (cur) => [...cur, "m2"]);
  return out;
}
`

// TestHostStoreUpdaterReentryFailsFastWithRealStore pins the deadlock fix:
// an updater that calls host.store.* while the real store holds its write
// transaction must get a fast explicit rejection, the outer set must land,
// and later sets must work (the marker is cleared on success and on throw).
// Mutation (dropping the reentry guard) deadlocks on the sole pooled
// connection and this test times out instead of completing
func TestHostStoreUpdaterReentryFailsFastWithRealStore(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	h := buildOAuthHost(t, hostStoreReentryPlugin, HostOptions{Store: realStoreAdapter{st: st}})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	type callResult struct {
		raw json.RawMessage
		err error
	}
	done := make(chan callResult, 1)
	go func() {
		raw, err := h.CallHook(context.Background(), "realprobe", "acct-1", "run", map[string]any{})
		done <- callResult{raw, err}
	}()
	var res callResult
	select {
	case res = <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("updater reentry deadlocked against the real store (no result within 15s)")
	}
	if res.err != nil {
		t.Fatalf("run: %v", res.err)
	}
	var out map[string]any
	if err := json.Unmarshal(res.raw, &out); err != nil {
		t.Fatalf("result not object: %v (%s)", err, res.raw)
	}
	if out["outer"] != "ok" {
		t.Fatalf("outer set = %v, want ok (full out=%s)", out["outer"], res.raw)
	}
	for _, name := range []string{"reentryAccount", "reentryPlugin", "reentrySecrets"} {
		if s, _ := out[name].(string); !strings.Contains(s, "re-entrant") {
			t.Fatalf("%s = %v, want fast re-entrant rejection (full out=%s)", name, out[name], res.raw)
		}
	}
	gj, _ := json.Marshal(out["members"])
	if string(gj) != `["m1"]` {
		t.Fatalf("members after reentrant updater = %s, want [\"m1\"]", gj)
	}
	if s, _ := out["afterThrow"].(string); !strings.Contains(s, "boom") {
		t.Fatalf("throwing updater error = %v, want boom carried through", out["afterThrow"])
	}
	gj, _ = json.Marshal(out["after"])
	if string(gj) != `["m1","m2"]` {
		t.Fatalf("set after thrown updater = %s, want [\"m1\",\"m2\"] (marker leaked)", gj)
	}
}

// ctxScopeProbePlugin rewrites its JS ctx identity mid-hook because the
// host binding in the Go holder is the only authoritative store scope
const ctxScopeProbePlugin = `
export const manifest = { id: "ctxprobe", api: "^1", platforms: [{ kind: "ctxprobe", login: "key", allowedHosts: [] }] };
export async function run(ctx) {
  const before = ctx.account && ctx.account.id;
  try { ctx.account.id = "victim"; } catch (e) {}
  try { ctx.platform.platformId = "victim-plat"; } catch (e) {}
  await host.store.account.set("k", "mine");
  return {
    before,
    afterRewrite: ctx.account && ctx.account.id,
    inRun: await host.store.account.get("k"),
  };
}
export async function read(ctx) {
  return { v: await host.store.account.get("k") };
}
export async function oldHost(host, input) {
  return {
    paramIsCtx: Boolean(host && host.account),
    paramAccountId: host && host.account ? host.account.id : null,
    paramStoreType: typeof (host && host.store),
    inputUsername: (input && input.username) || null,
  };
}
export async function oldHostStore(host) {
  return await host.store.account.get("k");
}
`

// TestCtxRewriteCannotMoveStoreScope pins scope authority: rewriting
// ctx.account.id or ctx.platform in JS must not move host.store.account
// rows, because the holder bound the account in Go before the hook ran
func TestCtxRewriteCannotMoveStoreScope(t *testing.T) {
	st := &memProbeStore{}
	h := buildOAuthHost(t, ctxScopeProbePlugin, HostOptions{Store: st})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	raw, err := h.CallHook(context.Background(), "ctxprobe", "acct-1", "run", map[string]any{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("result not object: %v (%s)", err, raw)
	}
	if out["before"] != "acct-1" || out["afterRewrite"] != "victim" {
		t.Fatalf("ctx rewrite did not happen in JS: %v (full out=%s)", out, raw)
	}
	if out["inRun"] != "mine" {
		t.Fatalf("in-run readback = %v, want mine (full out=%s)", out["inRun"], raw)
	}

	readAs := func(accountID string) any {
		t.Helper()
		raw2, err := h.CallHook(context.Background(), "ctxprobe", accountID, "read", map[string]any{})
		if err != nil {
			t.Fatalf("read as %s: %v", accountID, err)
		}
		var got map[string]any
		if err := json.Unmarshal(raw2, &got); err != nil {
			t.Fatalf("read result not object: %v (%s)", err, raw2)
		}
		return got["v"]
	}
	if got := readAs("acct-1"); got != "mine" {
		t.Fatalf("row under original account = %v, want mine", got)
	}
	if got := readAs("victim"); got != nil {
		t.Fatalf("row under victim account = %v, want empty", got)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if _, ok := st.data[st.ns("ctxprobe", "acct-1", "k")]; !ok {
		t.Fatalf("plugin_store has no row under acct-1: %v", st.data)
	}
	for key := range st.data {
		if strings.Contains(key, "victim") {
			t.Fatalf("plugin_store row leaked under victim scope: %q", key)
		}
	}
}

// TestOldFormHookParamsGetCtxNotHost pins that the retired hook shapes get
// no host object: a first parameter named host receives the bound ctx, so
// it carries no store and cannot reach another account through it
func TestOldFormHookParamsGetCtxNotHost(t *testing.T) {
	st := &memProbeStore{}
	h := buildOAuthHost(t, ctxScopeProbePlugin, HostOptions{Store: st})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	raw, err := h.CallHook(context.Background(), "ctxprobe", "acct-1", "oldHost", map[string]any{"username": "u1"})
	if err != nil {
		t.Fatalf("oldHost: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("result not object: %v (%s)", err, raw)
	}
	if out["paramIsCtx"] != true || out["paramAccountId"] != "acct-1" {
		t.Fatalf("old-form first param = %v, want the bound ctx for acct-1", out)
	}
	if out["paramStoreType"] != "undefined" {
		t.Fatalf("old-form first param store type = %v, want undefined (no host object)", out["paramStoreType"])
	}
	if out["inputUsername"] != "u1" {
		t.Fatalf("second param = %v, want the input object", out)
	}
	if _, err := h.CallHook(context.Background(), "ctxprobe", "acct-1", "oldHostStore", map[string]any{}); err == nil {
		t.Fatal("old-form host.store access through the first param must fail")
	}
}
