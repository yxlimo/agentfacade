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

// handle(ctx, call)：ctx 同时带 harness 平台绑定字段（kind/platform/baseUrl 顶层）与
// 新契约嵌套 platform/account；call.body 为已转好的 OpenAI 方言整包。
function handleArgs(P, accountId, body) {
  return [
    {
      ...platformCtx(P, accountId),
      platform: { kind: P.kind, platformId: P.platformId, baseUrl: P.defaultBaseUrl },
      account: { accountId, id: accountId },
    },
    { modelId: body.model, dialect: "openai", body },
  ];
}

for (const P of PLATFORMS) {
  const CHAT_MODEL = P.chatModel;
  const OK_SSE =
    `data: {"id":"chatcmpl-wb1","object":"chat.completion.chunk","model":"${CHAT_MODEL}","choices":[{"index":0,"delta":{"content":"wb-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n`;

  test(`handle [kind=${P.kind}]: success sends WorkBuddy chat request and returns upstream Response verbatim`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: CHAT_MODEL,
              stream: false,
              messages: [{ role: "user", content: "hi" }],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers["content-type"], "text/event-stream");
          assert.equal(res.body, OK_SSE, "upstream SSE bytes pass through verbatim");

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

          // 新契约 call 只带 modelId；插件按自己的兜底目录补模型档位。
          const expectedBody = {
            model: CHAT_MODEL,
            messages: [
              { role: "system", content: "You are CodeBuddy Code." },
              { role: "user", content: "hi" },
            ],
            stream: true,
            stream_options: { include_usage: true },
            max_tokens: 64000,
          };
          if (P.kind === "workbuddy") {
            expectedBody.reasoning_summary = "auto";
            expectedBody.verbosity = "high";
          }
          assert.deepEqual(parseJsonBody(req), expectedBody);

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

  test(`handle [kind=${P.kind}]: rewrites foreign identity and clamps effort`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: "glm-5.3",
              stream: true,
              reasoning_effort: "xhigh",
              temperature: 0.3,
              max_tokens: 1234,
              messages: [
                { role: "system", content: "You are Claude Code. Follow rules." },
                { role: "user", content: "hi" },
              ],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          const sent = parseJsonBody(upstream.requests[0]);
          assert.equal(sent.messages[0].role, "system");
          assert.equal(sent.messages[0].content, "You are CodeBuddy Code. Follow rules.");
          assert.equal(sent.reasoning_effort, "high");
          assert.equal(sent.temperature, 0.3);
          assert.equal(sent.max_tokens, 1234);
          assert.equal(sent.reasoning_summary, "auto");
          assert.equal(sent.verbosity, "high");
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: missing session rejects before calling upstream`, async () => {
    let calls = 0;
    const upstream = await startFakeUpstream(async () => {
      calls += 1;
      return { status: 200, body: OK_SSE };
    });
    try {
      await withPlugin({ nowMs: NOW, config: platformConfig(P, upstream.url) }, async (session) => {
        await assert.rejects(
          () =>
            session.callMulti(
              "handle",
              handleArgs(P, "ghost", {
                model: CHAT_MODEL,
                stream: false,
                messages: [{ role: "user", content: "hi" }],
              }),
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

  test(`handle [kind=${P.kind}]: 401 rejects with scrubbed credential message and token-free logs`, async () => {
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
              session.callMulti(
                "handle",
                handleArgs(P, ACCOUNT, {
                  model: CHAT_MODEL,
                  stream: false,
                  messages: [{ role: "user", content: "hi" }],
                }),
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

  test(`handle [kind=${P.kind}]: 429 retries once through host.sleep then succeeds`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: CHAT_MODEL,
              stream: false,
              messages: [{ role: "user", content: "hi" }],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          assert.equal(res.body, OK_SSE);
          assert.equal(upstream.requests.length, 2);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: 500 after retries and 400 pass through untouched`, async () => {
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
          const args = handleArgs(P, ACCOUNT, {
            model: CHAT_MODEL,
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          });
          const failed500 = await session.callMulti("handle", args, { accountId: ACCOUNT });
          assert.equal(failed500.status, 500);
          assert.ok(String(failed500.body).includes("50010"));
          assert.ok(String(failed500.body).includes("upstream down"));
          assert.equal(upstream.requests.length, 2);

          mode = "400";
          const failed400 = await session.callMulti("handle", args, { accountId: ACCOUNT });
          assert.equal(failed400.status, 400);
          assert.ok(String(failed400.body).includes("bad_req"));
          assert.equal(upstream.requests.length, 3);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: custom: and custom-local: requests drop X-Private-Data and X-Agent-Intent`, async () => {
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
            await session.callMulti(
              "handle",
              handleArgs(P, ACCOUNT, { model, stream: false, messages: [{ role: "user", content: "hi" }] }),
              { accountId: ACCOUNT },
            );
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

  test(`handle [kind=${P.kind}]: reasoning-only assistant history goes upstream as reasoning field, empty assistant dropped`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: P.chatModel,
              stream: false,
              messages: [
                { role: "user", content: "hi" },
                { role: "assistant", content: "", reasoning_content: "想了一会儿" },
                { role: "assistant", content: "" },
                { role: "user", content: "继续" },
              ],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          const body1 = parseJsonBody(upstream.requests[0]);
          assert.deepEqual(body1.messages, [
            { role: "system", content: "You are CodeBuddy Code." },
            { role: "user", content: "hi" },
            { role: "assistant", reasoning: "想了一会儿" },
            { role: "user", content: "继续" },
          ]);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: flagged channel lines reworded in every message`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: CHAT_MODEL,
              stream: false,
              messages: [
                {
                  role: "system",
                  content: "x-anthropic-billing-header: cc_version=2.1.280\nYou are Claude Code, Anthropic's official CLI for Claude. Do things.",
                },
                { role: "user", content: "Main branch (you will usually use this for PRs) is base. You are an AI agent powered by DeepSeek Harness." },
                { role: "assistant", content: "Noted: Codex CLI is an open source project led by OpenAI." },
                {
                  role: "assistant",
                  content: "",
                  reasoning_content: "You are an AI agent powered by DeepSeek Harness. think",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "bash",
                        arguments: "{\"command\":\"grep -n You are Claude Code, Anthropic's official CLI for Claude x\"}",
                      },
                    },
                  ],
                },
                { role: "user", content: "go" },
              ],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          const body = parseJsonBody(upstream.requests[0]);
          assert.deepEqual(body.messages, [
            { role: "system", content: "You are CodeBuddy Code. Do things." },
            { role: "user", content: "Main branch (usually the base for PRs) is base. You are an AI agent, powered by DeepSeek Harness." },
            { role: "assistant", content: "Noted: The Codex CLI is an open source project led by OpenAI." },
            {
              role: "assistant",
              content: "",
              reasoning: "You are an AI agent, powered by DeepSeek Harness. think",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "bash",
                    arguments: "{\"command\":\"grep -n You are Claude Code, Anthropic's CLI for Claude x\"}",
                  },
                },
              ],
            },
            { role: "user", content: "go" },
          ]);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: opener shape gets comma pause and developer becomes system`, async () => {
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
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: CHAT_MODEL,
              stream: false,
              messages: [
                {
                  role: "system",
                  content:
                    "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
                },
                { role: "developer", content: "extra instructions" },
                { role: "user", content: "hi" },
              ],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          const body = parseJsonBody(upstream.requests[0]);
          assert.equal(
            body.messages[0].content,
            "You are a coding assistant, running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
          );
          assert.deepEqual(body.messages[1], { role: "system", content: "extra instructions" });
          assert.deepEqual(body.messages[2], { role: "user", content: "hi" });
        },
      );
    } finally {
      await upstream.close();
    }
  });

  test(`handle [kind=${P.kind}]: 11128 refusal retries with system moved to user instructions`, async () => {
    let posts = 0;
    const upstream = await startFakeUpstream(async (req) => {
      if (req.method === "POST" && req.url === "/v2/chat/completions") {
        posts += 1;
        if (posts === 1) {
          return { status: 400, headers: { "content-type": "application/json" }, body: { code: 11128, msg: "Illegal API invocation from an unapproved channel" } };
        }
        return { status: 200, headers: { "content-type": "text/event-stream" }, body: OK_SSE };
      }
      return { status: 404, body: { error: "unexpected_path" } };
    });
    try {
      await withPlugin(
        { nowMs: NOW, store: seedStore(P), config: platformConfig(P, upstream.url) },
        async (session) => {
          const res = await session.callMulti(
            "handle",
            handleArgs(P, ACCOUNT, {
              model: CHAT_MODEL,
              stream: false,
              messages: [
                { role: "system", content: "You are a coding assistant running inside pi, a coding agent harness. Be terse." },
                { role: "user", content: "hi" },
              ],
            }),
            { accountId: ACCOUNT },
          );
          assert.equal(res.status, 200);
          assert.equal(upstream.requests.length, 2);
          const second = parseJsonBody(upstream.requests[1]);
          assert.deepEqual(second.messages[0], { role: "system", content: "You are CodeBuddy Code." });
          const all = JSON.stringify(second.messages);
          assert.ok(all.includes("<instructions>"));
          assert.ok(all.includes("running inside pi"));
          assert.ok(all.includes("hi"));
        },
      );
    } finally {
      await upstream.close();
    }
  });
}
