// lib/qoder/deliver/convert.ts — Qoder request and stream conversion.
//
// One protocol, the CLI's own (COSY): its answer is Qoder's own frame format,
// which is unwrapped into plain chunks here.

import { log } from "../../core/log.ts";
import type { Json } from "../../core/json.ts";
import crypto from "node:crypto";
import type Koa from "koa";
import type { ForwardRequest } from "../../upstream/platform-plugin.ts";
import { AuthError } from "../../core/auth-error.ts";
import { businessCodeOfPayload, isBusinessErrorEnvelope, withBusinessCode } from "../../upstream/status.ts";
import { scrubForClient } from "../../core/log-scrub.ts";
import { anthropicToOpenAI, effortOf } from "../../dialect/request.ts";
import {
  resolveModelRoute,
  QODER_CLIENT_MAX_TOKENS,
  type QoderModel,
} from "../models.ts";
import type { QoderRegion } from "../auth.ts";
import { legacyChatCompletion } from "../legacy.ts";
import { deliverJson, deliverOpenAIChunks, type Dialect } from "../../upstream/forward/index.ts";
import { platformOf } from "../../platform/platforms.ts";
import { upstreamModel } from "../../route/routes.ts";
import { type UpstreamContext, settlement, underPolicy } from "../../upstream/forward/policy.ts";
import { runUnderClientGone } from "../../upstream/forward/client-gone.ts";
import { legacyWithRetry } from "./legacy.ts";

/**
 * The thinking level a request asks for.
 *
 * Several shapes reach the proxy, depending on the client and the dialect:
 *   `output_config.effort`  — the Anthropic spelling opencode and pi use
 *   `effort`                — explicit, and the only way to ask for `max`
 *   `reasoning_effort`      — the OpenAI spelling
 *   `thinking.budget_tokens` — the Anthropic spelling with a budget instead of a
 *                              level, where the level has to be recovered
 *
 * Qoder's own protocol has no per-request thinking switch: the tier *is* the
 * switch, so the level is translated into a tier here.
 */
export function extractEffort(body: Json): string | undefined {
  return effortOf(body);
}

export async function toQoder(req: ForwardRequest): Promise<void> {
  const { uctx: ctx, body, route, dialect, stream, ctx: out } = req;
  // Qoder speaks OpenAI natively, so the request is either already OpenAI or is
  // converted once.
  const openaiBody = dialect === "openai" ? { ...body } : anthropicToOpenAI(body);
  openaiBody.stream = stream;

  // Read the effort from the original request: the dialect conversion drops the
  // Anthropic spelling (`output_config.effort`), and that is where opencode and
  // pi put it.
  const effort = extractEffort(body);
  // The region is the platform's, not an account's: the global and the China
  // Qoder are two platforms, each with its own endpoints.
  const region: QoderRegion = platformOf(route.platform)?.region === "cn" ? "cn" : "global";
  const { model, key } = resolveModelRoute(upstreamModel(route), effort, region);
  if (ctx.logRoute) {
    log.info(`[ROUTE] model=${route.model} region=${region} effort=${effort ?? "-"} -> upstream key=${key}`);
  }
  await toQoderLegacy(ctx, openaiBody, model, key, dialect, stream, out, region, route.label, route.platform);
}

/**
 * The CLI's own (COSY) protocol — the only one the upstream has.
 *
 * Its response is Qoder's own frame format, so the frames are unwrapped into
 * plain OpenAI chunks and then converted like any other upstream. The non-
 * streaming case has no upstream equivalent, so the chunks are collected and
 * reassembled into one completion.
 */
export async function toQoderLegacy(
  ctx: UpstreamContext,
  openaiBody: Record<string, unknown>,
  model: QoderModel | undefined,
  key: string,
  dialect: Dialect,
  stream: boolean,
  out: Koa.Context,
  region: QoderRegion,
  label?: string,
  platform = "qoder",
): Promise<void> {
  const settle = settlement();
  // 老协议发的是同一个固定上限（下面 parameters 里的 max_tokens）。
  ctx.upstreamMaxTokens = QODER_CLIENT_MAX_TOKENS;
  // An id that is not in the catalogue is passed through unchanged: the upstream
  // rejects it with a clear message, which beats the proxy guessing at one.
  const modelKey = model?.key ?? key;
  const answeredAs = label ?? model?.id ?? modelKey;
  // 客户端走了就把上游停掉：上游还在算就是在计费，账号还占着。
  //
  // 非流式那条路尤其要紧：答复要等整个上游的答复读完才发出去，客户端在这
  // 中间走了（超时、按了取消），没人停上游的话它就接着算到超时（2026-11-03，
  // 作者复查发现）。
  await runUnderClientGone(out, async (guard) => {
    const chunks = await underPolicy(
      platform,
      "qoder",
      async (account) =>
        legacyWithRetry(
          () =>
            legacyChatCompletion(
              {
                messages: Array.isArray(openaiBody.messages) ? openaiBody.messages : [],
                tools: Array.isArray(openaiBody.tools) ? openaiBody.tools : undefined,
                modelKey,
                displayName: model?.name ?? modelKey,
                // The same number the simulated client sends.
                maxTokens: QODER_CLIENT_MAX_TOKENS,
                reasoning: model?.reasoning ?? false,
                contextWindow: model?.context,
              },
              { providerId: account.id, region, signal: guard.signal },
            ).catch((e) => {
              // 客户端走了不是上游的错：策略看到的是这个，它才不会给账号记冷却。
              throw guard.fail(e) ?? e;
            }),
          ctx.profile.queuedRetryMs ?? 10000,
        ),
      settle,
      ctx.availability,
    );

    if (!stream) {
      // The legacy protocol has no non-streaming answer, so the chunks are
      // collected and reassembled into one completion.
      let completion: Json;
      try {
        completion = await collectOpenAIChunks(chunks, answeredAs);
      } catch (e) {
        // 客户端走了不是上游的错：账号不该记冷却，这个请求也不该再打一次。
        const gone = guard.fail(e);
        if (gone) {
          settle.failure(gone);
          throw gone;
        }
        // 帧读到一半断了：那是上游的失败，账号要记冷却。
        settle.failure(e);
        throw e;
      }
      deliverJson(out, dialect, "openai", completion, answeredAs, ctx.onUsage);
      settle.success();
      return;
    }

    // 流式那条路：答复是边读边发的，客户端走了由答复那一层管（见
    // lib/upstream/forward/index.ts 的 replyState）。这里不再盯 —— 流式那条路的客户端
    // 走了，靠的是答复那一层自己的监听器与看门狗。
    guard.done();
    try {
      await deliverOpenAIChunks(out, chunks, dialect, answeredAs, ctx.onUsage, (e) => settle.failure(e));
      settle.success();
    } catch (e) {
      settle.failure(e);
      throw e;
    }
  });
}


/** Collect a chunk stream into a single chat completion. */
export async function collectOpenAIChunks(
  chunks: AsyncGenerator<Json>,
  model: string,
): Promise<Json> {
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  let content = "";
  let reasoning = "";
  let finishReason: string | null = null;
  const toolCalls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>();
  let usage: Json | undefined;

  for await (const chunk of chunks) {
    if (chunk.usage) usage = chunk.usage;
    // 上游有时用 200 回一个错：正文里只有业务码，没有答复。当成正常的帧
    // 的话，客户端收到一个空的 200 答复（2026-11-03）。
    if (isBusinessErrorEnvelope(chunk)) {
      const code = businessCodeOfPayload(chunk) ?? 0;
      const said = typeof chunk.msg === "string" ? chunk.msg : typeof chunk.message === "string" ? chunk.message : "";
      throw withBusinessCode(
        new AuthError(`upstream rejected the request (${code})`, scrubForClient(said, 300) || "upstream rejected the request", 502),
        code,
      );
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const index = typeof call.index === "number" ? call.index : 0;
      const existing = toolCalls.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
      if (call.id) existing.id = call.id;
      if (call.function?.name) existing.function.name = call.function.name;
      if (typeof call.function?.arguments === "string") existing.function.arguments += call.function.arguments;
      toolCalls.set(index, existing);
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }

  const message: Json = { role: "assistant", content: toolCalls.size ? null : content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size) message.tool_calls = [...toolCalls.entries()].map(([index, call]) => ({ index, ...call }));

  return {
    id: completionId,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason ?? "stop" }],
    usage: usage
      ? {
          prompt_tokens: usage.prompt_tokens ?? 0,
          completion_tokens: usage.completion_tokens ?? 0,
          total_tokens: usage.total_tokens ?? 0,
        }
      : undefined,
  };
}
