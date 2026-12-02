// test/system/benefits.ts — 签到这一层（lib/system/benefits.ts）：每个账号各签各的。
//
//   node --experimental-strip-types test/system/benefits.ts
//
// 离线：只碰自己的数据库，不问任何上游。
//
// 归位说明：这些断言原来在 test/system/provider-policy.ts 的「每个账号都签到」那一节
// —— 那一节的主体是 runBenefits（lib/system/benefits.ts），按主体挪到这里。
// 「签到选账号」（哪些账号该被签到，主体是 lib/admin/benefits.ts）与「签到的定时器」
// （主体是 lib/router/benefits.ts）留在原文件里。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BenefitOutcome } from "../../lib/system/benefits.ts";
import { check, finish } from "../shared/harness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-benefits-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { runBenefits } = await import("../../lib/system/benefits.ts");

// 签到按账号 id 走：这个测试要两个平台各一个账号。
ensureSimulatedPlatform("qoder");
ensureSimulatedPlatform("minimax");
const qoderSecond = addAccount({ platform: "qoder", alias: "第二个 Qoder" });
const minimaxAccount = addAccount({ platform: "minimax" });
const minimaxId = minimaxAccount.id!;

console.log("");
console.log("每个账号都签到");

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

finish();
