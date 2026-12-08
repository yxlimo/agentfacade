// lib/router/handle/failures.ts — how a failed target is described

import { upstreamStatusOf } from "../../upstream/status.ts";
import { classifyUpstreamError, describeUpstreamError } from "../../route/provider-selection.ts";
/**
 * 几个失败里挑一个给客户端看。
 *
 * 排法（先看客户端能不能据此行动，再看是不是上游自己的问题）：
 *
 *   1. 503 / 402：额度用尽、冷却、凭据被拒 —— 客户端等一会儿就能重试。
 *   2. 别的 5xx：上游自己挂了。
 *   3. 4xx：请求本身的问题 —— 换一个 target 也是这个错。
 *   4. 说不清的：垫底。
 *
 * 同一档里取第一个：先试的那个 target 更接近用户真正问的那个模型。
 */
function pickMostInformativeFailure(failures: { id: string; error: unknown }[]): Error | undefined {
  let best: Error | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const failure of failures) {
    const error = failure.error;
    if (!(error instanceof Error)) continue;
    const rank = failureRank(error);
    if (rank >= bestRank) continue;
    best = error;
    bestRank = rank;
  }
  return best;
}

/**
 * 几个目标都失败：每个目标一句话原因，合成一段说明。
 *
 * 客户端只看到一个笼统的错时，它不知道下一步该做什么 —— 限流等一分钟，额度
 * 用尽等窗口，上游挂了换一个。把每个目标各自的原因说出来，才说得上。
 */
function summarizeFailures(failures: { id: string; error: unknown }[]): string {
  const lines = failures.map((one) => `  ${one.id}：${describeTargetFailureForClient(one.error)}`);
  return `这个模型有 ${failures.length} 个上游，都失败了：\n${lines.join("\n")}`;
}
/**
 * 分类的 kind 怎么说给客户端听。
 *
 * kind 是内部词（queued、rate-limit、unreachable）：它属于日志与策略，不是
 * 写给客户端的。客户端是 agent，它读的是一句人话，而且得能据此行动 —— 排队
 * 就等一等，额度用完就充值，请求本身有问题就别重试。所以客户端那层翻一遍，
 * 日志与分类不改：同一个失败在两处各用各的话。
 */
const CLIENT_KIND_WORDS: Record<string, string> = {
  queued: "排队",
  "rate-limit": "限流",
  timeout: "上游太慢",
  connection: "连不上",
  unreachable: "连不上",
  refused: "上游拒绝服务",
  credential: "凭据被拒",
  "no-balance": "余额用尽",
  quota: "额度用完",
  server: "上游出错",
  model: "这个账号用不了这个模型",
  request: "请求本身有问题",
  "pre-commit-silence": "上游没答完",
  unknown: "原因不明",
};
/**
 * 这次失败对客户端怎么说。
 *
 * 与 describeTargetFailure 的区别就在这一层：那个是日志，用 kind 原值；这个
 * 是客户端看到的那句话，用中文短语。上游自己的状态放在括号里——它是客户端
 * 能据此行动的信息（429 等一会儿、400 别重试），而不是内部术语。
 */
function describeTargetFailureForClient(error: unknown): string {
  const failure = classifyUpstreamError(error);
  const words = CLIENT_KIND_WORDS[failure.kind] ?? "上游出错";
  return failure.status === null ? words : `${words}（HTTP ${failure.status}）`;
}
/** 这个失败有多说明力：数字越小越说明力强。 */
function failureRank(failure: unknown): number {
  const status = clientStatusOf(failure);
  if (status === 503 || status === 402) return 0;
  if (status !== null && status >= 500) return 1;
  if (status !== null && status >= 400) return 2;
  return 3;
}
/** 客户端会看到的状态码：这个错写出去的时候是什么状态，就是什么。 */
function clientStatusOf(failure: unknown): number | null {
  if (!failure || typeof failure !== "object") return null;
  const status = Number((failure as { status?: unknown }).status);
  if (Number.isFinite(status) && status > 0) return status;
  return upstreamStatusOf(failure);
}
/**
 * 这次失败一句话怎么说（给日志）。
 *
 * 上游自己的状态最有说明力：400 是请求本身的问题，503 是上游挂了。网关自己
 * 的状态说明不了问题。
 */
function describeTargetFailure(error: unknown): string {
  const described = describeUpstreamError(error);
  if (!described.startsWith("unknown")) return described;
  const err = error as { message?: unknown };
  return String(err?.message ?? "unknown");
}
export { pickMostInformativeFailure, summarizeFailures, describeTargetFailure, clientStatusOf };
