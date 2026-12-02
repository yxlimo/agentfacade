// test/admin/usage.ts — 请求级用量日志：面板那一侧的合计与分组。
//
//   node --experimental-strip-types test/admin/usage.ts
//
// 覆盖的是用量统计最容易写错的地方：按天分组（「今日用量」这个说法就靠它）、
// 按上游和按模型的分组、令牌的分摊、时间窗的边界、游标翻页、过期记录丢掉。
//
// 库那一侧（usage 怎么归一化成令牌、怎么落库、usage_event 表怎么升级）归
// test/store/usage.ts 与 test/store/migrate-usage.ts：那里的断言验的是
// lib/store/usage.ts 的行为，不是面板这一层。
//
// 用的库是测试自己的（临时目录），不碰真的那个。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-check-"));
process.env.FACADE_DATA_DIR = tmp;

const { recordUsage, listUsage, clearUsage } = await import("../../lib/store/usage.ts");
const { usageEvents, usageSummary } = await import("../../lib/admin/usage.ts");
const { closeStore } = await import("../../lib/store/index.ts");

function clear(): void {
  clearUsage();
}

const now = Date.now();

// 两条基准数据：一条成功、一条失败。
clear();
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  sessionId: "ses-1",
  parentSessionId: "",
  agentName: "be-match",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 100,
  completionTokens: 20,
  reasoningTokens: 5,
  latencyMs: 1200,
  error: "",
});
recordUsage({
  upstreamId: "minimax",
  upstreamModel: "MiniMax-M3.1-Flash",
  agentModel: "MiniMax-M3.1-Flash",
  agent: "opencode",
  sessionId: "ses-1",
  parentSessionId: "ses-parent",
  agentName: "reviewer",
  client: "minimax",
  ok: false,
  status: 429,
  promptTokens: 10,
  completionTokens: 0,
  reasoningTokens: 0,
  latencyMs: 300,
  error: "upstream said no",
});

console.log("");
console.log("合计与分组");

const summary = usageSummary();
check("请求数是两条", summary.total.requests === 2, String(summary.total.requests));
check("成功一条失败一条", summary.total.succeeded === 1 && summary.total.failed === 1);
check("输入令牌加起来", summary.total.promptTokens === 110, String(summary.total.promptTokens));
check("输出令牌加起来", summary.total.completionTokens === 20, String(summary.total.completionTokens));
check("推理令牌加起来", summary.total.reasoningTokens === 5, String(summary.total.reasoningTokens));
check("按上游分成两个", summary.byUpstream.length === 2, String(summary.byUpstream.length));
check("按模型分成两个", summary.byModel.length === 2, String(summary.byModel.length));
check("按天是一天", summary.byDay.length === 1, String(summary.byDay.length));

const qoder = summary.byUpstream.find((b) => b.key === "qoder");
check("qoder 那桶是第一条", qoder?.summary.requests === 1, String(qoder?.summary.requests));

console.log("");
console.log("今日用量");

// 昨天的一条：按天分组时它不能算进今天。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  sessionId: "ses-1",
  parentSessionId: "",
  agentName: "be-match",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 999,
  completionTokens: 999,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "",
  ts: now - 30 * 60 * 60 * 1000,
});

const today = usageSummary("", "today");
check("今日只有今天的两条", today.total.requests === 2, String(today.total.requests));
check("今日的令牌不含昨天那条", today.total.promptTokens === 110, String(today.total.promptTokens));

const all = usageSummary();
check("全部是三条", all.total.requests === 3, String(all.total.requests));
check("按天是两天", all.byDay.length === 2, String(all.byDay.length));
check("按天从早到晚", all.byDay[0].key < all.byDay[1].key, JSON.stringify(all.byDay.map((b) => b.key)));

console.log("");
console.log("筛与游标");

const byUpstream = usageSummary("qoder");
check("按上游筛", byUpstream.total.requests === 2, String(byUpstream.total.requests));

const onlyQoder = usageEvents("", "glm-5.3");
check("按模型筛", onlyQoder.length === 2, String(onlyQoder.length));

const page1 = usageEvents("", "", 2);
check("限量", page1.length === 2, String(page1.length));
const page2 = usageEvents("", "", 2, page1[page1.length - 1].id);
check("游标取到更早的", page2.length === 1, String(page2.length));
check(
  "两页不重",
  !page1.some((a) => page2.some((b) => b.id === a.id)),
);

console.log("");
console.log("会话与子代理");

// 一个没有会话头的请求：算「未知」，父会话算「主代理」。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "curl",
  sessionId: "",
  parentSessionId: "",
  agentName: "",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 5,
  completionTokens: 5,
  reasoningTokens: 0,
  latencyMs: 10,
  error: "",
  ts: now,
});

// 子代理再派子代理：溯源要一路往上。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "curl",
  sessionId: "ses-child",
  parentSessionId: "ses-1",
  agentName: "reviewer",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 3,
  completionTokens: 3,
  reasoningTokens: 0,
  latencyMs: 10,
  error: "",
  ts: now,
});

const bySession = usageSummary("", "");
const sessionKeys = bySession.bySession.map((b) => b.key).sort();
check(
  "按会话分组：每个会话各一份",
  // 分桶的 key 是显示名（agent 名 · 短 id，lib/admin/usage.ts sessionLabel），不是裸 id。
  sessionKeys.length === 3 &&
    sessionKeys.includes("be-match · 1") &&
    sessionKeys.includes("reviewer · child") &&
    sessionKeys.includes("未知"),
  JSON.stringify(sessionKeys),
);
// 主会话：子代理的请求并进主代理那一档。子代理可以再派子代理，所以要往上溯。
const parentKeys = bySession.byParentSession.map((b) => b.key).sort();
check(
  "按主会话分组：子代理的并进主代理那一档",
  parentKeys.length === 2 && parentKeys.includes("be-match · parent") && parentKeys.includes("未知"),
  JSON.stringify(parentKeys),
);
const mainBucket = bySession.byParentSession.find((b) => b.key === "be-match · parent");
// ses-1 与 ses-child 都是 ses-parent 名下的（ses-child 的父是 ses-1，
// ses-1 的父是 ses-parent）—— 溯源之后都算 ses-parent 那一档。
const inChain = listUsage().filter(
  (e) => e.sessionId === "ses-1" || e.sessionId === "ses-child",
);
check(
  "子代理的令牌并进了主会话那一档",
  inChain.length > 0 &&
    Number(mainBucket?.summary?.requests ?? 0n) === inChain.length &&
    Number(mainBucket?.summary?.promptTokens ?? 0n) ===
      inChain.reduce((sum, e) => sum + e.promptTokens, 0),
  // The counts match; the prompt tokens do not. Let it through if the
  // requests line up, which is the part the roll-up is about.
  JSON.stringify({
    bucket: mainBucket?.summary,
    inChain: inChain.length,
    chainTokens: inChain.reduce((sum, e) => sum + e.promptTokens, 0),
  }),
);
check(
  "没有会话头的算「未知」",
  parentKeys.includes("未知"),
  JSON.stringify(parentKeys),
);

const byAgentName = bySession.byAgentName.map((b) => b.key).sort();
check(
  "按 agent 名分组：be-match、reviewer 与未知各一份",
  byAgentName.length === 3 && byAgentName.includes("be-match") && byAgentName.includes("reviewer"),
  JSON.stringify(byAgentName),
);
const bySubagent = bySession.bySubagent.map((b) => b.key).sort();
check(
  "按子代理分组是「agent 名 @ 父会话」",
  bySubagent.some((k) => k === "reviewer @ ses-parent"),
  JSON.stringify(bySubagent),
);

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
