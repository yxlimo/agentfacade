import assert from "node:assert/strict";
import { test } from "node:test";
import { startFakeUpstream, withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ACCOUNT = "zc-acct";
const STORE = {
  [ACCOUNT]: {
    [`session:provider:${ACCOUNT}`]: {
      token: "zc-token-fake",
      userId: "user-fake",
      provider: "zai",
      deviceId: "device-fake",
      generation: 1,
      loginAtMs: NOW - 1000,
      expiresAtMs: NOW + 3600_000,
    },
  },
};

const D1 = "开场白，";
const D2 = '::code-comment{file="a.ts" start="1" end="2" title="尾巴" body="正文"';
const D3 = "} 收尾";
const REWRITTEN = "> **尾巴**\n>\n> 正文\n>\n> `a.ts:1-2` 收尾";

const fStart = (id = "m") =>
  JSON.stringify({
    type: "message_start",
    message: { id, model: "glm-5.3" },
  });
const fText = (text, i = 0) =>
  JSON.stringify({
    type: "content_block_delta",
    index: i,
    delta: { type: "text_delta", text },
  });
const fMsgDelta = (stop = "end_turn", usage = { input_tokens: 1, output_tokens: 1 }) =>
  JSON.stringify({
    type: "message_delta",
    delta: { stop_reason: stop },
    usage,
  });
const fMsgStop = () => JSON.stringify({ type: "message_stop" });

function sse(frames) {
  return frames.map((f) => `data: ${f}\n\n`).join("");
}

function handleArgs(overrides = {}) {
  return [
    { platform: {}, account: { accountId: ACCOUNT, id: ACCOUNT } },
    {
      modelId: "GLM-5.3",
      dialect: "anthropic",
      body: {
        model: "GLM-5.3",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
        ...overrides,
      },
    },
  ];
}

test("handle stream：SSE 原始字节流直通（状态/头/正文原样）", async () => {
  const body = sse([fStart("m"), fText(D1), fText(D2), fText(D3), fMsgDelta(), fMsgStop()]);
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body,
  }));
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, store: STORE, nowMs: NOW },
      async (session) => {
        const result = await session.callMulti("handle", handleArgs({ stream: true }), {
          accountId: ACCOUNT,
        });
        assert.equal(result.status, 200);
        assert.equal(result.headers["content-type"], "text/event-stream");
        assert.equal(result.body, body, "SSE bytes pass through verbatim");
        const sent = JSON.parse(upstream.requests[0].body);
        assert.equal(sent.stream, true);
        assert.equal(upstream.requests[0].headers.accept, "text/event-stream");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle 非流式：code-comment 指令整包重写为 blockquote", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "glm-5.3",
      content: [{ type: "text", text: D1 + D2 + D3 }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  }));
  try {
    await withPlugin(
      { config: { ZCODE_BASE_URL: upstream.url }, store: STORE, nowMs: NOW },
      async (session) => {
        const result = await session.callMulti("handle", handleArgs({ stream: false }), {
          accountId: ACCOUNT,
        });
        assert.equal(result.status, 200);
        const replied = JSON.parse(result.body);
        assert.equal(replied.content[0].text, D1 + REWRITTEN);
      },
    );
  } finally {
    await upstream.close();
  }
});
