// test/upstream/forward/idle.ts — 上游安静下来的时候，这条请求要有个尽头。
//
//   node --experimental-strip-types test/upstream/forward/idle.ts
//
// 离线：起一个本地的假上游和一个真的 HTTP 服务，不连任何真平台。
//
// 那两次事故（生产实录）：
//
//   21:00:12 [DELIVER] 发给客户端的错误事件：terminated
//   21:00:12 [REQ] POST /v1/messages model=coder-a → 200 304690ms from=pi
//
// 上游中途不吐数据，我们没有任何自己的空闲超时，靠 undici 默认的
// bodyTimeout: 300_000 兜底：客户端干等 5 分钟，最后收到的是 Node 自己那句
// `terminated` —— 既不是它能看懂的东西，也不该是网关该说的话。
//
// 覆盖：
//   1. 上游说了一帧就安静 → 客户端在**中途那个上限**之后收到一条 error 事件，
//      那句话是「上游不说话了（mid-stream）」，不含 terminated；
//   2. 上游一直在吐（每 40ms 一帧，共 10 帧）→ 一帧不少、没有 error 事件
//      （证明上限量的是「两帧之间」，不是总时长）；
//   3. 上游一帧都不吐 → 等的是**首帧那个上限**，超时后头还没发就往外抛
//      （路由层还能换目标），客户端一个字节收不到；
//   4. clientMessageOf 的判别力：内部字眼翻成人话，别的错误原样返回。
//
// 还有几段是 review 之后补的（都是同一个东西：这道闸只该量上游的安静，而
// 头只该在第一帧读成功之后才发）：
//   5. 上游一直在吐（Anthropic 入口，tee 那条路）→ 一帧不少；
//   6. 消费方自己停一会儿不读（慢客户端）→ 不算安静，一帧不丢、上游不取消；
//   7. 首帧就报错（错误帧 / 连接断）→ 头没发过，路由器能换目标：客户端拿到
//      第二个目标的完整答复，头只发一次；整条链都这样 → 客户端拿到真实状态
//      与上游原话，一个 SSE 头都没写过；
//   8. 首帧沉默走 fallback（不是写 error 帧），而中途沉默照旧写 error 帧 ——
//      两条分别成立，而且用的是各自那个上限；
//   9. 旧协议那个入口（AsyncIterable）同样：首帧读不到就不发头、往外抛；
//      它现在也有首帧超时与中途空闲上限（同语义的 withIteratorIdle），超时之后
//      把上游还回去；
//  10. 上限设成 0 → 闸关掉：上游一帧都不吐也不报超时；
//  11. 心跳（`: ping`）与零长度的块不算第一帧：首帧那一次量的是**绝对死线**，
//      不随读取重置 —— 否则一个先发心跳、再慢慢想的流就被中途那个短窗口砍了。
//
// 断言看的是**网关那一侧**加客户端收到的字节：客户端那边一个不读的 socket
// 连服务器关了它都察觉不到。
//
// 两个上限都在模块求值时读一次（`ROUTER_FIRST_FRAME_MS`、
// `ROUTER_STREAM_IDLE_MS`），所以必须在 import 之前设好 —— 见下面那两行
// `process.env`。两个值故意不一样：首帧与中途用的是哪一个，从错误自己报的
// `idleMs` 就能看出来。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { check, finish, section, sleep } from "../../shared/harness.ts";
import type Koa from "koa";
import type { Json } from "../../../lib/core/json.ts";
import type { UpstreamBusinessCode } from "../../../lib/upstream/status.ts";
type IdleFailure = Error & { name: string; phase?: string; idleMs?: number; hint?: string; toolArgsReady?: boolean };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stream-idle-"));
process.env.FACADE_DATA_DIR = tmp;
// 自测不能真等几分钟。两个值不一样：首帧那个比中途那个长，这样「首帧与中途
// 用的是哪一个」从错误自己报的 idleMs 就能看出来（两个值一样的话这条断言就
// 失去判别力）。
const IDLE_MS = 150;
const FIRST_FRAME_MS = 400;
process.env.ROUTER_STREAM_IDLE_MS = String(IDLE_MS);
process.env.ROUTER_FIRST_FRAME_MS = String(FIRST_FRAME_MS);

const {
  deliverOpenAIStream,
  deliverOpenAIChunks,
  deliverAnthropicStream,
  peekStream,
  sendError,
  StreamIdleError,
  withStreamIdle,
} = await import("../../../lib/upstream/forward/index.ts");
const { AuthError } = await import("../../../lib/core/auth-error.ts");
/** 开关拨完了要让下一条请求看到（见 setIdleFinishToolArgs）。 */
const { reloadConfig } = await import("../../../lib/system/config.ts");
/** 上游没把话说完就断了：客户端看到的那一句。 */
const CLOSED_EARLY = "upstream closed the connection before the answer finished";

// 整个测试的总时限。**不 unref**：这条测试里有「上游永远不说话」的场景，真要
// 是哪里挂住了，事件循环空掉之后 node 会直接退出、一条断言都不报 —— 那比红更糟。
const WATCHDOG_MS = 60_000;
const watchdog = setTimeout(() => {
  console.error(`\n[FAIL] 整个测试超过 ${WATCHDOG_MS / 1000}s 没跑完（网关可能挂住了）`);
  process.exit(1);
}, WATCHDOG_MS);
const encoder = new TextEncoder();

/** 一条 Anthropic 方言的 SSE 帧。 */
function anthropicFrame(name: string, payload: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** 一条 Anthropic 的 message_start（客户端要读的那一帧）。 */
function messageStart(): string {
  return anthropicFrame("message_start", {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "fake-model",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 0 },
    },
  });
}

/** 一条 OpenAI 方言的正文帧。 */
function openaiFrame(content: string): string {
  return (
    "data: " +
    JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "fake-model",
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    }) +
    "\n\n"
  );
}

/**
 * 一个假的上游。
 *
 * `gapMs`：帧与帧之间隔多久（上游是慢慢想、慢慢说的）。
 * `after`：说完之后干什么 —— `close` 收工，`stall` 一直不说话（连接还挂着，
 * 正是「上游卡住了」那个样子），`raw` 直接把 Node 自己那个错扔出来
 * （`TypeError: terminated`，undici 断流时抛的就是它）。
 * `onCancel`：上游那一侧被取消时叫它（安静到上限就该停手，别再占着连接）。
 */
function upstream(
  frames: string[],
  opts: { gapMs?: number; after?: "close" | "stall" | "raw"; onCancel?: () => void } = {},
): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (opts.gapMs) await sleep(opts.gapMs);
      if (sent < frames.length) {
        controller.enqueue(encoder.encode(frames[sent++]));
        return;
      }
      if (opts.after === "stall") {
        // 一直不说话：不 close、不再 enqueue。
        await new Promise<void>(() => {});
        return;
      }
      if (opts.after === "raw") {
        // undici 断流时抛的那个错：message 是 Node 的话，真正的原因在 cause 上。
        throw Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } });
      }
      controller.close();
    },
    cancel() {
      opts.onCancel?.();
    },
  });
}

/**
 * 一个按剧本走的假上游：每一步等一会儿再说一段。
 *
 * 心跳与零长度的块就是靠它造的：`text: ": ping\n\n"` 是心跳，`text: ""`
 * 是一个零长度的块。两者都**不是**答复开始说话了。
 *
 * `after`：剧本走完之后干什么 —— `close` 收工，`stall` 一直不说话。
 */
function scriptedUpstream(
  steps: { waitMs?: number; text?: string }[],
  after: "close" | "stall" = "close",
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= steps.length) {
        if (after === "stall") {
          await new Promise<void>(() => {});
          return;
        }
        controller.close();
        return;
      }
      const step = steps[i++];
      if (step.waitMs) await sleep(step.waitMs);
      controller.enqueue(encoder.encode(step.text ?? ""));
    },
    cancel() {
      onCancel?.();
    },
  });
}

/** 客户端收到的帧里那句错误话（两种方言的 error 形状都认）。 */
function errorMessageOf(frames: string[]): string {
  for (const frame of frames) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) continue;
    let json: Json;
    try {
      json = JSON.parse(data);
    } catch {
      continue;
    }
    if (json?.type === "error" && json.error?.message) {
      return String(json.error.message);
    }
    if (json?.error?.message) {
      return String(json.error.message);
    }
  }
  return "";
}

interface ServeResult {
  /** 客户端收到的帧。 */
  received: string[];
  /** 网关那个处理器什么时候回来的（ms，从起服务算起）。 */
  handlerMs: number;
  /** 网关有没有抛出来。 */
  handlerError: string | null;
  /** 网关抛出来那个错本身（要看它是哪一类）。 */
  thrown: IdleFailure | null;
  /** 网关报给调用方的失败（如果有）。 */
  failure: IdleFailure | null;
  /** 头 flush 了几次（SSE 头只能发一次）。 */
  flushes: number;
  /** 客户端拿到的 HTTP 状态与 content-type。 */
  status: number;
  contentType: string;
  /** 客户端收到的正文（错误答复用）。 */
  text: string;
}

/** 一个最小的 Koa 上下文：`sendError` 要用到的那几样（status、body、set）。 */
function fakeCtx(res: http.ServerResponse): Koa.Context {
  // Koa 的 `ctx.respond` 一开始不是 false（它只有被 `takeOver` 设成 false 时
  // 才拦着不写），所以这里也从一个「会写」的状态开始。设成 false 就等于把
  // 接管提前了，失败路径的 sendError 会白写一份谁都收不到的正文。
  const ctx = {
    res,
    status: 200,
    respond: true,
    set(headers: Record<string, string>) {
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    },
  };
  let body: Json | undefined;
  Object.defineProperty(ctx, "body", {
    get: () => body,
    set: (value: Json) => {
      body = value;
      // Koa 就是在这里写响应的，而且 `respond === false` 时它不写：那一份响应
      // 被答复那一层接管了。答复一个字都没写就往外抛的场合，那一层**没有**
      // 接管过响应，所以这里写的这一份才是客户端收到的真实状态。
      if (ctx.respond === false) return;
      if (res.headersSent || res.writableEnded) return;
      res.statusCode = ctx.status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(value));
    },
  });
  return ctx as unknown as Koa.Context;
}

/** 起一个服务，把假上游交给网关转发，把客户端收到的帧收回来。 */
async function serve(opts: {
  source?: ReadableStream<Uint8Array>;
  /** 旧协议那个入口收的是已经解析好的帧，不是字节流。 */
  iterable?: AsyncIterable<Json>;
  entry: "openai" | "anthropic" | "chunks";
  dialect: "openai" | "anthropic";
  /** 客户端每收到一帧就叫它（看帧是什么时候到的）。 */
  onFrame?: (frame: string, at: number) => void;
  /** 这一条答复交出去的时候报的那些数（reason 与三段计数）。 */
  onFinish?: (finish: { reason: string; content: number; thinking: number; tool: number }) => void;
}): Promise<ServeResult> {
  const started = Date.now();
  let handlerError: string | null = null;
  let thrown: IdleFailure | null = null;
  let failure: IdleFailure | null = null;
  let flushes = 0;
  let handlerDone: () => void = () => {};
  const handlerFinished = new Promise<void>((resolve) => {
    handlerDone = resolve;
  });

  const server = http.createServer(async (_req, res) => {
    // 一个最小的 Koa 上下文：只用到 res。
    const ctx = fakeCtx(res);
    const flush = res.flushHeaders.bind(res);
    res.flushHeaders = (() => {
      flushes++;
      return flush();
    }) as any;
    const report = (e: unknown) => {
      failure = e as IdleFailure;
    };
    try {
      if (opts.entry === "openai") {
        await deliverOpenAIStream(ctx, opts.source!, opts.dialect, "fake-model", opts.onFinish, undefined, report);
      } else if (opts.entry === "chunks") {
        await deliverOpenAIChunks(ctx, opts.iterable!, opts.dialect, "fake-model", undefined, report);
      } else {
        await deliverAnthropicStream(ctx, opts.source!, opts.dialect, "fake-model", 0, undefined, report);
      }
    } catch (e) {
      thrown = e as IdleFailure;
      handlerError = (e as Error)?.message ?? String(e);
    } finally {
      handlerDone();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  const received: string[] = [];
  let status = 0;
  let contentType = "";
  let text = "";
  const clientDone = new Promise<void>((resolve) => {
    const req = http.request(
      { port, host: "127.0.0.1", path: "/v1/messages", method: "POST" },
      (r) => {
        status = r.statusCode ?? 0;
        contentType = String(r.headers["content-type"] ?? "");
        r.on("data", (c) => {
          text += c.toString();
          let i: number;
          while ((i = text.indexOf("\n\n")) >= 0) {
            const frame = text.slice(0, i);
            received.push(frame);
            opts.onFrame?.(frame, Date.now());
            text = text.slice(i + 2);
          }
        });
        r.on("end", resolve);
        r.on("close", resolve);
        r.on("error", resolve);
      },
    );
    req.on("error", resolve);
    req.end("{}");
  });

  // 网关那一侧先完事：这是断言要看的东西。
  await Promise.race([handlerFinished, new Promise<void>((resolve) => setTimeout(resolve, 20_000))]);
  const handlerMs = Date.now() - started;

  // 客户端那边可能不结束（连接还挂着），给它一个上限，然后放掉。
  await Promise.race([clientDone, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);

  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return { received, handlerMs, handlerError, thrown, failure, flushes, status, contentType, text };
}

/* ---------------- 一个假的路由器 ---------------- */

/** 一个假目标的第一帧长什么样。 */
type Script =
  /** 200 的流，第一帧就是一个错误对象（上游拿 200 告诉你它不行）。 */
  | { first: "error-frame"; words: string }
  /** 第一帧之前连接就断了（undici 抛的那个错）。 */
  | { first: "raw" }
  /** 第一帧一直不来。 */
  | { first: "silent" }
  /** 上游一个字不说就收工了：空答复。 */
  | { first: "empty" }
  /** 只发信封（没有内容），然后闭嘴。 */
  | { first: "envelope-stall" }
  /** 发了内容，然后闭嘴。 */
  | { first: "content-stall"; text: string }
  /** 只发心跳，然后闭嘴。 */
  | { first: "ping-stall" }
  /** 正常答复。 */
  | { first: "answer"; text: string }
  /** 原样给出的上游帧，然后闭嘴：用来造工具调用的开局帧。 */
  | { first: "raw-frames-stall"; frames: string[] };

/** 按剧本内容造一个假上游的流。 */
function streamFor(script: Script): ReadableStream<Uint8Array> {
  switch (script.first) {
    case "error-frame":
      return upstream([`data: ${JSON.stringify({ error: { message: script.words } })}\n\n`]);
    case "raw":
      return upstream([], { after: "raw" });
    case "silent":
      return upstream([], { after: "stall" });
    case "empty":
      return upstream([]);
    case "envelope-stall":
      return upstream(
        [
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            model: "fake-model",
            choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          })}\n\n`,
        ],
        { after: "stall" },
      );
    case "content-stall":
      return upstream([openaiFrame(script.text)], { after: "stall" });
    case "ping-stall":
      return scriptedUpstream(
        [
          { waitMs: 0, text: ": ping\n\n" },
          { waitMs: 0, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        ],
        "stall",
      );
    case "raw-frames-stall":
      return upstream(script.frames, { after: "stall" });
    case "answer":
      return upstream([openaiFrame(script.text), "data: [DONE]\n\n"]);
  }
}

/** 按剧本造一个 Anthropic 方言的假上游流（给 anthropic 入口的路由测试用）。 */
function anthropicStreamFor(script: Script): ReadableStream<Uint8Array> {
  switch (script.first) {
    case "error-frame":
      return upstream([`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: script.words } })}\n\n`]);
    case "raw":
      return upstream([], { after: "raw" });
    case "silent":
      return upstream([], { after: "stall" });
    case "empty":
      return upstream([]);
    case "envelope-stall":
      return upstream([messageStart(), 'event: ping\ndata: {"type":"ping"}\n\n'], { after: "stall" });
    case "content-stall":
      return upstream(
        [
          messageStart(),
          anthropicFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: script.text },
          }),
        ],
        { after: "stall" },
      );
    case "ping-stall":
      return scriptedUpstream(
        [
          { waitMs: 0, text: ": ping\n\n" },
          { waitMs: 0, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        ],
        "stall",
      );
    case "raw-frames-stall":
      return upstream(script.frames, { after: "stall" });
    case "answer":
      return upstream([
        messageStart(),
        anthropicFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: script.text },
        }),
        anthropicFrame("message_stop", { type: "message_stop" }),
      ]);
  }
}

interface RouterResult extends ServeResult {
  /** 试了几个目标（路由层换目标就是加一）。 */
  attempts: number;
  /** 每一个目标自己的失败，按尝试先后。 */
  errors: IdleFailure[];
  /** 最后一个失败（看它是哪一种错）。 */
  lastError: IdleFailure | null;
}

/**
 * 一个假的路由器：按顺序试目标，第二帧以后的事不归它管。
 *
 * 这正是 lib/router/handle.ts 做的事：头没发出去就换下一个目标；全都失败就
 * 用真实状态码答（`sendError`），头发出去过的话就没得换了。
 */
async function serveAsRouter(scripts: Script[], entry: "stream" | "chunks" | "anthropic" = "stream"): Promise<RouterResult> {
  const started = Date.now();
  let flushes = 0;
  let attempts = 0;
  let handlerError: string | null = null;
  const errors: IdleFailure[] = [];
  let lastError: IdleFailure | null = null;
  let handlerDone: () => void = () => {};
  const handlerFinished = new Promise<void>((resolve) => {
    handlerDone = resolve;
  });

  const server = http.createServer(async (_req, res) => {
    const ctx = fakeCtx(res);
    const flush = res.flushHeaders.bind(res);
    res.flushHeaders = (() => {
      flushes++;
      return flush();
    }) as any;
    try {
      for (const script of scripts) {
        attempts++;
        try {
          if (entry === "chunks") {
            await deliverOpenAIChunks(ctx, chunksFor(script), "openai", "fake-model", undefined, () => {});
          } else if (entry === "anthropic") {
            await deliverAnthropicStream(ctx, anthropicStreamFor(script), "anthropic", "fake-model", 0, undefined, () => {});
          } else {
            await deliverOpenAIStream(ctx, streamFor(script), "openai", "fake-model", undefined, undefined, () => {});
          }
          // 接住了：这一条就是给客户端的答复。
          return;
        } catch (e) {
          lastError = e as IdleFailure;
          errors.push(e as IdleFailure);
          // 头已经发出去了：路由层只能在原地收尾，换不了目标。
          if (res.headersSent) return;
        }
      }
      // 整条链都失败，而且一个头都没发过：真实状态码与上游原话。
      sendError(ctx, lastError);
    } catch (e) {
      handlerError = (e as Error)?.message ?? String(e);
    } finally {
      handlerDone();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  const received: string[] = [];
  let rest = "";
  let status = 0;
  let contentType = "";
  const clientDone = new Promise<void>((resolve) => {
    const req = http.request(
      { port, host: "127.0.0.1", path: "/v1/messages", method: "POST" },
      (r) => {
        status = r.statusCode ?? 0;
        contentType = String(r.headers["content-type"] ?? "");
        r.on("data", (c) => {
          rest += c.toString();
          let i: number;
          while ((i = rest.indexOf("\n\n")) >= 0) {
            received.push(rest.slice(0, i));
            rest = rest.slice(i + 2);
          }
        });
        r.on("end", resolve);
        r.on("close", resolve);
        r.on("error", resolve);
      },
    );
    req.on("error", resolve);
    req.end("{}");
  });

  await Promise.race([handlerFinished, new Promise<void>((resolve) => setTimeout(resolve, 20_000))]);
  const handlerMs = Date.now() - started;
  await Promise.race([clientDone, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);

  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return { received, handlerMs, handlerError, thrown: lastError, failure: null, flushes, status, contentType, text: rest, attempts, errors, lastError };
}

/** 按剧本造一个旧协议那种「已经解析好的帧」的异步序列。 */
async function* chunksFor(script: Script): AsyncGenerator<Json> {
  switch (script.first) {
    case "error-frame":
      // 旧协议的上游拒掉一次请求时抛的就是这个（见 qoder 的 legacyError）：
      // 它不是一帧错误内容，是一个带状态与上游原话的错误。
      throw new AuthError("upstream rejected the request", script.words, 502);
    case "raw":
      throw Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } });
    case "silent":
      await new Promise<void>(() => {});
      return;
    case "empty":
      return;
    case "envelope-stall":
      yield { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] };
      await new Promise<void>(() => {});
      return;
    case "content-stall":
      yield { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: script.text } }] };
      await new Promise<void>(() => {});
      return;
    case "ping-stall":
      yield { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {} }] };
      await new Promise<void>(() => {});
      return;
    case "raw-frames-stall":
      return;
    case "answer":
      yield { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: script.text } }] };
      yield {
        id: "c1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      };
      return;
  }
}

/* ------------------------------------------------------------------ *
 * 1. 上游说了一帧就安静
 * ------------------------------------------------------------------ */

section("上游说了一帧就安静（Anthropic 入口）");

{
  let cancelled = false;
  const r = await serve({
    source: upstream([anthropicFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } })], { after: "stall", onCancel: () => (cancelled = true) }),
    entry: "anthropic",
    dialect: "anthropic",
  });
  const text = r.received.join("\n\n");
  const said = errorMessageOf(r.received);
  check("客户端收到了内容帧", text.includes("hello"), text.slice(0, 120));
  check("客户端收到了一条 error 事件", text.includes("event: error"), text.slice(0, 200));
  check("那句话说清了是流中途安静下来的", /upstream sent nothing for 150ms mid-stream/.test(said), said);
  check("那句话带上了是哪个模型", said.includes("model=fake-model"), said);
  check("那句话里没有 terminated", !/terminated/i.test(text), said);
  check("记账回调拿到的就是那条静默超时", r.failure?.name === "TimeoutError" && String(r.failure?.message).includes("sent nothing for 150ms mid-stream"), `${r.failure?.name}: ${String(r.failure?.message)}`);
  check("记账回调报错不影响客户端收到的字节", r.received.filter((f) => f.includes('"error"')).length === 1 && !/terminated/i.test(text), text.slice(0, 200));
  check("头只发了一次", r.flushes === 1, `${r.flushes} 次`);
  check("网关在中途上限之后很快就收工了", r.handlerMs < 5_000, `用了 ${r.handlerMs}ms`);
  check("上游那一侧被取消了", cancelled, "上游还挂着");
  check("网关报了「超时」", r.failure?.name === "TimeoutError", String(r.failure?.name));
  // 中途的那一次用的是中途那个上限，不是首帧那个。两个值故意不一样。
  check("中途超时报的是中途那个上限", r.failure?.idleMs === IDLE_MS, String(r.failure?.idleMs));
  check("中途超时的 phase 是 mid-stream", r.failure?.phase === "mid-stream", String(r.failure?.phase));
}

section("上游说了一帧就安静（OpenAI 入口）");

{
  let cancelled = false;
  const r = await serve({
    source: upstream([openaiFrame("hello")], { after: "stall", onCancel: () => (cancelled = true) }),
    entry: "openai",
    dialect: "openai",
  });
  const text = r.received.join("\n\n");
  const said = errorMessageOf(r.received);
  check("客户端收到了第一帧", text.includes("hello"), text.slice(0, 120));
  check("客户端收到了一条 error 帧", said !== "", text.slice(0, 200));
  check("那句话说清了是流中途安静下来的", /upstream sent nothing for 150ms mid-stream/.test(said), said);
  check("那句话里没有 terminated", !/terminated/i.test(text), said);
  check("网关把那条静默超时抛出来了", r.handlerError !== null && r.thrown?.name === "TimeoutError" && String(r.thrown?.message).includes("sent nothing for 150ms mid-stream"), `${r.thrown?.name}: ${r.handlerError ?? ""}`);
  check("抛错不影响客户端收到的字节", r.received.filter((f) => f.includes('"error"')).length === 1 && !/terminated/i.test(text), text.slice(0, 200));
  check("头只发了一次", r.flushes === 1, `${r.flushes} 次`);
  check("网关在中途上限之后很快就收工了", r.handlerMs < 5_000, `用了 ${r.handlerMs}ms`);
  check("上游那一侧被取消了", cancelled, "上游还挂着");
  check("网关报了「超时」", r.failure?.name === "TimeoutError", String(r.failure?.name));
  check("中途超时报的是中途那个上限", r.failure?.idleMs === IDLE_MS, String(r.failure?.idleMs));
}

/* ------------------------------------------------------------------ *
 * 1c. 上游中途断了：Node 自己那句话不许透给客户端
 * ------------------------------------------------------------------ */

// 生产实录就是这一条：`[DELIVER] 发给客户端的错误事件：terminated`。客户端
// 收到的是 `{"type":"error","error":{"message":"terminated"}}` —— 它既不是
// 「哪一类失败」，也不是客户端能处理的东西。
section("上游中途断了（Node 自己那句话）");

for (const [entry, dialect, first] of [
  ["anthropic", "anthropic", anthropicFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } })],
  ["openai", "openai", openaiFrame("hello")],
] as const) {
  const r = await serve({
    source: upstream([first], { after: "raw" }),
    entry,
    dialect,
  });
  const text = r.received.join("\n\n");
  const said = errorMessageOf(r.received);
  check(`[${entry}] 客户端收到了第一帧`, /hello|message_start/.test(text), text.slice(0, 120));
  check(`[${entry}] 客户端收到了一条 error`, said !== "", text.slice(0, 200));
  check(`[${entry}] 那句话是通用的「连接断了」`, said === CLOSED_EARLY, said);
  check(`[${entry}] 整条答复里没有 terminated`, !/terminated/i.test(text), text.slice(0, 200));
  check(`[${entry}] 网关报了上游的错`, r.failure instanceof TypeError, String(r.failure));
}

/* ------------------------------------------------------------------ *
 * 2. 上游一直在吐：量的是两帧之间，不是总时长
 * ------------------------------------------------------------------ */

section("上游一直在吐（每 40ms 一帧，共 10 帧）");

{
  // 整条流跑了 400ms 以上，比空闲上限（150ms）长得多。每两帧之间只有 40ms，
  // 所以一帧都不许丢 —— 按总时长算的话，这条流早就被砍了。
  const frames = Array.from({ length: 10 }, (_, i) => openaiFrame(`w${i}`));
  const r = await serve({
    source: upstream(frames, { gapMs: 40 }),
    entry: "openai",
    dialect: "openai",
  });
  const text = r.received.join("\n\n");
  const said = errorMessageOf(r.received);
  const bodies = r.received.filter((frame) => frame.startsWith("data: {"));
  check("十帧都送到了", bodies.length === 10, `${bodies.length} 帧`);
  check("每一帧的内容都在", frames.every((_, i) => text.includes(`w${i}`)), "");
  check("有收尾的 [DONE]", text.includes("[DONE]"), "");
  check("没有 error 帧", said === "", said);
  check("网关没有报失败", r.failure === null, String(r.failure));
  check("网关没有抛错", r.handlerError === null, r.handlerError ?? "");
}

/* ------------------------------------------------------------------ *
 * 2b. 上游一直在吐（Anthropic 入口，tee 那条路）
 * ------------------------------------------------------------------ */

section("上游一直在吐（Anthropic 入口，tee 那条路，每 40ms 一帧，共 10 帧）");

{
  // 同一条事，走 tee：源头被复制成两支（一支给客户端、一支解 usage），两支
  // 都得读到东西，源头才不会因为没人读而挂在那里。整条流跑 400ms 以上，比
  // 上限（150ms）长得多，每两帧之间只有 40ms —— 一帧都不许丢。
  const events = Array.from({ length: 10 }, (_, i) =>
    anthropicFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: `w${i}` },
    }),
  );
  const r = await serve({
    source: upstream([messageStart(), ...events], { gapMs: 40 }),
    entry: "anthropic",
    dialect: "anthropic",
  });
  const text = r.received.join("\n\n");
  const said = errorMessageOf(r.received);
  check("十帧都送到了", events.every((_, i) => text.includes(`w${i}`)), `${r.received.length} 帧`);
  check("没有 error 事件", said === "", said);
  check("网关没有报失败", r.failure === null, String(r.failure));
  check("网关没有抛错", r.handlerError === null, r.handlerError ?? "");
}

/* ------------------------------------------------------------------ *
 * 3. 上游一帧都不吐：等的是首帧那个上限，头还没发
 * ------------------------------------------------------------------ */

// 「等第一帧」与「流中途停住」是两件事，量它们的是两个值。推理模型的第一个
// token 常常要两分多钟（coder-a 那一类），拿中途那个上限去量等待，一条正常
// 在想的流就会被砍掉。
//
// 而且第一帧没读到的时候，头都没发：这时的错要往外抛，路由层才能换下一个
// 账号或目标（那时客户端拿到的是真实状态，不是 200 里藏一句 error）。
section("上游一帧都不吐（首帧沉默）");

for (const [entry, dialect] of [
  ["anthropic", "anthropic"],
  ["openai", "openai"],
] as const) {
  let cancelled = false;
  const r = await serve({
    source: upstream([], { after: "stall", onCancel: () => (cancelled = true) }),
    entry,
    dialect,
  });
  check(`[${entry}] 一个 SSE 头都没发`, r.flushes === 0, `${r.flushes} 次`);
  check(`[${entry}] 客户端一个帧也没收到`, r.received.length === 0, JSON.stringify(r.received).slice(0, 160));
  check(`[${entry}] 往外抛了（路由层能换目标）`, r.handlerError !== null, String(r.handlerError));
  check(`[${entry}] 上游那一侧被取消了`, cancelled, "上游还挂着");
  check(`[${entry}] 报给调用方的是「超时」`, r.failure?.name === "TimeoutError", String(r.failure?.name));
  check(`[${entry}] 这是首帧那一次超时`, r.failure?.phase === "first-frame", String(r.failure?.phase));
  // 首帧那次用的是**首帧那个上限**（比中途那个长），不是中途那个。
  check(`[${entry}] 等第一帧用的是首帧那个上限`, r.failure?.idleMs === FIRST_FRAME_MS, String(r.failure?.idleMs));
  check(
    `[${entry}] 那句人话说清了在等第一帧`,
    /upstream sent nothing for \d+ms waiting for the first frame/.test(String(r.failure?.message ?? "")),
    String(r.failure?.message),
  );
  check(`[${entry}] 网关在首帧上限之后很快就收工了`, r.handlerMs < 5_000, `用了 ${r.handlerMs}ms`);
}

/* ------------------------------------------------------------------ *
 * 3f. 心跳不是第一帧
 * ------------------------------------------------------------------ */

// SSE 的心跳是一条注释行（`: ping`），有些上游还会偶尔吐一个零长度的块。它们
// 说的是「我还活着」，不是「我开始说话了」。第一帧的额度是按**绝对死线**算的，
// 所以心跳不该把它换成中途那个短窗口 —— 不然一个先发心跳、再慢慢想两百秒才
// 出第一个 token 的流就被砍在中途，首帧那个更长的额度白设。

section("心跳帧与零长度的块都不算第一帧（首帧额度还在用）");

{
  let cancelled = false;
  const source = scriptedUpstream(
    [
      { waitMs: 0, text: ": ping\n\n" },
      { waitMs: 0, text: "" },
      // 这一段沉默比中途那个上限长、比首帧那个短：旧实现下它就会在这里被砍。
      { waitMs: 250, text: openaiFrame("第一句话") },
      { waitMs: 0, text: "data: [DONE]\n\n" },
    ],
    "close",
    () => (cancelled = true),
  );
  const reader = withStreamIdle(source, "model=fake-model", { firstFrameMs: 300, idleMs: 100 }).getReader();
  const decoder = new TextDecoder();
  const got: string[] = [];
  let error: unknown = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) got.push(decoder.decode(value));
    }
  } catch (e) {
    error = e;
  }
  const text = got.join("");
  check("没有超时", error === null, String((error as Error)?.message ?? error));
  check("心跳之后那一帧真的到了", text.includes("第一句话"), text.slice(0, 200));
  check("收尾帧也到了", text.includes("[DONE]"), text.slice(0, 200));
  check("上游没被取消", !cancelled, "心跳之后的沉默被当成安静到上限了");
}

section("首帧是绝对死线：心跳一直不断也不会把死线往后推");

{
  let cancelled = false;
  // 20 次心跳 × 50ms = 1 秒。死线是 200ms，而中途那个上限故意设成 5 秒：
  // 如果每读一块就重新计时，这条流一秒钟都超不了时 —— 那就证明死线是绝对的。
  const steps = Array.from({ length: 20 }, (_, i) => ({
    waitMs: 50,
    text: i % 4 === 0 ? "" : ": ping\n\n",
  }));
  const started = Date.now();
  const reader = withStreamIdle(scriptedUpstream(steps, "stall", () => (cancelled = true)), "model=fake-model", {
    firstFrameMs: 200,
    idleMs: 5_000,
  }).getReader();
  let error: IdleFailure | null = null;
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch (e) {
    error = e as IdleFailure;
  }
  const waited = Date.now() - started;
  check("超时了", error instanceof StreamIdleError, String(error?.name ?? error));
  check("算的是首帧那一次", error?.phase === "first-frame", String(error?.phase));
  check("用的是首帧那个上限", error?.idleMs === 200, String(error?.idleMs));
  check("死线是绝对的（在 400ms 内就超了，不是每读到心跳重算）", waited < 400, `等了 ${waited}ms`);
  check("上游被取消了", cancelled, "上游还挂着");
}

/* ------------------------------------------------------------------ *
 * 3b. 消费方自己停一会儿不读：慢客户端不是安静的上游
 * ------------------------------------------------------------------ */

section("消费方停一会儿不读（慢客户端不是安静的上游）");

// 计时只在**有 pending read** 的时候才走：消费方自己停着不读的时候，上游没吐
// 下一帧不是它安静，是没人要。默认的 highWaterMark（1）会预取一帧，于是停读
// 期间 `pull` 照样被叫着、计时照样走 —— 慢客户端被当成安静的上游砍掉，连已经
// 缓冲好的帧一起丢。
//
// 这条用例拿 withStreamIdle 包住的流当顶层消费方：在转发链路上量不到这件事
// （peekStream 与写帧循环一直在读，pending read 总是有的），量得到的是这道闸
// 自己的语义。
{
  const frames = Array.from({ length: 5 }, (_, i) => `data: f${i}\n\n`);
  let cancelled = false;
  // 上游的后续帧等消费方回来读：停读期间上游一句话不说（这是「慢客户端 +
  // 上游在想」那个组合），恢复读了立刻给。
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let sent = 0;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= frames.length) {
        controller.close();
        return;
      }
      if (sent >= 1) await released;
      controller.enqueue(encoder.encode(frames[sent++]));
    },
    cancel() {
      cancelled = true;
    },
  });

  const reader = withStreamIdle(source, "model=fake-model", { idleMs: IDLE_MS, firstFrameMs: FIRST_FRAME_MS }).getReader();
  const decoder = new TextDecoder();
  const got: string[] = [];
  let error: unknown = null;

  const first = await reader.read();
  if (!first.done && first.value) got.push(decoder.decode(first.value));

  // 消费方停 3× 上限：这段时间里没有 pending read，计时不该走。
  await sleep(3 * IDLE_MS);
  check("停着不读的时候上游没被取消", !cancelled, "上游在停读期间被取消了");

  release();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) got.push(decoder.decode(value));
    }
  } catch (e) {
    error = e;
  }

  check("全部帧都读到了", got.length === frames.length, `${got.length}/${frames.length} 帧`);
  check("没有超时", error === null, String((error as Error)?.message ?? error));
  check("上游没被取消", !cancelled, "上游被取消了");
}

/* ------------------------------------------------------------------ *
 * 3c. 首帧就报错：头没发过，路由器能换目标
 * ------------------------------------------------------------------ */

// 头一落地（sseHead 会 flushHeaders），路由层就不可能再换目标了：客户端拿到
// 的是 200 里藏一句 error。生产上 fallback 的第三跳就是这样 —— 首帧 403，
// 客户端却拿到了 200 的错误流（2026-11-04 实录）。
//
// 所以第一帧读成功之前不写头：读不到就往外抛。这里把一个假的路由器演一遍
// （跟 lib/router/handle.ts 一个意思：头没发就换下一个目标，全都失败就答真实
// 状态）。
section("首帧报错：第二个目标接手");

{
  const r = await serveAsRouter([
    { first: "error-frame", words: "上游说不行（第一跳）" },
    { first: "answer", text: "第二个目标的答复" },
  ]);
  const text = r.received.join("\n\n");
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("两个目标都试过了", r.attempts === 2, `${r.attempts} 次`);
  check("客户端拿到的是第二个目标的完整答复", text.includes("第二个目标的答复"), text.slice(0, 200));
  check("有收尾的 [DONE]", text.includes("[DONE]"), text.slice(0, 200));
  check("答复里没有第一个目标那句话", !text.includes("上游说不行"), text.slice(0, 200));
  check("没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
  // 硬约束：头只许发一次。第二次 sseHead 就是 ERR_HTTP_HEADERS_SENT（那一下
  // 会把一条已经开始的答复变成一个 500）。
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
  check("网关没有抛错", r.handlerError === null, r.handlerError ?? "");
}

section("首帧就是连接断（上游在吐第一帧之前就断了）");

{
  const r = await serveAsRouter([
    { first: "raw" },
    { first: "answer", text: "第二个目标的答复" },
  ]);
  const text = r.received.join("\n\n");
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("客户端拿到的是第二个目标的答复", text.includes("第二个目标的答复"), text.slice(0, 200));
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
  check("那句话里没有 terminated", !/terminated/i.test(text), text.slice(0, 200));
}

section("整条链首帧都失败：真实状态码与上游原话");

{
  const r = await serveAsRouter([
    { first: "error-frame", words: "第一跳说不行" },
    { first: "error-frame", words: "第二跳也说不行" },
  ]);
  check("客户端拿到的不是 200", r.status !== 200, `HTTP ${r.status}`);
  check("客户端拿到的是 502（上游拒绝）", r.status === 502, `HTTP ${r.status}`);
  // 一个 SSE 头都没写过：这才是「客户端拿到的是真实状态」的意思。
  check("一个 SSE 头都没写", r.flushes === 0, `${r.flushes} 次`);
  check("客户端拿到的不是事件流", !r.contentType.includes("text/event-stream"), r.contentType);
  check("两个目标都试过了", r.attempts === 2, `${r.attempts} 次`);
  // 上游原话不能丢：它才是「为什么拒」。
  const body = r.received.join("\n\n") || r.text;
  let json: Json | null = null;
  try {
    json = JSON.parse(body);
  } catch {
    /* not JSON */
  }
  const said = String(json?.hint ?? "");
  // hint 说的是最后那一个目标的原话（真实的路由层会把每一个都拼进去，见
  // handle.ts 的 summarizeFailures）；这里断言两件事：每一个目标自己的错误都
  // 带着它自己那句原话，而且客户端拿到的答复里看得到上游原话。
  const errors = r.errors;
  check(
    "每个目标自己的错都带着它自己那句原话",
    errors.length === 2 &&
      String(errors[0]?.hint ?? "").includes("第一跳说不行") &&
      String(errors[1]?.hint ?? "").includes("第二跳也说不行"),
    JSON.stringify(errors.map((e) => e?.hint)),
  );
  check("答复里带着上游原话", said.includes("第二跳也说不行"), said || body.slice(0, 200));
  check("答复里没有 terminated", !/terminated/i.test(body), body.slice(0, 200));
  // 答复一个字都没写就往外抛的时候，响应从来没被接管过：它还是 Koa 的，
  // sendError 写的 `ctx.body` 才会落到 socket 上。接管早了（读第一帧之前就
  // 设成 `respond = false`），客户端只能等到超时。
  check("客户端真的收到了答复（响应没被提前接管）", body.trim() !== "", body.slice(0, 160));
}

section("首帧沉默：换目标，不是写 error 帧");

// 与上面的第 1 节对照着看：同样的「安静」，发生在第一帧之前是能换目标的，
// 发生在中途就只能写一条 error 帧。两条必须分别成立。
{
  const r = await serveAsRouter([
    { first: "silent" },
    { first: "answer", text: "第二个目标的答复" },
  ]);
  const text = r.received.join("\n\n");
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("第二个目标接手了", text.includes("第二个目标的答复"), text.slice(0, 200));
  check("没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
  check("那一次失败是首帧超时", r.lastError?.phase === "first-frame", String(r.lastError?.phase));
  check("首帧超时用的是首帧那个上限", r.lastError?.idleMs === FIRST_FRAME_MS, String(r.lastError?.idleMs));
}

/* ------------------------------------------------------------------ *
 * 3d. 旧协议那个入口（AsyncIterable）
 * ------------------------------------------------------------------ */

// qoder 旧协议走的是 deliverOpenAIChunks：上游给的是已经解析好的帧，不是字节
// 流，但「第一帧读不到就不发头」是同一件事。
section("旧协议入口：首帧读不到就不发头");

{
  const r = await serveAsRouter(
    [
      { first: "raw" },
      { first: "answer", text: "第二个目标的答复" },
    ],
    "chunks",
  );
  const text = r.received.join("\n\n");
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("第二个目标接手了", text.includes("第二个目标的答复"), text.slice(0, 200));
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
  check("没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
}

{
  const r = await serveAsRouter([{ first: "error-frame", words: "旧协议第一帧就报错" }], "chunks");
  check("整条链首帧就失败：客户端拿到的不是 200", r.status !== 200, `HTTP ${r.status}`);
  check("客户端拿到的是 502", r.status === 502, `HTTP ${r.status}`);
  check("一个 SSE 头都没写", r.flushes === 0, `${r.flushes} 次`);
  const body = r.text;
  check("答复里带着上游原话", body.includes("旧协议第一帧就报错"), body.slice(0, 200));
}

/* ------------------------------------------------------------------ *
 * 3d2. 旧协议那个入口也有首帧超时
 * ------------------------------------------------------------------ */

// 以前这条路上一点计时都没有，只靠 undici 那个 5 分钟的 bodyTimeout 兼底：
// 客户端干等五分钟，最后收到的是 Node 自己那句 `terminated`。三个入口该是
// 一套东西（见 withIteratorIdle）。

section("旧协议入口：首帧也会超时，并且把上游还回去");

{
  let returned = false;
  // 一条永远不说第一句话的上游。`return` 记下来：超时之后上游那条流得收掉
  // （不收就还挂着、还占着账号）。
  const silent: AsyncIterable<Json> = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<Json>>(() => {}),
      return: async () => {
        returned = true;
        return { done: true, value: undefined };
      },
    }),
  };
  const r = await serve({ iterable: silent, entry: "chunks", dialect: "openai" });
  check("报的是首帧超时", r.thrown instanceof StreamIdleError, String(r.thrown?.name ?? r.thrown));
  check("算的是首帧那一次", r.thrown?.phase === "first-frame", String(r.thrown?.phase));
  check("用的是首帧那个上限", r.thrown?.idleMs === FIRST_FRAME_MS, String(r.thrown?.idleMs));
  check("一个 SSE 头都没发（路由层还能换目标）", r.flushes === 0, `${r.flushes} 次`);
  check("上游那一侧被收掉了", returned, "没调 return");
  check(
    "在那句人话里没有 terminated",
    !/terminated/i.test(String(r.thrown?.message ?? "")),
    String(r.thrown?.message),
  );
  check("没在首帧上限之后多等", r.handlerMs < 5_000, `用了 ${r.handlerMs}ms`);
}

// 控制组：首帧正常的时候一帧不少（计时不能把正常的流吃成一条 error）。
{
  const r = await serveAsRouter([{ first: "answer", text: "旧协议的正文" }], "chunks");
  const text = r.received.join("\n\n");
  check("控制组：客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("控制组：正文到了", text.includes("旧协议的正文"), text.slice(0, 200));
  check("控制组：收尾帧也到了", text.includes("[DONE]"), text.slice(0, 200));
  check("控制组：三帧一帧不少", r.received.length === 3, `${r.received.length} 帧`);
  check("控制组：没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
}

/* ------------------------------------------------------------------ *
 * 3e. 空答复：头照发，只有收尾帧
 * ------------------------------------------------------------------ */

// 第一帧读不到就抛，但「上游一个字不说就结束了」不是失败：那是一份空答复。
// 这个行径没有变（它一直是 200 + [DONE]），别因为改了吞错方式就把它弄成了失败。
section("空答复：不是失败");

{
  const r = await serveAsRouter([{ first: "empty" }]);
  const text = r.received.join("\n\n");
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("头写了", r.flushes === 1, `${r.flushes} 次`);
  check("有收尾的 [DONE]", text.includes("[DONE]"), text.slice(0, 160));
  check("没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
  check("没有往下一目标跑", r.attempts === 1, `${r.attempts} 次`);
}

{
  const r = await serveAsRouter([{ first: "empty" }], "chunks");
  const text = r.received.join("\n\n");
  check("[旧协议] 客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  check("[旧协议] 头写了", r.flushes === 1, `${r.flushes} 次`);
  check("[旧协议] 有收尾的 [DONE]", text.includes("[DONE]"), text.slice(0, 160));
  check("[旧协议] 没有 error 帧", errorMessageOf(r.received) === "", errorMessageOf(r.received));
}

/* ------------------------------------------------------------------ *
 * 3f. 提交点 = 第一个字节：字节一到就发，静默之后只能报错
 * ------------------------------------------------------------------ */

// 判据只有一条：有没有字节离开我们这里。
//
// 曾经有一版把「第一块内容」当提交点（信封、心跳、工具开局帧都先扣住），好处是
// 这类静默还能换目标，代价是客户端整段时间一个字节都收不到 —— 上游慢一点就成了
// 「上游好好的、直连没事、走网关没内容」（2026-11-05 的两次对照实验：信封那次
// 客户端 3 秒零字节，200KB 的工具参数那次 1 秒零字节后一次性灌下来）。
//
// 现在的规矩：读到什么发什么，第一个字节就是提交点。提交之后上游静默，客户端
// 拿到的是可重试的超时；只有**一个字节都没发出去**的时候，服务端才自己重发或换
// 目标（那一段见「等首字超时」那几节）。

section("A. 首个目标只发信封就闭嘴：信已经到客户端，之后报静默");

{
  const r = await serveAsRouter(
    [
      { first: "envelope-stall" },
      { first: "answer", text: "第二个目标的答复" },
    ],
    "anthropic",
  );
  check("客户端拿到 200", r.status === 200, `HTTP ${r.status}`);
  // 信封已经离开我们这里：换目标就没有意义了（客户端会看到两份开头）。
  check("只试了一次（信已到客户端，不再换目标）", r.attempts === 1, `${r.attempts} 次`);
  const starts = r.received.filter((frame) => frame.startsWith("event: message_start"));
  check("客户端立刻收到了信封", starts.length === 1, `${starts.length} 份`);
  check("之后是一个静默超时（不是继续等）", errorMessageOf(r.received).includes("sent nothing"), errorMessageOf(r.received));
  check("那句是中途窗口的", errorMessageOf(r.received).includes(`${IDLE_MS}ms mid-stream`), errorMessageOf(r.received));
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
  check("第一个目标确实被读了（报的是中途超时）", r.errors[0] instanceof StreamIdleError, String(r.errors[0]?.name ?? r.errors[0]));
}

section("B. 首个目标发了内容再闭嘴：不换目标");

{
  const r = await serveAsRouter([{ first: "content-stall", text: "第一句话" }], "anthropic");
  const text = r.received.join("\n\n");
  check("客户端拿到了内容", text.includes("第一句话"), text.slice(0, 200));
  check("客户端收到了一条 error 事件", text.includes("event: error"), text.slice(0, 200));
  check("没有换目标（只试了一次）", r.attempts === 1, `${r.attempts} 次`);
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
}

section("C. OpenAI：role-only 的 delta 也照发出去，静默之后报错");

{
  // role-only 的帧也是字节：发出去就不再换目标。
  const r1 = await serveAsRouter([
    { first: "envelope-stall" },
    { first: "answer", text: "第二个目标的答复" },
  ]);
  const text1 = r1.received.join("\n\n");
  check("[role-only] 没有换目标（帧已经到客户端）", r1.attempts === 1, `${r1.attempts} 次`);
  check("[role-only] 客户端收到了那一帧", text1.includes('"role":"assistant"'), text1.slice(0, 200));
  check("[role-only] 之后是一个静默超时", errorMessageOf(r1.received).includes("sent nothing"), errorMessageOf(r1.received));
  check("[role-only] 头只写了一次", r1.flushes === 1, `${r1.flushes} 次`);

  // 发了 content delta 再闭嘴 → 不换目标
  const r2 = await serveAsRouter([{ first: "content-stall", text: "第一句话" }]);
  const text2 = r2.received.join("\n\n");
  check("[content] 没有换目标", r2.attempts === 1, `${r2.attempts} 次`);
  check("[content] 客户端拿到了内容", text2.includes("第一句话"), text2.slice(0, 200));
  check("[content] 客户端收到了 error 帧", errorMessageOf(r2.received) !== "", errorMessageOf(r2.received));
}

section("D. 扣住的信封在内容到来时逐字节写出去");

{
  const source = upstream([
    anthropicFrame("message_start", {
      type: "message_start",
      message: {
        id: "msg_upstream",
        type: "message",
        role: "assistant",
        model: "upstream-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    }),
    'event: ping\ndata: {"type":"ping"}\n\n',
    anthropicFrame("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "正文内容" },
    }),
    anthropicFrame("message_stop", { type: "message_stop" }),
  ]);
  const r = await serve({ source, entry: "anthropic", dialect: "anthropic" });
  const text = r.received.join("\n\n");
  check("message_start 的 model 名改成了客户端问的那个", text.includes('"model":"fake-model"'), text.slice(0, 200));
  check("上游的模型名没有漏出去", !text.includes("upstream-model"), text.slice(0, 200));
  const startIdx = text.indexOf("message_start");
  const pingIdx = text.indexOf('"type":"ping"');
  const contentIdx = text.indexOf("正文内容");
  check("message_start 在 ping 之前", startIdx >= 0 && pingIdx >= 0 && startIdx < pingIdx, `start=${startIdx} ping=${pingIdx}`);
  check("ping 在内容之前", pingIdx >= 0 && contentIdx >= 0 && pingIdx < contentIdx, `ping=${pingIdx} content=${contentIdx}`);
  check("内容在 message_stop 之前", contentIdx >= 0 && text.indexOf("message_stop") > contentIdx, `content=${contentIdx}`);
  check("网关没有抛错", r.handlerError === null, r.handlerError ?? "");
  check("没有 error 事件", errorMessageOf(r.received) === "", errorMessageOf(r.received));
}

section("E. 只有心跳一直发：心跳照发，但不算进度，窗口到了就报静默");

{
  const r = await serveAsRouter(
    [
      { first: "ping-stall" },
      { first: "answer", text: "第二个目标的答复" },
    ],
    "anthropic",
  );
  const text = r.received.join("\n\n");
  check("没有换目标（心跳已经到客户端）", r.attempts === 1, `${r.attempts} 次`);
  check("客户端收到了心跳", text.includes('"type":"ping"') || text.includes(": ping"), text.slice(0, 200));
  check("心跳没有给它续命：照样报静默", errorMessageOf(r.received).includes("sent nothing"), errorMessageOf(r.received));
  check("没等到第二个窗口（心跳不当进度）", r.handlerMs < IDLE_MS * 3, `${r.handlerMs}ms`);
  check("头只写了一次", r.flushes === 1, `${r.flushes} 次`);
}

/* ------------------------------------------------------------------ *
 * E2. 中途只有心跳：上游一直在发 ping，答复不往前走
 * ------------------------------------------------------------------ */

// 这条是「44 分钟、0 token」那个现象的最小复现：上游每分钟吐一条 `event: ping`
// （Anthropic 方言的心跳，不是 SSE 注释行），正文一个字不出。心跳说的是「连接还
// 在」，不是「答复在往前走」，所以它不许把中途那个窗口往后推。
section("E2. 中途只有心跳：到窗口就报静默，不许被 ping 续命");

{
  const enc = new TextEncoder();
  const content = `data: {"choices":[{"delta":{"content":"ok"}}]}\n\n`;
  const ping = `event: ping\ndata: {"type":"ping"}\n\n`;
  let cancelled = false;
  let sentContent = false;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentContent) {
        sentContent = true;
        controller.enqueue(enc.encode(content));
        return;
      }
      // 从那以后只有心跳：每 30ms 一条，永远不停。
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      controller.enqueue(enc.encode(ping));
    },
    cancel() {
      cancelled = true;
    },
  });

  const gated = withStreamIdle(source, "model=ping-storm", { firstFrameMs: 5000, idleMs: 150 }, "openai");
  const started = Date.now();
  let error: unknown = null;
  let bytes = 0;
  const reader = gated.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
    }
  } catch (e) {
    error = e;
  }
  const span = Date.now() - started;

  check("没有正常结束（静默到点）", error !== null, "流自己结束了");
  check(
    "报的是中途静默",
    error instanceof StreamIdleError && error.phase === "mid-stream",
    String((error as Error | null)?.message ?? error),
  );
  check("很快就到点（不是被心跳一直续命）", span < 2000, `${span}ms`);
  check("上游被取消了", cancelled);
  // 心跳帧不是内容：既然静默被判定为「没在往前走」，那它一次也不该被当成进度。
  // 具体字节数取决于到点那一刻已经流过几条 ping，所以只钉「没有刷出一大堆」。
  check("只流过正文和几条心跳就被砍了", bytes > 0 && bytes < 600, `${bytes} 字节`);
}

{
  // 对照组：同样慢，但每一块都是真内容（thinking），就不该被砍。
  const enc = new TextEncoder();
  const thinking = (text: string): string =>
    `data: {"choices":[{"delta":{"reasoning_content":"${text}"}}]}\n\n`;
  let n = 0;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (n >= 6) {
        controller.close();
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      controller.enqueue(enc.encode(thinking(`想法${n++}`)));
    },
  });
  const gated = withStreamIdle(source, "model=thinking-drip", { firstFrameMs: 5000, idleMs: 150 }, "openai");
  let error: unknown = null;
  let chunks = 0;
  const reader = gated.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks++;
    }
  } catch (e) {
    error = e;
  }
  check("[对照组] 思考一直在滴就不算静默", error === null, String((error as Error | null)?.message ?? ""));
  check("[对照组] 六块都到了", chunks === 6, `${chunks} 块`);
}

{
  // 对照组：role-only 与空 delta 也不算往前走（它们是「我在」，不是内容）。
  const enc = new TextEncoder();
  const roleOnly = `data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n`;
  const emptyDelta = `data: {"choices":[{"delta":{}}]}\n\n`;
  let n = 0;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      controller.enqueue(enc.encode(n++ % 2 === 0 ? roleOnly : emptyDelta));
    },
  });
  const gated = withStreamIdle(source, "model=role-only", { firstFrameMs: 5000, idleMs: 150 }, "openai");
  let error: unknown = null;
  const reader = gated.getReader();
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch (e) {
    error = e;
  }
  check("role-only 与空 delta 也算静默", error instanceof StreamIdleError && error.phase === "mid-stream", String(error));
}

section("F. 工具调用的开局帧：照发出去，之后静默就报错");

/** 一条 OpenAI 的 SSE 帧；帧里的 delta 由调用方给。 */
function openaiSseFrame(delta: Record<string, unknown>, finish: string | null = null): string {
  return (
    "data: " +
    JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) +
    "\n\n"
  );
}

/** 一条 Anthropic 的 tool_use 开局块。 */
function anthropicToolStart(input: Record<string, unknown>): string {
  return anthropicFrame("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_1", name: "read", input },
  });
}

/** 收帧时分隔符已经被切掉了，比较前也把它从期望帧上摘掉。 */
const withoutSep = (frame: string) => frame.replace(/\n\n$/, "");
const roleOnly = openaiSseFrame({ role: "assistant" });
const toolOpening = (args: string) =>
  openaiSseFrame({
    role: "assistant",
    tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: args } }],
  });

{
  // a. OpenAI：开局帧之后长时间静默 —— 帧已经到了客户端，不再换目标
  const r = await serveAsRouter([
    { first: "raw-frames-stall", frames: [roleOnly + toolOpening("")] },
    { first: "answer", text: "第二个目标的答复" },
  ]);
  const text = r.received.join("\n\n");
  check("[a OpenAI 开局帧静默] 没有换目标（帧已到客户端）", r.attempts === 1, `${r.attempts} 次`);
  check("[a OpenAI 开局帧静默] 客户端拿到了开局帧", text.includes("call_1") && text.includes("tool_calls"), text.slice(0, 300));
  check("[a OpenAI 开局帧静默] 之后是一个静默超时", errorMessageOf(r.received).includes("sent nothing"), errorMessageOf(r.received));
  check(
    "[a OpenAI 开局帧静默] 报的是中途窗口",
    r.flushes === 1 && String(r.errors[0]?.message).includes("mid-stream"),
    `${r.flushes} 次 flush; ${String(r.errors[0]?.message)}`,
  );

  // b. 对照组：参数立刻到达，帧照常流到客户端
  const withArgs = toolOpening('{"path":"a.txt"}');
  const r2 = await serve({
    source: upstream([roleOnly, withArgs, "data: [DONE]\n\n"]),
    entry: "openai",
    dialect: "openai",
  });
  check("[b OpenAI 有参数] 立刻提交且没抛错", r2.flushes === 1 && r2.handlerError === null, `${r2.flushes} 次; ${r2.handlerError ?? ""}`);
  check("[b OpenAI 有参数] 工具帧原样到客户端", r2.received.includes(withoutSep(withArgs)), r2.received.join("\n\n").slice(0, 300));
  check("[b OpenAI 有参数] 工具帧在前 [DONE] 在后", r2.received.indexOf(withoutSep(withArgs)) >= 0 && r2.received.indexOf("data: [DONE]") === r2.received.length - 1, r2.received.join("\n\n").slice(0, 300));
  check("[b OpenAI 有参数] 没有 error 帧", errorMessageOf(r2.received) === "", errorMessageOf(r2.received));

  // c. Anthropic：tool_use 开局块的 input 是空对象 —— 块本身照发，静默照报
  const r3 = await serveAsRouter(
    [
      { first: "raw-frames-stall", frames: [messageStart(), anthropicToolStart({})] },
      { first: "answer", text: "第二个目标的答复" },
    ],
    "anthropic",
  );
  const text3 = r3.received.join("\n\n");
  check("[c Anthropic 空 input 静默] 没有换目标（块已到客户端）", r3.attempts === 1, `${r3.attempts} 次`);
  check("[c Anthropic 空 input 静默] 客户端拿到了那个工具块", text3.includes("toolu_1") && text3.includes("tool_use"), text3.slice(0, 300));
  check("[c Anthropic 空 input 静默] 之后是一个静默超时", errorMessageOf(r3.received).includes("sent nothing"), errorMessageOf(r3.received));
  check(
    "[c Anthropic 空 input 静默] 报的是中途窗口",
    r3.flushes === 1 && String(r3.errors[0]?.message).includes("mid-stream"),
    `${r3.flushes} 次; ${String(r3.errors[0]?.message)}`,
  );

  // d. 对照组：input 带键，开局块本身就有内容
  const toolStart = anthropicToolStart({ path: "a.txt" });
  const stopBlock = anthropicFrame("content_block_stop", { type: "content_block_stop", index: 0 });
  const msgStop = anthropicFrame("message_stop", { type: "message_stop" });
  const r4 = await serve({
    source: upstream([messageStart(), toolStart, stopBlock, msgStop]),
    entry: "anthropic",
    dialect: "anthropic",
  });
  check("[d Anthropic 有 input] 立刻提交且没抛错", r4.flushes === 1 && r4.handlerError === null, `${r4.flushes} 次; ${r4.handlerError ?? ""}`);
  check("[d Anthropic 有 input] 工具块原样到客户端", r4.received.includes(withoutSep(toolStart)), r4.received.join("\n\n").slice(0, 300));
  check(
    "[d Anthropic 有 input] 顺序是工具块 → 块结束 → 消息结束",
    r4.received.indexOf(withoutSep(toolStart)) < r4.received.indexOf(withoutSep(stopBlock)) && r4.received.indexOf(withoutSep(stopBlock)) < r4.received.indexOf(withoutSep(msgStop)),
    r4.received.join("\n\n").slice(0, 300),
  );
  check("[d Anthropic 有 input] 没有 error 事件", errorMessageOf(r4.received) === "", errorMessageOf(r4.received));

  // e. 只有工具调用、没有正文的答复：帧要一帧不少、按原序送出去
  const argsFrame = openaiSseFrame({ tool_calls: [{ index: 0, function: { arguments: '{"path":"a.txt"}' } }] });
  const finishFrame = openaiSseFrame({}, "tool_calls");
  const done = "data: [DONE]\n\n";
  const expectedFrames = [roleOnly, toolOpening(""), argsFrame, finishFrame, done];
  const r5 = await serve({ source: upstream(expectedFrames), entry: "openai", dialect: "openai" });
  check("[e 纯工具调用] 帧一帧不少且顺序一致", JSON.stringify(r5.received) === JSON.stringify(expectedFrames.map(withoutSep)), r5.received.join("\n\n").slice(0, 400));
  check("[e 纯工具调用] 没有重复帧", new Set(r5.received).size === r5.received.length, r5.received.join("\n\n").slice(0, 400));
  check("[e 纯工具调用] 没有 error 帧", errorMessageOf(r5.received) === "", errorMessageOf(r5.received));
  check("[e 纯工具调用] 头只写一次并正常收工", r5.flushes === 1 && r5.handlerError === null, `${r5.flushes} 次; ${r5.handlerError ?? ""}`);
}

/* ------------------------------------------------------------------ *
 * F2. 静默到超时，但工具参数已经收全
 * ------------------------------------------------------------------ */

// 现场（真上游抓包，opencode-go / deepseek-v4.1-flash）：参数逐字吐完之后上游
// 不再发任何帧 —— 没有 finish_reason、没有 `[DONE]`，连接挂着。实测那一次已经收
// 到 119,030 字节，工具参数是完整的 JSON。这一轮其实是成功的，只缺一个收尾帧。
//
// 所以静默超时带着「抛错那一刻参数收全了吗」这个判定出来（toolArgsReady）。开关
// 开着就补一帧收尾按成功交付；关着（默认）的时候字节与今天逐字节一致。

type Finished = { reason: string; content: number; thinking: number; tool: number };

/** 一条带 id 与 created 的 OpenAI 帧：补的收尾帧要沿用这两个值。 */
function openaiFrameWith(id: string, created: number, delta: Record<string, unknown>): string {
  return (
    "data: " +
    JSON.stringify({
      id,
      created,
      object: "chat.completion.chunk",
      model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: null }],
    }) +
    "\n\n"
  );
}

const TOOL_ID = "c9";
const TOOL_CREATED = 1_700_000_000;
/** 开局帧（role-only）：第一帧不走 tracker。 */
const argsOpening = openaiFrameWith(TOOL_ID, TOOL_CREATED, { role: "assistant" });
/** 参数的前半段：不是合法 JSON。 */
const argsHalf = openaiFrameWith(TOOL_ID, TOOL_CREATED, {
  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } }],
});
/** 后半段：到这里参数才收全（能 JSON.parse）。 */
const argsRest = openaiFrameWith(TOOL_ID, TOOL_CREATED, {
  tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }],
});
/** 开关关着时客户端收到的那条 error 帧（今天的样子，逐字节）。 */
const idleErrorFrame =
  'data: {"error":{"type":"api_error","message":"upstream sent nothing for 150ms mid-stream (model=fake-model)"}}';

function setIdleFinishToolArgs(on: boolean): void {
  if (on) process.env.ROUTER_IDLE_FINISH_TOOL_ARGS = "true";
  else delete process.env.ROUTER_IDLE_FINISH_TOOL_ARGS;
  reloadConfig();
}

section("静默但工具参数已收全（开关关着：字节与今天一致）");
{
  setIdleFinishToolArgs(false);
  let finished: Finished | null = null;
  const r = await serve({
    source: scriptedUpstream([{ text: argsOpening }, { text: argsHalf }, { text: argsRest }], "stall"),
    entry: "openai",
    dialect: "openai",
    onFinish: (f) => (finished = f),
  });
  check(
    "开关关着：客户端收到的字节与今天一致（三帧 + error + [DONE]，没有别的）",
    JSON.stringify(r.received) ===
      JSON.stringify([argsOpening, argsHalf, argsRest, idleErrorFrame, "data: [DONE]"].map(withoutSep)),
    r.received.join("\n\n").slice(0, 400),
  );
  check(
    "开关关着：照旧把这条静默超时抛出来（这一条算失败）",
    r.thrown?.name === "TimeoutError" && r.thrown?.phase === "mid-stream",
    `${r.thrown?.name}: ${r.handlerError ?? ""}`,
  );
  // 判据本身与开关无关：抛错那一刻工具参数是收全的。
  check("开关关着：抛错那一刻算出了「参数收全」", r.thrown?.toolArgsReady === true, String(r.thrown?.toolArgsReady));
  check("开关关着：onFinish 没有被叫（没当成功交付）", finished === null, JSON.stringify(finished));
}

section("静默但工具参数已收全（开关开着：补一帧收尾，当成功交付）");
{
  setIdleFinishToolArgs(true);
  let finished: Finished | null = null;
  const r = await serve({
    source: scriptedUpstream([{ text: argsOpening }, { text: argsHalf }, { text: argsRest }], "stall"),
    entry: "openai",
    dialect: "openai",
    onFinish: (f) => (finished = f),
  });
  const frames = r.received;
  const text = frames.join("\n\n");
  check("开关开着：没有 error 帧", errorMessageOf(frames) === "", text.slice(0, 300));
  check(
    "开关开着：参数碎片原样都发给了客户端",
    text.includes(withoutSep(argsHalf)) && text.includes(withoutSep(argsRest)),
    text.slice(0, 400),
  );
  check("开关开着：最后一帧是 [DONE]", frames[frames.length - 1] === "data: [DONE]", String(frames[frames.length - 1]));
  const closing = frames[frames.length - 2] ?? "";
  let parsed: Json | null = null;
  try {
    parsed = JSON.parse(closing.replace(/^data: /, ""));
  } catch {
    /* 不是 JSON：下面那条断言会红 */
  }
  check("开关开着：补的那一帧带 finish_reason=tool_calls", parsed?.choices?.[0]?.finish_reason === "tool_calls", closing);
  check("开关开着：补的那一帧 delta 是空的（不塞正文）", JSON.stringify(parsed?.choices?.[0]?.delta) === "{}", closing);
  check(
    "开关开着：补的那一帧沿用这条流最后一帧的 id 与 created",
    parsed?.id === TOOL_ID && parsed?.created === TOOL_CREATED,
    closing,
  );
  check("开关开着：补的那一帧用的是客户端要的那个模型名", parsed?.model === "fake-model", closing);
  check("开关开着：网关没有抛错（这一轮当成功交出去）", r.handlerError === null, r.handlerError ?? "");
  check("开关开着：没有报失败", r.failure === null, String(r.failure));
  check(
    "开关开着：onFinish 报的是 tool_calls 与这一轮累积的计数",
    JSON.stringify(finished) === JSON.stringify({ reason: "tool_calls", content: 0, thinking: 0, tool: 2 }),
    JSON.stringify(finished),
  );
}

section("静默但参数只发了一半（开关开着：照旧报错）");
{
  setIdleFinishToolArgs(true);
  let finished: Finished | null = null;
  const r = await serve({
    source: scriptedUpstream([{ text: argsOpening }, { text: argsHalf }], "stall"),
    entry: "openai",
    dialect: "openai",
    onFinish: (f) => (finished = f),
  });
  check("参数只发了一半：照旧是一条 error 帧", errorMessageOf(r.received).includes("sent nothing"), errorMessageOf(r.received));
  check(
    "参数只发了一半：没有补收尾帧",
    !r.received.some((frame) => frame.includes('"finish_reason":"tool_calls"')),
    r.received.join("\n\n").slice(0, 300),
  );
  check(
    "参数只发了一半：抛错那一刻的判定是「没收全」",
    r.thrown?.toolArgsReady === false,
    String(r.thrown?.toolArgsReady),
  );
  check(
    "参数只发了一半：网关照旧抛错（这一条算失败）",
    r.thrown?.name === "TimeoutError" && r.handlerError !== null,
    String(r.thrown?.name),
  );
  check("参数只发了一半：onFinish 没有被叫", finished === null, JSON.stringify(finished));
}

section("静默但这条流没有工具调用（开关开着：照旧报错）");
{
  setIdleFinishToolArgs(true);
  const r = await serve({
    source: scriptedUpstream([{ text: roleOnly }, { text: openaiFrame("hello") }], "stall"),
    entry: "openai",
    dialect: "openai",
  });
  check("没有工具调用：照旧是一条 error 帧", errorMessageOf(r.received).includes("sent nothing"), errorMessageOf(r.received));
  check(
    "没有工具调用：没有补收尾帧",
    !r.received.some((frame) => frame.includes('"finish_reason":"tool_calls"')),
    r.received.join("\n\n").slice(0, 300),
  );
  check(
    "没有工具调用：抛错那一刻的判定是「没有工具调用」",
    r.thrown?.toolArgsReady === false,
    String(r.thrown?.toolArgsReady),
  );
}

section("首帧就静默（开关开着也一样：这条闸不许在首帧阶段补收尾帧）");
{
  setIdleFinishToolArgs(true);
  const r = await serve({ source: upstream([], { after: "stall" }), entry: "openai", dialect: "openai" });
  check(
    "首帧静默：照旧往外抛（头没发过，路由层还能换目标）",
    r.thrown?.phase === "first-frame" && r.received.length === 0 && r.flushes === 0,
    `${r.thrown?.phase}; ${r.received.length} 帧; ${r.flushes} 次 flush`,
  );
  check("首帧静默：那一次判定不是「参数收全」", r.thrown?.toolArgsReady === false, String(r.thrown?.toolArgsReady));
}

// 收工的开关状态回到默认（后面几段不该受这一节影响）。
setIdleFinishToolArgs(false);

/* ------------------------------------------------------------------ *
 * 6. peekStream：上游答复的第一帧
 * ------------------------------------------------------------------ */

type Caught = Error & { hint?: string; status?: number } & UpstreamBusinessCode;




const peekEncoder = new TextEncoder();

/** A stream that hands out the given chunks and then closes. */
function peekStreamOf(chunks: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(peekEncoder.encode(chunks[i++]));
    },
  });
}

/** Every byte a stream gives out, joined. */
async function peekReadAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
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

function peekSameBytes(a: Uint8Array, b: Uint8Array): boolean {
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
  const body = peekStreamOf(['data: {"error":{"message":"boom"}}\n\n']);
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
  const body = peekStreamOf(['data: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n']);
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
  const body = peekStreamOf(chunks);
  let out: ReadableStream<Uint8Array> | null = null;
  let error: unknown = null;
  try {
    out = await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("正常的第一帧 → 不抛", error === null, String(error));
  const got = out ? await peekReadAll(out) : new Uint8Array(0);
  const want = peekEncoder.encode(chunks.join(""));
  check("正常的第一帧 → 字节与原始一致", peekSameBytes(got, want), `${got.length} vs ${want.length}`);
}

/* ------------------------------------------------------------------ *
 * 4. 正文里带引号的 "error" → 不误判
 * ------------------------------------------------------------------ */

{
  const body = peekStreamOf(['data: {"choices":[{"delta":{"content":"use \\"error\\" here"}}]}\n\n']);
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
  const body = peekStreamOf([]);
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
  const { readFixture } = await import("../../shared/fixture-name.ts");
  const fixture = readFixture("workbuddy-channel-check-11128.json");
  const recorded = fixture?.body ?? "";

  for (const [name, payload] of [
    ["整个正文就是那个信封", recorded],
    ["包在一帧 data: 里", `data: ${recorded}\n\n`],
  ] as const) {
    const body = peekStreamOf([payload]);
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
  const body = peekStreamOf(['data: {"code":0,"data":{"x":1}}\n\n']);
  let error: unknown = null;
  try {
    await peekStream(body);
  } catch (e) {
    error = e;
  }
  check("code 为 0 的正文不是错误", error === null, String(error));
}

/* ------------------------------------------------------------------ *
 * 调试抓取：静默现场里，既看发出去的请求体，也看上游回来的原始字节
 *
 * 这两样是「上游为什么说话说到一半停了」唯一还能复查的东西：客户端那边只剩一
 * 句「没有数据」。抓取默认关着（它记的是用户整段对话），关着的时候一个文件都
 * 不许出现在数据目录里。
 * ------------------------------------------------------------------ */

/** 把一条流读到它自己结束，返回抛出来的那个错（正常收尾是 null）。 */
async function drainStream(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) return null;
    }
  } catch (e) {
    return e;
  }
}

section("调试抓取：关着的时候一个文件都不写");
{
  delete process.env.FACADE_DEBUG_UPSTREAM;
  delete process.env.FACADE_DEBUG_UPSTREAM_FILE;
  const before = fs.readdirSync(tmp).sort().join(",");
  const thrown = await drainStream(
    withStreamIdle(scriptedUpstream([{ text: "data: one\n\n" }], "stall"), "dbg-off", {
      firstFrameMs: 200,
      idleMs: 60,
    }),
  );
  check("关着：静默的流照样判成超时（观测不改闸）", thrown instanceof StreamIdleError, String(thrown));
  check(
    "关着：数据目录里没有多出任何文件",
    fs.readdirSync(tmp).sort().join(",") === before,
    fs.readdirSync(tmp).join(","),
  );
}

section("调试抓取：中途静默的那条流留下了头尾字节与总数");
{
  process.env.FACADE_DEBUG_UPSTREAM = "1";
  process.env.FACADE_DEBUG_UPSTREAM_FILE = "debug-idle.log";
  const file = path.join(tmp, "debug-idle.log");
  fs.rmSync(file, { force: true });
  // 三块，头一块、中间一块、尾巴一块：头尾都要能在记录里读到原文
  const parts = ["HEAD-MARK-abc", "content in between\n\n", "TAIL-MARK-xyz"];
  const thrown = await drainStream(
    withStreamIdle(
      scriptedUpstream(
        parts.map((text) => ({ text })),
        "stall",
      ),
      "dbg-idle",
      { firstFrameMs: 200, idleMs: 60 },
    ),
  );
  const record = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const total = parts.reduce((n, part) => n + Buffer.byteLength(part), 0);
  check("开着：静默照样超时", thrown instanceof StreamIdleError, String(thrown));
  check("开着：数据目录里出现了一个调试文件", record.length > 0, file);
  check("开着：只记了一条（不是每块一条）", record.split("上游响应").length - 1 === 1, record.slice(0, 120));
  check("开着：结束原因写的是 idle 与那个上限", record.includes("idle:mid-stream:60"), record.slice(0, 200));
  check(
    "开着：头尾字节都是可读的原文",
    record.includes("HEAD-MARK-abc") && record.includes("TAIL-MARK-xyz"),
    record,
  );
  check("开着：字节总数与上游发出来的一致", record.includes(`共 ${total} 字节`), record.slice(0, 120));
}

section("调试抓取：正常收尾的那条流记的是 done");
{
  process.env.FACADE_DEBUG_UPSTREAM = "1";
  process.env.FACADE_DEBUG_UPSTREAM_FILE = "debug-done.log";
  const file = path.join(tmp, "debug-done.log");
  fs.rmSync(file, { force: true });
  const thrown = await drainStream(
    withStreamIdle(scriptedUpstream([{ text: "DONE-MARK" }], "close"), "dbg-done", {
      firstFrameMs: 200,
      idleMs: 60,
    }),
  );
  const record = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  check("正常收尾：没有抛错", thrown === null, String(thrown));
  check("正常收尾：记下来了", record.includes("DONE-MARK"), record);
  check("正常收尾：结束原因写的是 done", record.includes("（done）"), record.slice(0, 200));
  check("正常收尾：没有写成 idle", !record.includes("idle:"), record.slice(0, 200));
  delete process.env.FACADE_DEBUG_UPSTREAM;
  delete process.env.FACADE_DEBUG_UPSTREAM_FILE;
}

/* ------------------------------------------------------------------ */

fs.rmSync(tmp, { recursive: true, force: true });

clearTimeout(watchdog);
finish();
