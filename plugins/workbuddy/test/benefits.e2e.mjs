import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, PLATFORMS, logsText, otherPlatform, platformConfig, platformCtx, startFakeUpstream, tokenWithClaims, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-benefits-acct";
const LOGIN_ACCESS_TOKEN = tokenWithClaims({ sub: "u-wb-login", exp: Math.floor((NOW + 7200_000) / 1000) });

const REMOTE_CONFIG = {
  data: {
    agents: [
      { name: "a", models: ["glm-5.3", "new-model", "codewise-x", "glm-5.1"] },
      { name: "b", models: ["glm-5.3", "new-model", "other-model"] },
    ],
    models: [
      { id: "new-model", name: "New Model", credits: "x0.42 credits", maxInputTokens: 123456, maxOutputTokens: 7777 },
      { id: "glm-5.3", name: "GLM-5.3 Remote", credits: "x0.69 credits" },
    ],
  },
};

function seedSession(P, overrides = {}) {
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
    ...overrides,
  };
}

function handler(P) {
  return startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/v2/billing/meter/checkin-activity-status") {
      return { status: 200, body: { data: { today_checked_in: false } } };
    }
    if (req.method === "POST" && req.url === "/v2/billing/meter/daily-checkin") {
      return { status: 200, body: { data: { credit: 2 } } };
    }
    if (req.method === "GET" && req.url === "/v2/activity/growth/buddy/travel/status") {
      return { status: 200, body: { data: { state: "idle", daily_limit_reached: true } } };
    }
    if (req.method === "GET" && req.url === "/v2/activity/growth/tasks") {
      return { status: 200, body: { data: { tasks: [] } } };
    }
    if (req.method === "GET" && req.url === "/v2/activity/growth/streak") {
      return { status: 200, body: { data: { makeup_cards: { balance: 0 }, streak: { days: 3 } } } };
    }
    if (req.method === "GET" && req.url === "/v2/activity/growth/redeem/summary") {
      return { status: 200, body: { data: {} } };
    }
    if (req.method === "GET" && req.url === "/v2/activity/growth/lottery/chances") {
      return { status: 200, body: { data: { balance: 0 } } };
    }
    if (req.method === "GET" && req.url === "/v3/config") {
      return { status: 200, body: REMOTE_CONFIG };
    }
    if (req.method === "POST" && req.url === "/v2/plugin/auth/state?platform=workbuddy") {
      return {
        status: 200,
        body: { code: 0, data: { state: "wb-state-1", authUrl: "https://login.example.test/wb" } },
      };
    }
    if (req.method === "GET" && req.url.startsWith("/v2/plugin/auth/token?")) {
      return {
        status: 200,
        body: {
          code: 0,
          data: { accessToken: LOGIN_ACCESS_TOKEN, refreshToken: P.loginRefreshToken, expiresAt: NOW + 7200_000 },
        },
      };
    }
    if (req.method === "GET" && req.url.startsWith("/v2/plugin/login/account?")) {
      return { status: 200, body: { code: 0, data: { nickname: "WB Tester" } } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
}

for (const P of PLATFORMS) {
  test(`benefits [kind=${P.kind}]: check-in and growth report credits`, async () => {
    const upstream = await handler(P);
    try {
      await withPlugin(
        {
          nowMs: NOW,
          store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const out = await session.call("benefits", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          assert.equal(out.upstream, ACCOUNT);
          assert.equal(out.ok, true);
          assert.equal(out.credits, 2);
          assert.equal(out.signedIn, true);
          assert.deepEqual(out.report, ["签到成功 +2 积分", "Buddy 状态：idle", "连签 3 天"]);
          assert.equal(out.at, new Date(NOW).toISOString());
          const paths = upstream.requests.map((r) => `${r.method} ${r.url}`);
          assert.ok(paths.includes("POST /v2/billing/meter/checkin-activity-status"));
          assert.ok(paths.includes("POST /v2/billing/meter/daily-checkin"));
          const logs = logsText(await session.logs());
          assert.ok(!logs.includes(P.accessToken));
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`benefits [kind=${P.kind}]: missing session reports failure without upstream calls`, async () => {
    const upstream = await handler(P);
    try {
      await withPlugin({ nowMs: NOW, config: platformConfig(P, upstream.url) }, async (session) => {
        const out = await session.call("benefits", platformCtx(P, "nobody"), { accountId: "nobody" });
        assert.equal(out.upstream, "nobody");
        assert.equal(out.ok, false);
        assert.equal(out.credits, 0);
        assert.deepEqual(out.report, ["未找到 WorkBuddy 登录态"]);
        assert.equal(out.at, new Date(NOW).toISOString());
        assert.equal(upstream.requests.length, 0);
      });
    } finally {
      await upstream.close();
    }
  });

  test(`startup.ensure [kind=${P.kind}]: browser login loop saves the session`, async () => {
    const upstream = await handler(P);
    try {
      await withPlugin(
        {
          nowMs: NOW,
          config: {
            ...platformConfig(P, upstream.url),
            WORKBUDDY_LOGIN_POLL_MS: "5",
          },
        },
        async (session) => {
          const result = await session.call("startup.ensure", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          assert.equal(result, "logged-in");
          const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
          assert.equal(stored.accessToken, LOGIN_ACCESS_TOKEN);
          assert.equal(stored.refreshToken, P.loginRefreshToken);
          assert.equal(stored.uid, "u-wb-login");
          assert.equal(stored.nickname, "WB Tester");
          assert.equal(stored.region, P.slot);
          const logs = logsText(await session.logs());
          assert.ok(logs.includes("open in a browser: https://login.example.test/wb"));
          assert.ok(logs.includes(`saved to the store (session:provider:${ACCOUNT})`));
          assert.ok(!logs.includes(LOGIN_ACCESS_TOKEN));
          assert.ok(!logs.includes(P.loginRefreshToken));
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`startup.afterLogin [kind=${P.kind}]: refreshes the catalog then runs benefits`, async () => {
    const other = otherPlatform(P);
    const upstream = await handler(P);
    try {
      await withPlugin(
        {
          nowMs: NOW,
          store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const out = await session.call("startup.afterLogin", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          if (P.slot === "cn") {
            assert.equal(out.catalogModels, 17);
          } else {
            assert.equal(out.catalogModels, 2);
          }
          assert.equal(out.benefits.ok, true);
          assert.equal(out.benefits.credits, 2);
          const models = await session.call("models", { ...platformCtx(P, ACCOUNT), region: other.slot });
          if (P.slot === "cn") {
            assert.equal(models.length, 17);
            assert.ok(models.some((m) => m.id === "new-model"), "fetched out-of-table model is published at the tail");
          } else {
            assert.deepEqual(
              models.map((m) => m.id),
              ["glm-5.3", "new-model"],
            );
          }
        },
      );
    } finally {
      await upstream.close();
    }
  });
}
