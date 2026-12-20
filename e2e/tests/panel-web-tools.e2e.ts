// tests/panel-web-tools.e2e.ts — 阶段 5A：内置 Web 工具（web-tools 插件 / /mcp/web）。
//
// 黑盒契约（设计文档 §6、§9、§10、§11 决策 3/5/6 与阶段 5A 任务书）：
//   * ListConfig 登记 WEB_TOOLS_SEARCH_PROVIDERS / WEB_TOOLS_FETCH_PROVIDERS /
//     WEB_TOOLS_SEARXNG_URL / WEB_TOOLS_<PROVIDER>_API_KEY / MCP_WEB_FETCH_ENABLED /
//     WEB_TOOLS_ALLOW_PRIVATE_HOSTS：归组 gateway、plugin_id=web-tools；密钥只写不读；
//   * ListPlugins 有内置 web-tools（builtin=true、ACTIVE），SetPluginState(OFF) 被拒；
//   * ListMcpServers 有 builtin=true 的内置服务器（默认 id=web、endpoint=/mcp/web），
//     DeleteMcpServer 拒绝且错误码 MCP_SERVER_BUILTIN_UNDELETABLE，AddMcpServer 不能占用 web；
//   * /mcp/web 走阶段 4 的 MCP 入口协议：无搜索源且 fetch 关闭时 tools/list 不含 web_search /
//     web_fetch；启用假 SearXNG 后 web_search 聚合返回结果并按 URL 去重；全源失败返回
//     isError:true 的工具错误；MCP_WEB_FETCH_ENABLED=true 只暴露 web_fetch 且仍拒绝
//     loopback / 云元数据地址；WEB_TOOLS_ALLOW_PRIVATE_HOSTS 只放行搜索/抓取 provider；
//   * 内置服务器可改名（UpdateMcpServer.new_id），改名后旧 /mcp/{id} 404、新入口立即生效；
//   * 网关 API KEY 门禁覆盖 /mcp/web，与现有入口同形 401，正确 KEY 放行；
//   * 阶段 5B 面板：内置 MCP 行有「内置」徽章、删除禁用、编辑弹框只锁地址/认证方式
//     （服务器 id 可改名）；web-tools 插件行有「内置」徽章、开关禁用，齿轮弹框里的
//     ConfigItemsTable 能改 Web 搜索源 / SearXNG 地址 / 启用 MCP Web 抓取 等配置；
//   * 面板插件列表可见且关不掉，主配置页不渲染 web-tools 配置项（插件设置里承载）。
//
// 上游一律是测试进程内 node:http 假服务器（假 SearXNG / 假抓取目标），不访问外网；
// 凭据全用编造的合成样例（sk-TESTONLY…，标 privacy:allow）；每个用例自己收尾。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { adminRpc, expectSamePage, markPage, openAdminPage } from './panel.ts';
import {
  ADMIN_ERROR_HEADER,
  DEFAULT_WEB_SERVER_ID,
  KEY_ALLOW_PRIVATE_HOSTS,
  KEY_BRAVE_API_KEY,
  KEY_DUCKDUCKGO_API_KEY,
  KEY_FETCH_PROVIDERS,
  KEY_SEARCH_PROVIDERS,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  KEY_WEB_FETCH_ENABLED,
  LEGACY_MCP_VERSION,
  MCP_ACCEPT,
  WEB_TOOLS_CONFIG_KEYS,
  WEB_TOOLS_PLUGIN_ID,
  callTool,
  clearConfigKey,
  clearWebToolsConfigQuietly,
  configItemByKey,
  firstQueryResults,
  gatewayRequest,
  getGatewayAPIKey,
  listConfigItems,
  listMcpServerRows,
  listPluginRows,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  requireBuiltinServer,
  resultText,
  restoreConfigItem,
  rpcPayloadFor,
  serverLogText,
  setConfigValue,
  setGatewayAPIKey,
  setPluginStateWire,
  adminRawFetch,
  startFakeFetchTarget,
  startFakeSearxng,
} from './panel-web-tools.ts';

/** 编造的合成凭据：只用于验证密钥写只读槽与日志/错误/响应不泄漏。 */
const SEARCH_SECRET = 'sk-TESTONLY-WEBTOOLS-SEARCH-KEY'; // privacy:allow — 编造的样例
const FETCH_SECRET = 'sk-TESTONLY-WEBTOOLS-FETCH-SECRET'; // privacy:allow — 编造的样例
const GATEWAY_KEY_FALLBACK = 'sk-TESTONLY-WEBTOOLS-GATEWAY-KEY'; // privacy:allow — 编造的样例

const RENAMED_SERVER_ID = 'e2e-web-renamed';
const CONFLICT_SERVER_ID = 'e2e-web-conflict';

const SEARCH_QUERY = 'agentfacade e2e 合成查询';
const SEARCH_RESULT_A = {
  title: 'E2E 合成搜索结果甲',
  url: 'https://search-a.example.com/a',
  content: '合成摘要甲',
};
const SEARCH_RESULT_B = {
  title: 'E2E 合成搜索结果乙',
  url: 'https://search-b.example.com/b',
  content: '合成摘要乙',
};
const SEARCH_RESULT_DUP = {
  title: 'E2E 合成搜索结果甲（重复 URL）',
  url: SEARCH_RESULT_A.url,
  content: '同一个 URL 的重复条目，聚合后应只剩一条',
};

async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', {
    key: 'REQUIRE_API_KEY',
    value: 'false',
    clear: false,
  });
}

async function openMcpPage(screen: Screen, browser: Browser): Promise<void> {
  await openAdminPage(screen, browser, {
    link: 'MCP',
    heading: 'MCP 服务器',
    url: '/admin/mcp',
  });
}

function legacyInitializeBody(id: number): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: LEGACY_MCP_VERSION,
      capabilities: {},
      clientInfo: { name: 'e2e-web-tools', version: '1.0.0' },
    },
  });
}


/** MCP 页上某条接入地址对应的一行（按接入地址单元格精确匹配，避免 URL 列串行）。 */
function mcpRowByEndpoint(screen: Screen, endpoint: string): Locator {
  return screen
    .getByRole('row')
    .filter({ has: screen.getByRole('cell', { name: endpoint, exact: true }) });
}

/** 插件设置弹框里某个配置项的那一行（按可见标题精确匹配）。 */
function configItemRow(dialog: Locator, screen: Screen, title: string): Locator {
  return dialog
    .getByRole('row')
    .filter({ has: screen.getByText(title, { exact: true }) });
}

/** 通过配置表格（ConfigItemsTable）的「改 → 弹框填值 → 保存」改一个文本/数字项。 */
async function saveTextConfigViaUi(
  screen: Screen,
  settingsDialog: Locator,
  title: string,
  value: string
): Promise<void> {
  const row = configItemRow(settingsDialog, screen, title);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '改' }).click();
  const editDialog = screen.getByRole('dialog', { name: title });
  await expect(editDialog).toBeVisible();
  const field = editDialog.getByLabel('新值');
  await expect(field).toBeVisible();
  await field.fill(value);
  await editDialog.getByRole('button', { name: '保存' }).click();
  await expect(editDialog).toBeHidden();
}

/** 通过配置表格的「改 → 布尔下拉选开启/关闭 → 保存」改一个布尔项。 */
async function saveBooleanConfigViaUi(
  screen: Screen,
  settingsDialog: Locator,
  title: string,
  option: '开启' | '关闭'
): Promise<void> {
  const row = configItemRow(settingsDialog, screen, title);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '改' }).click();
  const editDialog = screen.getByRole('dialog', { name: title });
  await expect(editDialog).toBeVisible();
  const trigger = editDialog.getByLabel('新值');
  await expect(trigger).toBeVisible();
  await trigger.click();
  await screen.getByRole('option', { name: option, exact: true }).click();
  await editDialog.getByRole('button', { name: '保存' }).click();
  await expect(editDialog).toBeHidden();
}

/** 通过配置表格的「清回默认」把一个已改成数据库覆盖的项恢复成默认值。 */
async function resetConfigItemViaUi(
  screen: Screen,
  settingsDialog: Locator,
  title: string
): Promise<void> {
  const row = configItemRow(settingsDialog, screen, title);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '清回默认' }).click();
  await expect(row).toContainText('默认值');
}

/** 用例前置：把内置 MCP 服务器归位到默认 id，清掉可能残留的 e2e 改名占位行。 */
async function normalizeBuiltinMcpServer(): Promise<void> {
  const builtin = requireBuiltinServer(await listMcpServerRows());
  if (builtin.id && builtin.id !== DEFAULT_WEB_SERVER_ID) {
    await adminRpc('UpdateMcpServer', {
      id: builtin.id,
      newId: DEFAULT_WEB_SERVER_ID,
      label: builtin.label ?? 'Web 工具',
      url: builtin.url ?? '',
      authMode: builtin.authMode ?? 'api_key',
    });
  }
  const remaining = await listMcpServerRows();
  if (remaining.some((row) => row.id === RENAMED_SERVER_ID && row.builtin !== true)) {
    await adminRpc('DeleteMcpServer', { id: RENAMED_SERVER_ID }).catch(() => {});
  }
}

/** 收尾尽力而为：用例中途失败也把内置服务器改回 web。 */
async function restoreBuiltinMcpServerId(): Promise<void> {
  try {
    const builtin = requireBuiltinServer(await listMcpServerRows());
    if (builtin.id && builtin.id !== DEFAULT_WEB_SERVER_ID) {
      await adminRpc('UpdateMcpServer', {
        id: builtin.id,
        newId: DEFAULT_WEB_SERVER_ID,
        label: builtin.label ?? 'Web 工具',
        url: builtin.url ?? '',
        authMode: builtin.authMode ?? 'api_key',
      }).catch(() => {});
    }
  } catch {
    // 收尾尽力而为，不掩盖用例本身的失败。
  }
}
// ── 配置面与插件面 ────────────────────────────────────────────────────────────

test('ListConfig：web-tools 配置项登记齐全、默认值/分组正确；密钥只写不读', async () => {
  await clearWebToolsConfigQuietly();
  try {
    const before = await listConfigItems();
    for (const key of WEB_TOOLS_CONFIG_KEYS) {
      const item = before.find((entry) => entry.key === key);
      expect(item).toBeDefined();
      expect(item?.pluginId).toBe(WEB_TOOLS_PLUGIN_ID);
      expect(item?.group).toBe('gateway');
      expect(String(item?.label ?? '').length).toBeGreaterThan(0);
    }

    const searchProviders = before.find(
      (entry) => entry.key === KEY_SEARCH_PROVIDERS
    );
    const fetchProviders = before.find(
      (entry) => entry.key === KEY_FETCH_PROVIDERS
    );
    const fetchEnabled = before.find(
      (entry) => entry.key === KEY_WEB_FETCH_ENABLED
    );
    const allowPrivate = before.find(
      (entry) => entry.key === KEY_ALLOW_PRIVATE_HOSTS
    );
    // 空搜索源 = 不启用任何搜索源；fetch providers 空 = 默认 http。
    expect(searchProviders?.value ?? '').toBe('');
    expect(fetchProviders?.value ?? '').toBe('');
    expect(fetchEnabled?.value).toBe('false');
    expect(allowPrivate?.value).toBe('false');

    for (const key of [
      KEY_TAVILY_API_KEY,
      KEY_DUCKDUCKGO_API_KEY,
      KEY_BRAVE_API_KEY,
    ]) {
      const item = before.find((entry) => entry.key === key);
      expect(item?.secret).toBe(true);
      expect(item?.hasValue).toBeFalsy();
      expect(item?.value ?? '').toBe('');
    }

    // 写入后只读槽只报 hasValue，值不回显，响应文本也不含明文。
    await setConfigValue(KEY_TAVILY_API_KEY, SEARCH_SECRET);
    const after = await listConfigItems();
    const secretItem = after.find(
      (entry) => entry.key === KEY_TAVILY_API_KEY
    );
    expect(secretItem?.secret).toBe(true);
    expect(secretItem?.hasValue).toBe(true);
    expect(secretItem?.value ?? '').toBe('');
    expect(JSON.stringify(after)).not.toContain(SEARCH_SECRET);

    await clearConfigKey(KEY_TAVILY_API_KEY);
    const cleared = await listConfigItems();
    expect(
      cleared.find((entry) => entry.key === KEY_TAVILY_API_KEY)?.hasValue
    ).toBeFalsy();
  } finally {
    await clearWebToolsConfigQuietly();
  }
});

test('ListPlugins：web-tools 是内置启用插件，SetPluginState 关不掉', async () => {
  const plugins = await listPluginRows();
  const webTools = plugins.find((plugin) => plugin.id === WEB_TOOLS_PLUGIN_ID);
  expect(webTools).toBeDefined();
  expect(webTools?.builtin).toBe(true);
  expect(webTools?.state).toBe('PLUGIN_STATE_ACTIVE');
  for (const plugin of plugins) {
    if (plugin.id === WEB_TOOLS_PLUGIN_ID) continue;
    expect(plugin.builtin).not.toBe(true);
  }

  const rejected = await setPluginStateWire(
    WEB_TOOLS_PLUGIN_ID,
    'PLUGIN_STATE_OFF'
  );
  expect(rejected.ok).not.toBe(true);
  expect((rejected.message ?? '').length).toBeGreaterThan(0);

  const after = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  expect(after?.state).toBe('PLUGIN_STATE_ACTIVE');
  expect(after?.builtin).toBe(true);
});

test('内置 MCP 服务器：builtin 行不可删除、默认 id=web，AddMcpServer 不能占用 web', async () => {
  const rows = await listMcpServerRows();
  const builtin = requireBuiltinServer(rows);
  expect(builtin.id).toBe(DEFAULT_WEB_SERVER_ID);
  expect(builtin.endpoint ?? '').toBe('/mcp/web');

  const deleted = await adminRawFetch('DeleteMcpServer', { id: builtin.id });
  expect(deleted.status).toBe(400);
  const deletedText = `${deleted.headers[ADMIN_ERROR_HEADER] ?? ''} ${deleted.body}`;
  expect(deletedText).toContain('MCP_SERVER_BUILTIN_UNDELETABLE');
  expect(requireBuiltinServer(await listMcpServerRows()).id).toBe(builtin.id);

  const added = await adminRawFetch('AddMcpServer', {
    id: DEFAULT_WEB_SERVER_ID,
    label: 'E2E 抢占内置',
    url: 'https://conflict.example.com/mcp',
    authMode: 'api_key',
  });
  expect(added.status).toBe(409);
  const addedText = `${added.headers[ADMIN_ERROR_HEADER] ?? ''} ${added.body}`;
  expect(addedText).toMatch(/MCP_SERVER_ALREADY_EXISTS|already/i);

  const afterAdd = requireBuiltinServer(await listMcpServerRows());
  expect(afterAdd.id).toBe(DEFAULT_WEB_SERVER_ID);
  expect(afterAdd.builtin).toBe(true);
  expect(afterAdd.label).toBe(builtin.label);
});

// ── 内置 /mcp/web 入口 ────────────────────────────────────────────────────────

test('/mcp/web 默认工具目录：无搜索源且 fetch 关闭时不暴露 web_search/web_fetch', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  try {
    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('web_fetch');
    // 内置服务器只承载原生 Web 工具，不带别的工具。
    for (const name of names) {
      expect(['web_search', 'web_fetch']).toContain(name);
    }
  } finally {
    await clearWebToolsConfigQuietly();
  }
});

test('web_search：启用假 SearXNG 后聚合返回结果并按 URL 去重；密钥只写不读且不进日志', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const fake = await startFakeSearxng([
    SEARCH_RESULT_A,
    SEARCH_RESULT_B,
    SEARCH_RESULT_DUP,
  ]);
  try {
    await setConfigValue(KEY_SEARXNG_URL, fake.url);
    await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng');
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
    await setConfigValue(KEY_TAVILY_API_KEY, SEARCH_SECRET);

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');
    expect(names).not.toContain('web_fetch');

    // 密钥只写不读：配置视图与插件视图都不回显明文。
    const items = await listConfigItems();
    const secretItem = items.find(
      (entry) => entry.key === KEY_TAVILY_API_KEY
    );
    expect(secretItem?.secret).toBe(true);
    expect(secretItem?.hasValue).toBe(true);
    expect(secretItem?.value ?? '').toBe('');
    expect(JSON.stringify(items)).not.toContain(SEARCH_SECRET);
    expect(JSON.stringify(await listPluginRows())).not.toContain(SEARCH_SECRET);

    const first = await callTool(init.session, 'web_search', {
      query: SEARCH_QUERY,
      numResults: 5,
    });
    expect(first.isError).not.toBe(true);
    const firstText = resultText(first);
    expect(firstText).toContain(SEARCH_RESULT_A.title);
    expect(firstText).toContain(SEARCH_RESULT_A.url);
    expect(firstText).toContain(SEARCH_RESULT_B.title);
    expect(firstText).toContain(SEARCH_RESULT_B.url);
    expect(firstText).not.toContain(SEARCH_SECRET);
    expect(JSON.stringify(first)).not.toContain(SEARCH_SECRET);

    const firstStructured = firstQueryResults(first);
    expect(firstStructured.results?.length ?? 0).toBeGreaterThanOrEqual(2);
    const firstUrls = (firstStructured.results ?? []).map((entry) =>
      String(entry.url ?? '')
    );
    expect(firstUrls).toContain(SEARCH_RESULT_A.url);
    expect(firstUrls).toContain(SEARCH_RESULT_B.url);

    // 数组 provider 走聚合路径：按 URL 去重，先到先得。
    const aggregated = await callTool(init.session, 'web_search', {
      query: SEARCH_QUERY,
      numResults: 5,
      provider: ['searxng'],
    });
    expect(aggregated.isError).not.toBe(true);
    const aggStructured = firstQueryResults(aggregated);
    const urls = (aggStructured.results ?? []).map((entry) =>
      String(entry.url ?? '')
    );
    expect(urls).toContain(SEARCH_RESULT_A.url);
    expect(urls).toContain(SEARCH_RESULT_B.url);
    expect(urls.length).toBe(new Set(urls).size);
    expect(
      urls.filter((url) => url === SEARCH_RESULT_A.url)
    ).toHaveLength(1);
    expect(urls).toHaveLength(2);

    // 假 SearXNG 真的收到带查询词的请求（不是面板/内存里造的结果）。
    expect(fake.hits.length).toBeGreaterThanOrEqual(2);
    const receivedQueries = fake.hits.map(
      (hit) => hit.query.q ?? new URLSearchParams(hit.body).get('q') ?? ''
    );
    expect(receivedQueries.some((query) => query.includes(SEARCH_QUERY))).toBe(
      true
    );

    // 服务端日志不含测试密钥。
    expect(serverLogText()).not.toContain(SEARCH_SECRET);
  } finally {
    await clearWebToolsConfigQuietly();
    await fake.close();
  }
});

test('web_search 失败路径：假 SearXNG 回 500 时返回 isError 工具错误，恢复后仍可用', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const fake = await startFakeSearxng([SEARCH_RESULT_A]);
  try {
    await setConfigValue(KEY_SEARXNG_URL, fake.url);
    await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng');
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
    await setConfigValue(KEY_TAVILY_API_KEY, SEARCH_SECRET);

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    fake.setMode('fail');

    const failed = await callTool(init.session, 'web_search', {
      query: 'e2e searxng failure path',
    });
    expect(failed.isError).toBe(true);
    const failedText = resultText(failed);
    expect(failedText.length).toBeGreaterThan(0);
    expect(failedText.toLowerCase()).toMatch(/searxng|500|error|fail|失败/);
    expect(failedText).not.toContain(SEARCH_SECRET);
    expect(JSON.stringify(failed)).not.toContain(SEARCH_SECRET);

    // 源码恢复后同一个会话继续能搜，不是一次性坏状态。
    fake.setMode('ok');
    const recovered = await callTool(init.session, 'web_search', {
      query: 'e2e searxng recovery path',
    });
    expect(recovered.isError).not.toBe(true);
    expect(resultText(recovered)).toContain(SEARCH_RESULT_A.title);
  } finally {
    await clearWebToolsConfigQuietly();
    await fake.close();
  }
});

test('web_fetch：默认关闭；开启后只暴露 web_fetch，且拒绝 loopback 与云元数据地址、不泄漏密钥', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const target = await startFakeFetchTarget();
  try {
    // 默认（MCP_WEB_FETCH_ENABLED 缺省 false）不暴露抓取工具。
    const defaultInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const defaultNames = await listToolNames(defaultInit.session);
    expect(defaultNames).not.toContain('web_fetch');

    // 显式开启；fetch providers 空 = 默认 http。即使打开了私网开关，
    // web_fetch 调用方仍不能访问 loopback/元数据地址。
    await setConfigValue(KEY_WEB_FETCH_ENABLED, 'true');
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
    await setConfigValue(KEY_TAVILY_API_KEY, FETCH_SECRET);

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_fetch');
    expect(names).not.toContain('web_search');

    const loopback = await callTool(init.session, 'web_fetch', {
      url: `${target.origin}/e2e-secret-target`,
    });
    expect(loopback.isError).toBe(true);
    expect(resultText(loopback).length).toBeGreaterThan(0);
    expect(target.hits).toHaveLength(0);
    expect(JSON.stringify(loopback)).not.toContain(FETCH_SECRET);

    const metadata = await callTool(init.session, 'web_fetch', {
      url: 'http://169.254.169.254/latest/meta-data/',
    });
    expect(metadata.isError).toBe(true);
    expect(resultText(metadata).length).toBeGreaterThan(0);
    expect(JSON.stringify(metadata)).not.toContain(FETCH_SECRET);

    expect(serverLogText()).not.toContain(FETCH_SECRET);
  } finally {
    await clearWebToolsConfigQuietly();
    await target.close();
  }
});

test('内置 /mcp/web 可改名：newId 生效、旧入口 404、新入口立即提供工具；撞已有 id 被拒', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  await setConfigValue(KEY_WEB_FETCH_ENABLED, 'true');
  let conflictAdded = false;
  try {
    const before = requireBuiltinServer(await listMcpServerRows());
    const originalId = String(before.id ?? '');
    expect(originalId).toBe(DEFAULT_WEB_SERVER_ID);

    // 普通唯一性校验：撞已登记服务器 id 被拒，内置行不动。
    await adminRpc('DeleteMcpServer', { id: CONFLICT_SERVER_ID }).catch(
      () => {}
    );
    const added = await adminRawFetch('AddMcpServer', {
      id: CONFLICT_SERVER_ID,
      label: 'E2E 改名冲突站',
      url: 'https://mcp-conflict.example.com/mcp',
      authMode: 'api_key',
    });
    expect(added.status).toBe(200);
    conflictAdded = true;

    const renameBody = (newId: string) => ({
      id: originalId,
      newId,
      label: before.label ?? 'Web 工具',
      url: before.url ?? '',
      authMode: before.authMode ?? 'api_key',
    });

    const conflict = await adminRawFetch(
      'UpdateMcpServer',
      renameBody(CONFLICT_SERVER_ID)
    );
    expect(conflict.status).toBe(409);
    const conflictText = `${conflict.headers[ADMIN_ERROR_HEADER] ?? ''} ${conflict.body}`;
    expect(conflictText).toMatch(/MCP_SERVER_ALREADY_EXISTS|already/i);
    expect(requireBuiltinServer(await listMcpServerRows()).id).toBe(originalId);

    // 改成未使用的 id：服务端行与接入地址一起改，旧入口失效、新入口立即提供服务。
    await adminRpc('UpdateMcpServer', renameBody(RENAMED_SERVER_ID));
    const after = requireBuiltinServer(await listMcpServerRows());
    expect(after.id).toBe(RENAMED_SERVER_ID);
    expect(after.builtin).toBe(true);
    expect(after.endpoint ?? '').toBe(`/mcp/${RENAMED_SERVER_ID}`);

    const oldReply = await gatewayRequest({
      path: `/mcp/${originalId}`,
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: legacyInitializeBody(1),
    });
    expect(oldReply.status).toBe(404);

    const init = await openLegacyMcpSession(RENAMED_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_fetch');
    expect(names).not.toContain('web_search');
  } finally {
    try {
      const current = requireBuiltinServer(await listMcpServerRows());
      if (current.id !== DEFAULT_WEB_SERVER_ID) {
        await adminRpc('UpdateMcpServer', {
          id: current.id,
          newId: DEFAULT_WEB_SERVER_ID,
          label: current.label ?? 'Web 工具',
          url: current.url ?? '',
          authMode: current.authMode ?? 'api_key',
        }).catch(() => {});
      }
    } catch {
      // 收尾尽力而为，不掩盖用例本身的失败。
    }
    if (conflictAdded) {
      await adminRpc('DeleteMcpServer', { id: CONFLICT_SERVER_ID }).catch(
        () => {}
      );
    }
    await clearWebToolsConfigQuietly();
  }
});

// ── 网关 API KEY 门禁 ─────────────────────────────────────────────────────────

test('网关 API KEY 门禁覆盖 /mcp/web：无 key/错 key 与现有入口同形 401，正确 key 放行', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const beforeRequire = await configItemByKey('REQUIRE_API_KEY');
  try {
    let key = await getGatewayAPIKey();
    if (!key) {
      // 全量运行里 panel-gateway-api-key 在前已生成 KEY；单独跑本文件时自种一把
      // （数据目录每轮销毁，测试结束把 REQUIRE_API_KEY 恢复回原态）。
      key = GATEWAY_KEY_FALLBACK;
      await setGatewayAPIKey(key);
    }
    await setConfigValue('REQUIRE_API_KEY', 'true');

    const mcpHeaders = {
      'content-type': 'application/json',
      accept: MCP_ACCEPT,
    };
    const noKeyMcp = await gatewayRequest({
      path: `/mcp/${DEFAULT_WEB_SERVER_ID}`,
      headers: mcpHeaders,
      body: legacyInitializeBody(1),
    });
    const noKeyChat = await gatewayRequest({
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noKeyMcp.status).toBe(401);
    expect(noKeyChat.status).toBe(401);
    const mcpError = (
      JSON.parse(noKeyMcp.body) as { error?: Record<string, unknown> }
    ).error;
    const chatError = (
      JSON.parse(noKeyChat.body) as { error?: Record<string, unknown> }
    ).error;
    expect(mcpError).toBeDefined();
    expect(mcpError).toEqual(chatError);

    const wrongMcp = await gatewayRequest({
      path: `/mcp/${DEFAULT_WEB_SERVER_ID}`,
      headers: { ...mcpHeaders, authorization: 'Bearer oc-wrong-key' },
      body: legacyInitializeBody(2),
    });
    expect(wrongMcp.status).toBe(401);
    expect(
      (JSON.parse(wrongMcp.body) as { error?: unknown }).error
    ).toEqual(mcpError);

    const authorized = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID, {
      authorization: `Bearer ${key}`,
    });
    expect(authorized.payload.result).toBeDefined();
    expect(JSON.stringify(authorized.payload)).not.toContain(key);

    const xApiKeyReply = await gatewayRequest({
      path: `/mcp/${DEFAULT_WEB_SERVER_ID}`,
      headers: { ...mcpHeaders, 'x-api-key': key },
      body: legacyInitializeBody(3),
    });
    expect(xApiKeyReply.status).toBe(200);
    const xApiKeyPayload = rpcPayloadFor(xApiKeyReply, 3);
    expect(xApiKeyPayload.error).toBeUndefined();
    expect(JSON.stringify(xApiKeyPayload)).not.toContain(key);
  } finally {
    await restoreConfigItem('REQUIRE_API_KEY', beforeRequire);
    await clearWebToolsConfigQuietly();
  }
});

// ── 真实浏览器：状态语义与不泄漏（配置控件由阶段 5B UI 任务落地） ──────────────

test('面板插件列表与配置页：web-tools 行启用且关不掉；主配置页不显示其配置项', async ({
  app,
  screen,
  browser,
}) => {
  await clearWebToolsConfigQuietly();
  await setConfigValue(KEY_TAVILY_API_KEY, SEARCH_SECRET);
  const plugins = await listPluginRows();
  const webTools = plugins.find((plugin) => plugin.id === WEB_TOOLS_PLUGIN_ID);
  expect(webTools).toBeDefined();
  const label = webTools?.label || WEB_TOOLS_PLUGIN_ID;

  const items = await listConfigItems();
  const webItems = items.filter(
    (item) => item.pluginId === WEB_TOOLS_PLUGIN_ID
  );
  expect(webItems.length).toBeGreaterThan(0);
  const otherLabels = new Set(
    items
      .filter((item) => item.pluginId !== WEB_TOOLS_PLUGIN_ID)
      .map((item) => item.label ?? '')
      .filter(Boolean)
  );
  const uniqueWebLabels = webItems
    .map((item) => item.label ?? '')
    .filter((text) => text.length > 0 && !otherLabels.has(text));
  expect(uniqueWebLabels.length).toBeGreaterThan(0);

  await app.open();
  await openAdminPage(screen, browser, {
    link: '插件列表',
    heading: '插件列表',
    url: '/admin/quota-plugins',
  });
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  const toggle = row.getByRole('switch', { name: `${label} 的开关` });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  if (await toggle.isEnabled()) {
    let setStateBody = '';
    const seen = new Promise<void>((resolve) => {
      void browser.route('**/SetPluginState', async (route) => {
        const response = await route.fetch();
        setStateBody = await response.text();
        await route.fulfill({
          status: response.status,
          headers: { ...response.headers },
          body: setStateBody,
        });
        resolve();
      });
    });
    await toggle.click();
    await seen;
    const parsed = JSON.parse(setStateBody) as { ok?: boolean };
    expect(parsed.ok).not.toBe(true);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  }
  expect((await pluginRowById(WEB_TOOLS_PLUGIN_ID))?.state).toBe(
    'PLUGIN_STATE_ACTIVE'
  );
  // 面板页文本不回显密钥（配置/插件视图读面也不回显）。
  expect(
    await browser.evaluate<string>('document.body.innerText')
  ).not.toContain(SEARCH_SECRET);

  // 主配置页不显示归 web-tools 的配置项（它们在插件设置弹框里）。
  await screen.getByRole('link', { name: '配置' }).click();
  await expect(screen.getByRole('heading', { name: '配置' })).toBeVisible();
  await expect(screen.getByRole('tab').first()).toBeVisible();
  for (const text of uniqueWebLabels) {
    await expect(screen.getByText(text, { exact: true })).toHaveCount(0);
  }
  expect(
    await browser.evaluate<string>('document.body.innerText')
  ).not.toContain(SEARCH_SECRET);
  await clearConfigKey(KEY_TAVILY_API_KEY);
});

test('面板 MCP 页：内置 Web 工具服务器行可见并显示 /mcp/web 接入地址', async ({
  app,
  screen,
  browser,
}) => {
  await app.open();
  await openMcpPage(screen, browser);
  const row = screen.getByRole('row').filter({ hasText: '/mcp/web' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('/mcp/web');
});

// ── 阶段 5B：内置旗标与插件设置弹框的真实浏览器行为 ───────────────────────────

test('面板 MCP 页内置服务器：内置徽章、删除禁用；编辑弹框只锁地址/认证方式，改名后入口即时切换并可再改回', async ({
  app,
  screen,
  browser,
}) => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  await setConfigValue(KEY_WEB_FETCH_ENABLED, 'true');
  await normalizeBuiltinMcpServer();
  try {
    const before = requireBuiltinServer(await listMcpServerRows());
    const originalLabel = before.label ?? 'Web 工具';

    await app.open();
    await openMcpPage(screen, browser);

    const row = mcpRowByEndpoint(screen, `/mcp/${DEFAULT_WEB_SERVER_ID}`);
    await expect(row).toBeVisible();
    await expect(row.getByText('内置', { exact: true })).toBeVisible();
    const deleteButton = row.getByRole('button', { name: '删除' });
    await expect(deleteButton).toBeVisible();
    await expect(deleteButton).toBeDisabled();
    await expect(deleteButton).toHaveAttribute('title', '内置服务器不可删除');

    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '编辑 MCP 服务器' });
    await expect(dialog).toBeVisible();

    const idField = dialog.getByLabel('服务器 id');
    await expect(idField).toBeVisible();
    await expect(idField).toBeEnabled();
    // 地址与认证方式对内置服务器禁用；服务器 id 与名字可编辑。
    await expect(dialog.getByLabel('地址')).toBeDisabled();
    await expect(dialog.getByRole('combobox', { name: '认证方式' })).toBeDisabled();
    const labelField = dialog.getByLabel('名字');
    await expect(labelField).toBeEnabled();
    // 名字真的能改：填一个临时值再填回原名（保存的是原名）。
    await labelField.fill('E2E 临时名字');
    await expect(labelField).toHaveValue('E2E 临时名字');
    await labelField.fill(originalLabel);

    await idField.fill(RENAMED_SERVER_ID);
    await expect(idField).toHaveValue(RENAMED_SERVER_ID);
    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    await expectSamePage(browser);

    const renamedRow = mcpRowByEndpoint(screen, `/mcp/${RENAMED_SERVER_ID}`);
    await expect(renamedRow).toBeVisible();
    await expect(renamedRow).toContainText(`/mcp/${RENAMED_SERVER_ID}`);
    await expect(
      mcpRowByEndpoint(screen, `/mcp/${DEFAULT_WEB_SERVER_ID}`)
    ).toHaveCount(0);

    // 服务端行与接入地址一起改：旧入口 404，新入口 initialize + tools/list 立即可用。
    const renamed = requireBuiltinServer(await listMcpServerRows());
    expect(renamed.id).toBe(RENAMED_SERVER_ID);
    expect(renamed.builtin).toBe(true);
    expect(renamed.endpoint ?? '').toBe(`/mcp/${RENAMED_SERVER_ID}`);

    const oldReply = await gatewayRequest({
      path: `/mcp/${DEFAULT_WEB_SERVER_ID}`,
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: legacyInitializeBody(1),
    });
    expect(oldReply.status).toBe(404);

    const renamedInit = await openLegacyMcpSession(RENAMED_SERVER_ID);
    expect(await listToolNames(renamedInit.session)).toContain('web_fetch');

    // 再通过 UI 把 id 改回 web：列表、服务端与网关入口都恢复。
    await renamedRow.getByRole('button', { name: '编辑' }).click();
    const restoreDialog = screen.getByRole('dialog', { name: '编辑 MCP 服务器' });
    await expect(restoreDialog).toBeVisible();
    const restoreIdField = restoreDialog.getByLabel('服务器 id');
    await expect(restoreIdField).toBeEnabled();
    await restoreIdField.fill(DEFAULT_WEB_SERVER_ID);
    await restoreDialog.getByRole('button', { name: '保存' }).click();
    await expect(restoreDialog).toBeHidden();

    await expect(
      mcpRowByEndpoint(screen, `/mcp/${DEFAULT_WEB_SERVER_ID}`)
    ).toBeVisible();
    await expect(
      mcpRowByEndpoint(screen, `/mcp/${RENAMED_SERVER_ID}`)
    ).toHaveCount(0);

    const restored = requireBuiltinServer(await listMcpServerRows());
    expect(restored.id).toBe(DEFAULT_WEB_SERVER_ID);
    expect(restored.builtin).toBe(true);
    expect(restored.endpoint ?? '').toBe(`/mcp/${DEFAULT_WEB_SERVER_ID}`);

    const restoredInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(restoredInit.session)).toContain('web_fetch');

    const renamedGone = await gatewayRequest({
      path: `/mcp/${RENAMED_SERVER_ID}`,
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: legacyInitializeBody(2),
    });
    expect(renamedGone.status).toBe(404);
  } finally {
    await clearWebToolsConfigQuietly();
    await restoreBuiltinMcpServerId();
  }
});

test('面板插件设置：web-tools 行显示内置徽章且开关禁用；弹框里改搜索配置即时生效，清回默认后工具退回目录', async ({
  app,
  screen,
  browser,
}) => {
  // 快照本用例会碰到的全部 web-tools 配置项：清回默认前先记住原值，收尾还原。
  const previous = await Promise.all(
    WEB_TOOLS_CONFIG_KEYS.map(
      async (key) => [key, await configItemByKey(key)] as const
    )
  );
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const fake = await startFakeSearxng([SEARCH_RESULT_A, SEARCH_RESULT_B]);
  try {
    const plugins = await listPluginRows();
    const webTools = plugins.find((plugin) => plugin.id === WEB_TOOLS_PLUGIN_ID);
    expect(webTools).toBeDefined();
    const label = webTools?.label || WEB_TOOLS_PLUGIN_ID;

    await app.open();
    await openAdminPage(screen, browser, {
      link: '插件列表',
      heading: '插件列表',
      url: '/admin/quota-plugins',
    });

    const row = screen.getByRole('listitem', { name: `插件 ${label}` });
    await expect(row).toBeVisible();
    await expect(row.getByText('内置', { exact: true })).toBeVisible();
    const toggle = row.getByRole('switch', { name: `${label} 的开关` });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(toggle).toBeDisabled();

    await row.getByRole('button', { name: `${label} 的插件设置` }).click();
    const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
    await expect(dialog).toBeVisible();
    for (const title of [
      'Web 搜索源',
      'SearXNG 地址',
      '启用 MCP Web 抓取',
      'Web 工具允许私网搜索源',
    ]) {
      await expect(configItemRow(dialog, screen, title)).toBeVisible();
    }
    // 本轮只启用搜索：抓取开关仍是默认的关闭。
    await expect(
      configItemRow(dialog, screen, '启用 MCP Web 抓取')
    ).toContainText('关闭');

    // 通过 UI 填搜索源与假 SearXNG 地址，并打开私网搜索源开关。
    await saveTextConfigViaUi(screen, dialog, 'Web 搜索源', 'searxng');
    await saveTextConfigViaUi(screen, dialog, 'SearXNG 地址', fake.url);
    await saveBooleanConfigViaUi(
      screen,
      dialog,
      'Web 工具允许私网搜索源',
      '开启'
    );

    await expect(configItemRow(dialog, screen, 'Web 搜索源')).toContainText(
      'searxng'
    );
    await expect(configItemRow(dialog, screen, 'SearXNG 地址')).toContainText(
      fake.url
    );
    await expect(
      configItemRow(dialog, screen, 'Web 工具允许私网搜索源')
    ).toContainText('开启');

    // UI 保存真的写进了服务端配置。
    expect((await configItemByKey(KEY_SEARCH_PROVIDERS))?.value).toBe(
      'searxng'
    );
    expect((await configItemByKey(KEY_SEARXNG_URL))?.value).toBe(fake.url);
    expect((await configItemByKey(KEY_ALLOW_PRIVATE_HOSTS))?.value).toBe('true');

    // 配置即时生效：/mcp/web 的工具目录里出现 web_search。
    const enabledInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(enabledInit.session)).toContain('web_search');

    // 再通过 UI 清回默认：搜索源清掉后工具目录立即不再暴露 web_search。
    await resetConfigItemViaUi(screen, dialog, 'Web 搜索源');
    await expect(configItemRow(dialog, screen, 'Web 搜索源')).not.toContainText(
      'searxng'
    );
    const clearedProviders = await configItemByKey(KEY_SEARCH_PROVIDERS);
    expect(clearedProviders?.value ?? '').toBe('');
    expect(clearedProviders?.source).toBe('default');

    const disabledInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(disabledInit.session)).not.toContain(
      'web_search'
    );

    // 其余两项也通过 UI 清回默认，服务端不再留数据库覆盖。
    await resetConfigItemViaUi(screen, dialog, 'SearXNG 地址');
    await resetConfigItemViaUi(screen, dialog, 'Web 工具允许私网搜索源');
    const clearedUrl = await configItemByKey(KEY_SEARXNG_URL);
    expect(clearedUrl?.value ?? '').toBe('');
    expect(clearedUrl?.source).toBe('default');
    const clearedPrivate = await configItemByKey(KEY_ALLOW_PRIVATE_HOSTS);
    expect(clearedPrivate?.value).toBe('false');
    expect(clearedPrivate?.source).toBe('default');
  } finally {
    await clearWebToolsConfigQuietly();
    for (const [key, item] of previous) {
      await restoreConfigItem(key, item);
    }
    await fake.close();
  }
});
