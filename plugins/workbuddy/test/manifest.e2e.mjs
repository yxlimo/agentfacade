import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { NOW, PLATFORMS, otherPlatform, platformCtx, withPlugin } from "./harness.mjs";

test("manifest/capabilities: 双平台条目数组化，顶层无单值注册面", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    assert.equal(session.plugin.id, "workbuddy");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.api, "^1");
    assert.equal(m.version, "1.1.0");
    // 顶层单值注册面已删：platforms[] 条目只注册 kind，显示名在顶层 label。
    assert.equal(m.label, "WorkBuddy");
    for (const key of ["kind", "login", "inferWith", "regions", "policies", "defaultBaseUrl", "allowedHosts"]) {
      assert.ok(m[key] === undefined || m[key] === "", `top-level ${key} must be absent, got ${JSON.stringify(m[key])}`);
    }
    assert.deepEqual(
      m.platforms,
      PLATFORMS.map((p) => ({
        kind: p.kind,
        login: "browser",
        inferWith: "session",
        policies: ["single", "fallback"],
        defaultBaseUrl: p.defaultBaseUrl,
        allowedHosts: p.allowedHosts,
      })),
    );
    assert.deepEqual(m.configGroups, [{ prefix: "WORKBUDDY_", group: "workbuddy" }]);
    for (const cap of ["forward", "quota", "credential", "login", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.equal((src.match(/modelRefreshIntervalMs:\s*172800000/g) ?? []).length, 2);
    assert.equal((src.match(/manualModelRefreshDisabled:\s*false/g) ?? []).length, 2);
    assert.ok(session.plugin.path.endsWith("plugins/workbuddy"));
  });
});

test("standalone repo root: index.js imports no sibling plugin and needs no impl.js", async () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.ok(!/from\s+["']\.\.\//.test(src), "index.js must not import outside the plugin directory");
  assert.ok(!/from\s+["'][^"']*workbuddy-(cn|global)/.test(src), "index.js must not reference the retired sibling plugins");
  assert.ok(!fs.existsSync(new URL("../impl.js", import.meta.url)), "merged plugin must not keep impl.js");
});

for (const p of PLATFORMS) {
  const other = otherPlatform(p);
  test(`catalogRefresh [kind=${p.kind}]: stateless fallback table even when ref carries the other slot`, async () => {
    await withPlugin({ nowMs: NOW }, async (session) => {
      const models = await session.call("catalogRefresh", { ...platformCtx(p, "wb-acct"), region: other.slot }, { accountId: "wb-acct" });
      const again = await session.callMulti(
        "catalogRefresh",
        [{ ...platformCtx(p, "wb-acct"), region: other.slot }, { force: true }],
        { accountId: "wb-acct" },
      );
      assert.deepEqual(again, models, "stateless hook repeats identically");
      assert.equal(await session.storeGet("workbuddy:catalog:cn", "wb-acct"), null);
      assert.equal(await session.storeGet("workbuddy:catalog:global", "wb-acct"), null);
      assert.ok(Array.isArray(models));
      assert.equal(models.length, 16, `${p.kind} fallback table has 16 published models`);
      const ids = models.map((m) => m.id);
      if (p.slot === "cn") {
        assert.ok(ids.includes("deepseek-v4.1-flash"));
        assert.ok(!ids.includes("glm-5.1"), "broken model must be filtered");
        assert.ok(!ids.includes("lite"), "non-chat alias must be filtered");
        assert.ok(!ids.some((id) => id.startsWith("codewise-")), "non-chat prefix must be filtered");
        for (const id of ["auto", "hy4-preview-f", "glm-5v-turbo", "kimi-k3.1-pro-highspeed", "kimi-k2.7", "kimi-k2.6", "minimax-m3"]) {
          assert.ok(ids.includes(id), `cn fallback missing ${id}`);
        }
        assert.equal(models.find((m) => m.id === "auto").contextWindow, 168000);
        assert.equal(models.find((m) => m.id === "kimi-k3.1-pro-highspeed").maxOutputTokens, 32000);
        assert.deepEqual(models.find((m) => m.id === "kimi-k3.1-pro-highspeed").effortOptions, ["low", "high", "max"]);
        assert.deepEqual(models.find((m) => m.id === "glm-5.3"), {
          id: "glm-5.3",
          displayName: "GLM-5.3",
          reasoning: true,
          toolCall: true,
          contextWindow: 1000000,
          maxOutputTokens: 8192,
          effortOptions: ["low", "high", "max"],
          modalitiesInput: ["text", "image"],
          modalitiesOutput: ["text"],
        });
        const auto = models.find((m) => m.id === "auto");
        assert.equal(auto.displayName, "Auto");
        assert.equal(auto.credits, undefined, "null credits are omitted, not zero");
        assert.equal(auto.billing, undefined, "null credits carry no billing");
        assert.deepEqual(auto.modalitiesInput, ["text", "image"]);
        assert.deepEqual(auto.modalitiesOutput, ["text"]);
        assert.equal(auto.reasoning, false);
        assert.equal(auto.contextWindow, 168000);
        assert.ok(!ids.includes("default-model"), "cn table must not leak the global fallback rows");
      } else {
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
        for (const [id, name, contextWindow, maxOutputTokens, credits] of expected) {
          const mm = models.find((x) => x.id === id);
          assert.ok(mm, `global fallback missing ${id}`);
          assert.ok(mm.displayName.startsWith(name), `${id} displayName ${mm.displayName} must start with ${name}`);
          assert.equal(mm.contextWindow, contextWindow, `${id} contextWindow`);
          assert.equal(mm.maxOutputTokens, maxOutputTokens, `${id} maxOutputTokens`);
          assert.equal(mm.credits, credits, `${id} credits`);
        }
        assert.deepEqual(models.find((m) => m.id === "glm-5.3").effortOptions, ["low", "high", "max"]);
        assert.deepEqual(models.find((m) => m.id === "glm-5.2").effortOptions, ["high", "xhigh"]);
        assert.deepEqual(models.find((m) => m.id === "hy3").effortOptions, ["low", "high"]);
        assert.ok(!ids.includes("deepseek-v4.1-flash"), "global table must not leak the cn fallback rows");
      }
    });
  });
}
