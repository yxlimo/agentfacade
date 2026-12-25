// plugins/minimax/test/forward.e2e.mjs — handle(ctx, call) 请求入口
// against a 127.0.0.1 fake upstream: 标准方言 body 出站、上游 Response 原样回。
// Runner 把插件返回的标准 Response 序列化为 {status, headers, body}（body 为文本）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin, startFakeUpstream, loadFixture, readFixtureText, assertLogsClean } from "./harness.mjs";

const messageFixture = loadFixture("forward_message.json");
const sseFixture = readFixtureText("forward_stream.sse");
const NOW = 1893456000000; // 2030-01-01T00:00:00Z
const TOKEN = "mm-forward-token-not-real";

function sessionObject(overrides = {}) {
  return {
    accessToken: TOKEN,
    refreshToken: "mm-forward-refresh-not-real",
    expiresAtMs: NOW + 3600 * 1000,
    region: "cn",
    generation: 2,
    loginAtMs: NOW,
    ...overrides,
  };
}

function handleCall(accountId, call) {
  return {
    args: [{ platform: {}, account: { accountId, id: accountId } }, call],
    opts: { accountId },
  };
}

test("handle: builds the Anthropic target request and returns the upstream Response", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: messageFixture,
  }));
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { "mm-acct": { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const { args, opts } = handleCall("mm-acct", {
          modelId: "MiniMax-M3",
          dialect: "openai",
          body: { model: "MiniMax-M3", stream: false, messages: [{ role: "user", content: "hi" }] },
        });
        const result = await session.callMulti("handle", args, opts);
        assert.equal(result.status, 200);
        assert.equal(result.headers["content-type"], "application/json");
        assert.ok(String(result.body).includes("mm-cached-ok"), "upstream body passed through");

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/mavis/api/v1/llm/v1/messages");
        assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(req.headers["user-agent"], "MiniMaxCode");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        assert.equal(req.headers.accept, "application/json");
        assert.ok(req.headers.yy, "attribution yy header present");
        assert.ok(req.headers["x-timestamp"], "attribution x-timestamp header present");
        assert.ok(req.headers["x-signature"], "attribution x-signature header present");
        const sent = JSON.parse(req.body);
        assert.equal(sent.model, "MiniMax-M3");
        assert.equal(sent.stream, false);
        assert.equal(sent.max_tokens, 128000, "non-anthropic dialect gets catalogue max_tokens default");
        assert.deepEqual(sent.messages, [{ role: "user", content: "hi" }]);

        await assertLogsClean(session, [TOKEN, "mm-forward-refresh-not-real"]);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle: anthropic dialect passes explicit max_tokens and keeps passthrough body", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: messageFixture,
  }));
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { "mm-acct": { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const { args, opts } = handleCall("mm-acct", {
          modelId: "MiniMax-M3",
          dialect: "anthropic",
          body: {
            model: "MiniMax-M3",
            max_tokens: 77,
            stream: false,
            messages: [{ role: "user", content: "hi" }],
            thinking: { type: "enabled", budget_tokens: 1024 },
          },
        });
        const result = await session.callMulti("handle", args, opts);
        assert.equal(result.status, 200);
        const sent = JSON.parse(upstream.requests[0].body);
        assert.equal(sent.model, "MiniMax-M3");
        assert.equal(sent.max_tokens, 77);
        assert.equal(sent.stream, false);
        assert.deepEqual(sent.thinking, { type: "enabled", budget_tokens: 1024 });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle: 401 rejects with relogin hint; 402 rejection passes through untouched", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.headers.authorization === "Bearer mm-forward-token-not-real") { // privacy:allow — 编造的样例
      return {
        status: 402,
        headers: { "retry-after": "12", "content-type": "application/json" },
        body: { base_resp: { status_code: 50110, status_msg: "credits exhausted" } },
      };
    }
    return { status: 401, body: { message: "unauthorized" } };
  });
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: {
          "mm-acct": { "session:provider:mm-acct": sessionObject() },
          "mm-bad": { "session:provider:mm-bad": sessionObject({ accessToken: "rejected-token" }) },
        },
      },
      async (session) => {
        const rejected = await session.callMulti(
          "handle",
          handleCall("mm-acct", {
            modelId: "MiniMax-M3",
            dialect: "openai",
            body: { model: "MiniMax-M3", stream: false, messages: [] },
          }).args,
          { accountId: "mm-acct" },
        );
        assert.equal(rejected.status, 402);
        assert.equal(rejected.headers["retry-after"], "12");
        assert.ok(String(rejected.body).includes("50110"), "business code body passed through");
        assert.ok(String(rejected.body).includes("credits exhausted"));

        const bad = handleCall("mm-bad", {
          modelId: "MiniMax-M3",
          dialect: "openai",
          body: { model: "MiniMax-M3", stream: false, messages: [] },
        });
        await assert.rejects(
          session.callMulti("handle", bad.args, bad.opts),
          /access token rejected \(generation 2\)/,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle without a session rejects with the login hint", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const { args, opts } = handleCall("mm-none", {
      modelId: "MiniMax-M3",
      dialect: "openai",
      body: { model: "MiniMax-M3", messages: [] },
    });
    await assert.rejects(session.callMulti("handle", args, opts), /还没有登录/);
  });
});

test("handle: streaming request passes the raw SSE byte stream through", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: sseFixture,
  }));
  try {
    await withPlugin(
      {
        config: { MINIMAX_API_BASE: upstream.url },
        nowMs: NOW,
        store: { "mm-acct": { "session:provider:mm-acct": sessionObject() } },
      },
      async (session) => {
        const { args, opts } = handleCall("mm-acct", {
          modelId: "MiniMax-M3",
          dialect: "openai",
          body: { model: "MiniMax-M3", stream: true, messages: [{ role: "user", content: "hi" }] },
        });
        const result = await session.callMulti("handle", args, opts);
        assert.equal(result.status, 200);
        assert.equal(result.headers["content-type"], "text/event-stream");
        assert.equal(result.body, sseFixture, "SSE bytes pass through verbatim");
        const sent = JSON.parse(upstream.requests[0].body);
        assert.equal(sent.stream, true);
        assert.equal(upstream.requests[0].headers.accept, "application/json");
      },
    );
  } finally {
    await upstream.close();
  }
});
