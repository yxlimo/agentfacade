import assert from "node:assert/strict";
import { test } from "node:test";
import { NOW, PLATFORMS, header, otherPlatform, platformConfig, platformCtx, startFakeUpstream, withPlugin } from "./harness.mjs";

const ACCOUNT = "wb-catalog-acct";

function seedSession(P, overrides = {}) {
  return {
    accessToken: P.accessToken,
    refreshToken: P.refreshToken,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: P.domain,
    region: P.slot,
    kind: P.kind,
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

for (const P of PLATFORMS) {
  const other = otherPlatform(P);
  const isCn = P.slot === "cn";

  test(`catalogRefresh [kind=${P.kind}]: remote config updates known fields; publish shape follows the slot`, async () => {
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
          store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const first = await session.call("catalogRefresh", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          assert.ok(Array.isArray(first));
          if (isCn) {
            assert.equal(first.length, 17, "cn publishes 16 fallback models plus the fetched out-of-table new model");
            assert.equal(first.at(-1).id, "new-model", "fetched out-of-table model is appended after the fallback table");
            assert.ok(!first.some((m) => m.id === "codewise-x"));
            assert.ok(!first.some((m) => m.id === "glm-5.1"));
          } else {
            assert.deepEqual(
              first.map((m) => m.id),
              ["glm-5.3", "new-model"],
              "global publishes the curated fetched ids only (no cn fallback extras)",
            );
          }
          const glm = first.find((m) => m.id === "glm-5.3");
          if (isCn) {
            assert.equal(glm.displayName, "GLM-5.3 Remote 0.69×");
            assert.equal(glm.credits, 0.69);
            assert.equal(glm.contextWindow, 1000000);
            assert.equal(glm.maxOutputTokens, 8192);
            assert.deepEqual(glm.effortOptions, ["low", "high", "max"]);
          } else {
            assert.deepEqual(glm, {
              id: "glm-5.3",
              displayName: "GLM-5.3 Remote 0.69×",
              reasoning: true,
              toolCall: true,
              contextWindow: 1000000,
              maxOutputTokens: 8192,
              effortOptions: ["low", "high", "max"],
              credits: 0.69,
              billing: { mode: "multiplier", credits: 0.69 },
              modalitiesInput: ["text"],
              modalitiesOutput: ["text"],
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
              billing: { mode: "multiplier", credits: 0.42 },
              modalitiesInput: ["text", "image"],
              modalitiesOutput: ["text"],
            });
          }

          assert.equal(upstream.requests.length, 1);
          const req = upstream.requests[0];
          assert.equal(req.method, "GET");
          assert.equal(req.url, "/v3/config");
          assert.equal(header(req, "authorization"), `Bearer ${P.accessToken}`);
          assert.equal(header(req, "user-agent"), P.mainUa);
          assert.equal(header(req, "x-agent-type"), "main");
          assert.equal(header(req, "x-agent-runtime"), "local-agent");
          assert.equal(header(req, "x-agent-intent"), "craft");
          assert.ok(header(req, "x-conversation-id").length > 0);
          assert.ok(header(req, "acp-connection-id").length > 0);

          const stored = await session.storeGet(P.catalogKey, ACCOUNT);
          assert.equal(stored.at, NOW);
          if (isCn) {
            assert.equal(stored.models.length, 17, "stored catalog keeps the curated remote extra");
            assert.ok(stored.models.some((m) => m.id === "new-model"));
          } else {
            assert.equal(stored.models.length, 2);
            assert.equal(stored.models.find((m) => m.id === "glm-5.3").vision, false, "global glm-5.3 vision forced false in the internal row");
          }

          // A fresh stored catalog is reused without hitting upstream again.
          const cached = await session.call("catalogRefresh", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          if (isCn) {
            assert.equal(cached.length, 17);
          } else {
            assert.deepEqual(
              cached.map((m) => m.id),
              ["glm-5.3", "new-model"],
            );
          }
          assert.equal(upstream.requests.length, 1);

          // force bypasses the TTL and fetches again.
          const forced = await session.callMulti(
            "catalogRefresh",
            [platformCtx(P, ACCOUNT), { force: true }],
            { accountId: ACCOUNT },
          );
          assert.equal(forced.length, isCn ? 17 : 2);
          assert.equal(upstream.requests.length, 2);

          // models follows the platform face (kind), not a caller-supplied legacy region.
          const models = await session.call("models", { ...platformCtx(P, ACCOUNT), region: other.slot });
          if (isCn) {
            assert.equal(models.length, 17);
            assert.equal(models.find((m) => m.id === "glm-5.3").displayName, "GLM-5.3 Remote 0.69×");
          } else {
            assert.deepEqual(
              models.map((m) => m.id),
              ["glm-5.3", "new-model"],
            );
          }
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`startup.ensure [kind=${P.kind}]: present session hydrates the stored catalog; describe reports expiry`, async () => {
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
              [`session:provider:${ACCOUNT}`]: seedSession(P),
              [P.catalogKey]: { models: storedModels, at: NOW },
            },
          },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const ensured = await session.call("startup.ensure", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          assert.equal(ensured, "present");
          assert.equal(calls, 0);
          const described = await session.call("startup.describe", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          assert.equal(described, "expires in 60 min");
          const models = await session.call("models", { ...platformCtx(P, ACCOUNT), region: other.slot });
          if (isCn) {
            assert.equal(models.length, 16);
            assert.equal(
              models.find((m) => m.id === "glm-5.3").displayName,
              "Stored GLM 0.69×",
              "stored catalog hydrated the published fallback entry",
            );
          } else {
            assert.equal(models.length, 1);
            assert.equal(models[0].displayName, "Stored GLM 0.69×", "stored catalog hydrated the published entry");
          }
          await assert.rejects(
            () => session.call("startup.describe", platformCtx(P, "nobody"), { accountId: "nobody" }),
            new RegExp(`还没有登录 WorkBuddy（${P.slot} 区域）`),
          );
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`catalogRefresh [kind=${P.kind}]: modelPromotions day/hour/expired pricing, custom: append and efforts derivation`, async () => {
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
        { nowMs: NOW, store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } }, config: platformConfig(P, upstream.url) },
        async (session) => {
          const published = await session.call("catalogRefresh", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          const byId = new Map(published.map((m) => [m.id, m]));
          assert.equal(byId.get("promo-day").credits, 0, "whole-day discountedCredits 0.00x -> credits 0");
          assert.equal(byId.get("promo-day").displayName, "Promo Day 免费");
          assert.ok(!("rateWas" in byId.get("promo-day")), "rateWas must not leak to the published catalog shape");
          assert.equal(byId.get("promo-hour").credits, 0.8, "hourly promotion keeps full price, never free");
          assert.equal(byId.get("promo-expired").credits, 0.9, "expired promotion does not apply (0.90x parses to 0.9)");
          assert.equal(byId.get("promo-factor").credits, 0.4, "whole-day factor 0.5 on base 0.8 -> credits 0.4");
          assert.deepEqual(byId.get("reason-only").effortOptions, ["none", "low", "medium", "high", "max"]);
          assert.deepEqual(byId.get("deepseek-v4.1-flash").effortOptions, ["none", "low", "high", "max"]);
          assert.equal(byId.get("custom:mine").credits, 0.25);
          assert.equal(byId.get("custom:mine").contextWindow, 64000);
          assert.ok(published.map((m) => m.id).indexOf("custom:mine") > published.map((m) => m.id).indexOf("promo-day"), "custom: appended after cli models");
          const stored = await session.storeGet(P.catalogKey, ACCOUNT);
          assert.equal(stored.models.find((m) => m.id === "promo-day").rateWas, 0.5, "internal row keeps rateWas at the pre-discount price");
          assert.ok(!upstream.requests.some((r) => r.url.startsWith("/console/")), "personal account must not call the enterprise console models endpoint");
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`catalogRefresh enterprise [kind=${P.kind}]: enterprise account appends custom models from the console endpoint`, async () => {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "GET" && req.url === "/v3/config") {
        return { status: 200, body: { data: { agents: [{ name: "cli", models: ["glm-5.3"] }], models: [{ id: "glm-5.3", name: "GLM-5.3", credits: isCn ? 0.69 : "x0.69 credits", supportsImages: true }] } } };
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
          store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P, { enterpriseId: "ent-edu", enterpriseName: "WorkBuddy 教育公益版" }) } },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const published = await session.call("catalogRefresh", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          const ent = published.find((m) => m.id === "custom:ent");
          assert.ok(ent, "console custom model must be published for the enterprise account");
          assert.equal(ent.credits, 0.11);
          assert.equal(ent.contextWindow, 111000);
          const consoleReq = upstream.requests.find((r) => r.url.startsWith("/console/enterprises/"));
          assert.ok(consoleReq);
          assert.equal(header(consoleReq, "x-enterprise-id"), "ent-edu");
          assert.equal(header(consoleReq, "x-tenant-id"), "ent-edu");
          if (!isCn) {
            const stored = await session.storeGet(P.catalogKey, ACCOUNT);
            assert.equal(stored.models.find((m) => m.id === "glm-5.3").vision, false, "global glm-5.3 vision forced false despite supportsImages:true");
          }
        },
      );
    } finally {
      await upstream.close();
    }
  });
  test(`models [kind=${P.kind}]: remote credits publish billing and modalities; null-credit rows omit both`, async () => {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "GET" && req.url === "/v3/config") {
        return {
          status: 200,
          body: {
            data: {
              agents: [{ name: "cli", models: ["glm-5.3", "priced-vision", "priced-text"] }],
              models: [
                { id: "glm-5.3", name: "GLM-5.3 Remote", credits: "x0.69 credits", supportsImages: true },
                { id: "priced-vision", name: "Priced Vision", credits: 0.25, supportsImages: true },
                { id: "priced-text", name: "Priced Text", credits: null, supportsImages: false },
              ],
            },
          },
        };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        {
          nowMs: NOW,
          store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } },
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const refreshed = await session.call("catalogRefresh", platformCtx(P, ACCOUNT), { accountId: ACCOUNT });
          const models = await session.call("models", { ...platformCtx(P, ACCOUNT), region: other.slot });
          assert.deepEqual(models, refreshed, "models publishes the refreshed catalog verbatim");

          const byId = new Map(models.map((m) => [m.id, m]));
          const glm = byId.get("glm-5.3");
          assert.equal(glm.credits, 0.69);
          assert.deepEqual(glm.billing, { mode: "multiplier", credits: 0.69 });
          assert.deepEqual(glm.modalitiesInput, isCn ? ["text", "image"] : ["text"]);
          assert.deepEqual(glm.modalitiesOutput, ["text"]);

          const vision = byId.get("priced-vision");
          assert.equal(vision.credits, 0.25);
          assert.deepEqual(vision.billing, { mode: "multiplier", credits: 0.25 });
          assert.deepEqual(vision.modalitiesInput, ["text", "image"]);
          assert.deepEqual(vision.modalitiesOutput, ["text"]);

          const unpriced = byId.get("priced-text");
          assert.equal(unpriced.credits, undefined, "null credits are omitted from the published row");
          assert.equal(unpriced.billing, undefined, "null credits carry no billing block");
          assert.deepEqual(unpriced.modalitiesInput, ["text"]);
          assert.deepEqual(unpriced.modalitiesOutput, ["text"]);
          assert.equal(upstream.requests.length, 1);
        },
      );
    } finally {
      await upstream.close();
    }
  });

}
