// lib/platform/platform-state/state.ts — 判定的三块地基：状态词、已声明的模型、恢复时刻。
//
// 判定本身在同目录的两个文件里：availability.ts 一次算齐几个平台（或只算一个），
// judgment.ts 判一个平台（凭据、额度、冷却、排队）。这里放的是它们都要用的三样
// 东西，各自独立，谁也不依赖谁的判定。
//
// 状态词与判定顺序的理由写在 lib/platform/platform-state.ts 的文件头。

import { listAggregateModels } from "../../catalog/aggregate.ts";
import { exhaustedPlanWindowEndsAt } from "../plan-window.ts";
import { kindOf } from "../../core/kind-registry.ts";
import type { HealthSnapshot } from "../../core/health-snapshot.ts";
import type { ProviderRow } from "../../platform/providers.ts";

/** 这个平台现在的状态。 */
export type PlatformState =
  | "no_account"
  | "accounts_off"
  | "no_credential"
  | "credential_expired"
  | "credential_unknown"
  | "out_of_credits"
  | "cooling"
  | "queued"
  | "ready";

/**
 * 已发布模型的目标里声明过的上游模型 id，按平台分。
 *
 * 面板上可以在目标里手填一个上游模型 id —— 那是一次**明确的声明**：填的人知道
 * 那个上游有这个名字，只是目录里没有。上游的 /v3/config 本来就不是它实际能服务
 * 什么的完整清单（实测 workbuddy.cn 的 deepseek-v4.1-flash、kimi-k3.1-pro 后端
 * 都能正常出话，目录里一个字都没提），所以必须能补。
 *
 * 只认已发布模型里**启用着**的目标：随手乱写的名字没在任何地方声明过，仍然会被
 * routeInGroup 拒掉，那才是它该有的待遇。
 */
export function declaredModels(): Map<string, string[]> {
  const byPlatform = new Map<string, string[]>();
  for (const model of listAggregateModels()) {
    for (const target of model.targets) {
      if (!target.enabled) continue;
      const list = byPlatform.get(target.group) ?? [];
      if (!list.includes(target.upstreamModel)) list.push(target.upstreamModel);
      byPlatform.set(target.group, list);
    }
  }
  return byPlatform;
}

/**
 * 这个账号什么时候能再干活：插件说的时刻优先，没有就按窗口/冷却估。0 = 不知道。
 *
 * 面板上那一格与路由 402/503 那句都从这里取数：同一份快照与冷却下只能有一个答案。
 * 「插件给的」还是「网关估的」是这里的事，出了这个函数就是同一个数。
 *
 * 三处来源，先命中先返回：
 *
 *   1. 平台自己说（每个种类知道自己的窗口/批次什么时候满）；说不出来就退回
 *      套餐窗口 —— 见底的窗口什么时候结束才是恢复时刻。窗口还有额度的时候，
 *      它的到期点只是一个边界（账号现在就能干活），拿它冒充恢复时间是在骗人。
 *   2. 冷却表上的时刻：冷却结束就是真能再干活的时候。
 *   3. 都不知道：0。额度不会因为过了五分钟就回来，拿固定时长兜底就是编时间 ——
 *      调用方见 0 就不写时刻。
 */
export function accountRecoveryAtMs(
  row: ProviderRow,
  snapshot: HealthSnapshot | null,
  cooldowns: Map<string, number>,
  now: number,
): number {
  const kind = kindOf(row.kind);
  const said = snapshot ? (kind?.recoverAt?.(row, snapshot) ?? null) : null;
  const windowEnd = said ?? exhaustedPlanWindowEndsAt(row.id, now);
  if (typeof windowEnd === "number" && windowEnd > now) return windowEnd;
  const cooling = cooldowns.get(row.id);
  if (typeof cooling === "number" && cooling > now) return cooling;
  return 0;
}
