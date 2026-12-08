// lib/router/handle/entry.ts — the request entry point

import Koa from "koa";
import type { Json } from "../../core/json.ts";
import { allPlatforms } from "../../platform/platforms.ts";
import { sendError } from "../../upstream/forward/index.ts";
import { platformAvailabilities } from "../../route/availability.ts";
import { findAggregate, publishedModel } from "../catalog-routes.ts";
import {
  routeInGroup,
  publishedModelUnavailable,
  unreachableUpstreams,
  emptyCatalogTargets,
  catalogueNotReady,
  type Route,
} from "../../route/routes.ts";
import { unknownModel } from "./limits.ts";
import { handleAggregate } from "./aggregate.ts";
import { routingContext, upstreamContext } from "./context.ts";
import { callUpstream } from "./call.ts";
import type { Dialect } from "./shared.ts";
export async function handle(
  ctx: Koa.Context,
  dialect: Dialect,
  platform?: string,
): Promise<void> {
  const body = (ctx.request.body ?? {}) as Json;

  // The root route serves the published models and nothing else: the database
  // decides which models exist and which upstream serves them.
  if (!platform) {
    const wanted = String(body.model ?? "").trim();
    // 先查发布项：模型名写错的请求不该去读账号表、冷却表 —— 那些表只有真的要
    // 判定「这个平台现在能不能接」时才要读。
    const published = publishedModel(wanted);
    if (!published || !published.enabled) {
      unknownModel(ctx, wanted);
      return;
    }
    // 需要判定：可用性算一次，下面都用它。
    //
    // 不做缓存：面板改了账号、凭据或者冷却之后，路由必须立刻按新值走 ——
    // 缓存会让路由按旧值走，而面板说已经改好了。
    const availabilities = platformAvailabilities(allPlatforms());
    const entry = findAggregate(wanted, availabilities);
    if (!entry) {
      // 目标平台接得了，但它的目录是空的：目录还没拿到（账号刚加、目录还没
      // 同步）。这不是「没有这个模型」—— 平台前缀那条路对同样情况答 503，根
      // 路由也得一样：两处答的不一样，客户端就会去改模型名，而模型名是对的。
      const emptyCatalog = emptyCatalogTargets(published.targets, availabilities);
      if (emptyCatalog.length) {
        sendError(ctx, catalogueNotReady(emptyCatalog));
        return;
      }
      // 发布着，却没有能接的目标：说清是哪个上游、什么状态、该做什么。
      // 答「没有这个模型」会让客户端去改模型名，而模型确实发布过。
      const unreachable = unreachableUpstreams(published.targets, availabilities);
      if (unreachable.length) {
        sendError(ctx, publishedModelUnavailable(published.id, unreachable));
        return;
      }
      unknownModel(ctx, wanted);
      return;
    }
    await handleAggregate(ctx, entry, body, dialect, availabilities);
    return;
  }

  // 平台前缀那条路：路由要知道这个平台现在接不接得住，所以可用性要算。
  const availabilities = platformAvailabilities(allPlatforms());
  let route: Route;
  try {
    const rctx = routingContext(availabilities);
    route = routeInGroup(platform, String(body.model ?? "").trim(), rctx);
  } catch (e) {
    sendError(ctx, e);
    return;
  }

  const stream = body.stream === true;
  try {
    await callUpstream(
      upstreamContext(route.platform, availabilities),
      body,
      route,
      dialect,
      stream,
      ctx,
    );
  } catch (e) {
    sendError(ctx, e);
  }
}
