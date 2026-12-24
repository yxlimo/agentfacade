import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, withPlugin } from "./harness.mjs";

test("manifest：宿主解码结果与 fixtures/manifest.json 一致，无 OAuth 登录，凭据只有 AK/SK", async () => {
  await withPlugin({}, async (session) => {
    const manifest = session.plugin.manifest;
    assert.deepEqual(manifest, fixtureJson("manifest.json"));
    // 无 platforms[] 注册面（quota-only）；inferWith/allowedHosts 在 quota 面。
    assert.equal(manifest.platforms, undefined, "quota-only plugin declares no platforms[]");
    assert.equal(manifest.quota.inferWith, "api_key");
    assert.ok(manifest.quota.allowedHosts.includes("*.volces.com"));
    assert.ok(manifest.quota.allowedHosts.includes("*.volcengineapi.com"));
    assert.ok(!manifest.quota.allowedHosts.includes("signin.volcengine.com"));
    assert.deepEqual(
      manifest.quota.baseUrls,
      [
        "https://ark.cn-beijing.volces.com/api/v3",
        "https://ark.cn-beijing.volces.com/api/plan/v3",
        "https://ark.cn-beijing.volces.com/api/coding/v3",
      ],
    );
    assert.deepEqual(
      manifest.quota.fields.map((f) => [f.name, f.label, f.secret]),
      [
        ["access_key", "AccessKey ID", false],
        ["secret_key", "SecretAccessKey", true],
      ],
    );
    assert.ok(!session.plugin.capabilities.includes("forward"), "开放平台插件不应导出 forward");
    assert.ok(!session.plugin.capabilities.includes("login"), "额度只走 AK/SK，不导出 loginFlow");
    assert.ok(!session.plugin.capabilities.includes("credential"), "没有 OAuth 会话，不导出 credential");
    assert.ok(session.plugin.capabilities.includes("quota"));
  });
});
