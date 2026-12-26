import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest 与能力面：只有 quota，无登录链", async () => {
  await withPlugin({}, async (session) => {
    assert.equal(session.plugin.id, "qiniu");
    assert.equal(session.plugin.state, "active");

    const m = session.plugin.manifest;
    assert.equal(m.id, "qiniu");
    // 无自有 kind：无 platforms[] 注册面；inferWith/allowedHosts 在 quota 面。
    assert.equal(m.platforms, undefined, "quota-only plugin declares no platforms[]");
    assert.equal(m.quota.inferWith, "api_key");
    assert.deepEqual(m.quota.allowedHosts, ["api.qnaigc.com", "portal.qiniu.com"]);
    assert.ok(m.label === undefined || m.label === "", "no top-level label surface");
    assert.equal(m.quota.id, "qiniu");
    assert.deepEqual(m.quota.baseUrls, ["https://api.qnaigc.com/v1"]);
    assert.equal(m.quota.label, "七牛云资源包");
    assert.deepEqual(m.quota.fields, [
      { name: "account", label: "额度 Cookie", secret: true },
    ]);

    assert.deepEqual(session.plugin.capabilities, ["quota"]);

    // 没有登录链：loginFlow 未导出，宿主分发应明确报 hook not found。
    await assert.rejects(
      () => session.call("loginFlow.begin", {}, { accountId: "qi-acct" }),
      /hook not found/,
    );
  });
});
