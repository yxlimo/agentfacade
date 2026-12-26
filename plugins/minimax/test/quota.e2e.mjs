// plugins/minimax/test/quota.e2e.mjs — quotaProbe / health / credential /
// startup surfaces against a 127.0.0.1 fake upstream.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const quotaFixture = loadFixture("quota.json");
const exhaustedFixture = loadFixture("quota_exhausted.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const TOKEN = "mm-access-token-not-real";
const REFRESH = "mm-refresh-token-not-real";

function sessionObject(overrides = {}) {
  return {
    accessToken: TOKEN,
    refreshToken: REFRESH,
    expiresAtMs: NOW + 3600 * 1000,
    region: "cn",
    generation: 1,
    loginAtMs: NOW,
    ...overrides,
  };
}

function quotaUpstream(fixture) {
  return startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    switch (path) {
      case "/minimax-cloud/api/v1/credit/details":
        return { status: 200, body: fixture.creditDetails };
      case "/account/query_balance":
        return { status: 200, body: fixture.balance };
      case "/backend/account/token_plan/remains_percent":
        return { status: 200, body: fixture.tokenPlan };
      case "/matrix/api/v1/user/get_user_extra_info":
        return { status: 200, body: fixture.workspaces };
      case "/backend/account/token_plan_credit":
        return { status: 200, body: fixture.creditFallback };
      default:
        return { status: 404, body: { error: "unexpected_path", path: req.url } };
    }
  });
}

test("quotaProbe: ok state returns balance + tokenPlan views and signed upstream requests", async () => {
  const upstream = await quotaUpstream(quotaFixture);
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", {}, {
          accountId: "mm-acct",
          platform: { platformId: "minimax" },
        });
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "MiniMax 额度已取到");
        assert.equal(probe.recoverAt, null);
        assert.equal(probe.views.length, 2);
        const balance = probe.views[0].balance;
        assert.equal(balance.available, 12.34);
        assert.equal(balance.total, 12.34);
        assert.equal(balance.used, 0);
        assert.equal(balance.unit, "CNY");
        assert.equal(balance.lots.length, 1);
        assert.equal(balance.lots[0].sourceLabel, "签到积分");
        assert.equal(balance.lots[0].remaining, 80);
        assert.equal(balance.lots[0].expiresAt, 1896048000000);
        assert.equal(balance.nextExpiryAt, 1896048000000);
        assert.equal(balance.expiring, 80);
        assert.equal(balance.note, "MiniMax 钱包余额 + 签到积分");
        const windows = probe.views[1].tokenPlan.windows;
        assert.equal(windows.length, 2);
        assert.equal(windows[0].label, "MiniMax-M3");
        assert.equal(windows[0].kind, "interval");
        assert.equal(windows[0].remainingPercent, 60);
        assert.equal(windows[0].resetsAt, 1893459600000);
        assert.equal(windows[1].kind, "weekly");
        assert.equal(windows[1].remainingPercent, 80);
        assert.equal(windows[1].resetsAt, 1893628800000);

        // Assert the exact upstream URL shapes and auth headers.
        const byPath = Object.fromEntries(
          upstream.requests.map((r) => [r.url.split("?")[0], r]),
        );
        for (const p of [
          "/minimax-cloud/api/v1/credit/details",
          "/account/query_balance",
          "/backend/account/token_plan/remains_percent",
          "/matrix/api/v1/user/get_user_extra_info",
          "/backend/account/token_plan_credit",
        ]) {
          assert.ok(byPath[p], `requested ${p}`);
          assert.equal(byPath[p].headers.authorization, `Bearer ${TOKEN}`);
        }
        const balanceReq = byPath["/account/query_balance"];
        assert.equal(balanceReq.method, "GET");
        assert.equal(balanceReq.headers["content-type"], "application/json");
        const detailsReq = byPath["/minimax-cloud/api/v1/credit/details"];
        assert.equal(detailsReq.headers["user-agent"], "MiniMaxCode");
        assert.ok(detailsReq.headers.yy, "signed attribution header yy present");
        assert.ok(detailsReq.headers["x-timestamp"], "signed attribution header x-timestamp present");
        assert.ok(detailsReq.headers["x-signature"], "signed attribution header x-signature present");
        assert.match(detailsReq.url, /device_platform=web/);
        assert.match(detailsReq.url, /browser_name=mcode/);
        const fallbackReq = byPath["/backend/account/token_plan_credit"];
        assert.equal(fallbackReq.headers["x-group-id"], "g1", "workspace group header forwarded");

        const health = await session.call("health", { accountId: "mm-acct" }, { accountId: "mm-acct" });
        assert.equal(health.balanceProbe.state, "ok");
        assert.equal(health.tokenPlanProbe.state, "ok");
        assert.equal(health.balance.available, 12.34);
        assert.equal(health.tokenPlan.windows.length, 1);
        assert.equal(health.credits.length, 1);
        assert.equal(health.points.amount, 80);
        assert.equal(health.creditFallbackEnabled.enabled, true);

        // credential surface reads the same session without leaking tokens
        const tested = await session.call("credential.test", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(tested.ok, true);
        assert.equal(tested.message, "可用，第 1 代，剩余 60 分钟");
        const refreshed = await session.call("credential.refresh", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(refreshed.ok, true);
        assert.equal(refreshed.generation, 1);
        assert.match(refreshed.message, /会话由服务定时刷新/);

        const described = await session.call("startup.describe", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(described, "generation 1, expires in 60 min");
        const ensured = await session.call("startup.ensure", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(ensured, "present");

        await assertLogsClean(session, [TOKEN, REFRESH]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: exhausted plan becomes no_quota; health keeps probe shapes", async () => {
  const upstream = await quotaUpstream(exhaustedFixture);
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(probe.state, "no_quota");
        assert.match(probe.message, /套餐额度已用尽/);
        assert.equal(probe.views.length, 1);
        assert.equal(probe.views[0].balance.available, 0);
        assert.equal(probe.views[0].tokenPlan.windows[0].remainingPercent, 0);

        const health = await session.call("health", { accountId: "mm-acct" }, { accountId: "mm-acct" });
        assert.equal(health.balance.available, 0);
        assert.equal(health.creditFallbackEnabled.enabled, false);
        assert.deepEqual(health.credits, []);
        assert.equal(health.points.amount, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe without a session answers missing (not unknown, no upstream call)", async () => {
  const upstream = await quotaUpstream(quotaFixture);
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "mm-none" }, {
          accountId: "mm-none",
        });
        assert.equal(probe.state, "missing");
        assert.match(probe.message, /还没有登录 MiniMax/);
        assert.equal(upstream.requests.length, 0);
        const health = await session.call("health", { accountId: "mm-none" }, { accountId: "mm-none" });
        assert.equal(health.balance, null);
        assert.equal(health.tokenPlan, null);
        assert.equal(health.credits, null);
        assert.equal(health.balanceProbe.state, "missing");
        assert.equal(health.tokenPlanProbe.state, "missing");
        assert.equal(health.points.amount, null);
        assert.equal(health.creditFallbackEnabled.enabled, null);

        await assert.rejects(
          session.call("credential.test", { accountId: "mm-none" }, { accountId: "mm-none" }),
          /还没有登录/,
        );
        const refresh = await session.call("credential.refresh", { accountId: "mm-none" }, {
          accountId: "mm-none",
        });
        assert.equal(refresh.ok, false);
        assert.equal(refresh.generation, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe maps a 401 to unauthorized and an expired session to refresh ok:false", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/account/query_balance") {
      return { status: 401, body: { base_resp: { status_code: 1004 } } };
    }
    return { status: 200, body: { details: [], base_resp: { status_code: 0 } } };
  });
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(probe.state, "unauthorized");
        assert.match(probe.message, /上游拒绝了这把令牌（HTTP 401）/);

        await session.clockSet(NOW + 2 * 3600 * 1000);
        const refresh = await session.call("credential.refresh", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(refresh.ok, false);
        assert.equal(refresh.generation, 1);
        assert.match(refresh.message, /这份会话已失效/);
      },
    );
  } finally {
    await upstream.close();
  }
});
