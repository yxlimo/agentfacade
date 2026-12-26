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

// TestDeletePluginStoreByAccount pins account-scoped cleanup: every row of
// the deleted account goes across all plugins, other accounts and the
// plugin-level '0' rows stay, and an empty or '0' argument never widens
// into the plugin-level slot. Mutation (dropping the account filter)
// deletes other accounts' rows and turns this red
func TestDeletePluginStoreByAccount(t *testing.T) {
	s := openMigrated(t)
	ctx := context.Background()
	seed := func(pluginID, accountID, key, value string) {
		t.Helper()
		if _, err := s.SetPluginStore(ctx, pluginID, accountID, key, json.RawMessage(value), nil); err != nil {
			t.Fatal(err)
		}
	}
	seed("plug-a", "acct-1", "k1", `1`)
	seed("plug-a", "acct-1", "k2", `2`)
	seed("plug-b", "acct-1", "k1", `3`)
	seed("plug-a", "acct-2", "k1", `4`)
	seed("plug-a", "", "shared", `"s"`)

	n, err := s.DeletePluginStoreByAccount(ctx, "acct-1")
	if err != nil || n != 3 {
		t.Fatalf("DeletePluginStoreByAccount(acct-1) = %d err=%v, want 3/nil", n, err)
	}
	for _, tc := range []struct{ plugin, acct, key string }{
		{"plug-a", "acct-1", "k1"}, {"plug-a", "acct-1", "k2"}, {"plug-b", "acct-1", "k1"},
	} {
		if _, ok, err := s.GetPluginStore(ctx, tc.plugin, tc.acct, tc.key); err != nil || ok {
			t.Fatalf("deleted row %s/%s/%s still readable: ok=%v err=%v", tc.plugin, tc.acct, tc.key, ok, err)
		}
	}
	if got, ok, _ := s.GetPluginStore(ctx, "plug-a", "acct-2", "k1"); !ok || got != `4` {
		t.Fatalf("other account row lost: %q ok=%v", got, ok)
	}
	if got, ok, _ := s.GetPluginStore(ctx, "plug-a", "", "shared"); !ok || got != `"s"` {
		t.Fatalf("plugin-level row lost: %q ok=%v", got, ok)
	}
	n, err = s.DeletePluginStoreByAccount(ctx, "acct-1")
	if err != nil || n != 0 {
		t.Fatalf("second delete = %d err=%v, want 0/nil", n, err)
	}
	for _, arg := range []string{"", "0"} {
		n, err = s.DeletePluginStoreByAccount(ctx, arg)
		if err != nil || n != 0 {
			t.Fatalf("DeletePluginStoreByAccount(%q) = %d err=%v, want 0/nil", arg, n, err)
		}
	}
	if _, ok, _ := s.GetPluginStore(ctx, "plug-a", "", "shared"); !ok {
		t.Fatal("plugin-level row deleted by empty/'0' account argument")
	}
	_ = s.Close()
}

// TestMigrateBothCacheTablesFailClosed pins the both-tables migration
// choice: when cache and cache_entry coexist, Migrate fails closed and
// neither table's rows are dropped or merged silently
func TestMigrateBothCacheTablesFailClosed(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	for _, stmt := range []string{
		"CREATE TABLE cache (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)",
		"CREATE TABLE cache_entry (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)",
		"INSERT INTO cache (id, data, at) VALUES ('legacy-row', '{\"v\":1}', 1)",
		"INSERT INTO cache_entry (id, data, at) VALUES ('entry-row', '{\"v\":2}', 2)",
	} {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	err = s.Migrate(ctx)
	if err == nil || !strings.Contains(err.Error(), "both cache and cache_entry") {
		t.Fatalf("Migrate with both cache tables = %v, want fail-closed error", err)
	}
	counts := map[string]int{}
	for _, table := range []string{"cache", "cache_entry"} {
		var n int
		if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(&n); err != nil {
			t.Fatalf("count %s after failed migrate: %v", table, err)
		}
		counts[table] = n
	}
	if counts["cache"] != 1 || counts["cache_entry"] != 1 {
		t.Fatalf("rows after failed migrate = %v, want both tables intact", counts)
	}
}

// TestPluginStoreUpdaterCanceledContextRollsBack pins that an updater whose
// context dies before the transaction lands leaves the previous value in
// place instead of writing the computed one
func TestPluginStoreUpdaterCanceledContextRollsBack(t *testing.T) {
	s := openMigrated(t)
	defer s.Close()
	ctx := context.Background()
	if _, err := s.SetPluginStore(ctx, "plug-a", "acct-1", "k", json.RawMessage(`"before"`), nil); err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	called := false
	_, err := s.SetPluginStore(canceled, "plug-a", "acct-1", "k", nil, func(current json.RawMessage) (json.RawMessage, error) {
		called = true
		return json.RawMessage(`"after"`), nil
	})
	if err == nil {
		t.Fatal("canceled updater context swallowed")
	}
	if called {
		t.Fatal("updater ran under an already-canceled context")
	}
	got, ok, err := s.GetPluginStore(ctx, "plug-a", "acct-1", "k")
	if err != nil || !ok || got != `"before"` {
		t.Fatalf("value after canceled updater = %q ok=%v err=%v, want previous value kept", got, ok, err)
	}
}
