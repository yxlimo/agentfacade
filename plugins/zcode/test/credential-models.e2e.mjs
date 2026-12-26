import assert from "node:assert/strict";
import { test } from "node:test";
import { startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "zc-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;

function sessionWith(overrides = {}) {
  return {
    token: "zc-token-fake",
    userId: "user-fake",
    provider: "zai",
    deviceId: "device-fake",
    generation: 1,
    loginAtMs: NOW - 1000,
    expiresAtMs: NOW + 3600_000,
    ...overrides,
  };
}

function storeWith(session) {
  return { secrets: { [SESSION_KEY]: session } };
}

test("catalogRefresh：无会话时公布默认三条目录（可重复调用、无落盘）", async () => {
  await withPlugin({}, async (session) => {
    const models = await session.call(
      "catalogRefresh",
      { accountId: ACCOUNT },
      { accountId: ACCOUNT },
    );
    const again = await session.callMulti(
      "catalogRefresh",
      [{ accountId: ACCOUNT }, { force: true }],
      { accountId: ACCOUNT },
    );
    assert.deepEqual(again, models);
    assert.deepEqual(models, [
      {
        id: "GLM-5.3",
        displayName: "GLM-5.3",
        reasoning: true,
        toolCall: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        effortOptions: ["low", "high", "max"],
        modalitiesInput: ["text"],
        modalitiesOutput: ["text"],
      },
      {
        id: "GLM-5.3-Flash",
        displayName: "GLM-5.3-Flash",
        reasoning: true,
        toolCall: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        effortOptions: ["low", "high", "max"],
        modalitiesInput: ["text"],
        modalitiesOutput: ["text"],
      },
      {
        id: "GLM-5.4",
        displayName: "GLM-5.4",
        reasoning: true,
        toolCall: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        modalitiesInput: ["text"],
        modalitiesOutput: ["text"],
      },
    ]);
    assert.equal(await session.storeAccountGet("models:zcode", ACCOUNT), null);
  });
});

test("catalogRefresh：按账号额度桶 capabilities 过滤且跨账号不串权益", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      code: 0,
      data: {
        balances: [
          {
            show_name: "Start Plan",
            capabilities: ["model:glm-5.3", "model:glm-5.4"],
            total_units: 10,
            used_units: 0,
            remaining_units: 10,
          },
        ],
        plans: [],
      },
    },
  }));
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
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
        const models = await session.call(
          "catalogRefresh",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(
          models.map((m) => m.id),
          ["GLM-5.3", "GLM-5.4"],
        );
        const others = await session.call(
          "catalogRefresh",
          { accountId: "other-acct" },
          { accountId: "other-acct" },
        );
        assert.equal(others.length, 3, "stateless hook does not leak the other account's entitlements");
        const again = await session.call(
          "catalogRefresh",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(again, models, "repeated calls return the same filtered catalogue");
        assert.ok(upstream.requests.length >= 2, "catalogRefresh asks upstream for the account's balance");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("credential.test / refresh：有效、过期、未登录与无刷新通道", async () => {
  await withPlugin(
    { store: { secrets: { [SESSION_KEY]: sessionWith() } }, nowMs: NOW },
    async (session) => {
      const ok = await session.call(
        "credential.test",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.deepEqual(ok, { ok: true, message: "可用" });

      const refresh = await session.call(
        "credential.refresh",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.deepEqual(refresh, {
        ok: false,
        message: "ZCode 的令牌没有刷新通道，过期后需要重新登录",
        generation: 0,
      });
    },
  );

  await withPlugin(
    {
      store: {
        secrets: {
          [SESSION_KEY]: sessionWith({ expiresAtMs: NOW - 1000 }),
        },
      },
      nowMs: NOW,
    },
    async (session) => {
      const expired = await session.call(
        "credential.test",
        { accountId: ACCOUNT },
        { accountId: ACCOUNT },
      );
      assert.deepEqual(expired, {
        ok: false,
        message: "令牌已过期，需要重新登录",
      });
    },
  );

  await withPlugin({ nowMs: NOW }, async (session) => {
    const missing = await session.call(
      "credential.test",
      { accountId: ACCOUNT },
      { accountId: ACCOUNT },
    );
    assert.deepEqual(missing, { ok: false, message: "未登录 ZCode" });
  });
});
