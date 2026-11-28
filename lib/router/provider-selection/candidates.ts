// lib/router/provider-selection/candidates.ts — the accounts an upstream may pick
//
// One candidate is one account; the order they come in is the order they are
// tried, and each one carries its own weight

import type { SelectionCandidate } from "../selection.ts";

/** A candidate on the upstream side: one account. */
export type ProviderCandidate<T> = SelectionCandidate<T>;

/**
 * The candidates in the order they are tried.
 *
 * The order is the caller's — the key order, the tenant order, or the order
 * the wallet says — and the first one weighs the most, so the shared package
 * tries it first.
 */
/**
 * 把一组候选按次序排好。
 *
 * 每项可以带自己的权重（账号的权重：大的先试）。没带就用它在列表里的位置
 * —— 后面的先试，跟从前一样。
 */
export function byOrder<T>(
  items: { id: string; weight?: number; run: () => Promise<T> }[],
): ProviderCandidate<T>[] {
  return items.map((item, index) => ({
    id: item.id,
    weight: item.weight ?? items.length - index,
    run: item.run,
  }));
}
