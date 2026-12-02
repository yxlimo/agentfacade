// test/router/routes.ts — 平台前缀那条路答什么。
//
//   node --experimental-strip-types test/router/routes.ts
//
// 离线：一个请求都不发出去（这里只走到「答什么」这一步，连假上游都不起）。
//
// 覆盖：
//   一、凭据过期了：平台前缀那条路答 400，文案说「过期」（要人刷新或重新登录）。
//   二、平台整体接不了时（凭据读不出来）：答 503，而且**不带** Retry-After ——
//      等一会儿不会让凭据自己读出来，说「一分钟后再试」是骗人。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, section, finish } from "../shared/harness.ts";

import type { PlatformAvailability } from "../../lib/router/availability.ts";
import type { RoutingContext } from "../../lib/router/routes.ts";
import type { AuthError } from "../../lib/account/credential.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "routes-credential-fault-"));
// 数据目录要在导入库模块之前定下来：store 是进程里的单例。
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { setSecret } = await import("../../lib/store/index.ts");
const { platformAvailability } = await import("../../lib/router/availability.ts");
const { routeInGroup, platformWithoutAccount } = await import("../../lib/router/routes.ts");

/** 跑一次，拿到它抛出来的错（没有抛就是 null）。 */
function caught(run: () => unknown): AuthError | null {
  try {
    run();
  } catch (e) {
    return e as AuthError;
  }
  return null;
}

/** 这个错误带不带 Retry-After（没有就是「不知道什么时候能好」）。 */
function retryAfterOf(error: unknown): number | undefined {
  return (error as { retryAfterUntilMs?: number } | null)?.retryAfterUntilMs;
}

/** Qoder 的会话：形状与真的那份一致（推理凭据就是登录会话本身）。 */
function qoderSession(expiresAtMs: number): Record<string, unknown> {
  const now = Date.now();
  return {
    schemaVersion: 1,
    region: "global",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: "dt-test-token",
    refreshToken: "drt-test-token",
    userId: "test-user",
    expiresAtMs,
    refreshExpiresAtMs: expiresAtMs,
    machineId: "test-machine",
    machineToken: "test-machine-token",
    machineType: "test",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

/** 路由看到的那个平台：与 handle.ts 的 routingContext 同一个形状。 */
function routingContextOf(availability: PlatformAvailability): RoutingContext {
  return {
    platforms: new Map([
      [
        availability.platform,
        {
          kind: availability.kind,
          // 开着**而且**有可用凭据的账号才算数（handle.ts 的 routingContext）。
          enabled: availability.serving.length > 0,
          accounts: availability.accounts,
          ids: new Set(availability.ids),
          untilMs: availability.untilMs,
          state: availability.state,
        },
      ],
    ]),
  };
}

/* ------------------------------------------------------------------ *
 * 一、凭据过期：平台前缀那条路答 400
 * ------------------------------------------------------------------ */

section("凭据过期了");

// No platform row is seeded at startup; create the one this account needs.
ensureSimulatedPlatform("qoder");
const made = addAccount({ platform: "qoder", alias: "凭据过期的" });
if (!made.ok || !made.id) throw new Error(`加不了 Qoder 的账号：${made.message}`);
const accountId = String(made.id);
// 到期时间放在过去：定时器还没刷到这一轮。
setSecret(`session:provider:${accountId}`, "session", qoderSession(Date.now() - 60_000));

const expired = platformAvailability("qoder");
check("会话过期 → 判定是 credential_expired", expired.state === "credential_expired", expired.state);
check("会话过期 → 没有恢复时刻（等的是人，不是钟）", expired.untilMs === null, String(expired.untilMs));
check("会话过期 → 那个账号接不了", expired.usable.length === 0, String(expired.usable.length));

const expiredAnswer = caught(() => routeInGroup("qoder", expired.ids[0] ?? "glm-5.3", routingContextOf(expired)));
check("凭据过期 → 平台前缀那条路答 400", expiredAnswer?.status === 400, String(expiredAnswer?.status));
check(
  "凭据过期 → 说的是凭据过期了",
  String(expiredAnswer?.message ?? "").includes("has an expired credential"),
  String(expiredAnswer?.message),
);
check("凭据过期 → 文案说「过期」", String(expiredAnswer?.hint ?? "").includes("过期"), String(expiredAnswer?.hint));
check("凭据过期 → 文案说该怎么办", String(expiredAnswer?.hint ?? "").includes("重新登录"), String(expiredAnswer?.hint));
check("凭据过期 → 没有 Retry-After", retryAfterOf(expiredAnswer) === undefined, String(retryAfterOf(expiredAnswer)));

/* ------------------------------------------------------------------ *
 * 二、平台整体接不了时：答 503，不带 Retry-After
 * ------------------------------------------------------------------ */

section("凭据读不出来");

// 平台前缀那条路走的是派发（凭据读不出来时那个账号仍算「名下有账号」），
// 这一档的答复在派发那边答。平台整体接不了时（没有可用的账号了）才用这一档。
const platformAnswer = platformWithoutAccount("qoder", "credential_unknown");
check("凭据读不出来 → 平台接不了时答 503", platformAnswer.status === 503, String(platformAnswer.status));
check(
  "凭据读不出来 → 说的是凭据读不出来",
  String(platformAnswer.message).includes("has an unreadable credential"),
  platformAnswer.message,
);
check("凭据读不出来 → 文案说「读不出来」", platformAnswer.hint.includes("读不出来"), platformAnswer.hint);
check("凭据读不出来 → 没有 Retry-After", retryAfterOf(platformAnswer) === undefined, String(retryAfterOf(platformAnswer)));

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
