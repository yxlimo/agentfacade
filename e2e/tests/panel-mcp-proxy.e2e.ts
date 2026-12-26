// tests/panel-mcp-proxy.e2e.ts — MCP 单服务器代理的黑盒端到端验收（阶段 2/8）。
//
// 契约（设计文档 docs/references/designs/2026-12-20-1815-mcp-proxy-design.md §4、§5.2、§7.1、§9）：
//   * 每个登记的服务器一个 POST /mcp/{server}；不注册 /mcp 聚合入口（POST /mcp → 404）；
//     未知 server → 404；非 POST → 405；跨源 Origin → 403；
//     Content-Type 非 application/json → 415；Accept 未同时含 application/json 与
//     text/event-stream → 406。
//   * 现代请求：MCP-Protocol-Version: 2026-07-28、Accept 两种、Content-Type JSON、
//     Mcp-Method 与 body.method 一致；tools/call 等还要 Mcp-Name 与 params 一致；
//     params._meta 必填 io.modelcontextprotocol/protocolVersion 与对象
//     io.modelcontextprotocol/clientCapabilities。缺 _meta → 400/-32602；版本不支持
//     → 400/-32022 且 data.supported 列出五个版本；头与体不一致 → 400/-32020。
//   * 旧版 initialize：支持 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05；
//     成功响应带网关自己的非空 Mcp-Session-Id（不等于上游返回的 session）；后续旧版
//     请求带该 session 与旧版 MCP-Protocol-Version 可用；缺/未知/跨 server 的 session
//     → 400/-32600；initialize 版本不支持 → 400/-32022 + data.supported。
//     通知（JSON-RPC 无 id）→ 202 空 body，不发上游。
//   * API KEY 注入：auth_mode=api_key 时从该服务器名下 enabled 账号的 API key 槽取值，
//     按服务器 headers 模板渲染；AddMcpServer 不传 headers 时默认
//     Authorization: Bearer {api-key}；自定义头如 X-API-Key: {api-key} 必须渲染成账号
//     密钥；调用方自己的 Authorization / x-api-key 不得出现在上游收到的请求里；
//     没有账号或没有密钥 → 502/-32031 且不发上游。
//   * 上游 4xx/5xx 状态与正文原样回传；上游 SSE 以 text/event-stream 流式回给客户端。
//   * 面板：MCP 行有「账号」按钮 →「MCP 账号」弹窗；无账号显示「暂无账号」；
//     「新增账号」加账号；账号行有「API Key」密码输入框与「保存密钥」（SetProviderKeys，
//     upstreamId=accountId，keys=[输入]）；「删除账号」删账号。
//
// 假上游一律是测试进程里的 node:http（listen(0) 让系统挑端口），记录每个请求的
// method/url/headers/body；凭据全是编造的合成样例（sk-TESTONLY…，标 privacy:allow）。
// 每个用例自己收尾：删服务器（连带清账号与凭据）、关假上游。

import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  credentialsOnServer,
  expectSamePage,
  fingerprintOf,
  markPage,
  openAdminPage,
  rowOf,
  setAccountKey,
  waitUntil,
} from './panel.ts';
import { BASE } from './paths.ts';

const MODERN_VERSION = '2026-07-28';
const ACCEPT_BOTH = 'application/json, text/event-stream';
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** 编造的合成凭据：只用来证明注入头渲染用的是账号密钥，不是调用方的。 */
const MCP_KEY = 'sk-TESTONLY-MCP-UPSTREAM-KEY'; // privacy:allow — 编造的样例
const DEFAULT_HEADER_KEY = 'sk-TESTONLY-MCP-DEFAULT-KEY'; // privacy:allow — 编造的样例
const SSE_KEY = 'sk-TESTONLY-MCP-SSE-KEY'; // privacy:allow — 编造的样例
const CALLER_AUTHORIZATION = 'sk-TESTONLY-MCP-CALLER-AUTH'; // privacy:allow — 编造的样例
const CALLER_X_API_KEY = 'sk-TESTONLY-MCP-CALLER-XKEY'; // privacy:allow — 编造的样例

const ACCOUNT_ALIAS = 'E2E MCP 账号一';

/** 上游 401 的正文：网关必须原样回给客户端（状态与正文字面一致）。 */
const UPSTREAM_401_BODY = '{"error":"e2e upstream rejected the credential","status":401}';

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
  'io.modelcontextprotocol/clientInfo': { name: 'e2e-mcp-client', version: '1.0.0' },
};

// ── 通用小工具 ─────────────────────────────────────────────────────────────

function normalizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** 从请求头副本里去掉几个头（大小写不敏感），用来造「缺 Mcp-Method」这类变体。 */
function without(headers: Record<string, string>, ...names: string[]): Record<string, string> {
  const next = { ...headers };
  for (const name of names) delete next[name.toLowerCase()];
  return next;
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

// ── 网关前门（真实入口 /mcp/{server}）────────────────────────────────────────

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
 * 直接打网关的 HTTP 入口。不用 fetch：这里要精确控制 Origin、Accept、Content-Type
 * 这些头（fetch 对某些头有额外约束），而失败路径的判据恰恰是头。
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

/** 一条边读边断的响应：SSE 用例要证明第一帧在流结束之前就到了客户端。 */
interface GatewayStream {
  status: number;
  headers: Record<string, string>;
  /** 下一段正文（原样 chunk）；流结束时 null。超时抛错。 */
  next(timeoutMs?: number): Promise<string | null>;
}

function gatewayStream(options: GatewayRequestOptions): Promise<GatewayStream> {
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
      (res) => resolve(readerOf(res)),
    );
    req.on('timeout', () => req.destroy(new Error(`流式请求超时：${options.path}`)));
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function readerOf(res: IncomingMessage): GatewayStream {
  const chunks: string[] = [];
  const waiters: Array<{
    resolve: (value: string | null) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let ended = false;
  const settle = (value: string | null, error?: Error): void => {
    const waiter = waiters.shift();
    if (!waiter) return;
    clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else waiter.resolve(value);
  };
  res.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (waiters.length > 0) settle(text);
    else chunks.push(text);
  });
  res.on('end', () => {
    ended = true;
    while (waiters.length > 0) settle(null);
  });
  res.on('error', (error: Error) => {
    ended = true;
    while (waiters.length > 0) settle(null, error);
  });
  return {
    status: res.statusCode ?? 0,
    headers: normalizeHeaders(res.headers),
    next(timeoutMs = 10_000): Promise<string | null> {
      if (chunks.length > 0) return Promise.resolve(chunks.shift() ?? null);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((item) => item.resolve === resolve);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`等待流式响应超过 ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    },
  };
}

// ── 假 MCP 上游（测试进程内）────────────────────────────────────────────────

interface UpstreamHit {
  /** HTTP 方法（POST/GET…）。 */
  httpMethod: string;
  /** 路径（不含查询串）。 */
  path: string;
  headers: Record<string, string>;
  body: string;
  /** 解析出来的 JSON-RPC 请求；不是 JSON 就是 null。 */
  json: unknown;
}

type FakeHandler = (hit: UpstreamHit, res: ServerResponse) => boolean | Promise<boolean>;

interface FakeMcp {
  /** 网关服务器行该填的地址（http://127.0.0.1:<port>/mcp）。 */
  url: string;
  /** 假上游在旧版 initialize 响应里回的 session：网关不得原样透传给客户端。 */
  sessionId: string;
  hits: UpstreamHit[];
  close(): Promise<void>;
}

function rpcOf(hit: UpstreamHit): Record<string, unknown> {
  return (hit.json ?? {}) as Record<string, unknown>;
}

function rpcMethodOf(hit: UpstreamHit): string {
  const method = rpcOf(hit).method;
  return typeof method === 'string' ? method : '';
}

function hitsByMethod(fake: FakeMcp, method: string): UpstreamHit[] {
  return fake.hits.filter((hit) => rpcMethodOf(hit) === method);
}

function lastHitByMethod(fake: FakeMcp, method: string): UpstreamHit {
  const hits = hitsByMethod(fake, method);
  if (hits.length === 0) {
    throw new Error(
      `假上游没有收到 ${method} 请求（收到：${fake.hits.map(rpcMethodOf).join(', ') || '空'}）`,
    );
  }
  return hits[hits.length - 1];
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function sendNoContent(res: ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}

/**
 * 默认答复：把上游当一回事，按旧版/现代两套都会走到的形状回话。
 *
 * `modern: false` 用来演一台「只讲旧版」的上游：探测 server/discover 时按旧版服务端
 * 的常规表现回 -32601，代理必须回退到旧版 initialize 握手（契约要求这一头真的回了
 * Mcp-Session-Id，才能验「网关的 session 不等于上游的 session」）。
 *
 * discover 的答复对同一件事多给了几个同义字段（protocolVersions /
 * supportedProtocolVersions …），是给上游客户端的解析留的余地；真正的契约断言在
 * 客户端那一侧，不靠这几个同义字段。
 */
function answerDefault(hit: UpstreamHit, res: ServerResponse, sessionId: string, modern: boolean): void {
  const body = rpcOf(hit);
  const id = body.id ?? null;
  const method = rpcMethodOf(hit);
  if (!method) {
    sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'fake upstream expects JSON-RPC' } });
    return;
  }
  if (method.startsWith('notifications/')) {
    sendNoContent(res, 202);
    return;
  }
  const params = ((body.params ?? {}) as Record<string, unknown>) ?? {};

  if (method === 'initialize') {
    const requested = String(params.protocolVersion ?? '');
    if (!SUPPORTED_VERSIONS.includes(requested)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id,
        error: { code: -32022, message: 'Unsupported protocol version', data: { supported: SUPPORTED_VERSIONS } },
      });
      return;
    }
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'e2e-fake-mcp', version: '1.0.0' },
          instructions: 'synthetic e2e upstream',
        },
      },
      { 'mcp-session-id': sessionId },
    );
    return;
  }

  if (method === 'server/discover') {
    if (!modern) {
      // 旧版服务端不认识这个方法：协议层 method-not-found，没有 HTTP 错误。
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'server/discover is not implemented by this legacy-only fake upstream' },
      });
      return;
    }
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MODERN_VERSION,
        protocolVersions: SUPPORTED_VERSIONS,
        supportedProtocolVersions: SUPPORTED_VERSIONS,
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'e2e-fake-mcp', version: '1.0.0' },
        instructions: 'synthetic e2e upstream',
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
      },
    });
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

  sendJson(res, 200, {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `fake upstream does not implement ${method}` },
  });
}

async function startFakeMcp(options: { handle?: FakeHandler; modern?: boolean } = {}): Promise<FakeMcp> {
  const hits: UpstreamHit[] = [];
  const sessionId = `upstream-session-${randomUUID()}`;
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
      const hit: UpstreamHit = {
        httpMethod: req.method ?? 'GET',
        path: url.pathname,
        headers: normalizeHeaders(req.headers),
        body,
        json,
      };
      hits.push(hit);
      try {
        const handled = options.handle ? await options.handle(hit, res) : false;
        if (!handled) answerDefault(hit, res, sessionId, options.modern !== false);
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { error: `fake upstream handler failed: ${String(error)}` });
        else res.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`假 MCP 上游起不来：${error.message}`)),
    );
    server.listen(0, '127.0.0.1', resolve);
  });
  // 别把测试进程吊在这个服务器上。
  server.unref();
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sessionId,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

// ── 服务器 / 账号种子（面板侧 RPC）──────────────────────────────────────────

interface AccountRow {
  id?: string;
  alias?: string;
  platform?: string;
}

async function listAccountsOn(serverId: string): Promise<AccountRow[]> {
  const listed = await adminRpc<{ accounts?: AccountRow[] }>('ListAccounts');
  return (listed.accounts ?? []).filter((account) => account.platform === serverId);
}

async function dropServer(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/** 起一个服务器行（可选地挂一个账号并写 key）。返回账号 id。 */
async function seedServer(input: {
  id: string;
  label: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
  account?: { alias: string; key?: string } | null;
}): Promise<string | undefined> {
  await adminRpc('AddMcpServer', {
    id: input.id,
    label: input.label,
    url: input.url,
    authMode: 'api_key',
    ...(input.headers ? { headers: input.headers } : {}),
  });
  if (!input.account) return undefined;
  const accountId = await addAccount(input.id, input.account.alias);
  if (input.account.key !== undefined) await setAccountKey(accountId, input.account.key);
  return accountId;
}

/**
 * 面板 e2e 默认是公开模式（没有网关 API KEY）。这里显式把开关置 false：整套用例
 * 共用一份数据库，别的用例失败时可能把开关留在 true，MCP 前门就会被 401 挡住。
 */
async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', { key: 'REQUIRE_API_KEY', value: 'false', clear: false });
}

function openMcpPage(screen: Screen, browser: Parameters<typeof openAdminPage>[1]) {
  return openAdminPage(screen, browser, {
    link: 'MCP',
    heading: 'MCP 服务器',
    url: '/admin/mcp',
  });
}

// ── 现代请求形状 ───────────────────────────────────────────────────────────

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
  meta: Record<string, unknown> | null = MODERN_META,
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    params: meta ? { ...params, _meta: meta } : { ...params },
  });
}

/** 调用方的认证头：它们绝不能出现在上游收到的请求里。 */
function callerHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${CALLER_AUTHORIZATION}`,
    'x-api-key': CALLER_X_API_KEY,
  };
}

function expectNoCallerCredentials(hit: UpstreamHit): void {
  expect(hit.headers.authorization ?? '').not.toContain(CALLER_AUTHORIZATION);
  for (const value of Object.values(hit.headers)) {
    expect(value).not.toContain(CALLER_AUTHORIZATION);
    expect(value).not.toContain(CALLER_X_API_KEY);
  }
}

function expectEchoTools(reply: GatewayReply): void {
  const body = parseJson(reply.body);
  const result = body.result as Record<string, unknown> | undefined;
  const tools = Array.isArray(result?.tools) ? (result?.tools as Array<Record<string, unknown>>) : [];
  expect(tools.some((tool) => tool.name === 'echo')).toBe(true);
}

// ── 用例 ───────────────────────────────────────────────────────────────────

test('MCP 账号面板：UI 新增账号并保存密钥后代理能调用，删除账号后回到空态', async ({
  app,
  screen,
  browser,
}) => {
  await ensurePublicGateway();
  const fake = await startFakeMcp();
  const id = 'e2e-mcp-ui';
  await dropServer(id);
  try {
    await seedServer({ id, label: 'E2E MCP 账号站', url: fake.url });

    await app.open();
    await openMcpPage(screen, browser);
    const row = rowOf(screen, 'E2E MCP 账号站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /^账号/ }).click();

    const dialog = screen.getByRole('dialog', { name: 'MCP 账号' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('还没有账号')).toBeVisible();

    const beforeIds = (await listAccountsOn(id)).map((account) => String(account.id ?? ''));
    await markPage(browser);
    await dialog.getByLabel('账号别名').fill('E2E 账号');
    await dialog.getByLabel('API Key').fill(MCP_KEY);
    await dialog.getByRole('button', { name: '新增账号', exact: true }).click();
    await waitUntil(async () =>
      (await listAccountsOn(id)).some((account) => !beforeIds.includes(String(account.id ?? ''))),
    );
    const account = (await listAccountsOn(id)).find((item) => !beforeIds.includes(String(item.id ?? '')));
    expect(account?.id).toBeTruthy();
    const accountId = String(account?.id ?? '');
    const alias = String(account?.alias ?? '');
    expect(alias).toBe('E2E 账号');

    // 列表即时出现这一行（没整页刷新），行上显示 alias/id。
    await expectSamePage(browser);
    await expect(dialog.getByText('还没有账号')).toHaveCount(0);
    await expect(dialog.getByText(alias, { exact: false })).toBeVisible();

    const expectedFingerprint = fingerprintOf(MCP_KEY);
    await waitUntil(async () => {
      const creds = await credentialsOnServer(accountId).catch(() => []);
      return creds.some((entry) => entry.fingerprint === expectedFingerprint);
    });
    const creds = await credentialsOnServer(accountId);
    expect(creds.filter((entry) => entry.fingerprint === expectedFingerprint).length).toBeGreaterThan(0);
    // 面板只该显示掩码：完整 key 不出现在凭据清单里。
    expect(JSON.stringify(creds)).not.toContain(MCP_KEY);

    // 轮换密钥走现有 SetProviderKeys：弹窗保存同一把合成 key，关闭后用于代理。
    await dialog.getByRole('button', { name: `设置 ${alias} 的 Key` }).click();
    const keyDialog = screen.getByRole('dialog', { name: 'MCP 账号凭据' });
    await expect(keyDialog).toBeVisible();
    await keyDialog.getByLabel('API Key').fill(MCP_KEY);
    await keyDialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(keyDialog).toBeHidden();

    // 账号可用：真入口发一次现代 tools/list，上游收到的是账号密钥。
    const reply = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 101),
    });
    expect(reply.status).toBe(200);
    expectEchoTools(reply);
    const listHit = lastHitByMethod(fake, 'tools/list');
    expect(listHit.headers.authorization).toBe(`Bearer ${MCP_KEY}`);

    // 删除账号：确认弹窗后服务端账号行没了，弹窗回到空态。
    await dialog.getByRole('button', { name: `删除 ${alias}` }).click();
    const confirm = screen.getByRole('alertdialog');
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    await waitUntil(async () => !(await listAccountsOn(id)).some((item) => item.id === accountId));
    await expect(dialog.getByText('还没有账号')).toBeVisible();
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('现代 tools/list 与 tools/call：自定义头渲染账号密钥，原工具名/参数透传，调用方认证不上上游', async () => {
  await ensurePublicGateway();
  const fake = await startFakeMcp();
  const id = 'e2e-mcp-headers';
  await dropServer(id);
  try {
    await seedServer({
      id,
      label: 'E2E MCP 自定义头站',
      url: fake.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: MCP_KEY },
    });

    const caller = callerHeaders();
    const list = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list', caller),
      body: modernBody('tools/list', 11),
    });
    expect(list.status).toBe(200);
    expectEchoTools(list);
    const listHit = lastHitByMethod(fake, 'tools/list');
    expect(listHit.path).toBe('/mcp');
    expect(listHit.httpMethod).toBe('POST');
    // 自定义头渲染成账号密钥；调用方自己的 Authorization / x-api-key 一个都不许到上游。
    expect(listHit.headers['x-api-key']).toBe(MCP_KEY);
    expect(listHit.headers.authorization).toBeUndefined();
    expectNoCallerCredentials(listHit);
    // 请求体与 method 原样：仍是 tools/list，不是被改写过的别的调用。
    expect(rpcOf(listHit).method).toBe('tools/list');

    const call = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { ...caller, 'mcp-name': 'echo' }),
      body: modernBody('tools/call', 12, { name: 'echo', arguments: { text: 'ping-e2e' } }),
    });
    expect(call.status).toBe(200);
    const callBody = parseJson(call.body);
    expect(callBody.id).toBe(12);
    const callResult = callBody.result as Record<string, unknown>;
    expect(callResult.isError).toBe(false);
    const content = Array.isArray(callResult.content)
      ? (callResult.content as Array<Record<string, unknown>>)
      : [];
    expect(content[0]?.text).toBe('echo:ping-e2e');

    const callHit = lastHitByMethod(fake, 'tools/call');
    const sent = (callHit.json ?? {}) as Record<string, unknown>;
    expect(sent.method).toBe('tools/call');
    const sentParams = (sent.params ?? {}) as Record<string, unknown>;
    // 工具名保持上游原名 echo，参数原样。
    expect(sentParams.name).toBe('echo');
    expect(sentParams.arguments).toEqual({ text: 'ping-e2e' });
    expect(callHit.headers['x-api-key']).toBe(MCP_KEY);
    expect(callHit.headers.authorization).toBeUndefined();
    expectNoCallerCredentials(callHit);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('未配置注入头的服务器：上游收到默认 Authorization: Bearer <账号密钥>', async () => {
  await ensurePublicGateway();
  const fake = await startFakeMcp();
  const id = 'e2e-mcp-default';
  await dropServer(id);
  try {
    await seedServer({
      id,
      label: 'E2E MCP 默认头站',
      url: fake.url,
      account: { alias: ACCOUNT_ALIAS, key: DEFAULT_HEADER_KEY },
    });

    const reply = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list', callerHeaders()),
      body: modernBody('tools/list', 21),
    });
    expect(reply.status).toBe(200);
    expectEchoTools(reply);

    const hit = lastHitByMethod(fake, 'tools/list');
    expect(hit.headers.authorization).toBe(`Bearer ${DEFAULT_HEADER_KEY}`);
    expect(hit.headers['x-api-key']).toBeUndefined();
    expectNoCallerCredentials(hit);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('MCP 前门的失败路径：头/体/_meta/版本/Origin/方法/内容类型都不落到上游', async () => {
  await ensurePublicGateway();
  const fake = await startFakeMcp();
  const id = 'e2e-mcp-fail';
  await dropServer(id);
  try {
    const accountId = await seedServer({
      id,
      label: 'E2E MCP 失败路径站',
      url: fake.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: MCP_KEY },
    });
    expect(accountId).toBeTruthy();

    // 正向对照：同一台服务器、同一假上游，一个合法现代请求必须成功，否则下面的
    // 「计数不变」就证明不了失败路径真的被拦在转发之前。
    const ok = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 31),
    });
    expect(ok.status).toBe(200);
    expectEchoTools(ok);
    const baseline = fake.hits.length;
    expect(baseline).toBeGreaterThan(0);

    /** 每个失败请求之后立刻断言：假上游一条新请求都没收到。 */
    const rejected = async (replyPromise: Promise<GatewayReply>, status: number): Promise<GatewayReply> => {
      const reply = await replyPromise;
      expect(reply.status).toBe(status);
      expect(fake.hits.length).toBe(baseline);
      return reply;
    };

    const baseHeaders = modernHeaders('tools/list');
    const missingMeta = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: baseHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 32, method: 'tools/list', params: {} }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(missingMeta.body)).code).toBe(-32602);

    // clientCapabilities 必须是对象：缺了同样是 -32602。
    const missingCapabilities = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 33,
          method: 'tools/list',
          params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION } },
        }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(missingCapabilities.body)).code).toBe(-32602);

    // 头版本不支持 / 体版本不支持：-32022，data.supported 列出五个版本。
    const versionCases: Array<[string, Record<string, string>, string]> = [
      ['头版本', { ...baseHeaders, 'mcp-protocol-version': '1999-01-01' }, modernBody('tools/list', 34)],
      [
        '体版本',
        baseHeaders,
        modernBody('tools/list', 35, {}, {
          'io.modelcontextprotocol/protocolVersion': '1999-01-01',
          'io.modelcontextprotocol/clientCapabilities': {},
        }),
      ],
    ];
    for (const [label, headers, body] of versionCases) {
      const reply = await rejected(gatewayRequest({ path: `/mcp/${id}`, headers, body }), 400);
      const error = jsonRpcError(parseJson(reply.body));
      expect(error.code, `${label}不支持应为 -32022`).toBe(-32022);
      const data = (error.data ?? {}) as Record<string, unknown>;
      const supported = Array.isArray(data.supported) ? (data.supported as string[]) : [];
      for (const version of SUPPORTED_VERSIONS) expect(supported).toContain(version);
    }

    // Mcp-Method 缺失。
    const missingMethod = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: without(baseHeaders, 'mcp-method'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 36,
          method: 'tools/list',
          params: { _meta: MODERN_META },
        }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(missingMethod.body)).code).toBe(-32020);

    // Mcp-Method 与 body.method 不一致。
    const methodMismatch = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: { ...baseHeaders, 'mcp-method': 'tools/list' },
        body: modernBody('tools/call', 37, { name: 'echo', arguments: { text: 'nope' } }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(methodMismatch.body)).code).toBe(-32020);

    // tools/call 缺 Mcp-Name。
    const missingName = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: modernHeaders('tools/call'),
        body: modernBody('tools/call', 38, { name: 'echo', arguments: { text: 'nope' } }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(missingName.body)).code).toBe(-32020);

    // Mcp-Name 与 body.params.name 不一致。
    const nameMismatch = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: modernHeaders('tools/call', { 'mcp-name': 'other-tool' }),
        body: modernBody('tools/call', 39, { name: 'echo', arguments: { text: 'nope' } }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(nameMismatch.body)).code).toBe(-32020);

    // resources/read 同样要 Mcp-Name：缺了就是 -32020。
    const resourcesNoName = await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: modernHeaders('resources/read'),
        body: modernBody('resources/read', 40, { uri: 'e2e://resource/one' }),
      }),
      400,
    );
    expect(jsonRpcError(parseJson(resourcesNoName.body)).code).toBe(-32020);

    // 跨源 Origin：403（DNS rebinding 防线）。
    await rejected(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: { ...baseHeaders, origin: 'https://evil.example' },
        body: modernBody('tools/list', 41),
      }),
      403,
    );

    // 同源 Origin 是允许的（默认只允许同源，不是「一律拒绝」）。
    const sameOrigin = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: { ...baseHeaders, origin: BASE },
      body: modernBody('tools/list', 42),
    });
    expect(sameOrigin.status).toBe(200);
    expectEchoTools(sameOrigin);
    expect(fake.hits.length).toBeGreaterThan(baseline);

    // 之后又回到「不该转发」的路径：拿新的基线。
    const afterOrigin = fake.hits.length;
    const rejectedAt = async (replyPromise: Promise<GatewayReply>, status: number): Promise<GatewayReply> => {
      const reply = await replyPromise;
      expect(reply.status).toBe(status);
      expect(fake.hits.length).toBe(afterOrigin);
      return reply;
    };

    // Content-Type 不是 application/json：415。
    await rejectedAt(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: { ...baseHeaders, 'content-type': 'text/plain' },
        body: modernBody('tools/list', 43),
      }),
      415,
    );

    // Accept 必须同时列出 application/json 与 text/event-stream：各缺一种都是 406。
    await rejectedAt(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: { ...baseHeaders, accept: 'application/json' },
        body: modernBody('tools/list', 44),
      }),
      406,
    );
    await rejectedAt(
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: { ...baseHeaders, accept: 'text/event-stream' },
        body: modernBody('tools/list', 45),
      }),
      406,
    );

    // 非 POST：405。
    await rejectedAt(gatewayRequest({ path: `/mcp/${id}`, method: 'GET', headers: { accept: ACCEPT_BOTH } }), 405);

    // 聚合入口不存在：POST /mcp → 404。
    await rejectedAt(
      gatewayRequest({
        path: '/mcp',
        headers: modernHeaders('tools/list'),
        body: modernBody('tools/list', 46),
      }),
      404,
    );

    // 未知 server → 404。
    await rejectedAt(
      gatewayRequest({
        path: '/mcp/e2e-mcp-does-not-exist',
        headers: modernHeaders('tools/list'),
        body: modernBody('tools/list', 47),
      }),
      404,
    );

    // 通知（JSON-RPC 无 id）：202 空 body，不发上游。
    const notification = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('notifications/cancelled'),
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 48, reason: 'e2e client cancel' },
      }),
    });
    expect(notification.status).toBe(202);
    expect(notification.body).toBe('');
    expect(fake.hits.length).toBe(afterOrigin);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('旧版 initialize：网关发自己的 Mcp-Session-Id，后续旧版请求可用；未知/跨 server 的会话被拒', async () => {
  await ensurePublicGateway();
  // 两台「只讲旧版」的假上游：代理必须走 initialize 握手，上游确实回 session。
  const fake = await startFakeMcp({ modern: false });
  const fakeOther = await startFakeMcp({ modern: false });
  const id = 'e2e-mcp-legacy';
  const otherId = 'e2e-mcp-legacy-two';
  await dropServer(id);
  await dropServer(otherId);
  try {
    await seedServer({
      id,
      label: 'E2E MCP 旧版站',
      url: fake.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: MCP_KEY },
    });
    await seedServer({
      id: otherId,
      label: 'E2E MCP 旧版邻站',
      url: fakeOther.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: MCP_KEY },
    });

    const legacyInit = (requestId: number, version: string): string =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method: 'initialize',
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'e2e-legacy-client', version: '1.0.0' },
        },
      });
    const legacyHeaders = { 'content-type': 'application/json', accept: ACCEPT_BOTH };

    // 四个旧版版本都能 initialize；每次响应都带网关自己的非空 session，且不等于上游 session。
    let session = '';
    let nextId = 51;
    for (const version of LEGACY_VERSIONS) {
      const init = await gatewayRequest({
        path: `/mcp/${id}`,
        headers: legacyHeaders,
        body: legacyInit(nextId++, version),
      });
      expect(init.status).toBe(200);
      const body = parseJson(init.body);
      const result = body.result as Record<string, unknown>;
      expect(result.protocolVersion).toBe(version);
      const returned = init.headers['mcp-session-id'] ?? '';
      expect(returned.length).toBeGreaterThan(0);
      expect(returned).not.toBe(fake.sessionId);
      if (version === '2025-06-18') session = returned;
    }
    expect(session).toBeTruthy();

    // 带上网关 session + 旧版 MCP-Protocol-Version 的 tools/list 成功；
    // 上游那一头用自己的 session（网关 session 只是兼容层的不透明键）。
    const list = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: {
        ...legacyHeaders,
        'mcp-protocol-version': '2025-06-18',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} }),
    });
    expect(list.status).toBe(200);
    expectEchoTools(list);
    const listHit = lastHitByMethod(fake, 'tools/list');
    expect(listHit.headers['mcp-session-id']).toBe(fake.sessionId);

    // 上游确实按旧版握手：至少一次 initialize，版本在本代理支持的旧版清单里。
    const initVersions = hitsByMethod(fake, 'initialize').map((hit) =>
      String(((rpcOf(hit).params ?? {}) as Record<string, unknown>).protocolVersion ?? ''),
    );
    expect(initVersions.length).toBeGreaterThan(0);
    expect(initVersions.some((version) => LEGACY_VERSIONS.includes(version))).toBe(true);

    // 未知 session 与缺 session：400 / -32600，且不落到上游。
    const afterList = fake.hits.length;
    for (const headers of [
      { ...legacyHeaders, 'mcp-protocol-version': '2025-06-18', 'mcp-session-id': 'e2e-not-a-session' },
      { ...legacyHeaders, 'mcp-protocol-version': '2025-06-18' },
    ]) {
      const reply = await gatewayRequest({
        path: `/mcp/${id}`,
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} }),
      });
      expect(reply.status).toBe(400);
      expect(jsonRpcError(parseJson(reply.body)).code).toBe(-32600);
      expect(fake.hits.length).toBe(afterList);
    }

    // 跨 server 的 session：它属于旧版站，不能拿到邻站上用。
    const crossServer = await gatewayRequest({
      path: `/mcp/${otherId}`,
      headers: {
        ...legacyHeaders,
        'mcp-protocol-version': '2025-06-18',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} }),
    });
    expect(crossServer.status).toBe(400);
    expect(jsonRpcError(parseJson(crossServer.body)).code).toBe(-32600);
    expect(fakeOther.hits.length).toBe(0);

    // initialize 版本不支持：400 / -32022，data.supported 列出五个版本。
    const unsupported = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: legacyHeaders,
      body: legacyInit(nextId++, '1999-01-01'),
    });
    expect(unsupported.status).toBe(400);
    const unsupportedError = jsonRpcError(parseJson(unsupported.body));
    expect(unsupportedError.code).toBe(-32022);
    const data = (unsupportedError.data ?? {}) as Record<string, unknown>;
    const supported = Array.isArray(data.supported) ? (data.supported as string[]) : [];
    for (const version of SUPPORTED_VERSIONS) expect(supported).toContain(version);
  } finally {
    await dropServer(id);
    await dropServer(otherId);
    await fake.close();
    await fakeOther.close();
  }
});

test('没有账号或没有密钥：502 / -32031，不发上游，响应里没有任何 key 字样', async () => {
  await ensurePublicGateway();
  const fake = await startFakeMcp();
  const noAccountId = 'e2e-mcp-no-account';
  const noKeyId = 'e2e-mcp-no-key';
  await dropServer(noAccountId);
  await dropServer(noKeyId);
  try {
    await seedServer({ id: noAccountId, label: 'E2E MCP 无账号站', url: fake.url });
    await seedServer({
      id: noKeyId,
      label: 'E2E MCP 无密钥站',
      url: fake.url,
      account: { alias: ACCOUNT_ALIAS },
    });

    for (const [label, id] of [
      ['没有账号', noAccountId],
      ['没有密钥', noKeyId],
    ] as Array<[string, string]>) {
      const reply = await gatewayRequest({
        path: `/mcp/${id}`,
        headers: modernHeaders('tools/list'),
        body: modernBody('tools/list', 61),
      });
      expect(reply.status, `${label}应返回 502`).toBe(502);
      const error = jsonRpcError(parseJson(reply.body));
      expect(error.code, `${label}的 JSON-RPC 错误码应为 -32031`).toBe(-32031);
      expect(fake.hits.length).toBe(0);
      // 认证缺失的错误文本里不许出现任何密钥片段。
      expect(reply.body).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/);
      expect(reply.body).not.toContain('Bearer');
      expect(reply.body).not.toContain(MCP_KEY);
    }
  } finally {
    await dropServer(noAccountId);
    await dropServer(noKeyId);
    await fake.close();
  }
});

test('上游 SSE：网关以 text/event-stream 流式转给客户端，最终 data 完整', async () => {
  await ensurePublicGateway();
  let releaseSse: () => void = () => {};
  const sseGate = new Promise<void>((resolve) => {
    releaseSse = resolve;
  });
  const fake = await startFakeMcp({
    handle: async (hit, res) => {
      if (rpcMethodOf(hit) !== 'tools/call') return false;
      const body = rpcOf(hit);
      const id = body.id ?? null;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: 'e2e-progress', progress: 1, total: 2 },
        })}\n\n`,
      );
      // 第一帧出去之后等测试放行：如果网关把响应整体缓冲起来，客户端就读不到
      // 第一帧（这个用例会以「等待流式响应超时」变红，而不是在断言里偷偷变绿）。
      await sseGate;
      res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'echo:sse-e2e' }],
            structuredContent: { echo: 'sse-e2e' },
            isError: false,
            resultType: 'complete',
          },
        })}\n\n`,
      );
      res.end();
      return true;
    },
  });
  const id = 'e2e-mcp-sse';
  await dropServer(id);
  try {
    await seedServer({
      id,
      label: 'E2E MCP SSE 站',
      url: fake.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: SSE_KEY },
    });

    const stream = await gatewayStream({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'echo' }),
      body: modernBody('tools/call', 71, { name: 'echo', arguments: { text: 'sse-e2e' } }),
    });
    expect(stream.status).toBe(200);
    expect(stream.headers['content-type'] ?? '').toContain('text/event-stream');

    const first = await stream.next(10_000);
    expect(first ?? '').toContain('data:');
    expect(ssePayloads(first ?? '').some((payload) => payload.method === 'notifications/progress')).toBe(true);

    releaseSse();
    let rest = '';
    for (;;) {
      const chunk = await stream.next(10_000);
      if (chunk === null) break;
      rest += chunk;
    }
    releaseSse();

    const all = `${first ?? ''}${rest}`;
    const response = ssePayloads(all).find(
      (payload) =>
        payload.id === 71 &&
        typeof payload.result === 'object' &&
        payload.result !== null &&
        Array.isArray((payload.result as Record<string, unknown>).content),
    );
    expect(response).toBeDefined();
    const content = ((response?.result ?? {}) as Record<string, unknown>).content as Array<Record<string, unknown>>;
    expect(content[0]?.text).toBe('echo:sse-e2e');

    const callHits = hitsByMethod(fake, 'tools/call');
    expect(callHits.length).toBe(1);
    expect(callHits[0]?.headers['x-api-key']).toBe(SSE_KEY);
  } finally {
    releaseSse();
    await dropServer(id);
    await fake.close();
  }
});

test('上游 401：网关原样回 401 与上游正文，不伪装成功', async () => {
  await ensurePublicGateway();
  const fake = await startFakeMcp({
    handle: (hit, res) => {
      if (rpcMethodOf(hit) !== 'tools/call') return false;
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(UPSTREAM_401_BODY);
      return true;
    },
  });
  const id = 'e2e-mcp-401';
  await dropServer(id);
  try {
    await seedServer({
      id,
      label: 'E2E MCP 401 站',
      url: fake.url,
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      account: { alias: ACCOUNT_ALIAS, key: MCP_KEY },
    });

    const reply = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'echo' }),
      body: modernBody('tools/call', 81, { name: 'echo', arguments: { text: 'unauthorized' } }),
    });
    expect(reply.status).toBe(401);
    expect(reply.body).toBe(UPSTREAM_401_BODY);
    // 不是 JSON-RPC 成功体：没有 result。
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(reply.body) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    expect(parsed?.result).toBeUndefined();

    // 客户端拿到的是上游的失败，而不是被仿造的成功（上游确实被调用过）。
    expect(hitsByMethod(fake, 'tools/call').length).toBeGreaterThan(0);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

// ── SSE 帧解析 ──────────────────────────────────────────────────────────────

interface SsePayload {
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

/** 把 SSE 正文里的 `data:` 行逐条解析成 JSON-RPC 对象；非 JSON 的 data 跳过。 */
function ssePayloads(raw: string): SsePayload[] {
  const out: SsePayload[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const value = trimmed.slice('data:'.length).trim();
    if (!value || value === '[DONE]') continue;
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') out.push(parsed as SsePayload);
    } catch {
      // 不是 JSON 的 data 不是这里的判据（可能只是文本帧）。
    }
  }
  return out;
}
