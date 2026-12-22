// tests/panel-web-tools.ts — 阶段 5A 内置 Web 工具 e2e 的共用零件（不是测试文件，文件名不带 .e2e）。
//
// 真实网关前门用 node:http 直打（精确控制 Accept/Content-Type/MCP-Protocol-Version）；
// 假上游一律是测试进程内监听的 http server，不访问外网。
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { adminRpc } from './panel.ts';
import { BASE, adminToken, dataDir } from './paths.ts';

export const ADMIN_SERVICE = '/agentfacade.admin.v1.AdminService';
/** Connect 错误响应头上携带的机器码（与 panel.ts 的 ADMIN_ERROR_HEADER 同一个头）。 */
export const ADMIN_ERROR_HEADER = 'buddy-error';
export const WEB_TOOLS_PLUGIN_ID = 'web-tools';
export const DEFAULT_WEB_SERVER_ID = 'web';
export const LEGACY_MCP_VERSION = '2025-06-18';
export const MCP_ACCEPT = 'application/json, text/event-stream';

export const KEY_SEARCH_PROVIDERS = 'WEB_TOOLS_SEARCH_PROVIDERS';
export const KEY_FETCH_PROVIDERS = 'WEB_TOOLS_FETCH_PROVIDERS';
export const KEY_SEARXNG_URL = 'WEB_TOOLS_SEARXNG_URL';
export const KEY_WEB_FETCH_ENABLED = 'MCP_WEB_FETCH_ENABLED';
export const KEY_ALLOW_PRIVATE_HOSTS = 'WEB_TOOLS_ALLOW_PRIVATE_HOSTS';
export const KEY_TAVILY_API_KEY = 'WEB_TOOLS_TAVILY_API_KEY';
export const KEY_DUCKDUCKGO_API_KEY = 'WEB_TOOLS_DUCKDUCKGO_API_KEY';
export const KEY_BRAVE_API_KEY = 'WEB_TOOLS_BRAVE_API_KEY';

/** 阶段 5A 承诺登记在 ListConfig 里的配置项（密钥项是写只读槽）。 */
export const WEB_TOOLS_CONFIG_KEYS = [
  KEY_SEARCH_PROVIDERS,
  KEY_FETCH_PROVIDERS,
  KEY_SEARXNG_URL,
  KEY_WEB_FETCH_ENABLED,
  KEY_ALLOW_PRIVATE_HOSTS,
  KEY_TAVILY_API_KEY,
  KEY_DUCKDUCKGO_API_KEY,
  KEY_BRAVE_API_KEY,
] as const;

// ── 网关前门（真实 HTTP） ───────────────────────────────────────────────────

export interface GatewayRequestOptions {
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface GatewayReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function normalizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

export function gatewayRequest(options: GatewayRequestOptions): Promise<GatewayReply> {
  return new Promise((resolve, reject) => {
    const target = new URL(BASE);
    const headers = { ...options.headers };
    if (options.body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(options.body));
    }
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: options.path,
        method: options.method ?? 'POST',
        headers,
        timeout: options.timeoutMs ?? 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: normalizeHeaders(res.headers),
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    req.on('timeout', () => req.destroy(new Error(`请求超时：${options.path}`)));
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

// ── admin RPC（保留状态码/响应头） ──────────────────────────────────────────

export interface RawAdminReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export async function adminRawFetch(
  method: string,
  body: Record<string, unknown>
): Promise<RawAdminReply> {
  const res = await fetch(`${BASE}${ADMIN_SERVICE}/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${adminToken()}`,
    },
    body: JSON.stringify(body),
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: res.status, headers, body: await res.text() };
}

// ── JSON-RPC / 旧版 MCP 会话 ────────────────────────────────────────────────

export interface JsonRpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface JsonRpcPayload {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: JsonRpcErrorShape;
  [key: string]: unknown;
}

/** 解析普通 JSON 响应或 SSE（取所有 data: 行的 JSON）。 */
export function parseRpcPayloads(reply: GatewayReply): JsonRpcPayload[] {
  const contentType = reply.headers['content-type'] ?? '';
  if (contentType.includes('text/event-stream')) {
    const out: JsonRpcPayload[] = [];
    for (const line of reply.body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice('data:'.length).trim();
      if (!data || data === '[DONE]') continue;
      try {
        out.push(JSON.parse(data) as JsonRpcPayload);
      } catch {
        // SSE 里非 JSON 的注释/心跳行跳过
      }
    }
    return out;
  }
  const trimmed = reply.body.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      `响应不是 JSON：HTTP ${reply.status} ${trimmed.slice(0, 200)}`
    );
  }
  return Array.isArray(parsed)
    ? (parsed as JsonRpcPayload[])
    : [parsed as JsonRpcPayload];
}

export function rpcPayloadFor(reply: GatewayReply, id: number): JsonRpcPayload {
  const payloads = parseRpcPayloads(reply);
  const found =
    payloads.find((payload) => payload.id === id) ??
    payloads.find(
      (payload) => payload.result !== undefined || payload.error !== undefined
    ) ??
    payloads[payloads.length - 1];
  if (!found) {
    throw new Error(
      `响应里没有 JSON-RPC 消息：HTTP ${reply.status} ${reply.body.slice(0, 200)}`
    );
  }
  return found;
}

export function errorOfPayload(payload: JsonRpcPayload): JsonRpcErrorShape {
  if (!payload.error || typeof payload.error !== 'object') {
    throw new Error(
      `响应里没有 JSON-RPC error：${JSON.stringify(payload).slice(0, 200)}`
    );
  }
  return payload.error;
}

export interface LegacyMcpSession {
  serverId: string;
  sessionId: string;
  headers: Record<string, string>;
  nextId: number;
}

export interface McpInitResult {
  session: LegacyMcpSession;
  reply: GatewayReply;
  payload: JsonRpcPayload;
}

/**
 * 旧版 initialize 握手（阶段 4 既有入口协议）：成功响应带网关自己的 Mcp-Session-Id，
 * 后续请求带该 session 与旧版 MCP-Protocol-Version。
 */
export async function openLegacyMcpSession(
  serverId: string,
  extraHeaders: Record<string, string> = {}
): Promise<McpInitResult> {
  const baseHeaders = {
    'content-type': 'application/json',
    accept: MCP_ACCEPT,
    ...extraHeaders,
  };
  const reply = await gatewayRequest({
    path: `/mcp/${serverId}`,
    headers: baseHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LEGACY_MCP_VERSION,
        capabilities: {},
        clientInfo: { name: 'e2e-web-tools', version: '1.0.0' },
      },
    }),
  });
  if (reply.status !== 200) {
    throw new Error(
      `initialize /mcp/${serverId} 返回 HTTP ${reply.status}：${reply.body.slice(0, 300)}`
    );
  }
  const payload = rpcPayloadFor(reply, 1);
  if (payload.error) {
    throw new Error(
      `initialize /mcp/${serverId} 返回 JSON-RPC 错误：${JSON.stringify(payload.error).slice(0, 300)}`
    );
  }
  if (!payload.result || typeof payload.result !== 'object') {
    throw new Error(
      `initialize /mcp/${serverId} 没有 result：${JSON.stringify(payload).slice(0, 300)}`
    );
  }
  const sessionId = reply.headers['mcp-session-id'] ?? '';
  const headers: Record<string, string> = {
    ...baseHeaders,
    'mcp-protocol-version': LEGACY_MCP_VERSION,
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };
  return {
    session: { serverId, sessionId, headers, nextId: 2 },
    reply,
    payload,
  };
}

export async function mcpRpc(
  session: LegacyMcpSession,
  method: string,
  params: Record<string, unknown>
): Promise<{ reply: GatewayReply; payload: JsonRpcPayload; id: number }> {
  const id = session.nextId++;
  const reply = await gatewayRequest({
    path: `/mcp/${session.serverId}`,
    headers: session.headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  if (reply.status !== 200) {
    throw new Error(
      `${method} /mcp/${session.serverId} 返回 HTTP ${reply.status}：${reply.body.slice(0, 300)}`
    );
  }
  return { reply, payload: rpcPayloadFor(reply, id), id };
}

export interface ToolListEntry {
  name?: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export async function listTools(
  session: LegacyMcpSession
): Promise<ToolListEntry[]> {
  const { payload } = await mcpRpc(session, 'tools/list', {});
  if (payload.error) {
    throw new Error(
      `tools/list 返回 JSON-RPC 错误：${JSON.stringify(payload.error).slice(0, 300)}`
    );
  }
  const result = payload.result as { tools?: unknown } | undefined;
  if (!Array.isArray(result?.tools)) {
    throw new Error(
      `tools/list 结果没有 tools 数组：${JSON.stringify(payload).slice(0, 300)}`
    );
  }
  return result.tools as ToolListEntry[];
}

export async function listToolNames(
  session: LegacyMcpSession
): Promise<string[]> {
  return (await listTools(session))
    .map((tool) => String(tool.name ?? ''))
    .filter((name) => name.length > 0);
}

export interface ToolCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export async function callTool(
  session: LegacyMcpSession,
  name: string,
  args: Record<string, unknown>
): Promise<ToolCallResult> {
  const { payload } = await mcpRpc(session, 'tools/call', {
    name,
    arguments: args,
  });
  if (payload.error) {
    throw new Error(
      `tools/call ${name} 返回 JSON-RPC 错误（按契约工具失败应是 isError 结果）：${JSON.stringify(payload.error).slice(0, 300)}`
    );
  }
  if (!payload.result || typeof payload.result !== 'object') {
    throw new Error(
      `tools/call ${name} 没有 result：${JSON.stringify(payload).slice(0, 300)}`
    );
  }
  return payload.result as ToolCallResult;
}

/** 工具结果里的文本块拼起来（失败原因与搜索摘要都在这里）。 */
export function resultText(result: ToolCallResult): string {
  if (!Array.isArray(result.content)) return '';
  const parts: string[] = [];
  for (const block of result.content) {
    if (!block || typeof block !== 'object') continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text === 'string') parts.push(text);
  }
  return parts.join('\n');
}

export function structuredContentOf(
  result: ToolCallResult
): Record<string, unknown> | undefined {
  const value = result.structuredContent;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export interface SearchResultEntry {
  title?: string;
  url?: string;
  snippet?: string;
  content?: string;
  error?: string;
  [key: string]: unknown;
}

/** 从 web_search 的 structuredContent 里取第一条 query 的结果列表。 */
/** 从 web_search 的 structuredContent 里取第一条 query 的结果（阶段 5 起含 answer/providers/error）。 */
export function firstQueryResults(result: ToolCallResult): {
  query?: string;
  answer?: string;
  providers?: string[];
  error?: string;
  results?: SearchResultEntry[];
} {
  const structured = structuredContentOf(result);
  if (!structured) {
    throw new Error(
      `web_search 结果缺少 structuredContent：${JSON.stringify(result).slice(0, 300)}`
    );
  }
  const queries = structured.queries;
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new Error(
      `structuredContent.queries 不是非空数组：${JSON.stringify(structured).slice(0, 300)}`
    );
  }
  const first = queries[0] as {
    query?: string;
    answer?: string;
    providers?: unknown;
    error?: string;
    results?: unknown;
  };
  return {
    query: first.query,
    answer: first.answer,
    providers: Array.isArray(first.providers)
      ? (first.providers as string[])
      : undefined,
    error: first.error,
    results: Array.isArray(first.results)
      ? (first.results as SearchResultEntry[])
      : undefined,
  };
}

// ── 假 SearXNG / 假抓取目标 ──────────────────────────────────────────────────

export interface FakeSearxngResult {
  title: string;
  url: string;
  content: string;
}

export interface FakeSearxngHit {
  method: string;
  path: string;
  query: Record<string, string>;
  body: string;
}

export interface FakeSearxngHandle {
  /** 配到 WEB_TOOLS_SEARXNG_URL 的地址（带 /search）。 */
  url: string;
  hits: FakeSearxngHit[];
  setMode: (mode: 'ok' | 'fail') => void;
  close: () => Promise<void>;
}

export async function startFakeSearxng(
  results: FakeSearxngResult[]
): Promise<FakeSearxngHandle> {
  let mode: 'ok' | 'fail' = 'ok';
  const hits: FakeSearxngHit[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      url.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        query,
        body,
      });
      if (mode === 'fail') {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('e2e fake searxng failure');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ results }));
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('假 SearXNG 没拿到端口');
  }
  return {
    url: `http://127.0.0.1:${address.port}/search`,
    hits,
    setMode: (next) => {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export interface FakeFetchTargetHandle {
  /** 假目标根地址（http://127.0.0.1:<port>）。 */
  origin: string;
  hits: Array<{ method: string; path: string }>;
  close: () => Promise<void>;
}

export async function startFakeFetchTarget(
  bodyText = 'e2e fake fetch target body'
): Promise<FakeFetchTargetHandle> {
  const hits: Array<{ method: string; path: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      hits.push({ method: req.method ?? '', path: req.url ?? '/' });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(bodyText);
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('假抓取目标没拿到端口');
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    hits,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

// ── 配置 / 插件 / MCP 服务器视图 ─────────────────────────────────────────────

export interface ConfigItemWire {
  key?: string;
  label?: string;
  value?: string;
  source?: string;
  fallback?: string;
  group?: string;
  description?: string;
  secret?: boolean;
  hasValue?: boolean;
  overrideValue?: string;
  pluginId?: string;
  kind?: unknown;
  [key: string]: unknown;
}

export async function listConfigItems(): Promise<ConfigItemWire[]> {
  const payload = await adminRpc<{ items?: ConfigItemWire[] }>('ListConfig');
  if (!Array.isArray(payload.items)) {
    throw new Error(
      `ListConfig 没有 items 数组：${JSON.stringify(payload).slice(0, 200)}`
    );
  }
  return payload.items;
}

export async function configItemByKey(
  key: string
): Promise<ConfigItemWire | undefined> {
  return (await listConfigItems()).find((item) => item.key === key);
}

export interface ConfigWriteResult {
  ok?: boolean;
  message?: string;
}

export async function setConfigValue(
  key: string,
  value: string
): Promise<ConfigWriteResult> {
  const result = await adminRpc<ConfigWriteResult>('SetConfig', {
    key,
    value,
    clear: false,
  });
  if (result.ok !== true) {
    throw new Error(
      `SetConfig(${key}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

export async function clearConfigKey(key: string): Promise<void> {
  const result = await adminRpc<ConfigWriteResult>('SetConfig', {
    key,
    value: '',
    clear: true,
  });
  if (result.ok !== true) {
    throw new Error(
      `SetConfig(${key}, clear) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
}

/** 收尾用：把阶段 5A 的配置项全部清回默认；本来就没设置的不算错。 */
export async function clearWebToolsConfigQuietly(): Promise<void> {
  for (const key of WEB_TOOLS_CONFIG_KEYS) {
    await clearConfigKey(key).catch(() => {});
  }
}

/** 恢复快照到 ListConfig 里的来源态（测试改全局开关前后用）。 */
export async function restoreConfigItem(
  key: string,
  before: ConfigItemWire | undefined
): Promise<void> {
  if (before && before.source === 'database' && before.value !== undefined) {
    await setConfigValue(key, before.value).catch(() => {});
    return;
  }
  await clearConfigKey(key).catch(() => {});
}

export interface PluginWire {
  id?: string;
  label?: string;
  state?: string;
  capabilities?: string[];
  builtin?: boolean;
  platforms?: Array<{ platformId?: string; label?: string }>;
  [key: string]: unknown;
}

export async function listPluginRows(): Promise<PluginWire[]> {
  const payload = await adminRpc<{ plugins?: PluginWire[] }>('ListPlugins');
  if (!Array.isArray(payload.plugins)) {
    throw new Error(
      `ListPlugins 没有 plugins 数组：${JSON.stringify(payload).slice(0, 200)}`
    );
  }
  return payload.plugins;
}

export async function pluginRowById(
  pluginId: string
): Promise<PluginWire | undefined> {
  return (await listPluginRows()).find((plugin) => plugin.id === pluginId);
}

export interface SetPluginStateWire {
  ok?: boolean;
  message?: string;
  plugin?: PluginWire;
}

export async function setPluginStateWire(
  pluginId: string,
  state: 'PLUGIN_STATE_ACTIVE' | 'PLUGIN_STATE_OFF'
): Promise<SetPluginStateWire> {
  return adminRpc<SetPluginStateWire>('SetPluginState', { pluginId, state });
}

export interface McpServerWire {
  id?: string;
  label?: string;
  url?: string;
  authMode?: string;
  headers?: Array<{ name?: string; value?: string }>;
  pluginIds?: string[];
  enabled?: boolean;
  builtin?: boolean;
  endpoint?: string;
  timeoutMs?: number | string;
  maxResponseBytes?: number | string;
  [key: string]: unknown;
}

export async function listMcpServerRows(): Promise<McpServerWire[]> {
  const payload = await adminRpc<{
    servers?: McpServerWire[];
    mcpServers?: McpServerWire[];
  }>('ListMcpServers');
  const rows = payload.servers ?? payload.mcpServers;
  if (!Array.isArray(rows)) {
    throw new Error(
      `ListMcpServers 没有服务器列表数组：${JSON.stringify(payload).slice(0, 200)}`
    );
  }
  return rows;
}

export function requireBuiltinServer(
  rows: McpServerWire[]
): McpServerWire {
  const row = rows.find((entry) => entry.builtin === true);
  if (!row) {
    throw new Error(
      `ListMcpServers 里找不到 builtin:true 的内置 Web 工具行：${JSON.stringify(rows).slice(0, 400)}`
    );
  }
  return row;
}

export async function getGatewayAPIKey(): Promise<string> {
  const answer = await adminRpc<{ apiKey?: string }>('GetGatewayAPIKey');
  return answer.apiKey ?? '';
}

export async function setGatewayAPIKey(apiKey: string): Promise<void> {
  const result = await adminRpc<{ ok?: boolean }>('SetGatewayAPIKey', {
    apiKey,
  });
  if (result.ok !== true) {
    throw new Error(`SetGatewayAPIKey 没有返回 ok：${JSON.stringify(result).slice(0, 200)}`);
  }
}

/** 网关 stdout 日志（`.e2e/logs/app.log`）与数据目录 auth.log，用于断言不泄漏密钥。 */
export function serverLogText(): string {
  const parts: string[] = [];
  const files = [
    new URL('../.e2e/logs/app.log', import.meta.url),
    `${dataDir()}/auth.log`,
  ];
  for (const file of files) {
    try {
      parts.push(readFileSync(file, 'utf8'));
    } catch {
      // 没有这个文件就跳过：它不是每个用例都写。
    }
  }
  return parts.join('\n');
}
