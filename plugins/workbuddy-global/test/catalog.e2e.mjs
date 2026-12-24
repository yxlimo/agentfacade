import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, header, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-catalog-acct";
const ACCESS_TOKEN = "wb-global-access-sample-1";
const REFRESH_TOKEN = "wb-global-refresh-sample-1";
const DOMAIN = "www.workbuddy.ai";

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

const REMOTE_CONFIG = {
  data: {
    agents: [
      { name: "a", models: ["glm-5.3", "new-model", "codewise-x", "glm-5.1"] },
      { name: "b", models: ["glm-5.3", "new-model", "other-model"] },
    ],
    models: [
      {
        id: "new-model",
        name: "New Model",
        credits: "x0.42 credits",
        maxInputTokens: 123456,
        maxOutputTokens: 7777,
        supportsImages: true,
        supportsToolCall: true,
        supportsReasoning: true,
        reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high", canDisableThinking: true },
        temperature: 0.7,
        topP: 0.9,
      },
      { id: "glm-5.3", name: "GLM-5.3 Remote", credits: "x0.69 credits" },
    ],
  },
};

test("catalogRefresh: global publishes the curated remote catalog without the cn fallback table", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/v3/config") {
      return { status: 200, body: REMOTE_CONFIG };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const first = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.ok(Array.isArray(first));
        assert.deepEqual(
          first.map((m) => m.id),
          ["glm-5.3", "new-model"],
          "global publishes the curated fetched ids only (no cn fallback extras)",
        );
        const glm = first.find((m) => m.id === "glm-5.3");
        assert.deepEqual(glm, {
          id: "glm-5.3",
          displayName: "GLM-5.3 Remote 0.69×",
          reasoning: true,
          toolCall: true,
          contextWindow: 1000000,
          maxOutputTokens: 8192,
          effortOptions: ["low", "high", "max"],
          credits: 0.69,
        });
        const fresh = first.find((m) => m.id === "new-model");
        assert.deepEqual(fresh, {
          id: "new-model",
          displayName: "New Model 0.42×",
          reasoning: true,
          toolCall: true,
          contextWindow: 123456,
          maxOutputTokens: 7777,
          effortOptions: ["none", "low", "high"],
          credits: 0.42,
        });

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "GET");
        assert.equal(req.url, "/v3/config");
        assert.equal(header(req, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.equal(header(req, "x-user-id"), "u-wb");
        assert.equal(header(req, "x-domain"), DOMAIN);
        assert.equal(header(req, "user-agent"), "WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0");
        assert.equal(header(req, "x-agent-intent"), "craft");
        assert.equal(header(req, "x-agent-type"), "main");
        assert.equal(header(req, "x-agent-runtime"), "local-agent");
        assert.ok(header(req, "x-conversation-id").length > 0);
        assert.ok(header(req, "acp-connection-id").length > 0);

        const stored = await session.storeGet("workbuddy:catalog:global", ACCOUNT);
        assert.equal(stored.at, NOW);
        assert.equal(stored.models.length, 2);
        assert.equal(stored.models.find((m) => m.id === "glm-5.3").vision, false, "global glm-5.3 vision forced false in the internal row");

        // A fresh stored catalog is reused without hitting upstream again.
        const cached = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.deepEqual(
          cached.map((m) => m.id),
          ["glm-5.3", "new-model"],
        );
        assert.equal(upstream.requests.length, 1);

        // force bypasses the TTL and fetches again.
        const forced = await session.callMulti(
          "catalogRefresh",
          [{ accountId: ACCOUNT }, { force: true }],
          { accountId: ACCOUNT },
        );
        assert.equal(forced.length, 2);
        assert.equal(upstream.requests.length, 2);

        // models uses the plugin region, not the caller-supplied region.
        const models = await session.call("models", { region: "cn" });
        assert.deepEqual(
          models.map((m) => m.id),
          ["glm-5.3", "new-model"],
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("startup.ensure: present session hydrates the stored catalog; describe reports expiry", async () => {
  const storedModels = [
    {
      id: "glm-5.3",
      display_name: "Stored GLM",
      credits: 0.69,
      context: 1000000,
      maxOutput: 64000,
      vision: true,
      tools: true,
      reasoning: true,
      onlyReasoning: true,
      efforts: ["low", "high", "max"],
    },
  ];
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: {} };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: {
          [ACCOUNT]: {
            [`session:provider:${ACCOUNT}`]: seedSession(),
            "workbuddy:catalog:global": { models: storedModels, at: NOW },
          },
        },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const ensured = await session.call("startup.ensure", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(ensured, "present");
        assert.equal(calls, 0);
        const described = await session.call("startup.describe", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        assert.equal(described, "expires in 60 min");
        const models = await session.call("models", { region: "cn" });
        assert.equal(models.length, 1);
        assert.equal(models[0].displayName, "Stored GLM 0.69×", "stored catalog hydrated the published entry");
        await assert.rejects(
          () => session.call("startup.describe", { accountId: "nobody" }, { accountId: "nobody" }),
          /还没有登录 WorkBuddy（global 区域）/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("catalogRefresh: modelPromotions day/hour/expired pricing, custom: append and efforts derivation (global)", async () => {
  const remote = {
    data: {
      agents: [{ name: "cli", models: ["promo-day", "promo-hour", "promo-expired", "promo-factor", "reason-only", "deepseek-v4.1-flash"] }],
      models: [
        { id: "promo-day", name: "Promo Day", credits: "x0.5", supportsReasoning: false },
        { id: "promo-hour", name: "Promo Hour", credits: 0.8, supportsReasoning: false },
        { id: "promo-expired", name: "Promo Expired", credits: "0.90x", supportsReasoning: false },
        { id: "promo-factor", name: "Promo Factor", credits: 0.8, supportsReasoning: false },
        { id: "reason-only", name: "Reason Only", credits: null, supportsReasoning: true, reasoning: { effort: "medium" } },
        { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", credits: 0.11, supportsReasoning: true, onlyReasoning: true, reasoning: { supportedEfforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: true } },
        { id: "custom:mine", name: "Mine Custom", credits: "0.25x", maxInputTokens: 64000 },
      ],
      modelPromotions: [
        { kind: "discount", modelIds: ["promo-day"], schedule: { validFrom: "2023-11-01T00:00:00Z", validUntil: "2023-12-01T00:00:00Z" }, discount: { discountedCredits: "0.00x" } },
        { kind: "discount", modelIds: ["promo-hour"], schedule: { validFrom: "2023-11-01T00:00:00Z", validUntil: "2023-12-01T00:00:00Z", daily: [3] }, discount: { discountedCredits: "0.00x" } },
        { kind: "discount", modelIds: ["promo-expired"], schedule: { validFrom: "2023-10-01T00:00:00Z", validUntil: "2023-11-02T00:00:00Z" }, discount: { discountedCredits: "0.00x" } },
        { kind: "discount", modelIds: ["promo-factor"], schedule: { validFrom: "2023-11-01T00:00:00Z", validUntil: "2023-12-01T00:00:00Z" }, discount: { factor: 0.5 } },
      ],
    },
  };
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/v3/config") return { status: 200, body: remote };
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      { nowMs: NOW, store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession() } }, config: { WORKBUDDY_CHAT_BASE: upstream.url } },
      async (session) => {
        const published = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        const byId = new Map(published.map((m) => [m.id, m]));
        assert.equal(byId.get("promo-day").credits, 0);
        assert.ok(!("rateWas" in byId.get("promo-day")));
        assert.equal(byId.get("promo-hour").credits, 0.8);
        assert.equal(byId.get("promo-expired").credits, 0.9);
        assert.equal(byId.get("promo-factor").credits, 0.4);
        assert.deepEqual(byId.get("reason-only").effortOptions, ["none", "low", "medium", "high", "max"]);
        assert.deepEqual(byId.get("deepseek-v4.1-flash").effortOptions, ["none", "low", "high", "max"]);
        assert.equal(byId.get("custom:mine").credits, 0.25);
        const stored = await session.storeGet("workbuddy:catalog:global", ACCOUNT);
        assert.equal(stored.models.find((m) => m.id === "promo-day").rateWas, 0.5);
        assert.ok(!upstream.requests.some((r) => r.url.startsWith("/console/")));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("catalogRefresh: enterprise account appends custom models from the console endpoint (global)", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url === "/v3/config") {
      return { status: 200, body: { data: { agents: [{ name: "cli", models: ["glm-5.3"] }], models: [{ id: "glm-5.3", name: "GLM-5.3", credits: "x0.69 credits", supportsImages: true }] } } };
    }
    if (req.method === "GET" && req.url === "/console/enterprises/ent-edu/config/models") {
      return { status: 200, body: { data: [{ id: "custom:ent", name: "Ent Custom", credits: 0.11, maxInputTokens: 111000 }] } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession({ enterpriseId: "ent-edu", enterpriseName: "WorkBuddy 教育公益版" }) } },
        config: { WORKBUDDY_CHAT_BASE: upstream.url },
      },
      async (session) => {
        const published = await session.call("catalogRefresh", { accountId: ACCOUNT }, { accountId: ACCOUNT });
        const ent = published.find((m) => m.id === "custom:ent");
        assert.ok(ent);
        assert.equal(ent.credits, 0.11);
        const consoleReq = upstream.requests.find((r) => r.url.startsWith("/console/enterprises/"));
        assert.equal(header(consoleReq, "x-enterprise-id"), "ent-edu");
        assert.equal(header(consoleReq, "x-tenant-id"), "ent-edu");
        const stored = await session.storeGet("workbuddy:catalog:global", ACCOUNT);
        assert.equal(stored.models.find((m) => m.id === "glm-5.3").vision, false, "global glm-5.3 vision forced false despite supportsImages:true");
      },
    );
  } finally {
    await upstream.close();
  }
});
