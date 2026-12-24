import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, logsText, parseJsonBody, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-acct";
const ACCESS_TOKEN = "wb-global-access-sample-1";
const REFRESH_TOKEN = "wb-global-refresh-sample-1";
const DOMAIN = "www.workbuddy.ai";
const EXP_MS = Date.parse("2030-01-01T00:00:00+08:00");

function seedSession(overrides = {}) {
  return {
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: DOMAIN,
    region: "global",
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
    ...overrides,
  };
}

function okHandler() {
  return startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/v2/billing/meter/checkin-activity-status") {
      return {
        status: 200,
        body: { data: { daily_credit: 1, today_credit: 0, total_credits: 5, streak_days: 2, today_checked_in: true } },
      };
    }
    if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-summary") {
      return {
        status: 200,
        body: {
          data: {
            TotalCredits: 150,
            SubscriptionPackageName: "专业版",
            IsPaidUser: true,
            CreditGroups: [
              { Kind: "plan", Name: "套餐", CycleTotalCapacity: 200, CycleRemainCapacity: 120, CycleUsedCapacity: 80, TotalCount: 1 },
            ],
            Packages: [{ PackageCode: "p1" }],
          },
        },
      };
    }
    if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-free-packages") {
      return {
        status: 200,
        body: {
          data: {
            Accounts: [
              {
                ResourceId: "r1",
                PackageName: "加油包",
                CycleCapacityRemain: 30,
                CycleCapacitySize: 50,
                ExpiredTime: "2030-01-01 00:00:00",
                CycleEndTime: "2030-01-01 00:00:00",
                Status: 0,
              },
            ],
          },
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
}

test("health/quotaProbe/credential: credits, resources and quota views", async () => {
  const upstream = await okHandler();
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const health = await session.call("health", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(health.credits, { daily: 1, today: 0, total: 5, streakDays: 2, checkedIn: true });
        assert.equal(health.resources.state, "ok");
        assert.equal(health.resources.at, NOW);
        assert.deepEqual(health.resources.value, {
          total: 150,
          plan: "专业版",
          paid: true,
          groups: [{ kind: "plan", name: "套餐", total: 200, remaining: 120, used: 80, packages: 1 }],
          lots: [
            {
              id: "r1",
              name: "加油包",
              remaining: 30,
              size: 50,
              expiresAt: EXP_MS,
              cycleEndsAt: EXP_MS,
              active: true,
            },
          ],
        });

        assert.equal(upstream.requests.length, 3);
        const checkinReq = upstream.requests[0];
        assert.equal(checkinReq.method, "POST");
        assert.equal(checkinReq.url, "/v2/billing/meter/checkin-activity-status");
        assert.equal(header(checkinReq, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.equal(header(checkinReq, "x-user-id"), "u-wb");
        assert.equal(header(checkinReq, "x-domain"), DOMAIN);
        assert.match(
          header(checkinReq, "x-device-id"),
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.equal(header(checkinReq, "user-agent"), "WorkBuddy");
        assert.equal(header(checkinReq, "content-type"), "application/json");
        assert.equal(checkinReq.body, "{}");

        const packagesReq = upstream.requests[2];
        assert.equal(packagesReq.url, "/billing/meter/get-user-resource-free-packages");
        assert.deepEqual(parseJsonBody(packagesReq), {
          PageNumber: 1,
          PageSize: 50,
          PackageCodes: ["p1"],
          Status: [],
        });

        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "WorkBuddy 额度已取到");
        assert.equal(probe.recoverAt, null);
        assert.deepEqual(probe.views, [
          {
            balance: {
              available: 150,
              total: 150,
              used: 80,
              unit: "credits",
              lots: [{ id: "r1", sourceLabel: "加油包", remaining: 30, expiresAt: EXP_MS, status: "有效" }],
              nextExpiryAt: EXP_MS,
              expiring: 30,
              note: "专业版（套餐：120）",
            },
          },
        ]);

        const tested = await session.call("credential.test", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(tested, { ok: true, message: "可用，今日已签到：是" });
        const refreshed = await session.call("credential.refresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(refreshed, { ok: true, message: "会话由服务定时刷新（第 1 代）", generation: 1 });

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("health/quotaProbe/credential: missing session returns missing without upstream calls", async () => {
  const upstream = await okHandler();
  try {
    await withPlugin({ nowMs: NOW, config: { WORKBUDDY_CHAT_BASE: upstream.url } }, async (session) => {
      const health = await session.call("health", { accountId: "nobody" }, { accountId: "nobody" });
      assert.deepEqual(health, { credits: null, resources: { state: "missing", at: NOW } });
      const probe = await session.call("quotaProbe", { accountId: "nobody" }, { accountId: "nobody" });
      assert.deepEqual(probe, {
        state: "missing",
        views: [],
        recoverAt: null,
        message: "还没有登录 WorkBuddy，无法查询额度",
      });
      const tested = await session.call("credential.test", { accountId: "nobody" }, { accountId: "nobody" });
      assert.deepEqual(tested, { ok: false, message: "无法读取签到状态" });
      const refreshed = await session.call("credential.refresh", { accountId: "nobody" }, { accountId: "nobody" });
      assert.deepEqual(refreshed, { ok: false, message: "未登录，请在面板上登录一次", generation: 0 });
      assert.equal(upstream.requests.length, 0);
    });
  } finally {
    await upstream.close();
  }
});

test("quotaProbe/health: upstream 401 is unauthorized and logs stay token-free", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 401, body: { msg: "token expired" } }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "unauthorized");
        assert.equal(probe.message, "上游拒绝了这把令牌（HTTP 401）");
        assert.deepEqual(probe.views, []);
        const health = await session.call("health", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(health.credits, null);
        assert.equal(health.resources.state, "unauthorized");
        const tested = await session.call("credential.test", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(tested, { ok: false, message: "上游拒绝了这把令牌（HTTP 401）" });
        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: zero balance maps to no_quota", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-summary") {
      return {
        status: 200,
        body: {
          data: { TotalCredits: 0, SubscriptionPackageName: "免费版", IsPaidUser: false, CreditGroups: [], Packages: [] },
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "no_quota");
        assert.equal(probe.message, "WorkBuddy 额度已用尽：套餐额度与加油包均为 0");
        assert.deepEqual(probe.views[0].balance, {
          available: 0,
          total: 0,
          used: 0,
          unit: "credits",
          lots: [],
          nextExpiryAt: 0,
          expiring: 0,
          note: "免费版",
        });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: upstream 500 maps to unknown", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 500, body: { msg: "boom" } }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "unknown");
        assert.equal(probe.message, "未能查询 WorkBuddy 额度：上游答了 HTTP 500");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe enterprise: summary without packages falls back to enterprise usage with enterprise headers", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-summary") {
      return { status: 200, body: { data: { TotalCredits: 0, SubscriptionPackageName: "", IsPaidUser: false, CreditGroups: [], Packages: [] } } };
    }
    if (req.method === "POST" && req.url === "/v2/billing/meter/get-enterprise-user-usage") {
      return { status: 200, body: { data: { limitNum: 1000, credit: 250 } } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession({ enterpriseId: "ent-edu", enterpriseName: "WorkBuddy 教育公益版" }) } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const health = await session.call("health", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(health.resources.state, "ok");
        assert.equal(health.resources.value.total, 1000);
        assert.deepEqual(health.resources.value.groups, [
          { kind: "credits", name: "WorkBuddy 教育公益版", total: 1000, remaining: 750, used: 250, packages: 0 },
        ]);
        const entReq = upstream.requests.find((r) => r.url === "/v2/billing/meter/get-enterprise-user-usage");
        assert.ok(entReq, "enterprise usage endpoint must be called when summary has no packages");
        assert.equal(header(entReq, "x-enterprise-id"), "ent-edu");
        assert.equal(header(entReq, "x-tenant-id"), "ent-edu");
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "ok");
        assert.equal(probe.views[0].balance.total, 1000);
        assert.equal(probe.views[0].balance.used, 250);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe personal: summary without packages does not call enterprise usage", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/billing/meter/get-user-resource-summary") {
      return { status: 200, body: { data: { TotalCredits: 0, SubscriptionPackageName: "免费版", IsPaidUser: false, CreditGroups: [], Packages: [] } } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { nowMs: NOW, store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } }, config: { WORKBUDDY_CHAT_BASE: upstream.url } },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(probe.state, "no_quota");
        assert.ok(!upstream.requests.some((r) => r.url.includes("get-enterprise-user-usage")), "personal account must not call enterprise usage");
      },
    );
  } finally {
    await upstream.close();
  }
});
