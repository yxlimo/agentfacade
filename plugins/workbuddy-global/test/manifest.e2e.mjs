import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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
    for (const host of ["www.workbuddy.ai", "www.codebuddy.ai"]) {
      assert.ok(m.allowedHosts.includes(host), `allowedHosts missing ${host}`);
    }
    for (const host of ["www.workbuddy.cn", "www.codebuddy.cn"]) {
      assert.ok(!m.allowedHosts.includes(host), `global plugin must not allow ${host}`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "WORKBUDDY_", group: "workbuddy" }]);
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    assert.ok(session.plugin.path.endsWith(path.join("plugins", "workbuddy-global")));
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

test("models: global has no China fallback table and pins global even with region=cn", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const models = await session.call("models", { region: "cn" });
    assert.deepEqual(models, [], "global must not publish the cn fallback table");
  });
});
