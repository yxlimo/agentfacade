// lib/router/bootstrap.ts — what runs at startup, after the server is listening.
//
// The order matters: the credentials come first (an account with no session logs
// in here, in the background), then the catalogues that need one. The periodic
// timer starts once, not once per account — a token is one-shot, and a second
// refresh of the same session looks like a replay to the platform
// (lib/runtime/periodic.ts).

import { log } from "../core/log.ts";
import { configNumber } from "../system/config.ts";
import { AuthError } from "../account/credential.ts";
import { startPeriodic } from "../runtime/periodic.ts";
import { providersNeedingLogin } from "../account/login.ts";
import { platformModulesWith } from "../upstream/platform-module.ts";
import { listOpenPlatforms } from "../platform/open-platforms.ts";
import {
  openPlatformCatalogRefreshable,
  openPlatformCatalogStale,
  openPlatformHasKey,
  refreshOpenPlatformCatalog,
} from "../upstream/open-platform-catalog.ts";
import { pruneUsage } from "../store/usage.ts";
import { refreshWorkBuddyCatalog } from "./catalog-routes.ts";

/**
 * Start the login of every platform that declares one.
 *
 * An account with no session logs in here, in the background: the URL goes to the
 * log and the operator approves it, while the service keeps serving. An account
 * that is off is never looked at. What a login means, and what to print once it is
 * in place, is the platform's own (`describe`); what follows a fresh session
 * (a catalogue that needs the token, a check-in) the composition root plugs in.
 */
function ensureSessions(): void {
  for (const module of platformModulesWith("ensureSession")) {
    const session = module.ensureSession;
    if (!session) continue;
    for (const provider of providersNeedingLogin(module.kind?.kind ?? module.id)) {
      void session
        .ensure(provider)
        .then(async (outcome) => {
          const detail = await session.describe(provider);
          const state = outcome === "logged-in" ? "logged in" : "session ok";
          log.info(`  [AUTH] ${provider}: ${state}${detail ? `, ${detail}` : ""}`);
          await session.afterLogin?.();
        })
        .catch((e) => {
          const err = e as AuthError;
          log.warn(`  [AUTH] ${provider}: ${err.message}`);
          if (err.hint) log.warn(`         ${err.hint}`);
        });
    }
  }
}

/** The background work of a start: the logins, the catalogues, the timers. */
export function startUpstreams(): void {
  // The server owns the credentials: an enabled account with no session runs its
  // platform's login here, in the background. Which platforms those are, and what
  // a login means, is declared on the modules — see ensureSessions below.
  ensureSessions();

  // One timer for everything periodic: the tokens are refreshed, the
  // check-ins are taken and the state is read, one after another (see
  // lib/runtime/periodic.ts). The client does the same in the background, so
  // nobody has to ask for a new token and a request never waits for one.
  //
  // It starts once, not once per account: two timers would ask the platform
  // the same thing twice, and a token is one-shot (a second refresh of the
  // same session looks like a replay, and the platform revokes the session).
  startPeriodic();


  // WorkBuddy 的目录：库里那份先顶着，后台按 TTL 再抓一次（全新库里没有，
  // 抓到的第一份就写进库，写死的那张引导表也就退场了）。
  void refreshWorkBuddyCatalog();

  // 开放平台的目录：表里那些平台的模型清单要问上游要。人写死的不动（那是
  // 明确的意思），刚拉过的也不必再问 —— 启动时拉一次，新加的平台不用等谁来
  // 问 /v1/models 才有目录可用。
  for (const row of listOpenPlatforms()) {
    // 模板优先：表里这一行跟代码里的模板重名时不生效（拉回来的目录写回去也
    // 会被拒），别白拉一次。人写死的目录也不动（那是明确的意思）。
    if (!openPlatformCatalogRefreshable(row)) continue;
    if (!openPlatformCatalogStale(row)) continue;
    // 没有 key 是正常状态（平台刚建、还没填 key）：不问上游，也不说话。
    if (!openPlatformHasKey(row.id)) continue;
    // 双保险：refreshOpenPlatformCatalog 自己不 reject（库开不了、SQLITE_BUSY
    // 都归一成 { ok: false }），这里再兜一层 —— 后台的 promise 没人接，reject
    // 出去就是一次未处理的 rejection（Node 当它致命，网关就退了）。
    void refreshOpenPlatformCatalog(row.id)
      .then((outcome) => {
        if (outcome.ok) log.info(`  [OPEN-PLATFORM] ${row.id} 模型目录：${outcome.message}`);
        // 拉不到的那一行告警由目录自己写（lib/upstream/open-platform-catalog.ts）：同一
        // 次失败只留一行，两处都写就是刷屏。
      })
      .catch((e) => log.warn(`  [OPEN-PLATFORM] ${row.id} 的模型目录没拉到：${(e as Error).message}`));
  }


  // The daily benefits of the China accounts — the check-in, the growth centre
  // and the campaigns — run on the periodic timer (lib/runtime/periodic.ts).

  // The usage log grows one row per request, so the old rows go. The startup
  // run does the first pass; this one catches the records that age out while
  // the service runs, and picks up a retention the operator changed.
  setInterval(
    () => {
      const days = configNumber("USAGE_RETENTION_DAYS", 30);
      const dropped = pruneUsage(days);
      if (dropped > 0) log.info(`  [USAGE] 丢掉了 ${dropped} 条超过 ${days} 天的用量记录`);
    },
    60 * 60 * 1000,
  ).unref?.();
}
