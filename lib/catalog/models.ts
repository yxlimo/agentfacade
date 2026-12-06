// lib/catalog/models.ts — 一个平台的模型目录：读它，只从这里读。
//
// 「这个平台有哪些模型」原来有好几个读口：请求路径上的判定读一次 kind.models()，
// 面板的目录列表自己再读一次，账号视图为了数个数又读一次。三处都写着「拿平台名
// 下的第一个账号问 kind」，各自带上「平台行还在吗」「有没有账号」这些前提 —— 少
// 写一条就是两处答案不一样（面板列出了一个路由永远接不到的模型）。
//
// 这一层收成两个入口：
//
//   platformCatalogModels(platform, accounts, declared)  平台的全量目录（带声明补的）
//   catalogModelsOfAccount(row)                          一行账号能看到的目录
//
// 目录的来源不在这里分叉：kind 的 models() 自己决定它是代码里的表、平台行里的
// 清单（开放平台），还是按区域存的那一份（WorkBuddy）。上游拉回来的目录先写回平
// 台行，读的还是这一条路 —— 所以「拉」与「读」各只有一处。
//
// 缓存也在这里：上游清单拿到手之后放多久、拉不到时留旧的还是清空，是一种策略，
// 不该每个平台自己写一遍。


import type { CatalogModel } from "./catalog-models.ts";
import { kindOf } from "../upstream/provider-kinds.ts";
import type { Platform } from "../platform/platforms.ts";
import type { ProviderRow } from "../platform/providers.ts";
import { CATALOG_TTL_MS } from "../core/catalog-ttl.ts";
import { log } from "../core/log.ts";
import { syncPlatformModels } from "../platform/open-platforms.ts";
import { peekCached, setCached } from "../store/index.ts";

export { CATALOG_TTL_MS };

/**
 * 一行账号背后的平台的目录。
 *
 * kind 认不出来（占位名、退场的厂商）就是空：没有目录比一份猜的好。人工元数据由
 * kindOf() 在返回之前盖上（见 lib/upstream/provider-kinds.ts），这里不重复。
 */
export function catalogModelsOfAccount(row: ProviderRow): CatalogModel[] {
  const kind = kindOf(row.kind);
  if (!kind) return [];
  return kind.models(row);
}

/**
 * 一个平台的目录，全量。
 *
 * 目录是**平台**的，不是账号的：同一个平台下两个账号服务同一批模型，所以问的是
 * 第一个账号（它是权重最大的那个）—— 账号之间的差别不影响目录。
 *
 * 声明过、目录里却没有的模型补进来：人写过它，就该在列表里看得见。补的那一条只有
 * 名字，能力与窗口不填 —— 猜一个数等于对客户端撒谎。
 *
 * declaredIds 是已发布模型里属于这个平台的那些（面板与路由各有各的来源，读表那
 * 一步留在调用方）。
 */
export function platformCatalogModels(
  platform: Platform,
  accounts: readonly ProviderRow[],
  declaredIds: readonly string[] = [],
): CatalogModel[] {
  const models = accounts.length ? [...catalogModelsOfAccount(accounts[0])] : [];
  for (const id of declaredIds) {
    if (models.some((m) => m.id === id)) continue;
    models.push({ id, displayName: id, reasoning: false, toolCall: false });
  }
  return models;
}

/**
 * 一个上游的模型清单，缓存在这里。
 *
 * 上游的清单是拉来的、不是写下来的：它按平台的节奏变，网关只要知道得够清楚，能
 * 告诉客户端有哪些就够了。所以放半小时，拉失败留着上一次那份 —— 一份空的清单比
 * 一份过期的更没用（目录空 = 平台从模型列表里消失 = 路由不到）。
 *
 * 给 cacheId 时清单也落库一行：那是平台跨重启还看得见的原因。行里存的是上游上
 * 一次发布的那份清单，它的年纪只决定「要不要再拉」，不说明那份清单错了。
 *
 * 平台行同样是缓存的一部分（目录由平台行说了算，见 lib/upstream/catalog-models.ts），
 * 所以拿到新清单时同步过去 —— 只在这一处写。
 */
export class CatalogCache<T> {
  private items: T[] = [];
  private at = 0;
  /** 内存里空的时候问过库没有？ */
  private loaded = false;
  /** 库里那行的 id（没给就不落库）。 */
  private readonly cacheId: string | undefined;
  /**
   * 这份清单属于哪个平台（没给就不往平台行里写）。
   *
   * 目录由平台那一行说了算（各 kind 的 models() 读它，见 lib/catalog/catalog-models.ts），
   * 所以上游这份清单到手时要同步到那一行 —— 不写就变成「上游答了、面板还是
   * 空」。哪一行也跟 cacheId 一样是声明出来的，不靠猜 id 的写法。
   */
  private readonly platform: string | undefined;

  /** 清单最多放多久（毫秒）。 */
  private readonly ttlMs: number;

  constructor(ttlMs: number = CATALOG_TTL_MS, options: { cacheId?: string; platform?: string } = {}) {
    this.ttlMs = ttlMs;
    this.cacheId = options.cacheId;
    this.platform = options.platform;
  }

  /** 现在这份清单。第一次问上游之前是空的。 */
  list(): T[] {
    this.loadIfEmpty();
    return this.items;
  }

  /** 该不该再问上游了。 */
  stale(force = false): boolean {
    if (force) return true;
    this.loadIfEmpty();
    if (!this.items.length) return true;
    return Date.now() - this.at >= this.ttlMs;
  }

  /**
   * 记下新的一份清单。
   *
   * 空的不记 —— 问上游问到了一个空清单，多半是它没答好，留着上一次的那份
   * 比换成空的强。
   */
  update(items: T[]): boolean {
    if (!items.length) return false;
    this.items = items;
    this.at = Date.now();
    this.loaded = true;
    this.persist();
    this.syncPlatformRow();
    return true;
  }

  /**
   * 目录到手了，平台那一行跟着改。
   *
   * 写不进去只是面板上那份目录旧一点：清单本身已经在内存与 cache 表里了，所以
   * 不抛。
   */
  private syncPlatformRow(): void {
    if (!this.platform) return;
    const ids = this.items.map((item) => String((item as { id?: unknown } | null)?.id ?? ""));
    // 没有 id 的项不能闷声丢掉：上游若把字段名从 id 改成 model_id，同步会「成功」
    // 而写进平台行的只剩空名字 —— 那看起来像「上游报了空目录」，看不出是名字换成
    // 了别的。记一句，让人能对上。
    const nameless = ids.filter((id) => !id).length;
    if (nameless) {
      log.warn(
        `[catalog] 上游目录里有 ${nameless} 项没有 id（字段名换了？），这些不会写进平台行`,
      );
    }
    try {
      syncPlatformModels(this.platform, ids);
    } catch (e) {
      log.warn(`[catalog] 把目录写回平台行失败：${(e as Error)?.message}`);
    }
  }

  /**
   * 库里空的时候把它读回来。
   *
   * 读库失败按没有清单处理：缓存读不了不该把目录打挂，手上空的也比崩掉强。
   */
  private loadIfEmpty(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (this.items.length) return;
    if (!this.cacheId) return;
    try {
      const row = peekCached<{ items?: unknown; at?: unknown }>(this.cacheId);
      const items = row?.data?.items;
      if (!Array.isArray(items) || !items.length) return;
      this.items = items as T[];
      const at = Number(row?.data?.at);
      this.at = Number.isFinite(at) && at > 0 ? at : Number(row?.at ?? 0);
    } catch (e) {
      log.warn(`[catalog] 读取模型目录缓存失败：${(e as Error)?.message}`);
    }
  }

  /** 写回库里。写不进去只是丢了下次重启的目录，不影响这一次。 */
  private persist(): void {
    if (!this.cacheId) return;
    try {
      setCached(this.cacheId, { items: this.items, at: this.at });
    } catch (e) {
      log.warn(`[catalog] 写入模型目录缓存失败：${(e as Error)?.message}`);
    }
  }
}

