// plugins/intern-ai/test/manifest.e2e.mjs — manifest / capability surface and
// configGroups data face, asserted through the production plugin runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest: identity, token login, hosts, quota declaration and configGroups", async () => {
  await withPlugin({}, async (session) => {
    const { plugin } = session;
    assert.equal(plugin.id, "intern-ai");
    assert.equal(plugin.state, "active");

    const m = plugin.manifest;
    assert.equal(m.id, "intern-ai");
    assert.equal(m.api, "^1");
    assert.equal(m.version, "1.1.0");
    // 开放平台无自有 kind：无 platforms[] 注册面（宿主契约），inferWith 与
    // allowedHosts 在 quota 面；login 方法词由 loginFlow 导出自带（token）。
    assert.equal(m.platforms, undefined, "quota-only plugin declares no platforms[]");
    assert.equal(m.kind ?? "", "");
    assert.equal(m.policies, undefined);
    assert.equal(m.regions, undefined);
    assert.equal(m.quota.inferWith, "api_key");
    assert.deepEqual(m.quota.allowedHosts, [
      "discovery-api.intern-ai.org.cn",
      "discovery.intern-ai.org.cn",
      "sso.openxlab.org.cn",
    ]);

    // §3 表的 quota 声明面：查额度用登录会话，不另填凭据段。
    assert.equal(m.quota.id, "intern-ai-credits");
    assert.deepEqual(m.quota.baseUrls, ["https://discovery-api.intern-ai.org.cn/v1"]);
    assert.equal(m.quota.label, "书生·端砚墨点");
    assert.deepEqual(m.quota.fields ?? [], []);

    // 面板设置分段：INTERN_AI_ 前缀归 intern-ai。
    assert.deepEqual(m.configGroups, [{ prefix: "INTERN_AI_", group: "intern-ai" }]);
  });
});

test("capabilities: quota + login only; forward/credential/models/benefits are not exported", async () => {
  await withPlugin({}, async (session) => {
    assert.deepEqual(session.plugin.capabilities, ["quota", "login"]);

    const begin = await session.callMulti(
      "loginFlow.begin",
      [null, { accountId: "ia-cap" }],
      { accountId: "ia-cap" },
    );
    assert.equal(begin.method, "token");

    for (const hook of ["handle", "forward", "forwardStream", "credential", "models", "benefits"]) {
      await assert.rejects(
        () => session.call(hook, { accountId: "ia-cap" }, { accountId: "ia-cap" }),
        /hook not found/,
        `hook ${hook} must not be exported`,
      );
    }
  });
});
