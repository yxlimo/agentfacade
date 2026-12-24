import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest 与能力面：quota 插件 + device 登录", async () => {
  await withPlugin({}, async (session) => {
    assert.equal(session.plugin.id, "opencode-go");
    assert.equal(session.plugin.state, "active");

    const m = session.plugin.manifest;
    assert.equal(m.id, "opencode-go");
    // 无自有 kind：无 platforms[] 注册面；inferWith/allowedHosts 在 quota 面，
    // login 方法词由 loginFlow 导出自带（device）。
    assert.equal(m.platforms, undefined, "quota-only plugin declares no platforms[]");
    assert.equal(m.quota.inferWith, "api_key");
    assert.deepEqual(m.quota.allowedHosts, ["opencode.ai"]);
    assert.deepEqual(m.quota.baseUrls, [
      "https://opencode.ai/inference/go/openai/v1",
    ]);
    assert.equal(m.quota.label, "OpenCode Go");
    assert.deepEqual(m.quota.fields ?? [], []);

    // 能力由宿主按导出面归一：quotaProbe → quota，loginFlow → login。
    assert.deepEqual(session.plugin.capabilities, ["quota", "login"]);
  });
});
