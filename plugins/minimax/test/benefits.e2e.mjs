// plugins/minimax/test/benefits.e2e.mjs — benefits hook (signin claim) and
// minimax config default fallback (empty config string → code default).
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, assertLogsClean } from "./harness.mjs";

const fixture = loadFixture("benefits.json");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const TOKEN = "mm-benefits-token-not-real";

function sessionObject() {
  return {
    accessToken: TOKEN,
    refreshToken: "mm-benefits-refresh-not-real",
    expiresAtMs: NOW + 3600 * 1000,
    region: "cn",
    generation: 1,
    loginAtMs: NOW,
  };
}

function benefitsUpstream(state) {
  return startFakeUpstream(async (req) => {
    const path = req.url.split("?")[0];
    if (path === "/v1/api/user/info") return { status: 200, body: fixture.userInfo };
    if (path === "/minimax-cloud/api/v1/signin/status") {
      if (state.already) {
        return {
          status: 200,
          body: {
            data: { days: [{ day_no: 1, is_today: true, status: 3, points: 5 }] },
          },
        };
      }
      return { status: 200, body: fixture.signinStatus };
    }
    if (path === "/minimax-cloud/api/v1/signin/claim") {
      state.claimCalls += 1;
      return { status: 200, body: fixture.signinClaim };
    }
    return { status: 404, body: { error: "unexpected_path", path: req.url } };
  });
}

test("benefits: claims today's signin and reports points/streak", async () => {
  const state = { claimCalls: 0, already: false };
  const upstream = await benefitsUpstream(state);
  try {
    await withPlugin(
      {
        // MINIMAX_APP_VERSION / MINIMAX_OS_NAME left unset → code defaults.
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { secrets: { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const result = await session.call("benefits", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(result.upstream, "mm-acct");
        assert.equal(result.ok, true);
        assert.equal(result.credits, 10);
        assert.equal(result.signedIn, true);
        assert.deepEqual(result.report, ["签到 +10 点", "连签 1 天"]);
        assert.equal(result.at, "2030-01-01T00:00:00.000Z");
        assert.equal(state.claimCalls, 1);

        const urls = upstream.requests.map((r) => r.url);
        assert.equal(urls.length, 3);
        assert.ok(urls[0].startsWith("/v1/api/user/info?"));
        assert.ok(urls[1].startsWith("/minimax-cloud/api/v1/signin/status?"));
        assert.ok(urls[2].startsWith("/minimax-cloud/api/v1/signin/claim?"));
        // cfgString empty/absent falls back to APP_VERSION_DEFAULT 5.2.0; no process → "unknown".
        assert.match(urls[0], /desktop_version=5\.2\.0/);
        assert.match(urls[0], /os_name=unknown/);
        assert.match(urls[2], /user_id=real-user-fake-1/, "realUserID from user/info is the signing user id");

        for (const req of upstream.requests) {
          assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
          assert.equal(req.headers["user-agent"], "MiniMaxCode");
          assert.ok(req.headers["x-signature"], "x-signature header present");
          assert.ok(req.headers["x-timestamp"], "x-timestamp header present");
        }
        assert.equal(upstream.requests[2].method, "POST");
        assert.equal(upstream.requests[2].body, "{}");
        assert.ok(upstream.requests[2].headers.yy, "POST claim carries yy signature header");

        await assertLogsClean(session, [TOKEN]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("benefits: already signed in reports no claim request; config overrides apply", async () => {
  const state = { claimCalls: 0, already: true };
  const upstream = await benefitsUpstream(state);
  try {
    await withPlugin(
      {
        config: {
          MINIMAX_API_BASE: upstream.url,
          MINIMAX_APP_VERSION: "9.9.9",
          MINIMAX_OS_NAME: "FakeOS",
        },
        nowMs: NOW,
        store: { secrets: { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const result = await session.call("benefits", { accountId: "mm-acct" }, {
          accountId: "mm-acct",
        });
        assert.equal(result.ok, true);
        assert.equal(result.credits, 0);
        assert.equal(result.signedIn, true);
        assert.deepEqual(result.report, ["今日已签到", "连签 1 天"]);
        assert.equal(state.claimCalls, 0);
        assert.equal(upstream.requests.length, 2);
        assert.match(upstream.requests[0].url, /desktop_version=9\.9\.9/);
        assert.match(upstream.requests[0].url, /os_name=FakeOS/);

        // Empty config strings fall back to the code default, never to "".
        await session.configSet("MINIMAX_APP_VERSION", "");
        await session.configSet("MINIMAX_OS_NAME", "");
        await session.call("benefits", { accountId: "mm-acct" }, { accountId: "mm-acct" });
        const latestInfo = upstream.requests.at(-2);
        assert.match(latestInfo.url, /desktop_version=5\.2\.0/);
        assert.match(latestInfo.url, /os_name=unknown/);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("benefits: missing session reports an unsuccessful outcome without upstream calls", async () => {
  const upstream = await benefitsUpstream({ claimCalls: 0, already: false });
  try {
    await withPlugin({ config: { MINIMAX_API_BASE: upstream.url }, nowMs: NOW }, async (session) => {
      const result = await session.call("benefits", { accountId: "mm-none" }, {
        accountId: "mm-none",
      });
      assert.equal(result.ok, false);
      assert.equal(result.credits, 0);
      assert.deepEqual(result.report, ["未找到 MiniMax 登录态"]);
      assert.equal(upstream.requests.length, 0);
    });
  } finally {
    await upstream.close();
  }
});
