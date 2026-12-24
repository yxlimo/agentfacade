// tests/panel-web-tools.e2e.ts — 内置 Web 工具（web-tools 配置目录与独立 web 端点）。
//
// 新契约（内置 web MCP server 已删除）下这里钉的是：
//   * ListConfig 登记 WEB_TOOLS_FETCH_PROVIDERS /（已删的 WEB_TOOLS_SEARCH_PROVIDERS 不再登记，见负断言）
//     WEB_TOOLS_SEARXNG_URL / WEB_TOOLS_<PROVIDER>_API_KEY /
//     WEB_TOOLS_SEARXNG_URL 等：归组 gateway、plugin_id=web-tools；密钥只写不读；
//     已废弃的 MCP_WEB_FETCH_ENABLED 不再出现在配置目录里（本文件不再设置/断言它）；
//   * ListPlugins 有内置 web-tools（builtin=true、ACTIVE），SetPluginState(OFF) 被拒；
//   * ListMcpServers 没有 id=web 的行、没有任何 builtin 服务器行，/mcp/web 未注册时
//     走普通真实服务器缺失行为（404 unknown mcp server）；
//   * web_search / web_fetch 是独立网关能力：POST /v1/web/search、POST /v1/web/fetch
//     （网关 API KEY 门控）。provider 状态落 web_tool_provider 表：fresh 默认启用六个零凭据源，
//     工具体系暴露 web_search；RPC 禁用全部才全禁用、不暴露且不复活。默认口径下
//     web_fetch 恒可用（默认 provider=http，不受任何开关门控）；启用假 SearXNG 后
//     web_search 聚合返回结果并按 URL 去重；全源失败返回工具错误（HTTP 502 信封）；
//     http 抓取仍拒绝 loopback / 云元数据地址；已移除的 WEB_TOOLS_ALLOW_PRIVATE_HOSTS
//     不在 ListConfig 且 SetConfig 被拒，provider 基址无私网门禁、本地假上游无需开关；
//   * 网关 API KEY 门禁覆盖 /v1/web/*，与现有入口同形 401，正确 KEY 放行；
//   * 面板插件列表可见且关不掉，主配置页不渲染 web-tools 配置项（插件设置里承载）；
//     面板 MCP 页没有内置 web 行。
//
// 阶段 1–5 搜索用例经 panel-web-tools.ts 的 session 适配调用同一组独立端点
// （openLegacyMcpSession('web')），断言口径与这里一致。
//
// 上游一律是测试进程内 node:http 假服务器（假 SearXNG / 假抓取目标），不访问外网；
// 凭据全用编造的合成样例（sk-TESTONLY…，标 privacy:allow）；每个用例自己收尾。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { adminRpc, openAdminPage } from './panel.ts';
import {
  DEFAULT_WEB_SERVER_ID,
  KEY_BRAVE_API_KEY,
  KEY_DUCKDUCKGO_API_KEY,
  KEY_DUCKDUCKGO_BASE_URL,
  KEY_FETCH_PROVIDERS,
  LEGACY_SEARCH_PROVIDERS_KEY,
  DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
  disableAllWebToolProviders,
  resetWebToolProvidersToDefaults,
  setEnabledWebToolProviders,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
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
  listWebProviderRows,
  listWebToolProviderTemplates,
  listPluginRows,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  restoreConfigItem,
  serverLogText,
  setConfigValue,
  setGatewayAPIKey,
  setPluginStateWire,
  startFakeFetchTarget,
  startFakeSearxng,
  startFakeDuckDuckGoSource,
} from './panel-web-tools.ts';

/** 编造的合成凭据：只用于验证密钥写只读槽与日志/错误/响应不泄漏。 */
const SEARCH_SECRET = 'sk-TESTONLY-WEBTOOLS-SEARCH-KEY'; // privacy:allow — 编造的样例
const FETCH_SECRET = 'sk-TESTONLY-WEBTOOLS-FETCH-SECRET'; // privacy:allow — 编造的样例
const GATEWAY_KEY_FALLBACK = 'sk-TESTONLY-WEBTOOLS-GATEWAY-KEY'; // privacy:allow — 编造的样例

const KEY_JINA_BASE_URL = 'WEB_TOOLS_JINA_BASE_URL';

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

    // 已删的启用列表键不在 ListConfig 里（状态只在 web_tool_provider 表）。
    // 已删的启用列表键与已移除的私网开关键都不在 ListConfig 里（状态只在 web_tool_provider 表；provider 基址无私网门禁）。
    expect(before.some((entry) => entry.key === LEGACY_SEARCH_PROVIDERS_KEY)).toBe(false);
    expect(before.some((entry) => entry.key === 'WEB_TOOLS_ALLOW_PRIVATE_HOSTS')).toBe(false);
    const removedPrivate = await adminRpc<{ ok?: boolean; message?: string }>('SetConfig', {
      key: 'WEB_TOOLS_ALLOW_PRIVATE_HOSTS',
      value: 'true',
      clear: false,
    });
    expect(removedPrivate.ok).not.toBe(true);
    const fetchProviders = before.find(
      (entry) => entry.key === KEY_FETCH_PROVIDERS
    );
    // fetch providers 空 = 默认 http；搜索源启用态不在配置面（见 provider 表用例）。
    expect(fetchProviders?.value ?? '').toBe('');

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

test('内置 web MCP 服务器已删除：无 id=web 行、无 builtin 行，/mcp/web 走缺失服务器 404', async () => {
  await ensurePublicGateway();
  const rows = await listMcpServerRows();
  expect(
    rows.find((row) => row.id === DEFAULT_WEB_SERVER_ID),
    'ListMcpServers 不该再有 id=web 的内置行'
  ).toBeUndefined();
  expect(
    rows.filter((row) => row.builtin === true),
    'ListMcpServers 不该再有任何 builtin 服务器行'
  ).toEqual([]);

  // 未注册 id=web 的真实服务器时，/mcp/web 与任意未知服务器同形：
  // 网关 API KEY 门禁可达后由 MCP 代理回 404 unknown mcp server。
  const reply = await gatewayRequest({
    path: `/mcp/${DEFAULT_WEB_SERVER_ID}`,
    headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
    body: legacyInitializeBody(1),
  });
  expect(reply.status).toBe(404);
  expect(reply.body).toContain('unknown mcp server');
});
// ── 内置 /mcp/web 入口 ────────────────────────────────────────────────────────
// ── 独立 web 端点入口 ─────────────────────────────────────────────────────────

test('[DEFAULT-SearchProviders] fresh 默认启用六个零配置源：目录与播种序断言后收窄到假 DDG 源真实搜索，禁用全部不复活', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const fake = await startFakeDuckDuckGoSource([SEARCH_RESULT_A, SEARCH_RESULT_B]);
  try {
    // clear 已经 RPC 回到 fresh 播种态：主列表恰好六个已添加默认源（启用+聚合、order 1..6）；
    // 其余模板（searxng/tavily/ollama 等）不在列表里，只在模板目录里。
    const providers = await listWebProviderRows();
    expect(providers.map((provider) => provider.id)).toEqual([
      ...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
    ]);
    const templates = await listWebToolProviderTemplates();
    const templateIds = templates.map((template) => template.id);
    expect(new Set(templateIds).size).toBe(templateIds.length);
    for (const id of [
      ...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
      'searxng',
      'ollama',
      'tavily',
      'brave',
      'openai',
    ]) {
      expect(templateIds, `模板目录应含 ${id}`).toContain(id);
    }
    for (const id of ['searxng', 'ollama', 'tavily']) {
      expect(
        providers.map((provider) => provider.id),
        `${id} 未添加时不得出现在主列表`
      ).not.toContain(id);
    }
    const enabled = providers
      .filter((provider) => provider.enabled === true)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    expect(enabled.map((provider) => provider.id)).toEqual([
      ...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
    ]);
    expect(enabled.map((provider) => provider.order)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const provider of enabled) {
      expect(provider.aggregate, `${provider.id} 默认须参与聚合`).toBe(true);
    }
    for (const provider of providers) {
      if (provider.enabled === true) continue;
      expect(provider.order, `禁用源 ${provider.id} order 须为 0`).toBe(0);
      expect(provider.aggregate, `禁用源 ${provider.id} 不得显示聚合`).toBe(false);
    }
    // 已删的启用列表键不在配置目录里。
    expect(await configItemByKey(LEGACY_SEARCH_PROVIDERS_KEY)).toBeUndefined();

    // 触发真实搜索前必须把参与聚合的源收窄到假源：只启用 duckduckgo 并把基址指到进程内假源。
    await setEnabledWebToolProviders(['duckduckgo']);
    await setConfigValue(KEY_DUCKDUCKGO_BASE_URL, fake.url);
    // 工具目录口径：默认启用 → web_search 在目录里；web_fetch 默认 http 恒在。
    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');
    expect(names).toContain('web_fetch');
    for (const name of names) {
      expect(['web_search', 'web_fetch']).toContain(name);
    }

    // 真实独立端点（非工具适配层）：POST /v1/web/search 应 200 并返回假源解析结果。
    const search = await gatewayRequest({
      path: '/v1/web/search',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: ['AgentFacade gateway'] }),
    });
    expect(search.status, `默认 DuckDuckGo 搜索应 200：${search.body.slice(0, 300)}`).toBe(200);
    expect(search.body).toContain(SEARCH_RESULT_A.title);
    expect(search.body).toContain(SEARCH_RESULT_A.url);
    expect(search.body).toContain(SEARCH_RESULT_B.title);
    expect(search.body).toContain(SEARCH_RESULT_B.url);
    expect(search.body).toContain('duckduckgo');
    // 假源真的收到了这次查询（不是网关内存里造的结果，也不是真实外网 DDG）。
    expect(
      fake.hits.some((hit) => hit.query.q === 'AgentFacade gateway'),
      `假 DuckDuckGo 源应收到 q=AgentFacade gateway，实际 hits=${JSON.stringify(fake.hits)}`
    ).toBe(true);

    // RPC 禁用全部才是全禁用：工具目录不再暴露 web_search，同一请求回到 502 且不再打假源；
    // 再次复读仍全禁用（表里有行之后不复活，这与旧「无行才默认」的语义相对）。
    await disableAllWebToolProviders();
    expect(
      (await listWebProviderRows()).filter((provider) => provider.enabled === true)
    ).toEqual([]);
    const disabledInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(disabledInit.session)).not.toContain('web_search');
    const hitsBefore = fake.hits.length;
    const disabled = await gatewayRequest({
      path: '/v1/web/search',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: ['AgentFacade gateway'] }),
    });
    expect(disabled.status, `显式空搜索源应 502：${disabled.body.slice(0, 300)}`).toBe(502);
    expect(disabled.body).toContain('No configured search provider available');
    expect(fake.hits).toHaveLength(hitsBefore);
  } finally {
    await clearWebToolsConfigQuietly();
    await clearConfigKey(KEY_DUCKDUCKGO_BASE_URL).catch(() => {});
    await fake.close();
  }
});

test('[KEYLESS-Degoog] 新增零配置源 degoog 无密钥经假上游可用：请求路径与结果归一', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const fake = await startFakeSearxng([
    { title: 'E2E degoog-结果一', url: 'https://degoog.example.com/one', content: '合成摘要 degoog 一' },
  ]);
  try {
    // 只启用 degoog（默认六源之一）并把基址指到进程内假源；不配任何密钥。
    await setEnabledWebToolProviders(['degoog']);
    await setConfigValue('WEB_TOOLS_DEGOOG_BASE_URL', fake.url.replace(/\/search$/, ''));

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(init.session)).toContain('web_search');
    const result = await callTool(init.session, 'web_search', { query: 'e2e degoog keyless query', numResults: 3 });
    expect(result.isError).not.toBe(true);
    const structured = firstQueryResults(result);
    expect((structured.results ?? []).map((entry) => entry.url)).toEqual(['https://degoog.example.com/one']);
    expect(resultText(result)).toContain('E2E degoog-结果一');

    // 假上游真的收到了无密钥的 POST /api/search，且请求与查询词对得上。
    const hit = fake.hits.find((entry) => entry.path.endsWith('/api/search'));
    expect(hit, `假 degoog 源应收到 /api/search 请求，实际 hits=${JSON.stringify(fake.hits)}`).toBeDefined();
    expect(hit?.method).toBe('POST');
    expect(hit?.body).toContain('e2e degoog keyless query');
  } finally {
    await clearWebToolsConfigQuietly();
    await clearConfigKey('WEB_TOOLS_DEGOOG_BASE_URL').catch(() => {});
    await fake.close();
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
    await setEnabledWebToolProviders(['searxng']);
    await setConfigValue(KEY_TAVILY_API_KEY, SEARCH_SECRET);

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');
    expect(names).toContain('web_fetch');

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
    await setEnabledWebToolProviders(['searxng']);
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

test('web_fetch：默认可用（假提供方成功返回正文）；切回 http 后拒绝 loopback 与云元数据地址、不泄漏密钥', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const target = await startFakeFetchTarget();
  try {
    await setConfigValue(KEY_TAVILY_API_KEY, FETCH_SECRET);
    // 本用例只钉抓取：显式空搜索源关掉 fresh 默认 DuckDuckGo，避免它在目录里干扰
    // 下方 web_fetch 的 notContain('web_search') 断言（clear 只会恢复默认启用）。
    await disableAllWebToolProviders();

    // 默认工具目录口径：没有任何抓取开关时 web_fetch 就在目录里，
    // 无搜索源时 web_search 不在。用假 Jina 提供方指到回环假目标：
    // http 提供方对回环目标有 SSRF 拦截（下面切回 http 时钉住），
    // Jina 提供方的请求体里带着目标 URL，正好证明链路真的走了提供方。
    const defaultInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const defaultNames = await listToolNames(defaultInit.session);
    expect(defaultNames).toContain('web_fetch');
    expect(defaultNames).not.toContain('web_search');

    await setConfigValue(KEY_FETCH_PROVIDERS, 'jina');
    await setConfigValue(KEY_JINA_BASE_URL, target.origin);

    const init = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    const names = await listToolNames(init.session);
    expect(names).toContain('web_fetch');
    expect(names).not.toContain('web_search');

    const fetched = await callTool(init.session, 'web_fetch', {
      url: `${target.origin}/e2e-page`,
    });
    expect(fetched.isError).not.toBe(true);
    expect(resultText(fetched)).toContain('e2e fake fetch target body');
    expect(target.hits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(fetched)).not.toContain(FETCH_SECRET);

    // 切回默认 http 提供方：http 抓取仍不能访问 loopback/元数据目标地址
    // （web_fetch 自身的 SSRF 校验保持不变，不随 provider 基址无门禁而放宽）。
    await setConfigValue(KEY_FETCH_PROVIDERS, 'http');
    const hitsBefore = target.hits.length;

    const loopback = await callTool(init.session, 'web_fetch', {
      url: `${target.origin}/e2e-secret-target`,
    });
    expect(loopback.isError).toBe(true);
    expect(resultText(loopback).length).toBeGreaterThan(0);
    expect(target.hits).toHaveLength(hitsBefore);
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
    await clearConfigKey(KEY_JINA_BASE_URL).catch(() => {});
    await target.close();
  }
});


// ── 网关 API KEY 门禁 ─────────────────────────────────────────────────────────

test('网关 API KEY 门禁覆盖 /v1/web/*：无 key/错 key 与现有入口同形 401，正确 key 放行（工具错误不再是 401）', async () => {
  await clearWebToolsConfigQuietly();
  await ensurePublicGateway();
  const beforeRequire = await configItemByKey('REQUIRE_API_KEY');
  try {
    let key = await getGatewayAPIKey();
    if (!key) {
      key = GATEWAY_KEY_FALLBACK;
      await setGatewayAPIKey(key);
    }
    await setConfigValue('REQUIRE_API_KEY', 'true');

    // 显式空搜索源：让正确 key 的搜索确定性回到 502，而不是走 fresh 默认的真实外网 DuckDuckGo。
    await disableAllWebToolProviders();
    const searchBody = JSON.stringify({ query: SEARCH_QUERY });
    const fetchBody = JSON.stringify({ url: 'http://127.0.0.1/e2e' });

    const noKeySearch = await gatewayRequest({
      path: '/v1/web/search',
      headers: { 'content-type': 'application/json' },
      body: searchBody,
    });
    const noKeyFetch = await gatewayRequest({
      path: '/v1/web/fetch',
      headers: { 'content-type': 'application/json' },
      body: fetchBody,
    });
    const noKeyChat = await gatewayRequest({
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noKeySearch.status).toBe(401);
    expect(noKeyFetch.status).toBe(401);
    expect(noKeyChat.status).toBe(401);
    const searchError = (
      JSON.parse(noKeySearch.body) as { error?: Record<string, unknown> }
    ).error;
    const fetchError = (
      JSON.parse(noKeyFetch.body) as { error?: Record<string, unknown> }
    ).error;
    const chatError = (
      JSON.parse(noKeyChat.body) as { error?: Record<string, unknown> }
    ).error;
    expect(searchError).toBeDefined();
    expect(searchError).toEqual(chatError);
    expect(fetchError).toEqual(chatError);

    const wrongSearch = await gatewayRequest({
      path: '/v1/web/search',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer oc-wrong-key',
      },
      body: searchBody,
    });
    expect(wrongSearch.status).toBe(401);
    expect(
      (JSON.parse(wrongSearch.body) as { error?: unknown }).error
    ).toEqual(searchError);

    // 正确 key（Bearer 与 x-api-key 两种头）都放行到工具层：本用例没配任何
    // 搜索源/抓取目标不可达，所以放行后的确定结果是工具错误 502，不是 401，
    // 且响应里不回显 key。
    const authorizedSearch = await gatewayRequest({
      path: '/v1/web/search',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: searchBody,
    });
    expect(authorizedSearch.status).toBe(502);
    expect(authorizedSearch.body).not.toContain(key);

    const xApiKeyFetch = await gatewayRequest({
      path: '/v1/web/fetch',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: fetchBody,
    });
    expect(xApiKeyFetch.status).not.toBe(401);
    expect(xApiKeyFetch.body).not.toContain(key);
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

test('面板 MCP 页：没有内置 Web 工具服务器行（无 /mcp/web 接入地址）', async ({
  app,
  screen,
  browser,
}) => {
  await app.open();
  await openMcpPage(screen, browser);
  await expect(
    mcpRowByEndpoint(screen, `/mcp/${DEFAULT_WEB_SERVER_ID}`)
  ).toHaveCount(0);
  const rows = await listMcpServerRows();
  expect(rows.find((row) => row.id === DEFAULT_WEB_SERVER_ID)).toBeUndefined();
  expect(rows.filter((row) => row.builtin === true)).toEqual([]);
});
// ── 阶段 5B：内置旗标与插件设置弹框的真实浏览器行为 ───────────────────────────


test('面板插件设置：web-tools 行显示内置徽章且开关禁用；弹框里改搜索配置即时生效，清回默认后回到默认六源', async ({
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
    for (const title of ['SearXNG 地址']) {
      await expect(configItemRow(dialog, screen, title)).toBeVisible();
    }
    // 已移除的私网开关键不再出现在插件设置弹框里。
    await expect(screen.getByText('Web 工具允许私网搜索源', { exact: true })).toHaveCount(0);
    expect(await configItemByKey('WEB_TOOLS_ALLOW_PRIVATE_HOSTS')).toBeUndefined();
    // 本轮只启用搜索；抓取是独立能力，默认就可用，不在本弹框里有开关。

    // 通过 UI 开关区启用搜索源：先把默认六源逐个关掉，再开 SearXNG；假源地址（本地回环）走配置表格，无需任何私网开关即可用。
    // 通过 UI 开关区启用搜索源：先把默认六源逐个关掉（停用行仍留在列表里），
    // 再经「添加搜索源」弹窗把未添加的 SearXNG 模板加进来（Add 落 enabled+aggregate）；
    // 假源地址（本地回环）走配置表格，无需任何私网开关即可用。
    const labelById = new Map(
      (await listWebProviderRows()).map((provider) => [String(provider.id), String(provider.label)])
    );
    for (const id of DEFAULT_ENABLED_SEARCH_PROVIDER_IDS) {
      const label = labelById.get(id) as string;
      const enable = dialog.getByRole('switch', { name: `启用 ${label}` });
      await expect(enable).toHaveAttribute('aria-checked', 'true');
      await enable.click();
      await expect(enable).toHaveAttribute('aria-checked', 'false');
    }
    // 未添加模板不在主列表：没有 SearXNG 启用开关，只能从添加弹窗加。
    const searxngTemplate = (await listWebToolProviderTemplates()).find(
      (template) => template.id === 'searxng'
    );
    expect(searxngTemplate, '模板目录应含 searxng').toBeDefined();
    const searxngLabel = String(searxngTemplate?.label ?? '');
    expect(searxngLabel.length).toBeGreaterThan(0);
    await expect(
      dialog.getByRole('switch', { name: `启用 ${searxngLabel}` })
    ).toHaveCount(0);
    await dialog.getByRole('button', { name: '添加搜索源' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeVisible();
    await screen.getByRole('combobox', { name: '搜索源' }).click();
    await screen.getByRole('option', { name: searxngLabel }).click();
    await screen.getByRole('button', { name: '添加' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeHidden();
    const searxngEnable = dialog.getByRole('switch', { name: `启用 ${searxngLabel}` });
    await expect(searxngEnable).toHaveAttribute('aria-checked', 'true');
    await saveTextConfigViaUi(screen, dialog, 'SearXNG 地址', fake.url);

    await expect(configItemRow(dialog, screen, 'SearXNG 地址')).toContainText(
      fake.url
    );

    // UI 保存真的写进了服务端配置。
    // UI 开关真的写进了服务端 provider 表（已删的启用列表键仍不在配置目录里）。
    expect(
      (await listWebProviderRows())
        .filter((provider) => provider.enabled === true)
        .map((provider) => provider.id)
    ).toEqual(['searxng']);
    expect(await configItemByKey(LEGACY_SEARCH_PROVIDERS_KEY)).toBeUndefined();
    expect((await configItemByKey(KEY_SEARXNG_URL))?.value).toBe(fake.url);
    expect(await configItemByKey('WEB_TOOLS_ALLOW_PRIVATE_HOSTS')).toBeUndefined();

    // 配置即时生效：/mcp/web 的工具目录里出现 web_search。
    const enabledInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(enabledInit.session)).toContain('web_search');

    // 清回默认：配置表格已无启用列表项，改经 RPC 回到默认六源，工具目录随即恢复暴露 web_search
    // （只验目录不触发搜索，避免默认源基址未指到假源时真外呼）。
    await resetWebToolProvidersToDefaults();
    const defaultEnabled = (await listWebProviderRows())
      .filter((provider) => provider.enabled === true)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((provider) => provider.id);
    expect(defaultEnabled).toEqual([...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS]);
    expect(await configItemByKey(LEGACY_SEARCH_PROVIDERS_KEY)).toBeUndefined();
    const defaultInit = await openLegacyMcpSession(DEFAULT_WEB_SERVER_ID);
    expect(await listToolNames(defaultInit.session)).toContain('web_search');
    // SearXNG 地址也通过 UI 清回默认，服务端不再留数据库覆盖。
    await resetConfigItemViaUi(screen, dialog, 'SearXNG 地址');
    const clearedUrl = await configItemByKey(KEY_SEARXNG_URL);
    expect(clearedUrl?.value ?? '').toBe('');
    expect(clearedUrl?.source).toBe('default');
    expect(await configItemByKey('WEB_TOOLS_ALLOW_PRIVATE_HOSTS')).toBeUndefined();
  } finally {
    await clearWebToolsConfigQuietly();
    for (const [key, item] of previous) {
      await restoreConfigItem(key, item);
    }
    await fake.close();
  }
});
