// plugins/intern-ai/test/login.e2e.mjs — token login flow (begin / submit /
// exchangeCode / importToken / commit) against a 127.0.0.1 fake upstream.
// Uses fixtures/login.json: RSA PKCS#1 v1.5 encryption of
// "<account>||<password><unix seconds>" with the fixture key pair, the
// three-step SSO chain (getPubKey → login/byAccount → internal/auth), the
// Discovery token exchange, session/credential store writes, and error
// mapping. The plugin itself never runs in Node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { constants, privateDecrypt } from "node:crypto";
import {
  withPlugin,
  startFakeUpstream,
  loadFixture,
  assertLogsClean,
} from "./harness.mjs";

const loginFixture = loadFixture("login.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z, injected clock
const ACCOUNT = "ia-acct";
const CTX = { accountId: ACCOUNT, id: ACCOUNT, platform: "intern-ai" };
const USER = "alice@example.com";
const PASSWORD = "pw-not-real-123";
const TOKEN = loginFixture.token;
const SSO_COOKIE = loginFixture.setCookie.split(";")[0];
const SESSION_KEY = `session:provider:${ACCOUNT}`;
const CREDENTIAL_KEY = `key:provider:${ACCOUNT}:account`;

function pathOf(req) {
  return req.url.split("?")[0];
}

function jsonBody(req) {
  return JSON.parse(req.body || "{}");
}

function decryptSecret(cipherBase64) {
  return privateDecrypt(
    { key: loginFixture.privateKeyPem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(cipherBase64, "base64"),
  ).toString("utf8");
}

// Fake upstream serving the full token login chain with the fixture
// responses. `state` collects parsed bodies for assertions and lets a test
// override individual steps (e.g. failure responses).
function loginUpstream(state = {}) {
  return startFakeUpstream(async (req) => {
    const path = pathOf(req);
    if (path === "/gw/uaa-be/api/v1/cipher/getPubKey") {
      state.pubKeyReq = req;
      if (state.pubKeyReply) return state.pubKeyReply;
      return { status: 200, body: { code: 0, data: { pubKey: loginFixture.pubKeyRaw } } };
    }
    if (path === "/gw/uaa-be/api/v1/login/byAccount") {
      state.loginReq = req;
      if (state.loginReply) return state.loginReply;
      return {
        status: 200,
        headers: { "set-cookie": [loginFixture.setCookie] },
        body: loginFixture.ssoLoginResponse,
      };
    }
    if (path === "/gw/uaa-be/api/v1/internal/auth") {
      state.authReq = req;
      if (state.authReply) return state.authReply;
      return { status: 200, body: loginFixture.authCodeResponse };
    }
    if (path === "/api/user-center/v1/users/auth") {
      state.exchangeReq = req;
      if (state.exchangeReply) return state.exchangeReply;
      return { status: 200, body: loginFixture.exchangeResponse };
    }
    return { status: 404, body: { msg: "unexpected_path", path: req.url } };
  });
}

function configFor(upstream) {
  return {
    INTERN_AI_SSO_BASE: upstream.url + "/",
    INTERN_AI_SSO_API_BASE: upstream.url + "/gw/uaa-be/",
    INTERN_AI_DISCOVERY_BASE: upstream.url + "/",
  };
}

test("begin: token method, default authorizationUrl, injected clock expiry", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
      accountId: ACCOUNT,
    });
    assert.equal(begin.method, "token");
    assert.equal(begin.authorizationUrl, "https://sso.openxlab.org.cn/login");
    assert.equal(begin.userCode, "");
    assert.equal(begin.expiresAtMs, NOW + 30 * 60 * 1000);
    assert.match(begin.message, /uaa-token/);
    assert.match(begin.message, /浏览器/);
    assert.deepEqual(begin.state, {});

    // The expiry is computed from the injected host clock on every call.
    const later = NOW + 123_456;
    await session.clockSet(later);
    const again = await session.callMulti("loginFlow.begin", [null, CTX], {
      accountId: ACCOUNT,
    });
    assert.equal(again.expiresAtMs, later + 30 * 60 * 1000);
  });
});

test("submit: full SSO chain → RSA secret → authCode → exchange → session stored; commit returns key", async () => {
  const state = {};
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, callTimeoutMs: 5000 },
      async (session) => {
        const submitted = await session.callMulti(
          "loginFlow.submit",
          [null, CTX, { username: USER, password: PASSWORD }],
          { accountId: ACCOUNT },
        );

        assert.equal(submitted.hasKey, false);
        assert.deepEqual(submitted.session, {
          token: TOKEN,
          ssoUid: "sso-uid-from-token",
          obtainedAtMs: NOW,
          username: USER,
        });

        // 1) getPubKey: POST JSON body, browser UA.
        assert.equal(state.pubKeyReq.method, "POST");
        assert.deepEqual(jsonBody(state.pubKeyReq), { type: "login", from: "browser" });
        assert.match(state.pubKeyReq.headers["user-agent"], /^Mozilla\/5\.0/);
        assert.match(state.pubKeyReq.headers["content-type"], /application\/json/);

        // 2) login/byAccount: encrypted secret decrypts with the fixture
        //    private key to "<user>||<password><unix seconds>".
        assert.equal(state.loginReq.method, "POST");
        const loginBody = jsonBody(state.loginReq);
        assert.equal(loginBody.account, USER);
        assert.equal(loginBody.type, "1", "email accounts use type 1");
        assert.equal(loginBody.autoLogin, true);
        assert.equal(
          decryptSecret(loginBody.password),
          `${USER}||${PASSWORD}${Math.floor(NOW / 1000)}`,
        );
        assert.equal(state.loginReq.headers.origin, upstream.url);
        assert.equal(state.loginReq.headers.referer, `${upstream.url}/login`);
        assert.match(state.loginReq.headers["user-agent"], /^Mozilla\/5\.0/);
        // No captcha values supplied → no captcha headers.
        assert.equal(state.loginReq.headers.captchaverifyparam, undefined);
        assert.equal(state.loginReq.headers.sceneid, undefined);
        assert.equal(state.loginReq.headers.prefix, undefined);

        // 3) internal/auth: carries the SSO cookie and the fixed client id.
        assert.equal(state.authReq.method, "POST");
        assert.equal(state.authReq.headers.cookie, SSO_COOKIE);
        assert.equal(state.authReq.headers.origin, upstream.url);
        assert.equal(state.authReq.headers.referer, `${upstream.url}/oauth`);
        assert.deepEqual(jsonBody(state.authReq), {
          clientId: "dagw07mkg1bazlxzoy31",
        });

        // 4) Discovery token exchange with the auth code.
        assert.equal(state.exchangeReq.method, "POST");
        assert.equal(state.exchangeReq.headers.origin, upstream.url);
        assert.equal(state.exchangeReq.headers.referer, `${upstream.url}/`);
        assert.deepEqual(jsonBody(state.exchangeReq), { code: "sso-auth-code-1" });

        // Store: session and credentials landed under the account.
        const storedSession = await session.storeSecretsGet(SESSION_KEY);
        assert.deepEqual(storedSession, {
          token: TOKEN,
          ssoUid: "sso-uid-from-token",
          obtainedAtMs: NOW,
          username: USER,
        });
        const storedCreds = await session.storeSecretsGet(CREDENTIAL_KEY);
        assert.deepEqual(storedCreds, {
          user: USER,
          password: PASSWORD,
          discoveryKey: null,
        });

        const committed = await session.callMulti(
          "loginFlow.commit",
          [null, CTX, submitted.session],
          { accountId: ACCOUNT },
        );
        assert.equal(committed, SESSION_KEY);

        await assertLogsClean(session, [TOKEN, PASSWORD, SSO_COOKIE, "sso-auth-code-1"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("submit: captcha triple is forwarded as headers when all three values are present", async () => {
  const state = {};
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, callTimeoutMs: 5000 },
      async (session) => {
        const submitted = await session.callMulti(
          "loginFlow.submit",
          [
            null,
            CTX,
            {
              username: USER,
              password: PASSWORD,
              extra: {
                captchaVerifyParam: "cap-param-1",
                sceneId: "scene-1",
                prefix: "pre-1",
              },
            },
          ],
          { accountId: ACCOUNT },
        );
        assert.equal(submitted.session.token, TOKEN);
        assert.equal(state.loginReq.headers.captchaverifyparam, "cap-param-1");
        assert.equal(state.loginReq.headers.sceneid, "scene-1");
        assert.equal(state.loginReq.headers.prefix, "pre-1");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("submit: stored credentials are used when input is empty; stored discoveryKey preserved", async () => {
  const state = {};
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        nowMs: NOW,
        callTimeoutMs: 5000,
        store: {
          secrets: {
            [CREDENTIAL_KEY]: {
              user: USER,
              password: PASSWORD,
              discoveryKey: "dk-existing",
            },
          },
        },
      },
      async (session) => {
        const submitted = await session.callMulti(
          "loginFlow.submit",
          [null, CTX, {}],
          { accountId: ACCOUNT },
        );
        assert.equal(submitted.hasKey, true);
        assert.equal(submitted.session.username, USER);
        assert.equal(
          decryptSecret(jsonBody(state.loginReq).password),
          `${USER}||${PASSWORD}${Math.floor(NOW / 1000)}`,
        );
        const storedCreds = await session.storeSecretsGet(CREDENTIAL_KEY);
        assert.deepEqual(storedCreds, {
          user: USER,
          password: PASSWORD,
          discoveryKey: "dk-existing",
        });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("submit failures: missing credentials, rejected login, captcha, missing cookie/code/token", async () => {
  // Missing credentials never reaches the network.
  await withPlugin({ nowMs: NOW, callTimeoutMs: 5000 }, async (session) => {
    await assert.rejects(
      () =>
        session.callMulti("loginFlow.submit", [null, CTX, {}], {
          accountId: ACCOUNT,
        }),
      /没有配置 intern-ai 的账号密码/,
    );
  });

  const cases = [
    {
      name: "login rejected (business code)",
      state: {
        loginReply: {
          status: 200,
          body: { success: false, msg: "密码错误", msgCode: "A0101" },
        },
      },
      match: /登录失败：请求被拒（A0101）：密码错误/,
    },
    {
      name: "human verification challenge",
      state: {
        loginReply: {
          status: 200,
          body: { success: false, msgCode: "B0501", msg: "human verification required" },
        },
      },
      match: /人机校验（B0501）/,
    },
    {
      name: "login 401",
      state: {
        loginReply: { status: 401, body: { msg: "unauthorized" } },
      },
      match: /登录失败：会话无效或没带对（HTTP 401）/,
    },
    {
      name: "login 429",
      state: {
        loginReply: { status: 429, body: { msg: "too many" } },
      },
      match: /登录失败：被限流了（HTTP 429）/,
    },
    {
      name: "missing session cookie",
      state: {
        loginReply: { status: 200, body: { success: true } },
      },
      match: /平台没有发回会话 cookie/,
    },
    {
      name: "missing auth code",
      state: {
        authReply: { status: 200, body: { data: {} } },
      },
      match: /换授权码失败/,
    },
    {
      name: "missing discovery token",
      state: {
        exchangeReply: { status: 200, body: { data: {} } },
      },
      match: /Discovery 子站换 token 失败/,
    },
  ];

  for (const tc of cases) {
    const state = { ...tc.state };
    const upstream = await loginUpstream(state);
    try {
      await withPlugin(
        { config: configFor(upstream), nowMs: NOW, callTimeoutMs: 5000 },
        async (session) => {
          await assert.rejects(
            () =>
              session.callMulti(
                "loginFlow.submit",
                [null, CTX, { username: USER, password: PASSWORD }],
                { accountId: ACCOUNT },
              ),
            tc.match,
            tc.name,
          );
          // A failed submit must not write a session.
          assert.equal(await session.storeSecretsGet(SESSION_KEY), null);
          await assertLogsClean(session, [TOKEN, PASSWORD, SSO_COOKIE]);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("importToken: saves the pasted token without network; preserves existing session metadata and key state", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const imported = await session.callMulti(
      "loginFlow.importToken",
      [null, CTX, TOKEN],
      { accountId: ACCOUNT },
    );
    assert.deepEqual(imported, {
      ok: true,
      message: "凭据已导入。账号上没有推理用的 API key，请在面板上填一把。",
      credentialId: SESSION_KEY,
      accountId: ACCOUNT,
    });
    assert.deepEqual(await session.storeSecretsGet(SESSION_KEY), {
      token: TOKEN,
      ssoUid: "sso-uid-from-token",
      obtainedAtMs: NOW,
      username: "",
    });
    await assertLogsClean(session, [TOKEN]);
  });

  // Existing session metadata (ssoUid/obtainedAtMs/username) survives a
  // re-import; an existing discoveryKey flips the message to "key ready".
  await withPlugin(
    {
      nowMs: NOW,
      store: {
        secrets: {
          [SESSION_KEY]: {
            token: "old-token",
            ssoUid: "old-uid",
            obtainedAtMs: 111,
            username: "old-user",
          },
          [CREDENTIAL_KEY]: {
            user: USER,
            password: PASSWORD,
            discoveryKey: "dk-existing",
          },
        },
      },
    },
    async (session) => {
      const imported = await session.callMulti(
        "loginFlow.importToken",
        [null, CTX, TOKEN],
        { accountId: ACCOUNT },
      );
      assert.equal(imported.message, "凭据已导入，推理用的 key 已就绪。");
      assert.deepEqual(await session.storeSecretsGet(SESSION_KEY), {
        token: TOKEN,
        ssoUid: "old-uid",
        obtainedAtMs: 111,
        username: "old-user",
      });
    },
  );
});

test("exchangeCode: code → Discovery token → session stored; key-ready message and failure", async () => {
  const state = {};
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW, callTimeoutMs: 5000 },
      async (session) => {
        const result = await session.callMulti(
          "loginFlow.exchangeCode",
          [null, CTX, "sso-auth-code-1"],
          { accountId: ACCOUNT },
        );
        assert.deepEqual(result, {
          ok: true,
          message: "凭据已更新。账号上没有推理用的 API key，请在面板上填一把。",
          credentialId: SESSION_KEY,
          accountId: ACCOUNT,
        });
        assert.deepEqual(jsonBody(state.exchangeReq), { code: "sso-auth-code-1" });
        assert.deepEqual(await session.storeSecretsGet(SESSION_KEY), {
          token: TOKEN,
          ssoUid: "sso-uid-from-token",
          obtainedAtMs: NOW,
          username: "",
        });
        await assertLogsClean(session, [TOKEN, "sso-auth-code-1"]);
      },
    );
  } finally {
    await upstream.close();
  }

  // With a discoveryKey already on the account, the message says key ready.
  const state2 = {};
  const upstream2 = await loginUpstream(state2);
  try {
    await withPlugin(
      {
        config: configFor(upstream2),
        nowMs: NOW,
        callTimeoutMs: 5000,
        store: {
          secrets: {
            [CREDENTIAL_KEY]: {
              user: USER,
              password: PASSWORD,
              discoveryKey: "dk-existing",
            },
          },
        },
      },
      async (session) => {
        const result = await session.callMulti(
          "loginFlow.exchangeCode",
          [null, CTX, "sso-auth-code-1"],
          { accountId: ACCOUNT },
        );
        assert.equal(result.message, "凭据已更新，推理用的 key 已就绪。");
      },
    );
  } finally {
    await upstream2.close();
  }

  // Exchange rejection surfaces the classified error and stores nothing.
  const state3 = {
    exchangeReply: { status: 200, body: { data: {} } },
  };
  const upstream3 = await loginUpstream(state3);
  try {
    await withPlugin(
      { config: configFor(upstream3), nowMs: NOW, callTimeoutMs: 5000 },
      async (session) => {
        await assert.rejects(
          () =>
            session.callMulti("loginFlow.exchangeCode", [null, CTX, "code-1"], {
              accountId: ACCOUNT,
            }),
          /Discovery 子站换 token 失败/,
        );
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);
      },
    );
  } finally {
    await upstream3.close();
  }
});
