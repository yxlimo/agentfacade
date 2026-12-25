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
const TOKEN = "zc-token-fake";
const MESSAGES_PATH = "/api/v1/zcode-plan/anthropic/v1/messages";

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

function storeWith() {
  return { [ACCOUNT]: { [SESSION_KEY]: sessionWith() } };
}

function handleArgs(call) {
  return [{ platform: {}, account: { accountId: ACCOUNT, id: ACCOUNT } }, call];
}

test("handle：请求体改写、模型小写、默认 max_tokens、出站头与 session 映射", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    if (req.method === "POST" && req.url === MESSAGES_PATH) {
      return { status: 200, body: fixtureJson("anthropic-message.json") };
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
        const sid = "session_0123456789abcdef0123456789abcdef";
        const call = {
          modelId: "GLM-5.3",
          dialect: "openai",
          body: {
            metadata: { user_id: sid },
            model: "GLM-5.3",
            stream: false,
            messages: [{ role: "user", content: "hi" }],
            system: "caller sys",
            tools: [{ name: "read" }, { name: "bash" }],
            output_config: { effort: "high" },
          },
        };
        const result = await session.callMulti("handle", handleArgs(call), { accountId: ACCOUNT });
        assert.equal(result.status, 200);
        assert.ok(String(result.body).includes('"glm-5.3"') || String(result.body).includes("GLM-5.3"));

        assert.equal(upstream.requests.length, 1);
        const r = upstream.requests[0];
        assert.equal(r.method, "POST");
        assert.equal(r.url, MESSAGES_PATH);
        assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(r.headers["x-api-key"], TOKEN);
        assert.equal(r.headers["anthropic-version"], "2023-06-01");
        assert.equal(
          r.headers["anthropic-beta"],
          "mid-conversation-system-2026-04-07",
        );
        assert.equal(r.headers["content-type"], "application/json");
        assert.equal(r.headers["http-referer"], upstream.url);
        assert.equal(
          r.headers["user-agent"],
          "ZCode/4.2.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24",
        );
        assert.equal(r.headers["x-zcode-app-version"], "4.2.0");
        assert.equal(r.headers["x-title"], "Z Code@electron");
        assert.equal(r.headers["x-release-channel"], "production");
        assert.equal(r.headers["x-client-language"], "zh-CN");
        assert.equal(r.headers["x-client-timezone"], "Asia/Shanghai");
        assert.equal(r.headers["x-zcode-agent"], "glm");
        assert.equal(r.headers["x-platform"], "win32-x64");
        assert.equal(r.headers["x-os-category"], "windows");
        assert.equal(r.headers["x-os-version"], "10.0.26300");
        assert.equal(r.headers["x-zcode-session-type"], "main");
        assert.equal(r.headers["x-zcode-query-source"], "main_turn");
        assert.equal(r.headers["x-session-id"], sid);
        assert.ok(r.headers["x-request-id"].length > 0);
        assert.ok(r.headers["x-zcode-trace-id"].length > 0);
        assert.ok(r.headers["x-query-id"].length > 0);
        assert.equal(r.headers.accept, "application/json");

        const body = JSON.parse(r.body);
        assert.equal(body.model, "glm-5.3");
        assert.equal(body.stream, false);
        assert.equal(body.max_tokens, 128000);
        assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
        assert.equal(body.thinking.type, "enabled");
        assert.deepEqual(body.output_config, { effort: "high" });

        assert.equal(Array.isArray(body.system), true);
        assert.equal(body.system.length, 3);
        assert.equal(body.system[0].text, "You are ZCode, an interactive agent");
        assert.ok(
          body.system[1].text.startsWith(
            "\nYou are an agent working with the user toward their goals,",
          ),
        );
        assert.ok(body.system[2].text.includes("caller sys"));
        assert.ok(body.system[2].text.includes("# Tool names"));
        assert.ok(body.system[2].text.includes("bash, read"));
        assert.ok(
          body.system[2].text.includes(
            "Do not call tools this harness does not have (Skill, NotebookEdit, WebSearch).",
          ),
        );
        assert.deepEqual(JSON.parse(body.metadata.user_id), {
          device_id: "device-fake",
          account_uuid: "",
          session_id: sid,
        });

        // 裸 32 hex 的客户端会话 id 同样补 session_ 前缀并命中同一映射。
        const result2 = await session.callMulti(
          "handle",
          handleArgs({ ...call, body: { ...call.body, metadata: { user_id: "0123456789abcdef0123456789abcdef" } } }),
          { accountId: ACCOUNT },
        );
        assert.equal(result2.status, 200);
        assert.equal(upstream.requests.length, 2);
        const r2 = upstream.requests[1];
        assert.equal(r2.headers["x-session-id"], sid);
        assert.equal(
          JSON.parse(JSON.parse(r2.body).metadata.user_id).session_id,
          sid,
        );
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle：anthropic 直通 max_tokens、GLM-5.4 无档位、关思考写法", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 200,
    body: {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "glm-5.4",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  }));
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const base = {
          dialect: "anthropic",
          body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        };
        const callWith = (modelId, bodyExtra) => ({
          ...base,
          modelId,
          body: { ...base.body, model: modelId, ...bodyExtra },
        });

        const r1 = await session.callMulti(
          "handle",
          handleArgs(callWith("GLM-5.4", { max_tokens: 4096 })),
          { accountId: ACCOUNT },
        );
        assert.equal(r1.status, 200);
        const b1 = JSON.parse(upstream.requests[0].body);
        assert.equal(b1.model, "glm-5.4");
        assert.equal(b1.max_tokens, 4096);
        assert.deepEqual(b1.thinking, { type: "enabled" });
        assert.equal(b1.output_config, undefined);

        const r2 = await session.callMulti(
          "handle",
          handleArgs(callWith("GLM-5.3", { max_tokens: 100, thinking: { type: "disabled" } })),
          { accountId: ACCOUNT },
        );
        assert.equal(r2.status, 200);
        const b2 = JSON.parse(upstream.requests[1].body);
        assert.deepEqual(b2.thinking, { type: "disabled" });
        assert.equal(b2.output_config, undefined);

        await session.callMulti(
          "handle",
          handleArgs(callWith("GLM-5.3", { max_tokens: 100, effort: "off" })),
          { accountId: ACCOUNT },
        );
        const b3 = JSON.parse(upstream.requests[2].body);
        assert.deepEqual(b3.thinking, { type: "disabled" });
        assert.equal(b3.output_config, undefined);

        await session.callMulti(
          "handle",
          handleArgs(callWith("GLM-5.3", { max_tokens: 100, output_config: { effort: "low" } })),
          { accountId: ACCOUNT },
        );
        const b4 = JSON.parse(upstream.requests[3].body);
        assert.deepEqual(b4.thinking, { type: "enabled" });
        assert.deepEqual(b4.output_config, { effort: "low" });
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle：非 2xx 原样返回、200 业务码改状态码返回", async () => {
  const upstream = await startFakeUpstream(async (req) => {
    const body = JSON.parse(req.body);
    if (body.model === "glm-5.3") {
      return {
        status: 429,
        headers: { "retry-after": "12" },
        body: "rate limited",
      };
    }
    return { status: 200, body: { code: 1005, msg: "额度没了" } };
  });
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        const base = {
          dialect: "anthropic",
          body: { stream: false, max_tokens: 100, messages: [{ role: "user", content: "hi" }] },
        };
        const limited = await session.callMulti(
          "handle",
          handleArgs({ ...base, modelId: "GLM-5.3", body: { ...base.body, model: "GLM-5.3" } }),
          { accountId: ACCOUNT },
        );
        assert.equal(limited.status, 429);
        assert.equal(limited.headers["retry-after"], "12");
        assert.equal(limited.body, "rate limited");

        const business = await session.callMulti(
          "handle",
          handleArgs({ ...base, modelId: "GLM-5.4", body: { ...base.body, model: "GLM-5.4" } }),
          { accountId: ACCOUNT },
        );
        assert.equal(business.status, 402, "business code 1005 peek maps to 402");
        assert.ok(String(business.body).includes("额度没了"));
      },
    );
  } finally {
    await upstream.close();
  }
});

test("handle：401 抛重登错误且日志不含 token；无会话给出登录提示", async () => {
  const upstream = await startFakeUpstream(async () => ({
    status: 401,
    body: "bad token",
  }));
  try {
    await withPlugin(
      {
        config: { ZCODE_BASE_URL: upstream.url },
        store: storeWith(),
        nowMs: NOW,
      },
      async (session) => {
        await assert.rejects(
          () =>
            session.callMulti(
              "handle",
              handleArgs({
                modelId: "GLM-5.3",
                dialect: "anthropic",
                body: {
                  model: "GLM-5.3",
                  stream: false,
                  max_tokens: 100,
                  messages: [{ role: "user", content: "hi" }],
                },
              }),
              { accountId: ACCOUNT },
            ),
          /重新登录/,
        );
        const logs = JSON.stringify(await session.logs());
        assert.ok(logs.includes("上游 401"));
        assert.equal(logs.includes(TOKEN), false);
      },
    );
  } finally {
    await upstream.close();
  }
  await withPlugin(
    { config: { ZCODE_BASE_URL: "http://127.0.0.1:1" }, nowMs: NOW },
    async (session) => {
      await assert.rejects(
        () =>
          session.callMulti(
            "handle",
            handleArgs({
              modelId: "GLM-5.3",
              dialect: "anthropic",
              body: {
                model: "GLM-5.3",
                stream: false,
                max_tokens: 100,
                messages: [{ role: "user", content: "hi" }],
              },
            }),
            { accountId: ACCOUNT },
          ),
        /还没有登录/,
      );
    },
  );
});

test("handle：无会话给出登录提示（不打上游）", async () => {
  await withPlugin(
    { config: { ZCODE_BASE_URL: "http://127.0.0.1:1" }, nowMs: NOW },
    async (session) => {
      await assert.rejects(
        () =>
          session.callMulti(
            "handle",
            handleArgs({
              modelId: "GLM-5.3",
              dialect: "anthropic",
              body: {
                model: "GLM-5.3",
                stream: false,
                max_tokens: 100,
                messages: [{ role: "user", content: "hi" }],
              },
            }),
            { accountId: ACCOUNT },
          ),
        /还没有登录/,
      );
    },
  );
});
