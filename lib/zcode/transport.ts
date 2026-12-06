// lib/zcode/transport.ts — 调 ZCode 的模型端点。
//
// 上游说的是 Anthropic Messages 方言，路径是：
//
//   POST https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages
//
// 头跟官方 CLI 发的一样（docs/zcode/FINDINGS.md §3）：鉴权是两个头
// （authorization 与 x-api-key 都要），加上客户端自己的那些标识头。
// 请求体是 Anthropic 原生的，外加 ZCode 的两个字段：thinking 与
// output_config（思考档位），还有 metadata.user_id。

import { log } from "../core/log.ts";
import type { Json } from "../core/json.ts";
import crypto from "node:crypto";
import { configString } from "../system/config.ts";
import { AuthError } from "../account/credential.ts";
import { scrubForClient, scrubForLog } from "../core/log-scrub.ts";
import { withUpstreamStatus } from "../upstream/status.ts";
import { GatewayPageError, isGatewayPage } from "../upstream/gateway-page.ts";
import { zcodeBase, ZCODE_VERSION, loadSession, type ZcodeSession } from "./auth.ts";
import { matchZcodeModel, zcodeEffortFor } from "./models.ts";
import { toolNamesOf, zcodeSystem } from "./system.ts";

/** 模型端点。 */
export function zcodeMessagesUrl(): string {
  // 每次现拼：基址是派生量，求值期拼出来就等于把加载顺序钉成站点地址
  return `${zcodeBase()}/api/v1/zcode-plan/anthropic/v1/messages`;
}

/**
 * 账单域（领取、投放、客户端配置）报的那一版。
 *
 * 与模型请求的版本分开：那个是**模型请求**的指纹（动了会被上游当异常活动），
 * 这个是账单计划接口的版本。投放只认最新客户端报的那一版：旧版本号下
 * marketing/touch 回 0 条投放（账号有效也领不到），4.0.0 才有。领取与投放的
 * 请求形状在 3.18.2 → 4.0.0 之间一个字都没变，变的只有这个字符串。
 *
 * 放在这一处而不是 claim.ts：领取的头要用它，而头在这里 —— 反过来导入会成环
 * （claim.ts 已经导入这一层了）。claim.ts 仍然导出它（从那儿导入的旧调用不变）。
 */
export const ZCODE_CLAIM_APP_VERSION = configString("ZCODE_CLAIM_APP_VERSION", "4.0.0");

/** 客户端报的用户代理。 */
const USER_AGENT = `ZCode/${ZCODE_VERSION} ai-sdk/provider-utils/4.0.27 runtime/node.js/24`;

/**
 * 时区与语言：官方客户端报的是它自己机器的值（`Intl.DateTimeFormat().resolvedOptions()`），
 * 抓包那台是 Asia/Shanghai / zh-CN。网关跑在中国区，时区也是 Asia/Shanghai。
 */
const TIMEZONE = "Asia/Shanghai";

/**
 * 客户端报的语言。
 *
 * 来源只有一处常量：配置 ZCODE_CLIENT_LANGUAGE（进程环境变量
 * FACADE_ZCODE_CLIENT_LANGUAGE 优先，面板里写的设置次之）。
 *
 * 进程的语言环境**不**参与：官方客户端只有中文界面，进程跑在什么语言环境
 * 里都报 zh-CN —— 实测上游回的 language 也是 zh-CN，报别的语言只会让上游
 * 换一种渲染。默认值就是 zh-CN。
 */
export const ZCODE_CLIENT_LANGUAGE = configString("ZCODE_CLIENT_LANGUAGE", "zh-CN");

/**
 * 客户端身份：桌面端（Electron）在 Windows 上的样子。
 *
 * 这是从客户端自己落的 model IO 里取的真值（2026-10-26T13:45Z 一次成功的
 * start-plan 请求，`~/.zcode/cli/rollout/model-io-*.jsonl` 的 request.headers）。
 *
 * 以前这里报的是网关自己的真实情况（`process.platform` 拼出来的 linux-x64、
 * `os.release()` 拼出来的 WSL 内核版本、`Z Code@cli`），三处叠加等于在头上
 * 写「这条请求不是桌面端发的」。上游对这一点回的是 code 3012
 * 「request has been blocked due to unusual activity」。
 */
const CLIENT = {
  title: "Z Code@electron",
  platform: "win32-x64",
  osCategory: "windows",
  osVersion: "10.0.26300",
} as const;

/**
 * 客户端报的平台标识。
 *
 * 导出是因为**别处也要用它**：账单那些端点把 platform 放在 query 里，而
 * 逆向结论说「query 里的 platform 与 X-Platform 头必须一致」。两处各写一份
 * 字面量的话，改一处另一处不动就是静默不一致 —— 上游不一定报错，只是
 * 认不出这是同一个客户端。
 *
 * 这里导出的是 CLIENT.platform 本身（不是第三份副本）：改上面那个值，
 * 头与 query 一起变。
 */
export const ZCODE_CLIENT_PLATFORM = CLIENT.platform;

/**
 * 官方客户端发的头。
 *
 * 归因那几个头（x-request-id 之类）每次请求都不一样 —— 它们是给平台看
 * 这次请求从哪来的，不是凭据。
 */
/**
 * 模型请求的头。
 *
 * 与桌面端真值逐项对齐（见上 CLIENT）；**不带** `X-Device-Mid` —— 那一套
 * 更全的头是平台 API 与遥测用的。
 *
 * sessionId 是上游会话 id：客户端的会话 id 映射过来的（见 lib/upstream/upstream-session.ts），
 * 形状是 `session_` + 32 位 hex，跟官方一致。
 * 客户端没给会话 id 时就不发这个头 —— 官方那时候也不发。
 */
export function zcodeHeaders(
  session: ZcodeSession,
  opts: { sessionId?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    // 鉴权：两个头都要（官方设计文档 2026-07-01-anthropic-authorization-header.md）。
    authorization: `Bearer ${session.token}`,
    "x-api-key": session.token,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "mid-conversation-system-2026-04-07",
    "content-type": "application/json",
    "HTTP-Referer": zcodeBase(),
    "user-agent": USER_AGENT,
    "X-ZCode-App-Version": ZCODE_VERSION,
    "X-Title": CLIENT.title,
    "X-Release-Channel": "production",
    "X-Client-Language": ZCODE_CLIENT_LANGUAGE,
    "X-Client-Timezone": TIMEZONE,
    "X-ZCode-Agent": "glm",
    "X-Platform": CLIENT.platform,
    "X-Os-Category": CLIENT.osCategory,
    "X-Os-Version": CLIENT.osVersion,
    "x-request-id": crypto.randomUUID(),
    // 主会话与子代理都当 main（我们这边不区分）。
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": crypto.randomUUID(),
    // 桌面端每个请求都带这两个：query id 每次都换，来源是固定词。
    "x-query-id": crypto.randomUUID(),
    "x-zcode-query-source": "main_turn",
  };
  // 客户端没给会话 id 就不发这个头 —— 官方那时候也不发。
  if (opts.sessionId) headers["x-session-id"] = opts.sessionId;
  return headers;
}

/**
 * 平台 API 的头（额度那些）。
 *
 * 那一套比模型请求多一个 `X-Device-Mid`：少了它，billing/balance 答「参数
 * 错误」。模型请求那边**不发**它 —— 官方客户端的模型请求没有这个头。
 */
export function zcodePlatformHeaders(
  session: ZcodeSession,
  opts: { sessionId?: string } = {},
): Record<string, string> {
  return {
    ...zcodeHeaders(session, opts),
    "X-Device-Mid": session.deviceId ?? "",
  };
}

/**
 * 平台 API（billing/claim、client/configs）用的头。
 *
 * 与模型请求的头**不是**一套：官方客户端发这些请求时一个模型请求的头都不带
 * （x-api-key、anthropic-version、X-ZCode-Agent、x-zcode-session-type、
 * x-zcode-trace-id、x-query-id、x-zcode-query-source）—— 那套是模型请求
 * （glm 原生 agent / source server）专用的归因头，平台 API 走另一套基础头。
 *
 * 模型请求那边**一个都不能少**（少了上游回 3012），所以这里另起一个函数，
 * 不去动 zcodeHeaders()。
 *
 * 头的内容照官方客户端的请求逐项对齐：Bearer 一份（不叠 x-api-key，叠了上游
 * 回 401 空正文）、身份头那一套、还有设备标识（X-Device-Mid）。
 *
 * 验证码那两个头由调用方给：浏览器里跑出来的阿里云无感校验结果（一次性）
 * 与它自己的地域。上游没要求验证码时就不给这两个头。
 */
export function zcodePlatformApiHeaders(
  session: ZcodeSession,
  opts: { captchaVerifyParam?: string; captchaRegion?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    // 鉴权只有这一个头：官方客户端的 claim 请求只有 Bearer（没有 x-api-key）。
    authorization: `Bearer ${session.token}`,
    "content-type": "application/json",
    "HTTP-Referer": zcodeBase(),
    // 客户端报的版本是账单域那一版（模型请求那一版是另一个指纹）。
    "user-agent": `ZCode/${ZCODE_CLAIM_APP_VERSION}`,
    "X-ZCode-App-Version": ZCODE_CLAIM_APP_VERSION,
    "X-Title": CLIENT.title,
    "X-Release-Channel": "production",
    "X-Client-Language": ZCODE_CLIENT_LANGUAGE,
    "X-Client-Timezone": TIMEZONE,
    "X-Platform": CLIENT.platform,
    "X-Os-Category": CLIENT.osCategory,
    "X-Os-Version": CLIENT.osVersion,
    "x-request-id": crypto.randomUUID(),
  };
  // 设备标识：没有的会话不带这个头（官方那时候也不带）。
  const deviceId = session.deviceId ?? "";
  if (deviceId) headers["X-Device-Mid"] = deviceId;
  const param = String(opts.captchaVerifyParam ?? "").trim();
  if (param) {
    headers["X-Aliyun-Captcha-Verify-Param"] = param;
    const region = String(opts.captchaRegion ?? "").trim();
    if (region) headers["X-Aliyun-Captcha-Verify-Region"] = region;
  }
  return headers;
}

/**
 * 请求体：Anthropic 原生的那些，加上 ZCode 追加的。
 *
 * 思考档位怎么写是按模型名定的（客户端的 modelApiRules）：
 * GLM-5.3 写 `thinking: {type:"enabled"}` 加 `output_config: {effort}`，
 * 别的模型只写 `thinking: {type}` —— enabled 或 disabled，取决于档位。
 * `metadata.user_id` 是设备与会话的标识。
 *
 * `system` 换成 ZCode 风控认的那三段（见 ./system.ts）：调用方自己那份
 * 只能当第三段，原样多带一段就是第 4 段，上游回 405 + 3012。
 */
export function zcodeBody(
  body: Json,
  session: ZcodeSession,
  opts: { effort?: string; model?: string; sessionId?: string } = {},
): Json {
  const out: Json = { ...body };
  // Always three segments: the official two plus ours. The caller's own prompt
  // is inside the third — forwarding it as-is would either replace the
  // fingerprint or append a fourth segment, and both are 3012.
  out.system = zcodeSystem(body.system, toolNamesOf(body.tools));
  // 思考怎么发：按官方客户端的规则（config/provider/zcode-builtin.json 的
  // modelApiRules）：
  //
  //   glm-5.3 / glm-5.2  → thinking enabled + output_config.effort
  //   glm-5 / glm-5-turbo → 只写 thinking（没有 effort 这条轴，glm-5-turbo 还是
  //                         disabled）
  //
  // 目录里标了 reasoning 的就是能思考的，effort 跟着客户端的要求走
  // （官方那边没指定时是 medium）。
  //
  // 每个模型认的档位不一样（glm-5.3 是 low/high/max，glm-5.2 是 high/max），
  // 实测要的值不在清单里时上游也不给好脸色，所以先换成模型认的那个。
  //
  // efforts 为空的模型（glm-5.4 这类只认开/关的）不发 output_config：客户端对
  // 它们只写 thinking，多发的 effort 会被上游当请求参数错误（code 3001）。
  const entry = matchZcodeModel(String(opts.model ?? ""));
  const modelId = String(opts.model ?? "");
  const level = zcodeEffortFor(modelId, opts.effort ?? "medium");
  if (entry?.reasoning) {
    out.thinking = { type: "enabled" };
    if (entry.efforts.length) out.output_config = { effort: level };
    else delete out.output_config;
  } else {
    out.thinking = { type: "disabled" };
    delete out.output_config;
  }
  out.metadata = {
    ...(body?.metadata ?? {}),
    // JSON 字符串套 JSON（官方就是这么发的）。
    user_id: JSON.stringify({
      device_id: session.deviceId,
      account_uuid: "",
      // 跟 `x-session-id` 是同一个值（官方那边也是同一个）。
      session_id: opts.sessionId ?? "",
    }),
  };
  return out;
}

/**
 * 调上游。
 *
 * 401 是登录过期（zcode JWT 没有刷新通道，只能重登）；其它错误照原样报。
 */
export async function zcodeChat(
  body: Json,
  options: { effort?: string; providerId?: string; sessionId?: string } = {},
): Promise<{ response: Response; session: ZcodeSession }> {
  const session = loadSession(options.providerId);
  if (!session) {
    throw new AuthError(
      "zcode has no session",
      "ZCode 没有登录态。在面板上登录一次。",
      503,
    );
  }
  // The request headers live in one place: the log line reports the request id
  // that goes with this attempt, and that id is what the upstream files its own
  // answer under.
  const headers: Record<string, string> = {
    ...zcodeHeaders(session, { sessionId: options.sessionId }),
    accept: body.stream ? "text/event-stream" : "application/json",
  };
  // The model id that goes upstream: a log line without it cannot say which
  // model was refused.
  const model = String(body.model ?? "");
  const response = await fetch(zcodeMessagesUrl(), {
    method: "POST",
    headers,
    body: JSON.stringify(
      zcodeBody(body, session, {
        effort: options.effort,
        model: String(body.model ?? ""),
        sessionId: options.sessionId,
      }),
    ),
    signal: AbortSignal.timeout(300_000),
  });
  // The request id this attempt is filed under upstream, when the upstream
  // names one.
  const requestId = upstreamRequestId(response, headers["x-request-id"] ?? "");
  if (response.status === 401) {
    // The 401 body is only readable here: it does not go into the message, so
    // nobody outside this line sees what the upstream said.
    const text = await response.text().catch(() => "");
    logUpstreamAnswer({ status: 401, model, requestId, body: text });
    throw new AuthError(
      "zcode rejected the session",
      "ZCode 的登录过期了（它的令牌没有刷新通道）。在面板上重新登录。",
      401,
    );
  }
  if (!response.ok) {
    // Check before reading the body: a gateway page is not a failed API call
    // that a retry might turn into a success. The log below still gets the
    // upstream's raw text either way.
    const gatewayPage = await isGatewayPage(response);
    const text = await response.text().catch(() => "");
    // The body only rides in the hint; the log and the usage table carry the
    // message and nothing else. Why the upstream refused is visible in this one
    // line (the 405 case could not be investigated without it).
    logUpstreamAnswer({ status: response.status, model, requestId, body: text });
    if (gatewayPage) throw new GatewayPageError(response.status, text);
    throw withUpstreamStatus(
      new AuthError(
        `upstream HTTP ${response.status}`,
        // 客户端看到的是这一句：上游正文里可能带着账号标识，抹一遍再放上去。
        `ZCode 上游返回 ${response.status}：${scrubForClient(text, 300)}`,
        502,
      ),
      response.status,
    );
  }
  // The upstream sometimes answers 200 with a business code (an exhausted plan
  // is code 1005). That is not an answer.
  const peeked = await peekBusinessFailure(response, Boolean(body.stream));
  if (peeked.failure) {
    // This is the refusal that becomes a 402 on our side, and the upstream's
    // own words about it exist nowhere else: the hint carries them to the
    // client, the router logs the status. Without this line "the plan is
    // spent" and "refused for another reason" look the same in the logs.
    logUpstreamAnswer({
      status: response.status,
      model,
      requestId,
      body: peeked.peekedText,
      note: "业务错误",
    });
    throw peeked.failure;
  }
  // The upstream answered 200 and the body carries no content at all: the client
  // gets an empty answer and the log says nothing about it. What the upstream
  // actually said exists nowhere else, so it goes into the log here.
  if (response.status === 200 && isEmptyUpstreamAnswer(peeked.peekedText)) {
    logEmptyUpstreamAnswer({
      model,
      requestId,
      contentType: response.headers.get("content-type") ?? "",
      contentLength: response.headers.get("content-length") ?? "",
      body: peeked.peekedText,
    });
  }
  return { response: peeked.response, session };
}

/**
 * The upstream's answer, written to the log: status, model, request id, body.
 *
 * The body must not be dropped: the status alone cannot tell "the plan is
 * spent" from "refused for another reason" — both are 402, and only the body
 * says which one it was. The body is cut at 500 characters (an upstream
 * sometimes answers with a whole HTML error page) and scrubbed on the way in
 * (the body can carry account identifiers, tokens and cookies).
 *
 * The status is the upstream's own. `note` marks the ones where the upstream
 * answered 200 and put the failure in the body — without it the line reads
 * like a success.
 */
function logUpstreamAnswer(args: {
  status: number;
  model: string;
  requestId: string;
  body: string;
  note?: string;
}): void {
  const body = scrubForLog(args.body, 500);
  const requestId = args.requestId ? ` request_id=${args.requestId}` : "";
  const note = args.note ? `（${args.note}）` : "";
  log.warn(
    `[ZCODE] 上游 ${args.status}${note} model=${args.model || "(没有模型)"}${requestId} ${zcodeMessagesUrl()}：${body || "(空正文)"}`,
  );
}

/**
 * The upstream answered 200 but the answer carries no content: leave the scene
 * in the log.
 *
 * This path used to leave nothing at all — the client got an empty answer and
 * the log only had the 200. What the upstream actually said (an empty body? an
 * SSE stream with nothing but pings? a JSON shape we do not know?) exists
 * nowhere else, so the body rides into the log (scrubbed, and cut at 200
 * characters like the refusal line above).
 */
function logEmptyUpstreamAnswer(args: {
  model: string;
  requestId: string;
  contentType: string;
  contentLength: string;
  body: string;
}): void {
  const body = scrubForLog(args.body, 200);
  const requestId = args.requestId ? ` request_id=${args.requestId}` : "";
  const contentType = args.contentType || "(没有)";
  const contentLength = args.contentLength || "(没有)";
  log.warn(
    `[ZCODE] 上游 200 但答复是空的 model=${args.model || "(没有模型)"}${requestId} content-type=${contentType} content-length=${contentLength} 正文前 200 字符：${body || "(空正文)"}`,
  );
}

/**
 * Does the upstream's answer carry no content at all?
 *
 * "Empty" means: no business code and no content marker. In the Anthropic
 * dialect a content marker is a content_block_start / content_block_delta
 * frame, or a non-empty content / delta.
 */
function isEmptyUpstreamAnswer(text: string): boolean {
  // A business code is not an empty answer: it is a refusal, and it is logged
  // as one.
  if (businessFailure(text)) return false;
  // A body that was cut in half cannot be judged: the content may still be
  // further down. It does not produce this symptom either — the client sees
  // broken JSON, not an empty answer.
  if (isTruncatedJson(text)) return false;
  return !hasContentMarker(text);
}

/**
 * The body was cut in half: a JSON document that opens with "{" and does not
 * close with "}" is not a whole answer.
 */
function isTruncatedJson(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("{") && !trimmed.endsWith("}");
}

/**
 * The content markers of the Anthropic dialect.
 *
 * Matched with patterns instead of parsed: the body can be cut in half by the
 * network (a streaming upstream does that all the time) and a failed parse
 * must not flip the verdict — half an answer would read as empty and the log
 * would claim it.
 */
function hasContentMarker(text: string): boolean {
  if (!text) return false;
  // The frame types of a streaming answer.
  if (/content_block_(?:start|delta)/.test(text)) return true;
  // content is a non-empty array ...
  if (/"content"\s*:\s*\[\s*[^\]\s]/.test(text)) return true;
  // ... or a non-empty string.
  if (/"content"\s*:\s*"(?!")[^"]+/.test(text)) return true;
  // The delta carries text. The stop_reason of a message_delta is not content,
  // which is why the payload is matched instead of the delta itself.
  if (/"(?:text|thinking|partial_json|input_json)"\s*:\s*"(?!")[^"]+/.test(text)) return true;
  return false;
}

/**
 * The request id this attempt is filed under upstream.
 *
 * The id the upstream sends back wins: that is the one its own logs are filed
 * under. When it names none, the id we sent is used instead — that one is in
 * the upstream's request log too, so either way the line can be traced. Capped
 * so that a chatty upstream cannot pour a paragraph into the log.
 */
function upstreamRequestId(response: Response, sent: string): string {
  for (const name of ["x-request-id", "request-id", "x-trace-id"]) {
    const value = String(response.headers?.get?.(name) ?? "").trim();
    if (value) return value.slice(0, 128);
  }
  return sent.slice(0, 128);
}

/**
 * 业务错误：上游答 200，但 body 里是一个错误。
 *
 * 非流式时 body 是 JSON，流式时第一帧是同一个 JSON。两种都要在看之前把它
 * 认出来 —— 写给客户端之后就收不回来了。看过的字节要原样还给下游。
 *
 * 顺手带回读到的那一段正文（peekedText）：「答复是空的」这个判据只能用它 ——
 * 上游的正文读一次就够，为了判空再读一遍就是多读一遍流。
 */
async function peekBusinessFailure(
  response: Response,
  isStream: boolean,
): Promise<{ failure: AuthError | null; response: Response; peekedText: string }> {
  const body = response.body;
  if (!body) return { failure: null, response, peekedText: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const kept: Uint8Array[] = [];
  let text = "";
  let failure: AuthError | null = null;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    kept.push(value);
    text += decoder.decode(value, { stream: true });
    // JSON 错误是一整个对象，读到第一个「}」就够判断了。
    if (!isStream || text.includes("}")) {
      const found = businessFailure(text);
      if (found) {
        failure = found;
        break;
      }
      if (!isStream) break;
    }
  }

  if (failure) {
    await reader.cancel().catch(() => {});
    return { failure, response, peekedText: text };
  }

  const rest = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of kept) controller.enqueue(chunk);
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
      } catch {
        // 上游断了：下游会看到截断的流。
      }
      controller.close();
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return {
    failure: null,
    response: new Response(rest, { status: response.status, headers: response.headers }),
    peekedText: text,
  };
}

/** 把 body 里的业务码认出来：code 非 0 就是错误。 */
function businessFailure(text: string): AuthError | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let body: Json | null = null;
  try {
    body = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const code = Number(body?.code);
  if (!Number.isFinite(code) || code === 0) return null;
  const message = String(body?.msg ?? body?.message ?? "上游报了业务错误");
  if (code === 1005) {
    return new AuthError("zcode quota exceeded", `ZCode 的套餐额度用尽了：${scrubForClient(message, 300)}`, 402);
  }
  return new AuthError(
    `zcode business error ${code}`,
    `ZCode 上游报了错误（${code}）：${scrubForClient(message, 300)}`,
    502,
  );
}
