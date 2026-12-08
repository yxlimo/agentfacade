// lib/router/handle/usage.ts — the usage rows this request leaves behind

import Koa from "koa";
import { log } from "../../core/log.ts";
import type { Json } from "../../core/json.ts";
import { AuthError } from "../../core/auth-error.ts";
import { platformOfAny } from "../../platform/platforms.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
import { detectAgent, detectSession, type SessionInfo } from "../../route/agent.ts";
import { recordUsage } from "../../store/usage.ts";
import type { AggregateEntry } from "../catalog.ts";
import type { Route } from "../../route/routes.ts";
import type { UpstreamContext } from "../upstreams/index.ts";
import { clientStatusOf } from "./failures.ts";
import { isAllThinking, effectiveMaxTokens, budgetUsed, emptyAnswerDetail } from "./limits.ts";
/**
 * 记一条没有打到上游的请求。
 *
 * 账号都在冷却、或者额度用尽的时候，请求根本没发出去，客户端拿到的是 503。
 * 这种请求也要留在用量表里：打上去的那条由上游那侧记（recordRequestUsage），
 * 这里的这一条是「连发都没发出去」，两边不重。
 */
function recordUnroutedUsage(
  entry: AggregateEntry,
  target: { group: string; upstreamModel: string },
  error: unknown,
  ctx: Koa.Context,
  started: number,
): void {
  const err = error as AuthError;
  const agent = detectAgent(ctx.request.headers).name;
  const session = detectSession(ctx.request.headers);
  // 模拟客户端的名字（面板上显示的那个）：跟打上去的那条用同一个口径。
  // 模板还是表里的开放平台：两处都是平台，kind 都在那儿。开放平台的 kind 是
  // 「openai」，登记过了（lib/kinds/openai.ts）。
  const template = platformOfAny(target.group);
  const kind = template ? kindOf(template.kind) : null;
  recordUsage({
    upstreamId: target.group,
    upstreamModel: target.upstreamModel,
    agentModel: entry.id,
    agent,
    sessionId: session.sessionId,
    parentSessionId: session.parentSessionId,
    sessionName: session.sessionName,
    agentName: session.agentName,
    client: kind?.label ?? target.group,
    ok: false,
    status: clientStatusOf(error) ?? 503,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    latencyMs: Date.now() - started,
    error: String(err?.message ?? error).slice(0, 200),
  });
}
/**
 * 记下这一条请求。
 *
 * 每条走过的请求都记：哪个上游、哪个模型、客户端要的是什么、谁发来的、
 * 成功还是失败、用了多少令牌。面板的用量页和「今日用量」从这张表出。
 */
function recordRequestUsage(
  body: Json,
  route: Route,
  agent: string,
  session: SessionInfo,
  uctx: UpstreamContext,
  status: number,
  started: number,
  error: string,
  client: string,
): void {
  const totals = uctx.lastUsage ?? { promptTokens: 0, completionTokens: 0, reasoningTokens: 0 };
  const upstreamModel = route.model.includes("/")
    ? route.model.slice(route.model.indexOf("/") + 1)
    : route.model;
  // 输出全在思考里：200 + 空正文。日志里要能看到是哪个上游、给了多少预算。
  if (isAllThinking(uctx.lastUsage)) {
    const completion = uctx.lastUsage?.completionTokens ?? 0;
    const reasoning = uctx.lastUsage?.reasoningTokens ?? 0;
    // 生效上限优先：模拟客户端的上游不用客户端传的值。
    const budget = effectiveMaxTokens(uctx, body);
    // 用掉了多少：思考把预算吃满时这里就是 100%。上限不是数字就不知道。
    const used = budgetUsed(completion, budget);
    log.warn(
      `[UPSTREAM] ${route.platform}/${upstreamModel} 答 200 但没有正文` +
        `（completion=${completion} reasoning=${reasoning} 正文=${completion - reasoning}` +
        ` 上游上限=${budget} 用掉=${used} ${emptyAnswerDetail(uctx, client)}）`,
    );
  }
  recordUsage({
    upstreamId: route.platform,
    upstreamModel,
    agentModel: String(body.model ?? route.label ?? upstreamModel),
    agent,
    sessionId: session.sessionId,
    parentSessionId: session.parentSessionId,
    sessionName: session.sessionName,
    agentName: session.agentName,
    client,
    ok: !error && status < 400,
    status,
    promptTokens: totals.promptTokens,
    completionTokens: totals.completionTokens,
    reasoningTokens: totals.reasoningTokens,
    latencyMs: Date.now() - started,
    error,
  });
}
export { recordUnroutedUsage, recordRequestUsage };
