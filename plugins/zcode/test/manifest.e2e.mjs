import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fixtureJson, withPlugin } from "./harness.mjs";

test("manifest 数据面与能力面", async () => {
  const expected = fixtureJson("manifest.json");
  await withPlugin({}, async (session) => {
    assert.equal(session.plugin.id, "zcode");
    assert.equal(session.plugin.state, "active");

    const m = session.plugin.manifest;
    assert.equal(m.id, expected.id);
    assert.equal(m.api, expected.api);
    assert.equal(m.version, expected.version);
    assert.equal(m.label, expected.label);
    // 注册面数组化：顶层单值字段已删，platforms[0] 只注册 kind；显示名在顶层 label。
    assert.deepEqual(m.platforms, expected.platforms);
    for (const key of ["kind", "login", "inferWith", "policies", "defaultBaseUrl", "allowedHosts"]) {
      assert.ok(m[key] === undefined || m[key] === "", `top-level ${key} must be absent`);
    }
    assert.deepEqual(m.configGroups, expected.configGroups);
    assert.deepEqual(m.actions, expected.actions);

    // forward/forwardStream → forward；quotaProbe → quota；credential → credential；loginFlow → login；catalogRefresh → models；actions → actions。
    const caps = session.plugin.capabilities.filter((c) => c !== "models" && c !== "catalogRefresh");
    assert.deepEqual(caps, ["forward", "quota", "credential", "login", "actions"]);
    const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(src, /modelRefreshIntervalMs:\s*300000/);
    assert.match(src, /manualModelRefreshDisabled:\s*false/);
  });
});

