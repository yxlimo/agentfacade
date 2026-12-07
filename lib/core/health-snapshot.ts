// lib/core/health-snapshot.ts — 一份健康快照：上游报的东西，按平台、按账号存。
//
// 为什么在这一层：快照是**平台**的状态，写的一方（各家的 health 刷新）与读的一方
// （面板、可用性判定、领取）在不同的目录里，两边都要读它 —— 那它就不属于任何一边。
// 曾经它住在 lib/upstream/provider-kinds.ts（注册表旁边），于是平台层为了读一个
// 纯函数要引适配器那一层。
//
// 这里只有形状与一条读法：没有业务，也没有任何上层的引用。

import type { Json } from "./json.ts";
import type { QuotaProbe } from "./quota-plugin-registry.ts";
/**
 * The health snapshot: what each upstream reported, keyed by account.
 *
 * One table per platform, keyed by the account id the row belongs to — two
 * upstreams of the same kind keep their own numbers. The machine below names no
 * vendor: a platform that keeps rows says so by having a `refreshHealth` in its
 * module (lib/upstream/platform-module.ts), and the table appears when it
 * writes one.
 *
 * The rows stay opaque on purpose. Four platforms keep four unrelated rows:
 *
 *   qoder      a raw account blob and a credit blob next to the credit verdict
 *   minimax    two independent verdicts (balance, token plan) plus five raw cells
 *   zcode      a quota verdict next to a typed claim (ZcodeClaimSnapshot)
 *   workbuddy  a check-in blob next to a resource verdict
 *
 * A single `verdict + extra` row cannot hold them: MiniMax has two verdicts,
 * ZCode's claim is not a verdict at all, and flattening either into `extra`
 * would rename what the panel reads. Worse, a generic row would have to answer
 * "what does an account nobody asked about look like" with the same empty shape
 * that "asked, nothing there" produces — and telling those two apart is the
 * whole reason the verdicts carry a state (see VendorProbe).
 */
export interface HealthSnapshot {
  /** kind → account id → that account's row. A kind nobody wrote this round is absent. */
  /**
   * 按平台名分表。键可以缺：没写过那一家的快照里就没有那一格 —— 面板读的是
   * 「这家没报过」，写入方自己按需建表（platformRows）。
   */
  platforms?: Record<string, Record<string, unknown>>;
  /**
   * 额度插件问回来的结论：插件 id → 账号 id → 那一次的结论。
   *
   * 额度归插件的那些平台不写上面的表 —— 包括开放平台（数据，插件由平台那一行
   * 指名）与三家插件随 kind 一起登记的平台（SenseNova、TokenRhythm、书生·端砚）。
   *
   * 存结论而不存原样答复：状态怎么处理是平台的事（lib/platform/quota-state.ts），插件只
   * 管翻译，快照里存的就只能是翻译完的东西。
   */
  plugins: Record<string, Record<string, QuotaProbe>>;
}

/**
 * The writable table of one platform's account rows, created on first write.
 *
 * The row shape is the vendor's (see HealthSnapshot); this only says which
 * table. Writers take this, readers take platformRow(): a table that exists with
 * no rows and a table that was never written mean the same thing to the panel,
 * so only the writer decides when one appears.
 */
export function platformRows(snapshot: HealthSnapshot, kind: string): Record<string, unknown> {
  const platforms = (snapshot.platforms ??= {});
  return (platforms[kind] ??= {});
}

/**
 * One account's row from the snapshot; an empty row when this round did not get
 * one.
 *
 * Read through the JSON shape rather than the container's `unknown`: each vendor
 * reads its own cells and checks them itself, and a cast at every read site is
 * the same thing written once per caller.
 */
export function platformRow(snapshot: HealthSnapshot | null | undefined, kind: string, accountId: string): Json {
  if (typeof snapshot !== "object" || snapshot === null) return {} as Json;
  const platforms = (snapshot as HealthSnapshot).platforms;
  const row = platforms?.[kind]?.[accountId];
  if (row !== undefined) return row as Json;
  // 老快照的顶层直接放着 minimax 那一桶（容器改成按平台分表之前的样子）。
  // 形状的接受面不能跟着容器一起变窄：读不到新位置时退回老位置。
  const legacy = (snapshot as unknown as Record<string, Record<string, unknown> | undefined>)[kind]?.[accountId];
  return (legacy ?? {}) as Json;
}
