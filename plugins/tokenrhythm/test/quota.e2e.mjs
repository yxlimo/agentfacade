// plugins/tokenrhythm/test/quota.e2e.mjs — quotaProbe (wallet) against a
// 127.0.0.1 fake upstream: ok views, no_quota/recoverAt, missing credential,
// expired-session auto-login, 401/403 session clearing, 429 rate limit and
// platform failures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const walletFixture = loadFixture("wallet_summary.json");
const walletEmptyFixture = loadFixture("wallet_empty.json");
const expiringFixture = loadFixture("expiring_credits.json");
const loginFixture = loadFixture("login.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const COOKIE = "tr_session=tr-probe-session";
const ACCOUNT = "tr-acct";
const CRED_KEY = `key:provider:${ACCOUNT}:account`;
const SESSION_KEY = `session:provider:${ACCOUNT}`;
// 2030-06-01T00:00:00Z — the expiry of the gift lot in fixtures/expiring_credits.json
const LOT_EXPIRY = 1906502400000;

function sessionObject(overrides = {}) {
  return {
    accountId: ACCOUNT,
    cookie: COOKIE,
    csrf: "",
    userId: "u-1",
    name: "Tester",
    obtainedAtMs: NOW,
    expiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    ...overrides,
  };
}

function quotaUpstream(state) {
  return startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/api/wallet/summary") {
      state.walletCalls += 1;
      if (state.walletStatus) {
        return {
          status: state.walletStatus,
          headers: state.walletHeaders,
          body: state.walletBody ?? { message: "boom" },
        };
      }
      return { status: 200, body: state.walletFixture ?? walletFixture };
    }
    if (path === "/api/wallet/expiring-credits") {
      state.creditsUrl = req.url;
      if (state.failCredits) return { status: 500, body: { message: "credits down" } };
      return { status: 200, body: expiringFixture };
    }
    if (path === "/api/auth/login" && req.method === "POST") {
      state.loginCalls += 1;
      return {
        status: 200,
        headers: { "set-cookie": loginFixture.setCookie },
        body: loginFixture.body,
      };
    }
    return { status: 404, body: { message: "unexpected_path", path: req.url } };
  });
}

test("quotaProbe ok: wallet balance + lots views and exact wallet request shapes", async () => {
  const state = { walletCalls: 0, loginCalls: 0 };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject(),
          },
        },
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "tokenrhythm" },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "钱包剩余 123.45 CNY");
        assert.equal(probe.recoverAt, null);
        assert.equal(probe.views.length, 1);
        const view = probe.views[0];
        assert.equal(view.upstreamId, "tokenrhythm");
        assert.equal(view.accountId, ACCOUNT);
        assert.equal(view.balance.available, 123.45);
        assert.equal(view.balance.total, 123.45);
        assert.equal(view.balance.used, 0);
        assert.equal(view.balance.unit, "CNY");
        assert.equal(view.balance.nextExpiryAt, LOT_EXPIRY);
        assert.equal(view.balance.expiring, 20);
        assert.equal(view.balance.note, "TokenRhythm 钱包余额");
        assert.equal(view.balance.lots.length, 2);
        assert.deepEqual(view.balance.lots[0], {
          id: "lot-1",
          sourceLabel: "赠金",
          remaining: 20,
          expiresAt: LOT_EXPIRY,
          status: "available",
        });
        assert.equal(view.balance.lots[1].sourceLabel, "充值（永久）");
        assert.equal(view.balance.lots[1].remaining, 103.45);
        assert.equal(view.balance.lots[1].expiresAt, Date.parse("2099-12-31T00:00:00Z"));

        assert.equal(state.walletCalls, 1);
        assert.equal(state.loginCalls, 0, "a valid stored session avoids logging in again");
        assert.equal(
          state.creditsUrl,
          "/api/wallet/expiring-credits?page=1&pageSize=50&includeInactive=true&includePermanent=true",
        );
        for (const req of upstream.requests) {
          assert.equal(req.method, "GET");
          assert.equal(req.headers.cookie, COOKIE);
          assert.equal(req.headers.accept, "application/json");
        }

        await assertLogsClean(session, [COOKIE, "tr-pw", "tr-session-fake-1"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe no_quota: empty wallet reports recoverAt from live lots", async () => {
  const state = { walletCalls: 0, loginCalls: 0, walletFixture: walletEmptyFixture };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject(),
          },
        },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(probe.state, "no_quota");
        assert.equal(probe.message, "钱包已见底：剩余 0 CNY");
        assert.deepEqual(probe.views, []);
        assert.equal(probe.recoverAt, LOT_EXPIRY);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe missing: no stored credential answers missing without upstream calls", async () => {
  const state = { walletCalls: 0, loginCalls: 0 };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(probe.state, "missing");
        assert.equal(probe.message, "账号上没有账号密码，无法查询钱包");
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe cookie-only: imported cookie session without account credential reads wallet", async () => {
  const state = { walletCalls: 0, loginCalls: 0 };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
      },
      async (session) => {
        const token = "Cookie: tr_session=tr-cookie-only-session; tr_csrf=csrf-only";
        const imported = await session.callMulti(
          "loginFlow.importToken",
          [null, { accountId: ACCOUNT, id: ACCOUNT, platform: "tokenrhythm", kind: "openai" }, token],
          { accountId: ACCOUNT },
        );
        assert.equal(imported.ok, true);

        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "tokenrhythm" },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.message, "钱包剩余 123.45 CNY");
        assert.equal(probe.views.length, 1);
        assert.equal(probe.views[0].balance.available, 123.45);
        assert.equal(state.walletCalls, 1);
        assert.equal(state.loginCalls, 0, "a stored cookie session needs no password login");
        for (const req of upstream.requests) {
          assert.equal(req.headers.cookie, "tr_session=tr-cookie-only-session; tr_csrf=csrf-only");
        }
        await assertLogsClean(session, ["tr-cookie-only-session", "csrf-only"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe: expired session auto-logs in with stored credentials and saves the new session", async () => {
  const state = { walletCalls: 0, loginCalls: 0 };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject({ expiresAtMs: NOW - 1000 }),
          },
        },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(probe.state, "ok");
        assert.equal(state.loginCalls, 1);
        assert.equal(state.walletCalls, 1);
        const loginReq = upstream.requests.find((r) => r.url === "/api/auth/login");
        assert.ok(loginReq, "POST /api/auth/login was called");
        assert.deepEqual(JSON.parse(loginReq.body), { account: "tr-user", password: "tr-pw" });
        const stored = await session.storeSecretsGet(SESSION_KEY);
        assert.equal(stored.cookie, "tr_session=tr-session-fake-1");
        assert.equal(stored.expiresAtMs, NOW + 30 * 24 * 3600 * 1000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe unauthorized: 401 clears the session; CSRF error does not", async () => {
  const state = { walletCalls: 0, loginCalls: 0, walletStatus: 401, walletBody: { message: "expired" } };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject(),
          },
        },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(probe.state, "unauthorized");
        assert.equal(probe.message, "登录已过期");
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);
        assert.equal(state.loginCalls, 0, "no automatic re-login on unauthorized");

        await session.storeSecretsSet(SESSION_KEY, sessionObject(), "session");
        state.walletStatus = 403;
        state.walletBody = { code: "CSRF_INVALID", message: "csrf" };
        const csrf = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(csrf.state, "unknown");
        assert.match(csrf.message, /安全校验失败：会话的 CSRF 令牌不对/);
        assert.notEqual(await session.storeSecretsGet(SESSION_KEY), null);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe rate_limited: Retry-After header becomes recoverAt", async () => {
  const state = {
    walletCalls: 0,
    loginCalls: 0,
    walletStatus: 429,
    walletHeaders: { "retry-after": "45" },
    walletBody: { message: "too many requests" },
  };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject(),
          },
        },
      },
      async (session) => {
        const probe = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(probe.state, "rate_limited");
        assert.match(probe.message, /接口被限流了（HTTP 429）：too many requests/);
        assert.equal(probe.recoverAt, NOW + 45_000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe platform failures: business code, missing data, 5xx map to unknown", async () => {
  const state = { walletCalls: 0, loginCalls: 0, walletStatus: 200, walletBody: { code: 7, message: "nope" } };
  const upstream = await quotaUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          secrets: {
            [CRED_KEY]: { account: "tr-user", password: "tr-pw", apiKey: null },
            [SESSION_KEY]: sessionObject(),
          },
        },
      },
      async (session) => {
        const coded = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(coded.state, "unknown");
        assert.equal(coded.message, "未能查询钱包：接口返回 code=7：nope");

        state.walletBody = { code: 0, data: undefined };
        // JSON response without data field
        const noData = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(noData.state, "unknown");
        assert.equal(noData.message, "未能查询钱包：接口响应结构异常，缺少 data 字段");

        state.walletStatus = 500;
        state.walletBody = { message: "boom" };
        const failed = await session.call("quotaProbe", { accountId: ACCOUNT }, {
          accountId: ACCOUNT,
        });
        assert.equal(failed.state, "unknown");
        assert.equal(failed.message, "未能查询钱包：接口失败（HTTP 500）：boom");
      },
    );
  } finally {
    await upstream.close();
  }
});
