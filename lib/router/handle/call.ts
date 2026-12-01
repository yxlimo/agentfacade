// lib/router/handle/call.ts — the upstream call and the target switch

import type { Json } from "../../core/json.ts";
import Koa from "koa";
import { AuthError } from "../../account/credential.ts";
import { platformOfAny } from "../../platform/platforms.ts";
import { kindOf, type ProviderKind } from "../../upstream/provider-kinds.ts";
import { classifyUpstreamError } from "../provider-selection.ts";
import { detectAgent, detectSession } from "../../route/agent.ts";
import { resolveForwardedHeaders } from "../../admin/platform-header-injection.ts";
import { toMinimax, toZcode, toQoder, toWorkBuddy, type UpstreamContext } from "../upstreams/index.ts";
import { resendSameUpstream } from "../upstreams/policy.ts";
import { recordAggregateUsage } from "../../catalog/aggregate.ts";
import { noteUpstreamFailure } from "../../core/upstream-failures.ts";
import { noteBreakerOutcome, type BreakerVerdict } from "../../route/upstream-breaker.ts";
import { cooldownStamp } from "../account-cooldown.ts";
import { ClientGoneError, markTerminalError, withRetryAfter } from "../deliver.ts";
import { SelectionStop } from "../selection.ts";
import type { AggregateEntry } from "../catalog.ts";
import type { Route } from "../routes.ts";
import type { Dialect } from "./shared.ts";
import { recordRequestUsage, recordUnroutedUsage } from "./usage.ts";
/** Hand the request to the upstream the route points at. */
async function callUpstream(
  uctx: UpstreamContext,
  body: Json,
  route: Route,
  dialect: Dialect,
  stream: boolean,
  ctx: Koa.Context,
): Promise<void> {
  const started = Date.now();
  const agent = detectAgent(ctx.request.headers).name;
  const session = detectSession(ctx.request.headers);
  // The simulated clients send their own session id upstream; the clients
  // spell it differently, so the upstream id is mapped from this one.
  uctx.clientSessionId = session.sessionId;
  // The platform says how to talk to it; its accounts are the ones the policy
  // picks from, inside the adapter.
  // 平台说的是「怎么跟它说话」（kind）：模板还是表里的开放平台都要认出来，
  // 认错了就找不到它的 kind，请求也就发不出去。
  const template = platformOfAny(route.platform);
  const kind = template ? kindOf(template.kind) : null;
  // 开放 API 平台（`openPlatform`：用户自己加的那几种方言）是原样转发的，
  // 客户端发来的头跟着过去（网关自己的那几个摘掉，见 clientForwardHeaders）。
  // 模拟客户端的那些（Qoder、WorkBuddy、MiniMax Code、ZCode）按客户端的样子
  // 重建请求，不用这些头。
  if (kind?.openPlatform) {
    // 客户端头按 deny-list 透传之后，把平台自己配的头模板盖上（模板值里的
    // {session-id} 在这里渲染）。模板带了占位符而取不到会话 → 400：这发生在
    // 任何上游往返之前，也不写一行上游失败的用量。
    const injected = resolveForwardedHeaders(
      route.platform,
      template?.label ?? route.platform,
      template?.headers ?? [],
      ctx.request.headers,
      body,
    );
    if (!injected.ok) {
      markTerminalError(ctx);
      ctx.status = 400;
      ctx.body = { error: { type: "invalid_request_error", message: injected.message } };
      return;
    }
    uctx.forwardedHeaders = injected.headers;
  }
  try {
    // The tool-call silence is the one failure that is retried here: the upstream is
    // healthy, that one connection is stuck, so the same request goes out again to
    // the same upstream, unchanged (see resendSameUpstream)
    await resendSameUpstream(`${route.platform}/${route.model}`, () =>
      dispatchUpstream(uctx, body, route, dialect, stream, ctx, kind),
    );
    recordRequestUsage(body, route, agent, session, uctx, ctx.status || 200, started, "", kind?.label ?? route.platform);
    // 这次到底怎么结束的，留一条给判定（lib/admin/platform-state.ts）：上游排队
    // 不冷却账号，别的证据一个都不动，只有「最近几次请求的结果」能看出一个平台
    // 压根发不出去。成功也记，否则「每次都在排队」没有可比的基线。
    noteUpstreamFailure(route.platform, "ok");
    // 平台级熔断也记一笔：成功就是「这个平台现在发得出去」。
    noteBreakerOutcome(route.platform, "ok");
  } catch (e) {
    // 答复已经写出去之后停下来的错，是 SelectionStop 包着的那个原因：壳本身
    // 没有身份，它只说明「没法再换目标了」，记账要按原因来。
    const stopped = e instanceof SelectionStop;
    const reason = stopped ? e.reason : e;
    const err = reason as AuthError;
    // 客户端走了：答复那一层给客户端的是 499，用量表也记 499，不要记成 500
    // —— 500 是「上游挂了」，而上游没坏，只是没人要了。
    // 客户端走了记 499；上游自己给了状态码就用它的；都没有才是按分类定。
    let status = 500;
    if (reason instanceof ClientGoneError) {
      status = 499;
    } else if (stopped && typeof e.status === "number") {
      // SelectionStop 只把 AuthError 的状态码带出来：那是客户端该看到的那个。
      status = e.status;
    } else if (typeof err?.status === "number") {
      status = err.status;
    } else {
      // 答复是发出去之后断的：500 说的是「网关自己出错」，而这里是上游没答完。
      // 超时是 504，其余上游失败是 502。
      status = classifyUpstreamError(reason).kind === "timeout" ? 504 : 502;
    }
    recordRequestUsage(
      body,
      route,
      agent,
      session,
      uctx,
      status,
      started,
      err?.message ?? String(reason),
      kind?.label ?? route.platform,
    );
    // 失败分类（queued / rate-limit / …）就是判定要的那一格，不再自己判一遍。
    // 分类的对象是原因：壳不是上游的任何一类失败。
    const failureKind = classifyUpstreamError(reason).kind;
    noteUpstreamFailure(route.platform, failureKind);
    // 平台级熔断记的是同一格：可熔断的失败（排队、网络错、5xx）攒够次数就
    // 开闸，不该熔断的（请求本身的问题、账号的事）它自己会忽略。
    noteBreakerOutcome(route.platform, failureKind);
    throw e;
  }
}
/**
 * Hand the request to the adapter of the platform's kind.
 *
 * It is a function of its own so the caller can run it again: the tool-call silence
 * is retried on the same upstream, with the same request (see resendSameUpstream)
 */
async function dispatchUpstream(
  uctx: UpstreamContext,
  body: Json,
  route: Route,
  dialect: Dialect,
  stream: boolean,
  ctx: Koa.Context,
  kind: ProviderKind | null,
): Promise<void> {
  switch (kind?.kind) {
    case "qoder":
      await toQoder(uctx, body, route, dialect, stream, ctx);
      break;
    case "workbuddy":
      await toWorkBuddy(uctx, body, route, dialect, stream, ctx);
      break;
    // MiniMax Code 有自己的 case：它没有登记 dispatch（登记的是它的种类
    // 模板，不是转发）。漏了它，default 会把它当成「还没接的上游」。
    case "minimax":
      await toMinimax(uctx, body, route, dialect, stream, ctx);
      break;
    case "zcode":
      await toZcode(uctx, body, route, dialect, stream, ctx);
      break;
    default:
      // 没有 case 的 kind 只能靠它自己登记的 dispatch（见
      // lib/router/compatible-platform.ts）。没有 dispatch 就是这个上游还没
      // 接 —— 不能猜：猜错了就是把请求按别的方言、别的鉴权发到别的 host 去。
      if (kind?.dispatch) {
        await kind.dispatch(uctx, body, route, dialect, stream, ctx);
        break;
      }
      throw new AuthError(
        `upstream kind "${kind?.kind ?? "unknown"}" has no dispatch`,
        `这个上游还没接：${kind?.kind ?? "未知"}。`,
        500,
      );
  }
}
/**
 * 熔断命中：这个目标跳过（这一次上游往返不花），并留下该留的记录。
 *
 * 用量表要留一行：不留的话用量页只看得到打上去的那几条，这批跳过像是没发生过。
 */
function skipTrippedTarget(
  entry: AggregateEntry,
  target: { group: string; upstreamModel: string },
  breaker: BreakerVerdict,
  ctx: Koa.Context,
  started: number,
): AuthError {
  recordAggregateUsage({
    modelId: entry.id,
    group: target.group,
    upstreamModel: target.upstreamModel,
    ok: false,
  });
  const when = breaker.untilMs === null ? "" : `，${cooldownStamp(breaker.untilMs)} 之后再试`;
  const error = new AuthError(
    `upstream ${target.group} is tripped (${breaker.reason})`,
    `上游 ${target.group} 正在熔断（${breaker.reason}${when}），先走别的目标。`,
    503,
  );
  recordUnroutedUsage(entry, target, error, ctx, started);
  // 恢复时刻说得出来就告诉客户端：它等一会儿再来就是。
  return breaker.untilMs === null ? error : withRetryAfter(error, breaker.untilMs);
}
export { callUpstream, skipTrippedTarget };
