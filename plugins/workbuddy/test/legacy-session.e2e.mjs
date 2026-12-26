import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOW,
  PLATFORMS,
  header,
  platformConfig,
  platformCtx,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

// 会话只从 session:provider:<accountId> 读；旧行 session:workbuddy:<region>
// 即使带着可用 token，也不得被接管、复制或当成登录态。
const ACCOUNT = "workbuddy-cn";
const LEGACY_ACCESS = "wb-legacy-access-sample-1";
const LEGACY_REFRESH = "wb-legacy-refresh-sample-1";

function legacySession(P) {
  return {
    accessToken: LEGACY_ACCESS,
    refreshToken: LEGACY_REFRESH,
    uid: "u-wb-legacy",
    nickname: "Legacy Tester",
    domain: P.domain,
    region: P.slot,
    kind: P.kind,
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
  };
}

function seedSession(P) {
  return {
    accessToken: P.accessToken,
    refreshToken: P.refreshToken,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: P.domain,
    region: P.slot,
    kind: P.kind,
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
  };
}

for (const P of PLATFORMS) {
  test(`session key [kind=${P.kind}]: legacy session:workbuddy:<region> tokens are never adopted`, async () => {
    const upstream = await startFakeUpstream(async () => ({ status: 200, body: { data: {} } }));
    try {
      const legacyCn = legacySession(PLATFORMS[0]);
      const legacyGlobal = legacySession(PLATFORMS[1]);
      await withPlugin(
        {
          nowMs: NOW,
          store: {
            account: { [ACCOUNT]: {
              "session:workbuddy:cn": legacyCn,
              "session:workbuddy:global": legacyGlobal,
            } },
          },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const ctx = platformCtx(P, ACCOUNT);

          assert.deepEqual(await session.call("health", ctx, { accountId: ACCOUNT }), {
            credits: null,
            resources: { state: "missing", at: NOW },
          });
          assert.deepEqual(await session.call("quotaProbe", ctx, { accountId: ACCOUNT }), {
            state: "missing",
            views: [],
            recoverAt: null,
            message: "还没有登录 WorkBuddy，无法查询额度",
          });
          assert.deepEqual(await session.call("credential.test", ctx, { accountId: ACCOUNT }), {
            ok: false,
            message: "无法读取签到状态",
          });
          assert.deepEqual(await session.call("credential.refresh", ctx, { accountId: ACCOUNT }), {
            ok: false,
            message: "未登录，请在面板上登录一次",
            generation: 0,
          });
          assert.deepEqual(await session.call("benefits", ctx, { accountId: ACCOUNT }), {
            upstream: ACCOUNT,
            ok: false,
            credits: 0,
            report: ["未找到 WorkBuddy 登录态"],
            at: new Date(NOW).toISOString(),
          });
          await assert.rejects(
            () => session.call("refreshSession", ctx, { accountId: ACCOUNT }),
            /还没有登录 WorkBuddy/,
          );
          await assert.rejects(
            () =>
              session.callMulti(
                "handle",
                [
                  {
                    ...ctx,
                    platform: { kind: P.kind, platformId: P.platformId, baseUrl: P.defaultBaseUrl },
                    account: { accountId: ACCOUNT, id: ACCOUNT },
                  },
                  {
                    modelId: P.chatModel,
                    dialect: "openai",
                    body: { model: P.chatModel, stream: false, messages: [{ role: "user", content: "hi" }] },
                  },
                ],
                { accountId: ACCOUNT },
              ),
            /还没有登录 WorkBuddy/,
          );

          // 没有拿旧 token 打过上游，也没有把旧行复制进新行。
          assert.equal(upstream.requests.length, 0);
          assert.equal(await session.storeSecretsGet(`session:provider:${ACCOUNT}`), null);
          assert.deepEqual(await session.storeAccountGet("session:workbuddy:cn", ACCOUNT), legacyCn);
          assert.deepEqual(await session.storeAccountGet("session:workbuddy:global", ACCOUNT), legacyGlobal);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`session key [kind=${P.kind}]: session:provider:<accountId> is the sole login state`, async () => {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "POST" && req.url === "/v2/billing/meter/checkin-activity-status") {
        return { status: 200, body: { data: { today_checked_in: true } } };
      }
      if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-summary") {
        return { status: 200, body: { data: { TotalCredits: 12, CreditGroups: [], Packages: [] } } };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        {
          nowMs: NOW,
          store: {
            secrets: {
              [`session:provider:${ACCOUNT}`]: seedSession(P),
            },
            account: {
              [ACCOUNT]: {
                "session:workbuddy:cn": legacySession(PLATFORMS[0]),
                "session:workbuddy:global": legacySession(PLATFORMS[1]),
              },
            },
          },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const ctx = platformCtx(P, ACCOUNT);
          const probe = await session.call("quotaProbe", ctx, { accountId: ACCOUNT });
          assert.equal(probe.state, "ok");
          assert.equal(probe.views[0].balance.available, 12);
          assert.deepEqual(await session.call("credential.refresh", ctx, { accountId: ACCOUNT }), {
            ok: true,
            message: "会话由服务定时刷新（第 1 代）",
            generation: 1,
          });
          assert.ok(upstream.requests.length >= 1, "upstream must be called with the provider session");
          for (const req of upstream.requests) {
            assert.equal(header(req, "authorization"), `Bearer ${P.accessToken}`);
          }
        },
      );
    } finally {
      await upstream.close();
    }
  });
}
