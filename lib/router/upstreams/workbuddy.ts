// lib/router/upstreams/workbuddy.ts — WorkBuddy, the China region.

import { log } from "../../core/log.ts";
import type { Json } from "../../core/json.ts";
import type { ForwardRequest } from "../../upstream/platform-plugin.ts";
import { AuthError } from "../../core/auth-error.ts";
import { anthropicToOpenAI } from "../../dialect/request.ts";
import { workbuddyChat, aggregateStream, conversationIdFor } from "../../workbuddy/transport.ts";
import type { WorkBuddyModel } from "../../workbuddy/models.ts";
import { deliverJson, deliverOpenAIStream } from "../../upstream/forward/index.ts";
import { upstreamModel } from "../../route/routes.ts";
import { runUnderClientGone } from "../../upstream/forward/client-gone.ts";
import { settlement, underPolicy } from "../../upstream/forward/policy.ts";

/**
 * WorkBuddy's China region.
 *
 * The upstream speaks the OpenAI dialect natively, so the request goes out
 * almost unchanged; what the upstream checks is the identity around it, which
 * lib/workbuddy/auth.ts builds.
 *
 * The upstream always answers with a stream, even for a client that asked for
 * none, so a non-streaming request is folded back into one object here.
 */
export async function toWorkBuddy(req: ForwardRequest): Promise<void> {
  const { uctx: ctx, body, route, dialect, stream, ctx: out } = req;
  const openaiBody = dialect === "openai" ? { ...body } : anthropicToOpenAI(body);
  const model = upstreamModel(route);
  openaiBody.model = model;
  // The desktop client sends the limit its session asks for, and that is the
  // model's own output limit unless the user changed it. The upstream cuts the
  // answer there, so the number matters.
  if (typeof openaiBody.max_tokens !== "number") {
    openaiBody.max_tokens = ctx.profile.catalogMaxOutput?.(model) ?? 64000;
    // 记下真正发出去的上限：日志要拿它和 reasoning 一起看。
    ctx.upstreamMaxTokens = openaiBody.max_tokens;
  }
  if (ctx.logRoute) {
    log.info(`[ROUTE] workbuddy model=${route.model} stream=${stream}`);
  }

  // The conversation keeps its id for every turn, so the upstream can see
  // that the turns belong together.
  const conversationId = conversationIdFor(openaiBody.messages, openaiBody.conversation_id);
  // 流式答复是在 underPolicy 返回之后才消费的：冷却由调用方在流结束时结算。
  const settle = settlement();
  // 客户端走了就把上游停掉：上游还在算就是在计费，账号还占着。
  //
  // 非流式那条路尤其要紧：答复要等整个上游的流读完才发出去，客户端在这
  // 中间走了（超时、按了取消），没人停上游的话它就接着算到超时（2026-11-03，
  // 作者复查发现）。
  // The common profile hands back an unknown; this adapter knows its own catalogue's shape.
  const wbModel = ctx.profile.catalogModel?.(model) as WorkBuddyModel | null;
  await runUnderClientGone(out, async (guard) => {
    const upstream = await underPolicy(
      route.platform,
      "workbuddy",
      (account) =>
        workbuddyChat(openaiBody, {
          providerId: account.id,
          stream,
          conversationId,
          model: wbModel,
          signal: guard.signal,
        }).catch((e) => {
          // 客户端走了不是上游的错：策略看到的是这个，它才不会给账号记冷却。
          throw guard.fail(e) ?? e;
        }),
      settle,
      ctx.availability,
    );
    const response = upstream.response;
    if (!stream) {
      // The upstream always answers with a stream, so a non-streaming request is
      // folded back into one object here.
      // 上游的流在这里折成一个对象；折出来的形状由 aggregateStream 自己定
      let json: Json;
      try {
        // 盯着客户端：它在这中间走了就把上游的流掐掉（上游还在算就是在计费）。
        json = (await aggregateStream(response, model, guard.signal)) as Json;
      } catch (e) {
        // 客户端走了不是上游的错：账号不该记冷却，这个请求也不该再打一次。
        const gone = guard.fail(e);
        if (gone) {
          settle.failure(gone);
          throw gone;
        }
        // 流读到一半断了：那是上游的失败，账号要记冷却（按原来的那个错记：
        // 换成 502 之后分类器只看得到 server，不记账了）。
        settle.failure(e);
        throw new AuthError(
          `upstream stream failed (${(e as Error)?.message ?? "unknown"})`,
          "WorkBuddy 的响应流中断了。",
          502,
        );
      }
      deliverJson(out, dialect, "openai", json, route.label ?? model, ctx.onUsage);
      settle.success();
      return;
    }
    // 流式那条路：答复是边读边发的，客户端走了由答复那一层管（见
    // lib/upstream/forward/index.ts 的 replyState）。这里的看不盯了 —— 流式那条路的
    // 客户端走了，靠的是答复那一层自己的监听器与看门狗。
    guard.done();

    try {
      await deliverOpenAIStream(
        out,
        response.body!,
        dialect,
        route.label ?? model,
        undefined,
        ctx.onUsage,
        (e) => settle.failure(e),
      );
      settle.success();
    } catch (e) {
      settle.failure(e);
      throw e;
    }
  });
}
