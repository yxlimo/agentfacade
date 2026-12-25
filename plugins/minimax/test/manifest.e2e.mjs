// plugins/minimax/test/manifest.e2e.mjs — manifest / capability surface and
import fs from "node:fs";
import assert from "node:assert/strict";
// the stateless catalogRefresh hook, asserted through the production plugin runtime.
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
    for (const cap of ["forward", "quota", "credential", "login", "benefits"]) {
      assert.ok(plugin.capabilities.includes(cap), `capabilities include ${cap}`);
    }
    // 宿主当前 Manifest 结构未透传新增平台字段时，至少钉住插件自己声明了它们。
    const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(src, /modelRefreshIntervalMs:\s*1800000/);
    assert.match(src, /manualModelRefreshDisabled:\s*true/);
  });
});

test("catalogRefresh: stateless static catalogue repeatable with full fields", async () => {
  await withPlugin({}, async (session) => {
    const first = await session.call("catalogRefresh", { accountId: "mm-acct" }, { accountId: "mm-acct" });
    const second = await session.callMulti(
      "catalogRefresh",
      [{ accountId: "other-acct" }, { force: true }],
      { accountId: "other-acct" },
    );
    assert.deepEqual(second, first, "stateless hook returns the same catalogue across accounts and opts");
    assert.ok(Array.isArray(first));
    assert.equal(first.length, 2);
    assert.equal(await session.storeGet("models:minimax", "mm-acct"), null, "no catalogue written to store");
    const m3 = first.find((m) => m.id === "MiniMax-M3");
    assert.ok(m3, "MiniMax-M3 listed");
    assert.equal(m3.displayName, "MiniMax-M3");
    assert.equal(m3.reasoning, true);
    assert.equal(m3.toolCall, true);
    assert.equal(m3.contextWindow, 1000000);
    assert.equal(m3.maxOutputTokens, 128000);
    assert.ok(m3.effortOptions.includes("xhigh"));
    assert.deepEqual(m3.modalitiesInput, ["text"]);
    assert.deepEqual(m3.modalitiesOutput, ["text"]);
    const flash = first.find((m) => m.id === "MiniMax-M3.1-Flash");
    assert.ok(flash, "MiniMax-M3.1-Flash listed");
  });
});
