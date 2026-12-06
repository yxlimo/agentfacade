// lib/runtime/health.ts — /health 的快照与它的刷新循环。
//
// 问上游是慢的那一半（十几个请求、五个平台），所以答案放在数据库里，后台
// 按时刷新，端点回答最后已知的状态。别家（lib/router/、面板）读的是同一份。
//
// Lives in lib/runtime/ because refreshing is orchestration, not a view: the loop
// decides when to ask the upstreams and merges what each platform answers, while
// admin only reads the resulting snapshot and turns it into panel rows.

import { log } from "../core/log.ts";
import { configNumber } from "../system/config.ts";
import { OPEN_PLATFORM_KIND_NAME } from "../platform/open-platforms.ts";
import { quotaPluginOf, type QuotaProbe } from "../core/quota-plugin-registry.ts";
import { applyProbeEffect, quotaPluginIdOf, quotaProbe } from "../platform/quota-state.ts";
import { clearHealthSnapshot, peekHealthSnapshot, putHealthSnapshot } from "../core/health-cache.ts";
import { isPlatform } from "../platform/platforms.ts";
import { accountsOfPlatform, listProviders, provider } from "../platform/providers.ts";
import type { ProviderRow } from "../platform/providers.ts";
import { platformRows, type HealthSnapshot } from "../upstream/provider-kinds.ts";
import { platformModuleOfKind, platformModules } from "../upstream/platform-module.ts";

/* ------------------------------------------------------------------ *
 * /health 的快照
 * ------------------------------------------------------------------ */

/**
 * /health 里问上游的那些东西。
 *
 * 问上游是慢的那一半（十几个请求、五个平台），所以答案放在数据库里，后台
 * 按时刷新。端点回答的是最后已知的状态 —— 健康检查要的也正是这个。
 */

/**
 * The health snapshot's cache.
 *
 * The version is part of the key: the snapshot's shape changed when the
 * upstreams arrived (each upstream has its own numbers now), and an old
 * snapshot read as a new one would say the wrong thing.
 *
 * The id lives in lib/core/health-cache.ts: the routing layer reads the snapshot
 * too (a plan window says when a rate limit resets), and it should not have to
 * pull this whole module in for one string.
 */
/** 快照最多放多久。 */
export const HEALTH_CACHE_MS = configNumber("HEALTH_CACHE_MS", 300_000);

/** 两次刷新之间至少隔多久，免得面板把上游问烦了。 */
const FRESH_MIN_MS = 5_000;

let healthRefresh: Promise<void> | null = null;
let healthRefreshedAt = 0;

/** 正在飞着的平台刷新：平台 id → 那一轮。 */
const platformRefreshes = new Map<string, Promise<HealthSnapshot>>();

/** 每个平台上次刷完的时刻。 */
const platformRefreshedAt = new Map<string, number>();

/**
 * An empty snapshot: no platform has answered yet.
 *
 * A full refresh starts from this; refreshing one platform hands this back as
 * "this platform's answer for this round", so only the rows that platform
 * produced survive.
 */
function emptySnapshot(): HealthSnapshot {
  return { platforms: {}, plugins: {} };
}

/**
 * Copy a snapshot so a merge cannot reach back into the caller's tables.
 *
 * Both levels are copied: the merge writes account rows into a platform's table,
 * and a shared table would leak that write out of the copy.
 */
function copySnapshot(snapshot: HealthSnapshot): HealthSnapshot {
  return {
    platforms: Object.fromEntries(
      Object.entries(snapshot.platforms ?? {}).map(([kind, table]) => [kind, { ...table }]),
    ),
    plugins: Object.fromEntries(
      Object.entries(snapshot.plugins ?? {}).map(([id, table]) => [id, { ...table }]),
    ),
  };
}

/** 账号行按平台分组。 */
function groupByPlatform(rows: ProviderRow[]): Map<string, ProviderRow[]> {
  const groups = new Map<string, ProviderRow[]>();
  for (const row of rows) {
    const group = groups.get(row.platform);
    if (group) group.push(row);
    else groups.set(row.platform, [row]);
  }
  return groups;
}

/**
 * 把一个平台这一轮的结果写进快照。
 *
 * 只写这个平台名下那些账号行的位置：别的平台的桶原样留着 —— 面板上一个
 * 平台刷一次，不该把别家的数字清掉。
 *
 * 这一轮没问到的账号不留数（面板上它没有额度），而不是拿上一轮的旧数充数。
 */
function applyPartial(snapshot: HealthSnapshot, partial: HealthSnapshot, rows: ProviderRow[]): void {
  for (const row of rows) {
    // 开放平台的额度没有具名桶：它的那一份在插件桶里（两层），按账号逐条合并。
    if (row.kind === OPEN_PLATFORM_KIND_NAME) {
      applyPluginPartial(snapshot, partial, row);
      continue;
    }
    // 这一轮没问到的那一行要删掉：留着就是上一轮的数字冒充现在。
    const value = partial.platforms?.[row.kind]?.[row.id];
    if (value === undefined) {
      const table = snapshot.platforms?.[row.kind];
      if (!table) continue;
      delete table[row.id];
      // 与插件桶同一条：一张表变空就不写了，「问过，谁也没有」与「没问过」在面板
      // 上是同一件事。
      if (!Object.keys(table).length) delete snapshot.platforms?.[row.kind];
      continue;
    }
    platformRows(snapshot, row.kind)[row.id] = value;
  }
}

/**
 * 把一个开放平台账号的那一份合进插件桶。
 *
 * 插件桶是两层：插件 id → 账号 id → 那一份。所以按**账号**逐条合，不是整张表
 * 盖掉 —— 同一个平台下别的账号、别的插件的份都留在原处。
 *
 * 这一轮没有这个账号的那一份，就删掉它在每个插件表里的旧值：与具名桶「这一轮
 * 没问到就不报」是同一个意思（旧值是上一轮的，拿它充数就是在撒谎）。
 */
function applyPluginPartial(
  snapshot: HealthSnapshot,
  partial: HealthSnapshot,
  row: ProviderRow,
): void {
  const plugins = snapshot.plugins;
  // 两边的插件表都要看：这一轮换了插件的账号，它在旧插件表里的份也得走。
  const ids = new Set<string>(Object.keys(plugins));
  for (const id of Object.keys(partial.plugins ?? {})) ids.add(id);
  for (const pluginId of ids) {
    const table = { ...plugins[pluginId] };
    const value = partial.plugins?.[pluginId]?.[row.id];
    if (value === undefined) delete table[row.id];
    else table[row.id] = value;
    // 一张问过的表变空就不写了：「这个插件问过，谁也没有」与「没有这个插件的
    // 表」是同一件事，留一堆空表只会让人以为那些插件问过了。
    if (Object.keys(table).length) plugins[pluginId] = table;
    else delete plugins[pluginId];
  }
}

/**
 * 问一遍上游，把答案记下来。
 *
 * 每家按上游分开记：两个同类的上游各有各的数字。
 *
 * 平台之间并发、平台内的账号之间也并发：面板上是每个平台并发问的，
 * 串行地问等于把上游问 N 遍。
 */
export async function refreshHealthSnapshot(): Promise<void> {
  const groups = groupByPlatform(listProviders());
  const partials = new Map<string, HealthSnapshot>();
  // 每家一个任务，平台之间并发。用 for 攒 promise 而不是 map：map 的回调里
  // 没有返回值，读的人会以为它在产出什么。
  const work: Promise<void>[] = [];
  for (const [platform, rows] of groups) {
    work.push(
      (async () => {
        try {
          partials.set(platform, await refreshPlatform(platform, rows));
        } catch (e) {
          log.warn(`[HEALTH] ${platform} 的额度没问到：${(e as Error)?.message}`);
        }
      })(),
    );
  }
  await Promise.allSettled(work);
  const snapshot: HealthSnapshot = emptySnapshot();
  for (const [platform, rows] of groups) {
    const partial = partials.get(platform);
    if (!partial) continue;
    applyPartial(snapshot, partial, rows);
  }

  // 问完之后各平台自己收尾：有的结论不是问来的（ZCode 的领取记在内存里），
  // 它自己知道该往哪儿并进去（见 lib/<vendor>/health.ts 的 settle）。
  settleHealth(snapshot);
  putHealthSnapshot(snapshot);
  healthRefreshedAt = Date.now();
}

/**
 * 问平台那一行指名的额度插件，把这一次的结论写进插件桶。
 *
 * 每一种结论都写 —— 面板要能回答「为什么这里没有数字」：「没填凭据」「凭据
 * 被拒」「问不到」是三件不同的事，只写问到的那几种会把它们全变回「不知道」。
 * 结论带来的副作用（写冷却、交给凭据线）由 lib/platform/quota-state.ts 统一做。
 *
 * 对不上插件（地址认不出）、或者认出的插件没登记：不写。那不是「问过了」，
 * 是没人去问。
 */
/**
 * 单账号探测，给离线测试用：它只填这一行，不碰进程里的全局快照。
 */
export async function refreshOneForTest(row: ProviderRow): Promise<HealthSnapshot> {
  const snapshot = emptySnapshot();
  await refreshOne(snapshot, row);
  return snapshot;
}

async function refreshPluginQuota(snapshot: HealthSnapshot, row: ProviderRow): Promise<void> {
  const pluginId = quotaPluginIdOf(row);
  if (!pluginId) return;
  const plugin = quotaPluginOf(pluginId);
  if (!plugin) return;
  let probe: QuotaProbe;
  try {
    probe = await plugin.probe(row);
  } catch (e) {
    // 插件不许 reject（翻不动的都归 unknown）。真 reject 了是插件的错：这一轮当
    // 「问不到」，但要说出来 —— 否则面板上它就是个没有理由的空。
    log.warn(`[QUOTA] 账号 ${row.id} 的额度没问到（插件 ${plugin.id}）：${(e as Error)?.message}`);
    probe = quotaProbe("unknown", `额度插件执行时抛出异常：${(e as Error)?.message ?? String(e)}`);
  }
  const table = { ...snapshot.plugins[plugin.id] };
  table[row.id] = probe;
  snapshot.plugins[plugin.id] = table;
  applyProbeEffect(row, probe, plugin.id, (line) => log.warn(line));
}

/** 问一家上游，把它那段填进快照。 */
async function refreshOne(snapshot: HealthSnapshot, row: ProviderRow): Promise<void> {
  // 开放平台的额度归插件问：它们没有具名桶，快照里那一份存在插件桶里（插件 id
  // → 账号 id → 那一次的结论）。问哪个插件由平台行的地址认（quotaPluginIdOf），
  // 读法由 kind 自己说。下面那几个 case 是给自带抓取逻辑的平台留的。
  if (row.kind === OPEN_PLATFORM_KIND_NAME) {
    await refreshPluginQuota(snapshot, row);
    return;
  }
  // 问哪一家、写成什么样子是那一家自己的事（lib/<vendor>/health.ts）。这里只
  // 决定什么时候问：kind 认出来的模块说它没有这一格，就是没人去问。
  const health = platformModuleOfKind(row.kind)?.refreshHealth;
  if (!health) return;
  await health.refresh(row, snapshot);
}

/**
 * Let each platform fold in what it learned outside the snapshot.
 *
 * The conclusion of a write (ZCode's claim) is recorded where it happened, in
 * memory, and the snapshot is written long after: if it were dropped here, nobody
 * would know whether today's allowance was taken.
 */
function settleHealth(snapshot: HealthSnapshot): void {
  for (const module of platformModules()) module.refreshHealth?.settle?.(snapshot);
}

/**
 * 问一个平台名下的账号，得到只属于它的结果。
 *
 * 并发地问：平台上有几个账号就同时问几个 —— 一家一家等太慢，面板上一个
 * 平台刷新一次要等好几十秒。
 *
 * 一家问不到只跳过它：这家这一轮就不报（面板上它没有额度），其余照旧。
 */
async function refreshPlatformRows(rows: ProviderRow[]): Promise<HealthSnapshot> {
  const partial = emptySnapshot();
  // 同上：用 for 攒 promise，不用 map 做副作用。
  const work: Promise<void>[] = [];
  for (const row of rows) {
    work.push(
      (async () => {
        try {
          await refreshOne(partial, row);
        } catch (e) {
          log.warn(`[HEALTH] ${row.id} 的额度没问到：${(e as Error)?.message}`);
        }
      })(),
    );
  }
  await Promise.allSettled(work);
  return partial;
}

/**
 * 问一个平台，正在飞的时候后来的调用等同一轮。
 *
 * 面板上十几个并发请求打过来，同一个平台只该问一遍上游：后来的等前头
 * 那一轮的结果，不各发一遍。不同的平台互不影响。
 */
function refreshPlatform(platform: string, rows: ProviderRow[]): Promise<HealthSnapshot> {
  const inflight = platformRefreshes.get(platform);
  if (inflight) return inflight;
  const round: Promise<HealthSnapshot> = refreshPlatformRows(rows).finally(() => {
    platformRefreshedAt.set(platform, Date.now());
    if (platformRefreshes.get(platform) === round) platformRefreshes.delete(platform);
  });
  platformRefreshes.set(platform, round);
  return round;
}

/**
 * 全量刷新。正在飞的时候后来的调用等同一轮，不各发一遍。
 *
 * 后台刷新与面板上的「现数」走同一条路：面板正好要全量的时候，后台那一轮
 * 就一起等，不用问上游两遍。
 */
function startHealthRefresh(): Promise<void> {
  if (!healthRefresh) {
    healthRefresh = refreshHealthSnapshot()
      .catch((e) => {
        clearHealthSnapshot();
        log.warn(`[HEALTH] 刷新失败：${(e as Error)?.message}`);
      })
      .finally(() => {
        healthRefresh = null;
      });
  }
  return healthRefresh;
}

/**
 * 快照，以及一次后台刷新。
 *
 * 快照旧了就起一个刷新（不等它），端点立刻拿旧答案走 —— 健康检查不该被
 * 上游的慢拖住。
 *
 * 刷新整体失败就把快照丢掉：额度是上游的现数，拿不到就不说，不拿上一份
 * 顶上（那会让面板显示看着像最新的旧数字）。
 */
export function healthSnapshot(): { data: HealthSnapshot | null; at: number; stale: boolean } {
  const cached = peekHealthSnapshot<HealthSnapshot>();
  const at = cached?.at ?? 0;
  // 数据有多旧：按写入时刻算。
  const stale = !cached || Date.now() - at > HEALTH_CACHE_MS;
  // 整轮刷新另有它的节奏：面板上一个平台一个平台地刷，不该把整轮一直往后
  // 推 —— 那一轮要是不来，别人（没被问到的平台、停用的账号）就一直旧着。
  if (Date.now() - healthRefreshedAt > HEALTH_CACHE_MS) {
    void startHealthRefresh();
  }
  return { data: cached?.data ?? null, at, stale };
}

/** 快照是不是正在刷新。 */
export function healthRefreshing(): boolean {
  return healthRefresh !== null;
}

/**
 * 让快照是最新的，面板要现数的时候用。
 *
 * 刚刷过就不再来一次，免得面板一打开就把上游问一轮；`force` 是面板上
 * 「刷新额度」那一按钮：它就是要现在问一次上游，所以不受这个限制。
 */
export async function freshHealthSnapshot(force = false): Promise<HealthSnapshot> {
  if (force || Date.now() - healthRefreshedAt > FRESH_MIN_MS) {
    await startHealthRefresh();
  }
  return peekHealthSnapshot<HealthSnapshot>()?.data ?? ({} as HealthSnapshot);
}

/**
 * 一个 id 属于哪个平台：平台 id 就是自己，账号 id 看它挂在哪个平台名下。
 */
function platformKeyOf(id: string): string {
  if (isPlatform(id)) return id;
  return provider(id)?.platform ?? id;
}

/**
 * 让**一个平台**的额度是最新的。
 *
 * 只刷这个平台名下的账号，别家的桶原样留着：面板上每个平台并发问一次，
 * 每个平台只该碰自己那几个账号。
 *
 * 已经在飞的那一轮要等它，不各发一遍；不同的平台互不影响。
 */
export async function freshPlatformSnapshot(id: string, force = false): Promise<HealthSnapshot> {
  const platform = platformKeyOf(id);
  const rows = accountsOfPlatform(platform);
  if (rows.length) {
    const last = platformRefreshedAt.get(platform) ?? 0;
    if (force || Date.now() - last > FRESH_MIN_MS) {
      try {
        const partial = await refreshPlatform(platform, rows);
        // 合并进现有快照：别的平台的桶不动。
        const merged = copySnapshot(peekHealthSnapshot<HealthSnapshot>()?.data ?? emptySnapshot());
        applyPartial(merged, partial, rows);
        settleHealth(merged);
        putHealthSnapshot(merged);
      } catch (e) {
        log.warn(`[HEALTH] ${platform} 的额度没问到：${(e as Error)?.message}`);
      }
    }
  }
  return peekHealthSnapshot<HealthSnapshot>()?.data ?? ({} as HealthSnapshot);
}



