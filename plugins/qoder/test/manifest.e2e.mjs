import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest/capabilities: global Qoder pins kind, endpoints and allowlist (no regions)", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    assert.equal(session.plugin.id, "qoder");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.label, "Qoder（全球区）");
    // 注册面数组化：顶层单值字段与 regions 已删，platforms[0] 只注册 kind；显示名在顶层 label
    // （条目无 region 字段；宿主不从条目解读区域）。
    assert.deepEqual(m.platforms, [
      {
        kind: "qoder",
        login: "device",
        inferWith: "session",
        policies: ["single", "fallback"],
        defaultBaseUrl: "https://api2.qoder.sh",
        allowedHosts: ["qoder.com", "openapi.qoder.sh", "api2.qoder.sh"],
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
  });
});

test("catalogRefresh: stateless global catalog keeps deepseek-flash and repeats", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    const models = await session.call("catalogRefresh", { region: "cn" });
    const again = await session.callMulti("catalogRefresh", [{ accountId: "acct-b" }, { force: true }], { accountId: "acct-b" });
    assert.deepEqual(again, models, "stateless hook returns the same catalogue");
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 13);
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes("deepseek-flash"), "global plugin keeps deepseek-flash");
    const auto = models.find((m) => m.id === "auto");
    assert.deepEqual(auto.effortOptions, ["low", "medium", "high", "max"]);
    assert.equal(auto.credits, 0.5);
    assert.deepEqual(auto.billing, { mode: "multiplier", credits: 0.5 });
    assert.deepEqual(auto.modalitiesInput, ["text"]);
    assert.equal(auto.maxOutputTokens, 65536);
    const qwen = models.find((m) => m.id === "qwen3.7-plus");
    assert.equal(qwen.reasoning, false);
    assert.equal(qwen.credits, 0.1);
  });
});
