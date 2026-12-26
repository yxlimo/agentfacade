package main

import (
	"context"
	"encoding/json"
	"testing"

	"agentfacade/internal/store"
)

// TestPluginStoreNamespacesStaySeparate pins task 02 semantics: the
// plugin_store face and the secrets face never mirror each other, no
// key shape is special, SecretSet uses the caller-supplied kind, and a
// null SecretSet clears the secrets row. Mutation check: restoring the
// old secret-shape mirroring in Set makes the "no secrets row" and
// "no plugin_store row" assertions below fail.
func TestPluginStoreNamespacesStaySeparate(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	defer st.Close()
	ctx := context.Background()
	ps := pluginStore{st: st}

	// plugin_store write of a secret-shaped key stays out of secrets
	session := json.RawMessage(`{"accessToken":"tok-test","expiresAtMs":123}`)
	if _, err := ps.Set(ctx, "plug-a", "acct-1", "session:provider:acct-1", session, nil); err != nil {
		t.Fatalf("Set session: %v", err)
	}
	if _, ok, err := st.GetSecret(ctx, "session:provider:acct-1"); err != nil || ok {
		t.Fatalf("plugin_store write leaked into secrets: ok=%v err=%v", ok, err)
	}
	got, err := ps.Get(ctx, "plug-a", "acct-1", "session:provider:acct-1")
	if err != nil || string(got) != string(session) {
		t.Fatalf("plugin_store Get = %q (err %v)", got, err)
	}
	// Secrets face does not see plugin_store rows
	if got, err := ps.SecretGet(ctx, "session:provider:acct-1"); err != nil || len(got) != 0 {
		t.Fatalf("SecretGet saw plugin_store row: %q (err %v)", got, err)
	}

	// Secrets write with an explicit kind stays out of plugin_store
	panel := `{"accessToken":"from-panel"}`
	if _, err := ps.SecretSet(ctx, "session:provider:acct-2", "session", json.RawMessage(panel)); err != nil {
		t.Fatal(err)
	}
	sec, ok, err := st.GetSecret(ctx, "session:provider:acct-2")
	if err != nil || !ok || sec.Kind != "session" || sec.Data != panel {
		t.Fatalf("secret = ok:%v err:%v kind:%q data:%q", ok, err, sec.Kind, sec.Data)
	}
	if _, ok, err := st.GetPluginStore(ctx, "plug-a", "acct-2", "session:provider:acct-2"); err != nil || ok {
		t.Fatalf("secrets write leaked into plugin_store: ok=%v err=%v", ok, err)
	}
	if got, err := ps.SecretGet(ctx, "session:provider:acct-2"); err != nil || string(got) != panel {
		t.Fatalf("SecretGet = %q (err %v), want panel row", got, err)
	}
	if got, err := ps.Get(ctx, "plug-a", "acct-2", "session:provider:acct-2"); err != nil || len(got) != 0 {
		t.Fatalf("plugin_store Get saw secrets row: %q (err %v)", got, err)
	}

	// A caller-supplied kind is stored verbatim (no shape guessing):
	// the same key shape that used to derive "key"/"account" now keeps
	// whatever the caller said, and the default kind is the caller's
	if _, err := ps.SecretSet(ctx, "key:provider:acct-1:key", "custom-kind", json.RawMessage(`{"apiKey":"k"}`)); err != nil {
		t.Fatal(err)
	}
	if k, ok, err := st.GetSecret(ctx, "key:provider:acct-1:key"); err != nil || !ok || k.Kind != "custom-kind" {
		t.Fatalf("inference key secret = ok:%v err:%v kind:%q, want custom-kind kept verbatim", ok, err, k.Kind)
	}

	// Null SecretSet clears the row; SecretDelete reports removal
	if _, err := ps.SecretSet(ctx, "session:provider:acct-2", "session", json.RawMessage(`null`)); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetSecret(ctx, "session:provider:acct-2"); err != nil || ok {
		t.Fatalf("null SecretSet did not clear row: ok=%v err=%v", ok, err)
	}
	deleted, err := ps.SecretDelete(ctx, "key:provider:acct-1:key")
	if err != nil || !deleted {
		t.Fatalf("SecretDelete existing = %v err=%v, want true/nil", deleted, err)
	}
	deleted, err = ps.SecretDelete(ctx, "key:provider:acct-1:key")
	if err != nil || deleted {
		t.Fatalf("SecretDelete missing = %v err=%v, want false/nil", deleted, err)
	}

	// Updater form round-trips through the store transaction
	next, err := ps.Set(ctx, "plug-a", "acct-1", "members", nil, func(current json.RawMessage) (json.RawMessage, error) {
		if string(current) != "null" {
			t.Errorf("updater current on missing = %s, want null", current)
		}
		return json.RawMessage(`["m1"]`), nil
	})
	if err != nil || string(next) != `["m1"]` {
		t.Fatalf("updater Set = %s err=%v, want [\"m1\"]", next, err)
	}
	keys, err := ps.List(ctx, "plug-a", "acct-1", "session:")
	if err != nil {
		t.Fatal(err)
	}
	if len(keys) != 1 || keys[0] != "session:provider:acct-1" {
		t.Fatalf("List = %v, want [session:provider:acct-1]", keys)
	}
	deleted, err = ps.Delete(ctx, "plug-a", "acct-1", "members")
	if err != nil || !deleted {
		t.Fatalf("Delete members = %v err=%v, want true/nil", deleted, err)
	}
}
