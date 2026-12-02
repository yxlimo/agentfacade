// test/store/schema.ts — 建表：全新库里平台表长什么样。
//
//   node --experimental-strip-types test/store/schema.ts
//
// 这一份查的是 createTables 建出来的东西：platform 表建出来就是空的（表建了，
// 但没有行），墓碑表 platform_preset_removed 不再建（新库里没有它）。
//
// 离线：临时数据目录，不起服务，不发请求，不碰真凭据。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";

// 数据目录要在库被打开之前定下来：库是第一次用的时候才开的。
const FRESH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "schema-fresh-"));
process.env.FACADE_DATA_DIR = FRESH_DIR;

const { store, closeStore } = await import("../../lib/store/index.ts");

/** 库里有哪些表（用来断言墓碑表没有了）。 */
function tableNames(): string[] {
  const rows = store().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name?: string;
  }[];
  return rows.map((r) => String(r.name ?? ""));
}

console.log("");
console.log("全新库");

const freshRows = store().prepare("SELECT id FROM platform").all();
check("全新库的 platform 表是空的", freshRows.length === 0, JSON.stringify(freshRows));

// 墓碑表是为播种服务的：播种没了，它就没有存在理由。新库不再建它。
check(
  "墓碑表没有了",
  !tableNames().includes("platform_preset_removed"),
  tableNames().join(","),
);

closeStore();
fs.rmSync(FRESH_DIR, { recursive: true, force: true });

finish();
