import { log } from "../../core/log.ts";
import type { Json } from "../../core/json.ts";
import type Koa from "koa";
import type { Usage } from "../../dialect/cache.ts";
import { anthropicStreamToOpenAI, openaiStreamToAnthropic } from "../../dialect/stream.ts";
import { anthropicToOpenAIResponse, openaiToAnthropicResponse } from "../../dialect/response.ts";
import { parseLooseJson, readOpenAIChunks, readSseEvents, sseData, SSE_DONE } from "../../core/sse-stream.ts";
import { rid, takeOver, sseHead, replyState, writeFrame, stopUpstream, onClientGone, onClientGoneTee, ClientGoneError } from "./context.ts";
import type { Dialect, UpstreamDialect, AnswerSegments, AnswerFinish } from "./context.ts";
import { peekStream, withStreamIdle, withIteratorIdle, openAIErrorFrame } from "./idle.ts";
import { countOpenAISegments, watchFinish } from "./classify.ts";
import { errorFromUpstreamPayload, reportFailure, reportClientGone, clientMessageOf, failureLine, errorEvent } from "./failure.ts";
import { pipeOpenAIChunks, writeAnthropicFrames } from "./frames.ts";

/** A stream of OpenAI chunks that are already parsed (the legacy protocol). */
export async function deliverOpenAIChunks(
  ctx: Koa.Context,
  chunks: AsyncIterable<Json>,
  dialect: Dialect,
  model: string,
  onUsage?: (usage: Usage) => void,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  ctx.res.setHeader("x-request-id", rid("req_"));
  // 与流入口同一条规矩：**先**读到第一帧，再发头。
  //
  // 有什么发什么指的是「读到的字节别扣在手里」，不是「头先发出去、再去看上游
  // 说什么」。第一帧之前一个字节都没写，这时上游拒绝或超时，路由层还能换目标
  // 或原样重发；先发了头就只能把一切失败变成 200 里藏一句 error（2026-11-05
  // 的用例又把这条钉回来：旧协议那个入口发头太早）。
  const gated = withIteratorIdle(chunks, `model=${model}`)[Symbol.asyncIterator]();
  const state = replyState(ctx);
  let first: IteratorResult<Json>;
  try {
    first = await gated.next();
  } catch (e) {
    if (e instanceof ClientGoneError) {
      reportClientGone(ctx, onFailure);
      ctx.res.end();
      return;
    }
    log.warn(`[DELIVER] 上游在内容出现之前就失败了：${failureLine(e)}`);
    reportFailure(onFailure, e);
    // 响应从没接管过：它还是 Koa 的，调用方写的 sendError 才会落到 socket 上。
    throw e;
  }
  if (state.gone) {
    reportClientGone(ctx, onFailure);
    ctx.res.end();
    return;
  }
  // 第一帧到了：现在才接管响应、发头。之后这一条流就是「来一帧发一帧」。
  takeOver(ctx);
  sseHead(ctx);
  // 已经读到的那一帧接回序列最前面：往下照旧一帧一帧发。
  const source: AsyncIterable<Json> = {
    [Symbol.asyncIterator]: async function* () {
      if (first.done) return;
      yield first.value;
      for (;;) {
        const next = await gated.next();
        if (next.done) return;
        yield next.value;
      }
    },
  };
  if (dialect === "openai") {
    try {
      for await (const chunk of source) {
        if (chunk?.usage && onUsage) onUsage(chunk.usage);
        if (model && chunk && typeof chunk === "object") chunk.model = model;
        if (!(await writeFrame(ctx, sseData(chunk)))) {
          reportClientGone(ctx, onFailure);
          break;
        }
      }
      // 上游安静的时候客户端断开：这条请求不算成功。
      reportClientGone(ctx, onFailure);
      await writeFrame(ctx, SSE_DONE);
    } catch (e) {
      log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
      await writeFrame(ctx, openAIErrorFrame(e) ?? errorEvent(clientMessageOf(e)));
      reportFailure(onFailure, e);
    }
    ctx.res.end();
    return;
  }
  try {
    for await (const chunk of openaiStreamToAnthropic(source, model)) {
      if (!(await writeFrame(ctx, chunk))) {
        reportClientGone(ctx, onFailure);
        break;
      }
    }
    // 上游安静的时候客户端断开：这条请求不算成功。
    reportClientGone(ctx, onFailure);
  } catch (e) {
    log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
    await writeFrame(ctx, errorEvent(clientMessageOf(e)));
    reportFailure(onFailure, e);
  }
  ctx.res.end();
}

/** A stream of Anthropic bytes. */
export async function deliverAnthropicStream(
  ctx: Koa.Context,
  body: ReadableStream<Uint8Array>,
  dialect: Dialect,
  model: string,
  pingMs = 0,
  onUsage?: (usage: Usage) => void,
  onFailure?: (error: unknown) => void,
  onFinish?: (finish: AnswerFinish) => void,
): Promise<void> {
  ctx.res.setHeader("x-request-id", rid("req_"));
  // 客户端走了的时候，这个信号让读上游的那个循环停下来。
  const abort = new AbortController();
  // **先**把「客户端走了」这件事听上，再去等上游的第一帧：第一帧可能要等
  // 几十秒，这段时间里客户端取消的连接没人听，上游就白算（还在计费）。
  const state = replyState(ctx);
  state.onGone = () => abort.abort();
  if (state.gone) abort.abort();
  // 上游安静了就当作它不会再说话。包在 tee 之前：tee 出来的两条支线都从这
  // 一个计时走，源头才不会因为没人读而挂在那里（挂着就是在计费）。
  let upstream: ReadableStream<Uint8Array>;
  try {
    // 上游的第一帧到了就立刻发头：头一落地（flushHeaders）就换不了目标，所以
    // 这一帧之前抛出去的错，路由层还能换账号或目标；这一帧之后我们只报错，
    // 由客户端自己重试。字节不再扣在手里等整条事件帧拼全 —— 那是客户端
    // 300 秒收不到任何字节的原因。
    upstream = await peekStream(withStreamIdle(body, `model=${model}`, {}, "anthropic"), abort.signal);
  } catch (e) {
    if (e instanceof ClientGoneError) {
      reportClientGone(ctx, onFailure);
      ctx.res.end();
      return;
    }
    log.warn(`[DELIVER] 上游在内容出现之前就失败了：${failureLine(e)}`);
    reportFailure(onFailure, e);
    // 响应从没接管过：它还是 Koa 的，调用方写的 sendError 才会落到 socket 上。
    throw e;
  }
  // 第一块内容读到了：现在才接管响应、发头。
  takeOver(ctx);
  sseHead(ctx);
  if (dialect === "anthropic") {
    // The bytes go to the client as they are, apart from one thing: the
    // message_start frame names the model, and it has to name the one the
    // client asked for. The upstream may know it by another name — a tier
    // key, or the name behind a published model.
    //
    // A copy is parsed on the side for the usage: the upstream puts the input
    // tokens in message_start and the output tokens in message_delta, and
    // nobody reads those unless someone parses them.
    const [toClient, toParser] = upstream.tee();
    // 看门狗断开连接时（客户端不读了）也要停上游：它还在吐字就是在计费。
    // tee 的两条支线都要取消，源头才停（取消一条，另一条还在读）。
    onClientGoneTee(ctx, [toClient, toParser], abort);
    const parsing = (async () => {
      const counts: AnswerSegments = { content: 0, thinking: 0, tool: 0 };
      let reason: string | undefined;
      try {
        for await (const event of readSseEvents(toParser, abort.signal)) {
          const json = parseLooseJson(event.data);
          if (onUsage && json?.usage) onUsage(json.usage);
          const type = json?.type;
          if (type === "content_block_delta") {
            const deltaType = json?.delta?.type;
            if (deltaType === "text_delta") counts.content++;
            else if (deltaType === "thinking_delta") counts.thinking++;
            else if (deltaType === "input_json_delta") counts.tool++;
          }
          if (type === "message_delta" && json?.delta?.stop_reason) reason = String(json.delta.stop_reason);
        }
      } catch {
        // The usage is a nice-to-have; the answer itself is what matters.
      }
      if (onFinish && (reason || counts.content + counts.thinking + counts.tool > 0)) {
        onFinish({ reason: reason ?? "未给", ...counts });
      }
    })();
    await writeAnthropicFrames(toClient, ctx, model, pingMs, onFailure, abort);
    // 等那条支线也收工：它不收，tee 的源头就还在吐字（还在计费）。
    await parsing;
    return;
  }
  // 看门狗断开连接时（客户端不读了）也要停上游：它还在吐字就是在计费。
  onClientGone(ctx, upstream, abort);
  try {
    const converted: AnswerSegments = { content: 0, thinking: 0, tool: 0 };
    let convertedReason: string | undefined;
    for await (const chunk of anthropicStreamToOpenAI(upstream, model, onUsage, abort.signal)) {
      if (onFinish && chunk.startsWith("data: {")) {
        const frame = parseLooseJson(chunk.slice(6));
        countOpenAISegments(frame, converted);
        if (frame?.choices?.[0]?.finish_reason) convertedReason = String(frame.choices[0].finish_reason);
      }
      if (!(await writeFrame(ctx, chunk))) {
        // 客户端走了：上游也别接着算（还在计费），这一条也不该记成成功。
        await stopUpstream(upstream, abort);
        reportClientGone(ctx, onFailure);
        break;
      }
    }
    // 上游安静的时候客户端断开：这条请求不算成功。
    reportClientGone(ctx, onFailure);
    if (onFinish && (convertedReason || converted.content + converted.thinking + converted.tool > 0)) {
      onFinish({ reason: convertedReason ?? "未给", ...converted });
    }
  } catch (e) {
    log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
    await writeFrame(ctx, dialect === "openai" ? (openAIErrorFrame(e) ?? errorEvent(clientMessageOf(e))) : errorEvent(clientMessageOf(e)));
    reportFailure(onFailure, e);
    ctx.res.end();
    // Same contract as the OpenAI path: the bytes stay as they are, and the
    // caller settles this answer as a failure instead of a zero-token success.
    throw e;
  }
  ctx.res.end();
}

/**
 * A stream of OpenAI chunks.
 *
 * The frames are parsed and written out again rather than copied, because an
 * upstream frame can be malformed — Qoder's last frame carries a raw newline
 * inside a string — and a client that cannot parse it loses the finish reason
 * and the usage with it.
 *
 * `onFailure` is called when the upstream stream breaks. The client gets an
 * error event either way; the caller is told too, because a stream that broke
 * is a failed call — the account is the one to blame, and the caller settles
 * it (see lib/upstream/forward/policy.ts).
 */
export async function deliverOpenAIStream(
  ctx: Koa.Context,
  body: ReadableStream<Uint8Array>,
  dialect: Dialect,
  model: string,
  onFinish?: (finish: AnswerFinish) => void,
  onUsage?: (usage: Usage) => void,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  ctx.res.setHeader("x-request-id", rid("req_"));
  // 客户端走了的时候，这个信号让读上游的那个循环停下来。
  const abort = new AbortController();
  // **先**把「客户端走了」这件事听上，再去等上游的第一帧。
  //
  // 推理模型的第一帧可能要等几十秒。这段时间里客户端按了取消（连接断了）：
  // 之前没人听这件事 —— 上游接着算，账号照付这几十秒，客户端一个字没拿到
  // （2026-11-03，作者复查发现）。
  const state = replyState(ctx);
  state.onGone = () => abort.abort();
  // 客户端在挂上监听器之前就走了：那个事件没人听见。这里补一次。
  if (state.gone) abort.abort();
  let upstream: ReadableStream<Uint8Array>;
  try {
    // 上游的**第一帧**：等它也要算「安静」，量的是首帧那个上限（比中途那个长：
    // 推理模型的第一个 token 常常要两分多钟）。这一帧到了就立刻发头 —— 客户端
    // 拿到的是「有什么发什么」，我们不再把字节扣在手里等一整条帧拼全。
    upstream = await peekStream(withStreamIdle(body, `model=${model}`, {}, "openai"), abort.signal);
  } catch (e) {
    if (e instanceof ClientGoneError) {
      reportClientGone(ctx, onFailure);
      ctx.res.end();
      return;
    }
    // 内容还没出现：**头还没发出去**，所以往外抛 —— 路由层还能换一个账号
    // 或目标，客户端最后拿到的是真实状态与上游原话。
    //
    // 以前这里把错吞成一条 error 帧（头在那之前就发了），换不了目标：生产上
    // fallback 的第三跳首帧就是 403，客户端拿到的是 200 里藏一句 error。
    log.warn(`[DELIVER] 上游在内容出现之前就失败了：${failureLine(e)}`);
    reportFailure(onFailure, e);
    // 响应从没接管过：它还是 Koa 的，调用方写的 sendError 才会落到 socket 上。
    throw e;
  }
  // 第一块内容读到了：现在才接管响应、发头。
  takeOver(ctx);
  sseHead(ctx);
  // 看门狗断开连接时（客户端不读了）也要停上游：它还在吐字就是在计费。
  onClientGone(ctx, upstream, abort);
  if (dialect === "openai") {
    await pipeOpenAIChunks(upstream, ctx, onFinish, onUsage, model, onFailure, abort);
    return;
  }
  try {
    for await (const chunk of openaiStreamToAnthropic(
      watchFinish(readOpenAIChunks(upstream, abort.signal), onFinish, onUsage),
      model,
    )) {
      if (!(await writeFrame(ctx, chunk))) {
        // 客户端走了：上游也别接着算（还在计费），这一条也不该记成成功。
        await stopUpstream(upstream, abort);
        reportClientGone(ctx, onFailure);
        break;
      }
    }
    // 上游安静的时候客户端断开：这条请求不算成功（客户端一个字都没拿到）。
    reportClientGone(ctx, onFailure);
  } catch (e) {
    // The headers are already out, so the failure goes back as an error event.
    log.warn(`[DELIVER] 发给客户端的错误事件：${failureLine(e)}`);
    await writeFrame(ctx, errorEvent(clientMessageOf(e)));
    reportFailure(onFailure, e);
    ctx.res.end();
    // 同 pipeOpenAIChunks：字节不变，错抛给调用方记账（头已发，换不了目标，
    // 调用方按失败收尾）。
    throw e;
  }
  ctx.res.end();
}

/** The whole answer, for a client that did not ask for a stream. */
export function deliverJson(
  ctx: Koa.Context,
  dialect: Dialect,
  from: UpstreamDialect,
  json: Json,
  model: string,
  onUsage?: (usage: Usage) => void,
): void {
  if (from === "openai" && json?.error) throw errorFromUpstreamPayload(json.error);
  let payload = json;
  if (dialect !== from) {
    payload =
      from === "openai"
        ? openaiToAnthropicResponse(json, model)
        : anthropicToOpenAIResponse(json, model);
  }
  // The answer names the model the client asked for. The upstream may know it
  // by another name — a tier key, or the name behind a published model — but
  // the client asked for this one. Both dialects: an Anthropic answer that
  // names the upstream's model is as confusing as an OpenAI one.
  if (payload && typeof payload === "object") {
    payload.model = model;
  }
  onUsage?.(payload?.usage);
  ctx.body = payload;
}

