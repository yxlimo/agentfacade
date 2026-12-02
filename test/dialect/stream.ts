// test/dialect/stream.ts — 流式方言转换：null 帧与缓存命中的 token 记账。
//
//   node --experimental-strip-types test/dialect/stream.ts
//
// 离线：只测转换器里的纯函数，不起网关，不连任何上游。
//
// 两件事：
//
// 1. 上游发来 `data: null` 这一帧时，转换器不能崩。
//    那个 bug（线上 2026-10-28，一天 28 次）：上游偶尔发 `data: null` —— 流末尾
//    的哨兵，意思是「没有内容」。转换器第一行就是 `if (chunk.usage)`，`chunk`
//    为 null 时直接抛 TypeError，被 deliver 的 catch 包成
//
//      {"type":"error","error":{"type":"api_error","message":"Cannot read properties of null (reading 'usage')"}}
//
//    客户端看到的是一句话都收不到的断流。null 帧现在直接跳过。
//    覆盖：
//      a. 中间夹一个 null 帧 → 不抛，正文照常出来；
//      b. null 帧不吞掉 usage（末尾那帧的 token 数仍要记上）；
//      c. 只有 null 帧 → 不抛，结论是正常收尾（不是错误）。
//
// 2. 流里的 usage 与响应那条路一样：命中缓存的那部分要另报，input_tokens 只算
//    没命中的那部分（口径在 lib/dialect/response.ts，那边是非流式的同一件事）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dialect-stream-"));
process.env.FACADE_DATA_DIR = tmp;

const { openaiStreamToAnthropic, anthropicStreamToOpenAI } = await import("../../lib/dialect/stream.ts");

import type { Json } from "../../lib/core/json.ts";
/** 把一组帧喂给转换器，返回它吐出来的每一帧。 */
async function frames(chunks: unknown[]): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of openaiStreamToAnthropic(
    (async function* () {
      // 转换器的注解是 AsyncIterable<Json>，但它必须容忍上游发来的 null 帧
      // （这正是本文件在钉的行为），所以在边界上收 unknown、喂之前断言一次。
      for (const chunk of chunks) yield chunk as Json;
    })(),
    "test-model",
  )) {
    out.push(String(frame));
  }
  return out;
}

section("中间夹一个 null 帧");

const mixed = await frames([
  { choices: [{ delta: { content: "hello" } }] },
  null,
  { choices: [{ delta: { content: " world" } }] },
]);
const joined = mixed.join("");
check("没有抛错", true);
check("正文照常出来", joined.includes("hello") && joined.includes(" world"), joined.slice(0, 200));
check("最后有 message_stop", joined.includes("message_stop"), joined.slice(-160));

section("null 帧不吞掉 usage");

const withUsage = await frames([
  { choices: [{ delta: { content: "hi" } }] },
  null,
  { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
]);
const usageFrame = withUsage.join("");
check("输入 token 记上了", usageFrame.includes('"input_tokens":7'), usageFrame.slice(-300));
check("输出 token 记上了", usageFrame.includes('"output_tokens":3'), usageFrame.slice(-300));

section("只有 null 帧");

const onlyNull = await frames([null, null]);
const nullJoined = onlyNull.join("");
check("没有抛错", true);
check("仍然正常收尾", nullJoined.includes("message_stop"), nullJoined.slice(-160));
check("没有 error 帧", !nullJoined.includes('"type":"error"'), nullJoined.slice(0, 200));

section("流里的 usage：命中缓存的另报");

const streamFrame = (
  await frames([
    { choices: [{ delta: { content: "hi" } }] },
    {
      choices: [],
      usage: { prompt_tokens: 3487, completion_tokens: 13, prompt_tokens_details: { cached_tokens: 3328 } },
    },
  ])
).join("");
check("流里的 input_tokens 也是没命中缓存的那部分", streamFrame.includes('"input_tokens":159'), streamFrame.slice(-400));
check("流里的 cache_read_input_tokens 也在", streamFrame.includes('"cache_read_input_tokens":3328'), streamFrame.slice(-400));

// Anthropic 的流 → OpenAI 的流
function sseBody(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(e));
      controller.close();
    },
  });
}

const anthropicFrames: string[] = [];
for await (const frame of anthropicStreamToOpenAI(
  sseBody([
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", usage: { input_tokens: 159, output_tokens: 0, cache_read_input_tokens: 3328 } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ]),
  "test-model",
)) {
  anthropicFrames.push(String(frame));
}
const anthropicStream = anthropicFrames.join("");
check("Anthropic 的流转成 OpenAI 时 prompt_tokens 是全部输入", anthropicStream.includes('"prompt_tokens":3487'), anthropicStream.slice(-400));
check("命中缓存的也在 prompt_tokens_details 里", anthropicStream.includes('"cached_tokens":3328'), anthropicStream.slice(-400));

fs.rmSync(tmp, { recursive: true, force: true });

finish();
