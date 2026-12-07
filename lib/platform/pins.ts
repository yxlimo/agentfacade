// lib/platform/pins.ts — 钉住的账号：这个平台现在先用哪一个。
//
// 钉住的单位是平台：一副账号里哪个先用是平台的事。钉住的状态在进程里，它是
// 「现在该用哪个账号」的答案，不是每次请求现算的次序。
//
// 这一层是平台状态，谁要读它都引这里：定时器（lib/runtime/periodic.ts）为了
// 锁一个账号来，不该为此认响应层（lib/router/）。排序的算术在
// lib/platform/balance-order.ts；这里只把「钉住」叠上去。

import {
  orderByBalance,
  readFromSnapshot,
  type BalanceReader,
} from "./balance-order.ts";

/** 每个平台钉住的是哪个账号。 */
const pinned = new Map<string, string>();

/** 按余额排出这个平台这些账号的次序。 */
export function balanceOrderOf(
  platform: string,
  accountIds: readonly string[],
  reader: BalanceReader = readFromSnapshot,
): string[] {
  return orderByBalance(accountIds, reader(platform), pinnedAccountOf(platform));
}

/** 现在钉住的是哪个账号。 */
export function pinnedAccountOf(platform: string): string | null {
  return pinned.get(platform) ?? null;
}

/**
 * 重新钉一个：在这些账号里挑「赠金最先到期」的那个。
 *
 * 定时器与「余额不足」的钩子都调它。名单为空、或者一个账号都挑不出来就钉不上
 * （返回 null），那时调用方按没有下一个处理。
 */
export function pinNextAccount(
  platform: string,
  accountIds: readonly string[],
  reader: BalanceReader = readFromSnapshot,
): string | null {
  const ordered = orderByBalance(accountIds, reader(platform), null);
  const next = ordered[0] ?? null;
  if (next === null) {
    pinned.delete(platform);
    return null;
  }
  pinned.set(platform, next);
  return next;
}

/** 忘掉钉住的账号（平台删了、或者没有能用的账号时）。 */
export function forgetPinnedAccount(platform: string): void {
  pinned.delete(platform);
}
