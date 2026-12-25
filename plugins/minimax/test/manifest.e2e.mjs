// plugins/minimax/test/manifest.e2e.mjs — manifest / capability surface and
// the static models hook, asserted through the production plugin runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest: identity, login method, hosts, quota declaration and capabilities", async () => {
  await withPlugin({}, async (session) => {
    const { plugin } = session;
    assert.equal(plugin.id, "minimax");
    assert.equal(plugin.state, "active");
    assert.equal(plugin.manifest.api, "^1");
    // 注册面数组化：顶层单值字段已删，platforms[0] 只注册 kind；显示名在顶层 label。
    assert.equal(plugin.manifest.label, "MiniMax Code");
    for (const key of ["kind", "login", "inferWith", "policies", "defaultBaseUrl", "allowedHosts"]) {
      assert.ok(plugin.manifest[key] === undefined || plugin.manifest[key] === "", `top-level ${key} must be absent`);
    }
    assert.deepEqual(plugin.manifest.platforms, [
      {
        kind: "minimax",
        login: "device",
        inferWith: "session",
        policies: ["single", "fallback"],
        defaultBaseUrl: "https://agent.minimax.cn/mavis/api/v1/llm/v1",
        allowedHosts: [
          "agent.minimax.cn",
          "agent.minimax.io",
          "agent.minimaxi.com",
          "api.minimax.cn",
          "api.minimaxi.com",
          "account.minimax.cn",
          "account.minimax.io",
          "www.minimaxi.com",
          "www.minimax.io",
        ],
      },
    ]);
    assert.equal(plugin.manifest.configGroups[0].prefix, "MINIMAX_");
    assert.equal(plugin.manifest.configGroups[0].group, "minimax");
    assert.equal(plugin.manifest.quota, undefined, "minimax declares no quota-plugin block");
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(plugin.capabilities.includes(cap), `capabilities include ${cap}`);
    }
  });
});

test("models: static catalogue returned by the real hook", async () => {
  await withPlugin({}, async (session) => {
    const models = await session.call("models", { accountId: "mm-acct" });
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 2);
    const m3 = models.find((m) => m.id === "MiniMax-M3");
    assert.ok(m3, "MiniMax-M3 listed");
    assert.equal(m3.displayName, "MiniMax-M3");
    assert.equal(m3.reasoning, true);
    assert.equal(m3.toolCall, true);
    assert.equal(m3.contextWindow, 1000000);
    assert.equal(m3.maxOutputTokens, 128000);
    assert.ok(m3.effortOptions.includes("xhigh"));
    const flash = models.find((m) => m.id === "MiniMax-M3.1-Flash");
    assert.ok(flash, "MiniMax-M3.1-Flash listed");
  });
});
