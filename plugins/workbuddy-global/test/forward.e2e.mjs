import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  NOW,
  header,
  logsText,
  parseJsonBody,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const ACCOUNT = "wb-forward-acct";
const ACCESS_TOKEN = "wb-global-access-sample-1";
const REFRESH_TOKEN = "wb-global-refresh-sample-1";
const DOMAIN = "www.workbuddy.ai";
const LEAK_SECRET = "wb-secret-value-123456";

const OK_SSE =
  'data: {"id":"chatcmpl-wb1","object":"chat.completion.chunk","model":"balanced-model","choices":[{"index":0,"delta":{"content":"wb-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
const BUSINESS_ENVELOPE = '{"code":11128,"msg":"channel verification failed: 渠道校验未通过"}';

const TOOL_SSE =
  [
    'data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"balanced-model","choices":[{"index":0,"delta":{"reasoning_content":"think-1","content":"hi"},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"balanced-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"x\\"}"}}]},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"balanced-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
    "data: [DONE]",
  ].join("\n\n") + "\n\n";

function seedSession(overrides = {}) {
  return {
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: DOMAIN,
    region: "global",
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
    ...overrides,
  };
}

function configFor(upstream) {
  return { WORKBUDDY_CHAT_BASE: upstream.url };
}

const GLOBAL_CATALOG = [
  { id: "balanced-model", display_name: "均衡", credits: 0.5, context: 300000, maxOutput: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "deepseek-r1-0528", display_name: "deepseek-r1", credits: null, context: 96000, maxOutput: 8192, vision: false, tools: false, reasoning: false, onlyReasoning: false, efforts: [], canDisableThinking: null },
  { id: "glm-5.3", display_name: "GLM-5.3", credits: 0.69, context: 1000000, maxOutput: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: false },
];

function storeWithCatalog() {
  return {
    [ACCOUNT]: {
      [`session:provider:${ACCOUNT}`]: seedSession(),
      "workbuddy:catalog:global": { models: GLOBAL_CATALOG, at: NOW },
    },
  };
}

async function hydrate(session) {
  const result = await session.call("startup.ensure", { accountId: ACCOUNT }, { accountId: ACCOUNT });
  assert.equal(result, "present");
}

function uuidFromDigest(digest) {
  const hex = digest.toString("hex");
  const version = ((digest[6] & 0x07) | 0x07).toString(16);
  const variant = ((digest[7] & 0x03) | 0x08).toString(16);
  const id = `${hex.slice(0, 12)}${version}${hex.slice(13, 16)}${variant}${hex.slice(17, 32)}`;
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}
const sha256 = (text) => crypto.createHash("sha256").update(text).digest();
const conversationIdFor = (head) => uuidFromDigest(sha256(head));
const acpConnectionIdFor = (conversationId) => uuidFromDigest(sha256(`acp:${conversationId}`));

test("forward: success sends WorkBuddy chat request and returns upstream status", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === "/v2/chat/completions") {
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: OK_SSE };
    }
    return { status: 404, body: { error: "unexpected_path" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: storeWithCatalog(),
        config: configFor(upstream),
      },
      async (session) => {
        await hydrate(session);
        const res = await session.call(
          "forward",
          {
            model: "balanced-model",
            stream: false,
            accountId: ACCOUNT,
            messages: [{ role: "user", content: "hi" }],
          },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(res, { status: 200, upstreamMaxTokens: 48000 });

        assert.equal(upstream.requests.length, 1);
        const req = upstream.requests[0];
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v2/chat/completions");
        assert.equal(header(req, "authorization"), `Bearer ${ACCESS_TOKEN}`);
        assert.equal(header(req, "x-user-id"), "u-wb");
        assert.equal(header(req, "x-domain"), DOMAIN);
        assert.equal(header(req, "x-product"), "SaaS");
        assert.equal(header(req, "x-ide-type"), "WorkBuddy");
        assert.equal(header(req, "x-ide-name"), "WorkBuddy");
        assert.equal(header(req, "x-ide-version"), "5.8.3");
        assert.equal(header(req, "user-agent"), "WorkBuddy/5.8.3 WorkBuddy/5.8.3");
        assert.equal(header(req, "accept-encoding"), "identity");
        assert.equal(header(req, "x-agent-intent"), "craft");
        assert.equal(header(req, "x-agent-purpose"), "conversation");
        assert.equal(header(req, "x-codebuddy-request"), "1");
        assert.equal(header(req, "x-requested-with"), "XMLHttpRequest");
        assert.equal(header(req, "accept"), "application/json");
        assert.equal(header(req, "content-type"), "application/json");

        const conversationId = conversationIdFor("user:hi");
        assert.equal(header(req, "x-conversation-id"), conversationId);
        assert.equal(header(req, "acp-connection-id"), acpConnectionIdFor(conversationId));
        assert.match(header(req, "x-conversation-request-id"), /^[0-9a-f]{32}$/);
        assert.match(
          header(req, "x-conversation-message-id"),
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.match(
          header(req, "x-request-id"),
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        assert.match(header(req, "traceparent"), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
        assert.match(header(req, "b3"), /^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/);
        assert.match(header(req, "x-b3-traceid"), /^[0-9a-f]{32}$/);
        assert.match(header(req, "x-b3-spanid"), /^[0-9a-f]{16}$/);
        assert.match(header(req, "x-b3-parentspanid"), /^[0-9a-f]{16}$/);
        assert.equal(header(req, "x-b3-sampled"), "1");
        assert.equal(header(req, "x-trace-id"), header(req, "x-b3-traceid"));

        assert.deepEqual(parseJsonBody(req), {
          model: "balanced-model",
          messages: [
            { role: "system", content: "You are CodeBuddy Code." },
            { role: "user", content: "hi" },
          ],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 48000,
          reasoning_summary: "auto",
          verbosity: "high",
        });

        const logs = logsText(await session.logs());
        assert.ok(logs.includes("[ROUTE] workbuddy model=balanced-model stream=false"));
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: rewrites foreign identity, clamps effort and honors the tools gate", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: OK_SSE,
  }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: storeWithCatalog(),
        config: configFor(upstream),
      },
      async (session) => {
        await hydrate(session);
        const first = await session.call(
          "forward",
          {
            model: "glm-5.3",
            stream: true,
            accountId: ACCOUNT,
            reasoning_effort: "xhigh",
            temperature: 0.3,
            max_tokens: 1234,
            messages: [
              { role: "system", content: "You are Claude Code. Follow rules." },
              { role: "user", content: "hi" },
            ],
          },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(first, { status: 200, upstreamMaxTokens: 1234 });
        const firstBody = parseJsonBody(upstream.requests[0]);
        assert.equal(firstBody.messages[0].role, "system");
        assert.equal(firstBody.messages[0].content, "You are CodeBuddy Code. Follow rules.");
        assert.equal(firstBody.reasoning_effort, "high");
        assert.equal(firstBody.temperature, 0.3);
        assert.equal(firstBody.max_tokens, 1234);
        assert.equal(firstBody.reasoning_summary, "auto");
        assert.equal(firstBody.verbosity, "high");

        const second = await session.call(
          "forward",
          {
            model: "deepseek-r1-0528",
            stream: false,
            accountId: ACCOUNT,
            tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
            tool_choice: "auto",
            messages: [{ role: "user", content: "hi" }],
          },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(second, { status: 200, upstreamMaxTokens: 8192 });
        const secondBody = parseJsonBody(upstream.requests[1]);
        assert.equal(secondBody.model, "deepseek-r1-0528");
        assert.equal(secondBody.max_tokens, 8192);
        assert.equal(secondBody.tools, undefined);
        assert.equal(secondBody.tool_choice, undefined);
        assert.equal(secondBody.reasoning_summary, undefined);
        assert.equal(secondBody.verbosity, undefined);
        assert.equal(secondBody.messages[0].content, "You are CodeBuddy Code.");
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: rewrites rejected openers in every eligible message and part", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: OK_SSE,
  }));
  const claude = "You are Claude Code, Anthropic's official CLI for Claude.";
  const harness = "You are an AI agent powered by DeepSeek Harness.";
  const preset =
    "You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.";
  try {
    await withPlugin({ nowMs: NOW, store: storeWithCatalog(), config: configFor(upstream) }, async (session) => {
      await hydrate(session);
      const res = await session.call(
        "forward",
        {
          model: "glm-5.3",
          stream: true,
          accountId: ACCOUNT,
          messages: [
            {
              role: "system",
              content: [
                { type: "text", text: "You are CodeBuddy Code." },
                { type: "text", text: `${harness} Keep the rest.\n${claude}` },
              ],
            },
            { role: "developer", content: `  ${preset}\nKeep this too.` },
            {
              role: "assistant",
              content: [
                { type: "image_url", image_url: { url: "https://example.invalid/unused.png" } },
                { type: "text", text: `${claude}\nPrior answer.` },
              ],
            },
            { role: "user", content: harness },
          ],
        },
        { accountId: ACCOUNT },
      );
      assert.equal(res.status, 200);
      assert.equal(upstream.requests.length, 1);
      const body = parseJsonBody(upstream.requests[0]);
      assert.deepEqual(body.messages[0], {
        role: "system",
        content: [
          { type: "text", text: "You are CodeBuddy Code." },
          { type: "text", text: "You are CodeBuddy Code. Keep the rest.\n" + claude },
        ],
      });
      // The host folds developer messages into the leading system message.
      const developer = body.messages.find((m) => m.role === "system" && typeof m.content === "string");
      assert.equal(developer?.content, "  You are CodeBuddy Code.\nKeep this too.");
      assert.deepEqual(body.messages.find((m) => m.role === "assistant"), {
        role: "assistant",
        content: [
          { type: "image_url", image_url: { url: "https://example.invalid/unused.png" } },
          { type: "text", text: "You are CodeBuddy Code.\nPrior answer." },
        ],
      });
      assert.deepEqual(body.messages.at(-1), { role: "user", content: harness });
    });
  } finally {
    await upstream.close();
  }
});

test("forward: leaves non-opener text and callers' message objects untouched", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: OK_SSE,
  }));
  const preset =
    "You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.";
  try {
    await withPlugin({ nowMs: NOW, store: storeWithCatalog(), config: configFor(upstream) }, async (session) => {
      await hydrate(session);
      const messages = [
        {
          role: "system",
          content: [
            { type: "image_url", image_url: { url: "https://example.invalid/icon.png" } },
            { type: "text" },
            { type: "text", text: "You are a helpful assistant.\nYou are an AI agent powered by DeepSeek Harness." },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "You are Claude Code." },
        { role: "user", content: preset },
        { role: "developer", content: preset.replace("along the way.", "along the wayward.") },
        { role: "developer", content: preset.replace("assist the user.", "assist the users.") },
      ];
      const before = JSON.stringify(messages);
      const res = await session.call(
        "forward",
        { model: "glm-5.3", stream: false, accountId: ACCOUNT, messages },
        { accountId: ACCOUNT },
      );
      assert.equal(res.status, 200);
      assert.equal(JSON.stringify(messages), before);
      const body = parseJsonBody(upstream.requests[0]);
      assert.deepEqual(body.messages[0], {
        role: "system",
        content: [
          { type: "image_url", image_url: { url: "https://example.invalid/icon.png" } },
          { type: "text" },
          { type: "text", text: "You are a helpful assistant.\nYou are an AI agent powered by DeepSeek Harness." },
        ],
      });
      assert.deepEqual(body.messages.find((m) => m.role === "assistant"), messages[1]);
      assert.deepEqual(body.messages.find((m) => m.role === "tool"), messages[2]);
      assert.deepEqual(body.messages.find((m) => m.role === "user"), messages[3]);
      const folded = body.messages.filter((m) => m.role === "system" && typeof m.content === "string");
      assert.deepEqual(
        folded.map((m) => m.content),
        [
          preset.replace("along the way.", "along the wayward."),
          "You are CodeBuddy Code. Use the instructions below and the tools available to you to assist the users.",
        ],
      );
    });
  } finally {
    await upstream.close();
  }
});

test("forward: missing session rejects before calling upstream", async () => {
  let calls = 0;
  const upstream = await startFakeUpstream(async () => {
    calls += 1;
    return { status: 200, body: OK_SSE };
  });
  try {
    await withPlugin({ nowMs: NOW, config: configFor(upstream) }, async (session) => {
      await assert.rejects(
        () =>
          session.call(
            "forward",
            {
              model: "balanced-model",
              stream: false,
              accountId: "ghost",
              messages: [{ role: "user", content: "hi" }],
            },
            { accountId: "ghost" },
          ),
        /还没有登录 WorkBuddy（global 区域）/,
      );
      assert.equal(calls, 0);
    });
  } finally {
    await upstream.close();
  }
});

test("forward: 401 rejects with scrubbed credential message and token-free logs", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 401,
    body: { msg: "rejected Bearer " + LEAK_SECRET },
  }));
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: storeWithCatalog(),
        config: configFor(upstream),
      },
      async (session) => {
        await hydrate(session);
        await assert.rejects(
          () =>
            session.call(
              "forward",
              {
                model: "balanced-model",
                stream: false,
                accountId: ACCOUNT,
                messages: [{ role: "user", content: "hi" }],
              },
              { accountId: ACCOUNT },
            ),
          (err) => {
            assert.match(err.message, /WorkBuddy 拒绝了当前凭据/);
            assert.match(err.message, /Bearer \*\*\*/);
            assert.ok(!err.message.includes(LEAK_SECRET));
            assert.ok(!err.message.includes(ACCESS_TOKEN));
            return true;
          },
        );
        const logs = logsText(await session.logs());
        assert.ok(logs.includes("[workbuddy] upstream rejected credential HTTP 401"));
        assert.ok(!logs.includes(LEAK_SECRET));
        assert.ok(!logs.includes(ACCESS_TOKEN));
        assert.ok(!logs.includes(REFRESH_TOKEN));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: 429 retries once through host.sleep then succeeds", async () => {
  let n = 0;
  const upstream = await startFakeUpstream(async () => {
    n += 1;
    if (n === 1) {
      return { status: 429, headers: { "retry-after": "0.01" }, body: { msg: "rate limited" } };
    }
    return { status: 200, headers: { "content-type": "text/event-stream" }, body: OK_SSE };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: storeWithCatalog(),
        config: configFor(upstream),
      },
      async (session) => {
        await hydrate(session);
        const res = await session.call(
          "forward",
          {
            model: "balanced-model",
            stream: false,
            accountId: ACCOUNT,
            messages: [{ role: "user", content: "hi" }],
          },
          { accountId: ACCOUNT },
        );
        assert.deepEqual(res, { status: 200, upstreamMaxTokens: 48000 });
        assert.equal(upstream.requests.length, 2);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("forward: 500 after retries and 400 surface upstreamError with business code", async () => {
  let mode = "500";
  const upstream = await startFakeUpstream(async () => {
    if (mode === "500") {
      return { status: 500, headers: { "retry-after": "0.01" }, body: { code: 50010, msg: "upstream down" } };
    }
    return { status: 400, body: { code: "bad_req", msg: "bad request" } };
  });
  try {
    await withPlugin(
      {
        nowMs: NOW,
        store: storeWithCatalog(),
        config: configFor(upstream),
      },
      async (session) => {
        await hydrate(session);
        const req = {
          model: "balanced-model",
          stream: false,
          accountId: ACCOUNT,
          messages: [{ role: "user", content: "hi" }],
        };
        const failed500 = await session.call("forward", req, { accountId: ACCOUNT });
        assert.equal(failed500.status, 500);
        assert.equal(failed500.upstreamMaxTokens, 48000);
        assert.equal(failed500.upstreamError.status, 500);
        assert.equal(failed500.upstreamError.businessCode, 50010);
        assert.equal(failed500.upstreamError.retryAfterMs, 10);
        assert.match(failed500.upstreamError.message, /upstream down/);
        assert.equal(upstream.requests.length, 2);

        mode = "400";
        const failed400 = await session.call("forward", req, { accountId: ACCOUNT });
        assert.equal(failed400.status, 400);
        assert.equal(failed400.upstreamError.status, 400);
        assert.equal(failed400.upstreamError.businessCode, "bad_req");
        assert.equal(failed400.upstreamError.retryAfterMs, null);
        assert.equal(upstream.requests.length, 3);
      },
    );
  } finally {
    await upstream.close();
  }
});

test("200 business envelope maps to a KError for non-stream fold and streaming first frame", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const folded = await session.callMulti("__translateResponseEvents", [
      BUSINESS_ENVELOPE,
      false,
      "balanced-model",
    ]);
    assert.deepEqual(folded, [
      { Kind: 12, Text: "channel verification failed: 渠道校验未通过", Code: "11128", Status: 200 },
    ]);

    const foldedStream = await session.callMulti("__translateResponseEvents", [
      `data: ${BUSINESS_ENVELOPE}\n\n`,
      true,
      "balanced-model",
    ]);
    assert.deepEqual(foldedStream, [
      { Kind: 12, Text: "channel verification failed: 渠道校验未通过", Code: "11128", Status: 200 },
    ]);

    const streamEvents = await session.callStream(
      { model: "balanced-model", stream: true, accountId: ACCOUNT },
      `data: ${BUSINESS_ENVELOPE}\n\ndata: {"id":"chatcmpl-x","model":"balanced-model","choices":[{"index":0,"delta":{"content":"must-not-leak"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
      { accountId: ACCOUNT },
    );
    assert.equal(streamEvents.length, 1, "later frames must not leak after the business envelope");
    assert.equal(streamEvents[0].Kind, 12);
    assert.equal(streamEvents[0].Code, "11128");
    assert.equal(streamEvents[0].Status, 200);
    assert.match(streamEvents[0].Text, /渠道校验未通过/);

    const errorFrame = await session.callMulti("__translateResponseEvents", [
      'data: {"error":{"message":"boom","code":"rate_limit"}}\n\n',
      true,
      "balanced-model",
    ]);
    assert.deepEqual(errorFrame, [{ Kind: 12, Text: "boom", Code: "rate_limit", Status: 200 }]);

    const scrubbed = await session.callMulti("__translateResponseEvents", [
      JSON.stringify({ code: 11128, msg: "rejected Bearer " + LEAK_SECRET }),
      false,
      "balanced-model",
    ]);
    assert.equal(scrubbed.length, 1);
    assert.equal(scrubbed[0].Kind, 12);
    assert.equal(scrubbed[0].Text, "rejected Bearer ***");
    assert.ok(!JSON.stringify(scrubbed).includes(LEAK_SECRET));
  });
});

test("forwardStream/translate: thinking, tool calls, stop and usage frames", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const folded = await session.callMulti("__translateResponseEvents", [
      OK_SSE,
      false,
      "balanced-model",
    ]);
    assert.deepEqual(
      folded.map((e) => e.Kind),
      [0, 1, 10, 11],
    );
    assert.equal(folded[0].MsgID, "chatcmpl-wb1");
    assert.equal(folded[0].Model, "balanced-model");
    assert.equal(folded[1].Text, "wb-ok");
    assert.equal(folded[2].Stop, "stop");
    assert.equal(folded[3].Usage.Input, 3);
    assert.equal(folded[3].Usage.Output, 2);

    const foldedTool = await session.callMulti("__translateResponseEvents", [
      TOOL_SSE,
      false,
      "balanced-model",
    ]);
    assert.deepEqual(
      foldedTool.map((e) => e.Kind),
      [0, 2, 1, 6, 7, 10, 11],
    );
    assert.equal(foldedTool.find((e) => e.Kind === 2).Text, "think-1");
    assert.equal(foldedTool.find((e) => e.Kind === 1).Text, "hi");
    const foldedToolStart = foldedTool.find((e) => e.Kind === 6);
    assert.equal(foldedToolStart.ID, "call_1");
    assert.equal(foldedToolStart.Name, "lookup");
    assert.equal(foldedTool.find((e) => e.Kind === 7).Text, '{"q":"x"}');
    assert.equal(foldedTool.find((e) => e.Kind === 10).Stop, "tool");
    const foldedUsage = foldedTool.find((e) => e.Kind === 11).Usage;
    assert.equal(foldedUsage.Input, 3);
    assert.equal(foldedUsage.Output, 2);

    const streamed = await session.callStream(
      { model: "balanced-model", stream: true, accountId: ACCOUNT },
      TOOL_SSE,
      { accountId: ACCOUNT },
    );
    assert.deepEqual(
      streamed.map((e) => e.Kind),
      [0, 2, 1, 6, 7, 10, 11],
    );
    const start = streamed.find((e) => e.Kind === 0);
    assert.equal(start.MsgID, "chatcmpl-t1");
    assert.equal(start.Model, "balanced-model");
    assert.equal(streamed.find((e) => e.Kind === 2).Text, "think-1");
    assert.equal(streamed.find((e) => e.Kind === 1).Text, "hi");
    const toolStart = streamed.find((e) => e.Kind === 6);
    assert.equal(toolStart.ID, "call_1");
    assert.equal(toolStart.Name, "lookup");
    const toolArgs = streamed.find((e) => e.Kind === 7);
    assert.equal(toolArgs.ID, "call_1");
    assert.equal(toolArgs.Text, '{"q":"x"}');
    assert.equal(streamed.find((e) => e.Kind === 10).Stop, "tool");
    const usage = streamed.find((e) => e.Kind === 11).Usage;
    assert.equal(usage.Input, 3);
    assert.equal(usage.Output, 2);

    const logs = logsText(await session.logs());
    assert.ok(!logs.includes(ACCESS_TOKEN));
    assert.ok(!logs.includes(REFRESH_TOKEN));
  });
});
