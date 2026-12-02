// test/system/provider-policy.ts — 新账号默认开启与签到的定时器。
//
//   node --experimental-strip-types test/system/provider-policy.ts
//
// 离线：只碰自己的数据库，不问任何上游。
//
// 归位说明：这个文件原来还管平台的生效策略（读、写、校验、哪类上游支持哪几个策略）
// —— 那部分的主体是 lib/platform/platforms.ts 与 lib/kinds/**，已经挪到
// test/platform/platforms.ts 与 test/kinds/index.ts；「每个账号都签到」那一节的主体是
// lib/system/benefits.ts，挪到了 test/system/benefits.ts；「签到选账号」那一节的主体是
// lib/admin/benefits.ts，挪到了 test/admin/benefits.ts。这里留下的是新账号默认开启
// （主体是 lib/platform/providers.ts）与签到的定时器（主体是 lib/router/benefits.ts）——
// 这两个主体不在这几个域里，按「主体不动」的原则留在原地。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-provider-policy-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");

// Simulated clients are no longer seeded at startup: create the rows this test uses.
ensureSimulatedPlatform("qoder");

console.log("");
console.log("新账号默认开启");

// 新加的账号都是开着的。
const qoderAccount = addAccount({ platform: "qoder" });

check("新账号是开着的", provider(qoderAccount.id!)?.enabled === true);
console.log("");
console.log("签到的定时器");

// 启动的时候一个账号也没有，定时器照样要设：面板后来加的账号得被签到。
// run 换成假的，不发真请求。
const { BenefitsRunner } = await import("../../lib/router/benefits.ts");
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
