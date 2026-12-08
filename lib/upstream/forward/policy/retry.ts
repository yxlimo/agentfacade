// lib/upstream/forward/policy/retry.ts — the budget and the retries.
//
// One account, one attempt loop: the rate-limit wait and the transient retry
// are two answers to the same question ("this attempt did not work, come back
// later"), so they share one budget and one clock. The budget is the only brake
// on the path that retries without an upper bound.

import { log } from "../../../core/log.ts";
import { configNumber, markHotSetting } from "../../../system/config.ts";
import { cooldownUntilOf, withGatewayOwnStatus } from "../../status.ts";
import { withRateWaited } from "../../../route/account-cooldown.ts";
import { classifyUpstreamError, isSameUpstreamResend } from "../../../route/provider-selection.ts";
import {
  describedForLog,
  isRateLimitFailure,
  isTransientFailure,
  upstreamAnswerError,
  upstreamAnswerOf,
  withoutRateWaited,
} from "./failure.ts";
/* ------------------------------------------------------------------ *
 * 等得起就自己等
 * ------------------------------------------------------------------ */

/**
 * 上游没说要等多久时，等多久（毫秒）。
 *
 * 一分钟窗口的一半：保守。早回来了只是再失败一次。
 */
const DEFAULT_RATE_WAIT_MS = 30_000;

/**
 * 一次最多等多久（毫秒）。
 *
 * 一分钟以内才等：客户端等不了更久，那种情况照旧报错 + 降级。
 */
const MAX_RATE_WAIT_MS = 60_000;

/**
 * 一个账号上这一轮总共最多花多久（毫秒）。
 *
 * 这是**无限重试**那条路的唯一刹车：没有别人可换时瞬时失败没有次数上限（上游
 * 抽一下的时候，多试几次就好了），停手看的是时间 —— 客户端等不了更久，再等下
 * 去只是把它挂在那里。
 *
 * 有人可换的时候不用等这么久：试三次就换人（见 BOUNDED_ATTEMPTS）。
 *
 * 等的（限流窗口、重试间隔）与上游自己算的时间都算在里面。
 *
 * 这是设置 ROUTER_RETRY_BUDGET_MS 的默认值：自测不能真等三分钟，生产上也可能
 * 要调短（见 attemptBudgetMs）。
 */
export const ATTEMPT_BUDGET_DEFAULT_MS = 180_000;

// Hot: read again at the start of every upstream call (see runWithRetries), so
// a change made in the panel applies to the next request with no restart. The
// budget is the only brake on the unlimited-retry path, which makes it the one
// number an operator may have to turn down for a self-test
markHotSetting("ROUTER_RETRY_BUDGET_MS");

/** 这一轮的总时限（毫秒）。 */
function attemptBudgetMs(): number {
  return configNumber("ROUTER_RETRY_BUDGET_MS", ATTEMPT_BUDGET_DEFAULT_MS);
}

/**
 * 有人可换的时候，一个账号最多打几次上游。
 *
 * 三次（首次 + 两次重试，间隔 300ms、900ms）：够躲开上游那一下抖动，又不至于
 * 把降级拖成一分半钟 —— 以前就是这个数。打完就交给策略换下一个账号。
 *
 * 没有人可换的时候不用这个上限：一直试到总时限（见 attemptBudgetMs）。
 */
const BOUNDED_ATTEMPTS = 3;

/**
 * 限流最多等几回。
 *
 * 上游说「过 N 秒再来」就等 N 秒 —— 那是它自己的窗口，等得到就等。三回都等
 * 不到，说明这个账号是真的被限住了（不是抖一下），交出去让策略照常记冷却。
 */
const MAX_RATE_WAITS = 3;

/**
 * 瞬时重试的间隔（毫秒）：第 1 档 300ms，第 2 档 900ms，第 3 档 2700ms。
 *
 * 300ms 之后再来，是等上游那一下抖动过去（回滚、单实例重启、某个节点抽了）。
 * 900ms 还不行就是真有事。2700ms 之后再放大间隔也没有意义（上游不是越等越久
 * 就越好），所以之后就一直用 2700ms —— 次数没有上限，刹车是总时限。
 */
const TRANSIENT_RETRY_DELAYS_MS = [300, 900, 2700];

/**
 * 一个等过了的错误：冷却不写它（见 lib/route/account-cooldown.ts）。
 *
 * 标记与「读标记」住在那一个文件里：写不写冷却的判据在那边，它要用这个标记。
 * 这里转出去，调用方的 import 不用改。
 */
export { rateWaitedOf, withRateWaited, type RateWaited } from "../../../route/account-cooldown.ts";

/**
 * 等多久（毫秒）。null = 等不起，照旧报错。
 *
 * 判据：
 *
 *   - **只有限流才等**：分类说了算（见 classifyUpstreamError）。额度见底（402）、
 *     凭据被拒（401）、请求本身的问题（400）都不是「等一会儿就好」—— 那些失败
 *     等多久都一样，换账号才是对的。上游给了 retry-after 也不等：那个头说的是
 *     「这个请求可以再来一次」，不是「这个账号可以再来一次」。
 *   - 上游说了「过多久再来」（错误上带着那个时刻）→ 等它。过了就不等，
 *     超过一分钟也不等 —— 客户端等不了那么久；
 *   - 上游什么也没说，但这次是限流 → 等默认的三十秒。
 *
 * 为什么不再区分 TPM 与 RPM：上游说「限流」时它就是限流，正文里有没有那几个
 * 标记不是网关的判据。分不分的后果只有两个：
 *
 *   - 只有一个账号可换的平台：等三十秒比立刻失败强（上游抽一下就好了）；
 *   - 有别的账号可换的：等完这一轮再交给策略换人 —— 换人要快，但先把这一轮
 *     等完不吃亏（上游的窗口通常只有几秒）。
 *
 * `now` 是钟：测试要能把「等多久」算准（注入的钟与真钟差几毫秒，断言就飘）。
 */
export function rateLimitWaitMs(error: unknown, now: () => number = Date.now): number | null {
  if (!isRateLimitFailure(error)) return null;
  const until = cooldownUntilOf(error);
  if (until !== null) {
    const wait = until - now();
    return wait > 0 && wait <= MAX_RATE_WAIT_MS ? wait : null;
  }
  return DEFAULT_RATE_WAIT_MS;
}

/** 等一会儿（毫秒）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 瞬时重试的下一次间隔（毫秒）。
 *
 * 阶梯走完就一直是最后一档：没有人可换时次数没有上限（唯一的刹车是总时限），
 * 放大间隔只是把客户端挂在那里，不换来上游的好转。有人可换时阶梯只走前两
 * 档：第三次就换人（见 BOUNDED_ATTEMPTS）。
 */
function retryDelayMs(retries: number): number {
  const steps = TRANSIENT_RETRY_DELAYS_MS;
  return steps[Math.min(retries, steps.length - 1)];
}

/**
 * 退避阶梯：给测试核对间隔。
 *
 * 只报间隔，不报次数上限 —— 无限重试那条路没有次数上限（刹车是总时限
 * ROUTER_RETRY_BUDGET_MS），有人可换时的次数上限是 BOUNDED_ATTEMPTS。
 */
export function transientRetryPlan(): { delaysMs: readonly number[]; repeatLastMs: number } {
  const delaysMs = TRANSIENT_RETRY_DELAYS_MS;
  return { delaysMs, repeatLastMs: delaysMs[delaysMs.length - 1] };
}

/**
 * Resend the same request to the same upstream, as-is.
 *
 * A silence that ends the answer before any byte went out says "that one connection is
 * stuck": the upstream itself is fine. Switching upstream would
 * replace the tool call that is already open, and switching account would move the
 * session the client asked for — so the same request goes out again, to the same
 * upstream, unchanged.
 *
 * The verdict is one place only: the classification (isSameUpstreamResend in
 * lib/route/provider-selection.ts). The budget is the cell the account retries use
 * (ROUTER_RETRY_BUDGET_MS): no new setting.
 */
export async function resendSameUpstream<T>(
  what: string,
  run: () => Promise<T>,
  opts: RetryBudget = {},
): Promise<T> {
  const budgetMs = opts.budgetMs ?? attemptBudgetMs();
  const clock = opts.now ?? Date.now;
  const nap = opts.sleep ?? sleep;
  // The deadline covers the upstream's own time too: one tool-opening silence can
  // eat the whole budget
  const deadline = clock() + budgetMs;
  let retries = 0;
  for (;;) {
    try {
      return await run();
    } catch (e) {
      if (!isSameUpstreamResend(e)) throw e;
      const delay = retryDelayMs(retries);
      if (clock() + delay > deadline) {
        log.info(`[ROUTE] ${what} ${describedForLog(e)}, no time left for a ${delay}ms resend`);
        throw asResendTimeout(e);
      }
      retries += 1;
      log.info(
        `[ROUTE] ${what} ${describedForLog(e)}, resending the same request in ${delay}ms (resend ${retries})`,
      );
      await nap(delay);
    }
  }
}

/**
 * The budget is gone: the client gets a timeout it may retry.
 *
 * 504 is the gateway's own answer (the upstream never sent one), so it is marked as
 * such — the classifier must not read it as something the upstream said (see
 * lib/upstream/status.ts)
 */
function asResendTimeout(error: unknown): Error {
  const err: Error & { status?: unknown } =
    error instanceof Error ? error : new Error("the resend budget ran out");
  if (typeof err.status !== "number") err.status = 504;
  return withGatewayOwnStatus(err);
}

/**
 * 跑一次调用：等得起就等，瞬时失败就再试 —— 都在**同一个**账号上。
 *
 * 两种重试共用一个 attempt 循环与一格预算，因为它们是同一个问题的两种答法：
 * 「这一次没成事，过一会儿再来」。分成两层的话，一个 TPM 限流过的账号会先等
 * 完窗口、再把瞬时重试的次数从头数一遍，最坏打到五次，日志也会出现两套说法。
 *
 *   - 限流：等上游说的那个窗口（一分钟以内；上游什么也没说就等默认的三十秒）
 *     再来一次，最多等三回。客户端
 *     这时候只是在等答复，不该看到 429/503 —— 等发生在拿到答复之前，连接一直
 *     开着，不会写出半截答复。等过的这个账号带一个标记：但只贴在「最终抛出的
 *     那个错误本身还是限流」时 —— 那样冷却不写它（见 cooldownForFailure），它
 *     只是在等自己的窗口恢复。三回都等不到就不是这个意思了（那个账号确实被限
 *     住了），那种情况下标记不贴，冷却照记。等过窗口之后又失败于凭据被拒/额度
 *     见底/连接断，那个失败仍照旧记账。
 *   - 瞬时失败（5xx、连接）：同一个账号再试，隔 300ms、900ms、2700ms。有人可
 *     换的时候试三次就停手（把机会让给下一个账号）；没有人可换的时候次数没有
 *     上限，刹车是总时限。换账号没有用 —— 上游自己抽了一下，换谁都可能抽。
 *   - 超时：不在这里重试。它说的是这一条请求等太久了，再等一次只是再久一次；
 *     答复就是那条超时错误，客户端自己决定要不要重发。
 *
 * 重试只包住「拿到 Response」这一步，不包读答复：`run` 返回之后就不再重试。
 * 答复已经开始写给客户端了再试一次，会把已经发出去的内容重复一遍，SSE 的帧结构
 * 也跟着碎掉 —— 而且那时候早就没有降级的余地。所以所有调用方传进来的 `run`
 * 都是「发请求、拿到答复的头」为止（老协议的 chunks 也是拿到迭代器就返回），
 * 读正文、转发给客户端都是 `run` 返回之后的事。
 *
 * 次数与时间各有一格预算。有人可换的时候次数是三次（见 BOUNDED_ATTEMPTS）：
 * 打完就把机会让给下一个账号 —— 降级要在几秒内换人，不是把一个账号打满整个
 * 时限。没有人可换的时候没有次数上限，刹车是时间：整轮加起来不超过 budgetMs。
 * 到点停手，把最后一个错误原样抛出去：记冷却、换不换账号都由策略（onAttempt）
 * 照旧决定 —— 重试成功那条路走的是返回值，onAttempt 看到的是成功。
 *
 * 停手的时候，客户端看到的是**上游自己的答复**（状态码与正文）：网关自己编
 * 的一句话（“上游在冷却”）会把上游真的发生了什么盖掉。见 upstreamAnswerError。
 *
 * 预算要算上上游自己花的时间，不然它只是「等待时间」的预算：一次 30s 的超时
 * 不算账，三次就能花掉 90s。所以每轮尝试**开始前**先看还剩多少，没了就不打了。
 *
 * `opts` 里时限与钟只为测试：不然验一次预算要真等三分钟。`unbounded` 不是为
 * 测试：它说的是「还有没有别的账号可换」—— 那是调用点答的。
 */
export interface RetryBudget {
  /** 这一轮的总时限（毫秒）。 */
  budgetMs?: number;
  /** 时间从哪儿来。 */
  now?: () => number;
  /** 等待。 */
  sleep?: (ms: number) => Promise<void>;
  /**
   * 没有别人可换的时候才为 true：瞬时失败一直试到总时限。
   *
   * 默认 false：试三次就停手，把机会让给下一个账号 —— 降级要在几秒内换人，
   * 不是把一个账号打满 180 秒。
   */
  unbounded?: boolean;
}

export async function runWithRetries<A extends { id: string }, T>(
  account: A,
  what: string,
  run: (account: A) => Promise<T>,
  opts: RetryBudget = {},
): Promise<T> {
  // Read once per call, before the loop: the deadline belongs to this request,
  // and a panel change landing mid-call must not extend or cut it short
  const budgetMs = opts.budgetMs ?? attemptBudgetMs();
  // 没有别人可换的时候才无限重试：有人可换时试三次就换人（见 BOUNDED_ATTEMPTS）。
  const unbounded = opts.unbounded === true;
  const clock = opts.now ?? Date.now;
  const nap = opts.sleep ?? sleep;
  // 时限从第一次上游调用之前算起：等的、试的、上游自己算的都算在里面。
  const deadline = clock() + budgetMs;
  // 打了几次上游：等完窗口之后的那一次也算一次。
  let attempts = 0;
  // 瞬时重试的间隔用第几档（等窗口不占这个阶梯）。
  let retries = 0;
  // 这个账号这一轮替上游的限流等过几回窗口。
  let rateWaits = 0;
  // 三回都等不到：这个账号是真的被限住了 —— 标记不贴，冷却照记。
  let rateWaitsExhausted = false;
  // 这个账号这一轮替上游的限流等过窗口。整轮只算一次，最终抛错时由 stop 决定
  // 贴不贴：只有**最终那个错误本身还是限流**时才贴。
  let rateWaited = false;
  // 上一次尝试的那个错：预算用完时抛的是它（客户端要看到的是最后一次真的发生了
  // 什么，不是一句新造的「超时了」）。
  let lastFailure: unknown = null;
  /**
   * 停手：把最后那个错误交出去。
   *
   * `gaveUp` 说的是「我们是试过之后才停手的」：那种情况下客户端该看到上游
   * 自己的答复（状态码与正文），不是网关编的一句话。
   *
   * 标记的语义是「这个限流是我们替它等过的」，不是「这个账号这一轮里等过什
   * 么」。它只对限流有意义：记账那一层（cooldownForFailure）见到它就当「它在等
   * 自己的窗口」，提前 return null 不写冷却。贴在凭据被拒（401）、额度见底
   * （402）、连接断上，坏凭据的账号就永不冷却、一直被选中重试。三回都等不到
   * 就不是这个意思了（那个账号确实被限住了），那种情况下不贴 —— 冷却照记。
   */
  const stop = (error: unknown, gaveUp = false): never => {
    const isLimit =
      error &&
      typeof error === "object" &&
      classifyUpstreamError(error).kind === "rate-limit";
    const mark = rateWaited && !rateWaitsExhausted && Boolean(isLimit);
    if (gaveUp) {
      const answered = upstreamAnswerOf(error);
      if (answered) {
        const shaped = upstreamAnswerError(answered, error);
        if (mark) withRateWaited(shaped);
        throw shaped;
      }
    }
    if (mark) withRateWaited(error as Record<string, unknown>);
    throw error;
  };
  for (;;) {
    // 预算要算上上游花掉的时间：上一次尝试可能已经吃掉了大头，这时候再打一次
    // 只会在客户端已经等不下去之后才回。第一次尝试前剩余必然为正，不用判。
    if (attempts > 0 && deadline - clock() <= 0) {
      // 预算用完时，标记要按「到底等没等过最后一轮」处理：
      //   - 三轮窗口都等完了还是限流：账号确实被限住了 → 冷却照记（等于等够了）；
      //   - 预算不够、最后一轮没等：不能算「等过了」→ 冷却也照记。
      // 两条都是「不贴标记」，区别只在语义。贴错的后果是：还在限流的账号不记
      // 冷却，下一个请求又挑它、再白等一轮。
      if (rateWaits >= MAX_RATE_WAITS) rateWaitsExhausted = true;
      else rateWaited = false;
      log.info(
        `[ROUTE] ${what} account=${account.id} out of time (${Math.round(budgetMs / 1000)}s), not trying again`,
      );
      stop(lastFailure, true);
    }
    attempts += 1;
    try {
      return await run(account);
    } catch (e) {
      lastFailure = e;
      const wait = rateLimitWaitMs(e, clock);
      const transient = wait === null && isTransientFailure(e);
      // 这一次不值得再试：请求本身的问题、账号接不了、客户端走了、说不清的错。
      if (wait === null && !transient) stop(e);
      if (wait !== null) {
        // 限流：等上游说的那个窗口，最多等 MAX_RATE_WAITS 回。
        if (rateWaits >= MAX_RATE_WAITS) {
          // 等够了还是限流：这个账号是真的被限住了。标记摘掉 —— 冷却照记，
          // 下一个请求不用再拿一个坏窗口试它。
          rateWaitsExhausted = true;
          if (e && typeof e === "object") withoutRateWaited(e);
          log.info(
            `[ROUTE] ${what} account=${account.id} is still rate limited after ${rateWaits} waits, not waiting again`,
          );
          stop(e, true);
        }
        // 等到手也过了这一轮的总时限：不再等，也不再试。
        //
        // 最后一轮根本没等 → 不能算「等过了限流窗口」：那个标记的意思是
        // 「这个限流是我们替它等过的」，而这一轮我们没等（等的是上一轮）。
        // 贴错了的后果是那个还在限流的账号不记冷却，下一个请求又挑它，
        // 再白等一轮。所以在这里先把标记摘掉。
        if (clock() + wait > deadline) {
          rateWaited = false;
          log.info(
            `[ROUTE] ${what} account=${account.id} is rate limited, no time left for a ${Math.ceil(wait / 1000)}s wait, not waiting`,
          );
          stop(e, true);
        }
        rateWaits += 1;
        rateWaited = true;
        log.info(
          `[ROUTE] ${what} account=${account.id} is rate limited, waiting ${Math.ceil(wait / 1000)}s then retrying (wait ${rateWaits}/${MAX_RATE_WAITS})`,
        );
        await nap(wait);
        continue;
      }
      // 瞬时失败：同一个账号再试。
      //
      // 有人可换的时候：试三次就停手，把机会让给下一个账号 —— 降级要在几秒内
      // 换人，不是把一个账号打满整个时限。没有人可换的时候：一直试到总时限
      // （上游抽一下，多试几次就通）。
      if (!unbounded && attempts >= BOUNDED_ATTEMPTS) {
        log.info(
          `[ROUTE] ${what} account=${account.id} ${describedForLog(e)}, no attempt left (${attempts}/${BOUNDED_ATTEMPTS})`,
        );
        stop(e, true);
      }
      // 隔完这一段也过了这一轮的总时限就不等了。
      const delay = retryDelayMs(retries);
      if (clock() + delay > deadline) {
        log.info(
          `[ROUTE] ${what} account=${account.id} ${describedForLog(e)}, no time left for a ${delay}ms retry`,
        );
        stop(e, true);
      }
      retries += 1;
      log.info(
        `[ROUTE] ${what} account=${account.id} ${describedForLog(e)}, retry ${retries} in ${delay}ms`,
      );
      await nap(delay);
    }
  }
}
