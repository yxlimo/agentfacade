import { log } from "../../core/log.ts";
import type Koa from "koa";
import type { Usage } from "../../dialect/cache.ts";
import type { Json } from "../../core/json.ts";
import type { AnswerFinish, AnswerSegments } from "./context.ts";
import { readOpenAIChunks, readSseEvents, parseLooseJson, sseData, SSE_DONE } from "../../core/sse-stream.ts";
import { writeFrame, stopUpstream } from "./context.ts";
import { reportClientGone, reportFailure, clientMessageOf, failureLine, errorEvent } from "./failure.ts";
import { openAIErrorFrame, idleFinishToolArgsEnabled, StreamIdleError } from "./idle.ts";
import { watchFinish, countOpenAISegments } from "./classify.ts";
import { repairMessageStart } from "./repair.ts";

/**
 * 把上游的 Anthropic 流写给客户端，只改一处：message_start 里的模型名。
 *
 * 客户端问的是哪个模型，答复里就该是哪个 —— 上游可能用另一个名字（档位的
 * key，或者发布模型背后的真名）。别的帧逐字不动。
 *
 * With `pingMs` set, a `ping` event goes out whenever the upstream has been
 * quiet for that long. Some hops in front of the gateway (a local HTTP proxy,
 * a NAT gateway) drop idle connections, and a long thinking pause can keep the
 * stream quiet for minutes. The upstream sends `event: ping` right after
 * message_start but then goes silent while the model thinks, so we emit our
 * own.
 *
 * Two rules keep this safe:
 *   - only ping when the stream is actually idle, so a busy stream is not
 *     padded with useless events;
 *   - only ping on an SSE frame boundary, because writing one in the middle
 *     of an upstream frame would corrupt the client's parse.
 */
export async function writeAnthropicFrames(
  body: ReadableStream<Uint8Array>,
  ctx: Koa.Context,
  model: string,
  pingMs = 0,
  onFailure?: (error: unknown) => void,
  abort?: AbortController,
): Promise<void> {
  let lastActivity = Date.now();
  let warnedMissingMessage = false;
  // ping 也要认背压：客户端读得慢时，ping 不能自己把缓冲区填满，也不能
  // 因为「写不进去」而把整条流砍了。
  //
  // 它也不能有权把一条正在前进的连接掐掉：ping 走的是同一个看门狗，而看门狗
  // 量的是「最早那一帧等了多久」—— ping 每 5 秒一发（不等前面那帧发出去），
  // 所以它不能把期限往后推（2026-11-02，作者复查发现：ping 一推，看门狗就
  // 永远等不到那个上限，等于没有）。
  //
  // 所以 ping 自己排队：上一帧 ping 还在等，就不再发新的。
  let pingPending = false;
  const writePing = () => {
    if (ctx.res.writableEnded || ctx.res.destroyed) return;
    if (pingPending) return;
    if (Date.now() - lastActivity < pingMs) return;
    pingPending = true;
    void writeFrame(ctx, 'event: ping\ndata: {"type":"ping"}\n\n').then((ok) => {
      pingPending = false;
      if (ok) lastActivity = Date.now();
    });
  };
  const pingTimer = pingMs > 0 ? setInterval(writePing, Math.min(pingMs, 5000)) : null;
  pingTimer?.unref?.();
  try {
    for await (const event of readSseEvents(body, abort?.signal)) {
      let data = event.data;
      if (event.event === "message_start" || (!event.event && data.includes('"message_start"'))) {
        const json = parseLooseJson(data);
        if (json) {
          const fixed = repairMessageStart(json, model);
          if (fixed.repaired && !warnedMissingMessage) {
            warnedMissingMessage = true;
            log.warn("[DELIVER] 上游的 message_start 没有 message，已补一个最小对象");
          }
          data = JSON.stringify(fixed.json);
        }
      }
      const frame = event.event ? `event: ${event.event}\ndata: ${data}\n\n` : `data: ${data}\n\n`;
      if (!(await writeFrame(ctx, frame))) {
        // 客户端走了：上游也别接着算（还在计费），这一条也不该记成成功。
        await stopUpstream(body, abort);
        reportClientGone(ctx, onFailure);
        break;
      }
      lastActivity = Date.now();
    }
    // 上游安静的时候客户端断开：上游的流到这里才结束。不报的话，这条请求
    // 会被记成成功 —— 客户端其实一个字都没拿到（2026-11-03，作者复查发现）。
    reportClientGone(ctx, onFailure);
  } catch (e) {
    log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
    await writeFrame(ctx, errorEvent(clientMessageOf(e)));
    reportFailure(onFailure, e);
    // The error event, the cooldown and the close are already handled; the
    // error itself must still reach the caller, which settles this answer as
    // a failure. Left here, a cut stream is recorded as a zero-token success.
    throw e;
  } finally {
    if (pingTimer) clearInterval(pingTimer);
    ctx.res.end();
  }
}

/** Forward an OpenAI stream, frame by frame. */
export async function pipeOpenAIChunks(
  body: ReadableStream<Uint8Array>,
  ctx: Koa.Context,
  onFinish?: (finish: AnswerFinish) => void,
  onUsage?: (usage: Usage) => void,
  model?: string,
  onFailure?: (error: unknown) => void,
  abort?: AbortController,
): Promise<void> {
  const counts: AnswerSegments = { content: 0, thinking: 0, tool: 0 };
  let finishReason: string | undefined;
  // 这条流里最后一帧的 id 与 created：补收尾帧的时候沿用它们。客户端按 id 把帧
  // 归组，凭空造一个新 id 会让它把这一帧当成另一条答复。
  let lastId: string | undefined;
  let lastCreated: number | undefined;
  const accFinish = (finish: AnswerFinish) => {
    // 计数在循环里自己数（见下面那句 countOpenAISegments），不从这里拿：流中途
    // 被打断时 watchFinish 走不到它那句 onFinish，而补收尾帧要用的是「已经送出
    // 去多少」。两边数的是同一批帧，同一份判据（countOpenAISegments）。
    finishReason = finish.reason;
  };
  let upstream = body;
  try {
    for (;;) {
      let roundGone = false;
      try {
        for await (const chunk of watchFinish(readOpenAIChunks(upstream, abort?.signal), accFinish, onUsage)) {
          if (model && chunk && typeof chunk === "object") chunk.model = model;
          countOpenAISegments(chunk, counts);
          if (typeof chunk?.id === "string") lastId = chunk.id;
          if (typeof chunk?.created === "number") lastCreated = chunk.created;
          const frame = sseData(chunk);
          if (!(await writeFrame(ctx, frame))) {
            // 客户端走了：上游也别接着算（还在计费），这一条也不该记成成功。
            await stopUpstream(upstream, abort);
            reportClientGone(ctx, onFailure);
            roundGone = true;
            break;
          }
        }
        if (roundGone) {
          reportClientGone(ctx, onFailure);
          await writeFrame(ctx, SSE_DONE);
          return;
        }
        // 上游的流结束了，但客户端可能早就走了（上游安静的时候它断开的）：那
        // 这一条不是成功 —— 客户端一个字都没拿到（2026-11-03，作者复查发现）。
        reportClientGone(ctx, onFailure);
        if (onFinish && (finishReason || counts.content + counts.thinking + counts.tool > 0)) {
          onFinish({ reason: finishReason ?? "未给", ...counts });
        }
        // 收尾帧只在最后一轮写：还要继续的轮次里 [DONE] 先扣着。
        await writeFrame(ctx, SSE_DONE);
        return;
      } catch (e) {
        // 上游把工具参数逐字吐完之后就不再说话了（没有 finish_reason、没有
        // `[DONE]`，连接挂着）：参数是完整的 JSON，这一轮其实已经做完了，缺的
        // 只是一帧收尾 —— 补上它，别把一条做完的答复报成失败。默认关，关着的时候
        // 这里一个字节都不多写（见 idleFinishToolArgsEnabled）。
        if (e instanceof StreamIdleError && e.phase === "mid-stream" && e.toolArgsReady && idleFinishToolArgsEnabled()) {
          log.warn(
            `[DELIVER] ${model ?? "?"} 静默但工具参数已收全，补收尾帧（工具帧 ${counts.tool} 个，正文 ${counts.content} 段）`,
          );
          const sent = await writeFrame(ctx, sseData(idleFinishChunk(lastId, lastCreated, model)));
          // 与正常收尾同一条路：先报「客户端还在不在」，再记账与收尾帧。
          reportClientGone(ctx, onFailure);
          if (!sent) return;
          onFinish?.({ reason: "tool_calls", ...counts });
          await writeFrame(ctx, SSE_DONE);
          return;
        }
        log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
        await writeFrame(ctx, openAIErrorFrame(e) ?? sseData({ error: { type: "api_error", message: clientMessageOf(e) } }));
        await writeFrame(ctx, SSE_DONE);
        reportFailure(onFailure, e);
        // 字节一个不变，错要抛给调用方：这条答复是失败的，不抛的话调用方
        // 记成成功（用量表上那些 0 token 的「成功」就是这么来的）。
        throw e;
      }
    }
  } finally {
    // The response has to end, or the client waits for a connection that never
    // closes.
    ctx.res.end();
  }
}

/**
 * 补的那个收尾帧。
 *
 * `id` 与 `created` 沿用这条流里最后一帧的值 —— 客户端按 `id` 把帧归到一条答复
 * 上，凭空造一个新 id 会让它把这一帧当成另一条。上游一个都没给的时候就整条省
 * 掉：造一个假的只会让下一次排查更难。
 */
function idleFinishChunk(id: string | undefined, created: number | undefined, model: string | undefined): Json {
  const chunk: Json = {};
  if (id !== undefined) chunk.id = id;
  chunk.object = "chat.completion.chunk";
  if (created !== undefined) chunk.created = created;
  if (model !== undefined) chunk.model = model;
  chunk.choices = [{ index: 0, delta: {}, finish_reason: "tool_calls" }];
  return chunk;
}
