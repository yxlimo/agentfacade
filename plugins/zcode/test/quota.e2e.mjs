import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixtureJson,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "zc-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;
const CLAIM_KEY = `claim:zcode:${ACCOUNT}`;
const BALANCE_PATH = "/api/v1/zcode-plan/billing/balance";

function sessionWith(overrides = {}) {
  return {
    token: "zc-token-fake",
    userId: "user-fake",
    provider: "zai",
    deviceId: "device-fake",
    generation: 1,
    loginAtMs: NOW - 1000,
    expiresAtMs: NOW + 3600_000,
    ...overrides,
  };
}

function storeWith(extra = {}) {
  return { secrets: { [SESSION_KEY]: sessionWith() }, account: { [ACCOUNT]: extra } };
}

function configFor(upstream) {
  return { ZCODE_BASE_URL: upstream.url };
}

test("quotaProbe：额度桶视图、出站头、5 分钟缓存", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url.startsWith(BALANCE_PATH)) {
      return { status: 200, body: fixtureJson("balance-ok.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "");
        assert.equal(probe.views.length, 1);
        const expiry = Date.parse("2027-01-01T00:00:00.000Z");
        assert.deepEqual(probe.views[0].balance, {
          available: 800,
          total: 1000,
          used: 200,
          unit: "token",
          lots: [
            {
              id: "zcode-bucket-0",
              sourceLabel: "Start Plan",
              remaining: 800,
              expiresAt: expiry,
              status: "有效",
            },
          ],
          nextExpiryAt: expiry,
          expiring: 800,
          note: "Start Plan 的额度桶",
        });

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, `${BALANCE_PATH}?app_version=4.2.0`);
        assert.equal(
          req.headers.authorization,
          `Bearer ${sessionWith().token}`,
        );
        assert.equal(req.headers["x-api-key"], sessionWith().token);
        assert.equal(req.headers["x-device-mid"], "device-fake");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        assert.equal(
          req.headers["anthropic-beta"],
          "mid-conversation-system-2026-04-07",
        );
        assert.equal(req.headers["http-referer"], upstream.url);
        assert.equal(
          req.headers["user-agent"],
          "ZCode/4.2.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24",
        );
        assert.equal(req.headers["x-zcode-app-version"], "4.2.0");
        assert.equal(req.headers["x-title"], "Z Code@electron");
        assert.equal(req.headers["x-release-channel"], "production");
        assert.equal(req.headers["x-client-language"], "zh-CN");
        assert.equal(req.headers["x-client-timezone"], "Asia/Shanghai");
        assert.equal(req.headers["x-zcode-agent"], "glm");
        assert.equal(req.headers["x-platform"], "win32-x64");
        assert.equal(req.headers["x-os-category"], "windows");
        assert.equal(req.headers["x-os-version"], "10.0.26300");
        assert.equal(req.headers["x-zcode-session-type"], "main");
        assert.equal(req.headers["x-zcode-query-source"], "main_turn");
        assert.equal(req.headers.accept, "application/json");
        assert.equal(req.headers["x-session-id"], undefined);

        // 5 分钟内命中模块级缓存，不再打上游。
        const cached = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(cached.state, "ok");
        assert.equal(upstream.requests.length, 1);

        await session.clockAdvance(300_001);
        const refreshed = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(refreshed.state, "ok");
        assert.equal(upstream.requests.length, 2);

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes("zc-token-fake"), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：无会话 missing 且不发请求", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("balance-ok.json"),
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "missing");
        assert.equal(probe.message, "");
        assert.deepEqual(probe.views, []);
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：空桶但有未生效计划 → no_quota + recoverAt", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      code: 0,
      data: {
        balances: [],
        plans: [
          {
            name: "新套餐",
            status: "active",
            entitlements: [{ grant_units: 500, effective_at: 1797379200 }],
          },
        ],
        server_time: 1797336000,
      },
    },
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), store: storeWith(), nowMs: NOW },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "no_quota");
        assert.equal(probe.recoverAt, Date.parse("2026-12-16T00:00:00.000Z"));
        assert.equal(
          probe.message,
          "已领到「新套餐」，2026-12-16T00:00:00.000Z 生效（500 token）",
        );
        assert.deepEqual(probe.views, []);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：空桶且无计划 → no_quota，并带领取快照说明", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: { code: 0, data: { balances: [], plans: [] } },
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith({
          [CLAIM_KEY]: {
            state: "claimed",
            planName: "活动包",
            effectiveAt: "2026-12-16T00:00:00.000Z",
          },
        }),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "no_quota");
        assert.equal(
          probe.message,
          "套餐额度已用完（平台没有返回额度桶）；领取：已领到「活动包」（2026-12-16T00:00:00.000Z 生效）",
        );
      },
    );
  } finally {
    await upstream.close();
  }

  const upstreamPlain = await startFakeUpstream(async () => ({
    status: 200,
    body: { code: 0, data: { balances: [], plans: [] } },
  }));
  try {
    await withPlugin(
      { config: configFor(upstreamPlain), store: storeWith(), nowMs: NOW },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "no_quota");
        assert.equal(probe.message, "套餐额度已用完（平台没有返回额度桶）");
      },
    );
  } finally {
    await upstreamPlain.close();
  }
});

test("quotaProbe：401/403 unauthorized，500/业务码/坏 JSON 归 unknown", async () => {
  const cases = [
    {
      status: 401,
      body: { code: 401, msg: "unauthorized" },
      expect: "unauthorized",
      match: /上游拒绝了这把令牌（HTTP 401）/,
    },
    {
      status: 403,
      body: { code: 403, msg: "forbidden" },
      expect: "unauthorized",
      match: /上游拒绝了这把令牌（HTTP 403）/,
    },
    {
      status: 500,
      body: "boom",
      expect: "unknown",
      match: /未能查询 ZCode 额度：上游答了 HTTP 500/,
    },
    {
      status: 200,
      body: { code: 123, msg: "busy" },
      expect: "unknown",
      match: /未能查询 ZCode 额度：上游报了业务错误 123：busy/,
    },
    {
      status: 200,
      body: "not-json",
      expect: "unknown",
      match: /未能查询 ZCode 额度：上游的答复不是 JSON/,
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => ({
      status: tc.status,
      headers: { "content-type": "text/plain" },
      body: typeof tc.body === "string" ? tc.body : JSON.stringify(tc.body),
    }));
    try {
      await withPlugin(
        { config: configFor(upstream), store: storeWith(), nowMs: NOW },
        async (session) => {
          const probe = await session.call(
            "quotaProbe",
            { accountId: ACCOUNT },
            { accountId: ACCOUNT },
          );
          assert.equal(probe.state, tc.expect, `HTTP ${tc.status}`);
          assert.match(probe.message, tc.match);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe：宿主 fetch 抛错不 reject，归 unknown 且日志不含 token", async () => {
  await withPlugin(
    {
      config: { ZCODE_BASE_URL: "http://127.0.0.1:1" },
      store: storeWith(),
      nowMs: NOW,
    },
    async (session) => {
      const probe = await session.call(
        "quotaProbe",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.equal(probe.state, "unknown");
      assert.match(probe.message, /未能查询 ZCode 额度：问不到额度/);

      const logs = JSON.stringify(await session.logs());
      assert.equal(logs.includes("zc-token-fake"), false);
    },
  );
});

test("health：quota + claim 两格；无会话时 quota missing、claim null", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("balance-ok.json"),
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith({
          [CLAIM_KEY]: { state: "none", message: "", offers: 0 },
        }),
        nowMs: NOW,
      },
      async (session) => {
        const health = await session.call(
          "health",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(health.quota.state, "ok");
        assert.equal(health.quota.value.buckets.length, 1);
        assert.equal(health.claim.state, "none");
      },
    );
  } finally {
    await upstream.close();
  }

  await withPlugin({ nowMs: NOW }, async (session) => {
    const health = await session.call(
      "health",
      { accountId: ACCOUNT },
      { accountId: ACCOUNT },
    );
    assert.equal(health.quota.state, "missing");
    assert.equal(health.claim, null);
  });
});
