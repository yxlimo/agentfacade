// test/runtime/benefits.ts — 每日权益（lib/runtime/benefits.ts）：谁该签、怎么签、签完记在哪。
//
//   node --experimental-strip-types test/runtime/benefits.ts
//
// 离线：临时数据目录，不问任何上游。签到那一段用假的 run / 假的 runners 顶上。
//
// 三份镜像用例合一：原来按模块存放位置分在 test/system/benefits.ts（每个账号各签各的，
// 8 条）、test/admin/benefits.ts（挑账号，5 条）、test/router/benefits.ts（定时器，1 条）。
// 合一不是删减：三个位置本来就是同一件事的三段，一条断言都没掉（14 条 + 1 条新的
// 「跑腿器只有一个」）。

// 第一个 static import：组合根会走到 store()（system/config 那一条），数据目录必须已经指好。
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BenefitOutcome } from "../../lib/runtime/benefits.ts";
import { check, section, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-runtime-benefits-"));

// 这条用例要真的跑一轮定时器：开着它，否则 runPeriodicOnce 什么都不做。
process.env.PERIODIC_ENABLED = "true";

const { addAccount, updateProvider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { setPlatformPolicy } = await import("../../lib/platform/platforms.ts");
const { benefitUpstreams, benefits, runBenefits } = await import("../../lib/runtime/benefits.ts");

/* ------------------------------------------------------------------ *
 * 跑腿器只有一个：定时器调的就是这个对象
 * ------------------------------------------------------------------ */

// 这一节必须排在最前面：库里还一个账号都没有。定时任务的其余几步（换令牌、
// 读状态）会照着库里的账号跑，这里不想让它们去碰任何上游。
section("跑腿器只有一个");

await import("../../lib/runtime/platform-modules.ts");
const { runPeriodicOnce } = await import("../../lib/runtime/periodic.ts");

// 只换这个方法：如果定时器拿的是另一个对象（门面分叉出一份自己的跑腿器），
// 它跑到的是那一份，这里就不会被调到。
let ranThroughTimer = false;
benefits.runOnce = async () => {
  ranThroughTimer = true;
};
await runPeriodicOnce();
check(
  "组合根登记完、跑一轮定时任务，签到走的是 lib/runtime/benefits.ts 那个对象",
  ranThroughTimer,
  ranThroughTimer ? "" : "定时器没有调到这个对象（跑腿器分叉了）",
);

/* ------------------------------------------------------------------ *
 * 每个账号都签到
 * ------------------------------------------------------------------ */

// 签到按账号 id 走：这个测试要两个平台各一个账号。
ensureSimulatedPlatform("qoder");
ensureSimulatedPlatform("minimax");
const qoderAccount = addAccount({ platform: "qoder" });
const qoderSecond = addAccount({ platform: "qoder", alias: "第二个 Qoder" });
const minimaxAccount = addAccount({ platform: "minimax" });
const minimaxId = minimaxAccount.id!;

section("每个账号都签到");

const calls: string[] = [];
const outcome = (upstream: string): BenefitOutcome => ({
  upstream,
  ok: true,
  credits: 0,
  report: [],
  at: new Date().toISOString(),
});
const fake = {
  workbuddy: async (id: string) => {
    calls.push(`workbuddy:${id}`);
    return outcome(id);
  },
  minimax: async (id: string) => {
    calls.push(`minimax:${id}`);
    return outcome(id);
  },
  qoder: async (id: string) => {
    calls.push(`qoder:${id}`);
    return outcome(id);
  },
};

const results = await runBenefits([qoderSecond.id!], fake);
check("qoder 的账号走了 qoder 那条路", calls.join(",") === `qoder:${qoderSecond.id}`, calls.join(","));
check("一条结果对一个账号", results.length === 1 && results[0].upstream === qoderSecond.id);

calls.length = 0;
await runBenefits(["zcode", qoderSecond.id!], fake);
check(
  "每个账号一次，不认的种类跳过",
  calls.join(",") === `qoder:${qoderSecond.id}`,
  calls.join(","),
);

// 一个账号出错不挡着别的账号：签到是各自的事。
{
  const calls2: string[] = [];
  const broken = {
    minimax: async (id: string) => {
      calls2.push(`minimax:${id}`);
      throw new Error("这个账号的会话坏了");
    },
    qoder: async (id: string) => {
      calls2.push(`qoder:${id}`);
      return outcome(id);
    },
  };
  // 账号 id 是行给的独立序号，跟平台 id 无关。
  const results2 = await runBenefits([minimaxId, qoderSecond.id!], broken);
  check("出错的那个也出了结果", results2.length === 2, JSON.stringify(results2.length));
  check(
    "出错的那个说的是失败",
    results2.find((r) => r.upstream === minimaxId)?.ok === false,
    JSON.stringify(results2.find((r) => r.upstream === minimaxId)),
  );
  check(
    "错话里有原因",
    String(results2.find((r) => r.upstream === minimaxId)?.report.join("")).includes("会话坏了"),
    JSON.stringify(results2.find((r) => r.upstream === minimaxId)?.report),
  );
  check("别的账号照样签了", calls2.includes(`qoder:${qoderSecond.id}`), calls2.join(","));
  check("出错的那个也轮到过", calls2.includes(`minimax:${minimaxId}`), calls2.join(","));
}

// 下面那一节问的是「一个账号都不开着」：把这一节刚建的 minimax 账号关掉 ——
// 原来那个文件里库里只有它自己建的两个 Qoder 账号（并起来之后多了这一行）。
updateProvider(minimaxId, { enabled: false });

/* ------------------------------------------------------------------ *
 * 签到选账号：哪些账号该被签到
 * ------------------------------------------------------------------ */

section("签到选账号");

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

/* ------------------------------------------------------------------ *
 * 签到的定时器：谁拥有那个节奏
 * ------------------------------------------------------------------ */

section("签到的定时器");

// 启动的时候一个账号也没有，定时器照样要设：面板后来加的账号得被签到。
// run 换成假的，不发真请求。
const { BenefitsRunner } = await import("../../lib/runtime/benefits.ts");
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
