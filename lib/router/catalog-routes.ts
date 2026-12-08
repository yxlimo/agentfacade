// lib/router/catalog-routes.ts — the model catalogue: what a platform serves,
// and the /v1/models answer.
//
// A catalogue is the platform's, not the account's: it is the same list whoever
// pays for the request. Three platforms publish theirs live (WorkBuddy,
// SenseNova, 书生·端砚) and are fetched again in the background; the rest ship a
// snapshot that is read on the spot.
//
// The root route publishes one list — the models the database says it
// publishes. The prefixed route (`/qoder-cn/v1/models`) publishes the
// platform's own models under their real names.

import { log } from "../core/log.ts";
import type Koa from "koa";
import { allPlatforms, OPEN_PLATFORM_KIND_NAME } from "../platform/platforms.ts";
import { kindOf } from "../upstream/provider-kinds.ts";
import { listProviders } from "../platform/providers.ts";
import { openPlatformOf } from "../platform/open-platforms.ts";
import {
  openPlatformCatalogRefreshable,
  openPlatformCatalogStale,
  refreshOpenPlatformCatalog,
} from "../upstream/open-platform-catalog.ts";
import { aggregateModels, type AggregateModel } from "../catalog/aggregate.ts";
import {
  aggregateAnthropicCatalog,
  aggregateCatalog,
  aggregateOpenAICatalog,
  groupCatalog,
  platformGroups,
  type AggregateEntry,
  type CatalogDialect,
} from "./catalog.ts";
import { platformAvailabilities, platformAvailability, type PlatformAvailability } from "../route/availability.ts";
import { fetchWorkBuddyCatalog } from "../workbuddy/transport.ts";
import { regionOf, type WorkBuddyRegion } from "../workbuddy/auth.ts";

import { markTerminalError } from "../upstream/forward/index.ts";
// WorkBuddy's models are addressed by prefix only: several of them (glm-5.3,
// kimi-k2.8-preview) carry the same name as a Qoder model, so a bare name
// The catalogue itself lives in the database (lib/workbuddy/catalog-store.ts):
// the last one the upstream published, kept there whatever its age. The
// bundled table is only the bootstrap value — the catalogue a brand-new
// database starts with, before the upstream answers for the first time.
/** The upstream catalogue, refreshed when the one in the database is old. */
export async function refreshWorkBuddyCatalog(force = false): Promise<void> {
  // 目录是**区域**的，不是 kind 的：workbuddy.cn 和 workbuddy.ai 各自发布一份，
  // 两边几乎不重叠。所以每个区域都要自己去问一次，用自己区的一个账号；只问
  // 一个账号的话，另一个区永远拿不到自己的目录。
  const byRegion = new Map<WorkBuddyRegion, string>();
  for (const template of allPlatforms()) {
    if (template.kind !== "workbuddy") continue;
    const accounts = enabledAccounts(template.id);
    if (!accounts.length) continue;
    const region = regionOf(template.id);
    if (!byRegion.has(region)) byRegion.set(region, accounts[0].id);
  }
  for (const [region, providerId] of byRegion) {
    try {
      // 库里那份不旧就不必问上游（传输层自己判）。
      const models = await fetchWorkBuddyCatalog(providerId, { force });
      if (models?.length) {
        log.info(`  [WORKBUDDY] ${region} catalogue: ${models.length} models`);
      }
    } catch (e) {
      log.warn(`[WORKBUDDY] ${region} catalogue refresh failed: ${(e as Error).message}`);
    }
  }
}
/* ------------------------------------------------------------------ *
 * The platforms, as the router sees them
 * ------------------------------------------------------------------ */

/**
 * A platform's accounts that can serve a request, in weight order.
 *
 * 「能服务」是开着**而且**有可用凭据：账号建了但没填 key、没登录的，算不上。
 * 额度与冷却不管 —— 那两个说的是「现在接不了这个请求」。
 */
function enabledAccounts(platform: string) {
  return platformAvailability(platform).serving;
}

/** The platform's models. Without an account nobody can serve them, but the
 * catalogue is the platform's, not the account's: 额度用尽与冷却不摘模型。 */
export function modelsOfPlatform(platform: string): string[] {
  return platformAvailability(platform).ids;
}

/**
 * Refresh the catalogues that come from the upstream itself.
 *
 * Three platforms publish their models live; the open platforms publish theirs
 * too (the table row is what they answer); the others ship a snapshot. The
 * fetch needs an account (a session or a key), so it goes account by account.
 */
function refreshLiveCatalogs(): void {
  for (const row of listProviders()) {
    if (!row.enabled) continue;
    if (!kindOf(row.kind)) continue;
    if (row.kind === "workbuddy") void refreshWorkBuddyCatalog();
  }
  for (const platform of openPlatformsWithAccounts()) refreshOpenPlatformCatalogQuietly(platform);
}

/**
 * 名下有账号的开放平台。
 *
 * 按平台记一次：名下有几个账号都一样，目录是平台的。
 */
function openPlatformsWithAccounts(): Set<string> {
  const platforms = new Set<string>();
  for (const row of listProviders()) {
    if (!row.enabled) continue;
    if (row.kind !== OPEN_PLATFORM_KIND_NAME) continue;
    platforms.add(row.platform);
  }
  return platforms;
}

/**
 * 拉一次这个平台的目录，不等它、也不让它 reject。
 *
 * 人写死的目录不动（那是明确的意思，不是默认值）；刚拉过的也不必再问上游
 * —— 目录刷新在请求路径上，每个请求都问一次上游是白花钱。
 *
 * 拉不到的那一行告警由目录自己写（lib/upstream/open-platform-catalog.ts），这里不重复：
 * 同一次失败只留一行，两处都写就是刷屏。refreshOpenPlatformCatalog 自己不
 * reject（库开不了、SQLITE_BUSY 都归一成 { ok: false }），这里再兜一层 ——
 * 请求路径上一个没人接的 rejection 就是一次未处理的 rejection（Node 当它致命）。
 */
function refreshOpenPlatformCatalogQuietly(platform: string): void {
  const row = openPlatformOf(platform);
  if (!row || !openPlatformCatalogRefreshable(row)) return;
  if (!openPlatformCatalogStale(row)) return;
  // 拉目录是后台的事：不等它，答复不能被上游的慢拖住。
  void refreshOpenPlatformCatalog(platform).catch(() => {
    /* 目录自己记了告警，这里只保证不 reject */
  });
}

/**
 * The models the root route publishes.
 *
 * With nothing configured in the database this is every upstream's models under
 * their prefixed name — the list the root route always showed. Once the
 * database holds a model, the database is the catalog.
 */
function aggregateEntries(availabilities?: Map<string, PlatformAvailability>): AggregateEntry[] {
  return aggregateCatalog(platformGroups(availabilities), aggregateModels());
}

/** The published model a client asked for, if it is one of ours. */
export function findAggregate(
  id: string,
  availabilities?: Map<string, PlatformAvailability>,
): AggregateEntry | undefined {
  if (!id) return undefined;
  return aggregateEntries(availabilities).find((e) => e.id === id);
}

/**
 * The published model by id — the one the database says exists.
 *
 * 根路由先问这个：模型名写错的请求不该去读账号表与冷却表（那些表只有真的要
 * 判定「这个平台能不能接」时才要读）。没发布过的模型到这里就是 null。
 */
export function publishedModel(id: string): AggregateModel | null {
  if (!id) return null;
  return aggregateModels().find((m) => m.id === id) ?? null;
}

/**
 * The shape the caller wants: the query first, the headers second.
 *
 * The query wins over the headers: `?dialect=openai` / `?dialect=anthropic`.
 * An unknown value is a 400, not a silent fallback — the caller asked for
 * something we do not have, and reading the answer as if it were what they
 * asked for is worse than saying no.
 *
 * Without a query the headers decide. The Anthropic SDK always sends
 * `anthropic-version` (`anthropic-beta` when it wants a beta feature); the
 * OpenAI clients send `authorization: Bearer`. A caller with an `x-api-key` and
 * no `authorization` is an Anthropic caller that did not need a version header.
 * Everything else is OpenAI: that is what most clients are, and opencode-go's
 * own `recommended_api` is chat-completions.
 */
function dialectOf(ctx: Koa.Context): CatalogDialect | null {
  const asked = String(ctx.query.dialect ?? "").trim().toLowerCase();
  if (asked) {
    if (asked === "openai" || asked === "anthropic") return asked;
    return null;
  }
  const headers = ctx.headers ?? {};
  if (headers["anthropic-version"] || headers["anthropic-beta"]) return "anthropic";
  if (headers["x-api-key"] && !headers["authorization"]) return "anthropic";
  return "openai";
}

/**
 * `GET /v1/models`, with or without the platform in the path.
 *
 * The upstream's catalogue is the source of truth; it is fetched in the
 * background so this answer is never blocked by it.
 */
export function serveModels(ctx: Koa.Context): void {
  const dialect = dialectOf(ctx);
  if (!dialect) {
    const asked = String(ctx.query.dialect ?? "").trim();
    markTerminalError(ctx);
    ctx.status = 400;
    ctx.body = {
      error: {
        type: "invalid_request_error",
        message: `unknown dialect "${asked}"; /v1/models speaks openai and anthropic`,
      },
      hint: "用 ?dialect=openai 或 ?dialect=anthropic 指定形状；不带参数时看请求头。",
    };
    return;
  }
  refreshLiveCatalogs();
  // allPlatforms() 每次调用读一次 platform 表（开放平台在那张表里）。
  const availabilities = platformAvailabilities(allPlatforms());
  const groups = platformGroups(availabilities);
  const platform = String(ctx.params.platform ?? "");
  if (platform) {
    // The path names the platform; the models are the platform's, with the
    // real ids — the path already says where they live.
    ctx.body = groupCatalog(platform, groups, dialect);
    return;
  }
  // The root route publishes one list: the models the database says it
  // publishes. With nothing in the database there is no list to give.
  const entries = aggregateEntries(availabilities);
  if (!entries.length) {
    markTerminalError(ctx);
    ctx.status = 404;
    ctx.body = {
      error: { type: "invalid_request_error", message: "no published models" },
      hint: "根路由还没有发布任何模型。在面板里配置并保存后生效。",
    };
    return;
  }
  ctx.body = dialect === "openai" ? aggregateOpenAICatalog(entries) : aggregateAnthropicCatalog(entries);
}
