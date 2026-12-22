import assert from "node:assert/strict";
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
    assert.equal(m.kind, expected.kind);
    assert.equal(m.label, expected.label);
    assert.equal(m.login, expected.login);
    assert.equal(m.inferWith, expected.inferWith);
    assert.deepEqual(m.policies, expected.policies);
    assert.equal(m.defaultBaseUrl, expected.defaultBaseUrl);
    assert.deepEqual(m.allowedHosts, expected.allowedHosts);
    assert.deepEqual(m.configGroups, expected.configGroups);
    assert.deepEqual(m.actions, expected.actions);

    // forward/forwardStream → forward；quotaProbe → quota；credential → credential；loginFlow → login；models → models；actions → actions。
    assert.deepEqual(session.plugin.capabilities, [
      "forward",
      "quota",
      "credential",
      "login",
      "models",
      "actions",
    ]);
  });
});

