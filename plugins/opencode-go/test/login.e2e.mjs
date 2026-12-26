import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixtureJson,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "og-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;

function configFor(upstream) {
  return {
    OPENCODE_GO_DEVICE_CODE_URL: `${upstream.url}/console/auth/device/code`,
    OPENCODE_GO_DEVICE_TOKEN_URL: `${upstream.url}/console/auth/device/token`,
    OPENCODE_GO_STATUS_URL: `${upstream.url}/console/api/go/status`,
  };
}

test("loginFlow.begin：device code 请求形状与票据", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/console/auth/device/code") {
      return { status: 200, body: fixtureJson("device-code.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );

        assert.equal(ticket.method, "device");
        assert.equal(ticket.userCode, "OG-CODE-1");
        assert.equal(
          ticket.authorizationUrl,
          "https://opencode.ai/console/device?user_code=OG-CODE-1&client_id=opencode-cli",
        );
        assert.equal(ticket.expiresAtMs, NOW + 600_000);
        assert.equal(ticket.state.auth.deviceCode, "og-dev-1");

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/console/auth/device/code");
        assert.equal(req.headers["user-agent"], "opencode/cli");
        assert.equal(req.headers.accept, "application/json");
        assert.match(req.headers["content-type"], /application\/x-www-form-urlencoded/);
        const form = new URLSearchParams(req.body);
        assert.equal(form.get("client_id"), "opencode-cli");
        assert.equal(form.get("supports_org_scope"), "true");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.begin：相对 verification_uri_complete 按配置端点 origin 绝对化", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      device_code: "og-dev-rel",
      user_code: "OG-CODE-1",
      verification_uri_complete:
        "/console/device?user_code=OG-CODE-1&client_id=opencode-cli",
      expires_in: 300,
      interval: 5,
    },
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );
        assert.equal(
          ticket.authorizationUrl,
          `${upstream.url}/console/device?user_code=OG-CODE-1&client_id=opencode-cli`,
        );
        assert.equal(ticket.expiresAtMs, NOW + 300_000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.poll 单轮 pending → approved，commit 才落库", async () => {
  let tokenCalls = 0;
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/console/auth/device/code") {
      return { status: 200, body: fixtureJson("device-code.json") };
    }
    if (req.method === "POST" && req.url === "/console/auth/device/token") {
      tokenCalls += 1;
      if (tokenCalls === 1) {
        return { status: 400, body: { error: "authorization_pending" } };
      }
      return { status: 200, body: fixtureJson("token-approved.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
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
        assert.equal(
          await session.storeSecretsGet(SESSION_KEY),
          null,
          "poll 本身不落 store",
        );

        const approved = await session.callMulti(
          "loginFlow.poll",
          [null, { accountId: ACCOUNT }, ticket],
          { accountId: ACCOUNT },
        );
        assert.equal(approved.state, "approved");
        assert.equal(approved.session.accessToken, "og-at-fake");
        assert.equal(approved.session.refreshToken, "og-rt-fake");
        assert.equal(approved.session.orgId, "org-fake");
        assert.equal(approved.session.clientId, "opencode-cli");
        assert.equal(approved.session.generation, 1);
        assert.equal(approved.session.loginAtMs, NOW);
        assert.equal(approved.session.refreshedAtMs, NOW);
        assert.equal(approved.session.expiresAtMs, NOW + 3600_000);
        assert.equal(await session.storeSecretsGet(SESSION_KEY), null);

        const tokenReqs = upstream.requests.filter(
          (r) => r.url === "/console/auth/device/token",
        );
        assert.equal(tokenReqs.length, 2);
        for (const r of tokenReqs) {
          const form = new URLSearchParams(r.body);
          assert.equal(
            form.get("grant_type"),
            "urn:ietf:params:oauth:grant-type:device_code",
          );
          assert.equal(form.get("device_code"), "og-dev-1");
          assert.equal(form.get("client_id"), "opencode-cli");
        }

        const key = await session.callMulti(
          "loginFlow.commit",
          [null, { accountId: ACCOUNT }, approved.session],
          { accountId: ACCOUNT },
        );
        assert.equal(key, SESSION_KEY);
        const saved = await session.storeSecretsGet(SESSION_KEY);
        assert.equal(saved.accessToken, "og-at-fake");
        assert.equal(saved.refreshToken, "og-rt-fake");
        assert.equal(saved.orgId, "org-fake");
        assert.equal(saved.clientId, "opencode-cli");

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes("og-at-fake"), false);
        assert.equal(logs.includes("og-rt-fake"), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("loginFlow.poll：RFC 8628 错误码映射（slow_down/expired_token/access_denied）", async () => {
  const cases = [
    ["slow_down", "pending", /放慢/],
    ["expired_token", "expired", /超时/],
    ["access_denied", "failed", /拒绝/],
  ];
  for (const [error, expected, messageRe] of cases) {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.url === "/console/auth/device/code") {
        return { status: 200, body: fixtureJson("device-code.json") };
      }
      return { status: 400, body: { error } };
    });
    try {
      await withPlugin(
        { config: configFor(upstream), nowMs: NOW },
        async (session) => {
          const ticket = await session.callMulti(
            "loginFlow.begin",
            [null, { accountId: ACCOUNT }],
            { accountId: ACCOUNT },
          );
          const r = await session.callMulti(
            "loginFlow.poll",
            [null, { accountId: ACCOUNT }, ticket],
            { accountId: ACCOUNT },
          );
          assert.equal(r.state, expected, `error=${error}`);
          if (messageRe) assert.match(r.message, messageRe);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("loginFlow.poll：未知服务端错误拒绝并带明确原因", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/console/auth/device/code") {
      return { status: 200, body: fixtureJson("device-code.json") };
    }
    return { status: 500, body: { error: "server_error" } };
  });
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, { accountId: ACCOUNT }],
          { accountId: ACCOUNT },
        );
        await assert.rejects(
          () =>
            session.callMulti(
              "loginFlow.poll",
              [null, { accountId: ACCOUNT }, ticket],
              { accountId: ACCOUNT },
            ),
          /轮询被服务端拒绝/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});
