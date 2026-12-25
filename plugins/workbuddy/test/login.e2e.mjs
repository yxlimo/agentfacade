import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOW,
  PLATFORMS,
  header,
  logsText,
  otherPlatform,
  platformConfig,
  platformCtx,
  queryOf,
  startFakeUpstream,
  tokenWithClaims,
  withPlugin,
} from "./harness.mjs";

const ACCOUNT = "wb-login-acct";
const ACCESS_TOKEN = tokenWithClaims({ sub: "u-wb-login", exp: Math.floor((NOW + 7200_000) / 1000) });
const LEAK_SECRET = "wb-secret-value-123456";

function loginConfig(P, upstream) {
  return {
    ...platformConfig(P, upstream.url),
    WORKBUDDY_LOGIN_POLL_MS: "40",
    // WORKBUDDY_LOGIN_TIMEOUT_MS intentionally unset -> 10 minute default.
  };
}

function loginUpstream(P, state) {
  return startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/v2/plugin/auth/state?platform=workbuddy") {
      if (state.mode === "beginFail") {
        return { status: 500, body: { msg: "boom " + "Bearer " + LEAK_SECRET } };
      }
      if (state.mode === "beginEmpty") {
        return { status: 200, body: { code: 0, data: {} } };
      }
      return {
        status: 200,
        body: {
          code: 0,
          data: { state: "wb-state-1", authUrl: "https://login.example.test/wb?state=wb-state-1" },
        },
      };
    }
    if (req.method === "GET" && req.url.startsWith("/v2/plugin/auth/token?")) {
      if (state.mode === "pending") return { status: 200, body: { code: 11217, msg: "waiting for approval" } };
      if (state.mode === "failed") return { status: 200, body: { code: 40001, msg: "state invalid" } };
      return {
        status: 200,
        body: {
          code: 0,
          data: {
            accessToken: ACCESS_TOKEN,
            refreshToken: P.refreshToken,
            expiresAt: NOW + 7200_000,
          },
        },
      };
    }
    if (req.method === "GET" && req.url.startsWith("/v2/plugin/login/account?")) {
      return { status: 200, body: { code: 0, data: { nickname: "WB Tester" } } };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
}

for (const P of PLATFORMS) {
  const other = otherPlatform(P);
  // 故意带另一平台的历史 region 字段：kind 面字段必须压过它（不再读 region）。
  const wrongRegionCtx = { ...platformCtx(P, ACCOUNT), region: other.slot };

  test(`loginFlow [kind=${P.kind}]: begin → poll pending (host.sleep) → approved → commit writes host.store`, async () => {
    const state = { mode: "pending" };
    const upstream = await loginUpstream(P, state);
    try {
      await withPlugin(
        { nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } },
        async (session) => {
          const begin = await session.callMulti(
            "loginFlow.begin",
            [null, wrongRegionCtx],
            { accountId: ACCOUNT },
          );
          assert.equal(begin.method, "browser");
          assert.equal(begin.userCode, "");
          assert.ok(begin.authorizationUrl.startsWith(`https://login.example.test/wb?state=wb-state-1&version=${P.appVersion}&loginSessionId=`), begin.authorizationUrl);
          assert.match(new URL(begin.authorizationUrl).searchParams.get("loginSessionId"), /^[0-9a-f]{32}$/);
          // WORKBUDDY_LOGIN_TIMEOUT_MS unset falls back to the 10-minute default.
          assert.equal(begin.expiresAtMs, NOW + 10 * 60 * 1000);
          assert.match(begin.message, /请在浏览器中打开/);
          assert.equal(begin.state.state, "wb-state-1");
          assert.equal(begin.state.region, P.slot, "ticket carries the platform slot");

          assert.equal(upstream.requests.length, 1);
          const startReq = upstream.requests[0];
          assert.equal(startReq.method, "POST");
          assert.equal(startReq.url, "/v2/plugin/auth/state?platform=workbuddy");
          assert.equal(header(startReq, "user-agent"), `WorkBuddy/${P.appVersion}`);
          assert.equal(header(startReq, "x-no-authorization"), "true");
          assert.equal(header(startReq, "x-no-user-id"), "true");
          assert.equal(header(startReq, "x-no-enterprise-id"), "true");
          assert.equal(header(startReq, "x-no-department-info"), "true");
          assert.equal(startReq.body, "{}");

          const t0 = Date.now();
          const pending = await session.callMulti(
            "loginFlow.poll",
            [null, wrongRegionCtx, begin],
            { accountId: ACCOUNT },
          );
          const elapsed = Date.now() - t0;
          assert.equal(pending.state, "pending");
          assert.ok(elapsed >= 25, `poll must wait through host.sleep (elapsed ${elapsed}ms)`);

          assert.equal(upstream.requests.length, 2);
          const pollReq = upstream.requests[1];
          assert.equal(pollReq.method, "GET");
          assert.ok(pollReq.url.startsWith("/v2/plugin/auth/token?"));
          assert.equal(queryOf(pollReq.url).get("state"), "wb-state-1");
          assert.equal(header(pollReq, "x-no-authorization"), "true");

          state.mode = "approved";
          const got = await session.callMulti(
            "loginFlow.poll",
            [null, wrongRegionCtx, begin],
            { accountId: ACCOUNT },
          );
          assert.equal(got.state, "approved");
          const sess = got.session;
          assert.equal(sess.accessToken, ACCESS_TOKEN);
          assert.equal(sess.refreshToken, P.refreshToken);
          assert.equal(sess.uid, "u-wb-login");
          assert.equal(sess.nickname, "WB Tester");
          assert.equal(sess.domain, new URL(upstream.url).host);
          assert.equal(sess.region, P.slot, `kind=${P.kind} pins slot ${P.slot} even when ctx.region says ${other.slot}`);
          assert.equal(sess.generation, 1);
          assert.equal(sess.expiresAtMs, NOW + 7200_000);
          assert.equal(sess.refreshExpiresAtMs, NOW + 30 * 24 * 3600 * 1000);
          assert.equal(sess.loginAtMs, NOW);
          assert.equal(sess.refreshedAtMs, NOW);

          assert.equal(upstream.requests.length, 4);
          const profileReq = upstream.requests[3];
          assert.ok(profileReq.url.startsWith("/v2/plugin/login/account?"));
          assert.equal(header(profileReq, "authorization"), `Bearer ${ACCESS_TOKEN}`);
          assert.equal(header(profileReq, "x-no-user-id"), "true");
          assert.equal(header(profileReq, "x-no-enterprise-id"), "true");
          assert.ok(header(profileReq, "x-domain").length > 0);
          assert.equal(sess.enterpriseId, undefined, "personal login must not store enterpriseId");
          const logs = logsText(await session.logs());
          assert.ok(!logs.includes(ACCESS_TOKEN), "logs must not leak accessToken");
          assert.ok(!logs.includes(P.refreshToken), "logs must not leak refreshToken");

          const key = await session.callMulti(
            "loginFlow.commit",
            [null, platformCtx(P, ACCOUNT), sess],
            { accountId: ACCOUNT },
          );
          assert.equal(key, `session:provider:${ACCOUNT}`);
          const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
          assert.equal(stored.accessToken, ACCESS_TOKEN);
          assert.equal(stored.refreshToken, P.refreshToken);
          assert.equal(stored.region, P.slot);
          assert.equal(stored.generation, 1);

          // Expired ticket short-circuits without another upstream request.
          const before = upstream.requests.length;
          await session.clockSet(begin.expiresAtMs + 1);
          const expired = await session.callMulti(
            "loginFlow.poll",
            [null, wrongRegionCtx, begin],
            { accountId: ACCOUNT },
          );
          assert.equal(expired.state, "expired");
          assert.match(expired.message, /登录窗口已过期/);
          assert.equal(upstream.requests.length, before);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`loginFlow [kind=${P.kind}]: begin failure and missing state surface scrubbed errors`, async () => {
    const state = { mode: "beginFail" };
    const upstream = await loginUpstream(P, state);
    try {
      await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream) }, async (session) => {
        await assert.rejects(
          () => session.callMulti("loginFlow.begin", [null, platformCtx(P, ACCOUNT)], { accountId: ACCOUNT }),
          (err) => {
            assert.match(err.message, /WorkBuddy 没有返回登录链接/);
            assert.match(err.message, /Bearer \*\*\*/);
            assert.ok(!err.message.includes(LEAK_SECRET), "error must scrub the credential");
            return true;
          },
        );
        state.mode = "beginEmpty";
        await assert.rejects(
          () => session.callMulti("loginFlow.begin", [null, platformCtx(P, ACCOUNT)], { accountId: ACCOUNT }),
          /WorkBuddy 没有返回登录链接/,
        );
        const logs = logsText(await session.logs());
        assert.ok(!logs.includes(LEAK_SECRET));
      });
    } finally {
      await upstream.close();
    }
  });

  test(`loginFlow [kind=${P.kind}]: rejected poll returns failed state and empty timeout falls back to default`, async () => {
    const state = { mode: "failed" };
    const upstream = await loginUpstream(P, state);
    try {
      await withPlugin(
        {
          nowMs: NOW,
          config: { ...loginConfig(P, upstream), WORKBUDDY_LOGIN_TIMEOUT_MS: "" },
        },
        async (session) => {
          const begin = await session.callMulti("loginFlow.begin", [null, platformCtx(P, ACCOUNT)], {
            accountId: ACCOUNT,
          });
          assert.equal(
            begin.expiresAtMs,
            NOW + 10 * 60 * 1000,
            "empty WORKBUDDY_LOGIN_TIMEOUT_MS falls back to the default",
          );
          const failed = await session.callMulti(
            "loginFlow.poll",
            [null, platformCtx(P, ACCOUNT), begin],
            { accountId: ACCOUNT },
          );
          assert.equal(failed.state, "failed");
          assert.match(failed.message, /WorkBuddy 拒绝了登录：state invalid/);
          const logs = logsText(await session.logs());
          assert.ok(!logs.includes(ACCESS_TOKEN));
          assert.ok(!logs.includes(P.refreshToken));
        },
      );
    } finally {
      await upstream.close();
    }
  });

  function enterpriseUpstream(who, accounts) {
    return startFakeUpstream(async (req) => {
      if (req.method === "POST" && req.url === "/v2/plugin/auth/state?platform=workbuddy") {
        return { status: 200, body: { code: 0, data: { state: "wb-state-ent", authUrl: "https://login.example.test/wb?state=wb-state-ent" } } };
      }
      if (req.method === "GET" && req.url.startsWith("/v2/plugin/auth/token?")) {
        return { status: 200, body: { code: 0, data: { accessToken: ACCESS_TOKEN, refreshToken: P.refreshToken, expiresAt: NOW + 7200_000 } } };
      }
      if (req.method === "GET" && req.url.startsWith("/v2/plugin/login/account?")) {
        return { status: 200, body: { code: 0, data: who } };
      }
      if (req.method === "GET" && req.url.startsWith("/v2/plugin/accounts")) {
        return { status: 200, body: { code: 0, data: accounts } };
      }
      if (req.method === "POST" && req.url === "/v2/chat/completions") {
        return { status: 200, headers: { "content-type": "text/event-stream" }, body: 'data: {"id":"chatcmpl-ent","object":"chat.completion.chunk","model":"balanced-model","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n' };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
  }

  async function pollApproved(session) {
    const begin = await session.callMulti("loginFlow.begin", [null, platformCtx(P, ACCOUNT)], { accountId: ACCOUNT });
    const got = await session.callMulti("loginFlow.poll", [null, platformCtx(P, ACCOUNT), begin], { accountId: ACCOUNT });
    assert.equal(got.state, "approved");
    return got.session;
  }

  test(`loginFlow enterprise [kind=${P.kind}]: accounts list sole-type picks ent-edu, commit stores it and forward sends enterprise headers`, async () => {
    const upstream = await enterpriseUpstream(
      { uid: "u-wb-login", nickname: "Edu Tester", type: "enterprise" },
      [
        { uid: "u-wb-login", enterpriseId: "ent-edu", enterpriseName: "WorkBuddy 教育公益版", type: "enterprise" },
        { uid: "someone-else", enterpriseId: "ent-other", enterpriseName: "Other Org", type: "enterprise" },
      ],
    );
    try {
      await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
        const sess = await pollApproved(session);
        assert.equal(sess.enterpriseId, "ent-edu");
        assert.equal(sess.enterpriseName, "WorkBuddy 教育公益版");
        const accountsReq = upstream.requests.find((r) => r.url.startsWith("/v2/plugin/accounts"));
        assert.ok(accountsReq, "accounts list must be called for enterprise login without enterpriseId in who");
        assert.equal(header(accountsReq, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.ok(header(accountsReq, "x-domain").length > 0);
        const key = await session.callMulti("loginFlow.commit", [null, platformCtx(P, ACCOUNT), sess], { accountId: ACCOUNT });
        assert.equal(key, `session:provider:${ACCOUNT}`);
        const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
        assert.equal(stored.enterpriseId, "ent-edu");
        assert.equal(stored.enterpriseName, "WorkBuddy 教育公益版");
        await session.call("forward", { ...platformCtx(P, ACCOUNT), model: "balanced-model", stream: false, messages: [{ role: "user", content: "hi" }] }, { accountId: ACCOUNT });
        const chatReq = upstream.requests.find((r) => r.url === "/v2/chat/completions");
        assert.ok(chatReq, "forward must reach chat upstream");
        assert.equal(header(chatReq, "x-enterprise-id"), "ent-edu");
        assert.equal(header(chatReq, "x-tenant-id"), "ent-edu");
      });
    } finally {
      await upstream.close();
    }
  });

  test(`loginFlow enterprise [kind=${P.kind}]: who with enterpriseId+name skips accounts list`, async () => {
    const upstream = await enterpriseUpstream(
      { uid: "u-wb-login", nickname: "Direct Tester", type: "enterprise", enterpriseId: "ent-direct", enterpriseName: "Direct Org" },
      [],
    );
    try {
      await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
        const sess = await pollApproved(session);
        assert.equal(sess.enterpriseId, "ent-direct");
        assert.equal(sess.enterpriseName, "Direct Org");
        assert.ok(!upstream.requests.some((r) => r.url.startsWith("/v2/plugin/accounts")), "must not call accounts list when who already names the enterprise");
      });
    } finally {
      await upstream.close();
    }
  });

  test(`loginFlow enterprise [kind=${P.kind}]: no uid anywhere must not pick an enterprise from the accounts list`, async () => {
    const upstream = await enterpriseUpstream(
      { nickname: "No Uid Tester", type: "enterprise" },
      [{ enterpriseId: "ent-nouid", enterpriseName: "No Uid Org", type: "enterprise" }],
    );
    try {
      await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
        const sess = await pollApproved(session);
        assert.equal(sess.enterpriseId, undefined, "empty uid must never match accounts-list entries that also lack uid");
      });
    } finally {
      await upstream.close();
    }
  });

  test(`loginFlow personal [kind=${P.kind}]: no accounts list call and no enterprise headers on forward`, async () => {
    const upstream = await enterpriseUpstream(
      { uid: "u-wb-login", nickname: "Personal Tester", type: "personal" },
      [{ uid: "u-wb-login", enterpriseId: "ent-should-not-pick", enterpriseName: "Nope", type: "enterprise" }],
    );
    try {
      await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
        const sess = await pollApproved(session);
        assert.equal(sess.enterpriseId, undefined);
        assert.ok(!upstream.requests.some((r) => r.url.startsWith("/v2/plugin/accounts")), "personal login must not call accounts list");
        await session.callMulti("loginFlow.commit", [null, platformCtx(P, ACCOUNT), sess], { accountId: ACCOUNT });
        await session.call("forward", { ...platformCtx(P, ACCOUNT), model: "balanced-model", stream: false, messages: [{ role: "user", content: "hi" }] }, { accountId: ACCOUNT });
        const chatReq = upstream.requests.find((r) => r.url === "/v2/chat/completions");
        assert.ok(chatReq);
        assert.equal(header(chatReq, "x-enterprise-id"), "");
        assert.equal(header(chatReq, "x-tenant-id"), "");
      });
    } finally {
      await upstream.close();
    }
  });
}

// 国际区登录的真实 ctx 形态：kindWordOfRow 在账号行 Kind 为空时回落 FirstKind()=workbuddy，
// 平台面只剩 platform/serverUrl 带国际区信息。此时 begin 必须走国际区端点，不得被裸 kind=workbuddy 短路到 cn。
test("loginFlow global ambiguous ctx: kind=workbuddy but platform/serverUrl say workbuddy-ai -> global endpoints", async () => {
  const P = PLATFORMS.find((x) => x.slot === "global");
  const upstream = await loginUpstream(P, { mode: "pending" });
  try {
    await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
      const ctx = { accountId: ACCOUNT, id: ACCOUNT, kind: "workbuddy", platform: "workbuddy-ai", serverUrl: "https://www.workbuddy.ai" };
      const begin = await session.callMulti("loginFlow.begin", [null, ctx], { accountId: ACCOUNT });
      assert.equal(begin.state.region, "global", "ticket region must be global");
      assert.ok(begin.authorizationUrl.includes(`version=${P.appVersion}`), begin.authorizationUrl);
      assert.equal(upstream.requests.length, 1, "auth/state hit the global fake upstream, not the dead cn address");
    });
  } finally {
    await upstream.close();
  }
});

// 平台行 label 是判槽位的最后一档字段：kind/platform 全空时，label 的国际区字样也必须进投票。
test("loginFlow global label-only ctx: label WorkBuddy（国际区）-> global endpoints", async () => {
  const P = PLATFORMS.find((x) => x.slot === "global");
  const upstream = await loginUpstream(P, { mode: "pending" });
  try {
    await withPlugin({ nowMs: NOW, config: loginConfig(P, upstream), store: { [ACCOUNT]: {} } }, async (session) => {
      const ctx = { accountId: ACCOUNT, id: ACCOUNT, label: "WorkBuddy（国际区）" };
      const begin = await session.callMulti("loginFlow.begin", [null, ctx], { accountId: ACCOUNT });
      assert.equal(begin.state.region, "global", "ticket region must be global");
      assert.equal(upstream.requests.length, 1, "auth/state hit the global fake upstream, not the dead cn address");
    });
  } finally {
    await upstream.close();
  }
});
