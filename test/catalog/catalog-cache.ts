// test/catalog/catalog-cache.ts — the model catalogue that lives in the
// database.
//
//   node --experimental-strip-types test/catalog/catalog-cache.ts
//
// Offline: a temporary data directory, no upstream, no request, no tokens.
//
// The catalogue of an upstream (lib/catalog/catalog-cache.ts) is fetched, and
// an empty one makes the whole platform disappear from the model list — a
// platform that is invisible cannot be routed to. So the last list the
// upstream published is kept in the database. What is checked here:
//
//   1. a fresh database holds no catalogue
//   2. what was written comes back, in memory and in the database
//   3. it survives a restart, and an old catalogue still asks to be fetched
//      again: stale means "fetch again", not "nothing to serve"
//   4. an empty list does not overwrite the stored one, and a cache without
//      an id stays in memory only

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-persist-"));
// The data directory has to be set before the store is imported: the store
// opens the file the first time it is asked for it.
process.env.FACADE_DATA_DIR = tmp;

const { CatalogCache } = await import("../../lib/catalog/catalog-cache.ts");
const { store, listCached } = await import("../../lib/store/index.ts");

const TTL = 30 * 60 * 1000;
const CACHE_ID = "sensenova:catalog";

interface Model {
  id: string;
}


const ids = (models: Model[] | undefined): string => (models ?? []).map((m) => m.id).join(",");

console.log("");
console.log("a fresh database");

const cache = new CatalogCache<Model>(TTL, { cacheId: CACHE_ID });
check("no catalogue to read", cache.list().length === 0, JSON.stringify(cache.list()));
check("and it is worth fetching", cache.stale() === true, String(cache.stale()));
check("and no row was written", listCached("").length === 0, JSON.stringify(listCached("")));

console.log("");
console.log("what was written comes back");

check("the update is accepted", cache.update([{ id: "m1" }]) === true);
check("it is in memory", ids(cache.list()) === "m1", ids(cache.list()));
check(
  "the row is in the database",
  listCached(CACHE_ID).length === 1,
  JSON.stringify(listCached(CACHE_ID)),
);
const row = store().prepare("SELECT data FROM cache WHERE id = ?").get(CACHE_ID) as
  | { data?: string }
  | undefined;
check("the row holds the models", String(row?.data ?? "").includes("m1"), String(row?.data ?? ""));

console.log("");
console.log("it survives a restart");

// The process starts with an empty memory and the database is what fills it.
const fresh = new CatalogCache<Model>(TTL, { cacheId: CACHE_ID });
check("a new instance reads it back", ids(fresh.list()) === "m1", ids(fresh.list()));
check("and it is not stale yet", fresh.stale() === false, String(fresh.stale()));

// Three days old: the catalogue is still a catalogue, but it is time to ask
// the upstream again.
const old = Date.now() - 3 * 24 * 3600_000;
store()
  .prepare("UPDATE cache SET data = ?, at = ? WHERE id = ?")
  .run(JSON.stringify({ items: [{ id: "m1" }], at: old }), old, CACHE_ID);

const aged = new CatalogCache<Model>(TTL, { cacheId: CACHE_ID });
check("the old catalogue still reads", ids(aged.list()) === "m1", ids(aged.list()));
check("and it is still worth fetching", aged.stale() === true, String(aged.stale()));

console.log("");
console.log("an empty list is not a catalogue");

check("the empty update is refused", aged.update([]) === false);
const afterEmpty = store().prepare("SELECT data FROM cache WHERE id = ?").get(CACHE_ID) as
  | { data?: string }
  | undefined;
check(
  "the row still holds the old catalogue",
  String(afterEmpty?.data ?? "").includes("m1"),
  String(afterEmpty?.data ?? ""),
);
check("and so does the memory", ids(aged.list()) === "m1", ids(aged.list()));

console.log("");
console.log("a cache without an id stays in memory");

const plain = new CatalogCache<Model>(TTL);
check("it starts empty", plain.list().length === 0, JSON.stringify(plain.list()));
check("the update is accepted", plain.update([{ id: "m2" }]) === true);
check("and it is in memory", ids(plain.list()) === "m2", ids(plain.list()));
check(
  "but no row was written for it",
  listCached("").length === 1 && listCached("")[0]?.id === CACHE_ID,
  JSON.stringify(listCached("")),
);

/* ------------------------------------------------------------------ *
 * 内存里那份的取舍：空的清单不写、被拒之后 TTL 不重置
 * ------------------------------------------------------------------ */

// A cache without a cacheId never touches the database, so this is the plain
// in-memory contract on its own.
section("模型目录的缓存");

const cacheBasic = new CatalogCache<string>(60_000);
check("一开始是空的", cacheBasic.list().length === 0, String(cacheBasic.list().length));
check("空的缓存是要问上游的", cacheBasic.stale() === true);

check("空的清单不记下来", cacheBasic.update([]) === false);
check("还是空的", cacheBasic.list().length === 0);

check("有内容的才记", cacheBasic.update(["a", "b"]) === true);
check("记下来了", cacheBasic.list().join(",") === "a,b", cacheBasic.list().join(","));
check("刚问过不用再问", cacheBasic.stale() === false);
check("强要刷新就刷新", cacheBasic.stale(true) === true);

// 空清单被拒之后，TTL 不重置 —— 端砚原来的「空目录也写进去并重置 TTL」
// 就是靠这条改掉的：问空了不能把缓存当成刚问过的。
const ttlCache = new CatalogCache<string>(1);
ttlCache.update(["a"]);
check("刚记下的时候不用再问", ttlCache.stale() === false);
await new Promise((r) => setTimeout(r, 20));
check("过了有效期要再问", ttlCache.stale() === true);
check("空清单被拒", ttlCache.update([]) === false);
check("被拒之后还是要问（TTL 没被重置）", ttlCache.stale() === true, String(ttlCache.stale()));
check("被拒之后旧的那份还在", ttlCache.list().join(",") === "a", ttlCache.list().join(","));

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
