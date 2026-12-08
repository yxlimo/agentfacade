import crypto from "node:crypto";
import type Koa from "koa";
import { log } from "../../core/log.ts";

/** Only structural counts — no answer text ever leaves this layer. */
export interface AnswerSegments {
  content: number;
  thinking: number;
  tool: number;
}

/** What the upstream said about how it ended, without any of the answer itself. */
export interface AnswerFinish extends AnswerSegments {
  reason: string;
}

/**
 * 客户端在答复发完之前走了：连接断了，或者它不读了。
 *
 * 为什么定义在响应层：这件事的主语是**一次响应**（这一条答复没人收了），不是上游
 * 的错，也不是账号的错。所以它不带上游状态、不带业务码，分类器把它算成「不可降级」，
 * 账号不会被记冷却（见 lib/upstream/forward/client-gone.ts）。
 *
 * 谁在读我（跨目录的值引）：
 *   · lib/workbuddy/transport.ts —— 那家的 transport 拿到的是调用方给的信号：信号断了
 *     就是「调用方不要了」，它必须能说出这件事，而不能让下游把它当成上游断了。
 *     一个厂商 transport 读响应层是设计使然：它要说的这件事只有响应层说得清；
 *     反方向的 vendor → forward 是转发适配器（lib/<vendor>/deliver.ts，qoder 是 lib/qoder/deliver/），
 *     那一对环从来就有，代价是求值顺序 —— 这个文件在求值期不读任何别的东西。
 */
export class ClientGoneError extends Error {
  constructor() {
    super("the client went away before the answer was finished");
    this.name = "ClientGoneError";
  }
}

/**
 * 跑一次，超过 `ms` 就算它不会回来了。
 *
 * `onTimeout` 在那里才造错：错里要带的是这一次的 phase 与上限，而不是调用
 * 时就定下来的那一个（流中途换的是另一个上限）。
 */
export function within<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(onTimeout());
    }, ms);
    // 这个定时器不该让进程活着。
    timer.unref?.();
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export type Dialect = "anthropic" | "openai";

/** The dialect an upstream answers in. */
export type UpstreamDialect = Dialect;

export const rid = (prefix: string) => prefix + crypto.randomBytes(12).toString("hex");

/**
 * Take the response over.
 *
 * A stream is written frame by frame, so Koa must not also write a body of its
 * own when the middleware chain ends. `respond = false` says that the raw
 * response belongs to us from here on.
 *
 * Call this **after** the first frame is in hand, never before: an answer that
 * fails before its first frame has written nothing, and it is the caller
 * (sendError) that answers it with a real status code. Taken over too early,
 * `respond = false` makes Koa skip that body and nobody writes anything — the
 * client waits for headers that never come. The two assignments are only
 * needed once there is a frame to write.
 */
export function takeOver(ctx: Koa.Context): void {
  ctx.respond = false;
  // Koa starts every request at 404 and only replaces that when it writes the
  // response itself. A stream writes its own, so nothing would ever say 200
  // and the client would see a 404 with a perfectly good body.
  ctx.status = 200;
}

/** The headers of a streaming answer. */
export function sseHead(ctx: Koa.Context): void {
  ctx.res.setHeader("content-type", "text/event-stream; charset=utf-8");
  ctx.res.setHeader("cache-control", "no-cache, no-transform");
  ctx.res.setHeader("connection", "keep-alive");
  ctx.res.setHeader("x-accel-buffering", "no");
  ctx.res.flushHeaders?.();
}

/**
 * 等多久算「客户端不读了」（毫秒）。
 *
 * 客户端只是读得慢时，等着是对的；但一个连着 socket 却永远不读的客户端，
 * 会把这条请求、上游的流、账号和套接字一起吊住。`app.ts` 里没有
 * `server.timeout`，上游那个 300 秒的 abort 也救不了——到那时候上游早就不
 * 读了。所以这里自己设一个上限：到了就断开这个连接，当作「客户端没了」。
 */
const DRAIN_TIMEOUT_MS = 45_000;

/**
 * 等多久算「客户端不读了」（毫秒）。
 *
 * 可以用 FACADE_DRAIN_TIMEOUT_MS 改（测试要把它调短）。默认 45 秒。
 */
function drainTimeoutMs(): number {
  const value = Number(process.env.FACADE_DRAIN_TIMEOUT_MS ?? 0);
  if (Number.isFinite(value) && value > 0) return value;
  return DRAIN_TIMEOUT_MS;
}

/**
 * 一条答复的状态：客户端还在不在。
 *
 * 每一段答复一份（按 res 记）。
 */
/**
 * 一帧正在等发送缓冲区。
 *
 * `since`：它从什么时候开始等。看门狗量的就是这个 —— **一帧等在发送缓冲区里
 * 多久了**。客户端读了，这一帧就出去了，计时归零；客户端不读，它就一直等着，
 * 等到上限就断开。
 *
 * 不能拿「帧与帧之间多久没有新帧」来量：那是**上游**在想（推理模型会安静
 * 几十秒），跟客户端读不读没有关系。拿它当判据，一个 thinking 的上游就会把
 * 好好一个客户端踢掉，答复也断了（2026-11-02，作者复查发现）。
 */
interface PendingWrite {
  /** 从什么时候开始等。 */
  since: number;
  /** 「这一帧写完了」的回调：放掉那个 await。 */
  finish: () => void;
}

/**
 * 一条答复的状态：客户端还在不在。
 *
 * 每一段答复一份（按 res 记）。
 */
interface ReplyState {
  /** 客户端真的走了（连接断了，或写失败了）。 */
  gone: boolean;
  /**
   * 正在等的那些帧。
   *
   * 是个**集合**，不是一个时刻：ping 与正文帧可能同时在等（ping 是定时发的，
   * 不等人）。一个时刻只能记一个 —— 后来的把前面的盖掉，前面的那一行 await
   * 就永远挂着（2026-11-02，作者复查发现）。
   */
  pending: Set<PendingWrite>;
  /** 看门狗。 */
  timer: NodeJS.Timeout | null;
  /** 客户端走了的时候要叫的东西：停上游。 */
  onGone?: () => void;
  /** 「客户端走了」这件事报过了没有（同一件事只报一次）。 */
  goneReported: boolean;
}

const replyStates = new WeakMap<NodeJS.EventEmitter, ReplyState>();

/** 这一段答复的状态（没有就建一个）。 */
export function replyState(ctx: Koa.Context): ReplyState {
  const res = ctx.res;
  let state = replyStates.get(res);
  if (!state) {
    state = { gone: false, pending: new Set(), timer: null, goneReported: false };
    replyStates.set(res, state);
    // The listeners below read this instead: `state` is a let, so the narrowing
    // that makes it a ReplyState here does not reach into a closure.
    const tracked = state;
    // 连接随时可能报错，而 Node 的「事件没有监听器」就是一次未捕获异常 ——
    // 整个进程没了。所以这里常驻一个监听器：它只是把「客户端走了」记下来。
    res.on("error", () => {
      markGone(ctx, tracked);
    });
    // 连接断了（客户端走了）：也是「客户端走了」。上游在想的时候没有帧在写，
    // 这时才知道客户端已经走了 —— 不然网关会一直读上游、一直计费，直到下一
    // 帧到来才发现。
    res.on("close", () => {
      markGone(ctx, tracked);
    });
    // 连接可能在我们挂上监听器**之前**就断了 —— 那个事件已经发过了，谁也没
    // 听见。那就当它已经走了（2026-11-03，作者复查发现：客户端在网关挂上
    // 监听器之前断开，这一段就没人管了）。
    if (res.destroyed) markGone(ctx, tracked);
  }
  return state;
}

/**
 * 看门狗：一帧在发送缓冲区里等太久了就断开这个连接。
 *
 * 只在**有帧在等**的时候才计时。没有帧在等（上游在想）就没有客户端读不读
 * 这回事 —— 那时候断开只会把一条好好的答复砍掉。
 *
 * 期限是「最早那一帧开始等的时刻 + 上限」，**不是**「从现在起算」：新的帧
 * 不该把已经等着的那些帧的期限往后推（2026-11-02，作者复查发现：ping 每
 * 5 秒一发，一推就永远推不到，看门狗等于没有）。
 */
function armWatchdog(ctx: Koa.Context, state: ReplyState): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.pending.size) return;
  let earliest = Infinity;
  for (const write of state.pending) earliest = Math.min(earliest, write.since);
  const deadline = earliest + drainTimeoutMs();
  const wait = Math.max(0, deadline - Date.now());
  const res = ctx.res;
  state.timer = setTimeout(() => {
    state.timer = null;
    // 答复已经写完了：没什么可断的。
    if (res.writableEnded || res.destroyed) return;
    // 那些帧都出去了：没有在等的了。
    if (!state.pending.size) return;
    const left = deadline - Date.now();
    if (left > 0) {
      // 还没到期限：接着等。
      armWatchdog(ctx, state);
      return;
    }
    log.warn(`[DELIVER] 客户端 ${((Date.now() - earliest) / 1000).toFixed(1)}s 没有读，断开连接`);
    markGone(ctx, state);
  }, wait);
  // 这个定时器不该让进程活着。
  state.timer.unref?.();
}

/** 客户端走了：记下来，放掉在等的那些帧，并且叫那个「停上游」的钩子。 */
function markGone(ctx: Koa.Context, state: ReplyState): void {
  if (state.gone) return;
  state.gone = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  // 那些帧还在等：放掉它们。socket 已经没了，Node 不会再回调那些写 —— 不放
  // 的话，那几行 await 就永远挂着（2026-11-02，作者复查发现）。
  for (const write of [...state.pending]) {
    state.pending.delete(write);
    try {
      write.finish();
    } catch {
      /* 放掉失败不影响答复 */
    }
  }
  // 真的断开这个连接：只是「不再写了」，socket 与它那几十兆的缓冲还挂着。
  try {
    if (!ctx.res.writableEnded) ctx.res.destroy();
  } catch {
    /* 已经断了 */
  }
  try {
    state.onGone?.();
  } catch {
    /* 停上游失败不许影响答复 */
  }
}

/**
 * Write a frame, and say whether the client is still there.
 *
 * `res.write()` 返回 false 的意思是「发送缓冲区满了，该等 drain 了」——
 * **不是**「客户端走了」。把 false 当成「客户端没了」，长答复就会被砍在
 * 中间：客户端只是读得慢（Claude Code 在渲染长输出时就会慢），窗口满了，
 * 网关以为对方不要了，直接 break 掉循环。
 *
 * 后果是客户端收到一条断掉的流：HTTP 200，拿到部分正文，没有收尾帧
 * （message_delta / message_stop / [DONE]）。Claude Code 那侧记成
 * `stream_truncated` + `truncatedAfterOutput`，代理那侧记成
 * `output_estimated=1`（usage 没等到，只能估算）。
 *
 * 所以这里分两件事：
 *   · 缓冲区满了 → 等这一帧真的发出去（`res.write(chunk, cb)` 的回调），
 *     等不到就由看门狗断开，不把请求永远吊着；
 *   · 连接真的断了（res destroyed / writableEnded）→ 才算客户端没了。
 */
export async function writeFrame(ctx: Koa.Context, chunk: string | Uint8Array): Promise<boolean> {
  const res = ctx.res;
  const state = replyState(ctx);
  if (state.gone || res.writableEnded || res.destroyed) return false;
  // 看门狗在**写之前**就上膛：这一帧可能永远发不出去（客户端不读，缓冲区
  // 满了），那时这一行代码就卡在这里 —— 没有看门狗，这条请求就永远吊着。
  let settled = false;
  const write: PendingWrite = {
    since: Date.now(),
    finish: () => {
      if (settled) return;
      settled = true;
      resolveWrite();
    },
  };
  let resolveWrite: () => void = () => {};
  state.pending.add(write);
  armWatchdog(ctx, state);
  try {
    await new Promise<void>((resolve) => {
      resolveWrite = resolve;
      // 写回调在这一帧真的发出去时才来：缓冲满了它就等着，正是要的。
      // 写失败了就是客户端没了（socket 断了）。
      res.write(chunk, (err?: Error | null) => {
        if (err) markGone(ctx, state);
        write.finish();
      });
    });
  } catch {
    state.pending.delete(write);
    return false;
  }
  // 这一帧出去了（或者失败了）：不在等的名单里了。
  state.pending.delete(write);
  if (!state.pending.size && state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  } else {
    // 还有别的在等：看门狗按最早那一帧重算。
    armWatchdog(ctx, state);
  }
  if (state.gone) return false;
  return !(res.writableEnded || res.destroyed);
}

/**
 * 客户端走了：上游也别接着算了。
 *
 * 上游还在吐字（还在计费），账号还占着 —— 客户端都不要了，接着算就是白花钱。
 * 所以把上游的流取消掉。取消不了就算了（上游自己会超时）。
 *
 * `abort` 是给那些**正在读**这条流的那个循环的：它正卡在 read() 上，取消一
 * 个被锁住的流没有用，得让它自己停下来。
 */
export async function stopUpstream(
  body: ReadableStream<Uint8Array> | null | undefined,
  abort?: AbortController,
): Promise<void> {
  abort?.abort();
  if (!body) return;
  try {
    await body.cancel("the client went away");
  } catch {
    /* 已经结束了，或者本来就是关着的 */
  }
}

/**
 * 装上「客户端走了就停上游」这个钩子。
 *
 * 看门狗断开连接的时候也会走这条路：客户端不读了，上游就别接着算。
 *
 * 客户端要是**已经**走了（在装这个钩子之前就走了），当场把上游停掉 —— 不然
 * 没人再叫它一次，上游就白算到它自己结束（2026-11-03，作者复查发现）。
 */
export function onClientGone(ctx: Koa.Context, body: ReadableStream<Uint8Array> | null | undefined, abort?: AbortController): void {
  const state = replyState(ctx);
  const stop = () => {
    void stopUpstream(body, abort);
  };
  state.onGone = stop;
  if (state.gone) stop();
}

/**
 * 装上「客户端走了就停上游」这个钩子（上游被 tee 成了两支的情况）。
 *
 * tee 的两条支线**都要取消**，源头才会停：取消其中一条，另一条还在读，源头
 * 就还在吐字（还在计费）。所以这里取消两条。
 */export function onClientGoneTee(
  ctx: Koa.Context,
  branches: ReadableStream<Uint8Array>[],
  abort?: AbortController,
): void {
  const state = replyState(ctx);
  state.onGone = () => {
    abort?.abort();
    for (const branch of branches) {
      void branch.cancel("the client went away").catch(() => {
        /* 已经结束了 */
      });
    }
  };
}

