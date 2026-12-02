// test/admin/benefits.ts — 签到挑账号（lib/admin/benefits.ts）：哪些账号该被签到。
//
//   node --experimental-strip-types test/admin/benefits.ts
//
// 离线：只碰自己的数据库，不问任何上游。
//
// 归位说明：这些断言原来在 test/system/provider-policy.ts 的「签到选账号」那一节
// —— 那一节的主体是 benefitUpstreams（lib/admin/benefits.ts），按主体挪到这里。
// 「签到的定时器」（主体是 lib/router/benefits.ts）与账号默认开启（主体是
// lib/platform/providers.ts）留在原文件里。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-admin-benefits-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, updateProvider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { setPlatformPolicy } = await import("../../lib/platform/platforms.ts");
const { benefitUpstreams } = await import("../../lib/admin/benefits.ts");

// Simulated clients are no longer seeded at startup: create the rows this test uses.
ensureSimulatedPlatform("qoder");

console.log("");
console.log("签到选账号");

const qoderAccount = addAccount({ platform: "qoder" });
const qoderSecond = addAccount({ platform: "qoder", alias: "第二个 Qoder" });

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

finish();
