import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, startFakeUpstream, withPlugin } from "./harness.mjs";

// 与 magpie/internal/provider/volcengine_usage_test.go 里的 SDK 对拍向量同一时刻：
// 2026-10-09T08:30:15Z（UTC 日 20261009）。
const SDK_NOW = Date.parse("2026-10-09T08:30:15.000Z");
const ACCOUNT = "ark-acct";
const AK = "AKLTexample";
const SK = "c2VjcmV0LWV4YW1wbGU=";

function storeWithSecrets(ak = AK, sk = SK) {
  return {
    secrets: {
      [`key:provider:${ACCOUNT}:access_key`]: { value: ak },
      [`key:provider:${ACCOUNT}:secret_key`]: { value: sk },
    },
  };
}

function actionOf(url) {
  return new URL(url, "http://localhost").searchParams.get("Action");
}

test("quotaProbe：GetCodingPlanUsage 签名命中 volc-sdk-golang 对拍向量，三窗映射", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/?Action=GetCodingPlanUsage&Version=2024-01-01") {
      return { status: 200, body: fixtureJson("coding-plan-usage.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: {
          VOLCENGINE_ARK_OPENAPI_URL: upstream.url,
          VOLCENGINE_ARK_OPENAPI_HOST: "open.volcengineapi.com",
        },
        store: storeWithSecrets(),
        nowMs: SDK_NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "volcengine-ark", baseUrl: `${upstream.url}/api/coding/v3` },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "");

        assert.equal(upstream.requests.length, 1);
        const r = upstream.requests[0];
        assert.equal(r.method, "POST");
        assert.equal(r.url, "/?Action=GetCodingPlanUsage&Version=2024-01-01");
        assert.equal(r.headers["content-type"], "application/json");
        assert.equal(r.headers["x-date"], "20261009T083015Z");
        assert.equal(
          r.headers["x-content-sha256"],
          "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
        );
        assert.equal(
          r.headers.authorization,
          "HMAC-SHA256 Credential=AKLTexample/20261009/cn-beijing/ark/request, " +
            "SignedHeaders=content-type;host;x-content-sha256;x-date, " +
            "Signature=deb80c0cd8bd77768ca40f6d47c7204621c0994428f6ab77e23b76e15dc4c047",
        );
        assert.equal(r.body, "{}");

        assert.equal(probe.views.length, 1);
        const view = probe.views[0];
        assert.equal(view.upstreamId, "volcengine-ark");
        assert.equal(view.accountId, ACCOUNT);
        assert.deepEqual(view.tokenPlan.windows, [
          { label: "5 小时", kind: "interval", remainingPercent: 90, resetsAt: 1758100000 * 1000 },
          { label: "本周", kind: "weekly", remainingPercent: 80, resetsAt: 1758200000 * 1000 },
          { label: "本月", kind: "monthly", remainingPercent: 69, resetsAt: 1758300000 * 1000 },
        ]);

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes(SK), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：GetAFPUsage 签名命中第二个 SDK 向量，Agent Plan 桶映射", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/?Action=GetAFPUsage&Version=2024-01-01") {
      return { status: 200, body: fixtureJson("afp-usage.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: {
          VOLCENGINE_ARK_BASE_URL: `${upstream.url}/api/plan/v3`,
          VOLCENGINE_ARK_OPENAPI_URL: upstream.url,
          VOLCENGINE_ARK_OPENAPI_HOST: "open.volcengineapi.com",
          VOLCENGINE_ARK_REGION: "cn-shanghai",
        },
        store: storeWithSecrets(),
        nowMs: SDK_NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "");
        const r = upstream.requests[0];
        assert.equal(r.url, "/?Action=GetAFPUsage&Version=2024-01-01");
        assert.equal(
          r.headers.authorization,
          "HMAC-SHA256 Credential=AKLTexample/20261009/cn-shanghai/ark/request, " +
            "SignedHeaders=content-type;host;x-content-sha256;x-date, " +
            "Signature=8a241be0996c93de4dfcd9e8b1db37494bf63170804fcaebe8380ff7dca2bb23",
        );
        assert.deepEqual(probe.views[0].tokenPlan.windows, [
          { label: "5 小时", kind: "interval", remainingPercent: 58, resetsAt: 1790000000000 },
          { label: "本周", kind: "weekly", remainingPercent: 75, resetsAt: 1790086400000 },
        ]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：默认 /api/v3 平台地址也会探测两种套餐，AK/SK 填齐即可拿到窗口", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (actionOf(req.url) === "GetAFPUsage") {
      return { status: 200, body: { ResponseMetadata: { RequestId: "r1" }, Result: {} } };
    }
    if (actionOf(req.url) === "GetCodingPlanUsage") {
      return { status: 200, body: fixtureJson("coding-plan-usage.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: {
          VOLCENGINE_ARK_BASE_URL: `${upstream.url}/api/v3`,
          VOLCENGINE_ARK_OPENAPI_URL: upstream.url,
        },
        store: storeWithSecrets(),
        nowMs: SDK_NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "volcengine-ark", baseUrl: `${upstream.url}/api/v3` },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.deepEqual(
          upstream.requests.map((r) => actionOf(r.url)),
          ["GetAFPUsage", "GetCodingPlanUsage"],
        );
        assert.equal(probe.views[0].tokenPlan.windows.length, 3);
        assert.equal(probe.message, "");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：缺 AK/SK 不发请求", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 500, body: {} }));
  try {
    await withPlugin(
      {
        config: {
          VOLCENGINE_ARK_BASE_URL: `${upstream.url}/api/plan/v3`,
          VOLCENGINE_ARK_OPENAPI_URL: upstream.url,
        },
        nowMs: SDK_NOW,
      },
      async (session) => {
        const missing = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(missing.state, "missing");
        assert.match(missing.message, /AccessKey/);
      },
    );
    assert.equal(upstream.requests.length, 0);
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：控制面鉴权拒绝 / 限流 / 5xx / 空额度窗的态映射", async () => {
  const cases = [
    {
      name: "鉴权拒绝",
      status: 401,
      body: {
        ResponseMetadata: {
          Error: { Code: "AccessDenied", Message: "invalid credential" },
        },
      },
      state: "unauthorized",
      message: /AccessKey/,
      requests: 1,
    },
    {
      name: "限流",
      status: 429,
      headers: { "retry-after": "30" },
      body: { ResponseMetadata: { Error: { Code: "Throttling", Message: "too many" } } },
      state: "rate_limited",
      recoverAt: SDK_NOW + 30_000,
      message: /限流/,
      requests: 1,
    },
    {
      name: "5xx",
      status: 500,
      body: "upstream exploded",
      state: "unknown",
      message: /HTTP 500/,
      requests: 2,
    },
    {
      name: "空额度窗",
      status: 200,
      body: { ResponseMetadata: { RequestId: "r3" }, Result: { QuotaUsage: [] } },
      state: "missing",
      message: /订阅/,
      requests: 2,
    },
  ];
  for (const c of cases) {
    const upstream = await startFakeUpstream(async () => ({
      status: c.status,
      headers: c.headers ?? {},
      body: c.body,
    }));
    try {
      await withPlugin(
        {
          config: {
            VOLCENGINE_ARK_BASE_URL: `${upstream.url}/api/coding/v3`,
            VOLCENGINE_ARK_OPENAPI_URL: upstream.url,
          },
          store: storeWithSecrets(),
          nowMs: SDK_NOW,
        },
        async (session) => {
          const probe = await session.call(
            "quotaProbe",
            { accountId: ACCOUNT },
            { accountId: ACCOUNT },
          );
          assert.equal(probe.state, c.state, c.name);
          assert.match(probe.message, c.message, c.name);
          if (c.recoverAt !== undefined) assert.equal(probe.recoverAt, c.recoverAt, c.name);
          assert.equal(upstream.requests.length, c.requests, c.name);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});
