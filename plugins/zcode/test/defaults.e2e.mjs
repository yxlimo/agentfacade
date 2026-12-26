import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixtureText,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

test("cfgNumber：空串回落代码默认而不是 0（静态守卫迁移）", () => {
  // zcode 目前没有 cfgNumber 调用点；把 Go 侧
  // cfg_number_defaults_real_plugins_test.go 的静态断言迁移到这里，只读源码文本、
  // 不 import 插件模块到 Node。
  const source = fixtureText("../index.js");
  assert.match(
    source,
    /async function cfgNumber\(host, key, dflt\) \{[\s\S]*?const raw = \(await cfgGet\(host, key\)\)\.trim\(\);\s*if \(raw === ""\) return dflt;[\s\S]*?return Number\.isFinite\(v\) \? v : dflt;/,
  );
});

test("空配置串回落默认值：ZCODE_PROVIDER 空串 → bigmodel", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      code: 0,
      data: {
        flow_id: "flow-default",
        poll_token: "poll-default",
        authorize_url: "https://zcode.z.ai/login?flow=default",
        expires_at: 1797379200,
      },
    },
  }));
  try {
    await withPlugin(
      {
        config: {
          ZCODE_BASE_URL: upstream.url,
          ZCODE_PROVIDER: "",
        },
        nowMs: NOW,
      },
      async (session) => {
        await session.call("loginFlow.begin", {}, { accountId: "zc-acct" });
        const req = upstream.requests[0];
        assert.equal(JSON.parse(req.body).provider, "bigmodel");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("显式 ZCODE_PROVIDER=zai 可覆盖默认 bigmodel，authorize_url 原样返回", async () => {
  const authorizeUrl = "https://zcode.z.ai/login?flow=explicit-zai&channel=fake";
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      code: 0,
      data: {
        flow_id: "flow-explicit",
        poll_token: "poll-explicit",
        authorize_url: authorizeUrl,
        expires_at: 1797379200,
      },
    },
  }));
  try {
    await withPlugin(
      {
        config: {
          ZCODE_BASE_URL: upstream.url,
          ZCODE_PROVIDER: "zai",
        },
        nowMs: NOW,
      },
      async (session) => {
        const ticket = await session.call("loginFlow.begin", {}, { accountId: "zc-acct" });
        assert.equal(ticket.authorizationUrl, authorizeUrl);
        assert.equal(ticket.state.login.authorizeUrl, authorizeUrl);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/api/v1/oauth/cli/init");
        assert.deepEqual(JSON.parse(req.body), { provider: "zai" });
      },
    );
  } finally {
    await upstream.close();
  }
});
