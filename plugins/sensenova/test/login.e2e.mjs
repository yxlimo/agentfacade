// plugins/sensenova/test/login.e2e.mjs — password login flow (begin / submit
// / commit) against a 127.0.0.1 fake upstream: OAuth2 entry hop → IAM login
// challenge → consent redirect chain (cookie carry) → auth code → token
// exchange, plus stored-credential fallback, hasKey reporting, and error
// mapping. The session is only written to the store on commit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { withPlugin, startFakeUpstream, assertLogsClean } from "./harness.mjs";

const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const CTX = { accountId: "sn-acct", id: "sn-acct", platform: "sensenova", kind: "openai" };
const ACCESS = "sn-access-token-not-real";
const REFRESH = "sn-refresh-token-not-real";
const USER = "alice";
const PASSWORD = "pw-not-real-123";


function sha256Base64Url(text) {
  return createHash("sha256").update(text).digest("base64url");
}

test("password login: begin → submit (full 4-step chain) → commit writes session", async () => {
  const state = {
    platform: "",
    challenge: "",
    authQuery: null,
    iamBody: null,
    tokenBody: null,
    authorizeCookies: [],
  };
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/oauth2/auth") {
      const q = new URL(req.url, "http://127.0.0.1").searchParams;
      state.challenge = q.get("code_challenge");
      state.authQuery = Object.fromEntries(q.entries());
      return {
        status: 302,
        headers: {
          location: `${state.platform}/oauth2/authorize?login_challenge=lc-1`,
          "set-cookie": "sna_sess=s1; Path=/",
        },
        body: "",
      };
    }
    if (path === "/iam/authn/v1/auth/nova/login") {
      state.iamBody = JSON.parse(req.body || "{}");
      return {
        status: 200,
        body: { redirect: `${state.platform}/oauth2/authorize?login_challenge=lc-1&from=iam` },
      };
    }
    if (path === "/oauth2/authorize") {
      state.authorizeCookies.push(req.headers.cookie ?? "");
      return {
        status: 302,
        headers: { location: `${state.platform}/oauth2/callback?code=SNA-AUTH-CODE&state=st` },
        body: "",
      };
    }
    if (path === "/oauth2/token") {
      state.tokenBody = Object.fromEntries(new URLSearchParams(req.body));
      return {
        status: 200,
        body: {
          access_token: ACCESS,
          refresh_token: REFRESH,
          expires_in: 3600,
          token_type: "Bearer",
        },
      };
    }
    return { status: 404, body: { message: "unexpected_path", path: req.url } };
  });
  state.platform = upstream.url;
  try {
    await withPlugin(
      {
        config: {
          SENSENOVA_PLATFORM_BASE: upstream.url,
          SENSENOVA_IAM_BASE: upstream.url,
        },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "sn-acct",
        });
        assert.equal(begin.method, "password");
        assert.equal(begin.authorizationUrl, "");
        assert.equal(begin.userCode, "");
        assert.equal(begin.expiresAtMs, NOW + 5 * 60_000);
        assert.match(begin.message, /填写账号与密码/);

        const submitted = await session.callMulti(
          "loginFlow.submit",
          [null, CTX, { username: USER, password: PASSWORD }],
          { accountId: "sn-acct" },
        );
        assert.equal(submitted.hasKey, false);
        assert.equal(submitted.session.accessToken, ACCESS);
        assert.equal(submitted.session.refreshToken, REFRESH);
        assert.equal(submitted.session.expiresAtMs, NOW + 3600 * 1000);
        assert.equal(submitted.session.obtainedAtMs, NOW);
        assert.equal(submitted.session.username, USER);
        assert.equal(submitted.session.cookie, "sna_sess=s1");
        // not persisted until commit
        assert.equal(await session.storeSecretsGet("session:provider:sn-acct"), null);

        // Step 1: OAuth2 entry query shape
        assert.equal(state.authQuery.client_id, "nova");
        assert.equal(state.authQuery.response_type, "code");
        assert.equal(state.authQuery.code_challenge_method, "S256");
        assert.equal(state.authQuery.redirect_uri, upstream.url);
        assert.equal(state.authQuery.scope, "openid offline offline_access");
        assert.equal(state.authQuery.lang, "zh-CN");
        assert.ok(state.authQuery.state.length > 0);

        // Step 2: IAM login body carries challenge + plaintext password flag
        assert.deepEqual(state.iamBody, {
          username: USER,
          password: PASSWORD,
          challenge: "lc-1",
          is_encrypt: false,
        });

        // Step 3: consent hop carries the cookie jar
        assert.equal(state.authorizeCookies.length, 1);
        assert.equal(state.authorizeCookies[0], "sna_sess=s1");

        // Step 4: token exchange with PKCE verifier matching the challenge
        assert.equal(state.tokenBody.grant_type, "authorization_code");
        assert.equal(state.tokenBody.client_id, "nova");
        assert.equal(state.tokenBody.code, "SNA-AUTH-CODE");
        assert.equal(state.tokenBody.redirect_uri, upstream.url);
        assert.equal(state.tokenBody.state, state.authQuery.state);
        assert.ok(state.tokenBody.code_verifier.length >= 40);
        assert.equal(sha256Base64Url(state.tokenBody.code_verifier), state.challenge);

        const credentialId = await session.callMulti(
          "loginFlow.commit",
          [null, CTX, submitted],
          { accountId: "sn-acct" },
        );
        assert.equal(credentialId, "session:provider:sn-acct");
        const stored = await session.storeSecretsGet("session:provider:sn-acct");
        assert.equal(stored.accessToken, ACCESS);
        assert.equal(stored.refreshToken, REFRESH);
        assert.equal(stored.username, USER);
        assert.equal(stored.cookie, "sna_sess=s1");
        // credential record: password is never retained by the panel path
        const cred = await session.storeSecretsGet("key:provider:sn-acct:account");
        assert.deepEqual(cred, { user: USER, password: "", apiKey: null });

        await assertLogsClean(session, [ACCESS, REFRESH, PASSWORD]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("password login: stored credentials are used when input empty; apiKey preserved", async () => {
  const state = { platform: "", challenge: "", iamBody: null, tokenBody: null, authorizeCookies: [] };
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/oauth2/auth") {
      const q = new URL(req.url, "http://127.0.0.1").searchParams;
      state.challenge = q.get("code_challenge");
      return {
        status: 302,
        headers: { location: `${state.platform}/oauth2/authorize?login_challenge=lc-9` },
        body: "",
      };
    }
    if (path === "/iam/authn/v1/auth/nova/login") {
      state.iamBody = JSON.parse(req.body || "{}");
      return { status: 200, body: { redirect: `${state.platform}/oauth2/authorize?login_challenge=lc-9` } };
    }
    if (path === "/oauth2/authorize") {
      state.authorizeCookies.push(req.headers.cookie ?? "");
      return {
        status: 302,
        headers: { location: `${state.platform}/oauth2/callback?code=CODE-2` },
        body: "",
      };
    }
    if (path === "/oauth2/token") {
      state.tokenBody = Object.fromEntries(new URLSearchParams(req.body));
      return {
        status: 200,
        body: { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 },
      };
    }
    return { status: 404, body: { message: "unexpected_path" } };
  });
  state.platform = upstream.url;
  try {
    await withPlugin(
      {
        config: {
          SENSENOVA_PLATFORM_BASE: upstream.url + "/",
          SENSENOVA_IAM_BASE: upstream.url + "/",
        },
        nowMs: NOW,
        callTimeoutMs: 5000,
        store: {
          secrets: {
            "key:provider:sn-acct:account": {
              user: "bob",
              password: "stored-pw-not-real",
              apiKey: "sk-user-key",
            },
          },
        },
      },
      async (session) => {
        const submitted = await session.callMulti("loginFlow.submit", [null, CTX, {}], {
          accountId: "sn-acct",
        });
        assert.equal(submitted.hasKey, true);
        assert.equal(submitted.session.username, "bob");
        assert.equal(state.iamBody.username, "bob");
        assert.equal(state.iamBody.password, "stored-pw-not-real");
        assert.equal(state.iamBody.challenge, "lc-9");
        assert.equal(state.tokenBody.code, "CODE-2");

        await session.callMulti("loginFlow.commit", [null, CTX, submitted], {
          accountId: "sn-acct",
        });
        const cred = await session.storeSecretsGet("key:provider:sn-acct:account");
        assert.deepEqual(cred, { user: "bob", password: "", apiKey: "sk-user-key" });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("password login failures: missing creds, IAM rejection, missing redirect/code", async () => {
  const state = { platform: "", noLocation: false, iamStatus: 0, noCode: false };
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/oauth2/auth") {
      if (state.noLocation) return { status: 200, body: "ok" };
      return {
        status: 302,
        headers: { location: `${state.platform}/oauth2/authorize?login_challenge=lc-2` },
        body: "",
      };
    }
    if (path === "/iam/authn/v1/auth/nova/login") {
      if (state.iamStatus === 403) return { status: 403, body: { message: "bad creds" } };
      if (state.iamStatus === 200) return { status: 200, body: {} };
      return {
        status: 200,
        body: { redirect: `${state.platform}/oauth2/authorize?login_challenge=lc-2` },
      };
    }
    if (path === "/oauth2/authorize") {
      if (state.noCode) return { status: 200, body: "done" };
      return {
        status: 302,
        headers: { location: `${state.platform}/oauth2/callback?code=CODE-3` },
        body: "",
      };
    }
    if (path === "/oauth2/token") {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    return { status: 404, body: {} };
  });
  state.platform = upstream.url;
  try {
    await withPlugin(
      {
        config: { SENSENOVA_PLATFORM_BASE: upstream.url, SENSENOVA_IAM_BASE: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        await assert.rejects(
          session.callMulti("loginFlow.submit", [null, CTX, {}], { accountId: "sn-acct" }),
          /没有配置 SenseNova 的账号密码/,
        );

        state.iamStatus = 403;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "sn-acct" },
          ),
          /登录失败：没有权限（HTTP 403）：bad creds/,
        );

        state.iamStatus = 200;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "sn-acct" },
          ),
          /身份服务没有返回继续登录的地址/,
        );

        state.iamStatus = 0;
        state.noLocation = true;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "sn-acct" },
          ),
          /OAuth2 的入口没有给出跳转地址/,
        );

        state.noLocation = false;
        state.noCode = true;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "sn-acct" },
          ),
          /走完登录流程没有拿到授权码/,
        );

        state.noCode = false;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "sn-acct" },
          ),
          /换 token 失败/,
        );

        // nothing was stored along any failed attempt
        assert.equal(await session.storeSecretsGet("session:provider:sn-acct"), null);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("importToken: pasted browser cookie goes through OAuth2 authorization to tokens", async () => {
  const state = { authCookie: "", tokenBody: null };
  const upstream = await startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/oauth2/auth") {
      const q = new URL(req.url, "http://127.0.0.1").searchParams;
      state.authCookie = req.headers.cookie ?? "";
      return {
        status: 302,
        headers: {
          location: `${upstream.url}/oauth2/callback?code=SNA-COOKIE-CODE&state=${q.get("state") ?? ""}`,
        },
        body: "",
      };
    }
    if (path === "/oauth2/token" && req.method === "POST") {
      state.tokenBody = Object.fromEntries(new URLSearchParams(req.body));
      return {
        status: 200,
        body: {
          access_token: ACCESS,
          refresh_token: REFRESH,
          expires_in: 3600,
          token_type: "Bearer",
        },
      };
    }
    return { status: 404, body: { error: "unexpected", path } };
  });
  try {
    await withPlugin(
      {
        config: {
          SENSENOVA_PLATFORM_BASE: upstream.url,
          SENSENOVA_IAM_BASE: upstream.url,
        },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const out = await session.callMulti(
          "loginFlow.importToken",
          [null, CTX, "sna_sess=s1; oauth2=abc"],
          { accountId: "sn-acct" },
        );
        assert.deepEqual(out, {
          ok: true,
          message: "Cookie 已导入。",
          credentialId: "session:provider:sn-acct",
          accountId: "sn-acct",
        });
        assert.equal(state.authCookie, "sna_sess=s1; oauth2=abc");
        assert.equal(state.tokenBody.code, "SNA-COOKIE-CODE");
        assert.ok(String(state.tokenBody.code_verifier ?? "").length > 0);
        const stored = await session.storeSecretsGet("session:provider:sn-acct");
        assert.equal(stored.accessToken, ACCESS);
        assert.equal(stored.refreshToken, REFRESH);
        assert.match(stored.cookie, /sna_sess=s1/);
        await assertLogsClean(session, [ACCESS, REFRESH, "sna_sess=s1"]);
      },
    );
  } finally {
    await upstream.close();
  }
});
