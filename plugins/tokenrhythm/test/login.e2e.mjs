// plugins/tokenrhythm/test/login.e2e.mjs — password login flow (begin /
// submit / commit) against a 127.0.0.1 fake upstream: POST /api/auth/login
// cookie exchange, session expiry TTL, credential remember semantics, and
// failure mapping. The session is only written to the store on commit;
// credentials are written during submit with password retention rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const loginFixture = loadFixture("login.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const CTX = { accountId: "tr-acct", id: "tr-acct", platform: "tokenrhythm", kind: "openai" };
const SESSION_COOKIE = "tr_session=tr-session-fake-1";
const PASSWORD = "tr-pw-not-real";

function loginUpstream(state) {
  return startFakeUpstream(async (req) => {
    if (req.url === "/api/auth/login" && req.method === "POST") {
      state.loginCalls += 1;
      if (state.status) return { status: state.status, body: { message: state.message ?? "bad" } };
      if (state.noCookie) return { status: 200, body: loginFixture.body };
      return {
        status: 200,
        headers: { "set-cookie": loginFixture.setCookie },
        body: loginFixture.body,
      };
    }
    return { status: 404, body: { message: "unexpected_path", path: req.url } };
  });
}

test("password login: begin → submit → commit; session saved only on commit", async () => {
  const state = { loginCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "tr-acct",
        });
        assert.equal(begin.method, "password");
        assert.equal(begin.authorizationUrl, "");
        assert.equal(begin.userCode, "");
        assert.equal(begin.expiresAtMs, NOW + 5 * 60_000);
        assert.match(begin.message, /填写账号与密码/);

        const submitted = await session.callMulti(
          "loginFlow.submit",
          [null, CTX, { username: "tr-user", password: PASSWORD }],
          { accountId: "tr-acct" },
        );
        assert.equal(submitted.accountId, "tr-acct");
        assert.equal(submitted.cookie, SESSION_COOKIE);
        assert.equal(submitted.csrf, "");
        assert.equal(submitted.userId, "u-1");
        assert.equal(submitted.name, "Tester");
        assert.equal(submitted.obtainedAtMs, NOW);
        assert.equal(submitted.expiresAtMs, NOW + 30 * 24 * 3600 * 1000);
        // session not persisted until commit
        assert.equal(await session.storeSecretsGet("session:provider:tr-acct"), null);
        // credentials persisted during submit (remember defaults to true)
        const cred = await session.storeSecretsGet("key:provider:tr-acct:account");
        assert.deepEqual(cred, {
          account: "tr-user",
          password: PASSWORD,
          apiKey: null,
        });

        assert.equal(state.loginCalls, 1);
        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/api/auth/login");
        assert.match(req.headers["content-type"], /application\/json/);
        assert.equal(req.headers.accept, "application/json");
        assert.deepEqual(JSON.parse(req.body), { account: "tr-user", password: PASSWORD });

        const credentialId = await session.callMulti(
          "loginFlow.commit",
          [null, CTX, submitted],
          { accountId: "tr-acct" },
        );
        assert.equal(credentialId, "session:provider:tr-acct");
        const stored = await session.storeSecretsGet("session:provider:tr-acct");
        assert.equal(stored.cookie, SESSION_COOKIE);
        assert.equal(stored.expiresAtMs, NOW + 30 * 24 * 3600 * 1000);
        assert.equal(stored.accountId, "tr-acct");

        await assertLogsClean(session, [SESSION_COOKIE, PASSWORD, "tr-session-fake-1"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("password login: remember=false keeps the stored password; apiKey preserved", async () => {
  const state = { loginCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url + "/" },
        nowMs: NOW,
        callTimeoutMs: 5000,
        store: {
          secrets: {
            "key:provider:tr-acct:account": {
              account: "old-user",
              password: "stored-password-not-real",
              apiKey: "sk-tr-key",
            },
          },
        },
      },
      async (session) => {
        const submitted = await session.callMulti(
          "loginFlow.submit",
          [null, CTX, { username: "new-user", password: "new-password", extra: { remember: "false" } }],
          { accountId: "tr-acct" },
        );
        assert.equal(submitted.userId, "u-1");
        const cred = await session.storeSecretsGet("key:provider:tr-acct:account");
        assert.deepEqual(cred, {
          account: "new-user",
          password: "stored-password-not-real",
          apiKey: "sk-tr-key",
        });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("password login failures: HTTP error and missing cookie", async () => {
  const state = { loginCalls: 0, status: 401, noCookie: false };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { TOKENRHYTHM_API_BASE: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "tr-acct" },
          ),
          /登录失败（HTTP 401）/,
        );
        assert.equal(await session.storeSecretsGet("key:provider:tr-acct:account"), null);

        state.status = 200;
        state.noCookie = true;
        await assert.rejects(
          session.callMulti(
            "loginFlow.submit",
            [null, CTX, { username: "u", password: "p" }],
            { accountId: "tr-acct" },
          ),
          /登录没有拿到会话 cookie/,
        );

        // commit is the only write point for the session: without a prior
        // submit nothing was stored yet
        assert.equal(await session.storeSecretsGet("session:provider:tr-acct"), null);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("importToken: pasted cookie saved as session without network", async () => {
  await withPlugin(
    { nowMs: NOW, callTimeoutMs: 5000 },
    async (session) => {
      const out = await session.callMulti(
        "loginFlow.importToken",
        [null, CTX, "Cookie: tr_session=tr-session-fake-9; tr_csrf=csrf-9; other=1"],
        { accountId: "tr-acct" },
      );
      assert.deepEqual(out, {
        ok: true,
        message: "Cookie 已导入。",
        credentialId: "session:provider:tr-acct",
        accountId: "tr-acct",
      });
      const stored = await session.storeSecretsGet("session:provider:tr-acct");
      assert.equal(stored.cookie, "tr_session=tr-session-fake-9; tr_csrf=csrf-9; other=1");
      assert.equal(stored.csrf, "csrf-9");
      assert.equal(stored.expiresAtMs, NOW + 30 * 24 * 3600 * 1000);
      await assertLogsClean(session, ["tr-session-fake-9", "csrf-9"]);
    },
  );
  await withPlugin(
    { nowMs: NOW, callTimeoutMs: 5000 },
    async (session) => {
      await assert.rejects(
        () =>
          session.callMulti(
            "loginFlow.importToken",
            [null, CTX, "foo=bar"],
            { accountId: "tr-acct" },
          ),
        /没有 tr_session/,
      );
      assert.equal(await session.storeSecretsGet("session:provider:tr-acct"), null);
    },
  );
});
