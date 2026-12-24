import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { NOW, withPlugin } from "./harness.mjs";

test("manifest/capabilities: China WorkBuddy pins cn region, endpoints and allowlist", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    assert.equal(session.plugin.id, "workbuddy-cn");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.api, "^1");
    assert.equal(m.version, "1.0.0");
    assert.equal(m.kind, "workbuddy");
    assert.equal(m.label, "WorkBuddy（中国区）");
    assert.equal(m.login, "browser");
    assert.equal(m.inferWith, "session");
    assert.deepEqual(m.regions, ["cn"]);
    assert.deepEqual(m.policies, ["single", "fallback"]);
    assert.equal(m.defaultBaseUrl, "https://copilot.tencent.com");
    for (const host of [
      "copilot.tencent.com",
      "*.copilot.qq.com",
      "*.sso.copilot.tencent.com",
      "*.sso.codebuddy.cn",
      "www.workbuddy.cn",
      "www.codebuddy.cn",
    ]) {
      assert.ok(m.allowedHosts.includes(host), `allowedHosts missing ${host}`);
    }
    for (const host of ["www.workbuddy.ai", "www.codebuddy.ai"]) {
      assert.ok(!m.allowedHosts.includes(host), `cn plugin must not allow ${host}`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "WORKBUDDY_", group: "workbuddy" }]);
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    assert.ok(session.plugin.path.endsWith("plugins/workbuddy-cn"));
  });
});

test("standalone repo root: index.js imports no sibling plugin", async () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.ok(!/from\s+["']\.\.\//.test(src), "index.js must not import outside the plugin directory");
  assert.ok(!/from\s+["'][^"']*workbuddy-global/.test(src), "index.js must not import workbuddy-global");
});

test("models: China catalog is the 40-model fallback table even with region=global", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const models = await session.call("models", { region: "global" });
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 40);
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes("balanced-model"));
    assert.ok(ids.includes("glm-5.3"));
    assert.ok(!ids.includes("glm-5.1"), "broken model must be filtered");
    assert.ok(!ids.includes("lite"), "non-chat alias must be filtered");
    assert.ok(!ids.some((id) => id.startsWith("codewise-")), "non-chat prefix must be filtered");
    for (const id of [
      "auto",
      "hy4-preview-f",
      "glm-5v-turbo",
      "kimi-k3.1-pro-highspeed",
      "kimi-k2.7",
      "kimi-k2.6",
      "minimax-m3",
      "deepseek-v4.1-flash-sg",
    ]) {
      assert.ok(ids.includes(id), `cn fallback missing ${id}`);
    }
    assert.equal(models.find((m) => m.id === "auto").contextWindow, 168000);
    assert.equal(models.find((m) => m.id === "kimi-k3.1-pro-highspeed").maxOutputTokens, 32000);
    assert.deepEqual(models.find((m) => m.id === "kimi-k3.1-pro-highspeed").effortOptions, ["low", "high", "max"]);
    assert.equal(models.find((m) => m.id === "deepseek-v4.1-flash-sg").credits, 0.03);
    assert.deepEqual(models.find((m) => m.id === "deepseek-v4.1-flash").effortOptions, ["none", "low", "high", "max"]);

    assert.deepEqual(models.find((m) => m.id === "glm-5.3"), {
      id: "glm-5.3",
      displayName: "GLM-5.3 0.69×",
      reasoning: true,
      toolCall: true,
      contextWindow: 1000000,
      maxOutputTokens: 64000,
      effortOptions: ["low", "high", "max"],
      credits: 0.69,
    });

    const r1 = models.find((m) => m.id === "deepseek-r1-0528");
    assert.equal(r1.displayName, "deepseek-r1");
    assert.equal(r1.credits, undefined, "null credits are omitted, not zero");
    assert.equal(r1.reasoning, false);
    assert.equal(r1.toolCall, false);
    assert.equal(r1.contextWindow, 96000);
    assert.equal(r1.maxOutputTokens, 8192);
    assert.equal(r1.effortOptions, undefined);

    const hy3 = models.find((m) => m.id === "hy3");
    assert.equal(hy3.displayName, "Hy3 免费");
    assert.equal(hy3.credits, 0);
  });
});
