// lib/router/handle/aggregate.ts — the published-model route and its candidates

import { log } from "../../core/log.ts";
import type { Json } from "../../core/json.ts";
import Koa from "koa";
import { AuthError } from "../../core/auth-error.ts";
import { select, SelectionStop, byWeight, sessionTargetOrder } from "../../route/selection.ts";
import { extractSessionKey, sessionKeyFingerprint } from "../../system/session-id.ts";
import { isSameUpstreamResend } from "../../route/provider-selection.ts";
import { recordAggregateUsage } from "../../catalog/aggregate.ts";
import type { AggregateEntry } from "../catalog.ts";
import type { Route } from "../../route/routes.ts";
import type { PlatformAvailability } from "../../route/availability.ts";
import { checkBreaker } from "../upstream-breaker.ts";
import { ClientGoneError, sendError } from "../../upstream/forward/index.ts";
import { routeInGroup } from "../../route/routes.ts";
import { sessionRequiredHint, routingContext, upstreamContext } from "./context.ts";
import { callUpstream, skipTrippedTarget } from "./call.ts";
import { recordUnroutedUsage } from "./usage.ts";
import { pickMostInformativeFailure, summarizeFailures, describeTargetFailure, clientStatusOf } from "./failures.ts";
import type { Dialect } from "./shared.ts";
/**
 * Send the request to the upstream behind a published model.
 *
 * With more than one target the first one that answers wins; the ones before
 * it failed, and every attempt is counted so the panel can show where the
 * traffic went and what it cost.
 */
async function handleAggregate(
  ctx: Koa.Context,
  entry: AggregateEntry,
  body: Json,
  dialect: Dialect,
  availabilities: Map<string, PlatformAvailability>,
): Promise<void> {
  const stream = body.stream === true;
  const rctx = routingContext(availabilities);
  const started = Date.now();

  // The targets are the candidates: the heaviest one first, and `single` only
  // tries that one — the panel says single, and traffic that quietly went to
  // another upstream is not what the panel says. `fallback` tries the next
  // one when a target fails.
  //
  // The root route does not judge the failures: every one of them moves on to
  // the next target, the way it always has.
  const candidates = entry.targets.map((target) => ({
    id: `${target.group}/${target.upstreamModel}`,
    weight: target.weight,
    run: async () => {
      let route: Route;
      try {
        route = routeInGroup(target.group, target.upstreamModel, rctx);
      } catch (e) {
        recordAggregateUsage({
          modelId: entry.id,
          group: target.group,
          upstreamModel: target.upstreamModel,
          ok: false,
        });
        // 这一步没打到上游（账号都在冷却或者额度用尽），但用量表也要留一行：
        // 不留的话用量页只看得到打上去的那几条，这批 503 像是没发生过。
        recordUnroutedUsage(entry, target, e, ctx, started);
        throw e;
      }
      // The client asked for the published name; the answer says the same, even
      // though the upstream knows the model by another one.
      route.label = entry.id;

      // 熔断：这个平台现在该不该打。命中就跳过 —— 这一次上游往返不花。
      //
      // 跳过的是**平台**，不是账号：账号级冷却（lib/route/account-cooldown.ts）
      // 管的是「这个账号接不了」，而排队、网络错那一类失败账号级不记（理由见
      // 那个文件顶上），所以这一层是唯一能省掉那次往返的地方。
      //
      // 半开时抢到探测名额的那一个请求照常打上去：没有探测，熔断就永远打不开。
      const breaker = checkBreaker(target.group);
      if (!breaker.allow) {
        log.info(`[ROUTE] ${target.group}：${breaker.reason}，跳过这个目标，不打上游`);
        throw skipTrippedTarget(entry, target, breaker, ctx, started);
      }

      const uctx = upstreamContext(route.platform, availabilities);
      try {
        await callUpstream(uctx, body, route, dialect, stream, ctx);
      } catch (e) {
        recordAggregateUsage({
          modelId: entry.id,
          group: target.group,
          upstreamModel: target.upstreamModel,
          ok: false,
        });
        // Once the answer has started there is nothing to fall back to.
        if (ctx.res.headersSent) throw new SelectionStop(e);
        throw e;
      }
      const usage = uctx.lastUsage;
      recordAggregateUsage({
        modelId: entry.id,
        group: target.group,
        upstreamModel: target.upstreamModel,
        ok: true,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
      });
    },
  }));

  // The order the candidates are tried in. `balance` orders them per
  // session (weighted rendezvous): the same session always meets the same
  // order, so its prompt cache keeps hitting on one upstream. The other two
  // strategies are priority orders: the heaviest first.
  //
  // 取不到会话就答 400：balance 没有会话标识就没有粘性可言，而答案一旦写出去
  // 就没有换目标的机会 —— 所以这个判断必须发生在任何上游调用之前。只有这一个
  // 模型（这一个请求）受影响，也不记成上游失败：上游什么都没收到。
  let ordered: typeof candidates;

  if (entry.strategy === "balance") {
    const key = extractSessionKey(ctx.request.headers, body);
    if (!key) {
      sendError(
        ctx,
        new AuthError(
          `model ${entry.id} requires a session id`,
          sessionRequiredHint(),
          400,
        ),
      );
      return;
    }
    log.info(`[ROUTE] ${entry.id}：按会话负载均衡，${sessionKeyFingerprint(key)}`);
    ordered = sessionTargetOrder(candidates, key.id);
  } else {
    ordered = byWeight(candidates);
  }

  // 试过的失败，按尝试的先后记着：给客户端看哪一个由它们决定，不由最后一个决定。
  // 记的是「哪个目标」与「它的错」：客户端要知道每个目标各自为什么失败。
  const failures: { id: string; error: unknown }[] = [];

  try {
    await select({
      strategy: entry.strategy,
      // HRW order is the entire point of balance: passing publish order degrades it into priority
      candidates: ordered,
      // 客户端走了不是上游的错：不能再打下一个目标。
      //
      // 别的错都往下走（这是根路由一贯的做法）：换一个上游也许能答得出来。
      // 但客户端走了 —— 连接都断了，换谁都一样没人要；而且下一个目标还会
      // 再占一个账号、再花一份上游的钱（那个上游不知道客户端已经不要了）。
      // 工具开局静默不换目标：上游是好的，卡住的是那一条连接，已经原样重发过了
      // （见 resendSameUpstream）。换一个上游会把已经开始的工具调用换掉。
      degradable: (error) => !(error instanceof ClientGoneError) && !isSameUpstreamResend(error),
      // Why the traffic went somewhere else: the target that failed, why it
      // failed, and which one takes the request now.
      onAttempt: (candidate, error) => {
        if (!error) return;
        // The answer had already started: there is nothing to fall back to.
        const stopped = error instanceof SelectionStop;
        const reason = stopped ? error.reason : error;
        // 客户端走了：这个错不参与挑选，也没有下一个目标了。
        if (reason instanceof ClientGoneError) {
          log.info(`[ROUTE] ${candidate.id}：客户端走了，答复没送出去`);
          return;
        }
        // 答复已经开始的那个错不参与挑选：那时已经没有选择了。
        if (!stopped) failures.push({ id: candidate.id, error: reason });
        const at = ordered.findIndex((c) => c.id === candidate.id);
        const next = ordered[at + 1];
        // 这条日志的尾巴先算成变量：嵌套三元读不出「没有目标可试」这一层。
        let where = "no target left";
        if (stopped) {
          where = "the answer had already started";
        } else if (next) {
          where = `trying ${next.id}`;
        }
        log.info(
          `[ROUTE] ${candidate.id} failed (${describeTargetFailure(reason)}), ` + where,
        );
      },
      failure: (lastError) => {
        // 客户端走了：这个错要原样出去（答复那一层认它：499，不写正文）。
        // 把它包成别的错，客户端就会收到一个「上游挂了」的样子 —— 而上游没坏。
        if (lastError instanceof ClientGoneError) return lastError;
        // 最后一个失败说了算是不对的：前面那个可能是「这个账号没额度」，最后
        // 那个是「这个上游没有这个模型」—— 客户端拿到后者就会去改模型名，而
        // 真正该做的是等额度恢复。所以挑最有说明力的那个。
        const best = pickMostInformativeFailure(failures);
        if (!best) {
          if (lastError instanceof Error) return lastError;
          return new AuthError("no upstream answered", "这个模型的所有上游都没有响应。", 502);
        }
        // 多个目标都失败：把每一个的原因都说出来。只给一个笼统的错（「所有
        // 账号都在额度用尽或者冷却中」），客户端不知道该等哪一个 —— 限流等
        // 一分钟，额度用尽等窗口。
        if (failures.length > 1) {
          const summary = summarizeFailures(failures);
          // 复制一个新的：那个错可能被别人持有（上游的冷却就是这么记的）。
          if (best instanceof AuthError) {
            const hint = [best.hint, summary]
              .filter((part) => part && part.trim())
              .join("\n");
            return new AuthError(best.message, hint, best.status, best.type);
          }
          return new AuthError(String(best.message), summary, clientStatusOf(best) ?? 502);
        }
        return best;
      },
    });
  } catch (e) {
    sendError(ctx, e);
  }
}
export { handleAggregate };
