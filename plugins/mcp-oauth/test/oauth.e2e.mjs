// plugins/mcp-oauth 的真运行时 e2e：插件在 Go 宿主的 moejs 里执行，Node 只
// 编排假授权服务器/假上游并断言结果。
//
// 覆盖：元数据发现（401 质询优先、well-known 回退）、客户端注册优先级
// （预注册 > CIMD > DCR，DCR 按 issuer 绑定 store）、PKCE S256、RFC 8707
// resource、RFC 9207 iss 校验（成功/失败/错误响应）、换取令牌、commit、
// exchangeCode、mcpAuthHeaders 三态、mcpAuthRefresh 轮换与失败清会话。
//
// 合成值一律标 privacy:allow，不是任何真实令牌。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { withPlugin, startFakeUpstream } from "./harness.mjs";

const ACCOUNT = "acc-oauth";
const ISSUER = "/auth";
const CODE_TOKEN = "sk-TESTONLY-access-code"; // privacy:allow
const REFRESHED_TOKEN = "sk-TESTONLY-access-refreshed"; // privacy:allow
const REFRESH_TOKEN = "sk-TESTONLY-refresh"; // privacy:allow

function s256(verifier) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function parseQuery(url) {
  return new URL(url).searchParams;
}

// fakeAuthServer 起一个假 MCP 上游 + 假授权服务器。challenge 为 false 时
// MCP 端点不回 401，用来测 well-known 回退。
async function fakeAuthServer(options = {}) {
  const state = {
    registrationRequests: 0,
    tokenRequests: [],
    exchangeCodes: new Set(),
    refreshCalls: 0,
    failRefresh: false,
    handoffRequests: [],
    handoffCallbackUri: "",
    handoffStatusCode: 0,
    tokenIssuer: "",
  };
  const server = await startFakeUpstream(async (entry) => {
    const url = new URL(entry.url, "http://placeholder");
    const path = url.pathname;
    if (path === "/mcp") {
      if (!options.challenge) return { status: 404, body: { error: "not_found" } };
      return {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${server.url}/prm"`, // privacy:allow — 编造的样例
          "content-type": "application/json",
        },
        body: { error: "unauthorized" },
      };
    }
    if (path === "/.well-known/oauth-protected-resource/mcp" && options.emptyPathCandidate) {
      return { status: 200, body: { resource: `${server.url}/mcp` } };
    }
    if (path === "/prm" || path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource") {
      return {
        status: 200,
        body: {
          resource: `${server.url}/mcp`,
          authorization_servers: [`${server.url}${ISSUER}`],
          scopes_supported: ["mcp.read"],
        },
      };
    }
    if (path === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return {
        status: 200,
        body: {
          issuer: `${server.url}${ISSUER}`,
          authorization_endpoint: `${server.url}${ISSUER}/authorize`,
          token_endpoint: `${server.url}${ISSUER}/token`,
          registration_endpoint: `${server.url}${ISSUER}/register`,
          client_id_metadata_document_supported: options.cimd === true,
          authorization_response_iss_parameter_supported: options.issParameterSupported === true,
          ...(options.handoff === true ? { authorization_handoff_endpoint: `${server.url}${ISSUER}/handoff` } : {}),
        },
      };
    }
    if (path === `${ISSUER}/register`) {
      state.registrationRequests += 1;
      return { status: 200, body: { client_id: "dcr-client-1", token_endpoint_auth_method: "none" } };
    }
    if (path === `${ISSUER}/token`) {
      const form = new URLSearchParams(entry.body);
      state.tokenRequests.push({ form: Object.fromEntries(form), headers: entry.headers });
      if (form.get("grant_type") === "refresh_token") {
        state.refreshCalls += 1;
        if (state.failRefresh) {
          return { status: 400, body: { error: "invalid_grant" } };
        }
        return {
          status: 200,
          body: {
            access_token: REFRESHED_TOKEN,
            refresh_token: "sk-TESTONLY-refresh-2", // privacy:allow
            token_type: "Bearer",
            expires_in: 3600,
            issuer: state.tokenIssuer || `${server.url}${ISSUER}`,
          },
        };
      }
      if (!state.exchangeCodes.has(String(form.get("code") ?? ""))) {
        return { status: 400, body: { error: "invalid_grant", error_description: "SECRET-NOT-REAL" } }; // privacy:allow
      }
      return {
        status: 200,
        body: {
          access_token: CODE_TOKEN,
          refresh_token: REFRESH_TOKEN,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp.read",
          issuer: state.tokenIssuer || `${server.url}${ISSUER}`,
        },
      };
    }
    if (path === `${ISSUER}/handoff`) {
      const form = new URLSearchParams(entry.body);
      state.handoffRequests.push({ form: Object.fromEntries(form), headers: entry.headers });
      if (state.handoffStatusCode) return { status: state.handoffStatusCode, body: { error: "invalid_request" } };
      if (!state.handoffCallbackUri) return { status: 202, body: { status: "pending" } };
      return { status: 200, body: { status: "complete", callback_uri: state.handoffCallbackUri } };
    }
    return { status: 404, body: { error: "not_found" } };
    return { status: 404, body: { error: "not_found" } };
  });
  return { server, state };
}

function beginContext(server, overrides = {}) {
  return {
    accountId: ACCOUNT,
    serverId: "demo",
    serverUrl: `${server.url}/mcp`,
    origin: "https://panel.example",
    ...overrides,
  };
}

test("begin：元数据发现、PKCE S256、RFC 8707 resource、DCR 按 issuer 存 store", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
        accountId: ACCOUNT,
      });
      assert.equal(ticket.method, "browser");
      assert.equal(ticket.expiresAtMs, 1_700_000_000_000 + 10 * 60 * 1000);
      const query = parseQuery(ticket.authorizationUrl);
      assert.equal(query.get("response_type"), "code");
      assert.equal(query.get("client_id"), "dcr-client-1");
      assert.equal(query.get("redirect_uri"), "https://panel.example/mcp/oauth/callback");
      assert.equal(query.get("code_challenge_method"), "S256");
      assert.equal(query.get("resource"), `${server.url}/mcp`);
      assert.equal(query.get("state"), ticket.state.state);
      assert.notEqual(ticket.state.state, "");
      assert.notEqual(ticket.state.verifier, "");
      // challenge 必须真的是 verifier 的 S256 摘要。
      assert.equal(query.get("code_challenge"), s256(ticket.state.verifier));
      assert.equal(state.registrationRequests, 1);

      const stored = await session.storeGet(`oauth:client:${server.url}${ISSUER}`, ACCOUNT);
      assert.equal(stored.clientId, "dcr-client-1");
      assert.equal(stored.issuer, `${server.url}${ISSUER}`);

      // 第二次 begin 复用按 issuer 绑定过的注册，不再打注册端点。
      const second = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
        accountId: ACCOUNT,
      });
      assert.equal(parseQuery(second.authorizationUrl).get("client_id"), "dcr-client-1");
      assert.equal(state.registrationRequests, 1);
      // 每次登录都要新的 verifier/state。
      assert.notEqual(second.state.verifier, ticket.state.verifier);
      assert.notEqual(second.state.state, ticket.state.state);
    });
  } finally {
    await server.close();
  }
});

test("begin：401 质询缺失时回退 well-known 路径插入式发现", async () => {
  const { server } = await fakeAuthServer({ challenge: false });
  try {
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], { accountId: ACCOUNT });
      assert.equal(parseQuery(ticket.authorizationUrl).get("code_challenge_method"), "S256");
      // 没有质询时走路径插入式 well-known（先于根 well-known）。
      const paths = server.requests.map((entry) => String(entry.url).split("?")[0]);
      assert.ok(paths.includes("/.well-known/oauth-protected-resource/mcp"));
      assert.ok(!paths.includes("/prm"));
    });
  } finally {
    await server.close();
  }
});

test("begin：路径插入式 PRM 缺 authorization_servers 时回退根文档", async () => {
  const { server } = await fakeAuthServer({ challenge: false, emptyPathCandidate: true });
  try {
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], { accountId: ACCOUNT });
      assert.equal(parseQuery(ticket.authorizationUrl).get("code_challenge_method"), "S256");
      const paths = server.requests.map((entry) => String(entry.url).split("?")[0]);
      assert.ok(paths.includes("/.well-known/oauth-protected-resource/mcp"));
      assert.ok(paths.includes("/.well-known/oauth-protected-resource"));
    });
  } finally {
    await server.close();
  }
});

test("poll：令牌响应声明的 issuer 与票据不一致时拒绝落会话", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], { accountId: ACCOUNT });
      state.exchangeCodes.add("code-foreign-issuer");
      state.tokenIssuer = `${server.url}/other`;
      const failed = await session.callMulti(
        "loginFlow.poll",
        [null, {}, { ...ticket.state, callback: { state: ticket.state.state, code: "code-foreign-issuer", iss: ticket.state.issuer } }],
        { accountId: ACCOUNT },
      );
      assert.equal(failed.state, "failed");
      assert.equal(failed.session, undefined);
    });
  } finally {
    await server.close();
  }
});

test("begin：预注册 client_id 优先于 DCR", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    await withPlugin(
      {
        store: { [ACCOUNT]: {} },
        nowMs: 1_700_000_000_000,
        config: { MCP_OAUTH_CLIENT_ID: "pre-client", MCP_OAUTH_CLIENT_SECRET: "sk-TESTONLY-secret" }, // privacy:allow
      },
      async (session) => {
        const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
          accountId: ACCOUNT,
        });
        assert.equal(parseQuery(ticket.authorizationUrl).get("client_id"), "pre-client");
        assert.equal(ticket.state.clientSecret, "sk-TESTONLY-secret"); // privacy:allow
        assert.equal(state.registrationRequests, 0);

        // confidential 预注册客户端：换令牌时必须真的把密钥送到令牌端点，否则
        // 只是「界面上看起来登录过」而线上会 401。
        state.exchangeCodes.add("code-pre");
        const approved = await session.callMulti(
          "loginFlow.poll",
          [null, {}, { ...ticket.state, callback: { state: ticket.state.state, code: "code-pre", iss: ticket.state.issuer } }],
          { accountId: ACCOUNT },
        );
        assert.equal(approved.state, "approved");
        const form = state.tokenRequests.at(-1).form;
        assert.equal(form.client_id, "pre-client");
        assert.equal(form.client_secret, "sk-TESTONLY-secret"); // privacy:allow
      },
    );
  } finally {
    await server.close();
  }
});

test("begin：元数据声明支持 CIMD 且有配置时用文档 URL 作 client_id", async () => {
  const { server, state } = await fakeAuthServer({ cimd: true });
  try {
    await withPlugin(
      {
        store: { [ACCOUNT]: {} },
        config: { MCP_OAUTH_CLIENT_METADATA_URL: `${server.url}/client-metadata.json` },
      },
      async (session) => {
        const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
          accountId: ACCOUNT,
        });
        assert.equal(parseQuery(ticket.authorizationUrl).get("client_id"), `${server.url}/client-metadata.json`);
        assert.equal(state.registrationRequests, 0);
      },
    );
  } finally {
    await server.close();
  }
});

test("begin：没有 origin 时用配置的回调地址；都没有就明确报错", async () => {
  const { server } = await fakeAuthServer();
  try {
    await withPlugin(
      {
        store: { [ACCOUNT]: {} },
        config: { MCP_OAUTH_REDIRECT_URI: "http://gateway.local/mcp/oauth/callback" },
      },
      async (session) => {
        const ticket = await session.callMulti(
          "loginFlow.begin",
          [null, beginContext(server, { origin: "" })],
          { accountId: ACCOUNT },
        );
        assert.equal(parseQuery(ticket.authorizationUrl).get("redirect_uri"), "http://gateway.local/mcp/oauth/callback");
      },
    );
    await withPlugin({ store: { [ACCOUNT]: {} }, config: {} }, async (session) => {
      await assert.rejects(
        () => session.callMulti("loginFlow.begin", [null, beginContext(server, { origin: "" })], { accountId: ACCOUNT }),
        /MCP_OAUTH_REDIRECT_URI/,
      );
    });
  } finally {
    await server.close();
  }
});

test("begin/poll：无浏览器来源但有 authorization_handoff_endpoint 时用 loopback 回调并轮询取结果", async () => {
  const { server, state } = await fakeAuthServer({ handoff: true });
  try {
    state.exchangeCodes.add("code-handoff");
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      // A non-loopback http origin cannot be an OAuth redirect URI; with a handoff
      // endpoint the flow falls back to a loopback callback instead.
      const ticket = await session.callMulti(
        "loginFlow.begin",
        [null, beginContext(server, { origin: "http://panel.example:6450" })],
        { accountId: ACCOUNT },
      );
      const query = parseQuery(ticket.authorizationUrl);
      assert.equal(query.get("redirect_uri"), "http://localhost/mcp/oauth/callback");
      assert.equal(query.get("code_challenge"), ticket.state.codeChallenge);
      const flat = { ...ticket.state };

      const pending = await session.callMulti("loginFlow.poll", [null, {}, flat], { accountId: ACCOUNT });
      assert.equal(pending.state, "pending");
      assert.equal(state.handoffRequests.length, 1);
      assert.equal(state.handoffRequests[0].form.state, flat.state);
      assert.equal(state.handoffRequests[0].form.code_challenge, flat.codeChallenge);
      assert.equal(state.handoffRequests[0].headers["content-type"], "application/x-www-form-urlencoded");

      state.handoffCallbackUri =
        `http://localhost/mcp/oauth/callback?code=code-handoff&state=${encodeURIComponent(flat.state)}`;
      const approved = await session.callMulti("loginFlow.poll", [null, {}, flat], { accountId: ACCOUNT });
      assert.equal(approved.state, "approved");
      assert.equal(approved.session.accessToken, CODE_TOKEN);
      const tokenForm = state.tokenRequests.at(-1).form;
      assert.equal(tokenForm.code, "code-handoff");
      assert.equal(tokenForm.redirect_uri, "http://localhost/mcp/oauth/callback");
    });

    await withPlugin({ store: { [ACCOUNT]: {} }, config: {} }, async (session) => {
      const ticket = await session.callMulti(
        "loginFlow.begin",
        [null, beginContext(server, { origin: "" })],
        { accountId: ACCOUNT },
      );
      const flat = { ...ticket.state };
      state.handoffStatusCode = 400;
      const failed = await session.callMulti("loginFlow.poll", [null, {}, flat], { accountId: ACCOUNT });
      assert.equal(failed.state, "failed");
    });
  } finally {
    await server.close();
  }
});

test("poll：元数据未声明支持 iss 参数时缺省 iss 可用，声明支持时缺失 iss 必须拒绝", async () => {
  const loose = await fakeAuthServer();
  try {
    loose.state.exchangeCodes.add("code-no-iss");
    await withPlugin({ store: { [ACCOUNT]: {} } }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(loose.server)], {
        accountId: ACCOUNT,
      });
      const flat = { ...ticket.state };
      const approved = await session.callMulti(
        "loginFlow.poll",
        [null, {}, { ...flat, callback: { state: flat.state, code: "code-no-iss" } }],
        { accountId: ACCOUNT },
      );
      assert.equal(approved.state, "approved");
    });
  } finally {
    await loose.server.close();
  }

  const strict = await fakeAuthServer({ issParameterSupported: true });
  try {
    strict.state.exchangeCodes.add("code-missing-iss");
    await withPlugin({ store: { [ACCOUNT]: {} } }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(strict.server)], {
        accountId: ACCOUNT,
      });
      const flat = { ...ticket.state };
      const rejected = await session.callMulti(
        "loginFlow.poll",
        [null, {}, { ...flat, callback: { state: flat.state, code: "code-missing-iss" } }],
        { accountId: ACCOUNT },
      );
      assert.equal(rejected.state, "failed");
      assert.equal(strict.state.tokenRequests.length, 0);
    });
  } finally {
    await strict.server.close();
  }
});

test("poll：无回调保持 pending，回调 code 换令牌并落会话", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    state.exchangeCodes.add("code-1");
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
        accountId: ACCOUNT,
      });
      const flat = { ...ticket.state };
      const pending = await session.callMulti("loginFlow.poll", [null, {}, flat], { accountId: ACCOUNT });
      assert.equal(pending.state, "pending");

      const withCallback = {
        ...flat,
        callback: { state: flat.state, code: "code-1", iss: flat.issuer },
      };
      const approved = await session.callMulti("loginFlow.poll", [null, {}, withCallback], {
        accountId: ACCOUNT,
      });
      assert.equal(approved.state, "approved");
      assert.equal(approved.session.accessToken, CODE_TOKEN);
      assert.equal(approved.session.refreshToken, REFRESH_TOKEN);
      assert.equal(approved.session.issuer, `${server.url}${ISSUER}`);
      assert.equal(approved.session.expiresAtMs, 1_700_000_000_000 + 3600 * 1000);
      const tokenForm = state.tokenRequests.at(-1).form;
      assert.equal(tokenForm.grant_type, "authorization_code");
      assert.equal(tokenForm.code, "code-1");
      assert.equal(tokenForm.code_verifier, flat.verifier);
      assert.equal(tokenForm.redirect_uri, "https://panel.example/mcp/oauth/callback");
      assert.equal(tokenForm.resource, `${server.url}/mcp`);

      // commit 把会话写进账号作用域的 session:provider 槽。
      const credentialId = await session.callMulti("loginFlow.commit", [null, { accountId: ACCOUNT }, approved.session], {
        accountId: ACCOUNT,
      });
      assert.equal(credentialId, `session:provider:${ACCOUNT}`);
      const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
      assert.equal(stored.accessToken, CODE_TOKEN);
    });
  } finally {
    await server.close();
  }
});

test("poll：state 或 iss 不符、错误响应 iss 不符都不换令牌", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    state.exchangeCodes.add("code-2");
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
        accountId: ACCOUNT,
      });
      const flat = { ...ticket.state };

      const wrongState = await session.callMulti(
        "loginFlow.poll",
        [null, {}, { ...flat, callback: { state: "other-state", code: "code-2", iss: flat.issuer } }],
        { accountId: ACCOUNT },
      );
      assert.equal(wrongState.state, "failed");

      const wrongIss = await session.callMulti(
        "loginFlow.poll",
        [null, {}, { ...flat, callback: { state: flat.state, code: "code-2", iss: `${server.url}/other` } }],
        { accountId: ACCOUNT },
      );
      assert.equal(wrongIss.state, "failed");

      const errorWithBadIss = await session.callMulti(
        "loginFlow.poll",
        [
          null,
          {},
          {
            ...flat,
            callback: {
              state: flat.state,
              error: "temporarily_unavailable",
              error_description: "SECRET-NOT-REAL", // privacy:allow
              iss: `${server.url}/other`,
            },
          },
        ],
        { accountId: ACCOUNT },
      );
      assert.equal(errorWithBadIss.state, "failed");
      // 错误描述不得出现在文案里。
      assert.ok(!String(errorWithBadIss.message).includes("SECRET-NOT-REAL"));
    });
    // 三次 poll 都没换令牌：令牌端点只被成功那条路径打过。
    assert.equal(state.tokenRequests.length, 0);
  } finally {
    await server.close();
  }
});

test("exchangeCode：用票据里的 tokenEndpoint/verifier 做手动回填", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    state.exchangeCodes.add("code-manual");
    await withPlugin({ store: { [ACCOUNT]: {} }, nowMs: 1_700_000_000_000 }, async (session) => {
      const ticket = await session.callMulti("loginFlow.begin", [null, beginContext(server)], {
        accountId: ACCOUNT,
      });
      const out = await session.callMulti(
        "loginFlow.exchangeCode",
        [null, { accountId: ACCOUNT, ticket: { ...ticket.state } }, "code-manual"],
        { accountId: ACCOUNT },
      );
      assert.equal(out.ok, true);
      assert.equal(out.session.accessToken, CODE_TOKEN);
      assert.equal(state.tokenRequests.at(-1).form.code, "code-manual");
    });
    await withPlugin({ store: { [ACCOUNT]: {} } }, async (session) => {
      await assert.rejects(
        () => session.callMulti("loginFlow.exchangeCode", [null, { accountId: ACCOUNT }, "code"], { accountId: ACCOUNT }),
        /票据/,
      );
    });
  } finally {
    await server.close();
  }
});

test("mcpAuthHeaders：ready / missing / expired 三态", async () => {
  await withPlugin(
    {
      store: {
        [ACCOUNT]: {
          [`session:provider:${ACCOUNT}`]: {
            accessToken: CODE_TOKEN,
            refreshToken: REFRESH_TOKEN,
            expiresAtMs: 1_700_000_100_000,
            tokenEndpoint: "http://127.0.0.1:9/token",
            issuer: "issuer",
            clientId: "c",
          },
        },
      },
      nowMs: 1_700_000_000_000,
    },
    async (session) => {
      const ready = await session.callMulti("mcpAuthHeaders", [null, { serverId: "demo", serverUrl: "u", accountId: ACCOUNT }], {
        accountId: ACCOUNT,
      });
      assert.equal(ready.state, "ready");
      assert.equal(ready.headers.Authorization, `Bearer ${CODE_TOKEN}`);
      // 提前 30 秒判过期：剩余 40 秒时仍然 ready。
      await session.clockAdvance(60_000);
      const stillReady = await session.callMulti(
        "mcpAuthHeaders",
        [null, { serverId: "demo", serverUrl: "u", accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      assert.equal(stillReady.state, "ready");
      // 剩余不足 30 秒就不再发旧令牌。
      await session.clockAdvance(10_000);
      const expired = await session.callMulti(
        "mcpAuthHeaders",
        [null, { serverId: "demo", serverUrl: "u", accountId: ACCOUNT }],
        { accountId: ACCOUNT },
      );
      assert.equal(expired.state, "expired");
      assert.deepEqual(expired.headers, {});
    },
  );
  await withPlugin({ store: { [ACCOUNT]: {} } }, async (session) => {
    const missing = await session.callMulti("mcpAuthHeaders", [null, { accountId: ACCOUNT }], { accountId: ACCOUNT });
    assert.equal(missing.state, "missing");
    assert.deepEqual(missing.headers, {});
  });
});

test("mcpAuthRefresh：轮换成功返回新头，失败清会话且不回旧令牌", async () => {
  const { server, state } = await fakeAuthServer();
  try {
    const expiredSession = {
      accessToken: CODE_TOKEN,
      refreshToken: REFRESH_TOKEN,
      expiresAtMs: 1_600_000_000_000,
      tokenEndpoint: `${server.url}${ISSUER}/token`,
      issuer: `${server.url}${ISSUER}`,
      clientId: "dcr-client-1",
      resource: `${server.url}/mcp`,
    };
    await withPlugin(
      {
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: expiredSession } },
        nowMs: 1_700_000_000_000,
      },
      async (session) => {
        const refreshed = await session.callMulti(
          "mcpAuthRefresh",
          [null, { accountId: ACCOUNT }, { status: 401, wwwAuthenticate: "Bearer" }],
          { accountId: ACCOUNT },
        );
        assert.equal(refreshed.state, "ready");
        assert.equal(refreshed.headers.Authorization, `Bearer ${REFRESHED_TOKEN}`);
        const form = state.tokenRequests.at(-1).form;
        assert.equal(form.grant_type, "refresh_token");
        assert.equal(form.refresh_token, REFRESH_TOKEN);
        assert.equal(form.resource, `${server.url}/mcp`);
        const stored = await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT);
        assert.equal(stored.accessToken, REFRESHED_TOKEN);
        assert.equal(stored.refreshToken, "sk-TESTONLY-refresh-2"); // privacy:allow
      },
    );

    state.failRefresh = true;
    await withPlugin(
      {
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: expiredSession } },
        nowMs: 1_700_000_000_000,
      },
      async (session) => {
        const failed = await session.callMulti(
          "mcpAuthRefresh",
          [null, { accountId: ACCOUNT }, { status: 401, wwwAuthenticate: "Bearer" }],
          { accountId: ACCOUNT },
        );
        assert.equal(failed.state, "expired");
        assert.deepEqual(failed.headers, {});
        // 失效会话被清掉：读回是 null，不会用旧 access_token。
        assert.equal(await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT), null);
      },
    );

    // 没有 refresh_token 的会话：直接清掉并报 expired。
    await withPlugin(
      {
        store: { [ACCOUNT]: { [`session:provider:${ACCOUNT}`]: { ...expiredSession, refreshToken: undefined } } },
      },
      async (session) => {
        const result = await session.callMulti(
          "mcpAuthRefresh",
          [null, { accountId: ACCOUNT }, { status: 401 }],
          { accountId: ACCOUNT },
        );
        assert.equal(result.state, "expired");
        assert.equal(await session.storeGet(`session:provider:${ACCOUNT}`, ACCOUNT), null);
      },
    );
  } finally {
    await server.close();
  }
});
