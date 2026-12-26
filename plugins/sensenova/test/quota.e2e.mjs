// plugins/sensenova/test/quota.e2e.mjs — quotaProbe surface against a
// 127.0.0.1 fake upstream: ok views, no_quota/recoverAt, missing session,
// 401 session clearing, 403, 429 rate limit and business-code errors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const okFixture = loadFixture("pool_usage_ok.json");
const exhaustedFixture = loadFixture("pool_usage_exhausted.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const TOKEN = "sn-probe-token-not-real";
const REFRESH = "sn-probe-refresh-not-real";

function sessionObject() {
  return {
    accessToken: TOKEN,
    refreshToken: REFRESH,
    expiresAtMs: NOW + 3600 * 1000,
    obtainedAtMs: NOW,
    username: "alice",
    cookie: "sna_sess=s1",
  };
}

test("quotaProbe ok: pool views, windows, and the console request shape", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    return { status: 200, body: okFixture };
  });
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:sn-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          {},
          { accountId: "sn-acct", platform: { platformId: "sensenova" } },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "积分池 2 个，活动积分剩余 30");
        assert.equal(probe.recoverAt, null);
        // identity carried only by input must not authenticate the probe
        // because the host-bound ctx is the only identity source
        const inputOnly = await session.call("quotaProbe", { accountId: "sn-acct", platform: "sensenova" });
        assert.equal(inputOnly.state, "missing");
        assert.equal(probe.views.length, 1);
        const view = probe.views[0];
        assert.equal(view.upstreamId, "sensenova");
        assert.equal(view.accountId, "sn-acct");
        const balance = view.balance;
        assert.equal(balance.available, 30);
        assert.equal(balance.total, 0);
        assert.equal(balance.used, 0);
        assert.equal(balance.unit, "credits");
        assert.equal(balance.lots.length, 1);
        assert.deepEqual(balance.lots[0], {
          id: "pool-1",
          sourceLabel: "共享池 · 30 天到期",
          remaining: 30,
          expiresAt: 1896048000000,
          status: "可用",
        });
        assert.equal(balance.nextExpiryAt, 1896048000000);
        assert.equal(balance.expiring, 30);
        assert.match(balance.note, /专业版：/);
        assert.match(balance.note, /5 小时与 7 天/);

        const windows = view.tokenPlan.windows;
        assert.equal(windows.length, 4);
        assert.deepEqual(windows[0], {
          label: "共享池",
          kind: "interval",
          remainingPercent: 60,
          resetsAt: 1893459600000,
        });
        assert.deepEqual(windows[1], {
          label: "共享池",
          kind: "weekly",
          remainingPercent: 71,
          resetsAt: 1893628800000,
        });
        assert.equal(windows[2].label, "专用池");
        assert.equal(windows[2].remainingPercent, 80);
        assert.equal(windows[3].remainingPercent, 71);

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, "/lite/console/v1/tokenplan/pool-usage");
        assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(req.headers.accept, "application/json");

        await assertLogsClean(session, [TOKEN, REFRESH]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe no_quota: reports exhausted pools and recoverAt", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 200, body: exhaustedFixture }));
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:sn-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(probe.state, "no_quota");
        assert.equal(probe.message, "积分池全部用尽：1 个池子均无可用额度");
        assert.deepEqual(probe.views, []);
        // both windows exhausted → recoverAt is the later reset of exhausted windows
        assert.equal(probe.recoverAt, 1893628800000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe missing: no session means no upstream call and no clearing", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 200, body: okFixture }));
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "sn-none" }, {
          accountId: "sn-none",
        });
        assert.equal(probe.state, "missing");
        assert.equal(probe.message, "账号上没有控制台会话，无法查询积分池");
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe unauthorized: 401 clears the stored session; 403 maps unauthorized too", async () => {
  const state = { status: 401 };
  const upstream = await startFakeUpstream(async (req) => {
    if (state.status === 401) return { status: 401, body: { message: "token expired" } };
    return { status: 403, body: { message: "no access" } };
  });
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:sn-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(probe.state, "unauthorized");
        assert.match(probe.message, /会话已过期或没带对（HTTP 401）：token expired/);
        assert.equal(
          await session.storeSecretsGet("session:provider:sn-acct"),
          null,
          "401 clears the console session from the store",
        );
        await assertLogsClean(session, [TOKEN, REFRESH]);

        // 403 does not clear a fresh session
        await session.storeSecretsSet("session:provider:sn-acct", sessionObject(), "session");
        state.status = 403;
        const forbidden = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(forbidden.state, "unauthorized");
        assert.match(forbidden.message, /没有权限（HTTP 403）：no access/);
        assert.notEqual(await session.storeSecretsGet("session:provider:sn-acct"), null);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe rate_limited: Retry-After header becomes recoverAt", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 429,
    headers: { "retry-after": "30" },
    body: { message: "slow down" },
  }));
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:sn-acct": sessionObject() } },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(probe.state, "rate_limited");
        assert.match(probe.message, /被限流了（HTTP 429）/);
        assert.equal(probe.recoverAt, NOW + 30_000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe business code and 5xx map to unknown with clear messages", async () => {
  const state = { mode: "code" };
  const upstream = await startFakeUpstream(async () => {
    if (state.mode === "code") return { status: 200, body: { code: 2, message: "boom" } };
    return { status: 500, body: { message: "exploded" } };
  });
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:sn-acct": sessionObject() } },
      },
      async (session) => {
        const coded = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(coded.state, "unknown");
        assert.equal(
          coded.message,
          "控制台没有返回结果：控制台接口 /lite/console/v1/tokenplan/pool-usage 返回 code=2：boom",
        );

        state.mode = "500";
        const failed = await session.call("quotaProbe", { accountId: "sn-acct" }, {
          accountId: "sn-acct",
        });
        assert.equal(failed.state, "unknown");
        assert.match(failed.message, /上游返回 HTTP 500：exploded/);
      },
    );
  } finally {
    await upstream.close();
  }
});
