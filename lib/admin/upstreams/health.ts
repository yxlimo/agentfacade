// lib/admin/upstreams/health.ts — /health 的快照与它的刷新循环。
//
// 问上游是慢的那一半（十几个请求、五个平台），所以答案放在数据库里，后台
// 按时刷新，端点回答最后已知的状态。别家（lib/router/、面板）读的是同一份。

import { log } from "../../core/log.ts";
import { configNumber } from "../../system/config.ts";
import { OPEN_PLATFORM_KIND_NAME } from "../../platform/open-platforms.ts";
import { quotaPluginOf, type QuotaProbe } from "../../core/quota-plugin-registry.ts";
import { applyProbeEffect, quotaPluginIdOf, quotaProbe } from "../../core/quota-state.ts";
import { clearHealthSnapshot, peekHealthSnapshot, putHealthSnapshot } from "../../core/health-cache.ts";
import { isPlatform } from "../../platform/platforms.ts";
import { accountsOfPlatform, listProviders, provider } from "../../platform/providers.ts";
import { mergePendingClaims, zcodeClaimSnapshot } from "../../zcode/auto-claim.ts";
import { zcodeQuota } from "../../zcode/credits.ts";
import { checkAccountHealth, fetchQoderCredits } from "../../qoder/credits.ts";
import { fetchWorkBuddyCredits } from "../../workbuddy/credits.ts";
import { fetchWorkBuddyResources, type WorkBuddySnapshotEntry } from "../../workbuddy/resources.ts";
import type { ProviderRow } from "../../platform/providers.ts";
import type { HealthSnapshot } from "../../upstream/provider-kinds.ts";
import { miniMaxBalance, miniMaxCodeTokenPlan, miniMaxCreditFallback, miniMaxCreditLedger } from "./minimax.ts";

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
 * 空快照：每个桶都是空的。
 *
 * 全量刷新从空快照开始填；单独刷一个平台时，它当「这个平台这一轮的结果」。
 */
function emptySnapshot(): HealthSnapshot {
  return {
    qoder: {},
    minimax: {},
    zcode: {},
    workbuddy: {},
    plugins: {},
  };
}

/** 快照里的一张表。桶不存在就是没有这一家。 */
function bucketTable(snapshot: HealthSnapshot, bucket: string): Record<string, unknown> | undefined {
  // SAFETY: 快照的每个具名桶都是「账号 id → 那一份」的表；没有这一桶时取到 undefined。
  const tables = snapshot as unknown as Record<string, Record<string, unknown>>;
  return tables[bucket];
}

/**
 * 抄一份快照。
 *
 * 桶是新的表，桶里的东西还是原来那些 —— 合并一个平台的数字时不改别人。
 */
function copySnapshot(snapshot: HealthSnapshot): HealthSnapshot {
  return {
    qoder: { ...snapshot.qoder },
    minimax: { ...snapshot.minimax },
    zcode: { ...snapshot.zcode },
    workbuddy: { ...snapshot.workbuddy },
    // 抄两层：里层那张表在合并一个平台的数字时会被写，共用一张表会把那次写漏到
    // 副本外面去。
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
    const target = bucketTable(snapshot, row.kind);
    if (!target) continue;
    const value = bucketTable(partial, row.kind)?.[row.id];
    if (value === undefined) delete target[row.id];
    else target[row.id] = value;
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

  // 领取的结论：快照还没有的那段窗口里它先放在内存里（lib/zcode/auto-claim.ts
  // 的 pending），写快照的这一刻并进来 —— 它是**写上游**的结果，丢了就没人
  // 知道今天领没领。
  mergePendingClaims(snapshot);
  putHealthSnapshot(snapshot);
  healthRefreshedAt = Date.now();
}

/**
 * 问平台那一行指名的额度插件，把这一次的结论写进插件桶。
 *
 * 每一种结论都写 —— 面板要能回答「为什么这里没有数字」：「没填凭据」「凭据
 * 被拒」「问不到」是三件不同的事，只写问到的那几种会把它们全变回「不知道」。
 * 结论带来的副作用（写冷却、交给凭据线）由 lib/core/quota-state.ts 统一做。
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
  switch (row.kind) {
    case "qoder": {
      let account: unknown;
      try {
        account = await checkAccountHealth(row.id);
      } catch (e) {
        account = { region: row.region, usable: false, reason: (e as Error)?.message };
      }
      const probe = await fetchQoderCredits(row.id);
      snapshot.qoder[row.id] = {
        account,
        credits: probe.state === "ok" ? probe.value : null,
        quota: probe,
      };
      return;
    }
    case "minimax": {
      // 明细与判定值同源：一次扫描只发一次 credit/details
      const ledger = await miniMaxCreditLedger(row.id);
      const balance = await miniMaxBalance(row.id);
      const tokenPlan = await miniMaxCodeTokenPlan(row.id);
      snapshot.minimax[row.id] = {
        balance: balance.state === "ok" ? balance.value : null,
        tokenPlan: tokenPlan.state === "ok" ? tokenPlan.value : null,
        // 结论另存一格：老的 balance / tokenPlan 只留成功时的值，读不出时
        // 面板要能分清「401」「5xx」「没登录」，不是一张空白。
        balanceProbe: balance,
        tokenPlanProbe: tokenPlan,
        credits: ledger.lots,
        points: { amount: ledger.points, at: Date.now() },
        creditFallbackEnabled: await miniMaxCreditFallback(row.id),
      };
      return;
    }
    case "zcode": {
      // 存的是结论（VendorProbe），不是原样答复：面板要能分清「上游拒了这把
      // 令牌」「这一轮问不到」「额度用完了」—— 它们长得一样，后果完全不同。
      // 登录时刻不在这里：凭据那一头读的是实时会话（判据在
      // lib/kinds/zcode.ts 的 zcodeRefused），重登之后那个红要立刻消失，
      // 等快照刷新太慢。
      snapshot.zcode[row.id] = {
        quota: await zcodeQuota(300_000, row.id),
        // 领取的结论：成功与失败都存。面板从这一格读出「今天领了没有、为什么
        // 没领成」。它从领取那一步的记处取（进程内存里），不是这里问来的 ——
        // 这里再问一遍就是第二次领取。
        claim: zcodeClaimSnapshot(row.id),
      };
      return;
    }
    case "workbuddy": {
      // 签到状态与积分账本是两件事：一个是连签，一个是平台自己的余额。
      const credits = await fetchWorkBuddyCredits(row.id);
      const resources = await fetchWorkBuddyResources(row.id);
      snapshot.workbuddy[row.id] = {
        credits: credits.state === "ok" ? credits.value : null,
        resources,
      } as WorkBuddySnapshotEntry;
      return;
    }
  }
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
        mergePendingClaims(merged);
        putHealthSnapshot(merged);
      } catch (e) {
        log.warn(`[HEALTH] ${platform} 的额度没问到：${(e as Error)?.message}`);
      }
    }
  }
  return peekHealthSnapshot<HealthSnapshot>()?.data ?? ({} as HealthSnapshot);
}



