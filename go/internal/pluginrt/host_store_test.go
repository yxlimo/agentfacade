package pluginrt

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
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
	raw, err := h.CallForAccount(context.Background(), "storeprobe", "acct-1", "run", map[string]any{})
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
	raw2, err := h.CallForAccount(context.Background(), "storeprobe", "acct-2", "read", map[string]any{})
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
