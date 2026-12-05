// lib/platform/platform-state/availability.ts — 一个平台现在能不能接请求：一次算齐几个
// 平台，或者只算一个。
//
// 判定的顺序与那些状态词的理由写在 lib/platform/platform-state.ts 的文件头；判定的
// 过程（凭据、额度、冷却、排队）在同目录的 judgment.ts。

import { listCooldowns } from "../../route/cooldown.ts";
import { peekHealthSnapshot } from "../../core/health-cache.ts";
import type { CatalogModel } from "../../catalog/catalog-models.ts";
import { listProviders, type ProviderRow } from "../../platform/providers.ts";
import { platformOfAny, type Platform } from "../../platform/platforms.ts";
import type { HealthSnapshot } from "../../upstream/provider-kinds.ts";
import { judge } from "./judgment.ts";
import { declaredModels, type PlatformState } from "./state.ts";

/** 一个平台的可用性。 */
export interface PlatformAvailability {
  /** 平台 id。 */
  platform: string;
  /** 这个平台的 kind 名（开放平台是那个还没登记的占位名）。 */
  kind: string;
  /** 现在的状态：先命中先返回。 */
  state: PlatformState;
  /**
   * 现在就能接请求的账号行。
   *
   * 关着的、没凭据的、额度用尽的、冷却中的都不在里面。
   */
  usable: ProviderRow[];
  /**
   * 开着的、有推理凭据的账号行。
   *
   * 凭据读不出来（网关自己的故障）的账号也算在里面：不能因为网关自己读不出
   * 就说这个平台没配好。它们不在 usable 里 —— 不可验证的账号不该被派发挑中。
   *
   * 额度与冷却不管：额度用尽的平台照样公布模型、照样在目录里，只是现在接不了
   * 这个请求。
   */
  serving: ProviderRow[];
  /**
   * 在冷却的账号：键是账号 id，值是冷却到什么时候。
   *
   * 判定已经把冷却表读过了（usable 里没有冷却中的账号），这里把它带下来：
   * 派发要的是「哪个账号在冷却、到什么时候」，自己再读一遍表就是同一批数据
   * 读两次。
   */
  cooling: Map<string, number>;
  /**
   * 额度见底的账号：键是账号 id，值是额度什么时候回来；null = 不知道。
   *
   * 见底是按账号判的：平台上还有一个账号有额度，这个平台就还能接 —— 所以
   * 「哪个账号见底、什么时候回来」得逐个账号说得清，平台那一档的 untilMs
   * 回答不了这个问题。
   *
   * null 与「不在表里」是两件事：在表里说的是「这个账号见底了」，null 说的是
   * 「见底了，但没人知道什么时候回来」。额度不会因为过了一阵就回来，所以没有
   * 时刻时答不知 道，不拿一个固定时长冒充。
   */
  spent: Map<string, number | null>;
  /** 平台名下的账号总数。 */
  accounts: number;
  /** 平台名下的账号行。面板要逐个看账号时不用再读一遍表。 */
  rows: ProviderRow[];
  /** 名下开着的账号有几个。平台的开关就是这个：账号自己管自己。 */
  on: number;
  /** 平台的模型目录（带元数据）。恒为平台全量。 */
  catalog: CatalogModel[];
  /** 平台的模型 id：目录里的那些。 */
  ids: string[];
  /**
   * 一个都接不了时最早能试的时刻；能接就是 null。
   *
   * 没有凭据时也是 null：等一会儿不会让凭据长出来。凭据过期与凭据读不出来
   * 也是 null：前者等的是刷新或重新登录（人做的），后者是网关自己的故障。
   *
   * 排队也是 null：上游不告诉我们什么时候放行（它说的那个秒数实测等完再打还是
   * 排队），拿一个固定时长兜底就是编时刻。
   */
  untilMs: number | null;
  /** 一句给日志用的话。 */
  reason: string;
}

/**
 * 几个平台的可用性，一次算完。
 *
 * 同一批表只读一遍：provider 表读一次、冷却表读一次、已发布模型读一次。请求
 * 那条路上这几个表都会被碰到，能合的就合。
 *
 * 平台表（allPlatforms）不在这里读 —— 那是调用方的事，它已经拿到了平台清单。
 */
export function platformAvailabilities(
  platforms: readonly Platform[],
  now = Date.now(),
): Map<string, PlatformAvailability> {
  const rows = listProviders();
  const byPlatform = new Map<string, ProviderRow[]>();
  for (const row of rows) {
    const list = byPlatform.get(row.platform);
    if (list) list.push(row);
    else byPlatform.set(row.platform, [row]);
  }
  const cooldowns = new Map(listCooldowns(now).map((row) => [row.providerId, row.untilMs]));
  const snapshot = peekHealthSnapshot<HealthSnapshot>()?.data ?? null;
  const declared = declaredModels();
  const out = new Map<string, PlatformAvailability>();
  for (const platform of platforms) {
    out.set(
      platform.id,
      judge(platform, byPlatform.get(platform.id) ?? [], cooldowns, snapshot, declared, now),
    );
  }
  return out;
}

/** 一个平台的可用性。 */
export function platformAvailability(platformId: string, now = Date.now()): PlatformAvailability {
  const known = platformOfAny(platformId);
  const platform: Platform = known ?? { id: platformId, kind: "", label: platformId, region: "" };
  return platformAvailabilities([platform], now).get(platformId)!;
}
