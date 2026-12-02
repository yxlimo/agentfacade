// test/route/upstream-status.ts — 传输层把上游自己的状态带在错误上。
//
//   node --experimental-strip-types test/route/upstream-status.ts
//
// 离线：假上游，不碰真平台，不花额度。
//
// 为什么要有这个：网关把上游的错误包成自己的错误，客户端看到的是网关的状态。
// 但路由要分清「请求本身的问题」（400/404，换一个账号也一样错）与「这个账号
// 接不了」（401/402/429/5xx，换一个也许行）。分清靠的是上游自己的状态码，
// 所以传输层必须把它带在错误上。
//
// 覆盖：
//   1. Qoder 老协议的 500 / 401：客户端拿到网关的 502/503，而上游的状态与正文进了日志；
//   2. WorkBuddy 的 400：上游的状态在错误上；
//   3. 上游的 400 判成「请求本身的问题」，不降级；
//   4. undici 的 body/headers 超时判成 timeout（不是 connection）。
//
// Qoder 的排队不在这里：它现在是老协议的告诉方式（200 的帧里一个错误帧），
// 认它、等它、据它记 busy 都在 test/core/qoder-legacy.ts 里查。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { legacyStatusErrorFrame } from "../shared/legacy-wire.ts";
import { captureLog } from "../shared/log-capture.ts";

import { check, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-status-"));
process.env.FACADE_DATA_DIR = tmp;


/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

let status = 400;
let body = "the request is wrong";

const server = http.createServer((req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

// Qoder 的地址是模块加载时读的，所以环境要先把地址换掉。
process.env.QODER_GLOBAL_LEGACY_BASE = `http://127.0.0.1:${port}`;
process.env.WORKBUDDY_CHAT_BASE = `http://127.0.0.1:${port}`;

/* ------------------------------------------------------------------ *
 * 假会话
 * ------------------------------------------------------------------ */

const { setSecret } = await import("../../lib/store/index.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("qoder");
ensureSimulatedPlatform("workbuddy-cn");
// 账号是表里的行：先建一行，凭据挂在它的 id 上，请求也带那个 id。
const qoderId = String(addAccount({ platform: "qoder" }).id);
const workbuddyId = String(addAccount({ platform: "workbuddy-cn" }).id);
if (!qoderId || !workbuddyId) throw new Error("账号没有建出来");

const now = Date.now();
const year = now + 365 * 24 * 3600 * 1000;

setSecret(`session:provider:${qoderId}`, "session", {
  schemaVersion: 1,
  region: "global",
  clientId: "test-client",
  accessToken: "dt-test-access-token",
  refreshToken: "drt-test-refresh-token",
  userId: "00000000-0000-0000-0000-000000000000",
  expiresAtMs: year,
  refreshExpiresAtMs: year,
  machineId: "00000000-0000-4000-8000-000000000000",
  machineToken: "test-machine-token",
  machineType: "test-machine-type",
  generation: 1,
  loginAtMs: now,
  refreshedAtMs: now,
});

setSecret(`session:provider:${workbuddyId}`, "session", {
  accessToken: "test-access-token",
  refreshToken: "test-refresh-token",
  uid: "test-uid",
  nickname: "test",
  domain: "www.workbuddy.cn",
  region: "cn",
  generation: 1,
  expiresAtMs: year,
  refreshExpiresAtMs: year,
  loginAtMs: now,
  refreshedAtMs: now,
});

const { legacyChatCompletion } = await import("../../lib/qoder/legacy.ts");
const { legacyWithRetry } = await import("../../lib/router/upstreams/qoder.ts");
const { workbuddyChat } = await import("../../lib/workbuddy/transport.ts");
const { upstreamBodyOf, upstreamStatusOf, upstreamTraceIdOf } = await import("../../lib/route/upstream-status.ts");
const { classifyUpstreamError, describeUpstreamError } = await import(
  "../../lib/router/provider-selection.ts"
);

/** 传输层抛出来的错误：网关的状态在上面。 */
interface TransportError extends Error {
  /** 给客户端看的状态码。 */
  status?: number;
}

/** 调一次，抓住错误。 */
async function caught(run: () => Promise<unknown>): Promise<TransportError | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * 跑一段代码，把它打出来的警告收下来。
 *
 * 上游为什么拒只留在日志里（hint 容器一重建就没了），所以日志本身要能查。
 */
async function warningsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const captured = captureLog({ methods: ["warn"] });
  try {
    await run();
  } catch {
    /* 错误由调用方自己抓 */
  } finally {
    captured.restore();
  }
  return captured.lines.warn;
}

/** 把这个生成器读完（错误照样抛出来）。 */
async function drain(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
}

/**
 * 按网关的样子问一次 Qoder：老协议那条路，正文是该编的码。
 *
 * 上游只答状态与正文，所以这里测的是「上游拒了之后网关怎么说」——
 * 编码与签名不是这个文件的事。
 */
function qoderLegacy(): Promise<Response> {
  return legacyChatCompletion(
    {
      messages: [{ role: "user", content: "hi" }],
      modelKey: "gmodel",
      displayName: "GLM-5.3",
      maxTokens: 32,
      reasoning: true,
    },
    { providerId: qoderId, region: "global" },
  );
}

console.log("");
console.log("Qoder：老协议上游的 500 与 401（状态与正文要进日志）");

// 上游为什么拒，只有正文里有，而日志与用量表只记 message。容器一重建，hint
// 就没了，所以这一行是唯一留得住的地方（2026-11-10 那次排查就卡在这里）。
for (const [code, said] of [
  [500, "internal server error"],
  [401, "token expired"],
] as const) {
  status = code;
  body = JSON.stringify({ error: said });
  const warnings = await warningsDuring(() => caught(() => qoderLegacy()));
  const error = await caught(() => qoderLegacy());
  check(`${code}：客户端拿到的是网关的 502`, error?.status === 502, String(error?.status));
  check(
    `${code}：打了 [UPSTREAM]`,
    warnings.some((w) => w.includes("[UPSTREAM]")),
    JSON.stringify(warnings),
  );
  check(
    `${code}：上游的状态留在了日志里`,
    warnings.some((w) => w.includes(String(code))),
    JSON.stringify(warnings),
  );
  check(
    `${code}：正文留在了日志里`,
    warnings.some((w) => w.includes(said)),
    JSON.stringify(warnings),
  );
  // 状态与正文要么都有要么都没有（见 upstream-status.ts 的 withUpstreamAnswer）：
  // 那个状态是客户端最终看到的那句答复的根据，而重试用尽后上游不会再答一遍。
  check(
    `${code}：正文跟着状态一起留在错误上`,
    upstreamBodyOf(error) === body,
    String(upstreamBodyOf(error)),
  );
}

console.log("");
console.log("Qoder：老协议帧里带的状态也带上那一帧自己的正文");

{
  // 真形状：一条 200 的流，第一帧的壳上写着 500（test/shared/legacy-wire.ts 的
  // legacyStatusErrorFrame）。那个状态与它自己那句话要一起留在错误上。
  status = 200;
  body = legacyStatusErrorFrame(500, "upstream frame failed", "500");
  const error = await caught(() => drain(legacyWithRetry(() => qoderLegacy(), 10_000, async () => {})));
  check("帧里的状态在错误上", upstreamStatusOf(error) === 500, String(upstreamStatusOf(error)));
  check(
    "帧自己的正文跟着状态一起在错误上",
    upstreamBodyOf(error) === JSON.stringify({ code: "500", message: "upstream frame failed" }),
    String(upstreamBodyOf(error)),
  );
  check("客户端拿到的是网关的 502", error?.status === 502, String(error?.status));
}

console.log("");
console.log("WorkBuddy：上游的 400");

{
  status = 400;
  body = "参数不对";
  const error = await caught(() =>
    workbuddyChat(
      { model: "hy3", messages: [{ role: "user", content: "hi" }] },
      { providerId: workbuddyId },
    ),
  );
  check("上游的状态在错误上", upstreamStatusOf(error) === 400, String(upstreamStatusOf(error)));
  check("客户端拿到的还是网关的 502", error?.status === 502, String(error?.status));
  const failure = classifyUpstreamError(error);
  check("400 是请求本身的问题", failure.degradable === false, failure.kind);
  check("日志里说的是 400", failure.status === 400, String(failure.status));
}

console.log("");
console.log("undici 的超时：body / headers 是「上游太久没回」");

/**
 * 复现 undici 抽掉连接时抛的形状。
 *
 * undici 不直接抛自己的错误，它抛 `TypeError("terminated")`，自己的错误放在
 * cause 里 —— 码在下一层，所以只造一层的话测不到真实路径。字段就是 undici
 * 错误的那三个（name、code、message），不编造其它形状。
 */
function terminatedBy(name: string, code: string, message: string): TypeError {
  return new TypeError("terminated", { cause: Object.assign(new Error(message), { name, code }) });
}

{
  // undici 默认 bodyTimeout 300s：上游 5 分钟没吐数据就是它（生产上 304.7s
  // 那次断流就是这种形状，当时被当成 unknown，既不降级也不冷却）。
  const error = terminatedBy("BodyTimeoutError", "UND_ERR_BODY_TIMEOUT", "Body Timeout Error");
  const failure = classifyUpstreamError(error);
  check("body timeout 判成 timeout", failure.kind === "timeout", failure.kind);
  check("body timeout 没有上游状态", failure.status === null, String(failure.status));
  check("body timeout 可降级（换账号也许能接）", failure.degradable === true, String(failure.degradable));
  check(
    "日志里写的是 timeout",
    describeUpstreamError(error) === "timeout",
    describeUpstreamError(error),
  );
}

{
  // 控制组：同一层同样长相，但码是连接类 —— 不能跟着一起变成 timeout。
  const error = terminatedBy("SocketError", "UND_ERR_SOCKET", "other side closed");
  const failure = classifyUpstreamError(error);
  check("socket 断开还是 connection", failure.kind === "connection", failure.kind);
  check(
    "日志里写的是 connection",
    describeUpstreamError(error) === "connection",
    describeUpstreamError(error),
  );
}

{
  const error = terminatedBy("HeadersTimeoutError", "UND_ERR_HEADERS_TIMEOUT", "Headers Timeout Error");
  const failure = classifyUpstreamError(error);
  check("headers timeout 判成 timeout", failure.kind === "timeout", failure.kind);
  check("headers timeout 没有上游状态", failure.status === null, String(failure.status));
}

const { accountFailure } = await import("../../lib/router/upstreams/policy/status.ts");

{
  // The no-balance answer keeps a trace id from any upstream, not only one error class
  const answer = accountFailure(
    Object.assign(new Error("no credit"), { status: 402, traceId: "trace-generic" }),
    { message: "no balance", hint: "recharge" }
  );
  const hint = (answer as unknown as { hint: string }).hint;
  check("no-balance answer carries a generic traceId", hint.includes("traceId=trace-generic"), hint);
}

{
  // The trace id is one string field on the error, not a vendor error class
  check("string traceId is read", upstreamTraceIdOf({ traceId: "trace-test" }) === "trace-test", "traceId");
  check("non-string traceId is ignored", upstreamTraceIdOf({ traceId: 42 }) === "", "coerced traceId");
  check("missing traceId is empty", upstreamTraceIdOf(new Error("no trace")) === "", "absent traceId");
}

/* ------------------------------------------------------------------ *
 * retry-after：头优先，其次正文里的语义
 * ------------------------------------------------------------------ */

console.log("");
console.log("retry-after：头优先，其次正文里的语义");

{
  const { retryAfterMs } = await import("../../lib/route/upstream-status.ts");

  /**
   * 线上真实那条：没有 retry-after 头，「多久以后」写在正文里。
   *
   * 这一条只用在单元里（真等三十秒的自测太慢）。
   */
  const ONLINE_BODY =
    '{"error":{"type":"server_error","message":"Upstream request failed: ' +
    '[prefill_cap_refused] the cell is at capacity; retry shortly (after 30 s)"}}';

  /** 一个只有头的答复。 */
  const withHeader = (retryAfter?: string): Response =>
    new Response("{}", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });

  check(
    "头说 5 秒、正文说 30 秒 → 取头的那 5 秒",
    retryAfterMs(withHeader("5"), "retry after 30 seconds") === 5_000,
    String(retryAfterMs(withHeader("5"), "retry after 30 seconds")),
  );
  check(
    "没有头 + 线上那条原文 → 30 秒",
    retryAfterMs(withHeader(), ONLINE_BODY) === 30_000,
    String(retryAfterMs(withHeader(), ONLINE_BODY)),
  );
  check(
    "没有头 + retry shortly (after 30 s) → 30 秒",
    retryAfterMs(withHeader(), "the cell is at capacity; retry shortly (after 30 s)") === 30_000,
    String(retryAfterMs(withHeader(), "the cell is at capacity; retry shortly (after 30 s)")),
  );
  check(
    "没有头 + Please retry in 45 seconds → 45 秒",
    retryAfterMs(withHeader(), "Please retry in 45 seconds") === 45_000,
    String(retryAfterMs(withHeader(), "Please retry in 45 seconds")),
  );
  check(
    "没有头 + try again in 20s → 20 秒",
    retryAfterMs(withHeader(), "try again in 20s") === 20_000,
    String(retryAfterMs(withHeader(), "try again in 20s")),
  );
  check(
    "没有头 + wait 30s → 30 秒",
    retryAfterMs(withHeader(), "wait 30s") === 30_000,
    String(retryAfterMs(withHeader(), "wait 30s")),
  );
  check(
    "没有头 + 请 30 秒后重试 → 30 秒",
    retryAfterMs(withHeader(), "请求过于频繁，请 30 秒后重试") === 30_000,
    String(retryAfterMs(withHeader(), "请求过于频繁，请 30 秒后重试")),
  );
  check(
    "没有头 + 正文里只有错误码与模型名 → 没有时间",
    retryAfterMs(withHeader(), '{"error":{"code":3001,"message":"model 4.5 is overloaded"}}') === null,
    String(retryAfterMs(withHeader(), '{"error":{"code":3001,"message":"model 4.5 is overloaded"}}')),
  );
  check(
    "没有头 + 说的是两小时 → 读不懂（null）",
    retryAfterMs(withHeader(), "retry after 2 hours") === null,
    String(retryAfterMs(withHeader(), "retry after 2 hours")),
  );

  // 没有「重试」意思的句子不是等待窗口：那是超时文案。
  //
  // 读出来的秒数会被写进冷却表：一句普通英文把账号关掉半小时，那不是上游的
  // 意思。
  const notRetry: [string, string][] = [
    ["超时文案", "Request timed out after 30 seconds"],
    ["凭据过期", "the key expires in 30 minutes"],
    ["任务完成", "the job completes in 30 seconds"],
    ["等太久（超过一分钟）", "wait 2 minutes for the model to load"],
  ];
  for (const [name, body] of notRetry) {
    const got = retryAfterMs(withHeader(), body);
    check(`没有头 + ${name} → 没有时间（null）`, got === null, String(got));
  }

  // 头里的值不受一分钟那个上限约束：等不等是 policy 的事。
  check(
    "头说 120 秒 → 读出来还是 120 秒（上限是 policy 判的）",
    retryAfterMs(withHeader("120"), "") === 120_000,
    String(retryAfterMs(withHeader("120"), "")),
  );
}

/* ------------------------------------------------------------------ *
 * 两个 kind：上游 429 的原话都要到得了客户端
 * ------------------------------------------------------------------ */

console.log("");
console.log("两个 kind：上游的原话都到得了客户端（只修一家会露出来）");

{
  const { AuthError } = await import("../../lib/account/credential.ts");
  const { upstreamBodyOf, withUpstreamStatus } = await import("../../lib/route/upstream-status.ts");
  const { upstreamStatusError, runWithRetries } = await import("../../lib/router/upstreams/policy.ts");
  const { minimaxRejection } = await import("../../lib/router/upstreams/minimax.ts");

  /** 上游正文里那句话：断言客户端拿到的是上游自己的话。 */
  const UPSTREAM_MARK = "TOO MANY REQUESTS FROM UPSTREAM";

  /** 上游拒的时候答的那份正文：它必须原样到客户端手上。 */
  const text = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: UPSTREAM_MARK },
  });
  /** 上游这份答复（带它自己说的「过一秒再来」，好让放弃重试那条路走得快）。 */
  const upstreamAnswer = (status: number): Response =>
    new Response(text, { status, headers: { "content-type": "application/json", "retry-after": "1" } });

  /** 重试用尽之后客户端拿到的 hint —— 客户端能看到的就只有这一条。 */
  const answerHint = async (error: unknown): Promise<string> => {
    try {
      await runWithRetries(
        { id: "1" },
        "test",
        async (): Promise<never> => {
          throw error;
        },
        { sleep: async () => {} },
      );
      return "";
    } catch (e) {
      const hint = (e as { hint?: unknown }).hint;
      return typeof hint === "string" ? hint : "";
    }
  };

  // 两家两种做法：MiniMax 在适配器里自己造错误，其余几家走 policy 的
  // upstreamStatusError。两条路都要留住上游的原话，只修一家就是留了一半。
  const built: { name: string; error: object }[] = [
    { name: "minimax", error: await minimaxRejection(upstreamAnswer(429)) },
    { name: "zcode / tokenrhythm / 开放平台", error: upstreamStatusError(429, text, "ZCode ", 1000) },
  ];

  for (const one of built) {
    check(
      `${one.name}：错误上留着的是上游那份原文`,
      upstreamBodyOf(one.error) === text,
      String(upstreamBodyOf(one.error)),
    );
  }

  for (const one of built) {
    const hint = await answerHint(one.error);
    check(`${one.name}：客户端拿到的 hint 是上游那句原话`, hint.includes(UPSTREAM_MARK), hint.slice(0, 200));
  }

  // 控制组：只有状态、没有正文的错误。这时候 hint 才是网关自己编的那一句 ——
  // 没有这一条，「hint 里有原话」也可能只是因为网关自己把正文拼进去了。
  {
    const shaped = withUpstreamStatus(new AuthError("upstream HTTP 429", "", 502), 429);
    const hint = await answerHint(shaped);
    check("控制组：没有正文时客户端看到的是网关编的那句", hint === "上游返回 429。", hint);
  }

  /* ---------------------------------------------------------------- *
   * 另外一家：错误在传输层里造（workbuddy）
   * ---------------------------------------------------------------- */


  /** 抛出来的那个错：这几家都是抛，不是返回 Response。 */
  const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
      return null;
    } catch (e) {
      return e;
    }
  };

  const askedBody = { model: "test-model", messages: [{ role: "user", content: "say ok" }] };

  // workbuddy：重试用尽之后的 429（这一条最要紧：客户端是等过三个窗口才拿到它
  // 的），以及拒凭据的 401。
  {
    status = 429;
    body = text;
    const refused = await thrownBy(() =>
      workbuddyChat(askedBody, { providerId: workbuddyId, stream: false }),
    );
    check(
      "workbuddy：429 的错误上留着上游那份原文",
      upstreamBodyOf(refused) === text,
      String(upstreamBodyOf(refused)),
    );
    const hint = await answerHint(refused);
    check("workbuddy：客户端拿到的 hint 是上游那句原话", hint.includes(UPSTREAM_MARK), hint.slice(0, 200));
  }

  {
    status = 401;
    body = JSON.stringify({ code: "UNAUTHORIZED", message: UPSTREAM_MARK });
    const refused = await thrownBy(() =>
      workbuddyChat(askedBody, { providerId: workbuddyId, stream: false }),
    );
    check(
      "workbuddy：401 的错误上留着上游那份原文",
      String(upstreamBodyOf(refused) ?? "").includes(UPSTREAM_MARK),
      String(upstreamBodyOf(refused)),
    );
  }
}

server.close();
// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
