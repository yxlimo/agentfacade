// lib/router/upstreams/zcode.ts — ZCode.

import type Koa from "koa";
import { effortOf, openaiToAnthropic } from "../../dialect/request.ts";
import { upstreamSessionId } from "../../upstream/upstream-session.ts";
import { zcodeChat } from "../../zcode/transport.ts";
import { zcodeMaxOutput } from "../../zcode/models.ts";
import { rewriteAnswerBody, rewriteAnswerStream } from "../../zcode/rewrite-answer.ts";
import { deliverAnthropicStream, deliverJson, type Dialect } from "../deliver.ts";
import { upstreamModel, type Route } from "../routes.ts";
import { retryAfterMs } from "../../route/upstream-status.ts";
import { type UpstreamContext, settlement, upstreamStatusError, underPolicy } from "./policy.ts";

/**
 * ZCode（智谱）。
 *
 * 上游说的是 Anthropic 方言，所以 Anthropic 的请求原样过去，OpenAI 的转成
 * Anthropic 再转回来 —— 跟别的上游一个做法。
 */
export async function toZcode(
  ctx: UpstreamContext,
  body: Record<string, unknown>,
  route: Route,
  dialect: Dialect,
  stream: boolean,
  out: Koa.Context,
): Promise<void> {
  const model = upstreamModel(route);
  const anthropicBody =
    dialect === "anthropic" ? { ...body } : openaiToAnthropic(body, zcodeMaxOutput(model));
  // 上游只认小写的模型名：发 `GLM-5.3` 会被当成「不认识的请求」落到风控账上，
  // 回的是 405 + code 3012（`glm-5.3` 才是正常的 3009 并发限流那类回答）。
  // 对外公布的 id 不变，只在发上游时转小写。
  anthropicBody.model = model.toLowerCase();
  anthropicBody.stream = stream;

  // 生效上限：客户端给了就用它的，没给才是目录默认值。日志拿它算用掉多少。
  if (typeof anthropicBody.max_tokens === "number") {
    ctx.upstreamMaxTokens = anthropicBody.max_tokens;
  }

  // The upstream's session id: the client's session id, mapped to the shape the
  // upstream expects. The same client session always maps to the same id.
  const sessionId = upstreamSessionId(route.platform, ctx.clientSessionId ?? "");

  // 流式答复是在 underPolicy 返回之后才消费的：冷却由调用方在流结束时结算。
  const settle = settlement();
  const { response } = await underPolicy(
    route.platform,
    "zcode",
    (account) =>
      zcodeChat(anthropicBody, {
        effort: effortOf(body),
        providerId: account.id,
        sessionId,
      }),
    settle,
    ctx.availability,
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // retry-after 是上游说的「过多久再来」：挂到错误上，冷却与等待都照它算。
    const error = upstreamStatusError(response.status, text, "ZCode ", retryAfterMs(response, text) ?? undefined);
    // 上游拒了：那是账号的失败（能降级的才记冷却），不是答复到手。
    settle.failure(error);
    throw error;
  }

  // ZCode's own prompt asks for `::code-comment{...}` cards (the official system
  // prompt carries `### Inline Code Comments`). An agent calling this gateway has
  // never heard of the form, so the directives are rendered as Markdown on the way
  // out — text blocks only, everything else byte for byte
  // (lib/zcode/rewrite-answer.ts).
  if (!stream) {
    const json = await response.json();
    deliverJson(out, dialect, "anthropic", rewriteAnswerBody(json), route.label ?? model, ctx.onUsage);
    settle.success();
    return;
  }
  try {
    await deliverAnthropicStream(
      out,
      rewriteAnswerStream(response.body!),
      dialect,
      route.label ?? model,
      0,
      ctx.onUsage,
      (e) => settle.failure(e),
    );
    settle.success();
  } catch (e) {
    settle.failure(e);
    throw e;
  }
}
