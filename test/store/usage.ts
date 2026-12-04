// test/store/usage.ts — 用量事件这条线：怎么算令牌、怎么落库、怎么读回来。
//
//   node --experimental-strip-types test/store/usage.ts
//
// 覆盖的是用量统计最容易写错的地方：上游各家的 usage 字段怎么归一化成令牌、
// 分几次报的 usage 怎么合起来、一条请求落库之后读回来是什么样子、过期记录
// 怎么被丢掉。
//
// 面板那一侧（合计、分组、时间窗、游标翻页）归 test/admin/usage.ts：那里的
// 断言验的是 lib/admin/usage.ts 的分组口径，不是库这一层。
//
// 离线：临时数据目录，不起服务，不发请求。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-check-"));
process.env.FACADE_DATA_DIR = tmp;

const {
  listUsage,
  pruneUsage,
  recordUsage,
  localDay,
  clearUsage,
  maxTotals,
  usageTotals,
} = await import("../../lib/store/usage.ts");
const { closeStore } = await import("../../lib/store/index.ts");

function clear(): void {
  clearUsage();
}

console.log("");
console.log("上游报的 usage 怎么算成令牌");

const openai = usageTotals({ prompt_tokens: 100, completion_tokens: 20 });
check("OpenAI 的输入就是 prompt_tokens", openai.promptTokens === 100, String(openai.promptTokens));
check("OpenAI 的输出是 completion_tokens", openai.completionTokens === 20, String(openai.completionTokens));

// Anthropic 把输入拆成三处：没命中缓存的、缓存读到的、缓存写进去的。
const anthropic = usageTotals({
  input_tokens: 7,
  output_tokens: 22,
  cache_read_input_tokens: 197,
  cache_creation_input_tokens: 0,
  output_tokens_details: { thinking_tokens: 18 },
});
check("Anthropic 的输入要加上缓存读到的", anthropic.promptTokens === 204, String(anthropic.promptTokens));
check("Anthropic 的输出是 output_tokens", anthropic.completionTokens === 22, String(anthropic.completionTokens));
check("推理令牌在 output_tokens_details 里", anthropic.reasoningTokens === 18, String(anthropic.reasoningTokens));

const openaiDetails = usageTotals({
  prompt_tokens: 100,
  completion_tokens: 20,
  completion_tokens_details: { reasoning_tokens: 5 },
});
check("OpenAI 的推理令牌在 completion_tokens_details 里", openaiDetails.reasoningTokens === 5);

check("没有 usage 是 0", usageTotals(null).promptTokens === 0);
check("什么都没有是 0", usageTotals({}).completionTokens === 0);

console.log("");
console.log("分几次报的 usage 要合起来");

// Anthropic 的流：message_start 报 0，message_delta 报 7 + 缓存读到的 197。
let merged = maxTotals(null, usageTotals({ input_tokens: 0, output_tokens: 0 }));
merged = maxTotals(
  merged,
  usageTotals({ input_tokens: 7, output_tokens: 22, cache_read_input_tokens: 197 }),
);
check("输入合起来是 204", merged.promptTokens === 204, String(merged.promptTokens));
check("输出合起来是 22", merged.completionTokens === 22, String(merged.completionTokens));

// 两种口径不能重复算：message_start 报 204，message_delta 报 7+197。
const twoWays = maxTotals(
  maxTotals(null, usageTotals({ input_tokens: 204, output_tokens: 0 })),
  usageTotals({ input_tokens: 7, output_tokens: 22, cache_read_input_tokens: 197 }),
);
check("两种口径不重复算", twoWays.promptTokens === 204, String(twoWays.promptTokens));

// 累计上报的：取大的那个。
const cumulative = maxTotals(
  usageTotals({ prompt_tokens: 50 }),
  usageTotals({ prompt_tokens: 120 }),
);
check("累计上报取大的", cumulative.promptTokens === 120, String(cumulative.promptTokens));

console.log("");
console.log("记一条请求");

clear();
const now = Date.now();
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

let events = listUsage();
check("记下一条", events.length === 1, String(events.length));
check("令牌原样存着", events[0].promptTokens === 100 && events[0].completionTokens === 20);
check("推理令牌单独存", events[0].reasoningTokens === 5);
check("今天是哪天", events[0].day === localDay(now), events[0].day);
check("id 是库里的序号", events[0].id > 0);

console.log("");
console.log("失败的请求也记");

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

events = listUsage();
check("两条了", events.length === 2, String(events.length));
check("新的在前", events[0].upstreamId === "minimax");
check("失败的那条带着原因", events[0].error === "upstream said no", events[0].error);

console.log("");
console.log("会话与父会话落库");

// 上面那条失败请求带着父会话：读回来的时候父子关系原样存着。
const stored = listUsage();
check(
  "事件里存着会话与父会话",
  stored.some((e) => e.sessionId === "ses-1" && e.parentSessionId === "ses-parent"),
  JSON.stringify(stored.map((e) => [e.sessionId, e.parentSessionId])),
);
check(
  "事件里存着 agent 名",
  stored.some((e) => e.agentName === "be-match"),
  JSON.stringify(stored.map((e) => e.agentName)),
);

console.log("");
console.log("丢掉太老的");

// 昨天的一条：它不属于今天，但也不老到该被丢。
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

// 两百天前的一条：该被丢。
recordUsage({
  upstreamId: "qoder",
  upstreamModel: "old",
  agentModel: "old",
  agent: "pi",
  sessionId: "ses-1",
  parentSessionId: "",
  agentName: "be-match",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 1,
  completionTokens: 1,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "",
  ts: now - 200 * 24 * 60 * 60 * 1000,
});
const removed = pruneUsage(90);
check("丢掉了那条", removed === 1, String(removed));
check("剩下的还在", listUsage().length === 3, String(listUsage().length));

console.log("");
console.log("会话名");

clear();
// The read-back of each stored row is the assertion: a dropped write or a
// literal "undefined" cannot pass
const sessionNameRow = {
  upstreamId: "qoder",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  parentSessionId: "",
  agentName: "",
  client: "qoder",
  ok: true,
  status: 200,
  promptTokens: 1,
  completionTokens: 1,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "",
};
recordUsage({ ...sessionNameRow, sessionId: "ses-named", sessionName: "fix-login" });
recordUsage({ ...sessionNameRow, sessionId: "ses-unnamed" });
const namedEvent = listUsage().find((e) => e.sessionId === "ses-named");
check("写进去读回来：库里那一行是 fix-login", namedEvent?.sessionName === "fix-login", JSON.stringify(namedEvent?.sessionName));
const unnamedEvent = listUsage().find((e) => e.sessionId === "ses-unnamed");
check("不传 sessionName：库里那一行是空串", unnamedEvent?.sessionName === "", JSON.stringify(unnamedEvent?.sessionName));

/* ------------------------------------------------------------------ *
 * 记下的「模拟客户端」是模拟端的名字，不是上游的 id
 * ------------------------------------------------------------------ */

// 一家上游可以有多个账号、多个平台 id（Qoder 的中国区与国际区），但模拟端
// 只有一个：用量表里的 client 写的是它的名字，upstream_id 记的才是上游的 id。
section("用量表里的「模拟客户端」");

clear();
recordUsage({
  upstreamId: "qoder-cn",
  upstreamModel: "glm-5.3",
  agentModel: "glm-5.3",
  agent: "pi",
  sessionId: "s1",
  parentSessionId: "",
  agentName: "",
  // 模拟端的名字：Qoder 的中国区与国际区是同一个模拟端。
  client: "Qoder",
  ok: true,
  status: 200,
  promptTokens: 1,
  completionTokens: 1,
  reasoningTokens: 0,
  latencyMs: 1,
  error: "",
});

const clientEvents = listUsage();
check("记下一条", clientEvents.length === 1, String(clientEvents.length));
check("模拟客户端是 Qoder", clientEvents[0]?.client === "Qoder", String(clientEvents[0]?.client));
check(
  "模拟客户端与上游 id 是两回事",
  clientEvents[0]?.client !== clientEvents[0]?.upstreamId,
  `${clientEvents[0]?.client} vs ${clientEvents[0]?.upstreamId}`,
);

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
