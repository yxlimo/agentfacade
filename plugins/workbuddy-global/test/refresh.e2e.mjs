import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, logsText, startFakeUpstream, tokenWithClaims, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-refresh-acct";
const ACCESS_TOKEN = "wb-global-access-sample-1";
const REFRESH_TOKEN = "wb-global-refresh-sample-1";
const DOMAIN = "www.workbuddy.ai";
const NEW_ACCESS_TOKEN = tokenWithClaims({ sub: "u-wb", exp: Math.floor((NOW + 7200_000) / 1000) });
const NEW_REFRESH_TOKEN = "wb-global-refresh-sample-2";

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

test("refreshSession: fresh session returns unchanged without calling upstream", async () => {
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: {} };
  });
  try {
    const sessionSeed = seedSession({ expiresAtMs: NOW + 48 * 60 * 60 * 1000 });
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: sessionSeed } },
        config: { WORKBUDDY_GLOBAL_BASE: upstream.url },
      },
      async (session) => {
        const out = await session.call("refreshSession", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(out, sessionSeed);
        assert.equal(calls, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("refreshSession: near-expiry session rotates tokens and persists generation", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/v2/plugin/auth/token/refresh") {
      return {
        status: 200,
        body: { data: { accessToken: NEW_ACCESS_TOKEN, refreshToken: NEW_REFRESH_TOKEN } },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_GLOBAL_BASE: upstream.url },
      },
      async (session) => {
        const out = await session.call("refreshSession", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(out.accessToken, NEW_ACCESS_TOKEN);
        assert.equal(out.refreshToken, NEW_REFRESH_TOKEN);
        assert.equal(out.generation, 2);
        assert.equal(out.expiresAtMs, NOW + 7200_000);
        assert.equal(out.refreshedAtMs, NOW);
        assert.equal(out.uid, "u-wb");
        assert.equal(out.domain, DOMAIN);
        assert.equal(out.region, "global");

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v2/plugin/auth/token/refresh");
        assert.equal(header(req, "x-refresh-token"), REFRESH_TOKEN);
        assert.equal(header(req, "x-auth-refresh-source"), "plugin");
        assert.equal(header(req, "x-domain"), new URL(upstream.url).host);
        assert.equal(header(req, "user-agent"), "WorkBuddy/5.12.5");
        assert.equal(header(req, "x-no-authorization"), "true");
        assert.equal(req.body, "{}");

        const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
        assert.equal(stored.accessToken, NEW_ACCESS_TOKEN);
        assert.equal(stored.refreshToken, NEW_REFRESH_TOKEN);
        assert.equal(stored.generation, 2);
        assert.equal(stored.region, "global");

        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(REFRESH_TOKEN));
        assert.ok(!logs.includes(NEW_ACCESS_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("refreshSession: refused refresh reports rotation hint and keeps tokens out of errors/logs", async () => {
  let mode = "401";
  const upstream = await startFakeUpstream(async () => {
    if (mode === "401") return { status: 401, body: { msg: "refresh token expired" } };
    return { status: 500, body: { code: 50010, msg: "refresh failed" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_GLOBAL_BASE: upstream.url },
      },
      async (session) => {
        await assert.rejects(
          () => session.call("refreshSession", { accountId: ACCOUNT }, { accountId: ACCOUNT }),
          (err) => {
            assert.match(err.message, /WorkBuddy 拒绝了刷新（HTTP 401）/);
            assert.match(err.message, /token 会轮换/);
            assert.ok(!err.message.includes(REFRESH_TOKEN));
            return true;
          },
        );
        mode = "500";
        await assert.rejects(
          () => session.call("refreshSession", { accountId: ACCOUNT }, { accountId: ACCOUNT }),
          (err) => {
            assert.match(err.message, /WorkBuddy 拒绝了刷新（50010）/);
            assert.ok(!err.message.includes(REFRESH_TOKEN));
            return true;
          },
        );
        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("refreshSession: 200 without a token fails clearly", async () => {
  const upstream = await startFakeUpstream(async () => ({ status: 200, body: { data: {} } }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_GLOBAL_BASE: upstream.url },
      },
      async (session) => {
        await assert.rejects(
          () => session.call("refreshSession", { accountId: ACCOUNT }, { accountId: ACCOUNT }),
          /WorkBuddy 刷新没有返回 token/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("refreshSession: missing session rejects with login hint before upstream", async () => {
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: {} };
  });
  try {
    await withPlugin({ nowMs: NOW, config: { WORKBUDDY_GLOBAL_BASE: upstream.url } }, async (session) => {
      await assert.rejects(
        () => session.call("refreshSession", { accountId: "nobody" }, { accountId: "nobody" }),
        /还没有登录 WorkBuddy/,
      );
      assert.equal(calls, 0);
    });
  } finally {
    await upstream.close();
  }
});
