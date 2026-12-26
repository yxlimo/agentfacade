import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixtureJson,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "qi-acct";
const COOKIE = "qi-cookie-fake";
const CREDENTIAL_KEY = `key:provider:${ACCOUNT}:account`;
const RESPACK_PATH =
  "/api/proxy/finance/janus/api/proxy/respack/v1/respack/month-overview";

function configFor(upstream) {
  return { QINIU_PORTAL_BASE: upstream.url };
}

function storeWith(cookie) {
  return { secrets: { [CREDENTIAL_KEY]: { value: cookie } } };
}

test("quotaProbe：资源包视图、出站 Cookie/UA 与门户路径", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url.startsWith(RESPACK_PATH)) {
      return { status: 200, body: fixtureJson("respack-ok.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(COOKIE),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "qiniu" },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "资源包：2 项，剩余 800 k tokens");
        assert.equal(probe.views.length, 1);
        const view = probe.views[0];
        assert.equal(view.upstreamId, "qiniu");
        assert.equal(view.accountId, ACCOUNT);
        assert.deepEqual(view.balance, {
          available: 800,
          total: 1500,
          used: 700,
          unit: "k tokens",
          lots: [
            {
              id: "pkg-a@华东",
              sourceLabel: "通用资源包 · 华东（k tokens）",
              remaining: 800,
              expiresAt: 0,
              status: "可用",
            },
            {
              id: "pkg-b@华北",
              sourceLabel: "推理资源包 · 华北（k tokens）",
              remaining: 0,
              expiresAt: 0,
              status: "已用尽",
            },
          ],
          nextExpiryAt: 0,
          expiring: 0,
          note: "资源包：2 项，剩 800 k tokens",
        });

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, `${RESPACK_PATH}?page=1&page_size=10`);
        assert.equal(req.headers.cookie, COOKIE);
        assert.equal(req.headers.accept, "*/*");
        assert.match(req.headers["user-agent"], /^Mozilla\/5\.0/);

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes(COOKIE), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：无门户 cookie → missing，不发请求", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("respack-ok.json"),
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
        assert.match(probe.message, /没有门户 cookie/);
        assert.deepEqual(probe.views, []);
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：401/403 unauthorized、429 rate_limited、500 unknown", async () => {
  const cases = [
    {
      status: 401,
      body: { error: "unauthorized" },
      expect: "unauthorized",
      match: /门户拒了这份 cookie（HTTP 401）/,
    },
    {
      status: 403,
      body: { error: "forbidden" },
      expect: "unauthorized",
      match: /HTTP 403/,
    },
    {
      status: 429,
      headers: { "retry-after": "30" },
      body: { error: "rate_limited" },
      expect: "rate_limited",
      match: /门户限流了（HTTP 429）/,
      recoverAt: NOW + 30_000,
    },
    {
      status: 500,
      body: { error: "boom" },
      expect: "unknown",
      match: /门户返回 HTTP 500/,
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => ({
      status: tc.status,
      headers: tc.headers,
      body: tc.body,
    }));
    try {
      await withPlugin(
        {
          config: configFor(upstream),
          store: storeWith(COOKIE),
          nowMs: NOW,
        },
        async (session) => {
          const probe = await session.call(
            "quotaProbe",
            { accountId: ACCOUNT },
            { accountId: ACCOUNT },
          );
          assert.equal(probe.state, tc.expect, `HTTP ${tc.status}`);
          assert.match(probe.message, tc.match);
          if (tc.recoverAt !== undefined) {
            assert.equal(probe.recoverAt, tc.recoverAt);
          }
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe：门户信封异常归 unknown（非 JSON / code 非 200 / 空 records）", async () => {
  const cases = [
    { body: "not-json", match: /门户的回答读不出来/ },
    { body: { code: 500, msg: "busy" }, match: /门户没有给额度（code 500）/ },
    { body: { code: 200, data: { records: [] } }, match: /门户没有给资源包/ },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: typeof tc.body === "string" ? tc.body : JSON.stringify(tc.body),
    }));
    try {
      await withPlugin(
        {
          config: configFor(upstream),
          store: storeWith(COOKIE),
          nowMs: NOW,
        },
        async (session) => {
          const probe = await session.call(
            "quotaProbe",
            { accountId: ACCOUNT },
            { accountId: ACCOUNT },
          );
          assert.equal(probe.state, "unknown");
          assert.match(probe.message, tc.match);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe：所有资源包见底 → no_quota", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      code: 200,
      data: {
        records: [
          {
            item_code: "pkg-a",
            item_name: "通用资源包",
            zone_name: "华东",
            total_surplus: 100,
            month_used: 100,
            month_remain: 0,
            respack_unit: "k tokens",
          },
        ],
      },
    },
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(COOKIE),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "no_quota");
        assert.match(probe.message, /^资源包全部用尽：资源包：1 项，剩余 0 k tokens/);
        assert.deepEqual(probe.views, []);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：门户请求抛错归 unknown，日志不含 cookie", async () => {
  await withPlugin(
    {
      config: { QINIU_PORTAL_BASE: "http://127.0.0.1:1" },
      store: storeWith(COOKIE),
      nowMs: NOW,
    },
    async (session) => {
      const probe = await session.call(
        "quotaProbe",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.equal(probe.state, "unknown");
      assert.match(probe.message, /门户查询失败/);

      const logs = JSON.stringify(await session.logs());
      assert.equal(logs.includes(COOKIE), false);
    },
  );
});
