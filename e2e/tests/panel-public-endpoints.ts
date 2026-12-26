// tests/panel-public-endpoints.ts — 公开端点（GET /v1/mcp/servers 与 POST /v1/web/search、
// POST /v1/web/fetch）e2e 的共用零件（不是测试文件，文件名不带 .e2e）。
//
// 真实网关前门用 node:http 直打（精确控制头），复用 panel-web-tools.ts 的 gatewayRequest；
// 凭据过滤前置数据走真实 admin RPC（AddMcpServer / AddAccount / SetProviderKeys /
// SetAccountEnabled / UpdateMcpServer），OAuth 会话行走 seed-oauth-session.ts 种子脚本，
// 与 seed-oauth-session.ts 同一形态。假上游一律是测试进程内 http server，不访问外网。
import { execFileSync } from 'node:child_process';
import { expect } from 'e2e';
import { addAccount, adminRpc, setAccountKey } from './panel.ts';
import { dataDir } from './paths.ts';
import {
  clearConfigKey,
  configItemByKey,
  gatewayRequest,
  getGatewayAPIKey,
  listMcpServerRows,
  restoreConfigItem,
  setConfigValue,
  setGatewayAPIKey,
  type GatewayReply,
  type McpServerWire,
} from './panel-web-tools.ts';
import { clearWebSearchConfigQuietly } from './panel-web-search.ts';

export { addAccount, adminRpc, setAccountKey };

/** 编造的合成凭据：只用来证明凭据存在/缺失的过滤与门禁放行，不打任何真上游。 */
export const MCP_LIST_A_KEY = 'sk-TESTONLY-MCP-LIST-A-KEY'; // privacy:allow — 编造的样例
export const MCP_LIST_C_KEY = 'sk-TESTONLY-MCP-LIST-C-KEY'; // privacy:allow — 编造的样例
export const MCP_LIST_G_KEY = 'sk-TESTONLY-MCP-LIST-G-KEY'; // privacy:allow — 编造的样例
export const MCP_LIST_TOGGLE_KEY = 'sk-TESTONLY-MCP-LIST-TOGGLE-KEY'; // privacy:allow — 编造的样例
export const GATEWAY_KEY_FALLBACK = 'sk-TESTONLY-PUBLIC-ENDPOINTS-GATEWAY-KEY'; // privacy:allow — 编造的样例
export const WRONG_GATEWAY_KEY = 'sk-TESTONLY-WRONG-GATEWAY-KEY'; // privacy:allow — 编造的样例

export const KEY_REQUIRE_API_KEY = 'REQUIRE_API_KEY';
export const KEY_FETCH_PROVIDERS = 'WEB_TOOLS_FETCH_PROVIDERS';
export const KEY_JINA_BASE_URL = 'WEB_TOOLS_JINA_BASE_URL';
export const KEY_JINA_API_KEY = 'WEB_TOOLS_JINA_API_KEY';

export type { GatewayReply, McpServerWire };

// ── 网关前门直打 ───────────────────────────────────────────────────────────────

export interface McpListEntry {
  id?: string;
  name?: string;
  endpoint?: string;
  transport?: string;
  [key: string]: unknown;
}

export interface McpListBody {
  object?: string;
  data?: McpListEntry[];
  [key: string]: unknown;
}

/** GET /v1/mcp/servers（契约上完全公开；headers 留给门禁组合用）。 */
export async function getMcpServersList(
  headers: Record<string, string> = {},
): Promise<{ reply: GatewayReply; body: McpListBody | undefined }> {
  const reply = await gatewayRequest({
    path: '/v1/mcp/servers',
    method: 'GET',
    headers,
  });
  return { reply, body: parseJsonObject(reply) as McpListBody | undefined };
}

function parseJsonObject(reply: GatewayReply): Record<string, unknown> | undefined {
  const trimmed = reply.body.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** POST 一个 web 端点。body 给字符串就原样发（测非法/空 JSON），给对象就序列化。 */
export async function postWebEndpoint(
  path: '/v1/web/search' | '/v1/web/fetch',
  body: string | Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ reply: GatewayReply; body: Record<string, unknown> | undefined }> {
  const reply = await gatewayRequest({
    path,
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { reply, body: parseJsonObject(reply) };
}

export function bearer(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}

export function xApiKey(key: string): Record<string, string> {
  return { 'x-api-key': key };
}

// ── 标准错误信封 ───────────────────────────────────────────────────────────────

/**
 * 断言网关标准错误信封：顶层只有 error，error 里只有 type/message 且都是非空字符串。
 * 返回 error 对象给用例继续钉具体取值（401 钉死 authentication_error）。
 */
export function expectErrorEnvelope(
  body: Record<string, unknown> | undefined,
  reply: GatewayReply,
): { type: string; message: string } {
  expect(body, `响应不是 JSON 对象：HTTP ${reply.status} ${reply.body.slice(0, 200)}`).toBeDefined();
  expect(Object.keys(body ?? {}).sort()).toEqual(['error']);
  const error = (body as { error?: unknown }).error;
  expect(error && typeof error === 'object' && !Array.isArray(error)).toBe(true);
  const errObj = error as Record<string, unknown>;
  expect(Object.keys(errObj).sort()).toEqual(['message', 'type']);
  expect(typeof errObj.type).toBe('string');
  expect(typeof errObj.message).toBe('string');
  expect(String(errObj.type).length).toBeGreaterThan(0);
  expect(String(errObj.message).length).toBeGreaterThan(0);
  return { type: String(errObj.type), message: String(errObj.message) };
}

/** 401 的固定形状：与既有前门入口同形（api_key.go 的 authentication_error）。 */
export function expectInvalidKey401(
  reply: GatewayReply,
  body: Record<string, unknown> | undefined,
): void {
  expect(reply.status).toBe(401);
  const error = expectErrorEnvelope(body, reply);
  expect(error).toEqual({ type: 'authentication_error', message: 'invalid api key' });
}

/**
 * web 端点成功体的结构化部分：实现可以把 structuredContent 平铺在顶层
 * （{responseId, queries} / {responseId, urls}），也可以包一层 structuredContent；
 * 两种都认，但 responseId/queries/urls 本身一个都不能少。
 */
export function structuredOf(body: Record<string, unknown>): Record<string, unknown> {
  const inner = body.structuredContent;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return body;
}

// ── MCP 服务器与账号前置（真实 admin RPC） ─────────────────────────────────────

export async function addMcpServer(input: {
  id: string;
  label: string;
  authMode: 'api_key' | 'oauth';
}): Promise<void> {
  await adminRpc('AddMcpServer', {
    id: input.id,
    label: input.label,
    url: `https://${input.id}.example.com/mcp`,
    authMode: input.authMode,
  });
}

export async function dropMcpServer(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/** 清掉全部非内置 MCP 服务器行（空列表用例的起点；内置 web 行不许删也不删）。 */
export async function dropAllNonBuiltinMcpServers(): Promise<void> {
  for (const row of await listMcpServerRows()) {
    if (row.builtin === true || !row.id) continue;
    await dropMcpServer(row.id);
  }
}

export async function mcpServerRowById(id: string): Promise<McpServerWire | undefined> {
  return (await listMcpServerRows()).find((row) => row.id === id);
}

/**
 * 改 MCP 服务器的 enabled（UpdateMcpServer 要带上其余可编辑字段，现读现填，
 * 不拿用例本地记下的旧值冒充服务端现状）。
 */
export async function setMcpServerEnabled(id: string, enabled: boolean): Promise<void> {
  const row = await mcpServerRowById(id);
  if (!row) throw new Error(`setMcpServerEnabled 找不到服务器行：${id}`);
  await adminRpc('UpdateMcpServer', {
    id,
    primaryId: row.primaryId,
    label: row.label ?? '',
    url: row.url ?? '',
    authMode: row.authMode ?? 'api_key',
    enabled,
  });
}

export async function setAccountEnabled(accountId: string, enabled: boolean): Promise<void> {
  await adminRpc('SetAccountEnabled', { accountId, enabled });
}

/** 给账号写一份 oauth 会话行（fresh/expired），走 seed-oauth-session.ts。 */
export function seedOauthSession(accountId: string, mode: 'fresh' | 'expired'): void {
  execFileSync(
    process.execPath,
    ['--experimental-strip-types', 'tests/seed-oauth-session.ts', accountId, mode],
    { env: { ...process.env, FACADE_DATA_DIR: dataDir() }, stdio: 'pipe' },
  );
}

/**
 * 已删除的内置 web 服务器 id：公开列表与 ListMcpServers 都不许再出现它。
 * 内置行已不存在，这里只保留这个名字给「不得出现」类断言用。
 */
export async function builtinServerId(): Promise<string> {
  const row = (await listMcpServerRows()).find((entry) => entry.builtin === true);
  return String(row?.id ?? 'web');
}

// ── 网关 API KEY 门禁开关快照 ──────────────────────────────────────────────────

/** 没有网关 key 就种一把编造的（单独跑本文件时；全量跑时沿用已有那把）。返回当前 key。 */
export async function ensureGatewayKey(): Promise<string> {
  const existing = await getGatewayAPIKey();
  if (existing) return existing;
  await setGatewayAPIKey(GATEWAY_KEY_FALLBACK);
  return GATEWAY_KEY_FALLBACK;
}

export async function setRequireApiKey(value: boolean): Promise<void> {
  await setConfigValue(KEY_REQUIRE_API_KEY, value ? 'true' : 'false');
}

export async function snapshotRequireApiKey() {
  return await configItemByKey(KEY_REQUIRE_API_KEY);
}

export async function restoreRequireApiKey(
  before: Awaited<ReturnType<typeof snapshotRequireApiKey>>,
): Promise<void> {
  await restoreConfigItem(KEY_REQUIRE_API_KEY, before);
}

// ── web 端点配置清理 ───────────────────────────────────────────────────────────

/** 收尾用：搜索侧走既有清理，抓取侧清 fetch providers / jina base+key / fetch 开关。 */
export async function clearWebEndpointsConfigQuietly(): Promise<void> {
  await clearWebSearchConfigQuietly();
  for (const key of [KEY_FETCH_PROVIDERS, KEY_JINA_BASE_URL, KEY_JINA_API_KEY]) {
    await clearConfigKey(key).catch(() => {});
  }
}
