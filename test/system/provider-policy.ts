// test/system/provider-policy.ts — 签到选账号：面板的签到动作落到哪些账号上。
//
//   node --experimental-strip-types test/system/provider-policy.ts
//
// 离线：只碰自己的数据库，不问任何上游。
//
// 归位说明：这个文件原来还管平台的生效策略（读、写、校验、哪类上游支持哪几个策略）
// —— 那部分的主体是 lib/platform/platforms.ts 与 lib/kinds/**，已经挪到
// test/platform/platforms.ts 与 test/kinds/index.ts；「每个账号都签到」那一节的主体是
// lib/system/benefits.ts，挪到了 test/system/benefits.ts。这里留下的是签到挑账号
// （主体是 lib/admin/benefits.ts）与签到的定时器（主体是 lib/router/benefits.ts）——
// 这两个主体不在这几个域里，按「主体不动」的原则留在原地。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-provider-policy-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, provider, updateProvider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { setPlatformPolicy } = await import("../../lib/platform/platforms.ts");
const { benefitUpstreams } = await import("../../lib/admin/benefits.ts");

// Simulated clients are no longer seeded at startup: create the rows this test uses.
ensureSimulatedPlatform("qoder");

console.log("");
console.log("签到选账号");

// 新加的账号都是开着的。
const qoderAccount = addAccount({ platform: "qoder" });
const qoderSecond = addAccount({ platform: "qoder", alias: "第二个 Qoder" });

check("新账号是开着的", provider(qoderAccount.id!)?.enabled === true);

updateProvider(qoderAccount.id!, { enabled: false });
updateProvider(qoderSecond.id!, { enabled: false });
check("都关着的时候不签到", benefitUpstreams().length === 0, benefitUpstreams().join(","));

updateProvider(qoderAccount.id!, { enabled: true });
updateProvider(qoderSecond.id!, { enabled: true });
let ups = benefitUpstreams();
check(
  "两个 Qoder 账号都签到",
  ups.includes(qoderAccount.id!) && ups.includes(qoderSecond.id!),
  ups.join(","),
);
check("别的种类不签到", !ups.includes("zcode"), ups.join(","));

// 策略是转发的事：签到一个都不许少。
setPlatformPolicy("qoder", "single");
ups = benefitUpstreams();
check("策略不影响签到", ups.includes(qoderAccount.id!) && ups.includes(qoderSecond.id!), ups.join(","));

updateProvider(qoderAccount.id!, { enabled: false });
ups = benefitUpstreams();
check("关掉的账号不签到", !ups.includes(qoderAccount.id!) && ups.includes(qoderSecond.id!), ups.join(","));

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
