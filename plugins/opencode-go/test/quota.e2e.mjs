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

function sessionWith(overrides = {}) {
  return {
    schemaVersion: 1,
    clientId: "opencode-cli",
    accessToken: "og-at-fake",
    refreshToken: "og-rt-fake",
    tokenType: "Bearer",
    expiresAtMs: NOW + 3600_000,
    generation: 1,
    loginAtMs: NOW,
    refreshedAtMs: NOW,
    orgId: "org-fake",
    ...overrides,
  };
}

function storeWith(session) {
  return { secrets: { [SESSION_KEY]: session } };
}

function configFor(upstream) {
  return {
    OPENCODE_GO_DEVICE_CODE_URL: `${upstream.url}/console/auth/device/code`,
    OPENCODE_GO_DEVICE_TOKEN_URL: `${upstream.url}/console/auth/device/token`,
    OPENCODE_GO_STATUS_URL: `${upstream.url}/console/api/go/status`,
  };
}

test("quotaProbe：三窗百分比与 resetsAt 毫秒，出站头与状态端点", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/console/api/go/status") {
      return { status: 200, body: fixtureJson("go-status.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(sessionWith()),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT, platform: "opencode-go" },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(probe.views.length, 1);
        assert.equal(probe.views[0].upstreamId, "opencode-go");
        assert.equal(probe.views[0].accountId, ACCOUNT);

        const windows = probe.views[0].tokenPlan.windows;
        assert.equal(windows.length, 3);
        assert.deepEqual(windows[0], {
          label: "5 小时",
          kind: "interval",
          remainingPercent: 93,
          resetsAt: Date.parse("2026-12-15T14:00:00.000Z"),
        });
        assert.deepEqual(windows[1], {
          label: "本周",
          kind: "weekly",
          remainingPercent: 75,
          resetsAt: Date.parse("2026-12-21T00:00:00.000Z"),
        });
        assert.deepEqual(windows[2], {
          label: "本月",
          kind: "monthly",
          remainingPercent: 70,
          resetsAt: Date.parse("2027-01-01T00:00:00.000Z"),
        });

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, "/console/api/go/status");
        assert.equal(
          req.headers.authorization,
          `Bearer ${sessionWith().accessToken}`,
        );
        assert.equal(req.headers["x-org-id"], "org-fake");
        assert.equal(req.headers["user-agent"], "opencode/cli");
        assert.equal(req.headers.accept, "application/json");

        const logs = JSON.stringify(await session.logs());
        assert.equal(logs.includes("og-at-fake"), false);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：无会话 missing 且不发请求", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("go-status.json"),
  }));
  try {
    await withPlugin(
      { config: configFor(upstream), nowMs: NOW },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: "nope" },
          { accountId: "nope" },
        );
        assert.equal(probe.state, "missing");
        assert.deepEqual(probe.views, []);
        assert.equal(upstream.requests.length, 0);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：401 unauthorized、403 blocked 透传 required_scope、503 unknown", async () => {
  const cases = [
    {
      status: 401,
      body: { error: "unauthorized" },
      expect: "unauthorized",
      match: /重新登录/,
    },
    {
      status: 403,
      body: { error: "missing_scope", details: { required_scope: "usage:read" } },
      expect: "blocked",
      match: /usage:read/,
    },
    {
      status: 503,
      body: { error: "unavailable" },
      expect: "unknown",
      match: /HTTP 503/,
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async () => ({
      status: tc.status,
      body: tc.body,
    }));
    try {
      await withPlugin(
        {
          config: configFor(upstream),
          store: storeWith(sessionWith()),
          nowMs: NOW,
        },
        async (session) => {
          const probe = await session.call(
            "quotaProbe",
            { accountId: ACCOUNT },
            { accountId: ACCOUNT },
          );
          assert.equal(probe.state, tc.expect, `HTTP ${tc.status}`);
          assert.match(probe.message, tc.match);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});

test("quotaProbe：429 rate_limited 且 recoverAt 按 retry-after", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 429,
    headers: { "retry-after": "30" },
    body: { error: "rate_limited" },
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(sessionWith()),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "rate_limited");
        assert.equal(probe.recoverAt, NOW + 30_000);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("quotaProbe：orgId 缺失 unknown 且不发请求；limit 0 跳过该窗", async () => {
  const sessionNoOrg = sessionWith();
  delete sessionNoOrg.orgId;
  const upstreamNoOrg = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("go-status.json"),
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstreamNoOrg),
        store: storeWith(sessionNoOrg),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "unknown");
        assert.match(probe.message, /orgId/);
        assert.equal(upstreamNoOrg.requests.length, 0);
      },
    );
  } finally {
    await upstreamNoOrg.close();
  }

  const zeroLimit = {
    access: {
      meters: {
        fiveHour: {
          usedMicroCents: 5,
          limitMicroCents: 0,
          resetsAt: "2026-12-15T14:00:00.000Z",
        },
        week: {
          usedMicroCents: 10,
          limitMicroCents: 100,
          resetsAt: "2026-12-21T00:00:00.000Z",
        },
      },
    },
  };
  const upstreamZero = await startFakeUpstream(async () => ({
    status: 200,
    body: zeroLimit,
  }));
  try {
    await withPlugin(
      {
        config: configFor(upstreamZero),
        store: storeWith(sessionWith()),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        const windows = probe.views[0].tokenPlan.windows;
        assert.equal(windows.length, 1);
        assert.equal(windows[0].label, "本周");
        assert.equal(windows[0].kind, "weekly");
        assert.equal(windows[0].remainingPercent, 90);
      },
    );
  } finally {
    await upstreamZero.close();
  }
});

test("quotaProbe：access 过期先 refresh 一次再探测；刷新失败 unauthorized", async () => {
  const expired = sessionWith({
    accessToken: "og-old",
    refreshToken: "og-rt-1",
    expiresAtMs: NOW - 1000,
  });
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url === "/console/auth/device/token") {
      const form = new URLSearchParams(req.body);
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "og-rt-1");
      assert.equal(form.get("client_id"), "opencode-cli");
      return {
        status: 200,
        body: {
          access_token: "og-new",
          refresh_token: "og-rt-2",
          expires_in: 3600,
          org_id: "org-fake",
        },
      };
    }
    if (req.url === "/console/api/go/status") {
      return { status: 200, body: fixtureJson("go-status.json") };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: configFor(upstream),
        store: storeWith(expired),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "ok");
        assert.equal(upstream.requests.length, 2);
        assert.equal(
          upstream.requests[1].headers.authorization,
          `Bearer ${"og-new"}`,
        );
        const saved = await session.storeSecretsGet(SESSION_KEY);
        assert.equal(saved.accessToken, "og-new");
        assert.equal(saved.refreshToken, "og-rt-2");
        assert.equal(saved.generation, 2);
        assert.equal(saved.orgId, "org-fake");
        assert.equal(saved.refreshedAtMs, NOW);
      },
    );
  } finally {
    await upstream.close();
  }

  const upstreamFail = await startFakeUpstream(async (req) => {
    if (req.url === "/console/auth/device/token") {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    return { status: 500, body: { error: "should_not_reach_status" } };
  });
  try {
    await withPlugin(
      {
        config: configFor(upstreamFail),
        store: storeWith(expired),
        nowMs: NOW,
      },
      async (session) => {
        const probe = await session.call(
          "quotaProbe",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(probe.state, "unauthorized");
        assert.equal(upstreamFail.requests.length, 1);
      },
    );
  } finally {
    await upstreamFail.close();
  }
});

test("quotaProbe：宿主 fetch 抛错不 reject，归 unknown 且日志不含 token", async () => {
  await withPlugin(
    {
      config: {
        OPENCODE_GO_DEVICE_CODE_URL: "http://127.0.0.1:1/code",
        OPENCODE_GO_DEVICE_TOKEN_URL: "http://127.0.0.1:1/token",
        OPENCODE_GO_STATUS_URL: "http://127.0.0.1:1/status",
      },
      store: storeWith(sessionWith()),
      nowMs: NOW,
    },
    async (session) => {
      const probe = await session.call(
        "quotaProbe",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.equal(probe.state, "unknown");
      assert.match(probe.message, /查询 OpenCode Go 额度时抛出异常/);

      const logs = JSON.stringify(await session.logs());
      assert.equal(logs.includes("og-at-fake"), false);
      assert.equal(logs.includes("og-rt-fake"), false);
    },
  );
});
