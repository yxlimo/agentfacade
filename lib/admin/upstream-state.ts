// lib/admin/upstream-state.ts — 面板要看见的「冷却」。
//
// 冷却是账号的事（lib/route/cooldown.ts 落库），面板问的是平台那一层：这个平台名下
// 最早的冷却到什么时候、因为什么、最早什么时候能再接。这个模块把这些算出来，
// lib/admin/upstreams.ts 只调用它 —— 那边已经超标了，不该再往里堆逻辑。
//
// 这里只算事实，文案在面板：给的是计数、时刻与机器词，一句中文都不拼。
//
//   cooldownUntilMs    名下最早到期的冷却（0 = 都不在冷却）。
//   cooldownReason     那条冷却的理由（平台给的说法：quota / rate-limit / refused）。
//   recoversAtMs       最早什么时候能再接（0 = 现在就能接，或者算不出来）。
//   enabledAccounts    名下开着的账号数。
//   coolingAccounts    其中在冷却的账号数。
//   exhaustedAccounts  其中额度用尽的账号数。
//   creditsRecoverAtMs 额度窗口什么时候结束（0 = 算不出来，不猜）。
//
// 「能再接」看的是两件事：冷却什么时候结束，额度什么时候回来（每个平台自己说，
// 它的窗口/批次什么时候满；说不出来就说不知道）。
// 有一个账号现在就能接，这个上游就能接 —— 恢复时间就是现在（0）。

import { listCooldowns } from "../route/cooldown.ts";
// admin 层不引路由层：套餐窗口那一问住在 lib/platform/plan-window.ts，两边问的是同一件
// 事，答案也必须是同一个。
import { exhaustedPlanWindowEndsAt } from "../platform/plan-window.ts";
import { kindOf } from "../upstream/provider-kinds.ts";
import type { ProviderRow } from "../platform/providers.ts";
import type { HealthSnapshot } from "../upstream/provider-kinds.ts";

/** 一个账号的冷却。 */
export interface CoolingInfo {
  /** 冷却到什么时候（毫秒）。0 = 没在冷却。 */
  untilMs: number;
  /** 平台给的说法（quota / rate-limit / connection……）。没有就空串。 */
  reason: string;
}

/** 平台这一层的冷却：面板看的那几个数。 */
export interface PlatformCooling {
  /** 名下最早的冷却到什么时候（毫秒）。0 = 都不在冷却。 */
  cooldownUntilMs: number;
  /** 那条冷却的理由（机器词）。 */
  cooldownReason: string;
  /** 最早什么时候能再接（毫秒）。0 = 现在就能接，或者算不出来。 */
  recoversAtMs: number;
  /** 名下开着的账号数。 */
  enabledAccounts: number;
  /** 其中在冷却的账号数。 */
  coolingAccounts: number;
  /** 其中额度用尽的账号数。 */
  exhaustedAccounts: number;
  /** 额度窗口什么时候结束（毫秒）。0 = 算不出来，不猜。 */
  creditsRecoverAtMs: number;
}

const NO_COOLING: CoolingInfo = { untilMs: 0, reason: "" };

/**
 * 现在还在冷却的账号（账号 id → 冷却信息）。
 *
 * 冷却的过期是惰性的：判定的时候比时间就行。表里留着的那一行如果已经过期，
 * 它就不算冷却 —— 面板不该说「还在冷却」，路由也确实会再试它。
 */
export function coolingAccounts(now = Date.now()): Map<string, CoolingInfo> {
  const out = new Map<string, CoolingInfo>();
  for (const row of listCooldowns(now)) {
    out.set(row.providerId, { untilMs: row.untilMs, reason: row.reason });
  }
  return out;
}

/** 一个账号自己的冷却。没在冷却就是 0 与空串。 */
export function coolingOf(accountId: string, cooling?: Map<string, CoolingInfo>): CoolingInfo {
  const map = cooling ?? coolingAccounts();
  return map.get(accountId) ?? NO_COOLING;
}

/**
 * 平台这一层的冷却信息。
 *
 * `snapshot` 是额度快照（/health 缓存的那份）：读不到就当不知道额度 —— 不知道
 * 不是「没有」，所以不去猜恢复时间。
 */
export function platformCooling(options: {
  /** 平台名下的账号。 */
  rows: ProviderRow[];
  /** 额度快照。 */
  snapshot?: HealthSnapshot | null;
  now?: number;
}): PlatformCooling {
  const now = options.now ?? Date.now();
  const cooling = coolingAccounts(now);

  // 名下最早到期的冷却。
  let cooldownUntilMs = 0;
  let cooldownReason = "";
  for (const row of options.rows) {
    const info = cooling.get(row.id);
    if (!info) continue;
    if (cooldownUntilMs === 0 || info.untilMs < cooldownUntilMs) {
      cooldownUntilMs = info.untilMs;
      cooldownReason = info.reason;
    }
  }

  // 每个账号：额度用尽了吗？什么时候能再接？
  const snapshot = options.snapshot ?? null;
  let canServeNow = false;
  let creditsRecoverAtMs: number | null = null;
  let recoversAtMs = 0;
  let foundRecovery = false;
  let exhaustedCount = 0;
  let enabledCount = 0;
  let coolingCount = 0;
  for (const row of options.rows) {
    if (!row.enabled) continue;
    enabledCount++;
    const kind = kindOf(row.kind);
    const exhausted = Boolean(snapshot && kind && kind.outOfCredits(row, snapshot));
    const info = cooling.get(row.id);
    if (info) coolingCount++;
    // 额度什么时候回来：平台自己说（每个种类知道自己的窗口/批次什么时候满）。
    // 说不出来就说不知道 —— 猜一个时间比空着更坏。
    let creditEndsAt: number | null = null;
    if (exhausted && snapshot) {
      // 见底的窗口什么时候结束才是恢复时刻：窗口还有额度的时候，它的到期点
      // 只是一个边界（账号现在就能干活），拿它冒充恢复时间是在骗人。
      const said = kind?.recoverAt?.(row, snapshot) ?? exhaustedPlanWindowEndsAt(row.id, now);
      if (said !== null && said > now) creditEndsAt = said;
    }
    if (exhausted) {
      exhaustedCount++;
      if (creditEndsAt !== null && (creditsRecoverAtMs === null || creditEndsAt < creditsRecoverAtMs)) {
        creditsRecoverAtMs = creditEndsAt;
      }
    }
    const candidates: number[] = [];
    if (info) candidates.push(info.untilMs);
    if (creditEndsAt !== null) candidates.push(creditEndsAt);
    if (!candidates.length) {
      // 额度见底但算不出什么时候回来：这个账号现在就是接不了（说得出恢复
      // 时间与说不出，都是接不了 —— 不知道的是「等多久」，不是「能不能用」）。
      if (exhausted) continue;
      // 这个账号既不在冷却也没有额度问题：它现在就能接（凭据的问题看凭据状态）。
      canServeNow = true;
      continue;
    }
    for (const at of candidates) {
      if (!foundRecovery || at < recoversAtMs) {
        recoversAtMs = at;
        foundRecovery = true;
      }
    }
  }
  // 有一个账号能接，这个上游就能接。
  if (canServeNow) recoversAtMs = 0;

  return {
    cooldownUntilMs,
    cooldownReason,
    recoversAtMs,
    enabledAccounts: enabledCount,
    coolingAccounts: coolingCount,
    exhaustedAccounts: exhaustedCount,
    creditsRecoverAtMs: creditsRecoverAtMs ?? 0,
  };
}
