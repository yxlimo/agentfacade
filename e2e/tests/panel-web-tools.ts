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

/** 退役的旧配置键：仅用于「ListConfig 不再投影、SetConfig 拒绝」的负断言，禁止再用它写状态。 */
export const LEGACY_SEARCH_PROVIDERS_KEY = 'WEB_TOOLS_SEARCH_PROVIDERS';
/** fresh 播种时默认启用且参与聚合的六个零配置源（顺序即播种 order 1..6）。 */
export const DEFAULT_ENABLED_SEARCH_PROVIDER_IDS = [
  'exa',
  'parallel-mcp',
  'keenable',
  'anysearch',
  'degoog',
  'duckduckgo',
] as const;
export const KEY_FETCH_PROVIDERS = 'WEB_TOOLS_FETCH_PROVIDERS';
export const KEY_SEARXNG_URL = 'WEB_TOOLS_SEARXNG_URL';
export const KEY_TAVILY_API_KEY = 'WEB_TOOLS_TAVILY_API_KEY';
export const KEY_DUCKDUCKGO_API_KEY = 'WEB_TOOLS_DUCKDUCKGO_API_KEY';
export const KEY_DUCKDUCKGO_BASE_URL = 'WEB_TOOLS_DUCKDUCKGO_BASE_URL';
export const KEY_BRAVE_API_KEY = 'WEB_TOOLS_BRAVE_API_KEY';

/** 阶段 5A 承诺登记在 ListConfig 里的配置项（密钥项是写只读槽）。 */
export const WEB_TOOLS_CONFIG_KEYS = [
  KEY_FETCH_PROVIDERS,
  KEY_SEARXNG_URL,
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
// ── 独立 web 能力（POST /v1/web/search 与 /v1/web/fetch）─────────────────────
//
// 内置 web MCP server 已删除：/mcp/web 不再是网关入口，未注册 id=web 的真实
// 服务器时走普通「unknown mcp server」404。web_search / web_fetch 是独立网关
// 能力：聊天注册表原生登记（见 agentchat registry），HTTP 面是
// POST /v1/web/search 与 POST /v1/web/fetch（网关 API KEY 门控）。
//
// 阶段 1–5 的用例原本经 /mcp/web 的旧版 MCP 会话调用这两个工具；新契约下它们
// 改走 openLegacyMcpSession('web') 的测试内适配：session 仍是同一个对象，但
// tools/list 的可用性按服务端当前配置判定（与聊天注册表的 SearchAvailable /
// FetchAvailable 同源规则），tools/call 真打 POST /v1/web/* 并把结构化正文 /
// 502 错误信封翻译回工具结果形状。适配层不伪造结果：上游收到的请求、响应正文
// 与错误文本全部来自真实网关端点。

export const WEB_SERVER_ID = 'web';

/** 适配 session 是测试内对象，给它一个非空的合成 session id（旧 MCP 会话语义）。 */
let webShimSessionCounter = 0;

const WEB_SEARCH_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Search query' },
    queries: { type: 'array', items: { type: 'string' }, description: 'Multiple search queries' },
    numResults: { type: 'integer', description: 'Number of results' },
    includeContent: { type: 'boolean', description: 'Include page content' },
    recencyFilter: { type: 'string', description: 'day, week, month or year' },
    domainFilter: { type: 'array', items: { type: 'string' }, description: 'Domain allow or deny list' },
    category: { type: 'string', description: 'Search category' },
    objective: { type: 'string', description: 'Search objective' },
    model: { type: 'string', description: 'Provider model hint' },
  },
} as const;

const WEB_FETCH_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'URL to fetch' },
    urls: { type: 'array', items: { type: 'string' }, description: 'Multiple URLs to fetch' },
    numResults: { type: 'integer', description: 'Maximum number of results' },
    includeContent: { type: 'boolean', description: 'Include page content' },
    objective: { type: 'string', description: 'Fetch objective' },
    model: { type: 'string', description: 'Provider model hint' },
  },
} as const;


function configValueOf(items: ConfigItemWire[], key: string): string {
  return items.find((item) => item.key === key)?.value ?? '';
}

function configHasValueOf(items: ConfigItemWire[], key: string): boolean {
  const item = items.find((entry) => entry.key === key);
  return item?.hasValue === true || (item?.value ?? '') !== '';
}

function parseProviderList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

export interface WebProviderRowWire {
  label?: string;
  order?: number;
  id?: string;
  enabled?: boolean;
  aggregate?: boolean;
  [key: string]: unknown;
}

export async function listWebProviderRows(): Promise<WebProviderRowWire[]> {
  const payload = await adminRpc<{ providers?: WebProviderRowWire[] }>(
    'ListWebToolProviders'
  );
  if (!Array.isArray(payload.providers)) return [];
  return payload.providers.map((raw) => ({
    ...raw,
    enabled: raw.enabled === true,
    aggregate: raw.aggregate === true,
    // proto3 省略 0 值：禁用行不带 order，归一化成 0 与另一份 helper 同口径。
    order: raw.order ?? 0,
  }));
}

export interface WebToolProviderTemplateWire {
  label?: string;
  id?: string;
  capabilities?: string[];
  [key: string]: unknown;
}

/**
 * 模板目录（全部活动模板：内置 + 活动插件 provider）。
 * 模板只是可添加的目录，不是表行：ListWebToolProviders 只返回已添加行，
 * 未添加模板只在这里出现（前端「添加搜索源」弹窗的选项源头）。
 */
export async function listWebToolProviderTemplates(): Promise<WebToolProviderTemplateWire[]> {
  const payload = await adminRpc<{ templates?: WebToolProviderTemplateWire[] }>(
    'ListWebToolProviderTemplates'
  );
  if (!Array.isArray(payload.templates)) return [];
  return payload.templates.map((raw) => ({
    ...raw,
    id: raw.id ?? '',
    label: raw.label ?? '',
    capabilities: raw.capabilities ?? [],
  }));
}

export interface WebToolProviderRpcResult {
  ok?: boolean;
  message?: string;
  [key: string]: unknown;
}

/** 状态写入唯一入口（admin RPC，与面板开关等价）；ok!==true 即抛错。patch 只带给了的字段。 */
export async function rpcSetWebToolProviderState(
  id: string,
  patch: { enabled?: boolean; aggregate?: boolean }
): Promise<WebToolProviderRpcResult> {
  const body: Record<string, unknown> = { id };
  if (patch.enabled !== undefined) body.enabled = patch.enabled;
  if (patch.aggregate !== undefined) body.aggregate = patch.aggregate;
  const result = await adminRpc<WebToolProviderRpcResult>('SetWebToolProviderState', body);
  if (result.ok !== true) {
    throw new Error(
      `SetWebToolProviderState(${id}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

export async function rpcSetWebToolProviderOrder(ids: string[]): Promise<WebToolProviderRpcResult> {
  const result = await adminRpc<WebToolProviderRpcResult>('SetWebToolProviderOrder', { ids });
  if (result.ok !== true) {
    throw new Error(
      `SetWebToolProviderOrder(${ids.join(',')}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

/** 从模板目录添加一行：enabled=true、aggregate=true、排末尾。已添加/未知 id 由服务端报错。 */
export async function rpcAddWebToolProvider(id: string): Promise<WebToolProviderRpcResult> {
  const result = await adminRpc<WebToolProviderRpcResult>('AddWebToolProvider', { id });
  if (result.ok !== true) {
    throw new Error(
      `AddWebToolProvider(${id}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

/** 删除已添加行并重排剩余 enabled；未添加 id 由服务端报错，模板不会被复活。 */
export async function rpcRemoveWebToolProvider(id: string): Promise<WebToolProviderRpcResult> {
  const result = await adminRpc<WebToolProviderRpcResult>('RemoveWebToolProvider', { id });
  if (result.ok !== true) {
    throw new Error(
      `RemoveWebToolProvider(${id}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

/** 幂等地把一个模板变成已添加行（已添加则不动其启停/聚合/顺序状态）。 */
export async function ensureWebToolProviderAdded(id: string): Promise<void> {
  const rows = await listWebProviderRows();
  if (rows.some((row) => String(row.id ?? '') === id)) return;
  await rpcAddWebToolProvider(id);
}

/**
 * 把启用集合收敛到恰好 ids（按序），其余源全部禁用；每个启用源的已存聚合旗标先置 true，
 * 保证「启用即参与聚合」的规范基线（停用会清聚合旗标，分两次写才能把已存旗标置回）。
 * 状态全走 admin RPC 落 web_tool_provider 表，刷新/重启后仍以服务端为准。
 */
/**
 * 把启用集合收敛到恰好 ids（按序）。
 * 新模型下先经 AddWebToolProvider 把未添加的目标变成行（Add 落 enabled+aggregate+末尾），
 * 其余已添加行停用但仍留在列表里（停用会清聚合旗标，分两次写把已存旗标置回 true，
 * 与「下次不带聚合字段重新启用即参与聚合」的旧基线口径一致；List 对停用行恒报 aggregate=false）。
 * 未知/已停用插件的 id 在 Add 时由服务端报错，属预期红点。
 */
export async function setEnabledWebToolProviders(ids: readonly string[]): Promise<void> {
  const wanted = [...new Set(ids.map((id) => id.trim().toLowerCase()).filter(Boolean))];
  const want = new Set(wanted);
  let rows = await listWebProviderRows();
  const added = new Set(rows.map((row) => String(row.id ?? '')));
  for (const id of wanted) {
    if (!added.has(id)) await rpcAddWebToolProvider(id);
  }
  rows = await listWebProviderRows();
  for (const row of rows) {
    const id = String(row.id ?? '');
    if (!id) continue;
    if (want.has(id)) {
      if (row.aggregate !== true) {
        await rpcSetWebToolProviderState(id, { aggregate: true });
      }
      if (row.enabled !== true) {
        await rpcSetWebToolProviderState(id, { enabled: true });
      }
    } else {
      if (row.enabled === true) {
        await rpcSetWebToolProviderState(id, { enabled: false });
      }
      await rpcSetWebToolProviderState(id, { aggregate: true });
    }
  }
  if (wanted.length > 0) {
    await rpcSetWebToolProviderOrder([...wanted]);
  }
}

/** 全禁用：已添加行全部停用（行仍留在列表里），不因任何默认回落复活。 */
export async function disableAllWebToolProviders(): Promise<void> {
  await setEnabledWebToolProviders([]);
}

/**
 * 回到 fresh 默认：恰好默认六个已添加行，enabled+aggregate、order 1..6。
 * 多出来的已添加行（测试的假源/插件行）经 RemoveWebToolProvider 删除回模板，
 * 缺失的默认行经 Add 补回——不留测试残留行给后续 fresh 断言。
 */
export async function resetWebToolProvidersToDefaults(): Promise<void> {
  const defaults: string[] = [...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS];
  const keep = new Set(defaults);
  let rows = await listWebProviderRows();
  for (const row of rows) {
    const id = String(row.id ?? '');
    if (id && !keep.has(id)) await rpcRemoveWebToolProvider(id);
  }
  rows = await listWebProviderRows();
  const added = new Set(rows.map((row) => String(row.id ?? '')));
  for (const id of defaults) {
    if (!added.has(id)) await rpcAddWebToolProvider(id);
  }
  rows = await listWebProviderRows();
  const byId = new Map(rows.map((row) => [String(row.id ?? ''), row]));
  for (const id of defaults) {
    const row = byId.get(id);
    if (!row) throw new Error(`resetWebToolProvidersToDefaults：补加后仍缺默认源 ${id}`);
    if (row.aggregate !== true) {
      await rpcSetWebToolProviderState(id, { aggregate: true });
    }
    if (row.enabled !== true) {
      await rpcSetWebToolProviderState(id, { enabled: true });
    }
  }
  await rpcSetWebToolProviderOrder(defaults);
}

/** 需要在配置里有密钥才可用的内置搜索 provider（与 Go descriptor 的必选 apiKey 一致；
 * exa 与四个新增源是可选密钥：无 key 也可用，不在此列）。 */
const SEARCH_KEY_PROVIDER_IDS = new Set([
  'openai', 'brave', 'parallel', 'tinyfish', 'searchinfinity', 'querit',
  'tavily', 'firecrawl', 'jina', 'kagi', 'perplexity', 'gemini', 'bocha',
  'xai', 'mistral', 'serper', 'serpapi', 'searchapi',
]);

/** provider 配置键口径与 Go 一致：id 先把 `-` 换成 `_` 再大写（parallel-mcp → PARALLEL_MCP）。 */
export function providerConfigKey(id: string, kind: 'baseUrl' | 'apiKey'): string {
  const stem = `WEB_TOOLS_${id.toUpperCase().replaceAll('-', '_')}`;
  return kind === 'baseUrl' ? `${stem}_BASE_URL` : `${stem}_API_KEY`;
}

// provider base URL 无任何私网/回环校验：配了地址即视为可用，本地假上游直接可用（web_fetch 的 SSRF 拦截不在此列）。
function searchProviderUsable(id: string, items: ConfigItemWire[]): boolean {
  if (id === 'searxng') {
    const url = configValueOf(items, KEY_SEARXNG_URL);
    return url.trim() !== '';
  }
  if (id === 'ollama') {
    const url = configValueOf(items, 'WEB_TOOLS_OLLAMA_URL') || 'http://localhost:11434';
    return url.trim() !== '';
  }
  // 零配置源：duckduckgo 与四个新增源、以及走 MCP 的 exa，无密钥也可用。
  if (id === 'duckduckgo' || id === 'exa' || id === 'parallel-mcp' || id === 'keenable' || id === 'anysearch' || id === 'degoog') {
    return true;
  }
  if (SEARCH_KEY_PROVIDER_IDS.has(id)) {
    return configHasValueOf(items, providerConfigKey(id, 'apiKey'));
  }
  // 插件 provider：出现在 ListWebToolProviders 里即代表插件已激活并声明了自己，
  // 可用性由插件定义，这里只认 caller 已过滤的 enabled+aggregate。
  return true;
}

async function webSearchAvailable(items: ConfigItemWire[]): Promise<boolean> {
  // 状态只在 web_tool_provider 表里（ListWebToolProviders），不再有启用列表配置键可读。
  const rows = await listWebProviderRows();
  return rows.some((row) => {
    const id = String(row.id ?? '');
    if (!id || row.enabled !== true || row.aggregate !== true) return false;
    return searchProviderUsable(id, items);
  });
}

function webFetchAvailable(items: ConfigItemWire[]): boolean {
  const ids = parseProviderList(configValueOf(items, KEY_FETCH_PROVIDERS));
  const list = ids.length > 0 ? ids : ['http'];
  const keyProviders = new Set(['firecrawl', 'tinyfish', 'querit', 'kagi', 'parallel']);
  return list.some((id) => {
    if (id === 'http' || id === 'jina') return true;
    if (id === 'ollama') {
      const url = configValueOf(items, 'WEB_TOOLS_OLLAMA_URL') || 'http://localhost:11434';
      return url.trim() !== '';
    }
    if (keyProviders.has(id)) {
      return configHasValueOf(items, `WEB_TOOLS_${id.toUpperCase()}_API_KEY`);
    }
    return false;
  });
}

/**
 * 按服务端当前配置判定独立 web 工具的可用性（对齐聊天注册表口径）：
 * web_search 需要至少一个启用、参与聚合且可用的搜索源；web_fetch 默认
 * provider=http 恒可用，且不受已废弃的 MCP_WEB_FETCH_ENABLED 门控。
 */
export async function webToolsAvailable(): Promise<string[]> {
  const items = await listConfigItems();
  const names: string[] = [];
  if (await webSearchAvailable(items)) names.push('web_search');
  if (webFetchAvailable(items)) names.push('web_fetch');
  return names;
}

function webResultText(name: string, structured: Record<string, unknown>): string {
  if (name === 'web_search') {
    const queries = structured.queries;
    if (!Array.isArray(queries)) return JSON.stringify(structured);
    const sections = queries.map((raw) => {
      const query = (raw ?? {}) as Record<string, unknown>;
      const parts: string[] = [`## Query: ${String(query.query ?? '')}`];
      if (typeof query.answer === 'string' && query.answer) parts.push(query.answer);
      const results = Array.isArray(query.results) ? query.results : [];
      for (const entry of results) {
        const hit = (entry ?? {}) as Record<string, unknown>;
        const snippet = hit.snippet ?? hit.content ?? '';
        parts.push(
          `${String(hit.title ?? '')} ${String(hit.url ?? '')} ${String(snippet)}`.trim()
        );
      }
      if (typeof query.error === 'string' && query.error) parts.push(`Error: ${query.error}`);
      return parts.join('\n');
    });
    return sections.join('\n\n');
  }
  const urls = structured.urls;
  if (!Array.isArray(urls)) return JSON.stringify(structured);
  return urls
    .map((raw) => {
      const entry = (raw ?? {}) as Record<string, unknown>;
      if (typeof entry.error === 'string' && entry.error) {
        return `## ${String(entry.url ?? '')}\n\nError: ${entry.error}`;
      }
      return `## ${String(entry.url ?? '')}\n\n${String(entry.content ?? '')}`;
    })
    .join('\n\n---\n\n');
}

/** 真打独立 web 端点并翻译成工具结果形状（200→结构化正文，502/400→isError）。 */
async function callWebToolDirect(
  name: string,
  args: Record<string, unknown>,
  sessionHeaders: Record<string, string>
): Promise<ToolCallResult> {
  const path =
    name === 'web_search'
      ? '/v1/web/search'
      : name === 'web_fetch'
        ? '/v1/web/fetch'
        : null;
  if (!path) throw new Error(`独立 web 端点没有工具 ${name}`);
  const authHeaders: Record<string, string> = {};
  for (const key of ['authorization', 'x-api-key']) {
    const value = sessionHeaders[key] ?? sessionHeaders[key.toLowerCase()];
    if (value) authHeaders[key] = value;
  }
  const reply = await gatewayRequest({
    path,
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify(args),
  });
  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(reply.body);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = undefined;
  }
  const errorMessage = (parsed?.error as { message?: unknown } | undefined)?.message;
  if (reply.status !== 200 || typeof errorMessage === 'string') {
    const message =
      typeof errorMessage === 'string' && errorMessage
        ? errorMessage
        : `HTTP ${reply.status}: ${reply.body.slice(0, 300)}`;
    // 结构化正文按工具结果形状合成：端点错误是顶层 error 信封，工具面把
    // 同一句话放在对应 query/url 的 error 里（与旧 MCP 工具的 structuredContent 同形）。
    const structured: Record<string, unknown> =
      name === 'web_search'
        ? {
            queries: [
              {
                query: typeof args.query === 'string' ? args.query : '',
                results: [] as unknown[],
                error: message,
              },
            ],
          }
        : {
            urls: [
              {
                url: typeof args.url === 'string' ? args.url : '',
                error: message,
              },
            ],
          };
    return { content: [{ type: 'text', text: message }], isError: true, structuredContent: structured };
  }
  const structured = parsed ?? {};
  return {
    content: [{ type: 'text', text: webResultText(name, structured) }],
    structuredContent: structured,
    isError: false,
  };
}
export async function openLegacyMcpSession(
  serverId: string,
  extraHeaders: Record<string, string> = {}
): Promise<McpInitResult> {
  if (serverId === WEB_SERVER_ID) {
    // 内置 web MCP server 已删除：'web' 会话是测试内适配对象（见上方说明），
    // 不发任何网络请求；可用性与调用都走独立 web 端点。真实的 /mcp/web
    // 缺失行为（404）由用例直接打网关断言，不在这里伪造。
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: MCP_ACCEPT,
      ...extraHeaders,
    };
    return {
      session: { serverId, sessionId: `e2e-web-shim-${++webShimSessionCounter}`, headers, nextId: 2 },
      reply: { status: 200, headers: {}, body: '' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: LEGACY_MCP_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'agentfacade-web', version: '0.0.0' },
        },
      },
    };
  }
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
  if (session.serverId === WEB_SERVER_ID) {
    const names = await webToolsAvailable();
    const out: ToolListEntry[] = [];
    if (names.includes('web_search')) {
      out.push({
        name: 'web_search',
        description: 'Search the web and return aggregated results',
        inputSchema: WEB_SEARCH_TOOL_SCHEMA,
      });
    }
    if (names.includes('web_fetch')) {
      out.push({
        name: 'web_fetch',
        description: 'Fetch one or more URLs and return page content',
        inputSchema: WEB_FETCH_TOOL_SCHEMA,
      });
    }
    return out;
  }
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
  if (session.serverId === WEB_SERVER_ID) {
    return callWebToolDirect(name, args, session.headers);
  }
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

export interface FakeDuckDuckGoHandle {
  /** 配到 WEB_TOOLS_DUCKDUCKGO_BASE_URL 的假源根地址（无路径）。 */
  url: string;
  hits: FakeSearxngHit[];
  close: () => Promise<void>;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 假 DuckDuckGo HTML 源：回服务端 HTML 解析器认的 result__a/result__snippet 形状，uddg 编码真实目标 URL。 */
export async function startFakeDuckDuckGoSource(
  results: FakeSearxngResult[]
): Promise<FakeDuckDuckGoHandle> {
  const hits: FakeSearxngHit[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    hits.push({ method: req.method ?? '', path: url.pathname, query, body: '' });
    const links = results
      .map(
        (result) =>
          `<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(result.url)}&amp;rut=e2e">${escapeHtmlText(result.title)}</a>` +
          `<a class="result__snippet">${escapeHtmlText(result.content)}</a>`
      )
      .join('');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<html><body>${links}</body></html>`);
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('假 DuckDuckGo 源没拿到端口');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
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

/** 收尾用：把阶段 5A 的配置项全部清回默认，并经 RPC 把 provider 状态回到 fresh 默认六源；
 * 本来就没设置的不算错。注意：这不是全禁用——全禁用须 disableAllWebToolProviders()，
 * 且回到默认后不要在未限制启用集合的情况下触发真实搜索调用。 */
export async function clearWebToolsConfigQuietly(): Promise<void> {
  for (const key of WEB_TOOLS_CONFIG_KEYS) {
    await clearConfigKey(key).catch(() => {});
  }
  await resetWebToolProvidersToDefaults().catch(() => {});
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
  // proto JSON 里空 repeated 字段会整个缺席：没有服务器时就是 {}，按空表读。
  const rows = payload.servers ?? payload.mcpServers ?? [];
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
