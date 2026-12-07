// lib/platform/plan-window.ts — 账号当前的套餐窗口什么时候结束。
//
// 它住在平台这一层：问这个问题的有两处 —— 路由算冷却
// （lib/router/account-cooldown.ts）与 admin 层算平台状态
// （lib/platform/platform-state.ts）。谁也不引谁，所以这一份放在两边的
// 下面；两边问的是同一件事，必须是同一个答案。
//
// 它是健康快照的读数（快照的形状在 lib/upstream/provider-kinds.ts），
// 不读设置也不转发请求，所以不属于 core 那一层纯函数：core 不认快照的形状。
//
// 健康快照里的 tokenPlan.windows：每个窗口有 5 小时与 7 天两个到期时间。
//
// 先看「见底」的窗口：额度用完了的那个窗口，账号才能真的干活，要等它结束。
// 见底的窗口有多个（5 小时与 7 天都见底）时取最晚的那个 —— 少一个都不行。
//
// 没有见底的窗口，就退回「还没到的最早那个到期点」：那时候额度还在，窗口
// 什么时候换跟恢复时间没关系，只是没有更好的说法。

import { peekHealthSnapshot } from "../core/health-cache.ts";
// 快照的形状与读法就在这一层（lib/platform/health-snapshot.ts）。
import { platformRow, type HealthSnapshot } from "./health-snapshot.ts";
import { jsonObjectOf, type JsonObject, type JsonValue } from "../dialect/json-value.ts";

/**
 * 哪些窗口不算数：`video` 是视频权益，不参与路由，也不上屏。
 *
 * 平台按窗口报额度（`general` 管文本、`video` 管视频）。一个账号的文本额度用完
 * 时，视频窗口往往还是满的 —— 把它算进「这个账号还有额度」里，账号就会显示成可用，
 * 而文本请求必然被拒。
 *
 * 这一格住在这一层，不住 lib/route/cooldown.ts：问「哪些窗口不算」的有两种口径 ——
 * 冷却（route）与平台的目录/快照（kinds）。kinds 在 route 之下，为了一个判据往
 * 上引会把整条依赖倒过来。
 */
export const IGNORED_PLAN_WINDOWS = new Set(["video"]);

/** 这个窗口是不是被无视的那类（视频等）。快照里叫 model，视图里叫 label。 */
export function isIgnoredPlanWindow(window: unknown): boolean {
  const w = window as { model?: unknown; label?: unknown } | null;
  const name = String(w?.model ?? w?.label ?? "").trim().toLowerCase();
  return IGNORED_PLAN_WINDOWS.has(name);
}

/**
 * 账号当前的套餐窗口什么时候结束。
 *
 * 没有见底的窗口，就退回还没到的最早那个到期点（见文件头的取舍）。
 */
export function planWindowEndsAt(accountId: string, now = Date.now()): number | null {
  const windows = windowsOf(accountId);
  // 见底的窗口：它们结束了账号才有额度。
  let exhausted: number | null = null;
  // 所有还没到的到期点：没有见底的窗口时的退路。
  let soonest: number | null = null;
  for (const window of windows) {
    if (isIgnoredPlanWindow(window)) continue;
    for (const key of ["intervalEndsAt", "weeklyEndsAt"] as const) {
      const at = timeMs(window[key]);
      if (!at || at <= now) continue;
      if (soonest === null || at < soonest) soonest = at;
    }
    // 这一格见底了（百分比 0）：这一格的结束时间就是它的恢复时间。
    const intervalAt = timeMs(window?.intervalEndsAt);
    if (intervalAt > now && percentLeft(window?.intervalPercent) <= 0) {
      if (exhausted === null || intervalAt > exhausted) exhausted = intervalAt;
    }
    const weeklyAt = timeMs(window?.weeklyEndsAt);
    if (weeklyAt > now && percentLeft(window?.weeklyPercent) <= 0) {
      if (exhausted === null || weeklyAt > exhausted) exhausted = weeklyAt;
    }
  }
  return exhausted ?? soonest;
}

/**
 * 见底的窗口什么时候结束（没有见底的窗口就是 null）。
 *
 * 这才是「额度什么时候回来」：窗口还有额度的时候，它的到期点跟恢复时间无关
 * —— 那只是一个窗口边界，账号现在就能干活。
 */
export function exhaustedPlanWindowEndsAt(accountId: string, now = Date.now()): number | null {
  const windows = windowsOf(accountId);
  let exhausted: number | null = null;
  for (const window of windows) {
    if (isIgnoredPlanWindow(window)) continue;
    const intervalAt = timeMs(window?.intervalEndsAt);
    if (intervalAt > now && percentLeft(window?.intervalPercent) <= 0) {
      if (exhausted === null || intervalAt > exhausted) exhausted = intervalAt;
    }
    const weeklyAt = timeMs(window?.weeklyEndsAt);
    if (weeklyAt > now && percentLeft(window?.weeklyPercent) <= 0) {
      if (exhausted === null || weeklyAt > exhausted) exhausted = weeklyAt;
    }
  }
  return exhausted;
}

/** 这个账号的套餐窗口（快照里的那几格）。 */
function windowsOf(accountId: string): JsonObject[] {
  const snapshot = peekHealthSnapshot<HealthSnapshot>();
  // plan 窗口只有 minimax 有；新旧快照形状都由 platformRow 认。
  const mine = platformRow(snapshot?.data, "minimax", accountId);
  const windows = jsonObjectOf(mine?.tokenPlan)?.windows;
  if (!Array.isArray(windows)) return [];
  return windows.map((window) => jsonObjectOf(window)).filter((window): window is JsonObject => window !== null);
}

/**
 * 这一格还剩多少额度（百分比）。
 *
 * 平台没报这个数字就当它还有额度（100）：没有数字不等于没有额度。
 */
function percentLeft(value: JsonValue | undefined): number {
  if (value === null || value === undefined || value === "") return 100;
  const text = String(value).replace("%", "").trim();
  const raw = Number(text);
  return Number.isFinite(raw) ? raw : 100;
}

/** 平台给的时间：毫秒或者 ISO 字符串。 */
function timeMs(value: JsonValue | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  const text = String(value ?? "").trim();
  if (!text) return 0;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}
