import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { NOW, withPlugin } from "./harness.mjs";

test("manifest/capabilities: Global WorkBuddy pins global region, endpoints and allowlist", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    assert.equal(session.plugin.id, "workbuddy-global");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.api, "^1");
    assert.equal(m.version, "1.0.0");
    assert.equal(m.kind, "workbuddy");
    assert.equal(m.label, "WorkBuddy（国际区）");
    assert.equal(m.login, "browser");
    assert.equal(m.inferWith, "session");
    assert.deepEqual(m.regions, ["global"]);
    assert.deepEqual(m.policies, ["single", "fallback"]);
    assert.equal(m.defaultBaseUrl, "https://www.workbuddy.ai");
    for (const host of [
      "copilot.tencent.com",
      "*.copilot.qq.com",
      "*.sso.copilot.tencent.com",
      "*.sso.codebuddy.cn",
      "www.workbuddy.ai",
      "www.codebuddy.ai",
    ]) {
      assert.ok(m.allowedHosts.includes(host), `allowedHosts missing ${host}`);
    }
    for (const host of ["www.workbuddy.cn", "www.codebuddy.cn"]) {
      assert.ok(!m.allowedHosts.includes(host), `global plugin must not allow ${host}`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "WORKBUDDY_", group: "workbuddy" }]);
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    assert.ok(session.plugin.path.endsWith("plugins/workbuddy-global"));
  });
});

test("standalone repo root: index.js and impl.js import no sibling plugin", async () => {
  for (const file of ["../index.js", "../impl.js"]) {
    const src = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(!/from\s+["']\.\.\//.test(src), `${file} must not import outside the plugin directory`);
    assert.ok(!/from\s+["'][^"']*workbuddy-cn/.test(src), `${file} must not import workbuddy-cn`);
  }
  const index = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.ok(/from\s+["']\.\/impl\.js["']/.test(index), "index.js must import ./impl.js");
});

test("models: global publishes its own 16-model fallback table and pins global even with region=cn", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const models = await session.call("models", { region: "cn" });
    const expected = [
      ["default-model", "Default", 176000, 24000, undefined],
      ["fast-model", "Fast", 200000, 32000, undefined],
      ["balanced-model", "Balanced", 256000, 8192, undefined],
      ["primary-model", "Primary", 272000, 72000, undefined],
      ["deep-model", "Deep", 176000, 8192, undefined],
      ["gpt-5.5", "GPT-5.5", 1000000, 8192, undefined],
      ["gpt-5.4", "GPT-5.4", 272000, 8192, undefined],
      ["gpt-5.3-codex", "GPT-5.3-Codex", 272000, 8192, undefined],
      ["gemini-3.1-pro", "Gemini-3.1-Pro", 400000, 8192, undefined],
      ["gemini-3.5-flash", "Gemini-3.5-Flash", 1000000, 65536, undefined],
      ["glm-5.3", "GLM-5.3", 1000000, 8192, undefined],
      ["glm-5.2", "GLM-5.2", 1000000, 48000, undefined],
      ["hy3", "Hy3", 192000, 64000, undefined],
      ["kimi-k3", "Kimi-K3", 1000000, 32000, undefined],
      ["kimi-k2.6", "Kimi-K2.6", 256000, 8192, undefined],
      ["minimax-m3", "MiniMax-M3", 512000, 8192, undefined],
    ];
    assert.equal(models.length, 16);
    for (const [id, name, contextWindow, maxOutputTokens, credits] of expected) {
      const m = models.find((x) => x.id === id);
      assert.ok(m, `global fallback missing ${id}`);
      assert.ok(m.displayName.startsWith(name), `${id} displayName ${m.displayName} must start with ${name}`);
      assert.equal(m.contextWindow, contextWindow, `${id} contextWindow`);
      assert.equal(m.maxOutputTokens, maxOutputTokens, `${id} maxOutputTokens`);
      assert.equal(m.credits, credits, `${id} credits`);
    }
    assert.deepEqual(models.find((m) => m.id === "glm-5.3").effortOptions, ["low", "high", "max"]);
    assert.deepEqual(models.find((m) => m.id === "glm-5.2").effortOptions, ["high", "xhigh"]);
    assert.deepEqual(models.find((m) => m.id === "hy3").effortOptions, ["low", "high"]);
    assert.ok(!models.some((m) => m.id === "balanced-model" && m.contextWindow === 300000), "must not leak cn balanced row");
  });
});
