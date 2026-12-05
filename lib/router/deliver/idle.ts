import { log } from "../../core/log.ts";
import { jsonAt } from "../../dialect/json-value.ts";
import { AuthError } from "../../account/credential.ts";
import { configFlag, configNumber, markHotSetting } from "../../system/config.ts";
import { STREAM_FIRST_FRAME_DEFAULT_MS, STREAM_IDLE_DEFAULT_MS, clampStreamLimit, streamLimitWasCapped } from "../stream-limits.ts";
import { businessCodeOfPayload, withBusinessCode } from "../../route/upstream-status.ts";
import { scrubForClient, scrubForLog } from "../../core/log-scrub.ts";
import { readOrAbort, sseData } from "../../core/sse-stream.ts";
import type { UpstreamDialect } from "./context.ts";
import { watchUpstreamAnswer } from "../../core/upstream-debug.ts";
import { within, ClientGoneError } from "./context.ts";
import { cancelReader, drainText, looksLikeErrorPayload, payloadIn, isHeartbeatOnly, chunkIsProgress, ToolCallTracker } from "./classify.ts";

/**
 * 已经解析好的帧同样要有个尽头（`deliverOpenAIChunks` 走的是这条路）。
 *
 * 同语义的意思是同一套东西：首帧是一个**绝对死线**（心跳与零长度的块都不
 * 重置，尽管这条路上通常没有心跳可看），之后用 `idleMs` 的滑动窗口；超时
 * 抛同一个 `StreamIdleError`、同样两个 phase 文案 —— 客户端与日志看到的
 * 完全是同一件事，不管上游是哪一种协议。
 *
 * 这条路上原先是靠 undici 那个 5 分钟的 bodyTimeout 兜底的：客户端干等五分
 * 钟，最后收到的是 Node 自己那句 `terminated`。三个入口现在一张牌。
 *
 * 超时之后把上游那一侧的迭代器收掉（`return`）。**不等它**：一条停在「永远
 * 不会回来的 next」上的迭代器，await 它就是把这个请求挂死在上游身上。
 */
export function withIteratorIdle<T>(
  source: AsyncIterable<T>,
  label: string,
  limits: { firstFrameMs?: number; idleMs?: number } = {},
): AsyncIterable<T> {
  const { firstFrameMs, idleMs } = idleGates(limits);
  if (!(firstFrameMs > 0) && !(idleMs > 0)) return source;
  return {
    [Symbol.asyncIterator]: () => iterateWithIdle(source, label, firstFrameMs, idleMs),
  };
}

async function* iterateWithIdle<T>(
  source: AsyncIterable<T>,
  label: string,
  firstFrameMs: number,
  idleMs: number,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  // 见 withStreamIdle：首帧量的是死线，不随读取重置。
  const firstDeadline = firstFrameMs > 0 ? Date.now() + firstFrameMs : 0;
  let sawFrame = false;
  try {
    for (;;) {
      const phase: StreamPhase = sawFrame ? "mid-stream" : "first-frame";
      const limit = phase === "first-frame" ? firstFrameMs : idleMs;
      const waitMs = phase === "first-frame" ? firstDeadline - Date.now() : idleMs;
      const idle = (): StreamIdleError => new StreamIdleError(limit, label, phase);
      let next: IteratorResult<T>;
      if (!(limit > 0)) {
        // 这一段不设闸（两个值各管各的）。
        next = await iterator.next();
      } else if (waitMs <= 0) {
        // 死线已经到了：不再挂一个马上就到点的定时器，直接算超时。
        throw idle();
      } else {
        next = await within(Promise.resolve(iterator.next()), waitMs, idle);
      }
      if (next.done) return;
      sawFrame = true;
      yield next.value;
    }
  } finally {
    // 上游那一侧收工。不 await —— 喊停就够了，等一个不回来的 next 就是把
    // 这条请求挂死在上游身上（见上面的注释）。
    void Promise.resolve(iterator.return?.(undefined)).catch(() => {
      /* 已经结束了 */
    });
  }
}

/**
 * Look at the first chunk before committing to a 200 response.
 *
 * The gateway can report a failure inside a 200 response (an SSE error event, or
 * a 429 body). If the headers were already sent there is no way to turn that
 * into a proper status code, so the check happens first.
 */
export async function peekStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  let first: { done: boolean; value?: Uint8Array };
  try {
    first = await readOrAbort(reader, signal);
  } catch (e) {
    await cancelReader(reader);
    throw e;
  }
  if (signal?.aborted) {
    // 客户端在上游的第一帧之前就走了：这条流不该接着算（还在计费）。
    await cancelReader(reader);
    throw new ClientGoneError();
  }
  if (first.done) {
    reader.releaseLock();
    return body;
  }
  const head = new TextDecoder().decode(first.value);
  if (looksLikeErrorPayload(head)) {
    const text = await drainText(reader, head);
    // 上游原话进 hint：它才是「为什么拒」，客户端与状态原因都读 hint。
    // message 保持通用 —— 它被当成「哪一类失败」的标签，塞进上游正文会把
    // 分类和面板文案一起搅乱。
    // 抹一遍再出去：这句话进客户端读的 hint（上游的正文里可能有 key 片段、
    // 邮箱、cookie），规矩与日志那边同一套（见 lib/core/log-scrub.ts）。
    let said = scrubForClient(text.trim(), 300);
    const parsed = payloadIn(text);
    if (parsed) {
      const detail = jsonAt(parsed, "error") ?? parsed;
      // An empty sentence is no sentence: fall back to the raw body.
      // `msg` 是平台自己说的那句（WorkBuddy 的渠道校验就是它），`message` 是
      // 另一种写法。两个都看。
      const words =
        typeof detail === "string"
          ? detail
          : jsonAt(detail, "message") || jsonAt(detail, "msg") || jsonAt(parsed, "message") || jsonAt(parsed, "msg");
      if (typeof words === "string" && words) said = scrubForClient(words, 300);
    }
    log.warn("[DELIVER] 上游在正文里报错：" + scrubForLog(said, 200));
    // 上游有时用 200 回一个错（渠道校验就是）。码要带上，否则日志里看不见
    // 11128：状态码说的是 200，看着像成功。
    //
    // 码从**解析出来的那个 payload** 里读，不是从正文里再 parse 一次：正文
    // 可能带着 `data:` 前缀（SSE 的一帧），直接 parse 整个正文会失败。
    const error = new AuthError("upstream rejected the request", said, 502);
    const code = businessCodeOfPayload(parsed);
    if (code !== null) withBusinessCode(error, code);
    throw error;
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first.value);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      reader.cancel(reason);
    },
  });
}

/**
 * Which silence this is: waiting for the first frame, or the stream going quiet
 * mid-answer.
 *
 * The two are handled differently: the first-frame timeout happens before the
 * commit point (headers not out yet, the routing layer can still switch
 * targets), the mid-stream timeout happens after them (only an error frame can
 * reach the client).
 *
 * 工具调用发了一半停住不是单独一档：对客户端来说它就是「静默」，与正文说到
 * 一半停住同一句话、同一种处理。
 *
 * 唯一的例外是收尾帧：参数已经收全的那种静默带上了 `toolArgsReady`，调用方
 * 可以选择把它当成功交付（见 idleFinishToolArgsEnabled），因为缺的只是一帧
 * 收尾，不是内容。
 */
export type StreamPhase = "first-frame" | "mid-stream";

/**
 * How this silence is put into words: two kinds, two sentences.
 *
 * 静默只有一种说法：客户端不需要知道它发生在正文中间还是工具调用中间。
 */
function idleSentence(idleMs: number, label: string, phase: StreamPhase): string {
  if (phase === "first-frame") {
    return `upstream sent nothing for ${idleSpan(idleMs)} waiting for the first frame (${label})`;
  }
  return `upstream sent nothing for ${idleSpan(idleMs)} mid-stream (${label})`;
}

/**
 * 上游不说话了。
 *
 * `name` 是 `TimeoutError`：`classifyUpstreamError` 认这个名字，日志里因此是
 * timeout 而不是 unknown，策略也照「上游太慢」处理（换一个账号也许答得出来）。
 *
 * `message` is human words: it is the one sentence the client can see, so it
 * has to say whether the first frame never came or the stream went quiet
 * mid-answer.
 */
export class StreamIdleError extends Error {
  readonly idleMs: number;
  readonly label: string;
  readonly phase: StreamPhase;
  /**
   * 抛错那一刻工具参数已经收全了（能 JSON.parse）。
   *
   * 上游把参数逐字吐完就不再发任何帧、也不给 finish_reason 的那种收场：这一轮
   * 其实是成功的，只缺一个收尾帧。判据在抛错那一刻取（那时 tracker 已经不再
   * 接收帧），由 frames.ts 决定要不要据此补一帧 —— 这里只如实带出去。
   */
  readonly toolArgsReady: boolean;

  constructor(idleMs: number, label: string, phase: StreamPhase, toolArgsReady = false) {
    super(idleSentence(idleMs, label, phase));
    this.name = "TimeoutError";
    this.idleMs = idleMs;
    this.label = label;
    this.phase = phase;
    this.toolArgsReady = toolArgsReady;
  }
}

/**
 * 上游安静了就当作它不会再说话。
 *
 * 量的是**两帧之间**的安静，不是总时长：每收到一帧就重新计时，所以一条很长
 * 但一直在吐字的流（每 10 秒一帧、跑 10 分钟）不会被判超时。一帧都没有的等待
 * 也算安静。
 *
 * 两个上限、两个值：等**第一帧**用 `firstFrameMs`，之后的每一帧用 `idleMs`。
 * 量的是同一件事（上游多久没说话），但该等多久不一样 —— 推理模型的第一个
 * token 常常要两分多钟，而流开到一半停住三分钟就是停住了。实现只有这一份，
 * 只是第一帧之后换用 `idleMs`。
 *
 * 两个阶段量法不同：中途是**滑动**的（每收到一帧就重新计时），首帧是一个**绝对
 * 死线**（从开始等到现在，谁都不重置）。心跳与零长度的块不是「开始说话了」
 * （见 isHeartbeatOnly），否则一个先发心跳、再慢慢想的流就会被中途那个短窗口
 * 砍掉。
 *
 * 超时后把上游那一侧取消掉（不取消，那条连接还挂着，账号也还占着），然后把
 * 错误交给调用方：第一帧就超时的时候头还没发出去，路由层还能换一个目标；
 * 中途超时的时候头已经发了，那一层会把它写成一条 error 事件。
 *
 * 只包上游这一侧，不包发往客户端的帧：客户端读得慢是另一件事（见上面的看门
 * 狗），把它也算成「上游安静了」会切掉一条正在正常前进的答复。
 *
 * 上限给 0 或负数就是不设这道闸（两个值各管各的）。
 *
 * 导出给测试用："计时只在有 pending read 的时候走" 这条语义在转发链路上看不
 * 出来（peekStream 与写帧循环一直在读，pending read 总是在），只有在它就是
 * 顶层消费方的时候量得到。
 */
export function withStreamIdle(
  body: ReadableStream<Uint8Array>,
  label: string,
  limits: { firstFrameMs?: number; idleMs?: number } = {},
  dialect?: UpstreamDialect,
): ReadableStream<Uint8Array> {
  const { firstFrameMs, idleMs } = idleGates(limits);
  if (!(firstFrameMs > 0) && !(idleMs > 0)) return body;
  const reader = body.getReader();
  // 还在等第一帧的时候，这个上限量的是一次**死线**，不随读取重置：心跳、零
  // 长度的块、`event: ping` 这些都不是「上游开始说话了」，按它们重置的话，
  // 一条「先发心跳、再慢慢想两百秒才出第一个 token」的流就被中途那个短窗口
  // 砍掉了，首帧那个更长的额度白设。
  const firstDeadline = firstFrameMs > 0 ? Date.now() + firstFrameMs : 0;
  // 见到过真正的帧没有：见过之后才换成中途那个滑动的窗口。
  let sawFrame = false;
  // 中途阶段已经**累计**等了多久的安静（只算真的在等上游的时间，消费方停读不算）。
  // 心跳、空 delta、role-only 的块都往这里加 —— 它们只证明连接还在，不证明答复在
  // 往前走。有产出的那块一到就清零。
  let silentMs = 0;
  // 只含心跳/空 delta/role-only 的块数：诊断用，日志里记一行，免得下次又只能猜。
  let quietOnlyChunks = 0;
  // 上游那一侧的原始字节（头尾 + 总数）。关着的时候它是同一个冻结的空操作对
  // 象，一个字节都不多留 —— 见 lib/core/upstream-debug.ts。
  const answer = watchUpstreamAnswer(label);
  const tracker = dialect ? new ToolCallTracker(dialect) : null;
  /**
   * 抛错那一刻的判定：工具参数收全了没有。
   *
   * 两者缺一都不算 —— 还有调用没收全就是半截参数（客户端跑不了），一个参数
   * 字节都没有就是根本没有工具调用。只在抛错的时候取一次：这条流随即被取消，
   * tracker 不会再有新的帧。
   */
  const toolArgsReadyAt = (): boolean => tracker !== null && !tracker.inFlight && tracker.argBytes > 0;
  let timer: NodeJS.Timeout | null = null;
  const clearTimer = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  };
  /** 一条流结束时记一行：心跳很多而内容很少，就是「上游在发 ping、人没在答」。 */
  const logQuietOnly = (): void => {
    if (quietOnlyChunks === 0) return;
    log.info(
      `[DELIVER] ${label}：只有心跳/空帧的块 ${quietOnlyChunks} 个（它们不算上游在往前走）`,
    );
  };

  /** 等下一帧，或者等安静到上限。 */
  const nextChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const phase: StreamPhase = sawFrame ? "mid-stream" : "first-frame";
      // 首帧阶段量的是「从现在到那道死线还剩多久」，中途才是「上一帧之后静了多久」。
      const limit = phase === "first-frame" ? firstFrameMs : idleMs;
      // 中途阶段只扣「已经等掉的安静」：消费方停读的时间不算，心跳也不清零。
      const waitMs = phase === "first-frame" ? firstDeadline - Date.now() : idleMs - silentMs;
      const startedAt = Date.now();
      const quiet = (): void => {
        // 上游那一侧停手：安静到这个地步，挂着只是白占连接与账号。
        void reader.cancel("the upstream went quiet").catch(() => {
          /* 上游自己已经结束了 */
        });
        reject(new StreamIdleError(limit, label, phase, toolArgsReadyAt()));
      };
      if (limit > 0 && waitMs <= 0) {
        // 死线已经过去了（心跳与零长度的块不会把它往后推）：立刻算超时，
        // 不必再挂一个马上就到点的定时器。
        settled = true;
        quiet();
        return;
      }
      if (limit > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (settled) return;
          settled = true;
          quiet();
        }, waitMs);
        // 这个定时器不该让进程活着。
        timer.unref?.();
      }
      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimer();
          // 心跳与零长度的块不算「见到了第一帧」：它们说的是「还活着」，不是
          // 「开始说话了」。
          if (!result.done) {
            const waited = Date.now() - startedAt;
            if (isHeartbeatOnly(result.value)) {
              // 心跳只证明连接还在：它能把阶段切成中途，但不让安静清零。
              quietOnlyChunks++;
              silentMs += waited;
            } else if (!sawFrame) {
              sawFrame = true;
              // 阶段刚换过来：中途那个窗口从这一刻起算，之前等的不算。
              silentMs = 0;
            } else if (chunkIsProgress(result.value, tracker)) {
              silentMs = 0;
            } else {
              // role-only、空 delta：上游说了句「我在」，同样不是往前走。
              silentMs += waited;
            }
          }
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimer();
          reject(error);
        },
      );
    });

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await nextChunk();
        } catch (e) {
          clearTimer();
          answer.flush(debugFlushReason(e));
          controller.error(e);
          return;
        }
        if (result.done) {
          logQuietOnly();
          answer.flush("done");
          controller.close();
          return;
        }
        answer.push(result.value);
        controller.enqueue(result.value);
      },
      async cancel(reason) {
        // 客户端走了：计时停下，上游那一侧的 reader 交回去取消。
        clearTimer();
        try {
          await reader.cancel(reason);
        } catch {
          /* 已经结束了 */
        }
      },
    },
    // 默认的 highWaterMark 是 1：交出去一帧之后还会预取一帧，于是客户端读得
    // 慢、我们自己在背压里等的时候，`pull` 照样被叫着、计时照样走 —— 量到的
    // 是「客户端还没来读」而不是「上游安静了」。慢客户端于是被当成安静的上游
    // 砍掉，连已经缓冲好的帧一起丢。0 让 pull 只在真的有 pending read 时触发，
    // 与上面「量的是上游两帧之间的安静」那句话一致。
    { highWaterMark: 0 },
  );
}

/* ---------------- 上游安静了 ---------------- */

/**
 * 等上游的**第一帧**多久算「它不会再说话了」（毫秒）的默认值。
 *
 * 与流中途那个上限分开取值，因为量的是两件事：推理模型的第一个 token 常常
 * 要两分多钟（coder-a 那一类），拿中途那个上限去量等待，一条正常在想的流就
 * 被砍掉；而流开了一半停住三分钟，确实是停住了。
 *
 * 导出给测试用：默认值调错（比如忘了改回来）比没有还糟。
 *
 * 这是设置 ROUTER_FIRST_FRAME_MS 的默认值，读在 idleGates 里。
 *
 * 默认值住在 lib/router/stream-limits.ts，上限在 lib/core/stream-limits.ts（面板与
 * 下层超时都读同一份）；这里重新导出，是为了让原来从这里导入的人不用改。
 */
export { STREAM_FIRST_FRAME_DEFAULT_MS };

/**
 * 流中途两帧之间安静多久算「它不会再说话了」（毫秒）的默认值。
 *
 * 靠 undici 那个 5 分钟的 bodyTimeout 兜底太久了：客户端在这 5 分钟里一个字
 * 都等不到，最后等到的还是 Node 自己那句 `terminated`。推理模型的流里，两帧
 * 之间安静几十秒是正常的，超过这个数就是在挂着，不是在想。
 *
 * 这是设置 ROUTER_STREAM_IDLE_MS 的默认值，读在 idleGates 里。
 */
export { STREAM_IDLE_DEFAULT_MS };

// Hot: both limits are read again at the start of every answer (see
// idleGates), so a change made in the panel applies to the next request with
// no restart. They are knobs an operator has to turn down and up again — a
// self-test cannot wait five minutes, and a slower reasoning model needs more
// than the default
markHotSetting("ROUTER_FIRST_FRAME_MS");
markHotSetting("ROUTER_STREAM_IDLE_MS");
markHotSetting("ROUTER_IDLE_ERROR_RETRYABLE");
// Read again at the start of every answer, like the two limits and the
// retry switch above: an operator turns it on for the upstream that stops
// talking once the tool arguments are complete, and the next request sees it
// either way
markHotSetting("ROUTER_IDLE_FINISH_TOOL_ARGS");

/**
 * Retryable idle errors are opt-in because they change bytes on the wire; with
 * the flag off every client keeps seeing exactly what it sees today
 */
function idleErrorRetryableEnabled(): boolean {
  return configFlag("ROUTER_IDLE_ERROR_RETRYABLE", false);
}

/**
 * 静默到超时、但工具参数已经收全时，补一个收尾帧当作成功交付。
 *
 * 有些上游（opencode-go / deepseek-v4.1-flash 实测）把工具调用的参数逐字吐完
 * 就不再发任何帧：没有 finish_reason，没有 `[DONE]`，连接挂着。参数是完整的
 * JSON，这一轮其实成功了，只缺一个收尾帧。
 *
 * 默认关：开着就改变了失败形状（客户端从「收到错误」变成「拿到一条正常的工具
 * 调用」），这种改动必须是操作者点的，不是默认换掉所有人看到的字节。
 */
export function idleFinishToolArgsEnabled(): boolean {
  return configFlag("ROUTER_IDLE_FINISH_TOOL_ARGS", false);
}

/**
 * Only mid-stream silence is rewritten: a first-frame timeout happens before
 * any byte is out, so the caller can still resend or switch targets itself.
 */
export function retryableIdleMessage(e: unknown): string | null {
  if (!(e instanceof StreamIdleError) || e.phase !== "mid-stream") return null;
  if (!idleErrorRetryableEnabled()) return null;
  const seconds = e.idleMs / 1000;
  return `upstream timed out after ${seconds}s mid-stream: no data received for ${seconds}s`;
}

/** Every other failure keeps its existing error frame byte for byte */
export function openAIErrorFrame(e: unknown): string | null {
  // 中途静默（提交之后上游不说话了）：这一类可重试，客户端会自己重发。
  const message = retryableIdleMessage(e);
  if (message === null) return null;
  return sseData({ error: { type: "server_error", code: "upstream_idle_timeout", message } });
}






/** 「安静了多久」，写进句子给人看：一秒以内说毫秒，不然说秒。 */
function idleSpan(idleMs: number): string {
  return idleMs < 1000 ? `${idleMs}ms` : `${Math.round(idleMs / 1000)}s`;
}

/**
 * 调试记录里这一条是怎么结束的。
 *
 * 「安静到超时」与「读出错」在这道闸里是两种不同的事故（前者是上游在想或者
 * 在挂，后者是连接没了），排查时看的就是这个标签，所以分开放，别都写成 error。
 */
function debugFlushReason(e: unknown): string {
  if (e instanceof StreamIdleError) return `idle:${e.phase}:${e.idleMs}`;
  const text = (e as Error)?.message ?? String(e);
  return `error:${text.slice(0, 80)}`;
}

/**
 * 两道闸的取值：调用方给的优先，没给就按设置里的那一份（环境变量或面板）。
 *
 * 关闸（0 或负数）要打一行 warn：生产旋钮能悄无声息把闸关掉，上游于是可以
 * 永远不说话，而这条请求一直挂着。关闸本身是允许的（自测要用），但不能是
 * 悄悄的 —— 出了问题得能在日志里看见是谁把闸关了，关的是哪一道。
 *
 * 两个入口（字节流与已经解析好的帧）共用这一份：两道理应同语义，取值也该
 * 只有一个来源。
 */
function idleGates(limits: { firstFrameMs?: number; idleMs?: number }): { firstFrameMs: number; idleMs: number } {
  // Read once here, at the start of an answer, and never again while it runs:
  // these two numbers are the deadlines this answer is measured against, and a
  // panel change landing mid-stream must not move a deadline that is already
  // being counted. Reading here is also what makes them hot — the next request
  // picks the new value up
  const rawFirstFrameMs = limits.firstFrameMs ?? configNumber("ROUTER_FIRST_FRAME_MS", STREAM_FIRST_FRAME_DEFAULT_MS);
  const rawIdleMs = limits.idleMs ?? configNumber("ROUTER_STREAM_IDLE_MS", STREAM_IDLE_DEFAULT_MS);
  // 夹到上限：闸门不能比下层的超时更严，否则掐断的是下层，客户端看到的是
  // Node 那句 `terminated`，我们的配置与文案全成了摆设。被夹了要说出来 ——
  // 悄悄改掉别人填的数，比不改更坏。
  //
  // NaN 在 clampStreamLimit 里没有可判的语义（见那儿的注释），被原样交回；
  // 这里知道该回落哪个默认值，所以显式回落并 warn。不能让它到达 setTimeout ——
  // Node 会把 NaN 当 0，定时器 1ms 就触发，一条还在想的流会被瞬间掐断。
  let firstFrameMs = clampStreamLimit(rawFirstFrameMs);
  let idleMs = clampStreamLimit(rawIdleMs);
  if (Number.isNaN(firstFrameMs)) {
    firstFrameMs = STREAM_FIRST_FRAME_DEFAULT_MS;
    log.warn(`[DELIVER] 首帧上限 ${rawFirstFrameMs} 不是有限数，已回落默认 ${firstFrameMs}`);
  }
  if (Number.isNaN(idleMs)) {
    idleMs = STREAM_IDLE_DEFAULT_MS;
    log.warn(`[DELIVER] 空闲上限 ${rawIdleMs} 不是有限数，已回落默认 ${idleMs}`);
  }
  if (streamLimitWasCapped(rawFirstFrameMs)) {
    log.warn(`[DELIVER] 首帧上限 ${rawFirstFrameMs} 超过上限，已按 ${firstFrameMs} 生效`);
  }
  if (streamLimitWasCapped(rawIdleMs)) {
    log.warn(`[DELIVER] 空闲上限 ${rawIdleMs} 超过上限，已按 ${idleMs} 生效`);
  }
  if (!(firstFrameMs > 0)) log.warn(`[DELIVER] 首帧上限被设成 ${firstFrameMs}，等第一帧不再有超时`);
  if (!(idleMs > 0)) log.warn(`[DELIVER] 空闲上限被设成 ${idleMs}，流中途不再有超时`);
  return { firstFrameMs, idleMs };
}

