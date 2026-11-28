// lib/router/upstreams/policy/failure.ts — what a failure is, and what stays
// on the error.
//
// The classification (which failure it is), the wording the log uses, and the
// upstream's own truth (its status, its code, its body) live here: the retry
// loop, the settlement and the strategy all ask questions about the same error,
// and every one of them has to get the same answer.

import { AuthError } from "../../../credential.ts";
import { scrubForClient } from "../../../log-scrub.ts";
import {
  businessCodeOf,
  cooldownUntilOf,
  upstreamBodyOf,
  upstreamStatusOf,
  withBusinessCode,
  withCooldownUntil,
  withUpstreamBody,
  withUpstreamStatus,
} from "../../../upstream-status.ts";
import { errorTextOf, rateWaitedOf, type RateWaited } from "../../account-cooldown.ts";
import { ClientGoneError } from "../../deliver.ts";
import { classifyUpstreamError, describeUpstreamError, networkDetailOf } from "../../provider-selection.ts";
/**
 * 这个失败是限流吗。
 *
 * 分类说了算（见 classifyUpstreamError）：正文里有没有「每分钟 token 超限」
 * 那几个字是上游自己的说法，不是网关的判据 —— 上游说「限流」时它就是限流。
 */
export function isRateLimitFailure(error: unknown): boolean {
  return classifyUpstreamError(error).kind === "rate-limit";
}

/**
 * 「同一个账号上立刻再试一次」只有一份判据：classifyUpstreamError 的
 * `retrySameAccountNow`（见 lib/router/provider-selection.ts）。不再另列一张表 ——
 * 两张表总有不一致的一天，而那天的重试决定是说不清的。
 *
 * 它说是 true 的只有 5xx（server）与连接断掉（connection）：「这一次没成事」，
 * 隔几百毫秒多半就好了。其余都是 false，各有各的路：
 *
 *   - timeout：这一次等得太久了，再等一次只是再久一次。超时直接交回客户端，
 *     让它自己决定要不要重试（见 underPolicy 里不写冷却那一条）。
 *   - unreachable：主机名在 DNS 里查不到 —— 隔 300ms 再问一次还是查不到。
 *     它是**永久**的错，所以一次就结束；「没有别人可换就一直试到总时限」那条
 *     豁免也不适用于它（那个豁免是为「上游抽一下」设计的，重试一个不存在的
 *     主机抽不好任何东西）。
 *   - rate-limit 走等窗口那条路（等的是分钟级的窗口，不是几十毫秒）；
 *   - refused：上游回的是 HTML 网关错误页，不是它的 API —— 同一个端点再问一次
 *     还是那一页，不是抖动。一次就结束，让记账那一层记冷却、让策略换目标；重试
 *     它只会把客户端挂到总时限（refused 的 retrySameAccountNow 是 false）。
 *     quota / no-balance / credential 是账号真的接不了，再试一次也是一样的答复；
 *     request 是请求本身的问题，换谁都一样；unknown 说不清是什么，不猜。
 */
export function isTransientFailure(error: unknown): boolean {
  // 客户端已经走了：再打一次上游只是白花钱，答复也没人要，而且那次尝试的
  // 失败还会被记成账号的账（见 onAttempt 里 ClientGoneError 那一条）。
  if (error instanceof ClientGoneError) return false;
  return classifyUpstreamError(error).retrySameAccountNow;
}

/** 这个失败是「等太久了」吗。 */
function isTimeoutFailure(error: unknown): boolean {
  return classifyUpstreamError(error).kind === "timeout";
}

/** 这个失败是「上游把模型排进了队列」吗。 */
function isQueuedFailure(error: unknown): boolean {
  return classifyUpstreamError(error).kind === "queued";
}

/**
 * 这个失败的日志怎么说：不记冷却的两种原因分开写。
 *
 * 记不记账由 cooldownForFailure 定，这里只管把它的答案说成人话 —— 两处各判
 * 一遍就是同一个错两种待遇的来源。
 */
export function whyNotCooling(error: unknown): string {
  if (isTimeoutFailure(error)) return ", timed out, not cooling down";
  if (isQueuedFailure(error)) return ", the model is queued, not cooling down";
  if (rateWaitedOf(error)) return ", waited for the rate limit, not cooling down";
  return ", not cooling down";
}

/** 网络类失败的日志：光一个词说不出是哪儿不通。 */
const NETWORK_KINDS = new Set(["connection", "timeout", "unreachable"]);

/**
 * 这次失败的日志怎么说。
 *
 * 网络类失败只说得出一个词（connection、timeout、unreachable），而真正的原因
 * 在错误链的下一层（`getaddrinfo ENOTFOUND <那个主机>`）。日志里带上它，
 * 排查的人就不必再自己去查一次 DNS —— 2026-11-10 那次就是这样认错了对象：
 * 日志只写「connection」，而那个主机早就是 NXDOMAIN。
 */
export function describedForLog(error: unknown): string {
  const described = describeUpstreamError(error);
  if (!NETWORK_KINDS.has(classifyUpstreamError(error).kind)) return described;
  const detail = networkDetailOf(error);
  return detail ? `${described} ${detail}` : described;
}

/**
 * 把「等过了限流窗口」这个标记摘掉：这个失败要照常记冷却。
 *
 * 三回都等不到的时候用：那个账号确实被限住了，把它放下去一会儿是对的。
 */
export function withoutRateWaited<T extends object>(error: T): T {
  delete (error as T & RateWaited).rateWaited;
  return error;
}

/**
 * 上游自己的答复：状态码与正文。没有就是 null（那是网关自己编的错）。
 *
 * 正文只认上游自己的：传输层留在错误上的那份。网关自己写的那句话（qoder 的
 * 「删掉 session 文件后重启服务即可重新登录」、tokenrhythm 的「TokenRhythm
 * 上游返回 429：…」）不是上游的答复 —— 把它当上游的答复交给客户端，客户端
 * 看到的就是网关的话，排查时也会认错对象。传输层没留下正文时就是空正文：
 * 上游说了什么，客户端看不到（那不是答复的一部分）。
 */
export function upstreamAnswerOf(error: unknown): { status: number; body: string } | null {
  const status = upstreamSaidStatus(error);
  if (status === null) return null;
  return { status, body: upstreamBodyOf(error) ?? "" };
}

/**
 * 上游自己的答复，原样交给客户端。
 *
 * 状态码用上游那个（503 就是 503），正文用上游自己的那句话：网关自己编的
 * 「上游在冷却」会把上游真的发生了什么盖掉 —— 客户端拿到的答复要能看出上游
 * 说了什么，排查时也一样。
 *
 * 上游的状态与业务码仍留在错误上（keepUpstreamTruth）：路由层要靠它们分清
 * 「换个账号也许行」与「换谁都一样」。
 */
export function upstreamAnswerError(answered: { status: number; body: string }, original: unknown): AuthError {
  const error = new AuthError(
    `upstream HTTP ${answered.status}`,
    // 上游的正文原样交给客户端 —— 但先抹一遍：上游回显在 401/忙/风控正文里的
    // key 片段、cookie、邮箱、JWT 不该直达调用方。抹的规矩与日志那边是同一套
    // （见 lib/log-scrub.ts 的 scrubForClient），差别只有上限：客户端要看到上游
    // 说了什么，不是给一行日志留 200 字。
    scrubForClient(answered.body, 4000) || `上游返回 ${answered.status}。`,
    answered.status,
    answerTypeOf(answered.status),
  );
  // 上游说过的话，另放在客户端看不到的地方（客户端只拿 message 与 hint）。
  //
  // 传输层没把上游的正文留在错误上时，那些话就在原始错误里（MiniMax 的
  // 「您的限额将在 2026-10-30 07:55:44 重置」）。冷却那一步要读它来算恢复
  // 时刻（见 lib/router/account-cooldown.ts 的 errorTextOf）—— 客户端拿到的
  // 答复里不该混着网关的话，但记账要算得到。
  (error as { detail?: string }).detail = errorTextOf(original);
  // 上游说的「过多久再来」也跟着走：冷却要照上游说的那个时刻算，不是照固定的
  // 一分钟（那会把一个只限流一分钟的账号下线五分钟）。
  const until = cooldownUntilOf(original);
  if (until !== null) withCooldownUntil(error, until);
  return keepUpstreamTruth(error, original);
}

/**
 * 客户端看到的错误类型：跟着上游的状态走。
 *
 * 503 默认会被说成「凭据不对」（sendError 的老规矩），那对上游的 503 是错的
 * 说法：上游挂了不是网关的 key 不对。
 */
function answerTypeOf(status: number): string {
  if (status === 429) return "rate_limit_error";
  if (status === 402) return "usage_limit_error";
  return "api_error";
}

/**
 * 主机名解析不出来：客户端看到的那句话。
 *
 * Node 与 undici 自己的说法（`fetch failed`、`terminated`）既不是在说客户端的
 * 请求出了什么事，也不是它能处理的东西；真正的原因在 cause 里（`getaddrinfo
 * ENOTFOUND 那台主机`），那句话要原样带到眼前 —— 排查的人和客户端都靠它。
 *
 * 不是这一类就返回 null：别的失败自己会说话（上游的答复比网关编的一句话有用）。
 */
export function unreachableFailure(error: unknown): AuthError | null {
  if (classifyUpstreamError(error).kind !== "unreachable") return null;
  const detail = networkDetailOf(error);
  const shaped = new AuthError(
    "upstream host cannot be resolved",
    `上游的主机名解析不出来${detail ? `（${detail}）` : ""}：这个地址在 DNS 里查不到，` +
      "重试同一个地址没有意义。把地址改回可解析的主机之前，这个上游都用不了。",
    502,
  );
  return keepUpstreamTruth(shaped, error);
}

/**
 * 租户级错误：这个账号接不了这个请求，客户端也无从处理。
 *
 * 凭据被拒、配额打满 → 503（网关这边要处理的事）；额度用尽 → 402（客户端能
 * 动手：充值或者等额度）。上游的状态与原文写进提示里，排查时不用猜。
 */
export function tenantLevelFailure(
  error: unknown,
): { message: string; hint: string; status: number; type?: string } | null {
  const kind = classifyUpstreamError(error).kind;
  if (kind !== "credential" && kind !== "rate-limit" && kind !== "quota") return null;
  const status = upstreamSaidStatus(error);
  const code = businessCodeOf(error);
  const said = [
    status === null ? null : `上游 HTTP ${status}`,
    code === null ? null : `业务码 ${code}`,
  ].filter((part): part is string => part !== null);
  const because = said.length ? `（${said.join("，")}）` : "";
  // The client reads the type too. A refused credential keeps the type the
  // rest of the gateway uses for a credential problem (the 503 default),
  // and the two quota-ish ones say what they are.
  let type: string | undefined;
  if (kind === "rate-limit") type = "rate_limit_error";
  else if (kind === "quota") type = "usage_limit_error";
  // The code goes into the message too: a client that reads only
  // error.message still sees which failure it was.
  return {
    message: `upstream account cannot serve the request${because}`,
    hint:
      `网关侧的账号无法处理这个请求${because}：${upstreamDetail(error)}。` +
      (kind === "quota"
        ? "额度已用尽：充值或等额度恢复后即可重试。"
        : "凭据或配额属于网关侧，客户端无法处理；待网关更换账号或额度恢复后重试。"),
    // 额度用尽是 402：客户端看到的是「充值/等额度」。其余的租户级错误是网关
    // 自己的事，客户端处理不了，503。
    status: kind === "quota" ? 402 : 503,
    type,
  };
}

/**
 * 上游自己回过的状态，写进提示里。
 *
 * upstreamStatusOf 会退回到错误上的 status 字段：对 MiniMaxApiTenantError
 * 那是上游的状态（401/402/429），但 AuthError 的 status 是网关给客户端看的
 * 那个（502/503），把它当「上游回了什么」会写错。只有传输层明确放上去的
 * upstreamStatus 才是上游真的回过的状态。
 */
function upstreamSaidStatus(error: unknown): number | null {
  const status = upstreamStatusOf(error);
  if (status === null) return null;
  if (error instanceof AuthError && (error as { upstreamStatus?: unknown }).upstreamStatus === undefined) {
    return null;
  }
  return status;
}

/** 上游自己说的话：错误里的原文。 */
function upstreamDetail(error: unknown): string {
  if (error instanceof AuthError) return error.hint || error.message;
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

/**
 * 把上游的状态与业务码留在新错误上。
 *
 * 换了状态码之后，日志与分类器还要能看出真实发生了什么：上游 401 仍然是
 * 上游 401，不是网关的 503。
 */
export function keepUpstreamTruth<T extends object>(error: T, original: unknown): T {
  const status = upstreamStatusOf(original);
  if (status !== null) withUpstreamStatus(error, status);
  const code = businessCodeOf(original);
  if (code !== null) withBusinessCode(error, code);
  // 上游自己的正文也留着：客户端要看到的是上游的原话（见 upstreamAnswerError）。
  const body = upstreamBodyOf(original);
  if (body !== null) withUpstreamBody(error, body);
  return error;
}

/** 记账失败时那句话：短一点，日志里够用就行。 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}
