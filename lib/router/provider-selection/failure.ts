// lib/router/provider-selection/failure.ts — what a failure means
//
// The account that cannot serve the request hands it to the next one, but a
// request that is wrong does not: another account would fail the same way
//
// The network cause chain is read next door (network.ts) and comes back as one
// of the words below

import { businessCodeOf, upstreamStatusOf } from "../../route/upstream-status.ts";
import { GatewayPageError } from "../../route/upstream-gateway-page.ts";
import { networkReason } from "./network.ts";

/* ------------------------------------------------------------------ *
 * What a failure means
 * ------------------------------------------------------------------ */

/**
 * Every word the classifier can say about a failure
 *
 * The union is closed on purpose: a new word must get a resend verdict below
 */
export type UpstreamFailureKind =
  | "refused"
  | "queued"
  | "model"
  | "quota"
  | "rate-limit"
  | "no-balance"
  | "credential"
  | "timeout"
  | "server"
  | "request"
  | "unreachable"
  | "connection"
  | "pre-commit-silence"
  | "unknown";

/** The words in the union, so a verdict key missing at runtime can be caught */
export const FAILURE_KINDS = [
  "refused",
  "queued",
  "model",
  "quota",
  "rate-limit",
  "no-balance",
  "credential",
  "timeout",
  "server",
  "request",
  "unreachable",
  "connection",
  "pre-commit-silence",
  "unknown",
] as const satisfies readonly UpstreamFailureKind[];

type MissingFailureKind = Exclude<UpstreamFailureKind, (typeof FAILURE_KINDS)[number]>;
const allKindsListed: [MissingFailureKind] extends [never] ? true : never = true;
const finiteKindUnion: string extends UpstreamFailureKind ? never : true = true;
void allKindsListed;
void finiteKindUnion;

/**
 * Whether the caller should resend the whole request
 *
 * A different question from retrySameAccountNow: a rate-limited account cannot take
 * another attempt right now, but the caller coming back later may well succeed
 */
export const CALLER_RESEND_BY_KIND: Record<UpstreamFailureKind, boolean> = {
  server: true,
  connection: true,
  timeout: true,
  "rate-limit": true,
  "pre-commit-silence": true,
  refused: false,
  credential: false,
  quota: false,
  "no-balance": false,
  model: false,
  request: false,
  queued: false,
  unreachable: false,
  unknown: false,
};
/**
 * The codes that mean the account cannot serve the request.
 *
 * MiniMax's open platform puts its own code in the answer — sometimes in a
 * 200, in `base_resp.status_code` — so the HTTP status alone does not say
 * whether the account is out of credit or the request is wrong.
 */
const ACCOUNT_CODES: Record<number, UpstreamFailureKind> = {
  1002: "rate-limit", // 请求频率超限
  1004: "credential", // 未授权
  1008: "quota", // 余额不足
  1310: "rate-limit", // 限额到了，重置时间写在正文里
  2049: "credential", // 无效的 API Key
  2053: "quota", // 积分不足
  2056: "quota", // 超出 M Plan 资源限制
  2062: "rate-limit", // 超出 M Plan 速率限制
  2067: "quota", // 套餐额度已用完
};

/** The codes that mean the request itself is wrong: another account fails too. */
const REQUEST_CODES: Record<number, UpstreamFailureKind> = {
  2013: "request", // 参数错误
  2022: "request", // 模型不存在或无权使用
  // WorkBuddy 的渠道校验：请求不是官方客户端发来的。它认的是**模拟端的
  // 指纹**，跟哪个账号无关 —— 换一个 WorkBuddy 账号也是这个错，所以不降级、
  // 不冷却（2026-11-02，作者复查发现：同一个 11128，走 400 那条路是「请求
  // 本身的问题」，走 200 那条路却成了「上游挂了」，两条路的处理不一样）。
  11128: "request",
};

/** The codes the other platforms use, in their own words. */
const NAMED_CODES: Record<string, { degradable: boolean; kind: UpstreamFailureKind }> = {
  quota_exceeded: { degradable: true, kind: "quota" }, // 墨点不够
  rate_limit_exceeded: { degradable: true, kind: "rate-limit" }, // 超 RPM/TPM
  insufficient_balance: { degradable: true, kind: "no-balance" },
  invalid_api_key: { degradable: true, kind: "credential" },
  api_key_disabled: { degradable: true, kind: "credential" },
  user_disabled: { degradable: true, kind: "credential" },
  whitelist_required: { degradable: true, kind: "credential" },
  invalid_request_error: { degradable: false, kind: "request" },
  model_not_available: { degradable: false, kind: "request" },
  invalid_model_error: { degradable: false, kind: "request" },
  not_found: { degradable: false, kind: "request" },
  // 七牛云: 这个模型不在这把 key 的商品分组里。key 本身是好的 —— 换账号
  // （除非它有别的分组）也是一样的结果，所以这是请求的问题，不是账号的。
  model_group_access_denied: { degradable: false, kind: "model" },
};

/**
 * The codes that mean the model is not in this key's group.
 *
 * 七牛云's 403 `model_group_access_denied`: the key is fine, but the model is
 * not in the product group this key was sold with. The platform's own
 * `/v1/models` is wider than what the key can use — that is the platform's
 * business, not ours to fix.
 */
const MODEL_GROUP_CODES = new Set(["model_group_access_denied"]);

/**
 * The codes that mean the model itself is throttled.
 *
 * 七牛云's free models (`*-free`) have their own rate limit: the body says
 * 「Too many requests for this free model」. That limit is on the model, not on
 * the account — another account would be throttled the same way, and the
 * account's paid models are still fine.
 */
const FREE_MODEL_RATE_LIMIT_CODES = new Set(["rate_limit_exceeded_error", "rate_limit_exceeded"]);

/** What a failure says about the account that produced it. */
export interface UpstreamFailure {
  /** Can the next account serve the request instead? */
  degradable: boolean;
  /** The status the upstream sent, when it sent one. */
  status: number | null;
  /** A short word for the log. */
  kind: UpstreamFailureKind;
  /**
   * Router's question: does an immediate retry on the same account make sense?
   *
   * `retrySameAccountNow` only answers whether trying this account again right now is
   * worth it — it does not answer whether to come back after a wait
   * (rate-limit windows, cooldowns and the client's own timeout decision each
   * have their own path)
   */
  retrySameAccountNow: boolean;

  /**
   * Caller's question: should the caller resend the whole request?
   * This is the x-should-retry header, not the router's same-account retry
   */
  callerShouldResend: boolean;
}

function classifiedFailure(
  kind: UpstreamFailureKind,
  status: number | null,
  degradable: boolean,
  retrySameAccountNow: boolean,
): UpstreamFailure {
  return { degradable, status, kind, retrySameAccountNow, callerShouldResend: CALLER_RESEND_BY_KIND[kind] };
}
/**
 * Is this failure the candidate's fault?
 *
 * The account moves on when it cannot serve the request: the service is down
 * or too slow, the quota is full, the money is gone, the credential is
 * refused. A request that is wrong does not move on — another account would
 * answer the same way.
 */
export function isDegradableUpstreamError(error: unknown): boolean {
  return classifyUpstreamError(error).degradable;
}

/**
 * Should this failure be resent to the same upstream, as-is?
 *
 * One place decides: the classification. A silence before the answer starts is the
 * only failure that gets this treatment — the upstream is healthy, that one
 * connection is stuck (a slow model, not a broken platform), so the same request
 * goes out again on the same upstream. Switching upstream would pay for the same
 * prompt twice and would replace a tool call that is already open.
 */
export function isSameUpstreamResend(error: unknown): boolean {
  const failure = classifyUpstreamError(error);
  return failure.kind === "pre-commit-silence" && failure.retrySameAccountNow;
}

/**
 * Is this failure "the account has no money left"?
 *
 * That is the hook of expiry_first: the account whose balance runs out first
 * takes the request, and when the upstream says it has no credit, the next
 * one by the fresh scan takes over.
 *
 * Two generic answers say this: status 402 and business code 1008
 * Both mean the account cannot pay for the request, whatever the upstream
 */
export function isNoBalanceFailure(error: unknown): boolean {
  if (upstreamStatusOf(error) === 402) return true;
  // 1008 is the upstream's own code for an exhausted balance
  return businessCodeOf(error) === 1008;
}

/** What a failure says about the account that produced it. */
export function classifyUpstreamError(error: unknown): UpstreamFailure {
  const status = upstreamStatusOf(error);
  // The response was not the upstream's API at all. The error type is the only
  // criterion: an HTML gateway page can arrive with any status, so deciding
  // here by status would misclassify the next vendor's page.
  if (error instanceof GatewayPageError) {
    return classifiedFailure("refused", error.upstreamStatus, true, false);
  }
  // The upstream parked the model in a queue and waiting it out did not help.
  //
  // Degradable: another target has its own queue, and this one being full says
  // nothing about that one. Not the account's fault either, so it is not put
  // aside (see cooldownForFailure): a cooldown takes the account's *other*
  // models down with it, and those were never queued.
  //
  // No status: the queue answer arrives inside a 200 stream, so the upstream
  // never sent one. The 429 the client finally sees is the gateway's own
  // answer, not the upstream's.
  if (isQueued(error)) return classifiedFailure("queued", null, true, false);
  // 提交点之前就静默了：上游一个字节都没答出来 —— 要么等首字等到超时，
  // 要么开了 tool_call、参数还没来就停了。
  // 上游本身是健康的 —— 卡住的是那一条连接（模型负载高），不是账号或平台。
  // 所以它不可降级（换一个上游既要把同一段上下文重新算一遍，也会把已经开始的
  // 工具调用换掉），但值得立刻重发：同一条请求、同一个上游，通常这一次就过了。
  // 也没有状态码：上游根本没回过状态。
  //
  // 外面看不到这个 degradable：重发那一层（resendSameUpstream）把预算用完的它换成
  // 504 的超时，那时这一轮的总时限也到了，不会再去换目标。所以「绝不换上游」在真实
  // 链路上是靠预算限住的，degradable 这一格是契约的一部分（别的调用点抛到外层时的
  // 判决），用例在分类那一节钉住它的值。
  if (isPreCommitSilence(error)) return classifiedFailure("pre-commit-silence", null, false, true);
  // The platform's own code says more than the status does.
  const code = businessCodeOf(error);
  // 「这个免费模型被限流」：换账号没用（限的是模型），也不该把整个账号下线
  // （别的模型还好好的）。所以它既不降级也不冷却 —— 与分组拒绝同一类。
  if (isFreeModelRateLimit(error)) return classifiedFailure("model", status, false, false);
  const byCode = code === null ? null : classifyBusinessCode(code);
  if (byCode) return classifiedFailure(byCode.kind, status, byCode.degradable, false);
  // 「模型不在这个 key 的分组里」：信封里没解出这个码时，正文里写着也算。
  // 状态码这时是 403 —— 按凭据被拒处理会把整个账号冷却掉，而账号没有坏。
  if (isModelGroupDenied(error)) return classifiedFailure("model", status, false, false);
  if (status !== null) {
    if (status === 401 || status === 403) return classifiedFailure("credential", status, true, false);
    if (status === 402) return classifiedFailure("no-balance", status, true, false);
    if (status === 429) return classifiedFailure("rate-limit", status, true, false);
    if (status === 408) return classifiedFailure("timeout", status, true, false);
    if (status >= 500) return classifiedFailure("server", status, true, true);
    // 400, 404, 413 and the rest: the request itself.
    return classifiedFailure("request", status, false, false);
  }
  // The network failure keeps its own name: "the host does not resolve" is a
  // different problem from "the connection broke", and the two are handled
  // differently (see the retrySameAccountNow field above and
  // cooldownForFailure in account-cooldown.ts).
  const network = networkReason(error);
  if (network) return classifiedFailure(network, null, true, network === "connection");
  return classifiedFailure("unknown", null, false, false);
}

/** The failure in one line: the kind and the status, for the log. */
export function describeUpstreamError(error: unknown): string {
  const failure = classifyUpstreamError(error);
  const code = businessCodeOf(error);
  const said = code === null ? "" : ` code=${code}`;
  return failure.status === null
    ? `${failure.kind}${said}`
    : `${failure.kind} HTTP ${failure.status}${said}`;
}

/** What the platform's own code means. */
function classifyBusinessCode(code: number | string): { degradable: boolean; kind: UpstreamFailureKind } | null {
  if (typeof code === "number") {
    const account = ACCOUNT_CODES[code];
    if (account) return { degradable: true, kind: account };
    const request = REQUEST_CODES[code];
    if (request) return { degradable: false, kind: request };
    return null;
  }
  // 码写成字符串的样子（"11128"）也要按数字查一遍：同一个码，两种写法，
  // 分类得一样。不然它落回状态码那一条 —— 走 200 那条路时状态是 502，
  // 就成了「上游挂了」，降级会换一个账号再试一次（而这个错跟账号无关，
  // 必然再错一次）（2026-11-03，作者复查发现）。
  const asNumber = Number(code.trim());
  if (Number.isFinite(asNumber) && String(asNumber) === code.trim()) {
    return classifyBusinessCode(asNumber);
  }
  return NAMED_CODES[code.toLowerCase()] ?? null;
}

/**
 * 这个失败是不是「模型不在这个 key 的分组里」。
 *
 * 码在信封里（业务码）是常态；正文里写着也算 —— 有些传输层不拆信封，只把
 * 上游的原话带回来。
 */
function isModelGroupDenied(error: unknown): boolean {
  const code = businessCodeOf(error);
  if (typeof code === "string" && MODEL_GROUP_CODES.has(code.toLowerCase())) return true;
  const text = errorTextOf(error).toLowerCase();
  for (const known of MODEL_GROUP_CODES) {
    if (text.includes(known)) return true;
  }
  return false;
}

/**
 * 这个失败是不是「这个免费模型被限流」。
 *
 * 限的是模型，不是账号：换账号一样被限（同一个免费模型），账号的别的模型
 * 照常能用。所以它不是账号的错 —— 不换账号，也不写冷却。
 *
 * 两个条件都要：业务码说是限流，正文里写着 free model。只满足一个不算 ——
 * 普通的 429 仍然是账号（或者说整个 key）被限流，照旧降级。
 */
function isFreeModelRateLimit(error: unknown): boolean {
  const text = errorTextOf(error).toLowerCase();
  if (!text.includes("free model")) return false;
  const code = businessCodeOf(error);
  if (typeof code === "string" && FREE_MODEL_RATE_LIMIT_CODES.has(code.toLowerCase())) return true;
  // 信封里没解出码时，正文里写着码也算。
  for (const known of FREE_MODEL_RATE_LIMIT_CODES) {
    if (text.includes(known)) return true;
  }
  return false;
}

/** 错误里能读到的原文：消息、提示，还有平台塞进来的那些字段。 */
function errorTextOf(error: unknown): string {
  if (!error || typeof error !== "object") return String(error ?? "");
  const err = error as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["message", "hint", "body", "text", "detail"]) {
    const value = err[key];
    if (typeof value === "string" && value) parts.push(value);
  }
  return parts.join("\n");
}

/**
 * The upstream parked the model in a queue.
 *
 * The type carries the meaning, the way the transports carry theirs: the queue
 * answer is not a status and not a business code — it is the upstream saying
 * "no slot for this model right now, and waiting it out did not help" (see
 * lib/qoder/queue.ts).
 */
function isQueued(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = String((error as { name?: unknown }).name ?? "");
  return name === "QueuedError";
}

/**
/**
 * Silence before the answer starts: the upstream has produced nothing a client
 * could show yet.
 *
 * Two shapes, one meaning. The first-frame timeout (StreamIdleError with phase
 * "first-frame") means the upstream took too long to start answering; the
 * tool-call silence means it opened a tool call and stopped before the
 * arguments arrived. Both say "this model is slow right now", not "this
 * account cannot serve" — the upstream is healthy, one connection is stuck.
 *
 * The names are the discriminators, the same way the rest of this file reads
 * other layers' errors: the delivery layer says which silence this is, the
 * routing layer decides what to do with it. Importing the classes here would
 * be a cycle (deliver.ts imports this file), and the duck-typed check keeps
 * the two layers decoupled.
 */
function isPreCommitSilence(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, phase } = error as { name?: unknown; phase?: unknown };
  const named = String(name ?? "");
  // StreamIdleError is named "TimeoutError" (it reads like a timeout to
  // everything above), and its phase says which of the two silences it is.
  return named === "TimeoutError" && phase === "first-frame";
}

export { networkDetailOf } from "./network.ts";
