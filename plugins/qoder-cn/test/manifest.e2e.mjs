import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest/capabilities: China Qoder pins cn kind, endpoints and allowlist (no regions)", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    assert.equal(session.plugin.id, "qoder-cn");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.label, "Qoder（中国区）");
    // 注册面数组化：顶层单值字段与 regions 已删，platforms[0] 只注册 kind；显示名在顶层 label。
    // kind=qoder-cn（全局唯一，与全球区 kind=qoder 分开；见 index.js 注释）。
    assert.deepEqual(m.platforms, [
      {
        kind: "qoder-cn",
        login: "device",
        inferWith: "session",
        policies: ["single", "fallback"],
        defaultBaseUrl: "https://gateway.qoder.com.cn",
        allowedHosts: ["qoder.cn", "openapi.qoder.com.cn", "gateway.qoder.com.cn"],
      },
    ]);
    for (const key of ["kind", "login", "inferWith", "regions", "policies", "defaultBaseUrl", "allowedHosts"]) {
      assert.ok(m[key] === undefined || m[key] === "", `top-level ${key} must be absent`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "QODER_", group: "qoder" }]);
    for (const cap of ["forward", "quota", "credential", "login", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(src, /modelRefreshIntervalMs:\s*1800000/);
    assert.match(src, /manualModelRefreshDisabled:\s*true/);
    // The standalone repo root ships its own impl.js and never imports a sibling plugin.
    const path = session.plugin.path;
    assert.ok(path.endsWith("plugins/qoder-cn"), `unexpected plugin path ${path}`);
  });
});

test("catalogRefresh: stateless China catalog drops deepseek-flash and repeats", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    const models = await session.call("catalogRefresh", { region: "global" });
    const again = await session.callMulti("catalogRefresh", [{ accountId: "acct-b" }, { force: true }], { accountId: "acct-b" });
    assert.deepEqual(again, models, "stateless hook returns the same catalogue");
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 12);
    const ids = models.map((m) => m.id);
    assert.ok(!ids.includes("deepseek-flash"), "cn plugin drops deepseek-flash");
    const auto = models.find((m) => m.id === "auto");
    assert.deepEqual(auto.effortOptions, ["low", "medium", "high", "max"]);
    assert.equal(auto.credits, 0.5);
    assert.deepEqual(auto.billing, { mode: "multiplier", credits: 0.5 });
    assert.deepEqual(auto.modalitiesInput, ["text"]);
    assert.equal(models.find((m) => m.id === "qwen3.7-plus").credits, 0.1);
  });
});
