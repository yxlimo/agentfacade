// plugins/intern-ai/test/quota.e2e.mjs — quotaProbe surface against a
// 127.0.0.1 fake upstream: ok balance + tokenPlan views, credit-pack lots,
// exhausted → no_quota, access_status → blocked, missing session, 401
// session clearing, business-code/5xx → unknown, and log redaction.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  withPlugin,
  startFakeUpstream,
  loadFixture,
  assertLogsClean,
} from "./harness.mjs";

const balanceFixture = loadFixture("credits_balance.json");
const exhaustedFixture = loadFixture("credits_balance_exhausted.json");
const blockedFixture = loadFixture("credits_balance_blocked.json");
const packagesFixture = loadFixture("credit_packages.json");
const loginFixture = loadFixture("login.json");

const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const ACCOUNT = "ia-acct";
const TOKEN = loginFixture.token;
const SESSION_KEY = `session:provider:${ACCOUNT}`;

// Platform timestamps are UTC+8: 2030-01-01 01:00 → 2029-12-31T17:00Z,
// 2030-01-08 00:00 → 2030-01-07T16:00Z, 2030-02-01 00:00 → 2030-01-31T16:00Z.
const RESET_5H = 1893430800000;
const RESET_7D = 1894032000000;
const PACK_EXPIRY = 1896105600000;

function sessionObject() {
  return {
    token: TOKEN,
    ssoUid: "sso-uid-from-token",
    obtainedAtMs: NOW,
    username: "alice@example.com",
  };
}

function storeWithSession() {
  return { secrets: { [SESSION_KEY]: sessionObject() } };
}

function configFor(upstream) {
  return { INTERN_AI_DISCOVERY_BASE: upstream.url + "/" };
}

function probe(session) {
  return session.call(
    "quotaProbe",
    {},
    // identity rides the SDK opts into ctx because hook input carries none
    { accountId: ACCOUNT, platform: { platformId: "intern-ai" } },
  );
}

test("quotaProbe ok: balance + tokenPlan views, credit-pack lots, and console request shape", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/tokenplan/v1/credits/balance") {
      return { status: 200, body: balanceFixture };
    }
    if (path === "/api/tokenplan/v1/credits/packages") {
      return { status: 200, body: packagesFixture };
    }
    return { status: 404, body: { msg: "unexpected_path", path: req.url } };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "ok");
        assert.equal(result.recoverAt, null);
        assert.equal(result.message, "墨点余额 100，1 个批次");
        assert.equal(result.views.length, 1);

        const view = result.views[0];
        assert.equal(view.upstreamId, "intern-ai");
        assert.equal(view.accountId, ACCOUNT);
        assert.deepEqual(view.balance, {
          available: 100,
          total: 200,
          used: 30,
          unit: "credits",
          lots: [
            {
              id: "pkg-1",
              sourceLabel: "月度赠送",
              remaining: 120,
              expiresAt: PACK_EXPIRY,
              status: "可用",
            },
          ],
          nextExpiryAt: PACK_EXPIRY,
          expiring: 120,
          note: "墨点：余额 100，1 个批次，RPM 60 / TPM 60000",
        });
        assert.deepEqual(view.tokenPlan.windows, [
          {
            label: "墨点",
            kind: "interval",
            remainingPercent: 40,
            resetsAt: RESET_5H,
          },
          {
            label: "墨点",
            kind: "weekly",
            remainingPercent: 90,
            resetsAt: RESET_7D,
          },
        ]);

        // Both console requests carry Bearer + cookie auth and hit the
        // configured discovery base.
        assert.equal(upstream.requests.length, 2);
        const paths = upstream.requests.map((r) => r.url.split("?")[0]);
        assert.deepEqual(paths, [
          "/api/tokenplan/v1/credits/balance",
          "/api/tokenplan/v1/credits/packages",
        ]);
        for (const req of upstream.requests) {
          assert.equal(req.method, "GET");
          assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
          assert.equal(
            req.headers.cookie,
            `uaa-token=${TOKEN}; ssouid=sso-uid-from-token`,
          );
          assert.equal(req.headers.accept, "application/json");
        }

        await assertLogsClean(session, [TOKEN, "ssouid"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: credit-pack failure degrades gracefully (balance still ok, warning logged, token redacted)", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/tokenplan/v1/credits/balance") {
      return { status: 200, body: balanceFixture };
    }
    return { status: 500, body: { msg: "packs down" } };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "ok");
        assert.equal(result.message, "墨点余额 100");
        assert.equal(result.views.length, 1);
        const balance = result.views[0].balance;
        assert.equal(balance.available, 100);
        assert.equal(balance.total, 0);
        assert.deepEqual(balance.lots, []);
        assert.equal(balance.nextExpiryAt, 0);
        assert.equal(balance.expiring, 0);
        assert.equal(balance.note, "墨点：余额 100，RPM 60 / TPM 60000");

        const entries = await session.logs();
        const joined = JSON.stringify(entries);
        assert.match(joined, /墨点批次查询失败/);
        assert.equal(joined.includes(TOKEN), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: exhausted balance → no_quota with recoverAt from the later exhausted window", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/tokenplan/v1/credits/balance") {
      return { status: 200, body: exhaustedFixture };
    }
    return { status: 200, body: packagesFixture };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "no_quota");
        assert.equal(result.message, "墨点已用尽：余额 0");
        assert.deepEqual(result.views, []);
        // Both windows are exhausted → the later reset (7d) wins.
        assert.equal(result.recoverAt, RESET_7D);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: access_status≠1 → blocked (not no_quota), recoverAt from live packs", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/tokenplan/v1/credits/balance") {
      return { status: 200, body: blockedFixture };
    }
    return { status: 200, body: packagesFixture };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "blocked");
        assert.equal(result.message, "平台表示这个账号不可用（access_status=2）");
        assert.deepEqual(result.views, []);
        // Windows are not exhausted → falls back to the soonest live pack.
        assert.equal(result.recoverAt, PACK_EXPIRY);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: no stored session → missing, no upstream request", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: balanceFixture,
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "missing");
        assert.match(result.message, /没有端砚的会话/);
        assert.deepEqual(result.views, []);
        assert.equal(result.recoverAt, null);
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: 401 → unauthorized and clears the stored session", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 401,
    body: { msg: "token expired" },
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
      async (session) => {
        const result = await probe(session);
        assert.equal(result.state, "unauthorized");
        assert.match(
          result.message,
          /控制台接口 \/api\/tokenplan\/v1\/credits\/balance：会话已过期（HTTP 401）/,
        );
        assert.deepEqual(result.views, []);
        // Session was cleared; packs are not requested after a 401.
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);
        assert.equal(upstream.requests.length, 1);
        await assertLogsClean(session, [TOKEN]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: 403 unauthorized; 429 Retry-After header/body → rate_limited with recoverAt", async () => {
  const cases = [
    {
      name: "403",
      reply: { status: 403, body: { msg: "forbidden" } },
      expect: "unauthorized",
      match: /控制台接口 \/api\/tokenplan\/v1\/credits\/balance 失败：没有权限（HTTP 403）/,
      recoverAt: null,
    },
    {
      name: "429 header",
      reply: {
        status: 429,
        headers: { "retry-after": "30" },
        body: { msg: "too many" },
      },
      expect: "rate_limited",
      match: /被限流了（HTTP 429）/,
      recoverAt: NOW + 30_000,
    },
    {
      name: "429 body only",
      reply: {
        status: 429,
        body: { msg: "请求过于频繁，请 45 秒后重试" },
      },
      expect: "rate_limited",
      match: /被限流了（HTTP 429）/,
      recoverAt: NOW + 45_000,
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => tc.reply);
    try {
      await withPlugin(
        { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
        async (session) => {
          const result = await probe(session);
          assert.equal(result.state, tc.expect, tc.name);
          assert.match(result.message, tc.match, tc.name);
          assert.equal(result.recoverAt, tc.recoverAt, tc.name);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe: business codes and 5xx map to unknown/unauthorized with clear messages", async () => {
  const cases = [
    {
      name: "code -10002 (unauthenticated)",
      reply: { status: 200, body: { code: -10002, msg: "未认证" } },
      expect: "unauthorized",
      match: /没有权限（HTTP 403）：未认证/,
    },
    {
      name: "code -10001 (expired token variant)",
      reply: { status: 200, body: { code: -10001, msg: "参数错误" } },
      expect: "unauthorized",
      match: /没有权限（HTTP 403）：参数错误/,
    },
    {
      name: "other business code",
      reply: { status: 200, body: { code: 12345, msg: "busy" } },
      expect: "unknown",
      match: /返回 code=12345：busy/,
    },
    {
      name: "business code with human-verification message",
      reply: { status: 200, body: { code: 1, msgCode: "B0501", msg: "human verification required" } },
      expect: "unknown",
      match: /返回 code=1：human verification required/,
    },
    {
      name: "5xx",
      reply: { status: 502, body: { msg: "bad gateway" } },
      expect: "unknown",
      match: /上游返回 HTTP 502：bad gateway/,
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => tc.reply);
    try {
      await withPlugin(
        { config: configFor(upstream), nowMs: NOW, store: storeWithSession() },
        async (session) => {
          const result = await probe(session);
          assert.equal(result.state, tc.expect, tc.name);
          assert.match(result.message, tc.match, tc.name);
          await assertLogsClean(session, [TOKEN]);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe: unreachable upstream → unknown (never rejects), logs stay clean", async () => {
  await withPlugin(
    {
      config: { INTERN_AI_DISCOVERY_BASE: "http://127.0.0.1:1" },
      nowMs: NOW,
      store: storeWithSession(),
      callTimeoutMs: 5000,
    },
    async (session) => {
      const result = await probe(session);
      assert.equal(result.state, "unknown");
      assert.match(result.message, /查询额度时抛出异常/);
      assert.deepEqual(result.views, []);
      await assertLogsClean(session, [TOKEN]);
    },
  );
});
