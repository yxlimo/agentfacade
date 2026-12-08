import type Koa from "koa";
import { log } from "../../core/log.ts";
import { jsonAt, jsonObjectOf, type JsonValue } from "../../dialect/json-value.ts";
import { AuthError } from "../../core/auth-error.ts";
import { sseEvent } from "../../core/sse-stream.ts";
import { scrubForClient } from "../../core/log-scrub.ts";
import { classifyUpstreamError } from "../../route/provider-selection.ts";
import { replyState, ClientGoneError } from "./context.ts";
import { StreamIdleError, retryableIdleMessage } from "./idle.ts";

/* ---------------- plumbing ---------------- */

/**
 * 这个错误什么时候能重试。
 *
 * 503 说的是「现在不行」，客户端还得知道什么时候行 —— 冷却到几点、套餐窗口
 * 什么时候换。恢复时间算在出错的地方（那里知道它从哪儿来），写头的事情在这里
 */
export function withRetryAfter<T extends Error>(error: T, untilMs: number): T {
  (error as T & { retryAfterUntilMs?: number }).retryAfterUntilMs = untilMs;
  return error;
}

/** 带恢复时间的错误，写出去的 `Retry-After`（秒）。 */
function retryAfterHeaders(e: unknown): Record<string, string> {
  const until = (e as { retryAfterUntilMs?: unknown })?.retryAfterUntilMs;
  if (typeof until !== "number" || !Number.isFinite(until)) return {};
  // 已经过点了也发 1 秒：Retry-After: 0 会被当成「别重试」。
  return { "retry-after": String(Math.max(1, Math.ceil((until - Date.now()) / 1000))) };
}

/**
 * Mark a hand-written failure as terminal for clients that read x-should-retry
 *
 * These answers are produced before any upstream round trip: a bad key, a model
 * that is not published, a malformed catalog request or an unrenderable header
 * template. Repeating the same request cannot turn any of them into a success,
 * so the client must not spend another attempt on it. sendError decides the
 * same question from the failure classification and owns that path alone
 */
export function markTerminalError(ctx: Koa.Context): void {
  ctx.set("x-should-retry", "false");
}

/**
 * Write a failure out.
 *
 * `headers` is for the failures that carry something the client acts on — a
 * 503 with `Retry-After` is the one that matters today.
 */
export function sendError(ctx: Koa.Context, e: unknown, headers: Record<string, string> = {}): void {
  const err = e as AuthError;
  const extra = { ...retryAfterHeaders(e), ...headers };
  if (e instanceof ClientGoneError) {
    // 客户端已经走了：这个答复没人收。日志别写成「上游挂了」—— 上游没坏，
    // 只是没人要了（2026-11-03）。
    log.info(`[DELIVER] 客户端走了，答复没送出去`);
    if (ctx.res.headersSent) {
      ctx.res.end();
      return;
    }
    ctx.status = 499;
    ctx.body = { error: { type: "api_error", message: "the client went away" } };
    return;
  }

  // opencode reads this header ahead of its own error classification: a terminal
  // failure left unmarked gets retried, and a transient one marked false does not
  if (!Object.keys(extra).some((key) => key.toLowerCase() === "x-should-retry")) {
    extra["x-should-retry"] = classifyUpstreamError(e).callerShouldResend ? "true" : "false";
  }
  const status = typeof err?.status === "number" ? err.status : 500;
  if (ctx.res.headersSent) {
    ctx.res.end();
    return;
  }
  ctx.status = status;
  if (Object.keys(extra).length) ctx.set(extra);
  log.warn(`[DELIVER] 答复 ${status}：${err?.message ?? "request failed"}`);
  // A failure that names its own type keeps it; one that names none falls back on
  // the status (503 means the credential, 400 the request, everything else the upstream).
  let errorType = err?.type;
  if (errorType === undefined || errorType === null) {
    if (status === 503) errorType = "authentication_error";
    else if (status === 400) errorType = "invalid_request_error";
    else errorType = "api_error";
  }
  ctx.body = {
    error: {
      // 503 means the credential is the problem; everything else is the request
      // or the upstream failing. A failure that says otherwise says so.
      type: errorType,
      message: err?.message ?? "request failed",
    },
    ...(err?.hint ? { hint: err.hint } : {}),
  };
}
export function errorEvent(message: string): string {
  return sseEvent("error", { type: "error", error: { type: "api_error", message } });
}

/* ---------------- 发给客户端的那句话 ---------------- */

/** 上游没把话说完就断了。客户端那边看得懂的那一句。 */
const UPSTREAM_CLOSED_EARLY = "upstream closed the connection before the answer finished";

/** 说不出理由时的那一句：客户端得知道这是一次失败，不是答复。 */
const UPSTREAM_FAILED = "upstream failed";

/** Node/undici 说「连接断了」的整句话（整句就是它才算）。 */
const RAW_DISCONNECT_TEXT = new Set(["terminated", "other side closed", "socket hang up"]);

/** 同一种话，但会跟在别的字后面（`TypeError: fetch failed`）。 */
const RAW_DISCONNECT_PARTS = ["fetch failed", "socket hang up", "other side closed"];

/**
 * 这一句是不是 Node/undici 说的「连接断了」。
 *
 * 抛出来的不一定是个 Error（`throw "socket hang up"` 也是合法的），那时只有
 * 一个字符串可看，所以这句话得能单独判断。
 */
function isRawDisconnectText(text: string): boolean {
  const lowered = text.trim().toLowerCase();
  if (RAW_DISCONNECT_TEXT.has(lowered)) return true;
  return RAW_DISCONNECT_PARTS.some((part) => lowered.includes(part));
}

/**
 * 这个错误的理由是不是 Node/undici 说的「连接断了」。
 *
 * undici 抛的就是 `TypeError: terminated`，它自己那句在 `cause` 里（一个
 * `UND_ERR_*` 的错）。这两样都是「我们的连接怎么了」，不是「你的请求怎么了」。
 */
function isRawConnectionFailure(e: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = e;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = jsonObjectOf(current);
    if (!record) break;
    if (/^UND_ERR_/.test(String(record.code ?? ""))) return true;
    if (isRawDisconnectText(String(record.message ?? ""))) return true;
    current = record.cause;
  }
  return false;
}

/**
 * 客户端看到的那句话。
 *
 * 只翻我们知道的几种内部错误；别的照旧用 message —— 但绝不把 Node 内部字眼
 * （terminated、fetch failed、UND_ERR_*）发给客户端：客户端拿它当「哪一类
 * 失败」用，那种话它既看不懂，也不是它能处理的东西。
 *
 * 只动这一句：`hint` 里是上游原话，那是给客户端出主意的，另有既定语义
 * （见 peekStream 与 sendError）。
 */
export function clientMessageOf(e: unknown): string {
  // 上游安静了：那句人话本来就是我们自己写的。
  if (e instanceof StreamIdleError) return retryableIdleMessage(e) ?? e.message;
  if (isRawConnectionFailure(e)) return UPSTREAM_CLOSED_EARLY;
  // 抛出来的也可以就是个字符串（`throw "socket hang up"`）：那时没有 message，
  // 按以前那样直接落到回落值就把原文丢了 —— 而原文往往是唯一的线索。
  const said = typeof e === "string" ? e : (e as { message?: unknown } | null | undefined)?.message;
  if (typeof said !== "string") return UPSTREAM_FAILED;
  const text = said.trim();
  // 一句空白不是一句话：`new Error("  ")` 不该让客户端收到一个空格。
  if (!text) return UPSTREAM_FAILED;
  if (isRawDisconnectText(text)) return UPSTREAM_CLOSED_EARLY;
  return text;
}

/** One line about a failure, for the log. The stack is too noisy to keep. */
export function failureLine(e: unknown): string {
  const message = (e as { message?: unknown })?.message;
  return typeof message === "string" && message ? message : String(e);
}

/**
 * Tell the caller the upstream stream broke.
 *
 * The bookkeeping (the cooldown) must not turn a failed answer into another
 * failure: if the callback throws, the error is swallowed here.
 */
export function reportFailure(onFailure: ((error: unknown) => void) | undefined, error: unknown): void {
  if (!onFailure) return;
  try {
    onFailure(error);
  } catch {
    /* 记账失败不许影响答复 */
  }
}

/**
 * 客户端走了：这条请求不算成功，报给调用方。
 *
 * 只报一次：同一个事件有两条路会碰到它（写帧发现客户端没了、上游的流结束
 * 之后回头一看客户端已经没了）。
 *
 * 为什么非报不可：客户端走了但这条请求被记成成功，日志就与事实相反 —— 用量
 * 走的是估算，账号的冷却被清掉，而实际上客户端一个字都没拿到（2026-11-03，
 * 作者复查发现：上游安静的时候客户端断开，两条路上只有一条报了失败）。
 */
export function reportClientGone(ctx: Koa.Context, onFailure?: (error: unknown) => void): void {
  const state = replyState(ctx);
  if (!state.gone || state.goneReported) return;
  state.goneReported = true;
  reportFailure(onFailure, new ClientGoneError());
}

/**
 * The error a failed answer becomes, with the upstream's own message.
 *
 * The answer carries the failure inside the body (an OpenAI `error` object);
 * this turns it into the error the client sees.
 */
export function errorFromUpstreamPayload(detail: JsonValue | undefined): AuthError {
  const type = jsonAt(detail, "type") ?? jsonAt(detail, "code") ?? "unknown";
  const message = jsonAt(detail, "message");
  return new AuthError(
    `upstream error (${type})`,
    typeof message === "string" ? scrubForClient(message, 300) : scrubForClient(JSON.stringify(detail), 300),
    502,
  );
}

