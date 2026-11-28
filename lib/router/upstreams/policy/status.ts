// lib/router/upstreams/policy/status.ts — the errors the client sees and the
// settlement of an account.
//
// What the upstream answered, what the client is told, and what the account is
// charged with afterwards: three answers about the same attempt, and they have
// to agree with each other.

import { log } from "../../../log.ts";
import { AuthError } from "../../../credential.ts";
import { scrubForClient, scrubForLog } from "../../../log-scrub.ts";
import { TokenRhythmNoBalanceError } from "../../../tokenrhythm/transport.ts";
import {
  businessCodeOfBody,
  withBusinessCode,
  withCooldownUntil,
  withUpstreamAnswer,
} from "../../../upstream-status.ts";
import { clearCooldown, setCooldown } from "../../../cooldown.ts";
import { cooldownForFailure, cooldownStamp } from "../../account-cooldown.ts";
import { isNoBalanceFailure } from "../../provider-selection.ts";
import { ClientGoneError, withRetryAfter } from "../../deliver.ts";
import {
  describedForLog,
  errorText,
  keepUpstreamTruth,
  tenantLevelFailure,
  unreachableFailure,
} from "./failure.ts";
/**
 * The error for an upstream that answered with a status of its own.
 *
 * The client sees the gateway's status, and the upstream's own status and
 * code stay on the error: they say whether another account would do better
 * (a 402 means this account is out of credit, a 400 means the request is
 * wrong and every account would fail the same way).
 *
 * The upstream's own body stays on the error too: when the retries run out,
 * that answer is what the client gets (see upstreamAnswerError).
 *
 * `retryAfterMs` is what the upstream said about its own window ("come back
 * in two seconds"). It is put on the error so the routing layer can wait
 * instead of failing the client — see rateLimitWaitMs. It is *not* the
 * cooldown decision: how long the account is put aside is a separate
 * question (lib/router/account-cooldown.ts).
 */
export function upstreamStatusError(
  status: number,
  text: string,
  what: string,
  retryAfterMs?: number,
): AuthError {
  // 正文只进 hint，日志与用量表只记 message。上游为什么拒，只能靠这一行。
  //
  // stdout 是容器日志：它会被复制、归档、发到别处 —— 那里不该有账号标识、
  // 邮箱、令牌这样的东西。所以打出去之前先抹一遍（正文本身不丢，只是敏感值
  // 没了）。
  log.warn(`[UPSTREAM] ${what}上游 ${status}：${scrubForLog(text, 500)}`);
  const error = new AuthError(
    `upstream HTTP ${status}`,
    // 这一句是客户端看的，上游正文里可能带着 key 片段、cookie、邮箱：抹的规矩
    // 与日志那边同一套（见 scrubForClient）。
    `${what}上游返回 ${status}：${scrubForClient(text, 300)}`,
    502,
  );
  // 上游自己的状态与正文一起留着：状态给路由，正文给客户端（重试用尽时它就
  // 是客户端看到的那一份答复，见 upstreamAnswerError）。两样只留一样是 bug。
  withUpstreamAnswer(error, status, text);
  const code = businessCodeOfBody(text);
  if (code !== null) withBusinessCode(error, code);
  // 上游说的「过多久再来」：挂到错误上，等得起的时候网关自己等。
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
    withCooldownUntil(error, Date.now() + Math.max(0, Math.round(retryAfterMs)));
  }
  return error;
}

/**
 * 这个失败对客户端意味着什么。
 *
 * 客户端看的是网关的状态，不是上游的：网关自己的 401 是「网关的 key 不对」，
 * 上游的 401 是「这把 key 被上游拒了」，两件事不能撞在同一个状态码上。所以
 * 上游的租户级错误分三档报给客户端：
 *
 *   1. 余额与额度用尽（上游 402，MiniMax 的 1008，别的额度用尽码）→ 402，
 *      提示说充值后恢复。那是客户端唯一能动手的一件事，所以是 402，不是 503。
 *   2. 别的租户级错误（凭据被拒、配额打满）→ 503。这是网关的凭据或配额问题，
 *      客户端无从处理；提示里带上游的状态与原文。
 *   3. 请求本身的问题（上游 400/404/413）→ 原样抛出去：传输层已经报成 502，
 *      提示里带着上游的原文。
 *
 * 换掉状态码之后，上游自己的状态与业务码仍留在错误上（withUpstreamStatus /
 * withBusinessCode）：日志与分类器要能看出真实发生了什么。
 */
export function accountFailure(
  lastError: unknown,
  noBalance: { message: string; hint: string },
): Error {
  // 主机解析不出来：客户端要一句人话（见 unreachableFailure）。
  const unreachable = unreachableFailure(lastError);
  if (unreachable) return unreachable;
  if (isNoBalanceFailure(lastError)) {
    const trace = lastError instanceof TokenRhythmNoBalanceError ? lastError.traceId : "";
    const detail = lastError instanceof Error ? lastError.message : "";
    const error = new AuthError(
      noBalance.message,
      `${noBalance.hint}${detail ? ` ${detail}` : ""}${trace ? ` traceId=${trace}` : ""}`,
      402,
    );
    return keepUpstreamTruth(error, lastError);
  }
  const tenant = tenantLevelFailure(lastError);
  if (tenant) {
    // 网关自己的状态码：这个账号接不了这个请求，客户端处理不了（或者要充值）。
    const error = new AuthError(tenant.message, tenant.hint, tenant.status);
    if (tenant.type) error.type = tenant.type;
    return keepUpstreamTruth(error, lastError);
  }
  if (lastError instanceof Error) return lastError;
  return new AuthError(noBalance.message, noBalance.hint, 502);
}

/**
 * 一次调用的结算：成功就清冷却，失败就按失败记冷却。
 *
 * 流式答复在 underPolicy 返回之后才消费，所以「响应头到了」不能算成功：
 * SSE 中途断了的答复，那个账号是要记冷却的，而且原来那行冷却不能被清掉。
 * 传了这个句柄的调用方，自己负责在流结束（或失败）时结算。
 */
export interface Settlement {
  /** 这次调用成功：清掉那个账号的冷却。 */
  success(): void;
  /** 这次调用失败：按失败给那个账号记冷却。 */
  failure(error: unknown): void;
  /**
   * 内部用：把这次真正服务的账号绑上来。
   *
   * 只有 run() 成功的那一次会绑 —— 失败的那个账号已经由策略记过冷却了。
   */
  bind(accountId: string, what: string): void;
  /**
   * 内部用：有没有别的账号可换（策略与候选数说了算）。
   *
   * 没有别人可换时不记冷却：记了只会让这个平台在一段时间里一个上游请求都不
   * 打，而客户端拿到的还是同一条报错。
   */
  hasAlternatives(has: boolean): void;
}

/**
 * 一个空着的结算句柄，等 underPolicy 告诉它这次是哪个账号服务的。
 *
 * 惰性：句柄本身什么也不做，绑上账号之后才知道清哪一个的冷却。
 * 结算只算一次：失败之后再来的 success() 不算（流断了就是断了，不能因为
 * 「答复写完了」就把冷却清掉）。
 */
export function settlement(): Settlement {
  let accountId: string | null = null;
  let what = "";
  let settled = false;
  // 有没有别的账号可换：默认当有（策略没说话就是照旧记冷却）。
  let hasAlternative = true;
  return {
    bind(id: string, label: string): void {
      if (settled) return;
      accountId = id;
      what = label;
    },
    hasAlternatives(has: boolean): void {
      hasAlternative = has;
    },
    success(): void {
      if (settled || !accountId) return;
      settled = true;
      // 记账失败不许影响请求：冷却写不下去，也不能让已经成功的答复变成 500。
      try {
        clearCooldown(accountId);
      } catch (e) {
        log.warn(`[ROUTE] ${what} account=${accountId} cannot clear its cooldown: ${errorText(e)}`);
      }
    },
    failure(error: unknown): void {
      if (settled || !accountId) return;
      settled = true;
      // 客户端走了：账号没有问题，答复只是没人要。所以既不记冷却，也不把它
      // 写成「这个账号接不了」——那会把一个好好的账号说成坏的。
      if (error instanceof ClientGoneError) {
        log.info(`[ROUTE] ${what} account=${accountId}: the client went away, the answer was cut short`);
        return;
      }
      // 这次失败值多少冷却：判据在 cooldownForFailure（记账那一层）里，这里
      // 只按它的答案记账。超时与等过的限流在那里就已经答了 null —— 派发那条路
      // （onAttempt）问的是同一个函数，同一种失败不会两边两种待遇。
      const decision = cooldownForFailure(accountId, error, Date.now(), hasAlternative);
      if (decision) {
        try {
          setCooldown(accountId, decision.untilMs, decision.reason);
        } catch (e) {
          // 记账失败不许顶掉上游真正的错误。
          log.warn(`[ROUTE] ${what} account=${accountId} cannot record its cooldown: ${errorText(e)}`);
        }
      }
      log.info(
        `[ROUTE] ${what} account=${accountId} cannot serve it (${describedForLog(error)})` +
          (decision ? `, cooling down until ${cooldownStamp(decision.untilMs)}` : ", not cooling down"),
      );
    },
  };
}

/**
 * 账号在冷却：告诉调用方到什么时候能试。
 *
 * 503：这是网关这边的账号接不了，不是请求本身的问题，客户端处理不了。`why`
 * 说的是哪一种接不了 —— 冷却，还是额度用尽 —— 两种的恢复时间来源不同，提示
 * 里得说清楚。
 *
 * Retry-After 跟着错误走（deliver.ts 把它写进头里）：客户端不用自己猜多久
 */
export function coolingError(accountId: string, untilMs: number, all = false, why = "冷却中"): AuthError {
  const minutes = Math.max(1, Math.ceil((untilMs - Date.now()) / 60_000));
  const when = cooldownStamp(untilMs);
  const error = new AuthError(
    all ? "every upstream account is cooling down" : "upstream account is cooling down",
    all
      ? `网关侧所有账号都处于${why}，最早 ${when} 恢复（约 ${minutes} 分钟后）。到点自动重试。`
      : `网关侧的账号 ${accountId} 处于${why}，${when} 恢复（约 ${minutes} 分钟后）。到点自动重试；` +
        `如需其他账号接手，请把上游的生效策略改成「降级」。`,
    503,
  );
  return withRetryAfter(error, untilMs);
}

/**
 * 日志里那个「到什么时候」：不知道就写 unknown，不写一个编出来的时刻。
 */
export function untilText(untilMs: number | null): string {
  return untilMs === null ? "unknown" : cooldownStamp(untilMs);
}

/**
 * 额度用尽：所有账号都没额度了。
 *
 * 402：额度用尽是客户端能动手的事（充值，或者等额度回来），所以是 402，不是
 * 503 —— 503 说的是「等一会儿就好」，而额度等的是窗口。
 *
 * 额度什么时候回来跟着错误走（Retry-After）：那是平台自己说的窗口，不是猜的。
 * null 是「没人知道什么时候回来」：那时正文里不写时刻（也不说「恢复」），
 * 因为额度不会因为过了某个固定时长就回来。
 */
export function spentError(untilMs: number | null): AuthError {
  if (untilMs === null) {
    return new AuthError(
      "every upstream account is out of credits",
      "网关侧所有账号的额度都已用尽。额度恢复之前无法处理这个请求；可以充值或等待额度恢复。",
      402,
      "usage_limit_error",
    );
  }
  const minutes = Math.max(1, Math.ceil((untilMs - Date.now()) / 60_000));
  const when = cooldownStamp(untilMs);
  const error = new AuthError(
    "every upstream account is out of credits",
    `网关侧所有账号的额度都已用尽，最早 ${when} 恢复（约 ${minutes} 分钟后）。到点自动重试；如需立即恢复，只能为该上游充值。`,
    402,
    "usage_limit_error",
  );
  return withRetryAfter(error, untilMs);
}

/**
 * 额度用尽：那个账号没钱了。
 *
 * 402：与「所有账号都没额度」是同一个口径 —— 额度用尽就是 402，客户端看到的是
 * 「充值/等额度」。单打独斗的那个账号见底时说清楚是哪个账号：这个上游的策略
 * 是「单一」，不会换到别的账号身上去，客户端要知道自己在等的是哪一个。
 *
 * Retry-After 跟着错误走（deliver.ts 把它写进头里）：什么时候恢复是平台自己
 * 说的窗口，不是猜的。null 是不知什么时候回来：不写时刻，不说「恢复」。
 */
export function accountSpentError(
  platform: string,
  accountId: string,
  untilMs: number | null,
): AuthError {
  const reason =
    "能做的就是充值或者等额度；这个上游的生效策略是「单一」，不会换到别的账号。";
  if (untilMs === null) {
    return new AuthError(
      "upstream account is out of credits",
      `上游 ${platform} 的账号 ${accountId} 的额度用尽了。${reason}`,
      402,
      "usage_limit_error",
    );
  }
  const minutes = Math.max(1, Math.ceil((untilMs - Date.now()) / 60_000));
  const when = cooldownStamp(untilMs);
  const error = new AuthError(
    "upstream account is out of credits",
    `上游 ${platform} 的账号 ${accountId} 的额度用尽了，最早 ${when} 恢复（约 ${minutes} 分钟后）。${reason}`,
    402,
    "usage_limit_error",
  );
  return withRetryAfter(error, untilMs);
}
