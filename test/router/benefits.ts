// test/router/benefits.ts — 签到的定时器（lib/router/benefits.ts）。
//
//   node --experimental-strip-types test/router/benefits.ts
//
// 离线：临时数据目录，不问任何上游。签到那一段用假的 run 顶上。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-router-benefits-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { BenefitsRunner } = await import("../../lib/router/benefits.ts");

section("签到的定时器");

// 启动的时候一个账号也没有，定时器照样要设：面板后来加的账号得被签到。
// run 换成假的，不发真请求。
const signed: string[] = [];
let accounts: string[] = [];
const timer = new BenefitsRunner({
  intervalMs: 20,
  upstreams: () => accounts,
  run: async (ups) => {
    signed.push(...ups);
    return [];
  },
});
accounts = ["qoder-late"];
await timer.runOnce();
check(
  "启动时没有账号，后来加的账号也会被签到",
  signed.includes("qoder-late"),
  signed.join(","),
);

finish();
