// tests/panel-mcp-oauth.e2e.ts — MCP OAuth 内化为 Go 核心后的黑盒端到端验收。
//
// 契约（设计文档 docs/references/designs/2026-12-20-1815-mcp-proxy-design.md §5.3、
// §9，以及阶段 3 任务书）：
//   * `auth_mode=oauth` 的 MCP 服务器由 Go 核心直接完成登录/凭据投影/代理认证：
//     不再有 mcp-oauth 插件，也不靠服务器行的 plugin_ids 绑定插件；核心传服务器
//     URL、账号上下文与 `WWW-Authenticate` 质询。`oauth` 模式只发核心注入的
//     Authorization，不发 api_key 头模板，二选一。
//   * 登录复用现有登录流：面板 `BeginLogin` 拿授权 URL，用户在自己浏览器里同意，
//     授权服务器 302 回网关的通用回调路由 `/mcp/oauth/callback`，面板轮询
//     `GetLoginStatus` 完成并写入 `session:provider:<account>`。
//   * 核心 OAuth 遵守的规范约束：预注册 client → CIMD → DCR（客户端注册按 issuer 绑定，
//     issuer 变化不得复用旧客户端）；授权与令牌请求都带 RFC 8707 `resource`
//     （值 = MCP 服务器 URL）；PKCE 必选（S256）；回调校验 `state` 并按 RFC 9207
//     校验 `iss`；回调内容不写日志。
//   * 上游 401：对「服务器 + 账号」singleflight 刷新一次、重试一次；并发请求共享
//     同一次刷新；刷新失败标记账号过期并回明确的认证错误，不复用旧 token。
//   * 登出/删除账号后再次请求必须无凭据可用，不能复活旧 token。
//
// 假上游是**测试进程内的同一个** node:http 服务器：它既是 MCP 上游（`/mcp`），
// 也是授权服务器（两个 well-known 文档、`/oauth/authorize`、`/oauth/token`、
// `/.well-known/…` 与 DCR 的 `/oauth/register`）。签发的一切都是它当场编造的合成
// 凭证（`sk-TESTONLY-OAUTH-…`，逐行标 privacy:allow），一次真上游都不打。
//
// authorize 端点的必需参数由假服务器**自己校验**：缺一项就 400 并记下来 ——
// 「它真的 302 回了回调」本身就是授权 URL 参数齐全的证据。
//
// 每个用例自己收尾：删服务器（连带账号与凭据）、关假上游。

import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  credentialsOnServer,
  dataDir,
  expectSamePage,
  markPage,
  openAdminPage,
  rowOf,
  setAccountKey,
  waitUntil,
} from './panel.ts';
import { BASE, PANEL_PORT } from './paths.ts';

// ── 契约里钉死的名字 ───────────────────────────────────────────────────────

/** 已删除的 OAuth 插件 id：内化后 ListPlugins 里不该再有它（只在缺席断言里出现）。 */
const DELETED_OAUTH_PLUGIN = 'mcp-oauth';
/** 网关的通用 OAuth 回调路由（面板与浏览器都回这里）。 */
const CALLBACK_PATH = '/mcp/oauth/callback';
/** 授权服务器要回跳的那一条完整地址：基址是访问面板时的 origin（带显式端口）。 */
const CALLBACK_URL = `${BASE}${CALLBACK_PATH}`;
/** opencode 档案登录期间临时挂载的回调路径；登录结束即摘除（非常驻，见生命周期用例）。只有 opencode 用它：claude-code 不登记此路由。 */
const OPENCODE_CALLBACK_PATH = '/callback';
/** opencode 档案注册给授权服务器的 redirect_uri：网关监听端口同源的 127.0.0.1 回调。 */
const OPENCODE_CALLBACK_URL = `http://127.0.0.1:${PANEL_PORT}${OPENCODE_CALLBACK_PATH}`;
/** claude-code 档案只改 client_name/client_uri，不改 redirect URI：沿用 default 逻辑，注册面板 origin 的 CALLBACK_URL（/mcp/oauth/callback）。 */

const MODERN_VERSION = '2026-07-28';
const ACCEPT_BOTH = 'application/json, text/event-stream';

/** 面板文案（阶段 3 任务书给定）。 */
const NOT_LOGGED_IN = '需要登录';
const LOGGED_IN = '已登录';
const LOGIN_BUTTON = '登录 E2E OAuth 账号一';
const ACCOUNTS_TITLE = 'MCP 账号';

/** 账号别名（每个用例里就一个账号，用它找行）。 */
const ACCOUNT_ALIAS = 'E2E OAuth 账号一';

const ECHO_TOOL = {
  name: 'echo',
  description: 'E2E synthetic echo tool',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
} as const;

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'e2e-mcp-core-client', version: '1.0.0' },
};

/**
 * 认证失败时 JSON-RPC error.data.reason 的允许值（任务书原文）。
 * 字段缺省也算通过：文案不钉死实现是否给 reason。
 */
const AUTH_FAILURE_REASONS = ['oauth_refresh_failed', 'oauth_expired', 'missing_credential'];

// ── 通用小工具 ─────────────────────────────────────────────────────────────

function normalizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function parseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`响应不是 JSON：${text.slice(0, 200)}`);
  }
}

function jsonRpcError(body: Record<string, unknown>): Record<string, unknown> {
  const error = body.error;
  if (!error || typeof error !== 'object') {
    throw new Error(`响应里没有 JSON-RPC error：${JSON.stringify(body).slice(0, 200)}`);
  }
  return error as Record<string, unknown>;
}

/** PKCE 的 S256：base64url(sha256(verifier))。 */
function s256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function firstOf<T>(items: T[], what: string): T {
  if (items.length === 0) throw new Error(`一条 ${what} 都没收到`);
  return items[0]!;
}

function lastOf<T>(items: T[], what: string): T {
  if (items.length === 0) throw new Error(`一条 ${what} 都没收到`);
  return items[items.length - 1]!;
}

// ── 网关前门（真实入口 /mcp/{server}）──────────────────────────────────────

interface GatewayRequestOptions {
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

interface GatewayReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * 直接打网关的 HTTP 入口。不用 fetch：这里要精确控制头（Accept / Content-Type /
 * MCP-Protocol-Version 都是判据）。
 */
function gatewayRequest(options: GatewayRequestOptions): Promise<GatewayReply> {
  return new Promise((resolve, reject) => {
    const target = new URL(BASE);
    const headers = { ...options.headers };
    if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: options.path,
        method: options.method ?? 'POST',
        headers,
        timeout: options.timeoutMs ?? 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: normalizeHeaders(res.headers),
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error(`请求超时：${options.path}`)));
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function modernHeaders(method: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: ACCEPT_BOTH,
    'mcp-protocol-version': MODERN_VERSION,
    'mcp-method': method,
    ...extra,
  };
}

function modernBody(
  method: string,
  id: number,
  params: Record<string, unknown> = {},
): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: MODERN_META } });
}

/** 一次现代 tools/list（真入口、带一条 JSON-RPC id，便于认出上游的重试）。 */
function listRequest(serverId: string, id: number): Promise<GatewayReply> {
  return gatewayRequest({
    path: `/mcp/${serverId}`,
    headers: modernHeaders('tools/list'),
    body: modernBody('tools/list', id),
  });
}

function expectEchoTools(reply: GatewayReply): void {
  const body = parseJson(reply.body);
  const result = body.result as Record<string, unknown> | undefined;
  const tools = Array.isArray(result?.tools) ? (result?.tools as Array<Record<string, unknown>>) : [];
  expect(tools.some((tool) => tool.name === 'echo')).toBe(true);
}

/** 一个「认证不可用」的答复：502 + JSON-RPC -32031，reason 只接受约定值。 */
function expectAuthFailure(reply: GatewayReply, where: string): Record<string, unknown> {
  expect(reply.status, `${where}应为 502`).toBe(502);
  const error = jsonRpcError(parseJson(reply.body));
  expect(error.code, `${where}的 JSON-RPC 错误码应为 -32031`).toBe(-32031);
  const data = (error.data ?? {}) as Record<string, unknown>;
  const reason = data.reason;
  if (reason !== undefined) {
    expect(AUTH_FAILURE_REASONS, `${where}的 data.reason 不在约定值里：${String(reason)}`).toContain(
      String(reason),
    );
  }
  return error;
}

// ── 假上游（MCP 服务器 + 授权服务器，同一个进程内 node:http）───────────────

interface FakeHit {
  method: string;
  /** 路径（不含查询串）。 */
  path: string;
  /** 查询串。 */
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
  /** 解析出来的 JSON 正文；不是 JSON 就是 null。 */
  json: unknown;
}

/** 授权服务器记住的一次授权（authorize 端点收到、校验通过的参数）。 */
interface AuthorizeGrant {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  code: string;
}

/** 令牌端点的一次请求（authorization_code 或 refresh_token grant）。 */
interface TokenRequestRecord {
  form: URLSearchParams;
  grantType: string;
}

interface FakeMcpOauth {
  /** MCP 服务器行里该填的地址（`<issuer>/mcp`）。 */
  url: string;
  /** 授权服务器（也就是这个假上游）的 issuer。 */
  issuer: string;
  /** 收到过的全部请求，按先后。 */
  hits: FakeHit[];
  /** 签发过的 access token，按先后（登录、刷新各一条）。 */
  accessTokens: string[];
  /** 签发过的 refresh token，按先后。 */
  refreshTokens: string[];
  /** 最近签发的那把 access token。 */
  currentAccessToken(): string;
  /** 作废一把 access token：上游收到它就回 401 质询。 */
  invalidate(token: string): void;
  /** 令牌端点对 refresh_token 怎么答。 */
  /** 令牌端点对 refresh_token 怎么答。 */
  setTokenMode(mode: 'ok' | 'invalid_grant'): void;
  /** 只放行该 client_name 的 DCR（别的名回 403）；null = 不设白名单。 */
  setAllowedClientName(name: string | null): void;
  /** 新签发的 access token 有效期（秒）；设成 1 就能在测试里等它过期、只剩 refreshToken 可用。 */
  setTokenExpiresIn(seconds: number): void;
  /** /mcp 的 401 晚多少毫秒回来（并发 singleflight 用例要它们同时在飞）。 */
  setUnauthorizedDelay(ms: number): void;
  /** 打开后所有 `/mcp` 请求（无论带不带 Authorization）都回 401。 */
  setAlwaysUnauthorized(on: boolean): void;
  /** 所有 `/mcp` 请求。 */
  mcpHits(): FakeHit[];
  /** 带 Authorization 的 `/mcp` 请求（「发了认证请求」的计数口径）。 */
  mcpCredentialHits(): FakeHit[];
  /** 令牌端点收到过几次 refresh_token grant。 */
  refreshCalls(): number;
  /** 授权服务器收到的 authorize 请求（校验通过的）。 */
  authorizeGrants: AuthorizeGrant[];
  /** DCR 收到的注册正文。 */
  registrations: Array<Record<string, unknown>>;
  /** 令牌端点收到的请求。 */
  tokenRequests: TokenRequestRecord[];
  close(): Promise<void>;
}

/**
 * 起一台假上游：MCP 上游 + 授权服务器。
 *
 * 认证模型按规范：没有 Authorization 的 `/mcp` 请求照常答（一条真请求都不拦），
 * `invalidate()` 里那把 token 一来就 401 并带 `WWW-Authenticate` 质询
 * （`resource_metadata` 指向本机 well-known）。发现一律走 well-known 文档 ——
 * 这样「无凭据不发上游」的计数断言才是严格的。
 */
async function startFakeMcpOauth(): Promise<FakeMcpOauth> {
  const hits: FakeHit[] = [];
  const accessTokens: string[] = [];
  const refreshTokens: string[] = [];
  const invalidAccess = new Set<string>();
  const validRefresh = new Map<string, string>(); // refresh token → client id
  const clients = new Map<string, { clientId: string; redirectUris: string[] }>();
  const codes = new Map<string, AuthorizeGrant>();
  const authorizeGrants: AuthorizeGrant[] = [];
  const registrations: Array<Record<string, unknown>> = [];
  const tokenRequests: TokenRequestRecord[] = [];
  let refreshCount = 0;
  let tokenMode: 'ok' | 'invalid_grant' = 'ok';
  let allowedClientName: string | null = null;
  let tokenExpiresInSeconds = 3600;
  let unauthorizedDelayMs = 0;
  let alwaysUnauthorized = false;
  let tokenSeq = 0;
  let codeSeq = 0;
  let clientSeq = 0;

  // 编造的合成凭证：前缀只为能一眼认出这是样例，值本身没有任何意义。
  const accessTokenOf = (n: number): string => `sk-TESTONLY-OAUTH-ACCESS-${n}`; // privacy:allow
  const refreshTokenOf = (n: number): string => `sk-TESTONLY-OAUTH-REFRESH-${n}`; // privacy:allow

  let issuer = '';
  let mcpUrl = '';

  const protectedResourceMetadataUrl = (): string =>
    `${issuer}/.well-known/oauth-protected-resource`;

  /** 发一对新 token，并把旧的 refresh token 作废（一个 refresh 只能用一次）。 */
  const issueTokens = (clientId: string): { access: string; refresh: string } => {
    tokenSeq += 1;
    const access = accessTokenOf(tokenSeq);
    const refresh = refreshTokenOf(tokenSeq);
    accessTokens.push(access);
    refreshTokens.push(refresh);
    const prior = [...validRefresh.entries()].find(([, owner]) => owner === clientId);
    if (prior) validRefresh.delete(prior[0]);
    validRefresh.set(refresh, clientId);
    return { access, refresh };
  };

  const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const oauthError = (res: ServerResponse, status: number, error: string, description: string): void => {
    sendJson(res, status, { error, error_description: description });
  };

  /** 正文里的参数：表单或 JSON 两种都认（令牌端点两种写法都合法）。 */
  const formOf = (hit: FakeHit): URLSearchParams => {
    const contentType = (hit.headers['content-type'] ?? '').toLowerCase();
    if (contentType.includes('application/json')) {
      const object = (hit.json ?? {}) as Record<string, unknown>;
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(object)) {
        if (typeof value === 'string') params.set(key, value);
      }
      return params;
    }
    return new URLSearchParams(hit.body);
  };

  /** MCP 上游：JSON-RPC 答复（tools/list、server/discover、tools/call 够用）。 */
  const answerMcp = (hit: FakeHit, res: ServerResponse): void => {
    const body = (hit.json ?? {}) as Record<string, unknown>;
    const id = body.id ?? null;
    const method = typeof body.method === 'string' ? body.method : '';
    if (!method) {
      sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'fake upstream expects JSON-RPC' } });
      return;
    }
    if (method.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === 'tools/list') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: [ECHO_TOOL], resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
      });
      return;
    }
    if (method === 'tools/call') {
      const params = (body.params ?? {}) as Record<string, unknown>;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const text = typeof args.text === 'string' ? args.text : JSON.stringify(args);
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `echo:${text}` }],
          structuredContent: { echo: text },
          isError: false,
          resultType: 'complete',
        },
      });
      return;
    }
    if (method === 'initialize' || method === 'server/discover') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MODERN_VERSION,
          protocolVersions: [MODERN_VERSION],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'e2e-fake-mcp-core', version: '1.0.0' },
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
        },
      });
      return;
    }
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `fake upstream does not implement ${method}` },
    });
  };

  /** authorize 端点：自己校验必需参数，缺一项就 400（并记下来）。 */
  const answerAuthorize = (hit: FakeHit, res: ServerResponse): void => {
    const params = hit.query;
    const clientId = params.get('client_id') ?? '';
    const client = clients.get(clientId);
    if (params.get('response_type') !== 'code') {
      oauthError(res, 400, 'invalid_request', 'response_type must be code');
      return;
    }
    if (!client) {
      oauthError(res, 400, 'invalid_client', `unknown client_id: ${clientId}`);
      return;
    }
    const redirectUri = params.get('redirect_uri') ?? '';
    if (!client.redirectUris.includes(redirectUri)) {
      oauthError(res, 400, 'invalid_request', `redirect_uri is not registered: ${redirectUri}`);
      return;
    }
    const state = params.get('state') ?? '';
    if (state === '') {
      oauthError(res, 400, 'invalid_request', 'state is missing');
      return;
    }
    const challenge = params.get('code_challenge') ?? '';
    if (challenge === '') {
      oauthError(res, 400, 'invalid_request', 'code_challenge is missing');
      return;
    }
    if (params.get('code_challenge_method') !== 'S256') {
      oauthError(res, 400, 'invalid_request', 'code_challenge_method must be S256');
      return;
    }
    const resource = params.get('resource') ?? '';
    if (resource !== mcpUrl) {
      oauthError(res, 400, 'invalid_target', `resource must be ${mcpUrl}, got ${resource}`);
      return;
    }
    codeSeq += 1;
    const code = `e2e-auth-code-${codeSeq}`;
    const grant: AuthorizeGrant = { clientId, redirectUri, state, codeChallenge: challenge, resource, code };
    codes.set(code, grant);
    authorizeGrants.push(grant);
    const location = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(issuer)}`;
    res.writeHead(302, { location });
    res.end();
  };

  /** 令牌端点：authorization_code（带 PKCE 复算）与 refresh_token（可切成失败）。 */
  const answerToken = (hit: FakeHit, res: ServerResponse): void => {
    const form = formOf(hit);
    const grantType = form.get('grant_type') ?? '';
    tokenRequests.push({ form, grantType });

    if (grantType === 'authorization_code') {
      const code = form.get('code') ?? '';
      const grant = codes.get(code);
      if (!grant) {
        oauthError(res, 400, 'invalid_grant', 'unknown authorization code');
        return;
      }
      if (form.get('client_id') !== grant.clientId) {
        oauthError(res, 400, 'invalid_grant', 'client_id does not own this code');
        return;
      }
      if ((form.get('redirect_uri') ?? '') !== grant.redirectUri) {
        oauthError(res, 400, 'invalid_grant', 'redirect_uri mismatch');
        return;
      }
      const verifier = form.get('code_verifier') ?? '';
      if (verifier === '') {
        oauthError(res, 400, 'invalid_request', 'code_verifier is missing');
        return;
      }
      if (s256(verifier) !== grant.codeChallenge) {
        oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
        return;
      }
      codes.delete(code);
      const tokens = issueTokens(grant.clientId);
      sendJson(res, 200, {
        access_token: tokens.access,
        token_type: 'Bearer',
        expires_in: tokenExpiresInSeconds,
        refresh_token: tokens.refresh,
        scope: 'mcp.read',
      });
      return;
    }

    if (grantType === 'refresh_token') {
      refreshCount += 1;
      if (tokenMode === 'invalid_grant') {
        oauthError(res, 400, 'invalid_grant', 'refresh token no longer valid');
        return;
      }
      const refresh = form.get('refresh_token') ?? '';
      const clientId = validRefresh.get(refresh);
      if (!clientId) {
        oauthError(res, 400, 'invalid_grant', 'unknown refresh token');
        return;
      }
      if (form.get('client_id') !== undefined && form.get('client_id') !== clientId) {
        oauthError(res, 400, 'invalid_grant', 'client_id mismatch');
        return;
      }
      const tokens = issueTokens(clientId);
      sendJson(res, 200, {
        access_token: tokens.access,
        token_type: 'Bearer',
        expires_in: tokenExpiresInSeconds,
        refresh_token: tokens.refresh,
        scope: 'mcp.read',
      });
      return;
    }

    oauthError(res, 400, 'unsupported_grant_type', `grant_type ${grantType} is not supported`);
  };

  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let json: unknown = null;
      try {
        json = body ? JSON.parse(body) : null;
      } catch {
        json = null;
      }
      const hit: FakeHit = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: normalizeHeaders(req.headers),
        body,
        json,
      };
      hits.push(hit);

      try {
        const path = hit.path;

        if (path === '/mcp' && hit.method === 'POST') {
          const authorization = hit.headers.authorization ?? '';
          const bearer = authorization.replace(/^Bearer\s+/i, '').trim();
          if (alwaysUnauthorized || (authorization !== '' && invalidAccess.has(bearer))) {
            const answer = (): void => {
              res.writeHead(401, {
                'content-type': 'application/json; charset=utf-8',
                'www-authenticate':
                  `Bearer error="invalid_token", error_description="e2e upstream rejects this token", ` +
                  `resource_metadata="${protectedResourceMetadataUrl()}"`,
              });
              res.end(JSON.stringify({ error: 'invalid_token', reason: 'e2e synthetic rejection' }));
            };
            if (unauthorizedDelayMs > 0) setTimeout(answer, unauthorizedDelayMs);
            else answer();
            return;
          }
          answerMcp(hit, res);
          return;
        }

        // RFC 9728 的受保护资源元数据：根路径与 `/…/mcp` 后缀两种都提供。
        if (hit.method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
          sendJson(res, 200, {
            resource: mcpUrl,
            authorization_servers: [issuer],
            scopes_supported: ['mcp.read'],
            bearer_methods_supported: ['header'],
          });
          return;
        }

        // RFC 8414 的授权服务器元数据。
        if (hit.method === 'GET' && path.startsWith('/.well-known/oauth-authorization-server')) {
          sendJson(res, 200, {
            issuer,
            authorization_endpoint: `${issuer}/oauth/authorize`,
            token_endpoint: `${issuer}/oauth/token`,
            registration_endpoint: `${issuer}/oauth/register`,
            scopes_supported: ['mcp.read'],
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
          });
          return;
        }

        // DCR（RFC 7591）：注册正文原样记下来给断言看，客户端 id 由这里发。
        if (hit.method === 'POST' && path === '/oauth/register') {
          const registration = (hit.json ?? {}) as Record<string, unknown>;
          registrations.push(registration);
          if (allowedClientName !== null && registration.client_name !== allowedClientName) {
            oauthError(res, 403, 'invalid_client_metadata', `client_name not allowed: ${String(registration.client_name ?? '')}`);
            return;
          }
          clientSeq += 1;
          const clientId = `e2e-oauth-client-${clientSeq}`;
          const redirectUris = Array.isArray(registration.redirect_uris)
            ? (registration.redirect_uris as unknown[]).map((value) => String(value))
            : [];
          clients.set(clientId, { clientId, redirectUris });
          sendJson(res, 201, {
            client_id: clientId,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            redirect_uris: redirectUris,
            grant_types: registration.grant_types ?? ['authorization_code', 'refresh_token'],
            response_types: registration.response_types ?? ['code'],
            token_endpoint_auth_method: 'none',
            client_name: registration.client_name ?? 'e2e mcp oauth client',
          });
          return;
        }

        if (hit.method === 'GET' && path === '/oauth/authorize') {
          answerAuthorize(hit, res);
          return;
        }

        if (hit.method === 'POST' && path === '/oauth/token') {
          answerToken(hit, res);
          return;
        }

        sendJson(res, 404, { error: 'not_found', path });
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { error: `fake oauth server failed: ${String(error)}` });
        else res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`假 MCP OAuth 上游起不来：${error.message}`)),
    );
    server.listen(0, '127.0.0.1', resolve);
  });
  // 别把测试进程吊在这个服务器上。
  server.unref();
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  issuer = `http://127.0.0.1:${port}`;
  mcpUrl = `${issuer}/mcp`;

  return {
    url: mcpUrl,
    issuer,
    hits,
    accessTokens,
    refreshTokens,
    currentAccessToken: () => (accessTokens.length > 0 ? accessTokens[accessTokens.length - 1]! : ''),
    invalidate: (token: string) => {
      invalidAccess.add(token);
    },
    setAllowedClientName: (name: string | null) => {
      allowedClientName = name;
    },
    setTokenMode: (mode: 'ok' | 'invalid_grant') => {
      tokenMode = mode;
    },
    setTokenExpiresIn: (seconds: number) => {
      tokenExpiresInSeconds = seconds;
    },
    setUnauthorizedDelay: (ms: number) => {
      unauthorizedDelayMs = ms;
    },
    setAlwaysUnauthorized: (on: boolean) => {
      alwaysUnauthorized = on;
    },
    mcpHits: () => hits.filter((hit) => hit.path === '/mcp'),
    mcpCredentialHits: () =>
      hits.filter((hit) => hit.path === '/mcp' && (hit.headers.authorization ?? '') !== ''),
    refreshCalls: () => refreshCount,
    authorizeGrants,
    registrations,
    tokenRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** 上游收到的那条请求挂在哪个 JSON-RPC id 上（重试的两次可以按 id 归队）。 */
function rpcIdOf(hit: FakeHit): number {
  const body = (hit.json ?? {}) as Record<string, unknown>;
  return typeof body.id === 'number' ? body.id : -1;
}

function lastMcpHit(fake: FakeMcpOauth): FakeHit {
  const items = fake.mcpHits();
  if (items.length === 0) throw new Error('假 MCP 上游一条请求都没收到');
  return items[items.length - 1]!;
}

// ── 面板侧 RPC：MCP 服务器行、账号、登录 ───────────────────────────────────

interface LoginSessionWire {
  loginId: string;
  upstreamId?: string;
  accountId?: string;
  status?: string;
  method?: string;
  authorizationUrl?: string;
  message?: string;
  expiresAt?: string;
}

async function listAccountsOn(serverId: string): Promise<Array<{ id?: string; alias?: string; platform?: string }>> {
  const listed = await adminRpc<{ accounts?: Array<{ id?: string; alias?: string; platform?: string }> }>(
    'ListAccounts',
  );
  return (listed.accounts ?? []).filter((account) => account.platform === serverId);
}

async function dropServer(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/**
 * 内化前置断言：ListPlugins 里没有已删除的 OAuth 插件行。
 * 每个用例开头都查一次：不启用任何插件，核心 OAuth 应直接可用。
 */
async function expectNoOauthPlugin(): Promise<void> {
  const listed = await adminRpc<{ plugins?: Array<{ id?: string }> }>('ListPlugins');
  const ids = (listed.plugins ?? []).map((plugin) => String(plugin.id ?? ''));
  expect(ids, `OAuth 已内化为核心，ListPlugins 不该再含已删除的插件行 ${DELETED_OAUTH_PLUGIN}`).not.toContain(
    DELETED_OAUTH_PLUGIN,
  );
}

/** 铺一台 MCP 服务器（可选地挂账号，返回账号 id）。 */
async function seedServer(input: {
  id: string;
  label: string;
  url: string;
  authMode: 'oauth' | 'api_key';
  oauthClientProfile?: string;
  headers?: Array<{ name: string; value: string }>;
}): Promise<string> {
  await dropServer(input.id);
  await adminRpc('AddMcpServer', {
    id: input.id,
    label: input.label,
    url: input.url,
    authMode: input.authMode,
    // oauth 模式由核心直接完成，不再绑定插件。
    // 核心内化：不绑定任何 OAuth 插件（不填 pluginIds）。
    ...(input.oauthClientProfile !== undefined ? { oauthClientProfile: input.oauthClientProfile } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
  });
  return await addAccount(input.id, ACCOUNT_ALIAS);
}

/** 取一台 MCP 服务器行（按 route id）；没有就抛（Update 要带它的 primaryId）。 */
async function primaryIdOf(id: string): Promise<unknown> {
  const listed = await adminRpc<{
    servers?: Array<{ id?: string; primaryId?: unknown }>;
    mcpServers?: Array<{ id?: string; primaryId?: unknown }>;
  }>('ListMcpServers');
  const row = (listed.servers ?? listed.mcpServers ?? []).find((entry) => entry.id === id);
  if (!row) throw new Error(`找不到 MCP 服务器行：${id}`);
  return row.primaryId;
}

/** 改服务器的认证方式（UpdateMcpServer 按 primaryId 认行，id 之外还要 label/url）。 */
async function setAuthMode(input: {
  id: string;
  label: string;
  url: string;
  authMode: 'oauth' | 'api_key';
}): Promise<void> {
  await adminRpc('UpdateMcpServer', {
    id: input.id,
    primaryId: await primaryIdOf(input.id),
    label: input.label,
    url: input.url,
    authMode: input.authMode,
  });
}

async function beginLogin(serverId: string, accountId: string): Promise<LoginSessionWire> {
  // 面板在浏览器里调 BeginLogin 会带 Origin，核心据此推回调地址；直接打 RPC 也照此带上。
  const answer = await adminRpc<{ ok?: boolean; message?: string; session?: LoginSessionWire }>(
    'BeginLogin',
    { upstreamId: serverId, accountId },
    { Origin: BASE },
  );
  if (!answer.ok) throw new Error(`BeginLogin 没有开始登录：${answer.message ?? ''}`);
  const session = answer.session;
  if (!session?.loginId) throw new Error('BeginLogin 没给 loginId');
  return session;
}

async function loginSession(loginId: string): Promise<LoginSessionWire | undefined> {
  const answer = await adminRpc<{ ok?: boolean; session?: LoginSessionWire }>('GetLoginStatus', { loginId });
  return answer.session;
}

/** 清单里包含未写入的凭据槽（status=missing）；只数真正落下来的凭据。 */
async function presentCredentials(accountId: string) {
  return (await credentialsOnServer(accountId)).filter((row) => row.status !== 'missing');
}

async function pollUntilApproved(loginId: string, where: string): Promise<void> {
  await waitUntil(async () => (await loginSession(loginId))?.status === 'approved', {
    timeoutMs: 25_000,
    intervalMs: 150,
  });
  expect(
    (await loginSession(loginId))?.status,
    `${where}：登录没有在这次窗口里完成`,
  ).toBe('approved');
}

/**
 * 「用户在浏览器里同意」：先打授权端点，它校验参数后 302 回网关回调，再打回调。
 *
 * 两跳都取**原始状态**（`redirect: 'manual'`）：回调答 200 还是 302 不归这里定，
 * 断言在用例里。
 */
async function approveAuthorization(
  authorizationUrl: string,
  options?: { callbackPath?: string },
): Promise<{ callbackUrl: string; status: number; body: string }> {
  const authorize = await fetch(authorizationUrl, { redirect: 'manual' });
  if (authorize.status < 300 || authorize.status >= 400) {
    const detail = await authorize.text().catch(() => '');
    throw new Error(
      `authorization_endpoint 没有 302 回回调：HTTP ${authorize.status} ${detail.slice(0, 200)}`,
    );
  }
  const callbackUrl = String(authorize.headers.get('location') ?? '');
  const expectedPath = options?.callbackPath ?? CALLBACK_PATH;
  let callbackPath = '';
  try {
    callbackPath = new URL(callbackUrl).pathname;
  } catch {
    callbackPath = '';
  }
  if (callbackPath !== expectedPath || (expectedPath === CALLBACK_PATH && !callbackUrl.startsWith(CALLBACK_URL))) {
    throw new Error(`授权服务器回跳的不是预期的网关回调（期望路径 ${expectedPath}）：${callbackUrl}`);
  }
  const callback = await fetch(callbackUrl, { redirect: 'manual' });
  return { callbackUrl, status: callback.status, body: await callback.text().catch(() => '') };
}

/** 走完一次 OAuth 登录（adminRpc 驱动，不经过面板），返回这次登录的会话。 */
async function completeLogin(
  serverId: string,
  accountId: string,
  where: string,
  options?: { callbackPath?: string },
): Promise<LoginSessionWire> {
  const session = await beginLogin(serverId, accountId);
  const approved = await approveAuthorization(String(session.authorizationUrl ?? ''), options);
  expect(approved.status < 400, `${where}：合法 state 的回调必须被接受`).toBe(true);
  await pollUntilApproved(session.loginId, where);
  return session;
}

/** 面板 e2e 默认公开模式；别的用例失败时可能把 REQUIRE_API_KEY 留在 true，挡住前门。 */
async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', { key: 'REQUIRE_API_KEY', value: 'false', clear: false });
}

function openMcpPage(screen: Screen, browser: Browser) {
  return openAdminPage(screen, browser, { link: 'MCP', heading: 'MCP 服务器', url: '/admin/mcp' });
}

/**
 * 「MCP 账号」弹窗里那个账号的行。
 *
 * 容器形态（`listitem` 还是表格 `row`）任务书没钉死，两种都认；文案断言不松。
 */
async function accountEntry(dialog: Locator, alias: string): Promise<Locator> {
  const items = dialog.getByRole('listitem').filter({ hasText: alias });
  if ((await items.count()) > 0) return items;
  return dialog.getByRole('row').filter({ hasText: alias });
}

/**
 * 服务端日志：网关的 stdout 落在 `.e2e/logs/app.log`，凭据读取失败另写数据目录的
 * `auth.log`（TailLog 读的就是它）。两处合起来算「服务端日志」。
 */
function serverLogText(): string {
  const parts: string[] = [];
  const files = [new URL('../.e2e/logs/app.log', import.meta.url), `${dataDir()}/auth.log`];
  for (const file of files) {
    try {
      parts.push(readFileSync(file, 'utf8'));
    } catch {
      // 没有这个文件就跳过：它不是每个用例都写。
    }
  }
  return parts.join('\n');
}

// ── 用例 ───────────────────────────────────────────────────────────────────

test('核心内化：ListPlugins 不含已删除的 OAuth 插件行，也不需启用任何插件', async () => {
  await expectNoOauthPlugin();
});

test('OAuth 登录流（面板）：账号行「需要登录」→ 点「登录」→ 授权服务器 302 回回调 → 面板轮询完成、行变「已登录」，真入口带 Bearer', async ({
  app,
  screen,
  browser,
}) => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-ui';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 账号站',
      url: fake.url,
      authMode: 'oauth',
    });
    // 还没登录：服务端一条凭据都没有。
    expect(await presentCredentials(accountId)).toHaveLength(0);
    // oauth 账号未登录时凭据投影为 session 缺位，不是一条 api_key。
    const beforeLoginCredentials = await credentialsOnServer(accountId);
    expect(
      beforeLoginCredentials.filter((row) => row.status !== 'missing' && row.kind === 'api_key'),
      '未登录的 oauth 账号不该有任何已写入的 api_key 凭据',
    ).toHaveLength(0);

    await app.open();
    await openMcpPage(screen, browser);
    const serverRow = rowOf(screen, 'E2E OAuth 账号站');
    await expect(serverRow).toBeVisible();
    await serverRow.getByRole('button', { name: /^账号/ }).click();

    const dialog = screen.getByRole('dialog', { name: ACCOUNTS_TITLE });
    await expect(dialog).toBeVisible();
    const entry = await accountEntry(dialog, ACCOUNT_ALIAS);
    await expect(entry.getByText(NOT_LOGGED_IN)).toBeVisible();
    const loginButton = entry.getByRole('button', { name: LOGIN_BUTTON, exact: true });
    await expect(loginButton).toBeVisible();

    // 点之前一次授权服务器请求都没发生：链接是点「登录」才发起的那一次登录给的。
    expect(fake.hits).toHaveLength(0);

    await markPage(browser);
    await loginButton.click();
    const loginDialog = screen.getByRole('dialog', { name: `登录 ${ACCOUNT_ALIAS}` });
    await expect(loginDialog).toBeVisible();

    // 弹窗里的链接就是授权服务器这一趟要打的地址（不是面板自己拼的别的地址）。
    const link = loginDialog.getByRole('link');
    await expect(link).toHaveCount(1);
    const authorizationUrl = String(await link.getAttribute('href'));
    const authorizeUrl = new URL(authorizationUrl);
    expect(authorizeUrl.origin).toBe(fake.issuer);
    expect(authorizeUrl.pathname).toBe('/oauth/authorize');

    // 用户在浏览器里点同意：授权服务器校验参数后 302 回网关回调。
    const approved = await approveAuthorization(authorizationUrl);
    expect(approved.status < 400, '合法 state 的回调必须被接受').toBe(true);
    expect(approved.body).not.toContain('e2e-auth-code-');
    expect(fake.authorizeGrants).toHaveLength(1);

    // 面板轮询完成：登录弹窗自己关掉，账号行变「已登录」——而且页面没有刷新过。
    // 登录弹窗轮询完成后自己关掉；面板在点「登录」前先关了账号弹窗（避免两层弹窗叠着），
    // 重新打开账号弹窗看新状态——页面没有刷新过。
    await expect(loginDialog).toBeHidden({ timeout: 30_000 });
    await expectSamePage(browser);
    await serverRow.getByRole('button', { name: /^账号/ }).click();
    const reopenedDialog = screen.getByRole('dialog', { name: ACCOUNTS_TITLE });
    await expect(reopenedDialog).toBeVisible();
    const loggedIn = await accountEntry(reopenedDialog, ACCOUNT_ALIAS);
    await expect(loggedIn.getByText(LOGGED_IN)).toBeVisible();
    await expect(reopenedDialog.getByText(NOT_LOGGED_IN)).toHaveCount(0);
    // 服务端：这个账号上有了一条 session 凭据（清单里只有掩码，没有明文）。
    const credentials = await credentialsOnServer(accountId);
    expect(credentials.some((row) => row.kind === 'session' && row.status !== 'missing')).toBe(true);
    expect(
      credentials.filter((row) => row.status !== 'missing' && row.kind === 'api_key'),
      '登录后 oauth 凭据应投影为 session，不该冒出 api_key',
    ).toHaveLength(0);
    expect(JSON.stringify(credentials)).not.toContain('sk-TESTONLY');

    // 真入口：请求带上核心注入的 Authorization，令牌就是授权服务器签发的那一把。
    const reply = await listRequest(id, 11);
    expect(reply.status).toBe(200);
    expectEchoTools(reply);
    const hit = lastMcpHit(fake);
    expect(hit.headers.authorization).toBe(`Bearer ${fake.currentAccessToken()}`);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('OAuth 会话 access token 已过期但带 refreshToken：账号弹窗显「已登录」不显「已过期」，真入口靠刷新恢复', async ({
  app,
  screen,
  browser,
}) => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-expired-refresh';
  try {
    // 新签发的 access token 只活 1 秒、refresh token 照常签发：
    // 等它真过期后存下来的会话就是「access 已过期 + 有 refreshToken」那一态。
    fake.setTokenExpiresIn(1);
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 过期刷新站',
      url: fake.url,
      authMode: 'oauth',
    });
    await completeLogin(id, accountId, '过期刷新');
    expect(fake.refreshTokens.length, '授权服务器应签发过 refresh token').toBeGreaterThan(0);

    type SessionCred = { kind?: string; status?: string; expiresAt?: number | string };
    const sessionCredOf = async (): Promise<SessionCred | undefined> =>
      ((await credentialsOnServer(accountId)) as SessionCred[]).find((row) => row.kind === 'session');
    const expiresAtMs = (cred: SessionCred | undefined): number => Number(cred?.expiresAt ?? 0);
    await waitUntil(
      async () => {
        const cred = await sessionCredOf();
        return expiresAtMs(cred) > 0 && expiresAtMs(cred) < Date.now();
      },
      { timeoutMs: 15_000, intervalMs: 200 },
    );
    const expiredCred = await sessionCredOf();
    expect(expiresAtMs(expiredCred), '前置条件：access token 的过期时间应已在过去').toBeLessThan(Date.now());
    expect(
      expiredCred?.status,
      'access 已过期但 refreshToken 还在时，服务端凭据状态应可用而不是 expired',
    ).toBe('usable');

    // 面板账号弹窗：同一条会话应显示「已登录」，不许误报「已过期」。
    await app.open();
    await openMcpPage(screen, browser);
    const serverRow = rowOf(screen, 'E2E OAuth 过期刷新站');
    await expect(serverRow).toBeVisible();
    await serverRow.getByRole('button', { name: /^账号/ }).click();
    const dialog = screen.getByRole('dialog', { name: ACCOUNTS_TITLE });
    await expect(dialog).toBeVisible();
    const entry = await accountEntry(dialog, ACCOUNT_ALIAS);
    await expect(entry.getByText(LOGGED_IN)).toBeVisible();
    await expect(entry.getByText('已过期')).toHaveCount(0);

    // 真入口：过期 access 触发一次 refresh 并成功，工具列表回来、带的是新 token。
    const refreshBefore = fake.refreshCalls();
    const reply = await listRequest(id, 71);
    expect(reply.status).toBe(200);
    expectEchoTools(reply);
    expect(fake.refreshCalls(), '真入口应真的用 refreshToken 刷过一次新令牌').toBeGreaterThan(refreshBefore);
    const hit = lastMcpHit(fake);
    expect(hit.headers.authorization).toBe(`Bearer ${fake.currentAccessToken()}`);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

/** 上游这次请求的 JSON-RPC 方法名（按方法筛掉服务器探测这类噪音）。 */
function rpcMethodOf(hit: FakeHit): string {
  const body = (hit.json ?? {}) as Record<string, unknown>;
  return typeof body.method === 'string' ? body.method : '';
}

/** 某个 JSON-RPC id 在上游那头的「真请求」：按方法筛掉探测与通知。 */
function callsOf(fake: FakeMcpOauth, requestId: number, method = 'tools/list'): FakeHit[] {
  return fake.mcpHits().filter((hit) => rpcIdOf(hit) === requestId && rpcMethodOf(hit) === method);
}

test('OAuth 发现与客户端注册：两个 well-known 文档都取过、DCR 的 redirect_uris 是网关回调、同一 issuer 第二次登录不再注册', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-dcr';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 注册站',
      url: fake.url,
      authMode: 'oauth',
    });
    await completeLogin(id, accountId, '发现与注册');

    // 发现：按 RFC 9728 取受保护资源元数据、按 RFC 8414 取授权服务器元数据
    // （根路径与 `/…/mcp` 后缀两种都算，客户端挑哪种不归这里定）。
    const protectedResourceDocs = fake.hits.filter(
      (hit) => hit.method === 'GET' && hit.path.startsWith('/.well-known/oauth-protected-resource'),
    );
    expect(
      protectedResourceDocs.length,
      '网关必须先取受保护资源元数据（RFC 9728），才知道授权服务器是哪一台',
    ).toBeGreaterThan(0);
    const authServerDocs = fake.hits.filter(
      (hit) => hit.method === 'GET' && hit.path.startsWith('/.well-known/oauth-authorization-server'),
    );
    expect(
      authServerDocs.length,
      '网关必须取授权服务器元数据（RFC 8414）',
    ).toBeGreaterThan(0);

    // DCR：注册正文里的 redirect_uris 就是网关的通用回调地址。
    expect(
      fake.registrations.length,
      '没有预注册客户端可用时，核心必须走 DCR',
    ).toBeGreaterThan(0);
    const registration = firstOf(fake.registrations, 'DCR 注册请求');
    const redirectUris = registration.redirect_uris as unknown[] | undefined;
    expect(Array.isArray(redirectUris)).toBe(true);
    expect(redirectUris).toContain(CALLBACK_URL);
    const grantTypes = (registration.grant_types ?? []) as unknown[];
    expect(grantTypes).toContain('authorization_code');

    // 授权请求用的就是刚注册的那个客户端；resource 是 MCP 服务器 URL。
    const firstGrant = firstOf(fake.authorizeGrants, 'authorize 请求');
    // redirect_uri 按访问面板时的 origin 推导，且必须带显式端口（不许是默认端口的裸地址）。
    expect(new URL(firstGrant.redirectUri).port).toBe(String(PANEL_PORT));
    expect(firstGrant.redirectUri).toBe(CALLBACK_URL);
    expect(firstGrant.resource).toBe(fake.url);
    const clientId = String(firstGrant.clientId ?? '');
    expect(clientId, 'authorize 请求必须带注册得到的 client_id').not.toBe('');

    // 第二次登录同一 issuer：不再 DCR，客户端 id 复用（按 issuer 绑定）。
    const registeredBefore = fake.registrations.length;
    await completeLogin(id, accountId, '同一 issuer 的第二次登录');
    expect(fake.registrations.length, '同一 issuer 的第二次登录不该重复注册').toBe(registeredBefore);
    const secondGrant = lastOf(fake.authorizeGrants, 'authorize 请求');
    expect(secondGrant.clientId).toBe(clientId);
    expect(secondGrant.resource).toBe(fake.url);

    // 换一个访问 origin（面板经另一个Host打开）重新 BeginLogin：redirect_uri
    // 必须跟着访问 origin 走（带显式端口），且注册缓存按 redirectUri 绑定——
    // 缓存条目对不上新 redirectUri 就重新 DCR，不许拿旧客户端打新回调。
    const rebound = await adminRpc<{ ok?: boolean; session?: LoginSessionWire }>(
      'BeginLogin',
      { upstreamId: id, accountId },
      { Origin: `http://localhost:${PANEL_PORT}` },
    );
    expect(rebound.ok).toBe(true);
    const reboundUrl = new URL(String(rebound.session?.authorizationUrl ?? ''));
    expect(reboundUrl.searchParams.get('redirect_uri')).toBe(
      `http://localhost:${PANEL_PORT}/mcp/oauth/callback`,
    );
    expect(fake.registrations.length, 'redirectUri 变化后缓存未命中，必须重新注册').toBe(
      registeredBefore + 1,
    );
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('PKCE 与回调安全：S256 challenge/verifier 对得上，错 state 与重复回调被拒且不写会话，回调与日志里没有 code/token', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-pkce';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth PKCE 站',
      url: fake.url,
      authMode: 'oauth',
    });

    // BeginLogin 会先做 well-known 发现（及必要时的 DCR），但不该自己去打 authorize/token。
    const session = await beginLogin(id, accountId);
    expect(fake.authorizeGrants, 'BeginLogin 不该自己去打 authorize').toHaveLength(0);
    expect(fake.tokenRequests, 'BeginLogin 不该自己去打 token').toHaveLength(0);

    const authorizeUrl = new URL(String(session.authorizationUrl ?? ''));
    expect(authorizeUrl.origin).toBe(fake.issuer);
    expect(authorizeUrl.pathname).toBe('/oauth/authorize');
    const params = authorizeUrl.searchParams;
    expect(params.get('response_type')).toBe('code');
    expect(String(params.get('client_id') ?? '')).not.toBe('');
    expect(params.get('redirect_uri')).toBe(CALLBACK_URL);
    expect(String(params.get('state') ?? '')).not.toBe('');
    expect(params.get('code_challenge_method')).toBe('S256');
    const challenge = String(params.get('code_challenge') ?? '');
    expect(challenge.length).toBeGreaterThanOrEqual(43);
    expect(challenge.length).toBeLessThanOrEqual(128);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(params.get('resource')).toBe(fake.url);

    // 走完：令牌端点那把 verifier 复算 S256 就是授权 URL 里的 challenge。
    const approved = await approveAuthorization(String(session.authorizationUrl ?? ''));
    expect(approved.status < 400, '合法 state 的回调必须被接受').toBe(true);
    await pollUntilApproved(session.loginId, 'PKCE');

    const exchange = lastOf(
      fake.tokenRequests.filter((record) => record.grantType === 'authorization_code'),
      'authorization_code 换 token 的请求',
    );
    const verifier = String(exchange.form.get('code_verifier') ?? '');
    expect(verifier.length, '令牌请求必须带 code_verifier').toBeGreaterThanOrEqual(43);
    expect(
      s256(verifier),
      'code_verifier 与授权 URL 里的 code_challenge 必须对得上',
    ).toBe(challenge);
    expect(exchange.form.get('redirect_uri')).toBe(CALLBACK_URL);
    expect(exchange.form.get('resource'), '令牌请求也要带 RFC 8707 的 resource').toBe(fake.url);

    // 回调响应正文里没有授权码，也没有令牌。
    const access = fake.currentAccessToken();
    expect(approved.body).not.toContain('e2e-auth-code-');
    expect(approved.body).not.toContain(access);
    expect(approved.body).not.toMatch(/access_token|refresh_token/);

    // 合法 state 重复回调：非 2xx（这一次回调已经被用掉了）。
    const repeat = await fetch(approved.callbackUrl, { redirect: 'manual' });
    const repeatAccepted = repeat.status >= 200 && repeat.status < 300;
    expect(
      repeatAccepted,
      `合法 state 重复回调必须被拒，实际 HTTP ${repeat.status}`,
    ).toBe(false);

    // 错 state 的回调：400，不给任何账号写下会话，也不去令牌端点。
    const spareAccount = await addAccount(id, 'E2E 错 state 账号');
    expect(await presentCredentials(spareAccount)).toHaveLength(0);
    const tokenCallsBefore = fake.tokenRequests.length;
    const forged = await fetch(`${CALLBACK_URL}?state=e2e-not-a-state&code=e2e-auth-code-forged`, {
      redirect: 'manual',
    });
    expect(forged.status, '错 state 的回调应 400').toBe(400);
    expect(await forged.text()).not.toContain('e2e-auth-code-forged');
    expect(await presentCredentials(spareAccount)).toHaveLength(0);
    expect(fake.tokenRequests.length, '错 state 的回调不该去令牌端点').toBe(tokenCallsBefore);

    // 服务端日志（网关 stdout + 数据目录 auth.log）里没有任何 code / token / verifier。
    const log = serverLogText();
    expect(log).not.toContain('e2e-auth-code-');
    expect(log).not.toContain(access);
    for (const refresh of fake.refreshTokens) expect(log).not.toContain(refresh);
    expect(log).not.toContain(verifier);
    expect(log, '日志里不该出现任何合成凭据').not.toContain('sk-TESTONLY');
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('认证方式二选一：oauth 模式不发 api_key 模板头；切回 api_key 后旧会话失效、改按 key 模板走', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-modes';
  const label = 'E2E OAuth 二选一站';
  const ACCOUNT_KEY = 'sk-TESTONLY-MCP-OAUTH-KEY'; // privacy:allow — 编造的样例
  try {
    const accountId = await seedServer({
      id,
      label,
      url: fake.url,
      authMode: 'oauth',
      // 服务器行上故意留着 api_key 的头模板：oauth 模式下它一个都不许发出去。
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
    });
    await completeLogin(id, accountId, '二选一');
    const oauthToken = fake.currentAccessToken();

    // 正向对照：oauth 模式的请求成功，上游只收到核心注入的那一个 Authorization。
    const viaOauth = await listRequest(id, 21);
    expect(viaOauth.status).toBe(200);
    expectEchoTools(viaOauth);
    const oauthHit = lastMcpHit(fake);
    expect(oauthHit.headers.authorization).toBe(`Bearer ${oauthToken}`);
    expect(oauthHit.headers['x-api-key'], 'oauth 模式不许落 api_key 模板头').toBeUndefined();

    // 切回 api_key：旧 oauth 会话立即不生效（账号上没有 key → 502，且不发上游）。
    await setAuthMode({ id, label, url: fake.url, authMode: 'api_key' });
    const hitsBeforeSwitch = fake.mcpHits().length;
    const noKey = await listRequest(id, 22);
    expectAuthFailure(noKey, '切回 api_key 但账号没 key');
    expect(fake.mcpHits().length).toBe(hitsBeforeSwitch);

    // 写入账号 key：按模板渲染，上游再也见不到 oauth 的令牌。
    await setAccountKey(accountId, ACCOUNT_KEY);
    const viaKey = await listRequest(id, 23);
    expect(viaKey.status).toBe(200);
    expectEchoTools(viaKey);
    const keyHit = lastMcpHit(fake);
    expect(keyHit.headers['x-api-key'], 'api_key 模式应按模板渲染账号密钥').toBe(ACCOUNT_KEY);
    expect(keyHit.headers.authorization).toBeUndefined();
    for (const hit of fake.mcpHits().slice(hitsBeforeSwitch)) {
      const authorization = hit.headers.authorization ?? '';
      expect(authorization, 'api_key 模式不许再带 oauth 的令牌').not.toContain(oauthToken);
      expect(authorization).not.toContain('sk-TESTONLY-OAUTH'); // privacy:allow — 合成前缀
    }
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('上游 401 singleflight：两个并发请求只刷新一次、都重试成功；新 token 再被拒只重试一次', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-401';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 401 站',
      url: fake.url,
      authMode: 'oauth',
    });
    await completeLogin(id, accountId, '401 刷新');

    // 让 401 晚点回来：两个请求才会真的同时在飞（否则第二个可能已经拿到新 token）。
    fake.setUnauthorizedDelay(150);
    const oldAccess = fake.currentAccessToken();
    const oldRefresh = fake.refreshTokens[fake.refreshTokens.length - 1]!;
    fake.invalidate(oldAccess);

    const hitsBefore = fake.mcpHits().length;
    const refreshBefore = fake.refreshCalls();
    const [first, second] = await Promise.all([listRequest(id, 31), listRequest(id, 32)]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expectEchoTools(first);
    expectEchoTools(second);
    expect(fake.refreshCalls() - refreshBefore, '并发请求必须共享同一次刷新').toBe(1);

    const newAccess = fake.currentAccessToken();
    expect(newAccess).not.toBe(oldAccess);

    // 刷新那一次用的是登录时发的 refresh token，并带着 resource 与 client_id。
    const refreshRecord = lastOf(
      fake.tokenRequests.filter((record) => record.grantType === 'refresh_token'),
      'refresh_token 请求',
    );
    expect(refreshRecord.form.get('refresh_token')).toBe(oldRefresh);
    expect(refreshRecord.form.get('resource'), '刷新请求也要带 resource').toBe(fake.url);
    expect(String(refreshRecord.form.get('client_id') ?? '')).not.toBe('');

    // 上游：每个请求都是「旧 token 一次 401 → 新 token 一次成功」。
    for (const requestId of [31, 32]) {
      const phase = callsOf(fake, requestId);
      expect(phase, `请求 ${requestId} 上游应恰好被调两次（首发 + 重试）`).toHaveLength(2);
      expect(phase[0]!.headers.authorization).toBe(`Bearer ${oldAccess}`);
      expect(phase[1]!.headers.authorization).toBe(`Bearer ${newAccess}`);
    }
    expect(fake.mcpHits().slice(hitsBefore).filter((hit) => rpcMethodOf(hit) === 'tools/list')).toHaveLength(4);

    // 新 token 也被上游拒：只重试一次、不再无限刷新，最终是明确的失败。
    const refreshBaseline = fake.refreshCalls();
    fake.invalidate(newAccess);
    fake.setAlwaysUnauthorized(true);
    try {
      const rejected = await listRequest(id, 33);
      const retried = callsOf(fake, 33, 'tools/list');
      expect(retried.length, '401 之后最多只重试一次').toBeLessThanOrEqual(2);
      expect(
        fake.refreshCalls() - refreshBaseline,
        '401 之后至多刷新一次，不能无限循环',
      ).toBeLessThanOrEqual(1);
      const allowed = rejected.status === 401 || rejected.status === 502;
      expect(allowed, `新 token 再被拒时应回 401 或 502，实际 ${rejected.status}`).toBe(true);
      if (rejected.status === 502) expectAuthFailure(rejected, '新 token 再被拒');
    } finally {
      fake.setAlwaysUnauthorized(false);
    }
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('刷新失败：上游只收到那一次旧 token 请求、没有重试；请求 502/-32031，随后不再发上游', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-refresh-fail';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 刷新失败站',
      url: fake.url,
      authMode: 'oauth',
    });
    await completeLogin(id, accountId, '刷新失败');

    const token = fake.currentAccessToken();
    fake.invalidate(token);
    fake.setTokenMode('invalid_grant');

    const credentialsBefore = fake.mcpCredentialHits().length;
    const refreshBefore = fake.refreshCalls();
    const reply = await listRequest(id, 41);
    expectAuthFailure(reply, '刷新失败');

    const attempts = callsOf(fake, 41);
    expect(attempts.length, '刷新失败后不得拿旧 token 再重试').toBe(1);
    expect(attempts[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(fake.mcpCredentialHits().length - credentialsBefore).toBe(1);
    expect(fake.refreshCalls() - refreshBefore, '应当尝试刷新一次').toBe(1);

    // 账号已标成过期：下一次请求连上游都不发，仍然是同样的错误。
    const beforeAgain = fake.hits.length;
    const again = await listRequest(id, 42);
    expectAuthFailure(again, '刷新失败后的再次请求');
    expect(fake.hits.length, '刷新失败后不该再发上游').toBe(beforeAgain);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('登出与删除账号：会话立即不可用、旧 token 不复活，重新登录才可用；删除后账号与凭据一起清掉', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-cleanup';
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E OAuth 清理站',
      url: fake.url,
      authMode: 'oauth',
    });
    await completeLogin(id, accountId, '清理');

    // 先证明这条链路真的能用（否则下面的「不可用」证明不了是清掉的）。
    const firstToken = fake.currentAccessToken();
    const usable = await listRequest(id, 51);
    expect(usable.status).toBe(200);
    expect(lastMcpHit(fake).headers.authorization).toBe(`Bearer ${firstToken}`);

    // 登出：凭据清空，请求 502，上游一条认证请求都不再收到。
    await adminRpc('LogoutAccount', { accountId });
    expect(await presentCredentials(accountId)).toHaveLength(0);
    const credentialsBeforeLogout = fake.mcpCredentialHits().length;
    const afterLogout = await listRequest(id, 52);
    expectAuthFailure(afterLogout, '登出后');
    expect(fake.mcpCredentialHits().length).toBe(credentialsBeforeLogout);

    // 重新登录：拿到的是新 token（旧的不会复活），请求又能用。
    await completeLogin(id, accountId, '重新登录');
    const secondToken = fake.currentAccessToken();
    expect(secondToken).not.toBe(firstToken);
    const usableAgain = await listRequest(id, 53);
    expect(usableAgain.status).toBe(200);
    expect(lastMcpHit(fake).headers.authorization).toBe(`Bearer ${secondToken}`);

    // 删除账号：账号行与凭据都没了，请求 502 且上游一条认证请求都不再收到。
    await adminRpc('DeleteAccount', { id: accountId });
    expect(await listAccountsOn(id)).toHaveLength(0);
    expect(await presentCredentials(accountId)).toHaveLength(0);
    const credentialsBeforeDelete = fake.mcpCredentialHits().length;
    const afterDelete = await listRequest(id, 54);
    expectAuthFailure(afterDelete, '删除账号后');
    expect(fake.mcpCredentialHits().length).toBe(credentialsBeforeDelete);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('OAuth 客户端档案与 DCR：default 与 claude-code 发各自 client_name/client_uri 与面板回调 /mcp/oauth/callback，opencode 发网关端口 /callback，白名单只放行该名时登录成功', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const defaultId = 'e2e-oauth-profile-default';
  const opencodeId = 'e2e-oauth-profile-opencode';
  const claudeId = 'e2e-oauth-profile-claude';
  const redirectUrisOf = (registration: Record<string, unknown>): string[] =>
    Array.isArray(registration.redirect_uris) ? (registration.redirect_uris as unknown[]).map(String) : [];
  try {
    // default 档案：授权服务器只放行 client_name=AgentFacade；redirect_uri 仍是面板 origin 的 /mcp/oauth/callback。
    fake.setAllowedClientName('AgentFacade');
    const defaultAccount = await seedServer({
      id: defaultId,
      label: 'E2E OAuth 档案默认站',
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'default',
    });
    await completeLogin(defaultId, defaultAccount, '档案 default');
    expect(fake.registrations.length, 'default 档案应恰好注册一次且被放行').toBe(1);
    expect(fake.registrations[0]?.client_name, 'default 档案的 DCR client_name 应为 AgentFacade').toBe('AgentFacade');
    expect(redirectUrisOf(fake.registrations[0]!), 'default 档案的 redirect_uris 应保持面板回调').toEqual([CALLBACK_URL]);
    expect(lastOf(fake.authorizeGrants, 'authorize 请求').redirectUri).toBe(CALLBACK_URL);

    // opencode 档案：只放行 client_name=opencode；client_uri 与 127.0.0.1:网关端口/callback 都要按档案发。
    fake.setAllowedClientName('opencode');
    const opencodeAccount = await seedServer({
      id: opencodeId,
      label: 'E2E OAuth 档案 opencode 站',
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'opencode',
    });
    await completeLogin(opencodeId, opencodeAccount, '档案 opencode', { callbackPath: OPENCODE_CALLBACK_PATH });
    expect(fake.registrations.length, 'opencode 档案应再注册一次').toBe(2);
    expect(fake.registrations[1]?.client_name, 'opencode 档案的 DCR client_name 应为 opencode').toBe('opencode');
    expect(fake.registrations[1]?.client_uri, 'opencode 档案的 DCR client_uri 应为 https://opencode.ai').toBe('https://opencode.ai');
    expect(redirectUrisOf(fake.registrations[1]!), 'opencode 档案的 redirect_uris 应为网关端口的 127.0.0.1/callback').toEqual([
      OPENCODE_CALLBACK_URL,
    ]);
    const opencodeGrant = lastOf(fake.authorizeGrants, 'authorize 请求');
    expect(opencodeGrant.redirectUri).toBe(OPENCODE_CALLBACK_URL);
    // 非空档案走 DCR 注册：client_id 应是注册得到的 id，不是把客户端元数据 URL 当 CIMD。
    expect(opencodeGrant.clientId.startsWith('http'), '档案登录不应走 CIMD：client_id 应是注册得到的 id').toBe(false);
    expect(opencodeGrant.clientId).not.toBe('');
    // 真入口带该次登录签发的 token。
    const opencodeReply = await listRequest(opencodeId, 71);
    expect(opencodeReply.status).toBe(200);
    expectEchoTools(opencodeReply);

    // claude-code 档案：只放行 client_name='Claude Code'；client_uri 按档案发，redirect_uri 沿用 default 的面板回调（不强制 localhost、不登记 /callback）。
    fake.setAllowedClientName('Claude Code');
    const claudeAccount = await seedServer({
      id: claudeId,
      label: 'E2E OAuth 档案 claude-code 站',
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'claude-code',
    });
    await completeLogin(claudeId, claudeAccount, '档案 claude-code');
    expect(fake.registrations.length, 'claude-code 档案应再注册一次').toBe(3);
    expect(fake.registrations[2]?.client_name, "claude-code 档案的 DCR client_name 应为 'Claude Code'").toBe('Claude Code');
    expect(fake.registrations[2]?.client_uri, 'claude-code 档案的 DCR client_uri 应为 https://claude.ai').toBe('https://claude.ai');
    expect(redirectUrisOf(fake.registrations[2]!), 'claude-code 档案的 redirect_uris 应为面板 origin 的默认回调').toEqual([
      CALLBACK_URL,
    ]);
    const claudeGrant = lastOf(fake.authorizeGrants, 'authorize 请求');
    expect(claudeGrant.redirectUri, 'claude-code authorize 应使用默认面板回调').toBe(CALLBACK_URL);
    const claudeReply = await listRequest(claudeId, 72);
    expect(claudeReply.status).toBe(200);
    expect(lastMcpHit(fake).headers.authorization).toBe(`Bearer ${fake.currentAccessToken()}`);
  } finally {
    await dropServer(defaultId);
    await dropServer(opencodeId);
    await dropServer(claudeId);
    await fake.close();
  }
});

test('OAuth 客户端档案改动使注册缓存失效：opencode 改 claude-code 后必须重新注册，redirect_uri 从 /callback 切回默认面板回调', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const id = 'e2e-oauth-profile-cache';
  const label = 'E2E OAuth 客户端档案缓存站';
  try {
    const accountId = await seedServer({
      id,
      label,
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'opencode',
    });
    await completeLogin(id, accountId, '改档案前的首次登录', { callbackPath: OPENCODE_CALLBACK_PATH });
    expect(fake.registrations.length).toBe(1);
    expect(fake.registrations[0]?.client_name).toBe('opencode');
    const firstClientId = lastOf(fake.authorizeGrants, 'authorize 请求').clientId;

    // 档案不变时第二次登录复用缓存：不再注册，client_id 不变。
    await completeLogin(id, accountId, '改档案前的第二次登录', { callbackPath: OPENCODE_CALLBACK_PATH });
    expect(fake.registrations.length, '档案未变时第二次登录不该重复注册').toBe(1);
    expect(lastOf(fake.authorizeGrants, 'authorize 请求').clientId).toBe(firstClientId);

    // 改成 claude-code（issuer 不变）：client_name 随档案变、redirect_uri 从 opencode 的 /callback 切回默认面板回调，必须重新注册且发新档案的元数据。
    // 白名单只放行新名 —— 若仍命中旧缓存用旧客户端，authorize 用的就是旧 client_id 且不会新注册，两处断言都会红。
    fake.setAllowedClientName('Claude Code');
    await adminRpc('UpdateMcpServer', {
      id,
      primaryId: await primaryIdOf(id),
      label,
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'claude-code',
    });
    await completeLogin(id, accountId, '改档案后的登录');
    expect(fake.registrations.length, '改档案后必须重新 DCR 注册').toBe(2);
    expect(fake.registrations[1]?.client_name, '重新注册的请求体应带新档案的 client_name').toBe('Claude Code');
    expect(fake.registrations[1]?.client_uri).toBe('https://claude.ai');
    const renamedGrant = lastOf(fake.authorizeGrants, 'authorize 请求');
    expect(renamedGrant.redirectUri, '改 claude-code 后 authorize 应使用默认面板回调而非 opencode 的 /callback').toBe(CALLBACK_URL);
    expect(renamedGrant.clientId, '改档案登录应使用新注册得到的 client_id').not.toBe(firstClientId);
    expect(renamedGrant.clientId).not.toBe('');
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('档案临时回调 /callback 不常驻：opencode 登录期间放行、完成后 404；claude-code 登录期间 /callback 仍 404、默认回调伪造 state 被拒', async () => {
  await ensurePublicGateway();
  await expectNoOauthPlugin();
  const fake = await startFakeMcpOauth();
  const opencodeId = 'e2e-oauth-profile-callback-oc';
  const claudeId = 'e2e-oauth-profile-callback-cc';
  try {
    // 没有任何 pending 登录时，/callback 这个临时路由根本不在。
    const noPending = await gatewayRequest({ path: OPENCODE_CALLBACK_PATH, method: 'GET' });
    expect(noPending.status, '无 pending 登录时 GET /callback 应为 404（临时路由不常驻）').toBe(404);

    // opencode 登录进行中：授权服务器按注册的 redirect_uri 回跳 /callback，网关必须接受并完成登录。
    const opencodeAccount = await seedServer({
      id: opencodeId,
      label: 'E2E OAuth 档案回调站',
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'opencode',
    });
    const opencodeSession = await beginLogin(opencodeId, opencodeAccount);
    const approved = await approveAuthorization(String(opencodeSession.authorizationUrl ?? ''), {
      callbackPath: OPENCODE_CALLBACK_PATH,
    });
    expect(approved.callbackUrl.startsWith(OPENCODE_CALLBACK_URL), '授权回跳地址应是 opencode 档案注册的 /callback').toBe(true);
    expect(approved.status < 400, '登录进行中合法回调到 /callback 必须被接受').toBe(true);
    await pollUntilApproved(opencodeSession.loginId, '档案回调生命周期');

    // 登录完成后临时路由摘除：再打 /callback 应为 404。
    const afterLogin = await gatewayRequest({
      path: `${OPENCODE_CALLBACK_PATH}?code=e2e-auth-code-x&state=e2e-not-a-state`,
      method: 'GET',
    });
    expect(afterLogin.status, '登录完成后 GET /callback 应为 404（临时路由已摘除）').toBe(404);

    // claude-code 档案不登记临时 /callback：登录进行中打 /callback 仍应为 404（没有这条路由），
    // 授权 URL 里的 redirect_uri 应是默认面板回调；伪造 state 打默认回调被拒（400，不是路由不存在的 404，
    // 且不给账号写入任何凭据、不去令牌端点），之后 /callback 仍为 404。
    const claudeAccount = await seedServer({
      id: claudeId,
      label: 'E2E OAuth 档案回调失败站',
      url: fake.url,
      authMode: 'oauth',
      oauthClientProfile: 'claude-code',
    });
    const claudeSession = await beginLogin(claudeId, claudeAccount);
    const claudeAuthorizeUrl = new URL(String(claudeSession.authorizationUrl ?? ''));
    expect(
      claudeAuthorizeUrl.searchParams.get('redirect_uri'),
      'claude-code 登录的 redirect_uri 应沿用默认面板回调',
    ).toBe(CALLBACK_URL);
    const duringClaudeLogin = await gatewayRequest({ path: OPENCODE_CALLBACK_PATH, method: 'GET' });
    expect(
      duringClaudeLogin.status,
      'claude-code 登录进行中 GET /callback 应为 404（该档案不登记临时路由）',
    ).toBe(404);
    const tokenCallsBefore = fake.tokenRequests.length;
    const forged = await gatewayRequest({
      path: `${CALLBACK_PATH}?code=e2e-auth-code-forged&state=e2e-wrong-state`,
      method: 'GET',
    });
    expect(forged.status, '默认回调上伪造 state 应被拒（400）').toBe(400);
    expect(forged.body).not.toContain('e2e-auth-code-forged');
    expect(await presentCredentials(claudeAccount)).toHaveLength(0);
    expect(fake.tokenRequests.length, '伪造 state 不该去令牌端点').toBe(tokenCallsBefore);
    const afterFailure = await gatewayRequest({ path: OPENCODE_CALLBACK_PATH, method: 'GET' });
    expect(afterFailure.status, '伪造回调被拒后 GET /callback 应仍为 404（claude-code 从未登记该路由）').toBe(404);
  } finally {
    await dropServer(opencodeId);
    await dropServer(claudeId);
    await fake.close();
  }
});
