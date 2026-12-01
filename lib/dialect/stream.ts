import type { Json } from "../core/json.ts";
import { cachedInputOfOpenAI, type Usage } from "./cache.ts";
import { AuthError } from "../account/credential.ts";
import { randomUUID } from "node:crypto";
import { readSseEvents, sseData, sseEvent, SSE_DONE } from "../core/sse-stream.ts";
import { scrubForClient } from "../core/log-scrub.ts";


/* ------------------------------------------------------------------ *
 * Streaming response conversion
 * ------------------------------------------------------------------ */

/**
 * OpenAI chunks → Anthropic SSE events.
 *
 * Takes parsed chunks rather than a byte stream, because two different upstreams
 * produce them: the new protocol streams plain OpenAI SSE, the legacy protocol
 * wraps each chunk in its own frame format.
 */
export async function* openaiStreamToAnthropic(
  chunks: AsyncIterable<Json>,
  model: string,
  onUsage?: (usage: Usage) => void,
): AsyncGenerator<string> {
  const messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let started = false;
  // Anthropic block indexes have to be contiguous, so thinking and text each take
  // one and the order they appear in decides the numbering.
  let nextIndex = 0;
  let textIndex = -1;
  let thinkingIndex = -1;
  let textOpen = false;
  let thinkingOpen = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let writtenTokens = 0;
  let reasoningTokens = 0;
  // The OpenAI dialect reports the usage in the last chunk, which can arrive
  // after the chunk that carries the finish reason. The stream therefore is not
  // over until the upstream says so.
  let finalStopReason = "";
  let finished = false;
  // 每路工具调用一行：块号（-1 = 还没开）、已发出的参数（不重发已发过的部分）。
  const toolCalls = new Map<number, { id: string; name: string; args: string; blockIndex: number; emitted: number }>();

  async function* start(usage?: Json): AsyncGenerator<string> {
    if (started) return;
    started = true;
    yield sseEvent("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: usage?.input_tokens ?? 0, output_tokens: usage?.output_tokens ?? 0 },
      },
    });
  }

  for await (const chunk of chunks) {
    // 上游偶尔发 `data: null` 这一帧（流末尾的哨兵）。它的意思是「没有内容」，
    // 不是失败：在这里放行。否则下一行读 `chunk.usage` 会抛 TypeError，整条
    // 答复变成一个 api_error（线上就是这样，一秒断流）。
    if (!chunk) continue;
    if (chunk.usage) {
      inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
      outputTokens = chunk.usage.completion_tokens ?? outputTokens;
      cachedTokens = cachedInputOfOpenAI(chunk.usage) || cachedTokens;
      writtenTokens = chunk.usage.cache_creation_input_tokens ?? writtenTokens;
      reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
    }
    // After the finish reason the upstream may still send the usage; anything
    // else would arrive out of order and is dropped.
    if (finished) continue;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    // 上游只要开口了就把 message_start 发出去：客户端在这一帧之后就知道流开着，
    // 不会因为「第一块内容还没来」而干等（扣住的年代它等的是整条帧）。
    if (!started) yield* start();

    if (typeof delta.content === "string" && delta.content.length) {
      if (!started) yield* start();
      if (!textOpen) {
        textIndex = nextIndex++;
        textOpen = true;
        yield sseEvent("content_block_start", {
          type: "content_block_start",
          index: textIndex,
          content_block: { type: "text", text: "" },
        });
      }
      yield sseEvent("content_block_delta", {
        type: "content_block_delta",
        index: textIndex,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    // Reasoning arrives on a separate channel in the OpenAI dialect.
    const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : delta.reasoning;
    if (typeof reasoning === "string" && reasoning.length) {
      if (!started) yield* start();
      if (!thinkingOpen) {
        thinkingIndex = nextIndex++;
        thinkingOpen = true;
        yield sseEvent("content_block_start", {
          type: "content_block_start",
          index: thinkingIndex,
          content_block: { type: "thinking", thinking: "" },
        });
      }
      yield sseEvent("content_block_delta", {
        type: "content_block_delta",
        index: thinkingIndex,
        delta: { type: "thinking_delta", thinking: reasoning },
      });
    }

    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const index = typeof call.index === "number" ? call.index : 0;
      const existing = toolCalls.get(index) ?? { id: "", name: "", args: "", blockIndex: -1, emitted: 0 };
      if (call.id) existing.id = call.id;
      if (call.function?.name) existing.name = call.function.name;
      const incoming = typeof call.function?.arguments === "string" ? call.function.arguments : "";
      existing.args += incoming;
      toolCalls.set(index, existing);
      // 名字到了就把这个工具块开出来：Anthropic 的协议允许 input 先空着，
      // 参数用 input_json_delta 一片一片补。等参数收全再发等于把整段扣住。
      if (existing.name && existing.blockIndex < 0) {
        existing.blockIndex = nextIndex++;
        yield sseEvent("content_block_start", {
          type: "content_block_start",
          index: existing.blockIndex,
          content_block: { type: "tool_use", id: existing.id || `toolu_${randomUUID().slice(0, 12)}`, name: existing.name, input: {} },
        });
      }
      if (existing.blockIndex >= 0 && incoming.length > 0) {
        existing.emitted += incoming.length;
        yield sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: existing.blockIndex,
          delta: { type: "input_json_delta", partial_json: incoming },
        });
      }
    }

    if (choice.finish_reason) {
      if (!started) yield* start();
      if (textOpen) {
        yield sseEvent("content_block_stop", { type: "content_block_stop", index: textIndex });
        textOpen = false;
      }
      if (thinkingOpen) {
        yield sseEvent("content_block_stop", { type: "content_block_stop", index: thinkingIndex });
        thinkingOpen = false;
      }
      // 工具块已经边到边开过了，这里只收尾：参数一个都没到的（空调用）补一个
      // 空对象，别让客户端拿到一个没有 delta 的 tool_use 块。
      for (const call of toolCalls.values()) {
        if (call.blockIndex < 0) {
          call.blockIndex = nextIndex++;
          yield sseEvent("content_block_start", {
            type: "content_block_start",
            index: call.blockIndex,
            content_block: { type: "tool_use", id: call.id || `toolu_${randomUUID().slice(0, 12)}`, name: call.name, input: {} },
          });
          yield sseEvent("content_block_delta", {
            type: "content_block_delta",
            index: call.blockIndex,
            delta: { type: "input_json_delta", partial_json: "{}" },
          });
        }
        yield sseEvent("content_block_stop", { type: "content_block_stop", index: call.blockIndex });
      }
      const stopReason = choice.finish_reason === "length" ? "max_tokens" : choice.finish_reason === "tool_calls" ? "tool_use" : "end_turn";
      finalStopReason = stopReason;
      // The stream is not over yet: the usage may still be coming.
      finished = true;
    }
  }

  if (!started) yield* start();
  if (textOpen) yield sseEvent("content_block_stop", { type: "content_block_stop", index: textIndex });
  if (thinkingOpen) yield sseEvent("content_block_stop", { type: "content_block_stop", index: thinkingIndex });
  yield sseEvent("message_delta", {
    type: "message_delta",
    delta: { stop_reason: finalStopReason || "end_turn", stop_sequence: null },
    // The Anthropic dialect reports the input tokens in the first frame, but the
    // OpenAI dialect only knows them at the end — so they ride along here, and a
    // client that reads them from the last frame finds them.
    usage: {
      // Anthropic 的 input_tokens 只算没命中缓存的（见 dialect/cache.ts）。
      input_tokens: Math.max(0, inputTokens - cachedTokens - writtenTokens),
      output_tokens: outputTokens,
      ...(cachedTokens ? { cache_read_input_tokens: cachedTokens } : {}),
      ...(writtenTokens ? { cache_creation_input_tokens: writtenTokens } : {}),
      ...(reasoningTokens ? { output_tokens_details: { thinking_tokens: reasoningTokens } } : {}),
    },
  });
  onUsage?.({
    input_tokens: Math.max(0, inputTokens - cachedTokens - writtenTokens),
    output_tokens: outputTokens,
    ...(cachedTokens ? { cache_read_input_tokens: cachedTokens } : {}),
    ...(writtenTokens ? { cache_creation_input_tokens: writtenTokens } : {}),
    ...(reasoningTokens ? { output_tokens_details: { thinking_tokens: reasoningTokens } } : {}),
  });
  yield sseEvent("message_stop", { type: "message_stop" });
}

/** Anthropic stream → OpenAI SSE chunks. */
export async function* anthropicStreamToOpenAI(
  body: ReadableStream<Uint8Array>,
  model: string,
  onUsage?: (usage: Usage) => void,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  let roleSent = false;
  let finished = false;
  const toolIndex = new Map<number, number>();
  let nextToolIndex = 0;
  // The Anthropic dialect reports the input tokens in the first frame and the
  // output tokens in the last one, so they are collected and the OpenAI chunk
  // carries them at the end.
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let writtenTokens = 0;

  const chunk = (delta: Json, finishReason: string | null = null, usage?: Json) =>
    sseData({
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    });

  for await (const ev of readSseEvents(body, signal)) {
    if (!ev.data || ev.data === "[DONE]") continue;
    let evt: Json;
    try {
      evt = JSON.parse(ev.data);
    } catch {
      continue;
    }

    if (evt.type === "error") {
      const detail = evt.error ?? evt;
      throw new AuthError(
        `upstream stream error (${detail?.type ?? "unknown"})`,
        typeof detail?.message === "string"
          ? scrubForClient(detail.message, 300)
          : scrubForClient(JSON.stringify(detail), 300),
        502,
      );
    }
    if (evt.type === "message_start") {
      const usage = evt.message?.usage ?? {};
      inputTokens = usage.input_tokens ?? inputTokens;
      cachedTokens = usage.cache_read_input_tokens ?? cachedTokens;
      writtenTokens = usage.cache_creation_input_tokens ?? writtenTokens;
      if (!roleSent) {
        roleSent = true;
        yield chunk({ role: "assistant", content: "" });
      }
      continue;
    }
    if (evt.type === "content_block_start") {
      const block = evt.content_block ?? {};
      if (block.type === "tool_use") {
        const idx = nextToolIndex++;
        toolIndex.set(evt.index ?? 0, idx);
        yield chunk({
          tool_calls: [
            {
              index: idx,
              id: block.id ?? `call_${randomUUID().slice(0, 12)}`,
              type: "function",
              function: { name: block.name ?? "", arguments: "" },
            },
          ],
        });
      } else if (block.type === "thinking") {
        // OpenAI has no first-class thinking channel; reasoning_content is what the
        // ecosystem reads.
      }
      continue;
    }
    if (evt.type === "content_block_delta") {
      const delta = evt.delta ?? {};
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        if (!roleSent) {
          roleSent = true;
          yield chunk({ role: "assistant", content: "" });
        }
        yield chunk({ content: delta.text });
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        if (!roleSent) {
          roleSent = true;
          yield chunk({ role: "assistant", content: "" });
        }
        yield chunk({ reasoning_content: delta.thinking });
      } else if (delta.type === "input_json_delta") {
        const idx = toolIndex.get(evt.index ?? 0) ?? 0;
        yield chunk({
          tool_calls: [{ index: idx, function: { arguments: delta.partial_json ?? "" } }],
        });
      }
      continue;
    }
    if (evt.type === "message_delta") {
      const usage = evt.usage ?? {};
      if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
      if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
      const reason = evt.delta?.stop_reason;
      const mapped = reason === "max_tokens" ? "length" : reason === "tool_use" ? "tool_calls" : reason ? "stop" : null;
      if (mapped) {
        finished = true;
        yield chunk({}, mapped);
      }
      continue;
    }
    if (evt.type === "message_stop") {
      if (!finished) yield chunk({}, "stop");
      const usage = openaiUsage(inputTokens, outputTokens, cachedTokens, writtenTokens);
      onUsage?.(usage);
      yield chunk({}, null, usage);
      yield SSE_DONE;
      return;
    }
  }
  if (!finished) yield chunk({}, "stop");
  const usage = openaiUsage(inputTokens, outputTokens, cachedTokens, writtenTokens);
  onUsage?.(usage);
  yield chunk({}, null, usage);
  yield SSE_DONE;
}

/** The usage in the OpenAI shape. */
function openaiUsage(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  writtenTokens = 0,
): Usage {
  // OpenAI 的 prompt_tokens 是全部输入：Anthropic 的 input_tokens 只是没命中
  // 缓存的那部分，命中读到的与写进去的都要算进去（见 dialect/cache.ts）。
  const prompt = inputTokens + cachedTokens + writtenTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: outputTokens,
    total_tokens: prompt + outputTokens,
    ...(cachedTokens ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    ...(cachedTokens ? { prompt_cache_hit_tokens: cachedTokens } : {}),
    ...(writtenTokens ? { cache_creation_input_tokens: writtenTokens } : {}),
  };
}

