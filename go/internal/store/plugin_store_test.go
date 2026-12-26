package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
)

// TestMigrateRenamesLegacyCacheToCacheEntry pins the v5 migration: an old
// database carrying the cache table (quota rows) and no cache_entry gets
// cache renamed, rows survive, plugin_store appears, and a second
// Migrate is a no-op. Mutation (dropping the rename) leaves GetCache
// reading an empty fresh cache_entry and this test red.
func TestMigrateRenamesLegacyCacheToCacheEntry(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := s.db.ExecContext(ctx, "CREATE TABLE cache (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, "INSERT INTO cache (id, data, at) VALUES (?, ?, ?)", "quota:acct-1", `{"expiryMs":42}`, 7); err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("Migrate old db: %v", err)
	}
	hasCache, err := s.tableExists(ctx, "cache")
	if err != nil || hasCache {
		t.Fatalf("legacy cache table still present: %v err=%v", hasCache, err)
	}
	hasEntry, err := s.tableExists(ctx, "cache_entry")
	if err != nil || !hasEntry {
		t.Fatalf("cache_entry missing after migration: %v err=%v", hasEntry, err)
	}
	hasPluginStore, err := s.tableExists(ctx, "plugin_store")
	if err != nil || !hasPluginStore {
		t.Fatalf("plugin_store missing after migration: %v err=%v", hasPluginStore, err)
	}
	row, ok, err := s.GetCache(ctx, "quota:acct-1")
	if err != nil || !ok || row.Data != `{"expiryMs":42}` {
		t.Fatalf("migrated quota row unreadable: ok=%v err=%v row=%+v", ok, err, row)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	row, ok, err = s.GetCache(ctx, "quota:acct-1")
	if err != nil || !ok || row.Data != `{"expiryMs":42}` {
		t.Fatalf("row lost after idempotent re-migrate: ok=%v err=%v row=%+v", ok, err, row)
	}
	_ = s.Close()
}

// TestPluginStoreCRUDAndIsolation pins Get/Set/List/Delete plus
// plugin/account isolation and the empty-account '0' sentinel row
func TestPluginStoreCRUDAndIsolation(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	if _, err := s.SetPluginStore(ctx, "plug-a", "acct-1", "k1", json.RawMessage(`{"v":1}`), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetPluginStore(ctx, "plug-a", "acct-2", "k1", json.RawMessage(`{"v":2}`), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetPluginStore(ctx, "plug-b", "acct-1", "k1", json.RawMessage(`{"v":3}`), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetPluginStore(ctx, "plug-a", "", "shared", json.RawMessage(`"s"`), nil); err != nil {
		t.Fatal(err)
	}
	var acct0 int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM plugin_store WHERE plugin_id='plug-a' AND account_id='0' AND key='shared'").Scan(&acct0); err != nil {
		t.Fatal(err)
	}
	if acct0 != 1 {
		t.Fatalf("plugin-level row not stored under account '0': count=%d", acct0)
	}

	cases := []struct{ plugin, acct, key, want string }{
		{"plug-a", "acct-1", "k1", `{"v":1}`},
		{"plug-a", "acct-2", "k1", `{"v":2}`},
		{"plug-b", "acct-1", "k1", `{"v":3}`},
		{"plug-a", "", "shared", `"s"`},
	}
	for _, c := range cases {
		got, ok, err := s.GetPluginStore(ctx, c.plugin, c.acct, c.key)
		if err != nil || !ok || got != c.want {
			t.Fatalf("Get %s/%s/%s = %q ok=%v err=%v, want %s", c.plugin, c.acct, c.key, got, ok, err, c.want)
		}
	}
	if _, ok, err := s.GetPluginStore(ctx, "plug-a", "acct-1", "missing"); err != nil || ok {
		t.Fatalf("missing key = ok:%v err:%v, want false/nil", ok, err)
	}

	// Prefix listing is scoped to one plugin+account and sorted by key
	for _, k := range []string{"pre/b", "pre/a", "other"} {
		if _, err := s.SetPluginStore(ctx, "plug-a", "acct-1", k, json.RawMessage(`1`), nil); err != nil {
			t.Fatal(err)
		}
	}
	keys, err := s.ListPluginStore(ctx, "plug-a", "acct-1", "pre/")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(keys, ",") != "pre/a,pre/b" {
		t.Fatalf("List prefix = %v, want [pre/a pre/b]", keys)
	}
	keys, err = s.ListPluginStore(ctx, "plug-a", "acct-2", "pre/")
	if err != nil || len(keys) != 0 {
		t.Fatalf("List leaked across accounts: %v err=%v", keys, err)
	}
	keys, err = s.ListPluginStore(ctx, "plug-b", "acct-1", "pre/")
	if err != nil || len(keys) != 0 {
		t.Fatalf("List leaked across plugins: %v err=%v", keys, err)
	}

	deleted, err := s.DeletePluginStore(ctx, "plug-a", "acct-1", "pre/a")
	if err != nil || !deleted {
		t.Fatalf("Delete existing = %v err=%v, want true/nil", deleted, err)
	}
	deleted, err = s.DeletePluginStore(ctx, "plug-a", "acct-1", "pre/a")
	if err != nil || deleted {
		t.Fatalf("Delete missing = %v err=%v, want false/nil", deleted, err)
	}
	if _, ok, _ := s.GetPluginStore(ctx, "plug-a", "acct-1", "pre/a"); ok {
		t.Fatal("deleted key still readable")
	}
}

// TestPluginStoreUpdaterReadModifyWriteAndRollback pins updater
// semantics: missing reads as null, the computed value is what lands,
// and an updater error rolls back so the previous value survives
func TestPluginStoreUpdaterReadModifyWriteAndRollback(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()

	var seen []string
	next, err := s.SetPluginStore(ctx, "plug-a", "acct-1", "set", nil, func(current json.RawMessage) (json.RawMessage, error) {
		seen = append(seen, string(current))
		return json.RawMessage(`["m1"]`), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if string(next) != `["m1"]` || len(seen) != 1 || seen[0] != "null" {
		t.Fatalf("updater on missing = next:%s seen:%v, want [\"m1\"]/[null]", next, seen)
	}

	next, err = s.SetPluginStore(ctx, "plug-a", "acct-1", "set", nil, func(current json.RawMessage) (json.RawMessage, error) {
		var arr []string
		if err := json.Unmarshal(current, &arr); err != nil {
			return nil, err
		}
		arr = append(arr, "m2")
		return json.Marshal(arr)
	})
	if err != nil || string(next) != `["m1","m2"]` {
		t.Fatalf("updater append = %s err=%v, want [\"m1\",\"m2\"]", next, err)
	}

	_, err = s.SetPluginStore(ctx, "plug-a", "acct-1", "set", nil, func(current json.RawMessage) (json.RawMessage, error) {
		return nil, errors.New("boom")
	})
	if err == nil {
		t.Fatal("updater error swallowed")
	}
	got, ok, err := s.GetPluginStore(ctx, "plug-a", "acct-1", "set")
	if err != nil || !ok || got != `["m1","m2"]` {
		t.Fatalf("value after failed updater = %q ok=%v err=%v, want previous value kept", got, ok, err)
	}
}

// TestPluginStoreConcurrentUpdatersKeepBothMembers pins that two
// concurrent updaters on one collection key serialize on the IMMEDIATE
// transaction instead of losing one member to a stale read
func TestPluginStoreConcurrentUpdatersKeepBothMembers(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	if _, err := s.SetPluginStore(ctx, "plug-a", "", "members", json.RawMessage(`[]`), nil); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, member := range []string{"a", "b"} {
		wg.Add(1)
		go func(member string) {
			defer wg.Done()
			_, err := s.SetPluginStore(ctx, "plug-a", "", "members", nil, func(current json.RawMessage) (json.RawMessage, error) {
				var arr []string
				if err := json.Unmarshal(current, &arr); err != nil {
					return nil, err
				}
				return json.Marshal(append(arr, member))
			})
			if err != nil {
				errs <- fmt.Errorf("member %s: %w", member, err)
			}
		}(member)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	got, ok, err := s.GetPluginStore(ctx, "plug-a", "", "members")
	if err != nil || !ok {
		t.Fatalf("members unreadable: ok=%v err=%v", ok, err)
	}
	if got != `["a","b"]` && got != `["b","a"]` {
		t.Fatalf("concurrent members = %s, want both members present (order free)", got)
	}
}
