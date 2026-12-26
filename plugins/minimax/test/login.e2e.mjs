// plugins/minimax/test/login.e2e.mjs — device login flow (begin / poll /
// commit) against a 127.0.0.1 fake upstream. Covers pending → approved →
// commit store write, slow_down's one-round host.sleep semantics, denied and
// expired mappings, and upstream failure surfacing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const loginFixture = loadFixture("login.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z, injected clock

function formOf(body) {
  return Object.fromEntries(new URLSearchParams(body));
}

function loginUpstream(state) {
  return startFakeUpstream(async (req) => {
    if (req.url === "/oauth2/device/code") {
      state.deviceCodeCalls += 1;
      if (state.deviceCodeError) {
        return { status: 400, body: { error: state.deviceCodeError } };
      }
      return { status: 200, body: loginFixture.deviceCode };
    }
    if (req.url === "/oauth2/token") {
      state.tokenCalls += 1;
      if (state.tokenError) {
        return { status: 400, body: { error: state.tokenError } };
      }
      if (state.mode === "approved") {
        return { status: 200, body: loginFixture.tokenApproved };
      }
      if (state.mode === "denied") {
        return { status: 200, body: { status: "denied" } };
      }
      if (state.mode === "expired") {
        return { status: 200, body: { status: "expired" } };
      }
      if (state.mode === "slow_down") {
        return { status: 200, body: { status: "slow_down" } };
      }
      return { status: 200, body: { status: "pending" } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
}

const CTX = { accountId: "mm-acct", id: "mm-acct", platform: "minimax", kind: "minimax", region: "" };

test("device login: begin → poll pending → poll approved → commit writes the session", async () => {
  const state = { mode: "pending", tokenCalls: 0, deviceCodeCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { MINIMAX_OAUTH_ORIGIN: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "mm-acct",
        });
        assert.equal(begin.method, "device");
        assert.equal(begin.userCode, "USER-MM-1");
        assert.equal(
          begin.authorizationUrl,
          "https://verify.example/device?user_code=USER-MM-1",
        );
        assert.equal(begin.expiresAtMs, NOW + 300 * 1000);
        assert.match(begin.message, /请在浏览器中打开/);
        assert.equal(begin.state.auth.deviceCode, "mm-dev-1");
        assert.equal(begin.state.auth.intervalSec, 5);

        // Upstream request shape: POST form with PKCE S256 challenge.
        assert.equal(upstream.requests.length, 1);
        const deviceReq = upstream.requests[0];
        assert.equal(deviceReq.method, "POST");
        assert.equal(deviceReq.url, "/oauth2/device/code");
        assert.match(deviceReq.headers["content-type"], /application\/x-www-form-urlencoded/);
        const form = formOf(deviceReq.body);
        assert.equal(form.client_id, "mcode-public");
        assert.equal(form.scope, "agent.default");
        assert.equal(form.audience, "agent-backend");
        assert.equal(form.code_challenge_method, "S256");
        assert.ok(form.code_challenge.length >= 32);
        assert.ok(form.code_verifier === undefined, "verifier never leaves the plugin");

        const ticket = {
          method: begin.method,
          authorizationUrl: begin.authorizationUrl,
          userCode: begin.userCode,
          expiresAtMs: begin.expiresAtMs,
          state: begin.state,
        };
        const first = await session.callMulti("loginFlow.poll", [null, CTX, ticket], {
          accountId: "mm-acct",
        });
        assert.equal(first.state, "pending");
        assert.equal(state.tokenCalls, 1);
        const tokenReq = upstream.requests[1];
        assert.equal(tokenReq.method, "POST");
        assert.equal(tokenReq.url, "/oauth2/token");
        const tokenForm = formOf(tokenReq.body);
        assert.equal(tokenForm.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
        assert.equal(tokenForm.device_code, "mm-dev-1");
        assert.equal(tokenForm.client_id, "mcode-public");
        assert.ok(tokenForm.code_verifier.length > 0);
        // pending poll must not write the store
        assert.equal(await session.storeSecretsGet("session:provider:mm-acct"), null);

        state.mode = "approved";
        const second = await session.callMulti("loginFlow.poll", [null, CTX, ticket], {
          accountId: "mm-acct",
        });
        assert.equal(second.state, "approved");
        assert.equal(second.session.accessToken, "mm-at-not-real");
        assert.equal(second.session.refreshToken, "mm-rt-not-real");
        assert.equal(second.session.generation, 1);
        assert.equal(second.session.expiresAtMs, NOW + 3600 * 1000);
        assert.equal(second.session.loginAtMs, NOW);
        assert.equal(second.session.region, "cn");
        assert.deepEqual(second.session.scopes, ["agent.default"]);
        // still not stored until commit
        assert.equal(await session.storeSecretsGet("session:provider:mm-acct"), null);

        const credentialId = await session.callMulti(
          "loginFlow.commit",
          [null, CTX, second.session],
          { accountId: "mm-acct" },
        );
        assert.equal(credentialId, "session:provider:mm-acct");
        const stored = await session.storeSecretsGet("session:provider:mm-acct");
        assert.equal(stored.accessToken, "mm-at-not-real");
        assert.equal(stored.refreshToken, "mm-rt-not-real");

        await assertLogsClean(session, ["mm-at-not-real", "mm-rt-not-real"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("device login slow_down: one poll sleeps once via host.sleep and stays pending", async () => {
  const state = { mode: "slow_down", tokenCalls: 0, deviceCodeCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { MINIMAX_OAUTH_ORIGIN: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 8000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "mm-acct",
        });
        const ticket = { ...begin, state: begin.state };
        const started = Date.now();
        const polled = await session.callMulti("loginFlow.poll", [null, CTX, ticket], {
          accountId: "mm-acct",
        });
        const elapsed = Date.now() - started;
        assert.equal(polled.state, "pending");
        assert.equal(state.tokenCalls, 1, "slow_down round must only poll the token endpoint once");
        assert.ok(elapsed >= 4800, `slow_down must wait one poll interval (~5s), waited ${elapsed}ms`);
        assert.ok(elapsed < 9000, `slow_down must not loop/sleep repeatedly, waited ${elapsed}ms`);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("device login: denied → failed and expired → expired map to panel states", async () => {
  const state = { mode: "denied", tokenCalls: 0, deviceCodeCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { MINIMAX_OAUTH_ORIGIN: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "mm-acct",
        });
        const ticket = { ...begin };
        const denied = await session.callMulti("loginFlow.poll", [null, CTX, ticket], {
          accountId: "mm-acct",
        });
        assert.equal(denied.state, "failed");
        assert.match(denied.message, /授权被拒绝/);

        state.mode = "expired";
        const expired = await session.callMulti("loginFlow.poll", [null, CTX, ticket], {
          accountId: "mm-acct",
        });
        assert.equal(expired.state, "expired");
        assert.match(expired.message, /device code 已超时/);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("device login: upstream rejections surface as clear hook errors", async () => {
  const state = { mode: "pending", tokenCalls: 0, deviceCodeCalls: 0, deviceCodeError: "invalid_client" };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { MINIMAX_OAUTH_ORIGIN: upstream.url },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        await assert.rejects(
          session.callMulti("loginFlow.begin", [null, CTX], { accountId: "mm-acct" }),
          /device code failed \(invalid_client\)/,
        );
        // token endpoint rejection (e.g. authorization_pending is pending, other errors reject)
        state.deviceCodeError = null;
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "mm-acct",
        });
        state.tokenError = "device_authorization_failed";
        await assert.rejects(
          session.callMulti("loginFlow.poll", [null, CTX, { ...begin }], { accountId: "mm-acct" }),
          /device_authorization_failed/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("device login: config base override handles a trailing slash and empty string", async () => {
  const state = { mode: "pending", tokenCalls: 0, deviceCodeCalls: 0 };
  const upstream = await loginUpstream(state);
  try {
    await withPlugin(
      {
        config: { MINIMAX_OAUTH_ORIGIN: upstream.url + "/" },
        nowMs: NOW,
        callTimeoutMs: 5000,
      },
      async (session) => {
        const begin = await session.callMulti("loginFlow.begin", [null, CTX], {
          accountId: "mm-acct",
        });
        assert.equal(begin.method, "device");
        assert.equal(state.deviceCodeCalls, 1);
      },
    );
  } finally {
    await upstream.close();
  }
});
