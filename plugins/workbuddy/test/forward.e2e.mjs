import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  NOW,
  PLATFORMS,
  header,
  logsText,
  parseJsonBody,
  platformConfig,
  platformCtx,
  startFakeUpstream,
  withPlugin,
} from "./harness.mjs";

const ACCOUNT = "wb-forward-acct";
const LEAK_SECRET = "wb-secret-value-123456";
const BUSINESS_ENVELOPE = '{"code":11128,"msg":"channel verification failed: 渠道校验未通过"}';


function seedSession(P, overrides = {}) {
  return {
    accessToken: P.accessToken,
    refreshToken: P.refreshToken,
    uid: "u-wb",
    nickname: "WB Tester",
    domain: P.domain,
    region: P.slot,
    kind: P.kind,
    generation: 1,
    expiresAtMs: NOW + 60 * 60 * 1000,
    refreshExpiresAtMs: NOW + 30 * 24 * 3600 * 1000,
    loginAtMs: NOW - 1000,
    refreshedAtMs: NOW - 1000,
    ...overrides,
  };
}

// 宿主注入的目录条目与默认最大输出（插件自己不读目录缓存）
const HOST_MODEL = { efforts: [], reasoning: true, tools: true };
function seedStore(P) {
  return { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: seedSession(P) } };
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

for (const P of PLATFORMS) {
  const CHAT_MODEL = P.chatModel;
  const CHAT_MAX = P.chatModelMax;
  const OK_SSE =
    `data: {"id":"chatcmpl-wb1","object":"chat.completion.chunk","model":"${CHAT_MODEL}","choices":[{"index":0,"delta":{"content":"wb-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n`;
  const TOOL_SSE =
    [
      `data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"${CHAT_MODEL}","choices":[{"index":0,"delta":{"reasoning_content":"think-1","content":"hi"},"finish_reason":null}]}`,
      `data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"${CHAT_MODEL}","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"x\\"}"}}]},"finish_reason":null}]}`,
      `data: {"id":"chatcmpl-t1","object":"chat.completion.chunk","model":"${CHAT_MODEL}","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n";

  test(`forward [kind=${P.kind}]: success sends WorkBuddy chat request and returns upstream status`, async () => {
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
          store: seedStore(P),
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const res = await session.call(
            "forward",
            {
              ...platformCtx(P, ACCOUNT),
              model: CHAT_MODEL,
              stream: false,
              catalogMaxOutput: CHAT_MAX,
              catalogModel: HOST_MODEL,
              messages: [{ role: "user", content: "hi" }],
            },
            { accountId: ACCOUNT },
          );
          assert.deepEqual(res, { status: 200, upstreamMaxTokens: CHAT_MAX });

          assert.equal(upstream.requests.length, 1);
          const req = upstream.requests[0];
          assert.equal(req.method, "POST");
          assert.equal(req.url, "/v2/chat/completions");
          assert.equal(header(req, "authorization"), `Bearer ${P.accessToken}`);
          assert.equal(header(req, "x-user-id"), "u-wb");
          assert.equal(header(req, "x-domain"), P.domain);
          assert.equal(header(req, "x-product"), "SaaS");
          assert.equal(header(req, "x-ide-type"), "WorkBuddy");
          assert.equal(header(req, "x-ide-name"), "WorkBuddy");
          assert.equal(header(req, "x-ide-version"), P.appVersion);
          assert.equal(header(req, "user-agent"), P.mainUa);
          assert.equal(header(req, "accept-encoding"), "identity");
          assert.equal(header(req, "x-agent-intent"), "craft");
          assert.equal(header(req, "x-agent-purpose"), "conversation");
          assert.equal(header(req, "x-agent-type"), "main");
          assert.equal(header(req, "x-agent-runtime"), "local-agent");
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
            model: CHAT_MODEL,
            messages: [
              { role: "system", content: "You are CodeBuddy Code." },
              { role: "user", content: "hi" },
            ],
            stream: true,
            stream_options: { include_usage: true },
            max_tokens: CHAT_MAX,
            reasoning_summary: "auto",
            verbosity: "high",
          });

          const logs = logsText(await session.logs());
          assert.ok(logs.includes(`[ROUTE] workbuddy model=${CHAT_MODEL} stream=false`));
          assert.ok(!logs.includes(P.accessToken));
          assert.ok(!logs.includes(P.refreshToken));
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`forward [kind=${P.kind}]: rewrites foreign identity, clamps effort and honors the tools gate`, async () => {
    const upstream = await startFakeUpstream(async () => ({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: OK_SSE,
    }));
    try {
      const store = seedStore(P);
      await withPlugin(
        {
          nowMs: NOW,
          store,
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const first = await session.call(
            "forward",
            {
              ...platformCtx(P, ACCOUNT),
              model: "glm-5.3",
              stream: true,
              reasoning_effort: "xhigh",
              temperature: 0.3,
              max_tokens: 1234,
              catalogModel: { efforts: ["low", "high", "max"], reasoning: true, tools: true },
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
              ...platformCtx(P, ACCOUNT),
              model: "deepseek-r1-0528",
              stream: false,
              tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
              tool_choice: "auto",
              catalogMaxOutput: 8192,
              catalogModel: { efforts: [], reasoning: false, tools: false },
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

  test(`forward [kind=${P.kind}]: missing session rejects before calling upstream`, async () => {
    let calls = 0;
    const upstream = await startFakeUpstream(async () => {
      calls += 1;
      return { status: 200, body: OK_SSE };
    });
    try {
      await withPlugin({ nowMs: NOW, config: platformConfig(P, upstream.url) }, async (session) => {
        await assert.rejects(
          () =>
            session.call(
              "forward",
              {
                ...platformCtx(P, "ghost"),
                model: CHAT_MODEL,
                stream: false,
                messages: [{ role: "user", content: "hi" }],
              },
              { accountId: "ghost" },
            ),
          new RegExp(`还没有登录 WorkBuddy（${P.slot} 区域）`),
        );
        assert.equal(calls, 0);
      });
    } finally {
      await upstream.close();
    }
  });

  test(`forward [kind=${P.kind}]: 401 rejects with scrubbed credential message and token-free logs`, async () => {
    const upstream = await startFakeUpstream(async () => ({
      status: 401,
      body: { msg: "rejected Bearer " + LEAK_SECRET },
    }));
    try {
      await withPlugin(
        {
          nowMs: NOW,
          store: seedStore(P),
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          await assert.rejects(
            () =>
              session.call(
                "forward",
                {
                  ...platformCtx(P, ACCOUNT),
                  model: CHAT_MODEL,
                  stream: false,
                  catalogMaxOutput: CHAT_MAX,
                  messages: [{ role: "user", content: "hi" }],
                },
                { accountId: ACCOUNT },
              ),
            (err) => {
              assert.match(err.message, /WorkBuddy 拒绝了当前凭据/);
              assert.match(err.message, /Bearer \*\*\*/);
              assert.ok(!err.message.includes(LEAK_SECRET));
              assert.ok(!err.message.includes(P.accessToken));
              return true;
            },
          );
          const logs = logsText(await session.logs());
          assert.ok(logs.includes("[workbuddy] upstream rejected credential HTTP 401"));
          assert.ok(!logs.includes(LEAK_SECRET));
          assert.ok(!logs.includes(P.accessToken));
          assert.ok(!logs.includes(P.refreshToken));
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`forward [kind=${P.kind}]: 429 retries once through host.sleep then succeeds`, async () => {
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
          store: seedStore(P),
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const res = await session.call(
            "forward",
            {
              ...platformCtx(P, ACCOUNT),
              model: CHAT_MODEL,
              stream: false,
              catalogMaxOutput: CHAT_MAX,
              messages: [{ role: "user", content: "hi" }],
            },
            { accountId: ACCOUNT },
          );
          assert.deepEqual(res, { status: 200, upstreamMaxTokens: CHAT_MAX });
          assert.equal(upstream.requests.length, 2);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`forward [kind=${P.kind}]: 500 after retries and 400 surface upstreamError with business code`, async () => {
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
          store: seedStore(P),
          config: platformConfig(P, upstream.url),
        },
        async (session) => {
          const req = {
            ...platformCtx(P, ACCOUNT),
            model: CHAT_MODEL,
            stream: false,
            catalogMaxOutput: CHAT_MAX,
            messages: [{ role: "user", content: "hi" }],
          };
          const failed500 = await session.call("forward", req, { accountId: ACCOUNT });
          assert.equal(failed500.status, 500);
          assert.equal(failed500.upstreamMaxTokens, CHAT_MAX);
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

  test(`forward [kind=${P.kind}]: custom: and custom-local: requests drop X-Private-Data and X-Agent-Intent`, async () => {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "POST" && req.url === "/v2/chat/completions") {
        return { status: 200, headers: { "content-type": "text/event-stream" }, body: OK_SSE };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        { nowMs: NOW, store: seedStore(P), config: platformConfig(P, upstream.url) },
        async (session) => {
          for (const model of ["custom:mine", "custom-local:mine"]) {
            await session.call("forward", { ...platformCtx(P, ACCOUNT), model, stream: false, messages: [{ role: "user", content: "hi" }] }, { accountId: ACCOUNT });
          }
          const customReqs = upstream.requests.filter((r) => r.url === "/v2/chat/completions");
          assert.equal(customReqs.length, 2);
          for (const req of customReqs) {
            assert.equal(header(req, "x-private-data"), "", `${req.body} must not carry X-Private-Data`);
            assert.equal(header(req, "x-agent-intent"), "");
            assert.equal(header(req, "x-agent-type"), "main");
            assert.equal(header(req, "x-agent-runtime"), "local-agent");
          }
          assert.equal(parseJsonBody(customReqs[0]).model, "custom:mine");
          assert.equal(parseJsonBody(customReqs[1]).model, "custom-local:mine");
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`forwardStream/translate [kind=${P.kind}]: thinking, tool calls, stop and usage frames`, async () => {
    await withPlugin({ nowMs: NOW }, async (session) => {
      const folded = await session.callMulti("__translateResponseEvents", [
        OK_SSE,
        false,
        CHAT_MODEL,
      ]);
      assert.deepEqual(
        folded.map((e) => e.Kind),
        [0, 1, 10, 11],
      );
      assert.equal(folded[0].MsgID, "chatcmpl-wb1");
      assert.equal(folded[0].Model, CHAT_MODEL);
      assert.equal(folded[1].Text, "wb-ok");
      assert.equal(folded[2].Stop, "stop");
      assert.equal(folded[3].Usage.Input, 3);
      assert.equal(folded[3].Usage.Output, 2);

      const foldedTool = await session.callMulti("__translateResponseEvents", [
        TOOL_SSE,
        false,
        CHAT_MODEL,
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
        { ...platformCtx(P, ACCOUNT), model: CHAT_MODEL, stream: true },
        TOOL_SSE,
        { accountId: ACCOUNT },
      );
      assert.deepEqual(
        streamed.map((e) => e.Kind),
        [0, 2, 1, 6, 7, 10, 11],
      );
      const start = streamed.find((e) => e.Kind === 0);
      assert.equal(start.MsgID, "chatcmpl-t1");
      assert.equal(start.Model, CHAT_MODEL);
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
      assert.ok(!logs.includes(P.accessToken));
      assert.ok(!logs.includes(P.refreshToken));
    });
  });
}

test("200 business envelope maps to a KError for non-stream fold and streaming first frame", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const folded = await session.callMulti("__translateResponseEvents", [
      BUSINESS_ENVELOPE,
      false,
      "deepseek-v4.1-flash",
    ]);
    assert.deepEqual(folded, [
      { Kind: 12, Text: "channel verification failed: 渠道校验未通过", Code: "11128", Status: 200 },
    ]);

    const foldedStream = await session.callMulti("__translateResponseEvents", [
      `data: ${BUSINESS_ENVELOPE}\n\n`,
      true,
      "deepseek-v4.1-flash",
    ]);
    assert.deepEqual(foldedStream, [
      { Kind: 12, Text: "channel verification failed: 渠道校验未通过", Code: "11128", Status: 200 },
    ]);

    const streamEvents = await session.callStream(
      { model: "deepseek-v4.1-flash", stream: true, accountId: ACCOUNT },
      `data: ${BUSINESS_ENVELOPE}\n\ndata: {"id":"chatcmpl-x","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"must-not-leak"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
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
      "deepseek-v4.1-flash",
    ]);
    assert.deepEqual(errorFrame, [{ Kind: 12, Text: "boom", Code: "rate_limit", Status: 200 }]);

    const scrubbed = await session.callMulti("__translateResponseEvents", [
      JSON.stringify({ code: 11128, msg: "rejected Bearer " + LEAK_SECRET }),
      false,
      "deepseek-v4.1-flash",
    ]);
    assert.equal(scrubbed.length, 1);
    assert.equal(scrubbed[0].Kind, 12);
    assert.equal(scrubbed[0].Text, "rejected Bearer ***");
    assert.ok(!JSON.stringify(scrubbed).includes(LEAK_SECRET));
  });
});

for (const P of PLATFORMS) {
  test(`forward [kind=${P.kind}]: reasoning-only assistant history goes upstream as reasoning field, empty assistant dropped`, async () => {
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "POST" && req.url === "/v2/chat/completions") {
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: 'data: {"id":"chatcmpl-wb2","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        { nowMs: NOW, store: seedStore(P), config: platformConfig(P, upstream.url) },
        async (session) => {
          // 透传形：assistant 只带 reasoning_content + 空 content（第一轮只回 thinking 时客户端存下的历史）。
          const res1 = await session.call(
            "forward",
            {
              ...platformCtx(P, ACCOUNT),
              model: P.chatModel,
              stream: false,
              catalogMaxOutput: P.chatModelMax,
              catalogModel: HOST_MODEL,
              messages: [
                { role: "user", content: "hi" },
                { role: "assistant", content: "", reasoning_content: "想了一会儿" },
                { role: "assistant", content: "" },
                { role: "user", content: "继续" },
              ],
            },
            { accountId: ACCOUNT },
          );
          assert.equal(res1.status, 200);
          assert.equal(res1.status, 200);
          // 上游流结束原因必须留痕（与 forward 同源译码）：只有 thinking 的一轮先看 finish 是 stop 还是 length。
          await session.callMulti("__translateResponseEvents", [
            'data: {"id":"x","choices":[{"index":0,"delta":{"reasoning_content":"t"},"finish_reason":"length"}]}\n\n',
            true,
            P.chatModel,
          ]);
          assert.ok(logsText(await session.logs()).includes("[WORKBUDDY] finish_reason=length"));
          const body1 = parseJsonBody(upstream.requests[0]);
          assert.deepEqual(body1.messages, [
            { role: "system", content: "You are CodeBuddy Code." },
            { role: "user", content: "hi" },
            { role: "assistant", reasoning: "想了一会儿" },
            { role: "user", content: "继续" },
          ]);

          // IR 形：assistant 只有 think 段，同样不得发成空消息。
          const res2 = await session.call(
            "forward",
            {
              ...platformCtx(P, ACCOUNT),
              model: P.chatModel,
              stream: false,
              catalogMaxOutput: P.chatModelMax,
              catalogModel: HOST_MODEL,
              messages: [
                { Role: "user", Parts: [{ Kind: "text", Text: "hi" }] },
                { Role: "assistant", Parts: [{ Kind: "think", Text: "思考中" }] },
                { Role: "user", Parts: [{ Kind: "text", Text: "继续" }] },
              ],
            },
            { accountId: ACCOUNT },
          );
          assert.equal(res2.status, 200);
          const body2 = parseJsonBody(upstream.requests[1]);
          assert.deepEqual(body2.messages, [
            { role: "system", content: "You are CodeBuddy Code." },
            { role: "user", content: "hi" },
            { role: "assistant", reasoning: "思考中" },
            { role: "user", content: "继续" },
          ]);
        },
      );
    } finally {
      await upstream.close();
    }
  });
}
