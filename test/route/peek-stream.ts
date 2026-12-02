// test/route/peek-stream.ts — the first frame of an upstream answer.
//
//   node --experimental-strip-types test/route/peek-stream.ts
//
// 离线：只测一个纯函数，不起网关，不连任何上游。
//
// 那个 bug：peekStream 先 getReader() 锁住流，上游在正文里报错时又拿
// new Response(body) 把同一个流包了一次读，Node 直接抛
// "Response body object should not be disturbed or locked"，线上变成 500。
// 现在从同一个 reader 读完，并且靠解析（不是靠字符串）判断错误帧。
//
// 覆盖：
//   1. OpenAI 形状的错误帧 → 502，错误文案是上游那句；
//   2. Anthropic 形状的错误帧 → 502；
//   3. 正常的第一帧 → 不抛，字节与原始一致；
//   4. 正文里带引号的 "error" 字样 → 不抛（不再靠字符串判断）；
//   5. 空流 → 原样返回，不抛。
//
// Placement: what the assertions check is lib/router/deliver/idle.ts
// (peekStream — the first frame of the upstream answer), so the mirror path
// is test/router/deliver/idle.ts. That directory belongs to another domain,
// so this wave only annotated the file and left it here.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";
import type { UpstreamBusinessCode } from "../../lib/route/upstream-status.ts";
type Caught = Error & { hint?: string; status?: number } & UpstreamBusinessCode;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peek-stream-"));
process.env.FACADE_DATA_DIR = tmp;

const { peekStream } = await import("../../lib/router/deliver.ts");
const { AuthError } = await import("../../lib/account/credential.ts");


const encoder = new TextEncoder();

/** A stream that hands out the given chunks and then closes. */
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[i++]));
    },
  });
}

/** Every byte a stream gives out, joined. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/* ------------------------------------------------------------------ *
 * 1. OpenAI 形状的错误帧
 * ------------------------------------------------------------------ */

{
  const body = streamOf(['data: {"error":{"message":"boom"}}\n\n']);
  let caught: Caught | null = null;
  try {
    await peekStream(body);
  } catch (e) {
    caught = e as Caught;
  }
  check("上游在正文里报错 → 抛 AuthError", caught instanceof AuthError, String(caught));
  // 上游原话进 hint：分类读 message，客户端读 hint，两边都不能串。
  check("上游原话进了 hint", caught?.hint === "boom", String(caught?.hint));
  check("message 仍是通用那句", caught?.message === "upstream rejected the request", String(caught?.message));
  check("状态是 502", caught?.status === 502, String(caught?.status));
}

/* ------------------------------------------------------------------ *
 * 2. Anthropic 形状的错误帧
 * ------------------------------------------------------------------ */

{
  const body = streamOf(['data: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n']);
  let caught: Caught | null = null;
  try {
    await peekStream(body);
  } catch (e) {
    caught = e as Caught;
  }
  check("Anthropic 的 error 帧 → 抛 AuthError", caught instanceof AuthError, String(caught));
  check("Anthropic 的原话进了 hint", String(caught?.hint ?? "").includes("overloaded"), String(caught?.hint));
  check("Anthropic 的错误状态是 502", caught?.status === 502, String(caught?.status));
}

/* ------------------------------------------------------------------ *
 * 3. 正常的第一帧 → 字节不变
 * ------------------------------------------------------------------ */

{
  const chunks = ['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', "data: [DONE]\n\n"];
  const body = streamOf(chunks);
  let out: ReadableStream<Uint8Array> | null = null;
  let error: unknown = null;
  try {
    out = await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("正常的第一帧 → 不抛", error === null, String(error));
  const got = out ? await readAll(out) : new Uint8Array(0);
  const want = encoder.encode(chunks.join(""));
  check("正常的第一帧 → 字节与原始一致", sameBytes(got, want), `${got.length} vs ${want.length}`);
}

/* ------------------------------------------------------------------ *
 * 4. 正文里带引号的 "error" → 不误判
 * ------------------------------------------------------------------ */

{
  const body = streamOf(['data: {"choices":[{"delta":{"content":"use \\"error\\" here"}}]}\n\n']);
  let error: unknown = null;
  try {
    await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("正文里的 \"error\" 字样 → 不当成失败", error === null, String(error));
}

/* ------------------------------------------------------------------ *
 * 5. 空流 → 原样返回
 * ------------------------------------------------------------------ */

{
  const body = streamOf([]);
  let out: ReadableStream<Uint8Array> | null = null;
  let error: unknown = null;
  try {
    out = await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("空流 → 不抛", error === null, String(error));
  check("空流 → 原样返回", out === body);
}

/* ------------------------------------------------------------------ *
 * 6. 200 的正文里是一个错误信封（业务码在顶层）
 * ------------------------------------------------------------------ */

// 上游有时用 200 回一个错。这个信封没有 "error" 键，码在顶层：
// { code: 11128, msg: "...", displayMsg: {...} }。不认它的话，这条请求会被
// 当成一次成功的空答复 —— 客户端拿到一条空流，日志里是一次成功。
{
  const { readFixture } = await import("../shared/fixture-name.ts");
  const fixture = readFixture("workbuddy-channel-check-11128.json");
  const recorded = fixture?.body ?? "";

  for (const [name, payload] of [
    ["整个正文就是那个信封", recorded],
    ["包在一帧 data: 里", `data: ${recorded}\n\n`],
  ] as const) {
    const body = streamOf([payload]);
    let caught: Caught | null = null;
    try {
      await peekStream(body);
    } catch (e) {
      caught = e as Caught;
    }
    check(`${name} → 抛 AuthError`, caught instanceof AuthError, String(caught));
    check(`${name} → 业务码是 11128`, caught?.businessCode === 11128, String(caught?.businessCode));
    check(
      `${name} → hint 是上游自己那句话`,
      caught?.hint === "Illegal API invocation from an unapproved channel",
      String(caught?.hint),
    );
  }
}

// 正常的帧不能被当成错误信封：code 为 0 是「没有码」。
{
  const body = streamOf(['data: {"code":0,"data":{"x":1}}\n\n']);
  let error: unknown = null;
  try {
    await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("code 为 0 的正文不是错误", error === null, String(error));
}

/* ------------------------------------------------------------------ */

finish();
