import assert from "node:assert/strict";
import { test } from "node:test";
import { startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "zc-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;

function initReply(overrides = {}) {
  return {
    status: 200,
    body: {
      code: 0,
      data: {
        flow_id: "flow-1",
        poll_token: "poll-token-1",
        authorize_url: "https://zcode.z.ai/login?flow=1",
        expires_at: 1797379200,
        ...overrides,
      },
    },
  };
}

test("loginFlow.begin：浏览器登录 init 请求形状与票据", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/api/v1/oauth/cli/init") {
      return initReply();
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );
        assert.equal(ticket.method, "browser");
        assert.equal(ticket.authorizationUrl, "https://zcode.z.ai/login?flow=1");
        assert.equal(ticket.userCode, "");
        assert.equal(ticket.expiresAtMs, 1797379200000);
        assert.equal(ticket.state.login.flowId, "flow-1");
        assert.equal(ticket.state.login.pollToken, "poll-token-1");
        assert.equal(
          ticket.state.login.authorizeUrl,
          "https://zcode.z.ai/login?flow=1",
        );
        assert.equal(ticket.state.login.expiresAtMs, 1797379200000);

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/api/v1/oauth/cli/init");
        assert.equal(req.headers["content-type"], "application/json");
        assert.equal(req.headers.accept, "application/json");
        assert.match(req.headers.authorization, /^Bearer [0-9a-f]{64}$/);
        assert.equal(req.headers["user-agent"], "ZCode/4.2.0");
        for (const name of [
          "x-device-mid",
          "x-zcode-app-version",
          "x-title",
          "x-platform",
          "x-os-category",
          "x-release-channel",
          "x-client-language",
          "x-client-timezone",
          "x-zcode-agent",
          "x-zcode-session-type",
          "x-request-id",
          "x-zcode-trace-id",
          "x-query-id",
          "x-session-id",
        ]) {
          assert.equal(req.headers[name], undefined, `init must not send ${name}`);
        }
        assert.deepEqual(JSON.parse(req.body), { provider: "bigmodel" });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.begin：init 失败给出 HTTP 状态与原文摘要", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 500,
    body: "boom",
  }));
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, nowMs: NOW },
      async (session) => {
        await assert.rejects(
          () =>
            session.callMulti(
              "loginFlow.begin",
              [null, { accountId: ACCOUNT }],
              { accountId: ACCOUNT },
            ),
          /ZCode 登录发起失败（HTTP 500）/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.poll pending → approved，commit 才落库", async () => {
  let polls = 0;
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/api/v1/oauth/cli/init") {
      return initReply();
    }
    if (req.method === "GET" && req.url === "/api/v1/oauth/cli/poll/flow-1") {
      polls += 1;
      if (polls === 1) return { status: 200, body: { code: 0, data: { status: "pending" } } };
      return {
        status: 200,
        body: {
          code: 0,
          data: {
            status: "ready",
            token: "zc-token-fake",
            zai: { access_token: "zc-access-fake" },
            user: { user_id: "u-1" },
            provider: "zai",
          },
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );

        const pending = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: ACCOUNT }, ticket],
          { accountId: ACCOUNT },
        );
        assert.equal(pending.state, "pending");
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);

        const approved = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: ACCOUNT }, ticket],
          { accountId: ACCOUNT },
        );
        assert.equal(approved.state, "approved");
        const s = approved.session;
        assert.equal(s.token, "zc-token-fake");
        assert.equal(s.accessToken, "zc-access-fake");
        assert.equal(s.userId, "u-1");
        assert.equal(s.provider, "zai");
        assert.equal(s.generation, 1);
        assert.equal(s.loginAtMs, NOW);
        assert.equal(s.expiresAtMs, NOW + 7 * 24 * 3600 * 1000);
        assert.equal(typeof s.deviceId, "string");
        assert.ok(s.deviceId.length > 0);
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);

        const pollReqs = upstream.requests.filter(
          (r) => r.url === "/api/v1/oauth/cli/poll/flow-1",
        );
        assert.equal(pollReqs.length, 2);
        for (const r of pollReqs) {
          assert.equal(r.headers.accept, "application/json");
          assert.equal(r.headers.authorization, "Bearer poll-token-1");
          assert.equal(r.headers["user-agent"], "ZCode/4.2.0");
          assert.equal(r.method, "GET");
          assert.equal(r.headers["x-zcode-app-version"], undefined);
          assert.equal(r.headers["x-title"], undefined);
          assert.equal(r.headers["x-device-mid"], undefined);
          assert.equal(r.headers["x-request-id"], undefined);
        }

        const key = await session.callMulti(
          "loginFlow.commit",
          [null, { accountId: ACCOUNT }, s],
          { accountId: ACCOUNT },
        );
        assert.equal(key, SESSION_KEY);
        const saved = await session.storeSecretsGet(SESSION_KEY);
        assert.equal(saved.token, "zc-token-fake");
        assert.equal(saved.deviceId, s.deviceId);

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes("zc-token-fake"), false);
        assert.equal(logs.includes("poll-token-1"), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.poll：failed / expired / ready 缺 token", async () => {
  let next = { code: 0, data: { status: "pending" } };
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/api/v1/oauth/cli/init") return initReply();
    return { status: 200, body: next };
  });
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );
        const poll = () =>
          session.callMulti(
            "loginFlow.poll",
            [null, { accountId: ACCOUNT }, ticket],
            { accountId: ACCOUNT },
          );

        next = { code: 0, data: { status: "failed" }, msg: "登录被拒绝" };
        const failed = await poll();
        assert.equal(failed.state, "failed");
        assert.equal(failed.message, "登录被拒绝");

        next = { code: 0, data: { status: "expired" } };
        const expired = await poll();
        assert.equal(expired.state, "expired");
        assert.equal(expired.message, "登录窗口过期了");

        next = { code: 0, data: { status: "ready" } };
        const noToken = await poll();
        assert.equal(noToken.state, "failed");
        assert.equal(noToken.message, "ZCode 说登录好了，但没有给 token");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow：同一账号两次登录 deviceId 稳定，init/poll 符合参考契约", async () => {
  let flows = 0;
  let polls = 0;
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/api/v1/oauth/cli/init") {
      flows += 1;
      return initReply({ flow_id: `flow-${flows}`, poll_token: `poll-token-${flows}` });
    }
    if (req.method === "GET" && req.url.startsWith("/api/v1/oauth/cli/poll/flow-")) {
      polls += 1;
      return {
        status: 200,
        body: {
          code: 0,
          data: {
            status: "ready",
            token: `zc-token-fake-${polls}`,
            user: { user_id: `u-${polls}` },
          },
        },
      };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, nowMs: NOW },
      async (session) => {
        const loginOnce = async () => {
          const ticket = await session.callMulti(
            "loginFlow.begin",
            [null, { accountId: ACCOUNT }],
            { accountId: ACCOUNT },
          );
          return session.callMulti(
            "loginFlow.poll",
            [null, { accountId: ACCOUNT }, ticket],
            { accountId: ACCOUNT },
          );
        };

        const first = await loginOnce();
        assert.equal(first.state, "approved");
        const second = await loginOnce();
        assert.equal(second.state, "approved");
        assert.match(
          first.session.deviceId,
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        assert.equal(second.session.deviceId, first.session.deviceId);

        const inits = upstream.requests.filter((r) => r.url === "/api/v1/oauth/cli/init");
        assert.equal(inits.length, 2);
        for (const req of inits) {
          assert.equal(req.method, "POST");
          assert.match(req.headers.authorization, /^Bearer [0-9a-f]{64}$/);
          assert.equal(req.headers["user-agent"], "ZCode/4.2.0");
          assert.equal(req.headers["x-device-mid"], undefined);
          assert.deepEqual(JSON.parse(req.body), { provider: "bigmodel" });
        }
        const pollReqs = upstream.requests.filter((r) => r.url.startsWith("/api/v1/oauth/cli/poll/"));
        assert.equal(pollReqs.length, 2);
        for (const req of pollReqs) {
          assert.equal(req.method, "GET");
          assert.equal(req.headers["user-agent"], "ZCode/4.2.0");
          assert.equal(req.headers["x-device-mid"], undefined);
        }
      },
    );
  } finally {
    await upstream.close();
  }
});
