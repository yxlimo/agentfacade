// plugins/intern-ai/test/config.e2e.mjs — the three host.config base-URL
// override keys (INTERN_AI_SSO_BASE / INTERN_AI_SSO_API_BASE /
// INTERN_AI_DISCOVERY_BASE) really steer traffic to a 127.0.0.1 fake
// upstream, trim trailing slashes, are read per call (config.set takes
// effect), and an empty/blank SSO base falls back to the production default.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  withPlugin,
  startFakeUpstream,
  loadFixture,
} from "./harness.mjs";

const loginFixture = loadFixture("login.json");
const NOW = 1893456000000;
const ACCOUNT = "ia-cfg";
const CTX = { accountId: ACCOUNT, id: ACCOUNT, platform: "intern-ai" };
const USER = "alice@example.com";
const PASSWORD = "pw-not-real-123";
const TOKEN = loginFixture.token;

function pathOf(req) {
  return req.url.split("?")[0];
}

function loginUpstream() {
  return startFakeUpstream(async (req) => {
    const path = pathOf(req);
    if (path.endsWith("/api/v1/cipher/getPubKey")) {
      return { status: 200, body: { code: 0, data: { pubKey: loginFixture.pubKeyRaw } } };
    }
    if (path.endsWith("/api/v1/login/byAccount")) {
      return {
        status: 200,
        headers: { "set-cookie": [loginFixture.setCookie] },
        body: loginFixture.ssoLoginResponse,
      };
    }
    if (path.endsWith("/api/v1/internal/auth")) {
      return { status: 200, body: loginFixture.authCodeResponse };
    }
    if (path.endsWith("/api/user-center/v1/users/auth")) {
      return { status: 200, body: loginFixture.exchangeResponse };
    }
    if (path === "/api/tokenplan/v1/credits/balance") {
      return { status: 200, body: loadFixture("credits_balance.json") };
    }
    if (path === "/api/tokenplan/v1/credits/packages") {
      return { status: 200, body: loadFixture("credit_packages.json") };
    }
    return { status: 404, body: { msg: "unexpected_path", path: req.url } };
  });
}

test("INTERN_AI_SSO_BASE: trailing slash is trimmed, empty/blank/null falls back to default, read per call", async () => {
  const upstream = await loginUpstream();
  try {
    await withPlugin(
      { config: { INTERN_AI_SSO_BASE: upstream.url + "///" }, nowMs: NOW },
      async (session) => {
        const begin = () =>
          session.callMulti("loginFlow.begin", [null, CTX], { accountId: ACCOUNT });

        let res = await begin();
        assert.equal(res.authorizationUrl, `${upstream.url}/login`);

        await session.configSet("INTERN_AI_SSO_BASE", "");
        res = await begin();
        assert.equal(res.authorizationUrl, "https://sso.openxlab.org.cn/login");

        await session.configSet("INTERN_AI_SSO_BASE", "   ");
        res = await begin();
        assert.equal(res.authorizationUrl, "https://sso.openxlab.org.cn/login");

        await session.configSet("INTERN_AI_SSO_BASE", null);
        res = await begin();
        assert.equal(res.authorizationUrl, "https://sso.openxlab.org.cn/login");

        await session.configSet("INTERN_AI_SSO_BASE", upstream.url + "/");
        res = await begin();
        assert.equal(res.authorizationUrl, `${upstream.url}/login`);

        // begin is purely local; no upstream request was made.
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("INTERN_AI_SSO_API_BASE: trailing-slash override routes all three SSO calls to the fake upstream; config.set switches targets", async () => {
  const a = await loginUpstream();
  const b = await loginUpstream();
  try {
    await withPlugin(
      {
        config: {
          INTERN_AI_SSO_BASE: a.url + "/",
          INTERN_AI_SSO_API_BASE: a.url + "/gw/uaa-be///",
          INTERN_AI_DISCOVERY_BASE: a.url,
        },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const submit = () =>
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: USER, password: PASSWORD }],
            { accountId: ACCOUNT },
          );

        const first = await submit();
        assert.equal(first.session.token, TOKEN);
        assert.deepEqual(
          a.requests.map(pathOf),
          [
            "/gw/uaa-be/api/v1/cipher/getPubKey",
            "/gw/uaa-be/api/v1/login/byAccount",
            "/gw/uaa-be/api/v1/internal/auth",
            "/api/user-center/v1/users/auth",
          ],
        );
        // Origin/Referer use the trimmed SSO base.
        assert.equal(a.requests[1].headers.origin, a.url);
        assert.equal(a.requests[1].headers.referer, `${a.url}/login`);
        assert.equal(b.requests.length, 0);

        // Re-point the SSO API base at a second fake upstream at runtime.
        await session.configSet("INTERN_AI_SSO_API_BASE", b.url + "/gw/uaa-be/");
        const second = await submit();
        assert.equal(second.session.token, TOKEN);
        assert.deepEqual(
          b.requests.map(pathOf),
          [
            "/gw/uaa-be/api/v1/cipher/getPubKey",
            "/gw/uaa-be/api/v1/login/byAccount",
            "/gw/uaa-be/api/v1/internal/auth",
          ],
        );
        // The first upstream saw no additional SSO API traffic — only
        // the Discovery exchange still points at A.
        assert.equal(a.requests.length, 5);
        assert.equal(pathOf(a.requests[4]), "/api/user-center/v1/users/auth");
      },
    );
  } finally {
    await a.close();
    await b.close();
  }
});

test("INTERN_AI_DISCOVERY_BASE: trailing-slash override routes exchange and quota console calls; config.set switches targets", async () => {
  const a = await loginUpstream();
  const b = await loginUpstream();
  const sessionRecord = {
    token: TOKEN,
    ssoUid: "sso-uid-from-token",
    obtainedAtMs: NOW,
    username: USER,
  };
  try {
    await withPlugin(
      {
        config: {
          INTERN_AI_SSO_BASE: a.url,
          INTERN_AI_SSO_API_BASE: a.url,
          INTERN_AI_DISCOVERY_BASE: a.url + "///",
        },
        nowMs: NOW,
        callTimeoutMs: 5000,
        store: { secrets: { [`session:provider:${ACCOUNT}`]: sessionRecord } },
      },
      async (session) => {
        // exchangeCode → Discovery token exchange on fake A.
        const exchanged = await session.callMulti(
          "loginFlow.exchangeCode",
          [null, CTX, "sso-auth-code-1"],
          { accountId: ACCOUNT },
        );
        assert.equal(exchanged.ok, true);
        assert.deepEqual(a.requests.map(pathOf), ["/api/user-center/v1/users/auth"]);

        // quotaProbe → balance + packages on fake A.
        const probeA = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "intern-ai" },
          { accountId: ACCOUNT },
        );
        assert.equal(probeA.state, "ok");
        assert.deepEqual(a.requests.map(pathOf), [
          "/api/user-center/v1/users/auth",
          "/api/tokenplan/v1/credits/balance",
          "/api/tokenplan/v1/credits/packages",
        ]);
        assert.equal(b.requests.length, 0);

        // Switch the Discovery base to fake B at runtime.
        await session.configSet("INTERN_AI_DISCOVERY_BASE", b.url + "/");
        const probeB = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "intern-ai" },
          { accountId: ACCOUNT },
        );
        assert.equal(probeB.state, "ok");
        assert.deepEqual(b.requests.map(pathOf), [
          "/api/tokenplan/v1/credits/balance",
          "/api/tokenplan/v1/credits/packages",
        ]);
        assert.equal(a.requests.length, 3);
      },
    );
  } finally {
    await a.close();
    await b.close();
  }
});
