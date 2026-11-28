// lib/router/upstreams/policy/engine.ts — the policy itself.
//
// One upstream call, on one of the platform's accounts, under that platform's
// policy: which account serves it, when the request moves on to the next
// account, and what the failure is shaped into.

import { log } from "../../../log.ts";
import { AuthError } from "../../../credential.ts";
import type { WorkBuddyModel } from "../../../workbuddy/models.ts";
import { clearCooldown, setCooldown } from "../../../cooldown.ts";
import { cooldownForFailure, cooldownStamp } from "../../account-cooldown.ts";
import { type ProviderRow } from "../../../providers.ts";
import { platformPolicy } from "../../../platforms.ts";
import { platformAvailability, type PlatformAvailability } from "../../availability.ts";
import { credentialFaultError, platformWithoutAccount } from "../../routes.ts";
import { forgetPinnedAccount, pinNextAccount } from "../../balance-order.ts";
import {
  byOrder,
  isDegradableUpstreamError,
  isNoBalanceFailure,
  selectProvider,
} from "../../provider-selection.ts";
import { byWeight } from "../../selection.ts";
import { ClientGoneError } from "../../deliver.ts";
import { describedForLog, errorText, unreachableFailure, whyNotCooling } from "./failure.ts";
import { runWithRetries, type RetryBudget } from "./retry.ts";
import { accountSpentError, coolingError, spentError, type Settlement, untilText } from "./status.ts";
/** What the adapters need to know about the router they run in. */
export interface UpstreamContext {
  /**
   * How long a queued legacy request waits before its one retry.
   *
   * Only the wait when the upstream gives no seconds of its own: how many
   * times a queue is waited out is not a setting (see LEGACY_QUEUE_WAITS in
   * upstreams/qoder.ts).
   */
  legacyRetryMs: number;
  /** How often a busy relay is tried again, on the same account. */
  tokenRhythmMaxAttempts: number;
  /** Whether a request is written to the log. */
  logRoute: boolean;
  /**
   * The headers the client sent, for the open API platforms.
   *
   * The simulated clients (Qoder, WorkBuddy, MiniMax Code, ZCode) rebuild the
   * request the way the desktop client builds it — only the fields they need,
   * everything else in the client's headers is ignored. The open platforms get
   * the request as it is, so the client's headers go along, minus the ones the
   * gateway owns (see clientForwardHeaders in lib/agent.ts).
   */
  forwardedHeaders: Record<string, string>;
  /**
   * The client's session id, as the client spelled it.
   *
   * The simulated clients rebuild the request the way the desktop client builds
   * it, and the desktop client sends *its own* session id. The clients here
   * spell their session ids differently (pi sends a bare UUID, opencode sends
   * `ses_…`), so the upstream id is mapped from this one (lib/upstream-session.ts).
   * Empty when the client sent no session id.
   */
  clientSessionId?: string;
  /** The output limit of a WorkBuddy model, as its own catalogue says. */
  workbuddyMaxOutput(model: string): number;
  /** The model itself, so the request can be built the way the client builds it. */
  workbuddyModel(model: string): WorkBuddyModel | null;
  /** Told what the upstream charged for the answer, if anyone is keeping score. */
  onUsage?: (usage: any) => void;
  /** Told how the stream ended and its structural shape, for empty-answer logs. */
  onFinish?: (finish: import("../../deliver.ts").AnswerFinish) => void;
  /**
   * The usage the last upstream call reported, already counted.
   *
   * The delivery layer calls `onUsage` with the upstream's own usage object;
   * whoever built the context keeps the largest one seen here so the caller
   * can record it after the call. The Anthropic stream reports it in two
   * pieces (the input in message_start, the output in message_delta), so
   * each piece is counted on its own.
   */
  lastUsage?: { promptTokens: number; completionTokens: number; reasoningTokens: number };
  /** 上游自己报告的结束原因与片段结构，用于空答复诊断；没有任何正文内容 */
  lastFinish?: import("../../deliver.ts").AnswerFinish;
  /**
   * 这次请求实际发给上游的输出上限。
   *
   * 模拟客户端的上游不用客户端传的值：Qoder 固定发它自己客户端的 32000
   * （见 lib/qoder/models.ts 的 QODER_CLIENT_MAX_TOKENS）。要判断「思考是不是
   * 把预算吃满了」，得看真正发出去的那个数，不是客户端想要的那个。
   */
  upstreamMaxTokens?: number;
  /**
   * 这个平台这一轮算好的可用性。
   *
   * 派发用它，别再算一遍：算一次要读账号表、冷却表，还要逐个账号看凭据。
   * 判定的答案住在 admin 层（lib/admin/platform-state.ts），这里只是把它带下来。
   */
  availability?: PlatformAvailability;
}

/**
 * The platform's accounts that can serve a request, in weight order.
 *
 * 「能服务」是判定模块的答案（lib/admin/platform-state.ts）：开着**而且**有
 * 能推理的凭据。派发不再自己判一遍 —— 自己判的那一遍只看得见开关，看不见
 * 凭据，于是会挑中一个没有推理 key 的账号，请求打上去才报「账号上没有推理
 * 用的 API key」。那时候答复已经要写给客户端了，收不回来。
 *
 * 额度与冷却不在这里判：它们说的是「这个账号现在接不了这个请求」，不是
 * 「这个账号没有推理的能力」。judged.usable 是现在就能接的那一批。
 */
function servingAccounts(judged: PlatformAvailability): ProviderRow[] {
  return judged.serving;
}

/**
 * Run one upstream call on one of the platform's accounts, under its policy.
 *
 * `single` uses the first account that is on and never moves; `fallback` hands
 * the request to the next account when this one cannot serve it; the account
 * that is refused a request that is itself wrong is not left behind — another
 * account would fail the same way.
 *
 * `expiry_first` reaches here like the other policies: the order comes from
 * the balances the quota plugin reported (lib/router/balance-order.ts), and
 * only "this account has no money left" moves the request on to the next
 * account. No platform is special: any platform may pick this policy.
 *
 * `settle` is for the callers that consume the answer after this returns (the
 * streaming ones): the headers arriving is not the answer arriving, so the
 * cooldown of the account that served it is settled by the caller.
 *
 * `availability` 是这一轮已经算好的可用性：上层算过一次就传下来，别再读一遍
 * 那几张表。没给就自己算（答案一样，只是多读一次表）。
 *
 * `retry` 是重试的那一格预算：只为测试（时限与钟都能单独看）。生产上不传。
 */
export async function underPolicy<T>(
  platform: string,
  what: string,
  run: (account: ProviderRow) => Promise<T>,
  settle?: Settlement,
  availability?: PlatformAvailability,
  /**
   * 重试的那一格预算：只为测试（时限与钟都能单独看）。
   *
   * 生产上不传：重试走默认的总时限与真的等待。
   */
  retry?: RetryBudget,
): Promise<T> {
  // 判定：平台现在能不能接请求、有哪些账号能接。判定住在 admin 层
  // （lib/admin/platform-state.ts），派发只取它的答案 —— 判定与派发必须是同一
  // 个答案，各判一遍就会各说各的。
  const judged = availability?.platform === platform ? availability : platformAvailability(platform);
  const serving = servingAccounts(judged);
  // 一个能接的账号都没有：没账号、账号都关着、或者开着但没有凭据。三件是要
  // 改的地方不一样的事，状态由判定给 —— 不再靠账号数去猜。
  if (!serving.length) {
    throw platformWithoutAccount(platform, judged.state);
  }
  const policy = platformPolicy(platform);
  const now = Date.now();

  // 冷却表：判定已经读过一次了（usable 里没有冷却中的账号），这里要的
  // 是「哪个账号在冷却、到什么时候」—— 判定把它带下来，别再读一遍表。
  const cooling = judged.cooling;

  // 候选：判定说现在就能接的账号（开着、有凭据、额度没见底、不在冷却里）。
  // 额度见底的账号不进候选：它发出去只会换一个 402，而判定已经知道它没钱了。
  const usable = judged.usable;

  if (policy === "single") {
    // single 的语义是「就用这一个账号，接不了就说清楚」：面板上写着单一，流量
    // 悄悄落到别的账号上，那就不是面板说的那样了。所以接不了就说接不了。
    const only = serving[0];
    const onlyUntil = cooling.get(only.id);
    if (onlyUntil !== undefined) {
      log.info(
        `[ROUTE] ${what} account=${only.id} cooling down (until ${cooldownStamp(onlyUntil)}), not switching`,
      );
      throw coolingError(only.id, onlyUntil);
    }
    // 额度见底同样要明确拒绝：见底的账号打过去只会换一个 402，而判定已经知道
    // 它没钱了。不去打，也不悄悄换到别的账号身上去。
    //
    // 值是 null 说的是「见底了，但没人知道什么时候回来」：那时答复里不写时刻，
    // 不拿一个固定时长冒充恢复时间。
    const onlySpent = judged.spent.get(only.id);
    if (onlySpent !== undefined) {
      log.info(
        `[ROUTE] ${what} account=${only.id} is out of credits (until ${untilText(onlySpent)}), not switching`,
      );
      throw accountSpentError(platform, only.id, onlySpent);
    }
    // 凭据读不出来：拒绝，不换账号。
    //
    // 「单一」说的是「就用这一个账号」：它的凭据读不出来时悄悄落到别的账号身上
    // 去，面板上写着单一而流量走了别处，那就不是面板说的那样了。
    //
    // 到这里只剩「凭据读不出来」这一种可能：上面已经把冷却与额度见底答掉了，
    // 而 serving 里只有凭据能用（ok）与凭据读不出来（unknown）这两种账号 ——
    // 凭据能用却不在 usable 里的那两种，上面已经答过了。
    if (!usable.some((row) => row.id === only.id)) {
      log.info(
        `[ROUTE] ${what} account=${only.id} credential cannot be read, not switching`,
      );
      throw credentialFaultError(platform, "credential_unknown", 503);
    }
  }

  if (!usable.length) {
    // 有账号，但现在一个都接不了：是额度用尽、凭据过期、凭据读不出来，还是
    // 都在冷却 —— 哪一种由判定说。恢复时间只有额度用尽与冷却有（凭据那两档等
    // 的是人，不是钟）。
    if (judged.state === "out_of_credits") {
      log.info(
        `[ROUTE] ${what} every account is out of credits (until ${untilText(judged.untilMs)}), not switching`,
      );
      throw spentError(judged.untilMs);
    }
    // 网关自己的故障：不是「等一会儿就好」，所以没有 Retry-After —— 等一会儿
    // 不会让凭据自己读出来，也不会让它自己过期。
    if (judged.state === "credential_unknown") {
      log.info(
        `[ROUTE] ${what} the credential of platform ${platform} cannot be read, not switching`,
      );
      throw credentialFaultError(platform, "credential_unknown", 503);
    }
    if (judged.state === "credential_expired") {
      log.info(
        `[ROUTE] ${what} the credential of platform ${platform} is expired, not switching`,
      );
      throw credentialFaultError(platform, "credential_expired", 503);
    }
    const until = judged.untilMs ?? now;
    log.info(
      `[ROUTE] ${what} every account is cooling down (until ${cooldownStamp(until)}), not switching`,
    );
    throw coolingError(serving[0].id, until, true);
  }

  // 被跳过的账号要说出来：为什么没轮上它。
  const position = new Map(serving.map((row, index) => [row.id, index]));
  for (const row of serving) {
    const until = cooling.get(row.id);
    if (until === undefined) continue;
    const after = usable.find((other) => (position.get(other.id) ?? 0) > (position.get(row.id) ?? 0));
    if (after) {
      log.info(
        `[ROUTE] ${what} account=${row.id} cooling down (until ${cooldownStamp(until)}), trying ${after.id}`,
      );
      continue;
    }
    // 后面没有能用的账号了：这个账号本来也轮不到（前面有人接手），除非前面
    // 的人也不行——那上面已经报过了。
    const before = usable.find((other) => (position.get(other.id) ?? 0) < (position.get(row.id) ?? 0));
    if (!before) {
      log.info(
        `[ROUTE] ${what} account=${row.id} cooling down (until ${cooldownStamp(until)}), no account left`,
      );
    }
  }

  const candidates = byOrder(
    // 每个候选跑之前先过一遍「等得起就等 / 瞬时失败再试」：两者重试的都是同一
    // 个账号（客户端不该看到这些错），策略只在全部尝试失败之后才轮到换人。
    usable.map((account) => ({
      id: account.id,
      weight: account.weight,
      run: () =>
        runWithRetries(account, what, run, {
          ...retry,
          // 无限重试只在「没有别的账号可换」时才有意义（见 unboundedFor）。
          unbounded: unboundedFor(account.id),
        }),
    })),
  );
  // expiry_first 的候选：次序由余额决定，所以「下一个」每次都得重新钉。
  //
  // 钉住的单位是平台，状态在 balance-order 里；这里只负责「把手上的候选按 id
  // 递出去」。试过的账号不再给第二次机会 —— 否则重新钉的时候又会钉回同一个。
  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const attempted: string[] = [];
  const nextByBalance = async () => {
    const rest = usable.map((account) => account.id).filter((id) => !attempted.includes(id));
    if (!rest.length) return null;
    const id = pinNextAccount(platform, rest);
    if (id === null) return null;
    const candidate = candidateById.get(id);
    if (!candidate) return null;
    attempted.push(id);
    return candidate;
  };

  // 有没有别的账号可换：策略与候选数说了算。降级且不止一个候选时才算有。
  //
  // 没有别人可换时不记冷却（见 cooldownForFailure）：记了只会让这个平台在一
  // 段时间里一个上游请求都不打，而客户端拿到的还是同一条报错。结算那条路
  // （流式答复的 failure）问的是同一件事，所以同一个答案带下去。
  const hasAlternative =
    (policy === "fallback" || policy === "expiry_first") && candidates.length > 1;
  settle?.hasAlternatives(hasAlternative);

  // 试的次序：权重大的先试（select 里也是这个次序，byWeight）。
  const tryOrder = byWeight(candidates);

  /**
   * 这个账号要不要无限重试（试到总时限）。
   *
   * 无限重试只在**没有别的账号可换**时才有意义：换账号要快，把第一个账号打
   * 满 180 秒不是降级，是把整轮都耗在这一个账号上。
   *
   *   - 降级：只有最后一个候选无限重试 —— 它后面没人可换。
   *   - 单一与余额到期优先：不换账号（到期优先只在「没钱」时换，那不是这次的
   *     失败），没人可换 → 一样无限重试。
   */
  function unboundedFor(id: string): boolean {
    if (policy !== "fallback") return true;
    return tryOrder.findIndex((candidate) => candidate.id === id) === tryOrder.length - 1;
  }

  return selectProvider(policy, candidates, {
    // expiry_first：只有「这个账号没钱了」才换人，判据是通用的那一份（402 /
    // 平台自己的余额不足码）。它说没钱时把钉住的账号忘掉，下一次重新钉。
    insufficient: isNoBalanceFailure,
    next: policy === "expiry_first" ? nextByBalance : undefined,
    onMissingBalance: async () => {
      forgetPinnedAccount(platform);
    },
    // 账号层「这个失败要不要换人」的判据。
    //
    // 它只看得到 `run` 抛出来的错，而老协议那条路上 `run` 只把流的迭代器交回来
    // —— 请求是在 underPolicy 返回之后才开始发的（见 lib/router/upstreams/qoder.ts
    // 的 run：它 return 的是一个还没被 next() 的生成器，读正文、转发给客户端都
    // 在策略之外）。所以那一路上帧里带的失败（排队、限流、没额度）走不到这里，
    // 账号层不会因为这些错换人，也不会跳过这个账号。
    //
    // 后果要说清楚：老协议那一路的换人是**根路由**（lib/router/handle.ts 的
    // select）在换 target，不是这里在换账号。账号表只在这里替「连接层就失败」
    // 的那几种（凭据读不出来、发请求时上游直接 4xx/5xx）做决定。
    degradable: isDegradableUpstreamError,
    onAttempt: (candidate, error) => {
      if (!error) {
        // 答复已经成功：冷却没有理由留着 —— 除非调用方自己结算（流式答复
        // 在这里返回之后才消费，「响应头到了」不算成功）。
        if (settle) {
          settle.bind(candidate.id, what);
          return;
        }
        // 记账失败不许影响请求 —— 冷却写不下去，也不能让已经成功的答复变成 500。
        try {
          clearCooldown(candidate.id);
        } catch (e) {
          log.warn(`[ROUTE] ${what} account=${candidate.id} cannot clear its cooldown: ${errorText(e)}`);
        }
        return;
      }
      // 客户端走了：账号没有问题，答复只是没人要。不换账号（换了也一样没人
      // 要），也不说这个账号「接不了」——那会把一个好好的账号说成坏的。
      if (error instanceof ClientGoneError) {
        log.info(`[ROUTE] ${what} account=${candidate.id}: the client went away, the answer was cut short`);
        return;
      }
      // 这次失败值多少冷却：判据在 cooldownForFailure（记账那一层）里，这里
      // 只按它的答案记账 —— 流式答复的结算（Settlement.failure）问的是同一个
      // 函数，两边不会给同一个错两种待遇。
      const decision = cooldownForFailure(candidate.id, error, Date.now(), hasAlternative);
      if (decision) {
        try {
          setCooldown(candidate.id, decision.untilMs, decision.reason);
        } catch (e) {
          // 记账失败不许顶掉上游真正的错误：那会让 429 变成一个没头没脑的 500。
          log.warn(`[ROUTE] ${what} account=${candidate.id} cannot record its cooldown: ${errorText(e)}`);
        }
      }
      const moves = isDegradableUpstreamError(error);
      const at = candidates.findIndex((c) => c.id === candidate.id);
      const next = moves && policy === "fallback" ? candidates[at + 1]?.id : undefined;
      // 换不换人、换到谁，说清楚：换人有目标就报目标，没有目标而策略是要换的
      // 就报「没人可换了」，其余报「不换」。
      let switching = ", not switching";
      if (next) switching = `, trying ${next}`;
      else if (moves && policy === "fallback") switching = ", no account left";
      log.info(
        `[ROUTE] ${what} account=${candidate.id} cannot serve it (${describedForLog(error)})` +
          switching +
          (decision ? `, cooling down until ${cooldownStamp(decision.untilMs)}` : whyNotCooling(error)),
      );
    },
    // The caller sees the error the upstream produced, not a new one — except
    // when that error is Node's own words for something the client cannot
    // read (see unreachableFailure).
    failure: (lastError) =>
      unreachableFailure(lastError) ??
      (lastError instanceof Error ? lastError : new AuthError("upstream failed", "上游没有响应。", 502)),
  });
}
