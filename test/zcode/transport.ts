// test/zcode/transport.ts — ZCode 的请求头（跟官方桌面端 4.0 对）与上游拒了之后的日志。
//
//   node --experimental-strip-types test/zcode/transport.ts
//
// 离线：不问 ZCode。日志那半用进程内的假上游，不花任何额度。
//
// 第一半（请求头）依据是客户端自己落的 model IO（真值样本）：
//
//   ~/.zcode/cli/rollout/model-io-<sessionId>.jsonl
//   2026-10-26T13:45Z 一次成功的 start-plan 请求（account:bigmodel-start-plan，
//   GLM-5.3-Flash）的 request.headers。
//
// 2026-10-26 之前这份测试对的是官方源码里的 `buildCliZCodeSourceHeaders`
// （Z Code@cli / process.platform / os.release()），那套值报的是网关自己的
// 运行环境，不是桌面端的样子，上游用 code 3012 回它。
//
// 头少一个、多一个、或者每次都换的那些，平台那边看得见。
//
// 第二半（上游拒了之后的日志）钉住的是：
//   1. a refusal puts the upstream's own body into the log, together with the
//      status, the model and the request id;
//   2. the body is cut at 500 characters — the head is there, the tail is not;
//   3. a token inside the body is not in the log;
//   4. the business refusal (a 200 carrying a code) is logged the same way —
//      that is the one that becomes a 402 on our side, and it used to be the
//      one with no body in the logs at all;
//   5. the judgement did not move: the upstream status is still the upstream
//      status and the client still sees the same status as before;
//   6. a 200 whose answer carries no content at all is logged too — that path
//      used to leave nothing behind — with the upstream's own body, the model,
//      the request id, the content type and the content length;
//   7. a normal answer does not get that line, and the bytes the upstream sent
//      still reach the client unchanged.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ZcodeSession } from "../../lib/zcode/auth.ts";
import type { Json } from "../../lib/core/json.ts";
import { check, section, finish } from "../shared/harness.ts";

// ZCode 的会话那一层在求值期就读配置，所以库会在导入期打开。给它自己的数据
// 目录：默认目录在别的机器上可能不可写（也会把运维的那一份库打开）。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-transport-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { startFakeUpstream } = await import("../shared/fake-upstream.ts");

// One answer at a time; the fake upstream records what it was asked for.
let upstreamStatus = 402;
let upstreamBody = "";
let upstreamHeaders: Record<string, string> = { "content-type": "application/json" };
const fake = await startFakeUpstream(() => ({
  status: upstreamStatus,
  body: upstreamBody,
  headers: upstreamHeaders,
}));

// The transport reads its base URL when the module is loaded, so set it first.
process.env.ZCODE_BASE_URL = fake.url;

// 动态导入：静态 import 先于模块体跑，那时数据目录与上游地址还没定下来。
const { zcodeHeaders, zcodePlatformHeaders, zcodeBody, ZCODE_MESSAGES_URL, zcodeChat } = await import(
  "../../lib/zcode/transport.ts"
);
const { setZcodeCapabilities, zcodeModelsInUse, zcodeEffortFor, ZCODE_MODELS } = await import(
  "../../lib/zcode/models.ts"
);
const { zcodeCatalogModels } = await import("../../lib/catalog/catalog-models.ts");
const { captureLog } = await import("../shared/log-capture.ts");
const { upstreamStatusOf } = await import("../../lib/route/upstream-status.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { setSecret } = await import("../../lib/store/index.ts");
const { sessionId } = await import("../../lib/zcode/auth.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");

const session: ZcodeSession = {
  token: "jwt_test",
  provider: "zai",
  deviceId: "11111111-2222-3333-4444-555555555555",
  generation: 1,
  loginAtMs: Date.now(),
  expiresAtMs: Date.now() + 3600_000,
};

/** 官方桌面端那套头（model IO 真值）。 */
const OFFICIAL = [
  "authorization",
  "x-api-key",
  "anthropic-version",
  "anthropic-beta",
  "content-type",
  "HTTP-Referer",
  "user-agent",
  "X-ZCode-App-Version",
  "X-Title",
  "X-Release-Channel",
  "X-Client-Language",
  "X-Client-Timezone",
  "X-ZCode-Agent",
  "X-Platform",
  "X-Os-Category",
  "X-Os-Version",
  "x-request-id",
  "x-zcode-session-type",
  "x-zcode-trace-id",
  "x-query-id",
  "x-zcode-query-source",
];

/** 官方桌面端的会话 id 形状。 */
const SESSION_ID = "session_37e3b015e79c2c05045cacd79a105500";

console.log("");
console.log("模型请求的头：就是官方那套");

{
  const headers = zcodeHeaders(session, { sessionId: SESSION_ID });
  const names = Object.keys(headers);
  for (const name of OFFICIAL) {
    check(`有 ${name}`, names.includes(name), names.join(","));
  }
  const extra = names.filter((n) => !OFFICIAL.includes(n) && n !== "x-session-id");
  check("没有多余的头", extra.length === 0, extra.join(","));
  check("没有 X-Device-Mid", !("X-Device-Mid" in headers), Object.keys(headers).join(","));
}

console.log("");
console.log("头的值");

{
  const headers = zcodeHeaders(session, { sessionId: SESSION_ID });
  check("两个鉴权头都是 jwt", headers["authorization"] === "Bearer jwt_test" && headers["x-api-key"] === "jwt_test", headers["authorization"]);
  check("时区跟官方抓包一样", headers["X-Client-Timezone"] === "Asia/Shanghai", headers["X-Client-Timezone"]);
  check("user-agent 是 4.0 带后缀的形状", headers["user-agent"] === "ZCode/4.0.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24", headers["user-agent"]);
  check("版本头是 4.0.0", headers["X-ZCode-App-Version"] === "4.0.0", headers["X-ZCode-App-Version"]);
  check("anthropic-beta 是官方值", headers["anthropic-beta"] === "mid-conversation-system-2026-04-07", headers["anthropic-beta"]);
  check("报的是桌面端的平台", headers["X-Platform"] === "win32-x64", headers["X-Platform"]);
  check("报的是 Windows", headers["X-Os-Category"] === "windows", headers["X-Os-Category"]);
  check("报的是 Windows 版本", /^10\.0\.\d+$/.test(headers["X-Os-Version"]), headers["X-Os-Version"]);
  check("标题是桌面端", headers["X-Title"] === "Z Code@electron", headers["X-Title"]);
  check("会话类型是 main", headers["x-zcode-session-type"] === "main", headers["x-zcode-session-type"]);
  check("查询来源是 main_turn", headers["x-zcode-query-source"] === "main_turn", headers["x-zcode-query-source"]);
  check("query id 是 uuid", /^[0-9a-f-]{36}$/.test(headers["x-query-id"]), headers["x-query-id"]);
  check("会话 id 是给的那个", headers["x-session-id"] === SESSION_ID, headers["x-session-id"]);
}

console.log("");
console.log("归因头每次请求都不一样，会话 id 不是");

{
  const a = zcodeHeaders(session, { sessionId: "same" });
  const b = zcodeHeaders(session, { sessionId: "same" });
  check("请求 id 每次不同", a["x-request-id"] !== b["x-request-id"]);
  check("trace id 每次不同", a["x-zcode-trace-id"] !== b["x-zcode-trace-id"]);
  check("会话 id 是稳定的", a["x-session-id"] === b["x-session-id"], `${a["x-session-id"]} vs ${b["x-session-id"]}`);
}

console.log("");
console.log("客户端没给会话 id：那个头就不发");

{
  const headers = zcodeHeaders(session);
  check("没有 x-session-id", !("x-session-id" in headers), Object.keys(headers).join(","));
}

console.log("");
console.log("平台 API 多一个设备头");

{
  const headers = zcodePlatformHeaders(session);
  check("额度那种请求带设备号", headers["X-Device-Mid"] === session.deviceId, String(headers["X-Device-Mid"]));
  check("其余的一样", headers["authorization"] === "Bearer jwt_test");
}

console.log("");
console.log("body 里的 metadata");

{
  const body = zcodeBody({ model: "GLM-5.3-Flash", messages: [] } as Json, session, {
    effort: "high",
    model: "GLM-5.3-Flash",
    sessionId: SESSION_ID,
  });
  const raw = String((body as Json)["metadata"]?.["user_id"] ?? "");
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* not JSON */
  }
  check("user_id 是 JSON 字符串套 JSON", parsed !== null, raw);
  check("带设备号", parsed?.["device_id"] === session.deviceId, String(parsed?.["device_id"]));
  check("带会话 id", parsed?.["session_id"] === SESSION_ID, String(parsed?.["session_id"]));
  check("账号 uuid 是空的（官方就是这样）", parsed?.["account_uuid"] === "", String(parsed?.["account_uuid"]));
  check("glm-5.3 开着思考", (body as Json)["thinking"]?.["type"] === "enabled", JSON.stringify((body as Json)["thinking"]));
  check("思考档位写进 output_config", (body as Json)["output_config"]?.["effort"] === "high", JSON.stringify((body as Json)["output_config"]));
}

console.log("");
console.log("思考怎么发：按目录里的标记（官方 zcode-builtin.json 的 modelApiRules）");

{
  // GLM-5.3：官方规则 —— enabled + effort（它只认 low / high / max）。
  const body = zcodeBody({ model: "GLM-5.3", messages: [] } as Json, session, { model: "GLM-5.3" });
  check("GLM-5.3 开着思考", (body as Json)["thinking"]?.["type"] === "enabled", JSON.stringify((body as Json)["thinking"]));
  check(
    "GLM-5.3 的档位换成它认的",
    (body as Json)["output_config"]?.["effort"] === "high",
    JSON.stringify((body as Json)["output_config"]),
  );
}

{
  // 不在目录里的模型：不发思考（上游反正不让用）。
  const body = zcodeBody({ model: "GLM-5.2", messages: [] } as Json, session, { model: "GLM-5.2" });
  check("目录外的模型不思考", (body as Json)["thinking"]?.["type"] === "disabled", JSON.stringify((body as Json)["thinking"]));
  check("目录外的模型没有 output_config", (body as Json)["output_config"] === undefined, JSON.stringify((body as Json)["output_config"]));
}

{
  // GLM-5.4：只认开/关，没有 low/high/max 这条轴 —— 只写 thinking，不发
  // output_config（多发的 effort 上游按请求参数错误处理，code 3001）。
  const body = zcodeBody({ model: "GLM-5.4", messages: [] } as Json, session, { model: "GLM-5.4" });
  check("GLM-5.4 开着思考", (body as Json)["thinking"]?.["type"] === "enabled", JSON.stringify((body as Json)["thinking"]));
  check("GLM-5.4 没有 output_config", (body as Json)["output_config"] === undefined, JSON.stringify((body as Json)["output_config"]));
}

{
  // 同一个模型，客户端硬要一个档位时也不发 output_config：它没有档位轴。
  const body = zcodeBody({ model: "GLM-5.4", messages: [] } as Json, session, {
    effort: "high",
    model: "GLM-5.4",
  });
  check(
    "GLM-5.4 被要档位也不发 output_config",
    (body as Json)["output_config"] === undefined,
    JSON.stringify((body as Json)["output_config"]),
  );
}

{
  // 客户端要了档位就用它（官方没指定时是 medium）。
  const body = zcodeBody({ model: "GLM-5.3-Flash", messages: [] } as Json, session, {
    effort: "low",
    model: "GLM-5.3-Flash",
  });
  check("客户端的档位照用", (body as Json)["output_config"]?.["effort"] === "low", JSON.stringify((body as Json)["output_config"]));
}

console.log("");
console.log("路径");

{
  check("路径是官方那一套", ZCODE_MESSAGES_URL.endsWith("/api/v1/zcode-plan/anthropic/v1/messages"), ZCODE_MESSAGES_URL);
}

console.log("");
console.log("平台说的权益决定公布哪些模型");

{
  // 这个账号的额度接口只给了这两个 capabilities —— 5.2 与 Turbo 上游回 3006。
  setZcodeCapabilities(["model:glm-5.3", "model:glm-5.3-flash"]);
  const ids = zcodeModelsInUse().map((m) => m.id);
  check("只公布权益里有的", ids.join(",") === "GLM-5.3,GLM-5.3-Flash", ids.join(","));
  check("5.2 不在目录里", !ids.includes("GLM-5.2"), ids.join(","));
  check("Turbo 不在目录里", !ids.includes("GLM-5-Turbo"), ids.join(","));
}

{
  // 权益只剩 5.4 时，目录里就只剩 5.4 —— 5.3 与 5.3-Flash 在上游回 3006，
  // 公布出去只会让 agent 选到用不了的模型。
  setZcodeCapabilities(["model:glm-5.4"]);
  const ids = zcodeModelsInUse().map((m) => m.id);
  check("权益只有 glm-5.4 时只公布 GLM-5.4", ids.join(",") === "GLM-5.4", ids.join(","));
}

{
  // 目录里的 5.4：context/output 填实测值（不是客户端兜底），没有档位轴。
  const entry = ZCODE_MODELS.find((m) => m.id === "GLM-5.4");
  check("目录里有 GLM-5.4", entry !== undefined, ZCODE_MODELS.map((m) => m.id).join(","));
  check("context 是实测值 1000000", entry?.context === 1_000_000, String(entry?.context));
  check("output 是实测值 131072", entry?.output === 131_072, String(entry?.output));
  check("没有档位轴", entry?.efforts.length === 0, JSON.stringify(entry?.efforts));
  check("能思考", entry?.reasoning === true, String(entry?.reasoning));
  const published = zcodeCatalogModels(ZCODE_MODELS).find((m) => m.id === "GLM-5.4");
  check("公布的 5.4 没有 effortOptions", published !== undefined && !("effortOptions" in published), JSON.stringify(published));
  check(
    "公布的 5.4 带着实测 context/output",
    published?.contextWindow === 1_000_000 && published?.maxOutputTokens === 131_072,
    JSON.stringify(published),
  );
  // 有档位的模型仍然公布档位（别把这一条一起改坏）。
  const fiveThree = zcodeCatalogModels(ZCODE_MODELS).find((m) => m.id === "GLM-5.3");
  check("GLM-5.3 仍然公布 effortOptions", JSON.stringify(fiveThree?.effortOptions) === '["low","high","max"]', JSON.stringify(fiveThree));
}

{
  // 一个都对不上时不要把目录清空。
  setZcodeCapabilities(["model:some-new-model"]);
  check("对不上就退回整个目录", zcodeModelsInUse().length === ZCODE_MODELS.length, String(zcodeModelsInUse().length));
  check("整个目录是三个模型", ZCODE_MODELS.length === 3, String(ZCODE_MODELS.length));
}

console.log("");
console.log("思考档位换成模型认的");

{
  check("flash 认 low", zcodeEffortFor("GLM-5.3-Flash", "low") === "low");
  check("flash 不认 medium，往深处靠", zcodeEffortFor("GLM-5.3-Flash", "medium") === "high");
  check("flash 认 max", zcodeEffortFor("GLM-5.3-Flash", "max") === "max");
  check("glm-5.3 也只认 low/high/max", zcodeEffortFor("GLM-5.3", "minimal") === "low");
}
/* ------------------------------------------------------------------ *
 * 上面是请求头与 body；下面是被拒之后上游正文要落进日志。
 * ------------------------------------------------------------------ */

/** 抛出来的那个错误：这里只读它身上的那几格。 */
interface CaughtError {
  status?: number;
  upstreamStatus?: number;
  message?: string;
}

async function caught(run: () => Promise<unknown>): Promise<CaughtError | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e as CaughtError;
  }
}

ensureSimulatedPlatform("zcode");

const year = Date.now() + 365 * 24 * 3600 * 1000;
const account = addAccount({ platform: "zcode", alias: "upstream log check" });
if (!account.ok || !account.id) throw new Error(`ZCode account not created: ${JSON.stringify(account)}`);
const accountId = account.id;
setSecret(sessionId(accountId), "session", {
  token: "test-only-jwt-token",
  provider: "zai",
  deviceId: "00000000-0000-4000-8000-000000000000",
  generation: 1,
  expiresAtMs: year,
});

/**
 * 打一次上游，把日志行与抛出的错误一起拿回来。
 *
 * 抓的是 log.warn（上游的拒绝都记在那儿），按 `[ZCODE]` 挑出那一行。
 */
async function ask(options: { stream?: boolean } = {}): Promise<{
  line: string;
  lines: string[];
  error: CaughtError | null;
  answer: string;
}> {
  const capture = captureLog({ methods: ["warn"] });
  const got: { response?: Response } = {};
  const error = await caught(async () => {
    const out = await zcodeChat(
      {
        model: "glm-5.3",
        messages: [{ role: "user", content: "hi" }],
        stream: options.stream === true,
      },
      { providerId: accountId },
    );
    got.response = out.response;
    return out;
  });
  const lines = capture.lines.warn.slice();
  const line = lines.find((one) => one.includes("[ZCODE]")) ?? "";
  capture.restore();
  // The bytes the upstream sent must reach the client unchanged.
  const answer = got.response ? await got.response.text() : "";
  return { line, lines, error, answer };
}

/** 日志行里正文那一段（分隔符是全角冒号，URL 里没有）。 */
function loggedBody(line: string): string {
  const at = line.indexOf("：");
  return at < 0 ? "" : line.slice(at + 1);
}

/* ------------------------------------------------------------------ *
 * 1. HTTP 402: the body, the model and the request id are in the log
 * ------------------------------------------------------------------ */
section("HTTP 402: the upstream's body, the model and the request id are logged");

{
  upstreamStatus = 402;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({
    code: 1005,
    msg: "ZC-MARKER-PLAN-SPENT",
    access_token: "zc-secret-token-must-not-be-logged",
  });
  const before = fake.requests.length;
  const { line, error } = await ask();
  const sent = fake.requests[before]?.headers["x-request-id"] ?? "";
  check("a [ZCODE] line was written", line !== "", line);
  check("the status is in the line", line.includes("402"), line);
  check("the model's id is in the line", line.includes("model=glm-5.3"), line);
  check("the request id we sent is in the line", Boolean(sent) && line.includes(sent), line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-PLAN-SPENT"), line);
  check("the token in the body is not", !line.includes("zc-secret-token-must-not-be-logged"), line);
  check("the upstream status is still 402", upstreamStatusOf(error) === 402, String(upstreamStatusOf(error)));
  check("the client still sees 502", error?.status === 502, String(error?.status));
}

/* ------------------------------------------------------------------ *
 * 2. A long body: only the first 500 characters are logged
 * ------------------------------------------------------------------ */
section("A long body: the log keeps the first 500 characters");

{
  upstreamStatus = 402;
  upstreamHeaders = { "content-type": "text/plain" };
  upstreamBody = `ZC-MARKER-HEAD ${"z".repeat(700)} ZC-MARKER-TAIL`;
  const { line } = await ask();
  const logged = loggedBody(line);
  check("the head of the body is there", logged.includes("ZC-MARKER-HEAD"), logged.slice(0, 60));
  check("the tail is not", !logged.includes("ZC-MARKER-TAIL"), logged.slice(-60));
  check("the body is cut at 500 characters", logged.length === 500, String(logged.length));
}

/* ------------------------------------------------------------------ *
 * 3. The business refusal: a 200 carrying a code
 * ------------------------------------------------------------------ */
section("A business code in a 200: the body is logged too (this is the 402 on our side)");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({ code: 1005, msg: "ZC-MARKER-BUSINESS-QUOTA" });
  const { line, error } = await ask();
  check("a [ZCODE] line was written", line !== "", line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-BUSINESS-QUOTA"), line);
  check("the line says it was a business error", line.includes("业务错误"), line);
  check("the model's id is in the line", line.includes("model=glm-5.3"), line);
  check("the client still sees 402", error?.status === 402, String(error?.status));
}

/* ------------------------------------------------------------------ *
 * 4. The request id the upstream names wins over the one we sent
 * ------------------------------------------------------------------ */
section("The upstream's own request id is the one that is logged");

{
  upstreamStatus = 402;
  upstreamHeaders = { "content-type": "application/json", "x-request-id": "zc-upstream-request-id-1" };
  upstreamBody = JSON.stringify({ code: 402, msg: "ZC-MARKER-WITH-UPSTREAM-ID" });
  const { line } = await ask();
  check(
    "the upstream's request id is in the line",
    line.includes("request_id=zc-upstream-request-id-1"),
    line,
  );
}

/* ------------------------------------------------------------------ *
 * 5. A 401 is logged the same way
 * ------------------------------------------------------------------ */
section("HTTP 401: the body is logged the same way");

{
  upstreamStatus = 401;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({ error: { message: "ZC-MARKER-SESSION-EXPIRED" } });
  const { line, error } = await ask();
  check("the upstream's body is in the line", line.includes("ZC-MARKER-SESSION-EXPIRED"), line);
  check("the status is in the line", line.includes("401"), line);
  check("the client still sees 401", error?.status === 401, String(error?.status));
}


/* ------------------------------------------------------------------ *
 * 6. A 200 whose answer has no content at all: the upstream's own body
 *    goes into the log (this path used to leave nothing at all)
 * ------------------------------------------------------------------ */
section("A 200 with no content in the answer: the upstream's body is logged");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "text/event-stream" };
  upstreamBody = [
    "event: ping",
    'data: {"type":"ping","marker":"ZC-MARKER-EMPTY-PING","access_token":"zc-secret-token-must-not-be-logged"}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    "",
  ].join("\n");
  const before = fake.requests.length;
  const { line, lines, answer } = await ask({ stream: true });
  const sent = fake.requests[before]?.headers["x-request-id"] ?? "";
  check("a [ZCODE] line was written", line !== "", line);
  check("the line says the answer was empty", line.includes("上游 200 但答复是空的"), line);
  check("the model's id is in the line", line.includes("model=glm-5.3"), line);
  check("the request id we sent is in the line", Boolean(sent) && line.includes(sent), line);
  check("the content type is in the line", line.includes("content-type=text/event-stream"), line);
  check("the content length is in the line", line.includes("content-length="), line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-EMPTY-PING"), line);
  check("the token in the body is not", !line.includes("zc-secret-token-must-not-be-logged"), line);
  check(
    "the upstream's bytes still reach the client",
    answer.includes("ZC-MARKER-EMPTY-PING"),
    answer.slice(0, 80),
  );
  check("only that one line was written", lines.length === 1, lines.join(" | "));
}

/* ------------------------------------------------------------------ *
 * 7. A normal streaming answer: no such line, and the bytes are untouched
 * ------------------------------------------------------------------ */
section("A normal streaming answer: no empty-answer line, the bytes are unchanged");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "text/event-stream" };
  upstreamBody = [
    "event: content_block_start",
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    "",
    "event: content_block_delta",
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
    "",
    "event: message_stop",
    'data: {"type":"message_stop"}',
    "",
  ].join("\n");
  const { line, lines, answer } = await ask({ stream: true });
  check(
    "no empty-answer line was written",
    !lines.some((one) => one.includes("上游 200 但答复是空的")),
    lines.join(" | "),
  );
  check("no [ZCODE] line at all", line === "", line);
  check("the answer is not empty", answer.includes('"text":"hello"'), answer.slice(0, 120));
}

/* ------------------------------------------------------------------ *
 * 8. A normal non-streaming answer: no such line either
 * ------------------------------------------------------------------ */
section("A normal non-streaming answer: no empty-answer line");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({
    id: "msg_zc_normal",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "hello" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
  });
  const { line, lines, answer } = await ask();
  check(
    "no empty-answer line was written",
    !lines.some((one) => one.includes("上游 200 但答复是空的")),
    lines.join(" | "),
  );
  check("no [ZCODE] line at all", line === "", line);
  check("the answer reaches the client", answer.includes('"text":"hello"'), answer.slice(0, 120));
}

/* ------------------------------------------------------------------ *
 * 9. A 200 with an empty body: the line says the body was empty
 * ------------------------------------------------------------------ */
section("A 200 with an empty body: the line says the body was empty");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = "";
  const { line, lines, error, answer } = await ask();
  check("a [ZCODE] line was written", line !== "", line);
  check("the line says the answer was empty", line.includes("上游 200 但答复是空的"), line);
  check("the line says the body was empty", line.includes("(空正文)"), line);
  check("the client still gets the 200", !error, String(error));
  check("the client gets the empty body", answer === "", JSON.stringify(answer));
  check("only that one line was written", lines.length === 1, lines.join(" | "));
}

/* ------------------------------------------------------------------ *
 * 10. A 200 with an empty content array: the same line
 * ------------------------------------------------------------------ */
section("A 200 with an empty content array: the same line");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({
    id: "msg_zc_empty",
    marker: "ZC-MARKER-EMPTY-CONTENT",
    type: "message",
    role: "assistant",
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 0 },
  });
  const { line } = await ask();
  check("a [ZCODE] line was written", line !== "", line);
  check("the line says the answer was empty", line.includes("上游 200 但答复是空的"), line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-EMPTY-CONTENT"), line);
}

/* ------------------------------------------------------------------ *
 * 11. A body that was cut in half cannot be judged: no line
 * ------------------------------------------------------------------ */
section("A body cut in half: nothing is claimed about it");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = '{"id":"msg_zc_cut","type":"message","role":"assistant"';
  const { line, lines } = await ask();
  check(
    "no empty-answer line was written",
    !lines.some((one) => one.includes("上游 200 但答复是空的")),
    lines.join(" | "),
  );
  check("no [ZCODE] line at all", line === "", line);
}

/* ------------------------------------------------------------------ *
 * 业务码：上游用 200 带一个业务码回，那不是答复
 *
 * 额度用尽（code 1005）对我们是 402，别的业务码是 502；正常答复原样透传。
 * ------------------------------------------------------------------ */

section("ZCode 的业务码");

{
  upstreamStatus = 200;
  upstreamHeaders = { "content-type": "application/json" };
  upstreamBody = JSON.stringify({ code: 1005, msg: "exceed quota limit" });
  let thrown: { status?: number; hint?: string } | null = null;
  try {
    await zcodeChat({ model: "GLM-5.3-Flash", max_tokens: 16, messages: [] }, { providerId: accountId });
  } catch (e) {
    thrown = e as { status?: number; hint?: string };
  }
  check("额度用尽会抛错，不会当成答复", thrown !== null, "没抛");
  check("状态是 402", thrown?.status === 402, String(thrown?.status));
  check("提示里说额度用尽", String(thrown?.hint ?? "").includes("额度用尽"), String(thrown?.hint));

  upstreamBody = JSON.stringify({ code: 1007, msg: "something else" });
  thrown = null;
  try {
    await zcodeChat({ model: "GLM-5.3-Flash", max_tokens: 16, messages: [] }, { providerId: accountId });
  } catch (e) {
    thrown = e as { status?: number; hint?: string };
  }
  check("别的业务码也抛错", thrown !== null, "没抛");
  check("状态是 502", thrown?.status === 502, String(thrown?.status));

  upstreamBody = JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] });
  const ok = await zcodeChat({ model: "GLM-5.3-Flash", max_tokens: 16, messages: [] }, { providerId: accountId });
  check("正常答复不抛错", ok?.response?.status === 200, String(ok?.response?.status));
  const answer = await ok.response.json();
  check("答复原样透传", answer?.content?.[0]?.text === "ok", JSON.stringify(answer));
}

await fake.close();
fs.rmSync(DATA_DIR, { recursive: true, force: true });

finish();
