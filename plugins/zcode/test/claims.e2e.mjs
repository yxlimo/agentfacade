import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixtureJson,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "zc-acct";
const SESSION_KEY = `session:provider:${ACCOUNT}`;
const CLAIM_KEY = `claim:zcode:${ACCOUNT}`;
const CLAIM_OK_KEY = `claimOk:zcode:${ACCOUNT}`;
const TOKEN = "zc-token-fake";
const TOUCH_PATH = "/api/v1/marketing/touch";
const CLAIM_PATH = "/api/v1/zcode-plan/billing/claim";
const CONFIGS_PATH = "/api/v1/client/configs";

function sessionWith(overrides = {}) {
  return {
    token: TOKEN,
    userId: "user-fake",
    provider: "zai",
    deviceId: "device-fake",
    generation: 1,
    loginAtMs: NOW - 1000,
    expiresAtMs: NOW + 3600_000,
    ...overrides,
  };
}

function storeWith(session = sessionWith()) {
  return { secrets: { [SESSION_KEY]: session } };
}

function claimOkBody(planId = "plan-123") {
  return {
    status: 200,
    body: {
      code: 0,
      data: {
        plan: {
          plan_id: planId,
          user_plan_id: "up-1",
          status: "active",
          starts_at: 1797336000,
          ends_at: 1798761600,
          entitlements: [
            {
              entitlement_id: "ent-1",
              show_name: "活动包",
              grant_units: 500,
              period: "month",
              effective_at: 1797379200,
            },
          ],
        },
      },
    },
  };
}

test("jobs.run：投放 → 领取 → 落快照，二次运行按 claimedKeys 不重复领", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "GET" && req.url.startsWith(TOUCH_PATH)) {
      return { status: 200, body: fixtureJson("touch-deliveries.json") };
    }
    if (req.method === "POST" && req.url === CLAIM_PATH) {
      return claimOkBody("plan-123");
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const ret = await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(ret, null);

        const snapshot = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
        assert.equal(snapshot.state, "claimed");
        assert.equal(snapshot.at, NOW);
        assert.equal(snapshot.planId, "plan-123");
        assert.equal(snapshot.campaignId, "camp-1");
        assert.equal(snapshot.planName, "活动包");
        assert.equal(snapshot.effectiveAt, "2026-12-16T00:00:00.000Z");
        assert.equal(snapshot.offers, 1);
        assert.equal(snapshot.offerName, "活动包");
        assert.equal(snapshot.offerPriority, 5);
        assert.equal(snapshot.code, 0);
        assert.deepEqual(snapshot.claimedKeys, ["camp-1|plan-123"]);

        assert.equal(upstream.requests.length, 2);
        const touch = upstream.requests[0];
        assert.equal(touch.method, "GET");
        assert.match(touch.url, /^\/api\/v1\/marketing\/touch\?seq=\d+$/);
        assert.equal(touch.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(touch.headers["x-device-mid"], "device-fake");
        assert.equal(touch.headers["x-zcode-app-version"], "4.2.0");
        assert.equal(touch.headers["x-client-language"], "zh-CN");
        assert.equal(touch.headers.accept, "application/json");
        assert.equal(touch.headers["http-referer"], upstream.url);

        const claim = upstream.requests[1];
        assert.equal(claim.method, "POST");
        assert.equal(claim.url, CLAIM_PATH);
        assert.equal(claim.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(claim.headers["content-type"], "application/json");
        assert.equal(claim.headers["http-referer"], upstream.url);
        assert.equal(claim.headers["user-agent"], "ZCode/4.2.0");
        assert.equal(claim.headers["x-zcode-app-version"], "4.2.0");
        assert.equal(claim.headers["x-title"], "Z Code@electron");
        assert.equal(claim.headers["x-release-channel"], "production");
        assert.equal(claim.headers["x-client-language"], "zh-CN");
        assert.equal(claim.headers["x-client-timezone"], "Asia/Shanghai");
        assert.equal(claim.headers["x-platform"], "win32-x64");
        assert.equal(claim.headers["x-os-category"], "windows");
        assert.equal(claim.headers["x-os-version"], "10.0.26300");
        assert.equal(claim.headers["x-device-mid"], "device-fake");
        assert.ok(claim.headers["x-request-id"].length > 0);
        assert.equal(claim.headers["anthropic-version"], undefined);
        assert.equal(
          claim.headers["x-aliyun-captcha-verify-param"],
          undefined,
        );
        assert.deepEqual(JSON.parse(claim.body), { plan_id: "plan-123" });

        const logs = JSON.stringify(await session.logs());
        assert.ok(logs.includes("[ZCODE] claim account=zc-acct platform=zcode"));
        assert.ok(logs.includes("state=claimed"));
        assert.equal(logs.includes(TOKEN), false);

        // 第二次：投放仍返回同一 offer，但网关记得已领过，不再打 claim。
        await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        const after = upstream.requests.filter((r) => r.url === CLAIM_PATH);
        assert.equal(after.length, 1);
        const touches = upstream.requests.filter((r) =>
          r.url.startsWith(TOUCH_PATH),
        );
        assert.equal(touches.length, 2);
        const snap2 = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
        assert.equal(snap2.state, "claimed");
        const logs2 = JSON.stringify(await session.logs());
        assert.ok(logs2.includes("这个投放已经领过（网关记得），不再重复领取"));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("jobs.run：多个投放取 priority 最高的那个", async () => {
  const delivery = (campaignId, priority, planId) => ({
    campaign_id: campaignId,
    priority,
    resource_position: "banner",
    banner: {
      background: {
        args: {
          zcode_plan: {
            name: `套餐-${planId}`,
            entitlements: [{ grant_units: 100, effective_at: 1797379200 }],
          },
        },
      },
      buttons: [
        {
          action: {
            type: "claim_zcode_plan",
            args: { plan_id: planId },
          },
        },
      ],
    },
  });
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url.startsWith(TOUCH_PATH)) {
      return {
        status: 200,
        body: {
          code: 0,
          data: {
            deliveries: [
              delivery("camp-low", 1, "plan-low"),
              delivery("camp-high", 9, "plan-high"),
            ],
          },
        },
      };
    }
    if (req.url === CLAIM_PATH) {
      return claimOkBody(JSON.parse(req.body).plan_id);
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        const claim = upstream.requests.find((r) => r.url === CLAIM_PATH);
        assert.deepEqual(JSON.parse(claim.body), { plan_id: "plan-high" });
        const snap = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
        assert.equal(snap.planId, "plan-high");
        assert.equal(snap.campaignId, "camp-high");
        assert.equal(snap.planName, "套餐-plan-high");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("jobs.run：ZCODE_AUTO_CLAIM=false 不发请求；无会话 / 缺设备标识落快照", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("touch-deliveries.json"),
  }));
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url, ZCODE_AUTO_CLAIM: "false" },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const ret = await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(ret, null);
        assert.equal(upstream.requests.length, 0);
        assert.equal(await session.storeAccountGet(CLAIM_KEY, ACCOUNT), null);
      },
    );
  } finally {
    await upstream.close();
  }

  const upstream2 = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("touch-deliveries.json"),
  }));
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream2.url },
        nowMs: NOW,
      },
      async (session) => {
        const ret = await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(ret, null);
        assert.equal(upstream2.requests.length, 0);
        assert.equal(await session.storeAccountGet(CLAIM_KEY, ACCOUNT), null);
        const logs = JSON.stringify(await session.logs());
        assert.ok(logs.includes("state=missing"));
        assert.ok(logs.includes("本地没有会话"));
      },
    );
  } finally {
    await upstream2.close();
  }

  const upstream3 = await startFakeUpstream(async () => ({
    status: 200,
    body: fixtureJson("touch-deliveries.json"),
  }));
  try {
    const noDevice = sessionWith();
    delete noDevice.deviceId;
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream3.url },
        store: storeWith(noDevice),
        nowMs: NOW,
      },
      async (session) => {
        await session.call(
          "jobs.run",
          { accountId: ACCOUNT },
          { accountId: ACCOUNT },
        );
        assert.equal(upstream3.requests.length, 0);
        const snap = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
        assert.equal(snap.state, "missing_device");
        const logs = JSON.stringify(await session.logs());
        assert.ok(logs.includes("state=missing_device"));
      },
    );
  } finally {
    await upstream3.close();
  }
});

test("actions.claimStatus：无会话、投放+验证码配置、已领标记、401", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const missing = await session.callMulti(
      "actions.claimStatus",
      [null, { accountId: ACCOUNT }, {}],
      { accountId: ACCOUNT },
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.claimable, false);
    assert.deepEqual(missing.offers, []);
    assert.match(missing.message, /本地没有会话/);
    assert.equal(missing.captcha.provider, "aliyun-traceless");
    assert.equal(missing.captcha.params.sceneId, "");
    assert.equal(missing.captcha.params.scriptUrl, "");
  });

  let configsReply = {
    status: 200,
    body: {
      code: 0,
      data: {
        configs: {
          captcha: {
            enabled: true,
            sceneId: "scene-1",
            prefix: "prefix-",
            region: "cn",
          },
        },
      },
    },
  };
  let touchReply = { status: 200, body: fixtureJson("touch-deliveries.json") };
  const upstream = await startFakeUpstream(async (req) => {
    if (req.url.startsWith(CONFIGS_PATH)) return configsReply;
    if (req.url.startsWith(TOUCH_PATH)) return touchReply;
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const status = await session.callMulti(
          "actions.claimStatus",
          [null, { accountId: ACCOUNT }, {}],
          { accountId: ACCOUNT },
        );
        assert.equal(status.ok, true);
        assert.equal(status.claimable, true);
        assert.deepEqual(status.offers, [
          {
            id: "camp-1|plan-123",
            title: "活动包",
            priority: 5,
            claimed: false,
            offer: { planId: "plan-123", campaignId: "camp-1" },
          },
        ]);
        assert.deepEqual(status.captcha, {
          provider: "aliyun-traceless",
          params: {
            scriptUrl:
              "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js",
            sceneId: "scene-1",
            prefix: "prefix-",
            region: "cn",
            language: "cn",
          },
        });
        const cfgReq = upstream.requests.find((r) => r.url.startsWith(CONFIGS_PATH));
        assert.equal(cfgReq.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(cfgReq.headers["x-device-mid"], "device-fake");

        // 验证码没下发：params 留空，面板据此不摆按钮，而不是误报可领。
        configsReply = {
          status: 200,
          body: { code: 0, data: { configs: {} } },
        };
        const noCaptcha = await session.callMulti(
          "actions.claimStatus",
          [null, { accountId: ACCOUNT }, {}],
          { accountId: ACCOUNT },
        );
        assert.equal(noCaptcha.captcha.params.sceneId, "");
        assert.equal(noCaptcha.captcha.params.scriptUrl, "");
        assert.equal(noCaptcha.claimable, true);

        // 投放问不到 401：ok=false 并带上游原意，不伪装成「没有可领」。
        touchReply = { status: 401, body: "unauthorized" };
        const unauthorized = await session.callMulti(
          "actions.claimStatus",
          [null, { accountId: ACCOUNT }, {}],
          { accountId: ACCOUNT },
        );
        assert.equal(unauthorized.ok, false);
        assert.match(unauthorized.message, /上游拒绝了这把令牌（HTTP 401）/);
        assert.deepEqual(unauthorized.offers, []);
      },
    );

    touchReply = { status: 200, body: fixtureJson("touch-deliveries.json") };
    // 已领过的投放带 claimed 标记，整体不可领。
    const claimedStore = {
      secrets: {
        [SESSION_KEY]: sessionWith(),
      },
      account: {
        [ACCOUNT]: {
          [CLAIM_OK_KEY]: ["camp-1|plan-123"],
        },
      },
    };
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: claimedStore,
        nowMs: NOW,
      },
      async (session) => {
        const status = await session.callMulti(
          "actions.claimStatus",
          [null, { accountId: ACCOUNT }, {}],
          { accountId: ACCOUNT },
        );
        assert.equal(status.ok, true);
        assert.equal(status.offers[0].claimed, true);
        assert.equal(status.claimable, false);
      },
    );
  } finally {
    await upstream.close();
  }
});
test("actions.claimManual：参数校验、no_offer、claimed 落两套记忆、already", async () => {
  await withPlugin(
    { config: { ZCODE_BASE_URL: "http://127.0.0.1:1" }, nowMs: NOW },
    async (session) => {
      const noPlan = await session.callMulti(
        "actions.claimManual",
        [null, { accountId: ACCOUNT }, { offer: {}, challenge: {} }],
        { accountId: ACCOUNT },
      );
      assert.equal(noPlan.ok, false);
      assert.equal(noPlan.outcome, "failed");
      assert.equal(noPlan.message, "没有 plan_id：不知道要领什么");
      assert.equal(noPlan.title, "");
      assert.equal(noPlan.effectiveAtMs, null);
      assert.equal(noPlan.upstreamMessage, "");

      const noSession = await session.callMulti(
        "actions.claimManual",
        [
          null,
          { accountId: ACCOUNT },
          {
            offer: { planId: "p", campaignId: "c" },
            challenge: { token: "c" },
          },
        ],
        { accountId: ACCOUNT },
      );
      assert.equal(noSession.outcome, "failed");
      assert.equal(noSession.message, "本地没有会话（这个账号没登录）");
    },
  );

  await withPlugin(
    {
      config: { ZCODE_BASE_URL: "http://127.0.0.1:1" },
      store: storeWith(),
      nowMs: NOW,
    },
    async (session) => {
      const noCaptcha = await session.callMulti(
        "actions.claimManual",
        [
          null,
          { accountId: ACCOUNT },
          { offer: { planId: "p", campaignId: "c" }, challenge: {} },
        ],
        { accountId: ACCOUNT },
      );
      assert.equal(noCaptcha.outcome, "failed");
      assert.equal(
        noCaptcha.message,
        "没有验证码参数：前端没有跑出阿里云的无感校验结果",
      );
    },
  );

  const upstream = await startFakeUpstream(async (req) => {
    if (req.url.startsWith(TOUCH_PATH)) {
      return { status: 200, body: fixtureJson("touch-deliveries.json") };
    }
    if (req.url === CLAIM_PATH) {
      return claimOkBody("plan-123");
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const noOffer = await session.callMulti(
          "actions.claimManual",
          [
            null,
            { accountId: ACCOUNT },
            {
              offer: { planId: "other", campaignId: "camp-1" },
              challenge: { token: "cap-fake" },
            },
          ],
          { accountId: ACCOUNT },
        );
        assert.equal(noOffer.ok, false);
        assert.equal(noOffer.outcome, "no_offer");
        assert.equal(
          noOffer.message,
          "此刻没有这个可领的投放（plan_id 不在上游当前的投放里）",
        );
        assert.equal(upstream.requests.length, 1);

        const claimed = await session.callMulti(
          "actions.claimManual",
          [
            null,
            { accountId: ACCOUNT },
            {
              offer: { planId: "plan-123", campaignId: "camp-1" },
              challenge: {
                token: "cap-param-fake",
                region: "cn",
              },
            },
          ],
          { accountId: ACCOUNT },
        );
        assert.equal(claimed.ok, true);
        assert.equal(claimed.outcome, "claimed");
        assert.equal(claimed.upstreamMessage, "");
        assert.equal(claimed.message, "领到了");
        assert.equal(claimed.title, "活动包");
        assert.equal(claimed.effectiveAtMs, 1797379200000);

        const claimReqs = upstream.requests.filter((r) => r.url === CLAIM_PATH);
        assert.equal(claimReqs.length, 1);
        const claimReq = claimReqs[0];
        assert.deepEqual(JSON.parse(claimReq.body), { plan_id: "plan-123" });
        assert.equal(
          claimReq.headers["x-aliyun-captcha-verify-param"],
          "cap-param-fake",
        );
        assert.equal(
          claimReq.headers["x-aliyun-captcha-verify-region"],
          "cn",
        );
        assert.equal(claimReq.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(claimReq.headers["content-type"], "application/json");
        assert.equal(claimReq.headers["user-agent"], "ZCode/4.2.0");
        assert.equal(claimReq.headers["x-device-mid"], "device-fake");
        assert.equal(claimReq.headers["x-aliyun-captcha-verify-param"] !== undefined, true);

        assert.deepEqual(await session.storeAccountGet(CLAIM_OK_KEY, ACCOUNT), [
          "camp-1|plan-123",
        ]);
        const snap = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
        assert.equal(snap.state, "claimed");
        assert.equal(snap.planId, "plan-123");
        assert.equal(snap.campaignId, "camp-1");
        assert.equal(snap.code, 0);
        assert.deepEqual(snap.claimedKeys, ["camp-1|plan-123"]);

        const logs = JSON.stringify(await session.logs());
        assert.ok(
          logs.includes("[ZCODE] manual claim account=zc-acct platform=zcode"),
        );
        assert.ok(logs.includes("outcome=claimed"));
        assert.ok(logs.includes("captcha=len:14"));
        assert.equal(logs.includes("cap-param-fake"), false);
        assert.equal(logs.includes(TOKEN), false);

        const again = await session.callMulti(
          "actions.claimManual",
          [
            null,
            { accountId: ACCOUNT },
            {
              offer: { planId: "plan-123", campaignId: "camp-1" },
              challenge: {
                token: "cap-param-fake",
                region: "cn",
              },
            },
          ],
          { accountId: ACCOUNT },
        );
        assert.equal(again.ok, true);
        assert.equal(again.outcome, "already");
        assert.equal(again.message, "这个投放已经领过了，不再重复领取");
        assert.equal(
          upstream.requests.filter((r) => r.url === CLAIM_PATH).length,
          1,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});
test("actions.claimManual：captcha_rejected / 终态码 already / claim 401", async () => {
  const cases = [
    {
      reply: { status: 200, body: { code: 3007, msg: "验证码校验失败" } },
      outcome: "captcha_rejected",
      ok: false,
      message: "上游把验证码判成无效：验证码校验失败",
      upstreamMessage: "验证码校验失败",
      state: "captcha",
    },
    {
      reply: { status: 200, body: { code: 1001, msg: "已经领过了" } },
      outcome: "already",
      ok: true,
      message: "已经领过了",
      upstreamMessage: "已经领过了",
      state: "already",
    },
    {
      reply: { status: 401, body: "unauthorized" },
      outcome: "failed",
      ok: false,
      message: "上游拒绝了这把令牌（HTTP 401）",
      upstreamMessage: "",
      state: "failed",
    },
  ];
  for (const tc of cases) {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.url.startsWith(TOUCH_PATH)) {
        return { status: 200, body: fixtureJson("touch-deliveries.json") };
      }
      if (req.url === CLAIM_PATH) return tc.reply;
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        {
          config: { ZCODE_BASE_URL: upstream.url },
          store: storeWith(),
          nowMs: NOW,
        },
        async (session) => {
          const r = await session.callMulti(
            "actions.claimManual",
            [
              null,
              { accountId: ACCOUNT },
              {
                offer: { planId: "plan-123", campaignId: "camp-1" },
                challenge: { token: "cap-param-fake" },
              },
            ],
            { accountId: ACCOUNT },
          );
          assert.equal(r.outcome, tc.outcome, `reply=${JSON.stringify(tc.reply)}`);
          assert.equal(r.ok, tc.ok);
          assert.equal(r.title, "");
          assert.equal(r.effectiveAtMs, null);
          assert.equal(r.message, tc.message);
          assert.equal(r.upstreamMessage, tc.upstreamMessage);
          const snap = await session.storeAccountGet(CLAIM_KEY, ACCOUNT);
          assert.equal(snap.state, tc.state);
        },
      );
    } finally {
      await upstream.close();
    }
  }
});
