// lib/router/handle/context.ts — what the adapters and the routes need to know

import { configFlag, configNumber } from "../../system/config.ts";
import { workbuddyCatalog } from "../../workbuddy/catalog.ts";
import { maxTotals, usageTotals } from "../../store/usage.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
import { forwardOf } from "../../upstream/plugin-registries.ts";
import { sessionHeaderNames } from "../../system/session-id.ts";
import type { UpstreamContext } from "../upstreams/index.ts";
import type { PlatformAvailability, PlatformState } from "../../route/availability.ts";
import type { RoutingContext } from "../../route/routes.ts";
// 上游排队时等多久（毫秒）：上游自己说了秒数就用它的，没说就用这个。等几次不是
// 设置 —— 排队只等一次，实测等完它给的秒数再打还是排队。
const LEGACY_RETRY_MS = configNumber("QODER_LEGACY_RETRY_MS", 10000);
const LOG_ROUTE = configFlag("QODER_LOG_ROUTE", false);
/**
 * One upstream's catalogue, with the real model ids, is in lib/workbuddy/catalog.ts —
 * the health endpoint and the router must read the same one.
 */

/** What the adapters need to know about the router they run in. */
function upstreamContext(
  platform?: string,
  availabilities?: Map<string, PlatformAvailability>,
): UpstreamContext {
  const uctx: UpstreamContext = {
    logRoute: LOG_ROUTE,
    // 开放 API 平台原样转发，所以客户端发来的头跟着走（网关自己的几个摘掉）；
    // 模拟客户端的那些自己重建请求，这些头不会出网关。
    forwardedHeaders: {},
    // 组合根按平台装配这些钩子，通用层只认 profile，不认识任何具体厂商。
    // 目录是分区域的，所以查表要先知道这条路由落在哪个平台。
    profile: {
      queuedRetryMs: LEGACY_RETRY_MS,
      catalogModel: (model: string) => workbuddyCatalog(platform).find((m) => m.id === model) ?? null,
      catalogMaxOutput: (model: string) => workbuddyCatalog(platform).find((m) => m.id === model)?.maxOutput ?? 64000,
    },
  };
  // 这一轮算好的可用性带下去：派发要的是同一份答案，别再读一遍那几张表。
  if (platform) uctx.availability = availabilities?.get(platform);
  // Keep the usage the upstream reported, so the caller can write it down once
  // the call is over. The upstream may report it in pieces — the Anthropic
  // stream puts the input in message_start and the output in message_delta —
  // so each piece is counted on its own and the largest wins.
  uctx.onUsage = (u) => {
    uctx.lastUsage = maxTotals(uctx.lastUsage ?? null, usageTotals(u));
  };
  // 结束原因与片段结构只用于诊断空答复；这段里没有正文，日志也不会记正文。
  uctx.onFinish = (finish) => {
    uctx.lastFinish = finish;
  };
  return uctx;
}
/**
 * What the router is serving, and what it knows about.
 *
 * One entry per platform, not per account: the path names the platform, and
 * which of its accounts pays is the platform policy's business at call time.
 */
function routingContext(availabilities: Map<string, PlatformAvailability>): RoutingContext {
  const platforms = new Map<
    string,
    { kind: string; enabled: boolean; accounts: number; ids: Set<string>; untilMs: number | null; state: PlatformState; forward: boolean }
  >();
  for (const [id, availability] of availabilities) {
    // kind 没登记的平台进不了路由：没有 kind 就没有「怎么跟它说话」。
    if (!kindOf(availability.kind)) continue;
    platforms.set(id, {
      kind: availability.kind,
      // 开着**而且**有可用凭据的账号才算数：账号建了但没填 key、没登录的，
      // 进不了路由 —— 那是面板上要填的事，不是等一会儿就会好的事。
      enabled: availability.serving.length > 0,
      accounts: availability.accounts,
      // 模型目录恒为平台全量：额度用尽或者账号在冷却，说的是「这个平台现在接不了
      // 这个请求」，不是「这个平台没有这个模型」。前者答 503 并说什么时候恢复，
      // 后者答 400。把模型从目录里摘掉，客户端看到的是一个不存在的模型名 ——
      // 它会去改配置，而真正该做的是等一会儿再试
      ids: new Set(availability.ids),
      untilMs: availability.untilMs,
      state: availability.state,
      // 没有登记转发的平台在这里被标出来（routes.ts 会拒绝它）：开了目录、
      // 有账号，请求却发不出去 —— 这是网关侧的缺口，不是「没有可用账号」。
      forward: forwardOf(availability.kind) !== undefined,
    });
  }
  return { platforms };
}
/**
 * balance 模型没有会话标识时给客户端的话：它得知道缺什么、能配上什么。
 */
function sessionRequiredHint(): string {
  return [
    "这个模型配置了按会话负载均衡（balance）：同一个会话的请求会固定打到同一个上游，",
    "但这次请求里找不到会话标识。",
    "",
    "请求头按顺序找过这些（命中即用）：",
    ...sessionHeaderNames().map((name) => `  - ${name}`),
    "都没有时再看请求体里的 prompt_cache_key 与 metadata.user_id。",
    "",
    "如果客户端用别的头名带会话标识，可以在面板（或 config）里把 SESSION_HEADER",
    "设成那个头名（可逗号分隔多个）；它是追加在最后，不会抢上面任何内置头。",
  ].join("\n");
}
export { upstreamContext, routingContext, sessionRequiredHint };
