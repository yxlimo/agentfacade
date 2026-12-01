// lib/admin/upstreams/quota-rows.ts — 快照里额度的形状：合并、取一格、删一格。
//
// 这一份不碰上游，也不跑刷新：它只把已经有的事实（快照、几份额度）摆成面板
// 要的行，或者在账号没了之后把它那一段抹掉。

import { peekHealthSnapshot } from "../../core/health-cache.ts";
import type { BalanceView, CreditView, HealthSnapshot, QuotaView } from "../../upstream/provider-kinds.ts";
import type { Json } from "../../core/json.ts";
/**
 * 一个上游的额度，合并成一条。
 *
 * 同一个平台的多个账号可以合并（TokenRhythm 的三个租户）。合并的是同一类
 * 东西 —— 余额跟余额加，积分跟积分加，不同类的还是不碰。
 */
export function mergeQuotas(quotas: QuotaView[]): QuotaView | null {
  if (!quotas.length) return null;
  const first = quotas[0];
  const balances = quotas.map((q) => q.balance).filter((b): b is BalanceView => Boolean(b));
  const credits = quotas.map((q) => q.credits).filter((c): c is CreditView => Boolean(c));
  // 归属（平台 + 账号 + 名字）跟着「第一条」走：调用方限定范围之后，这里合并
  // 的本来就是同一个账号的几份（不同插件报的同一份额度）。名字只在一处丢过
  // —— 2026-11-09：面板上账号卡片退回显示 id。
  const named = quotas.find((q) => (q.accountName ?? "") !== "") ?? first;
  const merged: QuotaView = {
    upstreamId: first.upstreamId,
    accountId: first.accountId,
    accountName: named.accountName ?? "",
    tokenPlan: quotas.find((q) => q.tokenPlan)?.tokenPlan,
  };
  if (balances.length) {
    merged.balance = {
      availableCny: balances.reduce((sum, b) => sum + b.availableCny, 0),
      currency: balances[0].currency,
      lots: balances.flatMap((b) => b.lots),
      // 最早到期的那一批。
      nextExpiryAt: balances.reduce((min, b) => (b.nextExpiryAt && (!min || b.nextExpiryAt < min) ? b.nextExpiryAt : min), 0),
      expiringCny: balances.reduce((sum, b) => sum + b.expiringCny, 0),
    };
  }
  if (credits.length) {
    merged.credits = {
      total: credits.reduce((sum, c) => sum + c.total, 0),
      used: credits.reduce((sum, c) => sum + c.used, 0),
      remaining: credits.reduce((sum, c) => sum + c.remaining, 0),
      lots: credits.flatMap((c) => c.lots),
      note: credits[0].note,
    };
  }
  return merged;
}
/**
 * 忘掉一个账号在健康快照里的那一段。
 *
 * 账号删掉了，快照里还留着它的余额与套餐：那是它的痕迹。删干净了，系统里
 * 就不该再有关于它的话。
 */
export function forgetAccountSnapshot(accountId: string): void {
  const snapshot = peekHealthSnapshot<HealthSnapshot>()?.data;
  if (!snapshot) return;
  // 快照的每个桶都是「账号 id → 那一份」。删的是桶里那张表本身，快照对象没换
  // —— 不需要再写回去。
  for (const [name, bucket] of Object.entries(snapshot)) {
    if (!bucket || typeof bucket !== "object") continue;
    // 插件那一桶是两层：插件 id → 账号 id → 那一份。账号在里层，只删一层就
    // 删不到：那一份额度会留在快照里，直到下一轮全量刷新才没。
    if (name === "plugins") {
      for (const table of Object.values(bucket as Record<string, unknown>)) {
        if (!table || typeof table !== "object") continue;
        delete (table as Record<string, unknown>)[accountId];
      }
      continue;
    }
    delete (bucket as Record<string, unknown>)[accountId];
  }
}
/**
 * 快照里一个 Provider 的那一份。
 *
 * 快照是**按上游 id** 存的（provider.minimax、provider.qoder-cn……），
 * 所以按 kind 去取会取到 undefined —— 面板上的余额、套餐额度、租户就全是
 * null，而数据其实就在旁边。
 */
export function snapshotEntry(
  snapshot: HealthSnapshot | null,
  kind: string,
  providerId: string,
): Json | null {
  if (!snapshot) return null;
  // SAFETY: 快照的每个具名桶都是「上游 id → 那一份」的表：kind 是运行时的字符串，静态上没有别的办法，只能当一张开放的表看。
  const buckets = snapshot as unknown as Record<string, Record<string, Json> | undefined>;
  const bucket = buckets[kind];
  if (!bucket) return null;
  return bucket[providerId] ?? null;
}
