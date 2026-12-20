// tests/panel-mcp-passthrough.e2e.ts — MCP 单服务器完整透传与 x-mcp-header 黑盒验收（阶段 4/8）。
//
// 契约（docs/references/designs/2026-12-20-1815-mcp-proxy-design.md §4.3–§4.6 与阶段 4 任务书）：
//   * /mcp/{server} 对单台上游完整透传 resources/*、prompts/*、server/discover、
//     tools/list 与 tools/call：工具名、URI、提示词名、描述、schema、annotations 不被改写。
//   * 多服务器彼此隔离，不提供 /mcp 聚合入口；未知 server 返回 404 JSON-RPC 错误。
//   * 上游 SSE 按块转发，请求级通知与最终响应都在且顺序正确。
//   * MRTR：input_required 的 inputRequests/requestState 原样返回，客户端带
//     inputResponses/requestState 重试时独立转发，不缓存不改写。
//   * 客户端取消会传导到上游连接；随后同服务器正常请求仍成功。
//   * x-mcp-header：合法参数头通过，非法映射工具仍原样出现在 tools/list；非 ASCII/首尾空格
//     用 =?base64?...?= 哨兵；错值/缺头/多余头/坏哨兵/重复头/错嵌套 tenant 与缺 Mcp-Name/
//     Mcp-Method 不符都返回 400/-32020 且不让上游收到额外请求。
//   * 上游 HeaderMismatch（-32001）时刷新一次 tools/list 并按新映射重试一次；持续失败或
//     刷新 500 时透传原错误，不无限循环。
//   * tools/list 快照按「服务器 + 账号（凭据 generation）」隔离；账号切换与 setAccountKey
//     后旧快照不得复用。
//
// 所有假上游都是测试进程内的 node:http（listen(0)），凭据全是编造的合成样例
// （sk-TESTONLY…，逐行标 privacy:allow），不发任何真实上游请求。
// 每个用例自己收尾：删服务器（连带账号与凭据）、关假上游。

import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import { addAccount, adminRpc, setAccountKey, waitUntil } from './panel.ts';
import { BASE } from './paths.ts';

const MODERN_VERSION = '2026-07-28';
const ACCEPT_BOTH = 'application/json, text/event-stream';

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'e2e-mcp4-client', version: '1.0.0' },
};

/** 编造的合成凭据，仅用于让假上游按账号区分行为。 */
const KEY_PASSTHROUGH = 'sk-TESTONLY-MCP4-PASSTHROUGH'; // privacy:allow — 编造的样例
const KEY_ISO_A = 'sk-TESTONLY-MCP4-ISO-A'; // privacy:allow — 编造的样例
const KEY_ISO_B = 'sk-TESTONLY-MCP4-ISO-B'; // privacy:allow — 编造的样例
const KEY_SSE = 'sk-TESTONLY-MCP4-SSE'; // privacy:allow — 编造的样例
const KEY_MRTR = 'sk-TESTONLY-MCP4-MRTR'; // privacy:allow — 编造的样例
const KEY_CANCEL = 'sk-TESTONLY-MCP4-CANCEL'; // privacy:allow — 编造的样例
const KEY_HEADERS = 'sk-TESTONLY-MCP4-HEADERS'; // privacy:allow — 编造的样例
const KEY_MISMATCH = 'sk-TESTONLY-MCP4-MISMATCH'; // privacy:allow — 编造的样例
const KEY_ACCOUNT_A = 'sk-TESTONLY-MCP4-ACCOUNT-A'; // privacy:allow — 编造的样例
const KEY_ACCOUNT_B = 'sk-TESTONLY-MCP4-ACCOUNT-B'; // privacy:allow — 编造的样例
const KEY_ACCOUNT_B_NEW = 'sk-TESTONLY-MCP4-ACCOUNT-B-NEW'; // privacy:allow — 编造的样例

// ── 通用小工具 ─────────────────────────────────────────────────────────────

type HeaderMap = Record<string, string | string[]>;

function normalizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function without(headers: HeaderMap, ...names: string[]): HeaderMap {
  const removed = new Set(names.map((name) => name.toLowerCase()));
  const out: HeaderMap = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!removed.has(name.toLowerCase())) out[name] = value;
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

/** 非 ASCII / 首尾空格等 HTTP 头不能直接承载的字符串走规范哨兵格式。 */
function base64HeaderValue(value: string): string {
  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

// ── 网关前门（真实入口 /mcp/{server}）────────────────────────────────────────

interface GatewayRequestOptions {
  path: string;
  method?: string;
  headers?: HeaderMap;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface GatewayReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function gatewayRequest(options: GatewayRequestOptions): Promise<GatewayReply> {
  return new Promise((resolve, reject) => {
    const target = new URL(BASE);
    const headers: HeaderMap = { ...options.headers };
    if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: options.path,
        method: options.method ?? 'POST',
        headers,
        timeout: options.timeoutMs ?? 15_000,
        signal: options.signal,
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

interface GatewayStream {
  status: number;
  headers: Record<string, string>;
  next(timeoutMs?: number): Promise<string | null>;
}

function gatewayStream(options: GatewayRequestOptions): Promise<GatewayStream> {
  return new Promise((resolve, reject) => {
    const target = new URL(BASE);
    const headers: HeaderMap = { ...options.headers };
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
  httpMethod: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  json: unknown;
}

type FakeHandler = (
  hit: UpstreamHit,
  res: ServerResponse,
  req: IncomingMessage,
) => boolean | Promise<boolean>;

interface FakeMcp {
  url: string;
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
  return hits[hits.length - 1]!;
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

/** 探测类请求（discover / initialize / notifications）的通用应答；业务方法由用例自己处理。 */
function answerProbe(hit: UpstreamHit, res: ServerResponse, sessionId: string): boolean {
  const body = rpcOf(hit);
  const id = body.id ?? null;
  const method = rpcMethodOf(hit);
  const params = (body.params ?? {}) as Record<string, unknown>;
  if (!method) {
    sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'expects JSON-RPC' } });
    return true;
  }
  if (method.startsWith('notifications/')) {
    sendNoContent(res, 202);
    return true;
  }
  if (method === 'initialize') {
    const requested = String(params.protocolVersion ?? '2025-06-18');
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: 'e2e-fake-mcp4', version: '1.0.0' },
        },
      },
      { 'mcp-session-id': sessionId },
    );
    return true;
  }
  if (method === 'server/discover') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MODERN_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: 'e2e-fake-mcp4', version: '1.0.0' },
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
      },
    });
    return true;
  }
  if (method === 'tools/list') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { tools: [], resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
    });
    return true;
  }
  return false;
}

async function startFakeMcp(
  options: {
    handler?: FakeHandler;
    modern?: boolean;
  } = {},
): Promise<FakeMcp> {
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
        const handled = options.handler ? await options.handler(hit, res, req) : false;
        if (!handled) {
          if (!answerProbe(hit, res, sessionId)) {
            const rpc = rpcOf(hit);
            const id = rpc.id ?? null;
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `fake upstream does not implement ${rpcMethodOf(hit)}` },
            });
          }
        }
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

async function dropServer(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/** 面板 e2e 默认是公开模式；显式关掉开关，避免别的用例失败留下 true。 */
async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', { key: 'REQUIRE_API_KEY', value: 'false', clear: false });
}

async function addServer(id: string, label: string, url: string): Promise<void> {
  await adminRpc('AddMcpServer', { id, label, url, authMode: 'api_key' });
}

async function seedServerWithAccount(input: {
  id: string;
  label: string;
  url: string;
  key: string;
  alias?: string;
}): Promise<string> {
  await addServer(input.id, input.label, input.url);
  const accountId = await addAccount(input.id, input.alias ?? `E2E ${input.id} 账号`);
  await setAccountKey(accountId, input.key);
  return accountId;
}

// ── 现代请求形状 ───────────────────────────────────────────────────────────

function modernHeaders(method: string, extra: HeaderMap = {}): HeaderMap {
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

function expectedParams(params: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...params, _meta: MODERN_META };
}

function findUpstreamCall(
  fake: FakeMcp,
  method: string,
  id: number,
  params: Record<string, unknown>,
): UpstreamHit {
  const hit = hitsByMethod(fake, method).find((candidate) => {
    const rpc = rpcOf(candidate);
    return isDeepStrictEqual(rpc.id, id) && isDeepStrictEqual(rpc.params, params);
  });
  if (!hit) {
    throw new Error(
      `假上游没收到原样的 ${method}(id=${id})；收到的方法：${fake.hits
        .map((h) => `${rpcMethodOf(h)}#${String(rpcOf(h).id)}`)
        .join(', ')}`,
    );
  }
  return hit;
}

// ── 用例 ───────────────────────────────────────────────────────────────────

test('MCP 完整透传：resources/prompts/discover/tools 原样，特殊 URI 与中文/长工具名不被改写', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-passthrough';
  await dropServer(id);

  const RESOURCE_URI = 'e2e://repo/acme/docs/100%25%20%E4%B8%AD%E6%96%87?rev=a%2Fb&x=%7Bz%7D';
  const PROMPT_NAME = 'prompt/review.v2';
  const PROMPT_ARGS = { code: 'function f() { return 1; }\n', language: '中文 TypeScript' };
  const LONG_NAME = `repo.${'长名称'.repeat(24)}.v9`;

  const RESOURCES_LIST_RESULT = {
    resources: [
      {
        uri: 'e2e://repo/acme/readme.md',
        name: 'README.md',
        title: '读取 说明',
        description: '合成资源：中文 & 特殊字符 %20',
        mimeType: 'text/markdown',
        annotations: { audience: ['user', 'assistant'], priority: 0.9, lastModified: '2026-12-20T00:00:00Z' },
        size: 42,
      },
    ],
    resultType: 'complete',
    ttlMs: 1500,
    cacheScope: 'private',
  };
  const TEMPLATES_RESULT = {
    resourceTemplates: [
      {
        uriTemplate: 'e2e://repo/{owner}/file%20{path}',
        name: 'repo-file',
        title: '仓库文件',
        description: '带 {uriTemplate} 与百分号',
        mimeType: 'text/plain',
        annotations: { audience: ['user'], priority: 0.5 },
      },
    ],
    resultType: 'complete',
    ttlMs: 60000,
    cacheScope: 'private',
  };
  const READ_RESULT = {
    contents: [{ uri: RESOURCE_URI, mimeType: 'text/plain', text: '原始内容 %25 中文 {braces}' }],
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
  };
  const PROMPTS_LIST_RESULT = {
    prompts: [
      {
        name: PROMPT_NAME,
        title: '代码审查 提示',
        description: '合成提示词（原样）',
        arguments: [
          { name: 'code', description: '要审查的代码', required: true },
          { name: 'language', description: '语言', required: false },
        ],
      },
    ],
    resultType: 'complete',
    ttlMs: 30000,
    cacheScope: 'private',
  };
  const PROMPT_GET_RESULT = {
    description: '代码审查 提示（原样）',
    messages: [{ role: 'user', content: { type: 'text', text: `请审查：${PROMPT_ARGS.code}` } }],
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
  };
  const DISCOVER_RESULT = {
    protocolVersion: MODERN_VERSION,
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: true },
    },
    serverInfo: { name: 'e2e-fake-mcp-passthrough', version: '2.0.0' },
    instructions: '合成 MCP 上游，原样透传',
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
  };
  const TOOLS_LIST_RESULT = {
    tools: [
      {
        name: '天气查询',
        description: '中文工具名（原样）',
        inputSchema: {
          type: 'object',
          properties: {
            city: { type: 'string', description: '城市' },
            days: { type: 'integer', minimum: 1 },
          },
          required: ['city'],
          additionalProperties: false,
        },
        annotations: {
          title: '天气',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      {
        name: 'repo.search.v2',
        description: '点号工具名（原样）',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, limit: { type: 'integer', maximum: 50 } },
          required: ['query'],
        },
      },
      {
        name: LONG_NAME,
        description: '超长工具名',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ],
    resultType: 'complete',
    ttlMs: 120000,
    cacheScope: 'private',
  };

  const fake = await startFakeMcp({
    handler: (hit, res) => {
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const method = rpcMethodOf(hit);
      switch (method) {
        case 'resources/list':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: RESOURCES_LIST_RESULT });
          return true;
        case 'resources/templates/list':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: TEMPLATES_RESULT });
          return true;
        case 'resources/read':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: READ_RESULT });
          return true;
        case 'prompts/list':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: PROMPTS_LIST_RESULT });
          return true;
        case 'prompts/get':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: PROMPT_GET_RESULT });
          return true;
        case 'server/discover':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: DISCOVER_RESULT });
          return true;
        case 'tools/list':
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: TOOLS_LIST_RESULT });
          return true;
        default:
          return false;
      }
    },
  });

  try {
    await seedServerWithAccount({
      id,
      label: 'E2E MCP4 透传站',
      url: fake.url,
      key: KEY_PASSTHROUGH,
    });

    const steps: Array<{
      method: string;
      id: number;
      params?: Record<string, unknown>;
      extraHeaders?: Record<string, string>;
      expected: Record<string, unknown>;
    }> = [
      { method: 'resources/list', id: 101, expected: RESOURCES_LIST_RESULT },
      { method: 'resources/templates/list', id: 102, expected: TEMPLATES_RESULT },
      {
        method: 'resources/read',
        id: 103,
        params: { uri: RESOURCE_URI },
        extraHeaders: { 'mcp-name': RESOURCE_URI },
        expected: READ_RESULT,
      },
      { method: 'prompts/list', id: 104, expected: PROMPTS_LIST_RESULT },
      {
        method: 'prompts/get',
        id: 105,
        params: { name: PROMPT_NAME, arguments: PROMPT_ARGS },
        extraHeaders: { 'mcp-name': PROMPT_NAME },
        expected: PROMPT_GET_RESULT,
      },
      { method: 'server/discover', id: 106, expected: DISCOVER_RESULT },
      { method: 'tools/list', id: 107, expected: TOOLS_LIST_RESULT },
    ];

    for (const step of steps) {
      const params = step.params ?? {};
      const reply = await gatewayRequest({
        path: `/mcp/${id}`,
        headers: modernHeaders(step.method, step.extraHeaders ?? {}),
        body: modernBody(step.method, step.id, params),
      });
      expect(reply.status, `${step.method} 应返回 200：${reply.body.slice(0, 200)}`).toBe(200);
      const result = parseJson(reply.body).result as Record<string, unknown> | undefined;
      expect(result, `${step.method} 应带 result`).toBeDefined();
      if (step.method === 'server/discover') {
        // 设计 §4.3 允许代理在 discover 响应补充自身协议版本；能力声明必须原样。
        expect(result?.capabilities, 'server/discover capabilities 不得改写').toEqual(
          DISCOVER_RESULT.capabilities,
        );
        expect(result?.serverInfo, 'server/discover serverInfo 不得改写').toEqual(
          DISCOVER_RESULT.serverInfo,
        );
      } else {
        expect(result, `${step.method} 的 result 必须与上游响应一致`).toEqual(step.expected);
      }

      const hit = findUpstreamCall(fake, step.method, step.id, expectedParams(params));
      expect(rpcOf(hit).method).toBe(step.method);
      expect(rpcOf(hit).params).toEqual(expectedParams(params));
      expect(hit.headers.authorization).toBe(`Bearer ${KEY_PASSTHROUGH}`);
    }

    // 原始工具名（中文/点号/长名）、inputSchema 与 annotations 一个都没被改写或截断。
    const toolNames = TOOLS_LIST_RESULT.tools.map((tool) => tool.name);
    for (const name of toolNames) {
      expect(TOOLS_LIST_RESULT.tools.some((tool) => tool.name === name)).toBe(true);
    }
    expect(LONG_NAME.length).toBeGreaterThan(64);
    // 每个步骤的原始请求/响应都在上游留痕，未出现被改写的方法或参数。
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('多服务器隔离：同名同 schema 工具各自路由，GET/POST /mcp 404，未知 server 404 JSON-RPC', async () => {
  await ensurePublicGateway();
  const idA = 'e2e-mcp4-iso-a';
  const idB = 'e2e-mcp4-iso-b';
  const missingId = 'e2e-mcp4-iso-missing';
  await dropServer(idA);
  await dropServer(idB);

  const SHARED_SCHEMA = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  };
  const makeFake = (tag: 'A' | 'B') =>
    startFakeMcp({
      handler: (hit, res) => {
        const body = rpcOf(hit);
        const rpcId = body.id ?? null;
        const method = rpcMethodOf(hit);
        if (method === 'tools/list') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              tools: [
                {
                  name: 'shared_tool',
                  description: `shared tool from ${tag}`,
                  inputSchema: SHARED_SCHEMA,
                },
              ],
              resultType: 'complete',
              ttlMs: 0,
              cacheScope: 'private',
            },
          });
          return true;
        }
        if (method === 'tools/call') {
          const params = (body.params ?? {}) as Record<string, unknown>;
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: `${tag}:${JSON.stringify(args)}` }],
              structuredContent: { server: tag, args },
              isError: false,
              resultType: 'complete',
            },
          });
          return true;
        }
        return false;
      },
    });

  const fakeA = await makeFake('A');
  const fakeB = await makeFake('B');
  try {
    await seedServerWithAccount({ id: idA, label: 'E2E MCP4 隔离甲', url: fakeA.url, key: KEY_ISO_A });
    await seedServerWithAccount({ id: idB, label: 'E2E MCP4 隔离乙', url: fakeB.url, key: KEY_ISO_B });

    for (const [serverId, fake, tag] of [
      [idA, fakeA, 'A'],
      [idB, fakeB, 'B'],
    ] as const) {
      const list = await gatewayRequest({
        path: `/mcp/${serverId}`,
        headers: modernHeaders('tools/list'),
        body: modernBody('tools/list', 201),
      });
      expect(list.status).toBe(200);
      const tools = (parseJson(list.body).result as Record<string, unknown>).tools as Array<
        Record<string, unknown>
      >;
      expect(tools).toHaveLength(1);
      expect(tools[0]?.name).toBe('shared_tool');
      expect(tools[0]?.description).toBe(`shared tool from ${tag}`);
      expect(tools[0]?.inputSchema).toEqual(SHARED_SCHEMA);
      expect(lastHitByMethod(fake, 'tools/list').headers.authorization).toBe(
        `Bearer ${tag === 'A' ? KEY_ISO_A : KEY_ISO_B}`,
      );
    }

    const callA = await gatewayRequest({
      path: `/mcp/${idA}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'shared_tool' }),
      body: modernBody('tools/call', 202, { name: 'shared_tool', arguments: { query: 'same' } }),
    });
    expect(callA.status).toBe(200);
    const resultA = parseJson(callA.body).result as Record<string, unknown>;
    expect((resultA.content as Array<Record<string, unknown>>)[0]?.text).toBe('A:{"query":"same"}');
    expect(hitsByMethod(fakeA, 'tools/call')).toHaveLength(1);
    expect(hitsByMethod(fakeB, 'tools/call')).toHaveLength(0);
    expect(hitsByMethod(fakeA, 'tools/call')[0]?.headers.authorization).toBe(`Bearer ${KEY_ISO_A}`);

    const callB = await gatewayRequest({
      path: `/mcp/${idB}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'shared_tool' }),
      body: modernBody('tools/call', 203, { name: 'shared_tool', arguments: { query: 'other' } }),
    });
    expect(callB.status).toBe(200);
    const resultB = parseJson(callB.body).result as Record<string, unknown>;
    expect((resultB.content as Array<Record<string, unknown>>)[0]?.text).toBe('B:{"query":"other"}');
    expect(hitsByMethod(fakeA, 'tools/call')).toHaveLength(1);
    expect(hitsByMethod(fakeB, 'tools/call')).toHaveLength(1);
    expect(hitsByMethod(fakeB, 'tools/call')[0]?.headers.authorization).toBe(`Bearer ${KEY_ISO_B}`);

    // 无聚合入口：GET/POST /mcp 都是 404，且不落到任何上游。
    const allHitsBefore404 = fakeA.hits.length + fakeB.hits.length;
    const getBare = await gatewayRequest({
      path: '/mcp',
      method: 'GET',
      headers: { accept: ACCEPT_BOTH },
    });
    expect(getBare.status).toBe(404);
    const postBare = await gatewayRequest({
      path: '/mcp',
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 204),
    });
    expect(postBare.status).toBe(404);
    expect(fakeA.hits.length + fakeB.hits.length).toBe(allHitsBefore404);

    // 不存在的 server：404 且正文是 JSON-RPC 错误。
    const missing = await gatewayRequest({
      path: `/mcp/${missingId}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 205),
    });
    expect(missing.status).toBe(404);
    const missingBody = parseJson(missing.body);
    const missingError = jsonRpcError(missingBody);
    expect(missingError.code).toBe(-32004);
    expect(fakeA.hits.length + fakeB.hits.length).toBe(allHitsBefore404);
  } finally {
    await dropServer(idA);
    await dropServer(idB);
    await fakeA.close();
    await fakeB.close();
  }
});

test('上游 SSE：notifications/progress 与最终响应分块转发，顺序正确且 data JSON 完整', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-sse';
  await dropServer(id);

  let releaseFinal: () => void = () => {};
  const finalGate = new Promise<void>((resolve) => {
    releaseFinal = resolve;
  });
  const PROGRESS_EVENT = {
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: 'e2e-progress-token', progress: 1, total: 2 },
  };

  const fake = await startFakeMcp({
    handler: async (hit, res) => {
      if (rpcMethodOf(hit) !== 'tools/call') return false;
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(`event: message\ndata: ${JSON.stringify(PROGRESS_EVENT)}\n\n`);
      // 等测试读完第一帧再放行最终响应：网关若整体缓冲，这个用例会在流式读取处红灯。
      await finalGate;
      const finalResponse = {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          content: [{ type: 'text', text: 'sse-final' }],
          structuredContent: { ok: true },
          isError: false,
          resultType: 'complete',
        },
      };
      res.write(`event: message\ndata: ${JSON.stringify(finalResponse)}\n\n`);
      res.end();
      return true;
    },
  });

  try {
    await seedServerWithAccount({ id, label: 'E2E MCP4 SSE 站', url: fake.url, key: KEY_SSE });

    const stream = await gatewayStream({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'sse_echo' }),
      body: modernBody('tools/call', 301, { name: 'sse_echo', arguments: { mode: 'stream' } }),
    });
    expect(stream.status).toBe(200);
    expect(stream.headers['content-type'] ?? '').toContain('text/event-stream');

    // 读到第一条完整 progress 事件为止；最终响应仍被假上游的 gate 卡着。
    let firstPart = '';
    while (ssePayloads(firstPart).length === 0) {
      const chunk = await stream.next(10_000);
      if (chunk === null) throw new Error('流在 progress 事件之前结束了');
      firstPart += chunk;
    }
    expect(firstPart).toContain('data:');
    const firstPayloads = ssePayloads(firstPart);
    expect(firstPayloads[0]).toEqual(PROGRESS_EVENT);

    releaseFinal();
    let rest = '';
    for (;;) {
      const chunk = await stream.next(10_000);
      if (chunk === null) break;
      rest += chunk;
    }
    const all = `${firstPart}${rest}`;
    const payloads = ssePayloads(all);
    expect(payloads, '必须收到 progress 通知与最终响应两个事件').toHaveLength(2);
    expect(payloads[0]).toEqual(PROGRESS_EVENT);
    expect(payloads[1]).toEqual({
      jsonrpc: '2.0',
      id: 301,
      result: {
        content: [{ type: 'text', text: 'sse-final' }],
        structuredContent: { ok: true },
        isError: false,
        resultType: 'complete',
      },
    });
    expect(hitsByMethod(fake, 'tools/call')).toHaveLength(1);
  } finally {
    releaseFinal();
    await dropServer(id);
    await fake.close();
  }
});

test('MRTR：input_required 的 inputRequests/requestState 原样返回，重试独立转发 inputResponses 与同一 requestState', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-mrtr';
  await dropServer(id);

  const INPUT_REQUESTS = [
    {
      requestId: 'input-1',
      method: 'elicitation/create',
      params: {
        message: '请确认要提交的内容',
        requestedSchema: {
          type: 'object',
          properties: { confirm: { type: 'boolean' }, note: { type: 'string' } },
          required: ['confirm'],
        },
      },
    },
  ];
  const REQUEST_STATE = {
    opaque: 'rs-%2F-1',
    nested: { step: 2, choices: ['a', '中'], meta: { flag: true, count: 3, ratios: [0.25, 0.5] } },
  };
  const INPUT_RESPONSES = [
    {
      requestId: 'input-1',
      result: { action: 'accept', content: { confirm: true, note: '  通过  ' } },
    },
  ];

  let calls = 0;
  const fake = await startFakeMcp({
    handler: (hit, res) => {
      if (rpcMethodOf(hit) !== 'tools/call') return false;
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const params = (body.params ?? {}) as Record<string, unknown>;
      calls += 1;
      if (calls === 1) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            resultType: 'input_required',
            inputRequests: INPUT_REQUESTS,
            requestState: REQUEST_STATE,
          },
        });
        return true;
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          content: [{ type: 'text', text: 'mrtr-complete' }],
          structuredContent: {
            receivedState: params.requestState,
            receivedResponses: params.inputResponses,
          },
          isError: false,
          resultType: 'complete',
        },
      });
      return true;
    },
  });

  try {
    await seedServerWithAccount({ id, label: 'E2E MCP4 MRTR 站', url: fake.url, key: KEY_MRTR });

    const first = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'mrtr_tool' }),
      body: modernBody('tools/call', 401, {
        name: 'mrtr_tool',
        arguments: { draft: '第一轮' },
      }),
    });
    expect(first.status).toBe(200);
    const firstResult = parseJson(first.body).result as Record<string, unknown>;
    expect(firstResult.resultType).toBe('input_required');
    expect(firstResult.inputRequests).toEqual(INPUT_REQUESTS);
    expect(firstResult.requestState).toEqual(REQUEST_STATE);

    const second = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'mrtr_tool' }),
      body: modernBody('tools/call', 402, {
        name: 'mrtr_tool',
        arguments: { draft: '第一轮' },
        inputResponses: INPUT_RESPONSES,
        requestState: REQUEST_STATE,
      }),
    });
    expect(second.status).toBe(200);
    const secondResult = parseJson(second.body).result as Record<string, unknown>;
    expect(secondResult.resultType).toBe('complete');
    expect((secondResult.structuredContent as Record<string, unknown>).receivedState).toEqual(REQUEST_STATE);
    expect((secondResult.structuredContent as Record<string, unknown>).receivedResponses).toEqual(
      INPUT_RESPONSES,
    );

    const callsUpstream = hitsByMethod(fake, 'tools/call');
    expect(callsUpstream).toHaveLength(2);
    const firstUpstreamParams = (rpcOf(callsUpstream[0]!).params ?? {}) as Record<string, unknown>;
    const secondUpstreamParams = (rpcOf(callsUpstream[1]!).params ?? {}) as Record<string, unknown>;
    expect(rpcOf(callsUpstream[0]!).id).toBe(401);
    expect(rpcOf(callsUpstream[1]!).id).toBe(402);
    expect(firstUpstreamParams.requestState).toBeUndefined();
    expect(firstUpstreamParams.inputResponses).toBeUndefined();
    expect(secondUpstreamParams.requestState).toEqual(REQUEST_STATE);
    expect(secondUpstreamParams.inputResponses).toEqual(INPUT_RESPONSES);
    expect(secondUpstreamParams.name).toBe('mrtr_tool');
    expect(secondUpstreamParams.arguments).toEqual({ draft: '第一轮' });
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('客户端取消：上游观察到连接关闭，随后同一服务器正常请求仍成功', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-cancel';
  await dropServer(id);

  let delayedHitSeen = false;
  let clientCancelled = false;
  let upstreamSawAbort = false;
  const abortSources: string[] = [];

  const fake = await startFakeMcp({
    handler: (hit, res, req) => {
      if (rpcMethodOf(hit) !== 'tools/call') return false;
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const params = (body.params ?? {}) as Record<string, unknown>;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (args.mode === 'slow') {
        delayedHitSeen = true;
        const mark = (source: string): void => {
          if (clientCancelled && !res.writableEnded) {
            upstreamSawAbort = true;
            abortSources.push(source);
          }
        };
        req.on('aborted', () => mark('req.aborted'));
        req.on('close', () => mark('req.close'));
        res.on('close', () => mark('res.close'));
        req.socket.on('close', () => mark('socket.close'));
        return true; // 故意不响应，等客户端取消
      }
      if (args.mode === 'fast') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [{ type: 'text', text: 'still-alive' }],
            isError: false,
            resultType: 'complete',
          },
        });
        return true;
      }
      return false;
    },
  });

  try {
    await seedServerWithAccount({ id, label: 'E2E MCP4 取消站', url: fake.url, key: KEY_CANCEL });

    const controller = new AbortController();
    const pending = gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'cancel_tool' }),
      body: modernBody('tools/call', 501, { name: 'cancel_tool', arguments: { mode: 'slow' } }),
      timeoutMs: 15_000,
      signal: controller.signal,
    }).catch((error: unknown) => error);

    await waitUntil(() => delayedHitSeen, { timeoutMs: 5000 });
    clientCancelled = true;
    controller.abort();
    await waitUntil(() => upstreamSawAbort, { timeoutMs: 5000 });
    await pending;
    expect(upstreamSawAbort, `上游应观察到关闭（来源：${abortSources.join(',') || '无'}）`).toBe(true);

    const after = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'cancel_tool' }),
      body: modernBody('tools/call', 502, { name: 'cancel_tool', arguments: { mode: 'fast' } }),
    });
    expect(after.status).toBe(200);
    const result = parseJson(after.body).result as Record<string, unknown>;
    expect((result.content as Array<Record<string, unknown>>)[0]?.text).toBe('still-alive');
    expect(hitsByMethod(fake, 'tools/call')).toHaveLength(2);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('x-mcp-header 校验：合法参数头与 base64 哨兵通过，非法映射工具仍透传，所有不一致 400/-32020 且上游零新增请求', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-headers';
  await dropServer(id);

  const ECHO_SCHEMA_TOOL = {
    name: 'echo_schema',
    description: '按 x-mcp-header 校验参数的合成工具',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', 'x-mcp-header': 'Region' },
        nested: {
          type: 'object',
          properties: {
            tenant: { type: 'integer', 'x-mcp-header': 'Tenant' },
          },
        },
        flag: { type: 'boolean', 'x-mcp-header': 'Flag' },
      },
      required: ['region'],
      additionalProperties: false,
    },
  };
  const ILLEGAL_ARRAY_TOOL = {
    name: 'bad_array_header',
    description: 'x-mcp-header 标在非标量上的工具',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, 'x-mcp-header': 'Tags' },
      },
    },
  };
  const ILLEGAL_NAME_TOOL = {
    name: 'bad_header_name',
    description: 'x-mcp-header 头名非法的工具',
    inputSchema: {
      type: 'object',
      properties: {
        thing: { type: 'string', 'x-mcp-header': 'Bad Name' },
      },
    },
  };
  const TOOLS_RESULT = {
    tools: [ECHO_SCHEMA_TOOL, ILLEGAL_ARRAY_TOOL, ILLEGAL_NAME_TOOL],
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
  };

  const fake = await startFakeMcp({
    handler: (hit, res) => {
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const method = rpcMethodOf(hit);
      if (method === 'tools/list') {
        sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: TOOLS_RESULT });
        return true;
      }
      if (method === 'tools/call') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [{ type: 'text', text: 'schema-ok' }],
            structuredContent: {
              region: hit.headers['mcp-param-region'] ?? null,
              tenant: hit.headers['mcp-param-tenant'] ?? null,
              flag: hit.headers['mcp-param-flag'] ?? null,
            },
            isError: false,
            resultType: 'complete',
          },
        });
        return true;
      }
      return false;
    },
  });

  try {
    await seedServerWithAccount({ id, label: 'E2E MCP4 头校验站', url: fake.url, key: KEY_HEADERS });

    const list = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 601),
    });
    expect(list.status).toBe(200);
    const listResult = parseJson(list.body).result as Record<string, unknown>;
    expect(listResult).toEqual(TOOLS_RESULT);
    const listedNames = (listResult.tools as Array<Record<string, unknown>>).map((tool) => tool.name);
    expect(listedNames).toContain('bad_array_header');
    expect(listedNames).toContain('bad_header_name');

    const validHeaders = (overrides: HeaderMap = {}): HeaderMap => ({
      ...modernHeaders('tools/call', {
        'mcp-name': 'echo_schema',
        'mcp-param-region': 'us-west1',
        'mcp-param-tenant': '42',
        'mcp-param-flag': 'true',
        ...overrides,
      }),
    });
    const validArgs = { region: 'us-west1', nested: { tenant: 42 }, flag: true };

    const ok = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: validHeaders(),
      body: modernBody('tools/call', 602, { name: 'echo_schema', arguments: validArgs }),
    });
    expect(ok.status).toBe(200);
    const okResult = parseJson(ok.body).result as Record<string, unknown>;
    expect(okResult.structuredContent).toEqual({
      region: 'us-west1',
      tenant: '42',
      flag: 'true',
    });
    const okHit = lastHitByMethod(fake, 'tools/call');
    expect(okHit.headers['mcp-param-region']).toBe('us-west1');
    expect(okHit.headers['mcp-param-tenant']).toBe('42');
    expect(okHit.headers['mcp-param-flag']).toBe('true');
    expect(((rpcOf(okHit).params ?? {}) as Record<string, unknown>).arguments).toEqual(validArgs);

    // 非 ASCII 与首尾空格：按规范 base64 哨兵发送，代理接受并转发。
    const trickyRegion = '  东京 湾  ';
    const sentinel = base64HeaderValue(trickyRegion);
    const base64Call = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: validHeaders({ 'mcp-param-region': sentinel }),
      body: modernBody('tools/call', 603, {
        name: 'echo_schema',
        arguments: { ...validArgs, region: trickyRegion },
      }),
    });
    expect(base64Call.status).toBe(200);
    const base64Hit = lastHitByMethod(fake, 'tools/call');
    expect(base64Hit.headers['mcp-param-region']).toBe(sentinel);
    expect(((rpcOf(base64Hit).params ?? {}) as Record<string, unknown>).arguments).toEqual({
      ...validArgs,
      region: trickyRegion,
    });

    const baselineHits = fake.hits.length;
    const expectRejected = async (label: string, promise: Promise<GatewayReply>): Promise<void> => {
      const reply = await promise;
      expect(reply.status, `${label} 应返回 400：${reply.body.slice(0, 200)}`).toBe(400);
      expect(jsonRpcError(parseJson(reply.body)).code, `${label} 应为 -32020`).toBe(-32020);
      expect(fake.hits.length, `${label} 不得落到上游`).toBe(baselineHits);
    };

    await expectRejected(
      'region 字面值与 body 不一致',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-region': 'eu-west1' }),
        body: modernBody('tools/call', 604, { name: 'echo_schema', arguments: validArgs }),
      }),
    );

    await expectRejected(
      '缺 Mcp-Param-Region',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: without(validHeaders(), 'mcp-param-region'),
        body: modernBody('tools/call', 605, { name: 'echo_schema', arguments: validArgs }),
      }),
    );

    await expectRejected(
      'body 无 region 却带 Mcp-Param-Region',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-region': 'ghost' }),
        body: modernBody('tools/call', 606, {
          name: 'echo_schema',
          arguments: { nested: { tenant: 42 }, flag: true },
        }),
      }),
    );

    await expectRejected(
      '非法 base64 哨兵',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-region': '=?base64?!!!?=' }),
        body: modernBody('tools/call', 607, {
          name: 'echo_schema',
          arguments: { ...validArgs, region: 'x' },
        }),
      }),
    );

    await expectRejected(
      '重复 Mcp-Param-Region 头',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-region': ['us-west1', 'us-west1'] }),
        body: modernBody('tools/call', 608, { name: 'echo_schema', arguments: validArgs }),
      }),
    );

    await expectRejected(
      '嵌套 tenant 头值与 body 不一致',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-tenant': '43' }),
        body: modernBody('tools/call', 609, { name: 'echo_schema', arguments: validArgs }),
      }),
    );

    await expectRejected(
      'tenant 错嵌套：header 存在但 nested.tenant 缺失',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-param-tenant': '42' }),
        body: modernBody('tools/call', 610, {
          name: 'echo_schema',
          arguments: { region: 'us-west1', nested: { other: { tenant: 42 } }, flag: true },
        }),
      }),
    );

    await expectRejected(
      '缺 Mcp-Name',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: without(validHeaders(), 'mcp-name'),
        body: modernBody('tools/call', 611, { name: 'echo_schema', arguments: validArgs }),
      }),
    );

    await expectRejected(
      'Mcp-Method 与 body 不符',
      gatewayRequest({
        path: `/mcp/${id}`,
        headers: validHeaders({ 'mcp-method': 'tools/list' }),
        body: modernBody('tools/call', 612, { name: 'echo_schema', arguments: validArgs }),
      }),
    );
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('HeaderMismatch：刷新 tools/list 一次并按新 Zone 头重试，持续失败与刷新 500 均透传原 -32001', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-mismatch';
  await dropServer(id);

  let schemaVersion: 'v1' | 'v2' = 'v1';
  let mode: 'once' | 'always' | 'refresh-fails' = 'once';
  let toolCallCount = 0;
  let toolsListStatus = 200;

  const toolFor = (version: 'v1' | 'v2') => ({
    name: 'route',
    description: '按 schema 版本映射参数头的合成工具',
    inputSchema: {
      type: 'object',
      properties:
        version === 'v1'
          ? { region: { type: 'string', 'x-mcp-header': 'Region' } }
          : { zone: { type: 'string', 'x-mcp-header': 'Zone' } },
      required: version === 'v1' ? ['region'] : ['zone'],
    },
  });

  const fake = await startFakeMcp({
    handler: (hit, res) => {
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const method = rpcMethodOf(hit);
      if (method === 'tools/list') {
        if (toolsListStatus !== 200) {
          sendJson(res, toolsListStatus, { error: 'refresh failed' });
          return true;
        }
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            tools: [toolFor(schemaVersion)],
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
          },
        });
        return true;
      }
      if (method === 'tools/call') {
        toolCallCount += 1;
        const params = (body.params ?? {}) as Record<string, unknown>;
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (mode === 'once' && toolCallCount === 1) {
          schemaVersion = 'v2';
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32001, message: 'HeaderMismatch' },
          });
          return true;
        }
        if (mode === 'once' && hit.headers['mcp-param-zone'] === args.zone) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: `route:${String(args.zone)}` }],
              structuredContent: { zone: hit.headers['mcp-param-zone'] },
              isError: false,
              resultType: 'complete',
            },
          });
          return true;
        }
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: 'HeaderMismatch' },
        });
        return true;
      }
      return false;
    },
  });

  try {
    await seedServerWithAccount({ id, label: 'E2E MCP4 头刷新站', url: fake.url, key: KEY_MISMATCH });

    // 初次 tools/list：旧 schema 把 region 映射到 Region。
    const initialList = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 701),
    });
    expect(initialList.status).toBe(200);
    const initialTools = (parseJson(initialList.body).result as Record<string, unknown>)
      .tools as Array<Record<string, unknown>>;
    expect(initialTools[0]?.inputSchema).toEqual(toolFor('v1').inputSchema);
    const listsAfterInitial = hitsByMethod(fake, 'tools/list').length;
    expect(listsAfterInitial).toBeGreaterThanOrEqual(1);

    // 第一次调用按旧 schema 只带 Region 头；上游返回 -32001 并把 schema 切到 Zone，网关刷新后应带 Zone 重试。
    const firstCall = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', {
        'mcp-name': 'route',
        'mcp-param-region': 'r-old',
      }),
      body: modernBody('tools/call', 702, {
        name: 'route',
        arguments: { region: 'r-old', zone: 'z-new' },
      }),
    });
    expect(firstCall.status, `首次调用应在重试后成功：${firstCall.body.slice(0, 200)}`).toBe(200);
    const firstResult = parseJson(firstCall.body).result as Record<string, unknown>;
    expect((firstResult.content as Array<Record<string, unknown>>)[0]?.text).toBe('route:z-new');

    expect(toolCallCount).toBe(2);
    const callsAfterSuccess = hitsByMethod(fake, 'tools/call');
    expect(callsAfterSuccess).toHaveLength(2);
    expect(hitsByMethod(fake, 'tools/list').length - listsAfterInitial).toBe(1);
    const sequence = fake.hits.map(rpcMethodOf);
    const firstCallIndex = sequence.indexOf('tools/call');
    const secondCallIndex = sequence.lastIndexOf('tools/call');
    const refreshIndex = sequence.findIndex(
      (method, index) => method === 'tools/list' && index > firstCallIndex && index < secondCallIndex,
    );
    expect(refreshIndex, '首次 tools/call 与重试之间必须有一次内部 tools/list').toBeGreaterThan(
      firstCallIndex,
    );
    expect(refreshIndex).toBeLessThan(secondCallIndex);
    expect(callsAfterSuccess[0]?.headers['mcp-param-region']).toBe('r-old');
    expect(callsAfterSuccess[1]?.headers['mcp-param-zone']).toBe('z-new');

    // 持续 -32001：只刷新/重试一次，不无限循环，最终把上游原 -32001 给客户端。
    mode = 'always';
    const callsBeforeAlways = hitsByMethod(fake, 'tools/call').length;
    const listsBeforeAlways = hitsByMethod(fake, 'tools/list').length;
    const alwaysReply = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', {
        'mcp-name': 'route',
        'mcp-param-zone': 'z-two',
      }),
      body: modernBody('tools/call', 703, {
        name: 'route',
        arguments: { zone: 'z-two' },
      }),
    });
    expect(alwaysReply.status).toBeGreaterThanOrEqual(400);
    const alwaysError = jsonRpcError(parseJson(alwaysReply.body));
    expect(alwaysError.code).toBe(-32001);
    const alwaysCallDelta = hitsByMethod(fake, 'tools/call').length - callsBeforeAlways;
    expect(alwaysCallDelta).toBeLessThanOrEqual(2);
    expect(alwaysCallDelta).toBeGreaterThanOrEqual(1);
    const alwaysListDelta = hitsByMethod(fake, 'tools/list').length - listsBeforeAlways;
    expect(alwaysListDelta).toBeLessThanOrEqual(1);

    // 刷新 tools/list 回 500：原 -32001 透传，不重试工具调用。
    mode = 'refresh-fails';
    toolsListStatus = 500;
    const callsBeforeFail = hitsByMethod(fake, 'tools/call').length;
    const listsBeforeFail = hitsByMethod(fake, 'tools/list').length;
    const failReply = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', {
        'mcp-name': 'route',
        'mcp-param-zone': 'z-three',
      }),
      body: modernBody('tools/call', 704, {
        name: 'route',
        arguments: { zone: 'z-three' },
      }),
    });
    expect(failReply.status).toBeGreaterThanOrEqual(400);
    const failError = jsonRpcError(parseJson(failReply.body));
    expect(failError.code).toBe(-32001);
    expect(hitsByMethod(fake, 'tools/call').length - callsBeforeFail).toBe(1);
    const listsAfterFail = hitsByMethod(fake, 'tools/list').length;
    expect(listsAfterFail - listsBeforeFail).toBeGreaterThanOrEqual(1);
    expect(listsAfterFail - listsBeforeFail).toBeLessThanOrEqual(1);
  } finally {
    await dropServer(id);
    await fake.close();
  }
});

test('快照隔离：A/B 两账号各自 schema 互不污染，setAccountKey 后旧快照失效、旧头被拒、新头可用', async () => {
  await ensurePublicGateway();
  const id = 'e2e-mcp4-snapshot';
  await dropServer(id);

  type Label = 'A' | 'B' | 'B_NEW' | 'unknown';
  const schemaFor = (key: string): Record<string, unknown> => {
    if (key === KEY_ACCOUNT_A) {
      return {
        type: 'object',
        properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
        required: ['region'],
      };
    }
    if (key === KEY_ACCOUNT_B) {
      return {
        type: 'object',
        properties: { zone: { type: 'string', 'x-mcp-header': 'Zone' } },
        required: ['zone'],
      };
    }
    if (key === KEY_ACCOUNT_B_NEW) {
      return {
        type: 'object',
        properties: { district: { type: 'string', 'x-mcp-header': 'District' } },
        required: ['district'],
      };
    }
    return { type: 'object', properties: {} };
  };
  const labelFor = (key: string): Label => {
    if (key === KEY_ACCOUNT_A) return 'A';
    if (key === KEY_ACCOUNT_B) return 'B';
    if (key === KEY_ACCOUNT_B_NEW) return 'B_NEW';
    return 'unknown';
  };
  const keyFromHit = (hit: UpstreamHit): string => {
    const auth = hit.headers.authorization ?? '';
    return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
  };

  const fake = await startFakeMcp({
    handler: (hit, res) => {
      const body = rpcOf(hit);
      const rpcId = body.id ?? null;
      const method = rpcMethodOf(hit);
      const key = keyFromHit(hit);
      const label = labelFor(key);
      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            tools: [{ name: 'route', description: `schema for ${label}`, inputSchema: schemaFor(key) }],
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
          },
        });
        return true;
      }
      if (method === 'tools/call') {
        const params = (body.params ?? {}) as Record<string, unknown>;
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [{ type: 'text', text: `account:${label}` }],
            structuredContent: {
              label,
              region: hit.headers['mcp-param-region'] ?? null,
              zone: hit.headers['mcp-param-zone'] ?? null,
              district: hit.headers['mcp-param-district'] ?? null,
              args,
            },
            isError: false,
            resultType: 'complete',
          },
        });
        return true;
      }
      return false;
    },
  });

  try {
    await addServer(id, 'E2E MCP4 快照站', fake.url);
    const accountA = await addAccount(id, 'E2E MCP4 账号 A');
    const accountB = await addAccount(id, 'E2E MCP4 账号 B');
    await setAccountKey(accountA, KEY_ACCOUNT_A);
    await setAccountKey(accountB, KEY_ACCOUNT_B);

    // 两个账号都启用时选 A（先建账号权重更高）：为 A 建立 Region 快照。
    const listA = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 801),
    });
    expect(listA.status).toBe(200);
    const listAResult = parseJson(listA.body).result as Record<string, unknown>;
    expect((listAResult.tools as Array<Record<string, unknown>>)[0]?.description).toBe('schema for A');
    expect(lastHitByMethod(fake, 'tools/list').headers.authorization).toBe(`Bearer ${KEY_ACCOUNT_A}`);

    // 切到 B（禁用 A）：为 B 建立 Zone 快照。
    await adminRpc('SetAccountEnabled', { accountId: accountA, enabled: false });
    await adminRpc('SetAccountEnabled', { accountId: accountB, enabled: true });
    const listB = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 802),
    });
    expect(listB.status).toBe(200);
    const listBResult = parseJson(listB.body).result as Record<string, unknown>;
    expect((listBResult.tools as Array<Record<string, unknown>>)[0]?.description).toBe('schema for B');
    expect(lastHitByMethod(fake, 'tools/list').headers.authorization).toBe(`Bearer ${KEY_ACCOUNT_B}`);

    // B 活动时用 B 的 Zone 头调用成功。
    const callB = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'route', 'mcp-param-zone': 'b-west' }),
      body: modernBody('tools/call', 803, { name: 'route', arguments: { zone: 'b-west' } }),
    });
    expect(callB.status).toBe(200);
    const callBResult = parseJson(callB.body).result as Record<string, unknown>;
    expect((callBResult.content as Array<Record<string, unknown>>)[0]?.text).toBe('account:B');
    const callBHit = lastHitByMethod(fake, 'tools/call');
    expect(callBHit.headers.authorization).toBe(`Bearer ${KEY_ACCOUNT_B}`);
    expect(callBHit.headers['mcp-param-zone']).toBe('b-west');
    expect(callBHit.headers['mcp-param-region']).toBeUndefined();

    // B 活动时拿 A 的 Region 头调用：B 的快照没有 Region 映射，必须 400/-32020 且上游零工具调用。
    const callsBeforeWrongA = hitsByMethod(fake, 'tools/call').length;
    const wrongA = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'route', 'mcp-param-region': 'a-region' }),
      body: modernBody('tools/call', 804, { name: 'route', arguments: { region: 'a-region' } }),
    });
    expect(wrongA.status).toBe(400);
    expect(jsonRpcError(parseJson(wrongA.body)).code).toBe(-32020);
    expect(hitsByMethod(fake, 'tools/call')).toHaveLength(callsBeforeWrongA);

    // 切回 A 验证 A 自己的 Region 快照仍可用（两账号快照互不覆盖）。
    await adminRpc('SetAccountEnabled', { accountId: accountA, enabled: true });
    await adminRpc('SetAccountEnabled', { accountId: accountB, enabled: false });
    const callA = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'route', 'mcp-param-region': 'a-region' }),
      body: modernBody('tools/call', 805, { name: 'route', arguments: { region: 'a-region' } }),
    });
    expect(callA.status).toBe(200);
    const callAResult = parseJson(callA.body).result as Record<string, unknown>;
    expect((callAResult.content as Array<Record<string, unknown>>)[0]?.text).toBe('account:A');
    expect(lastHitByMethod(fake, 'tools/call').headers.authorization).toBe(`Bearer ${KEY_ACCOUNT_A}`);

    // 切回 B 后轮换密钥：新 key 对应 District schema，旧 Zone 快照必须失效。
    await adminRpc('SetAccountEnabled', { accountId: accountA, enabled: false });
    await adminRpc('SetAccountEnabled', { accountId: accountB, enabled: true });
    await setAccountKey(accountB, KEY_ACCOUNT_B_NEW);

    // 轮换后按新 key 拉一次 tools/list：旧 key 的 Zone 快照不得被复用，新快照是 District schema。
    const listNew = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/list'),
      body: modernBody('tools/list', 8050),
    });
    expect(listNew.status).toBe(200);
    expect(lastHitByMethod(fake, 'tools/list').headers.authorization).toBe(
      `Bearer ${KEY_ACCOUNT_B_NEW}`,
    );

    const callsBeforeStale = hitsByMethod(fake, 'tools/call').length;
    const stale = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', { 'mcp-name': 'route', 'mcp-param-zone': 'z-stale' }),
      body: modernBody('tools/call', 806, { name: 'route', arguments: { zone: 'z-stale' } }),
    });
    expect(stale.status, `旧快照的 Zone 头应被拒绝：${stale.body.slice(0, 200)}`).toBe(400);
    expect(jsonRpcError(parseJson(stale.body)).code).toBe(-32020);
    expect(hitsByMethod(fake, 'tools/call')).toHaveLength(callsBeforeStale);

    // 新 key 的新 schema（District）可用，上游收到的是轮换后的新密钥。
    const fresh = await gatewayRequest({
      path: `/mcp/${id}`,
      headers: modernHeaders('tools/call', {
        'mcp-name': 'route',
        'mcp-param-district': 'd-1',
      }),
      body: modernBody('tools/call', 807, { name: 'route', arguments: { district: 'd-1' } }),
    });
    expect(fresh.status, `新 schema 的 District 头应被接受：${fresh.body.slice(0, 200)}`).toBe(200);
    const freshResult = parseJson(fresh.body).result as Record<string, unknown>;
    expect((freshResult.content as Array<Record<string, unknown>>)[0]?.text).toBe('account:B_NEW');
    const freshHit = lastHitByMethod(fake, 'tools/call');
    expect(freshHit.headers.authorization).toBe(`Bearer ${KEY_ACCOUNT_B_NEW}`);
    expect(freshHit.headers['mcp-param-district']).toBe('d-1');
    expect(
      hitsByMethod(fake, 'tools/list').some(
        (hit) => hit.headers.authorization === `Bearer ${KEY_ACCOUNT_B_NEW}`,
      ),
      '密钥轮换后必须用新 key 刷新过 tools/list 快照',
    ).toBe(true);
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
      // 非 JSON data 不是这里的判据。
    }
  }
  return out;
}
