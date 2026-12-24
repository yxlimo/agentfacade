// tests/panel-web-search-stage4.e2e.ts — web 搜索多供应商阶段 4 的黑盒 E2E。
//
// 严格按 e2e/tests/web-search-stage4-cases.md 的 WSE4-S1..S10 实现：真实入口是
// admin RPC（ListPlugins / SetPluginState / ListConfig / SetConfig /
// ListWebToolProviders / SetWebToolProviderState）、/mcp/web 的旧版 MCP 会话与
// 真实浏览器面板；合成插件由 panel-e2e-app.sh 在网关启动前播种（方案甲），
// 假上游全是测试进程内 http server。Tier A（S1–S2）钉 OFF 基线，Tier B
// （S3–S10）把播种插件置 ACTIVE 钉正向行为，每个 Tier B 用例 finally 回 OFF。
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expectSamePage, markPage, openAdminPage } from './panel.ts';
import {
  ADMIN_ERROR_HEADER,
  KEY_ALLOW_PRIVATE_HOSTS,
  LEGACY_SEARCH_PROVIDERS_KEY,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  WEB_TOOLS_PLUGIN_ID,
  adminRawFetch,
  callTool,
  clearConfigKey,
  configItemByKey,
  firstQueryResults,
  listConfigItems,
  listPluginRows,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  structuredContentOf,
  setConfigValue,
  setPluginStateWire,
  type PluginWire,
} from './panel-web-tools.ts';
import {
  COLLISION_BASE_KEY,
  COLLISION_PLUGIN_ID,
  KEY_TAVILY_BASE_URL,
  PLUGIN_BASE_KEY,
  PLUGIN_FAKE_BODY,
  PLUGIN_ID,
  PLUGIN_MODE_KEY,
  PLUGIN_PROVIDER_ID,
  PLUGIN_PROVIDER_LABEL,
  PLUGIN_SECRET_KEY,
  ALL_PROJECTED_PROVIDER_IDS,
  clearStage4ConfigQuietly,
  disableAllWebToolProviders,
  ensureProbePluginActive,
  ensurePublicGateway,
  listWebToolProviders,
  restoreProbePluginOffQuietly,
  serverLogText,
  setWebToolProviderState,
  startFakeRestSource,
  startFakeSearxngSource,
  startFakeTavilySource,
  type FakeRestSource,
  type FakeSearchSource,
  type WebToolProviderWire,
} from './panel-web-search.ts';

const QUERY = 'agentfacade e2e websearch stage4 合成查询';
const SECRET_PLUGIN = 'sk-TESTONLY-WSEARCH-STAGE4-PLUGIN'; // privacy:allow — 编造的样例
const SECRET_TAVILY = 'sk-TESTONLY-WSEARCH-STAGE4-TAVILY'; // privacy:allow — 编造的样例
const WEB_SEARCH_CAP = 'PLUGIN_CAPABILITY_WEB_SEARCH';

const P1 = PLUGIN_FAKE_BODY.results[0];
const P2 = PLUGIN_FAKE_BODY.results[1];

const A1 = {
  title: 'E2E 甲源-结果一',
  url: 'https://search-a.example.com/one',
  content: '合成摘要甲一',
};
const A2 = {
  title: 'E2E 甲源-共享 URL',
  url: 'https://shared.example.com/dup',
  content: '甲源看到的同一个 URL',
};
const A3 = {
  title: 'E2E 甲源-被屏蔽域',
  url: 'https://blocked.example.com/x',
  content: '甲源里应被域过滤掉',
};

// ── 共用前置与断言 ─────────────────────────────────────────────────────────────

async function resetStage4(): Promise<void> {
  await ensurePublicGateway();
  // 先置 ACTIVE 再清配置：插件 scoped 的键只有在插件 active 时才被 SetConfig 认作可清；
  // provider 状态重置（RPC）同样须在插件 provider 在目录时做。
  await ensureProbePluginActive().catch(() => {});
  await clearStage4ConfigQuietly();
  // 规范基线必须是全禁用：clear 只恢复 fresh 默认六源（启用占 order 1..6），
  // 本文件基线断言（全集未启用、插件源启用序 1）都建立在全禁用之上。
  await disableAllWebToolProviders();
  await restoreProbePluginOffQuietly();
  // §S1 前置：web-tools 必须已启用，否则环境未就绪直接红。
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  expect(row).toBeDefined();
  expect(row?.state).toBe('PLUGIN_STATE_ACTIVE');
}

async function requirePluginRow(pluginId: string): Promise<PluginWire> {
  const row = await pluginRowById(pluginId);
  if (!row) {
    throw new Error(
      `合成插件未播种：ListPlugins 里没有 ${pluginId} 行（panel-e2e-app.sh 播种接线未生效）`
    );
  }
  return row;
}

function providerById(
  providers: WebToolProviderWire[],
  id: string
): WebToolProviderWire {
  const found = providers.find((item) => item.id === id);
  expect(found).toBeDefined();
  return found as WebToolProviderWire;
}

function expectAllBuiltins(providers: WebToolProviderWire[]): void {
  expect(providers).toHaveLength(26);
  const ids = providers.map((item) => item.id);
  expect(new Set(ids).size).toBe(26);
  expect(new Set(ids)).toEqual(new Set<string>(ALL_PROJECTED_PROVIDER_IDS));
}

function capCount(row: PluginWire, cap: string): number {
  return (row.capabilities ?? []).filter((item) => item === cap).length;
}

/** 结果全文：文本块与结构化内容拼接（§8 裁定 6：answer 落点不钉结构、钉可达）。 */
function resultFullText(result: Awaited<ReturnType<typeof callTool>>): string {
  return `${resultText(result)}\n${JSON.stringify(result)}`;
}

function urlsOf(result: Awaited<ReturnType<typeof callTool>>): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.url ?? '')
  );
}

function startPluginFake(): Promise<FakeRestSource> {
  return startFakeRestSource({
    path: '/search',
    body: PLUGIN_FAKE_BODY,
    name: 'e2eprobe',
  });
}

async function writeProbeKeys(fake: FakeRestSource): Promise<void> {
  await setConfigValue(PLUGIN_SECRET_KEY, SECRET_PLUGIN);
  await setConfigValue(PLUGIN_BASE_KEY, fake.origin);
  await setConfigValue(PLUGIN_MODE_KEY, 'ok');
}

async function disableProviderQuietly(id: string): Promise<void> {
  await setWebToolProviderState(id, { enabled: false }).catch(() => {});
}

// ── 面板弹框零件（沿阶段 3 口径） ──────────────────────────────────────────────

function enableSwitch(dialog: Locator, label: string): Locator {
  return dialog.getByRole('switch', { name: `启用 ${label}` });
}

function aggregateSwitch(dialog: Locator, label: string): Locator {
  return dialog.getByRole('switch', { name: `参与聚合 ${label}` });
}

function upButton(dialog: Locator, label: string): Locator {
  return dialog.getByRole('button', { name: `上移 ${label}` });
}

function downButton(dialog: Locator, label: string): Locator {
  return dialog.getByRole('button', { name: `下移 ${label}` });
}

async function openPluginSettings(
  app: { open(): Promise<void> },
  screen: Screen,
  browser: Browser,
  label: string
): Promise<Locator> {
  await app.open();
  await openAdminPage(screen, browser, {
    link: '插件列表',
    heading: '插件列表',
    url: '/admin/quota-plugins',
  });
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: `${label} 的插件设置` }).click();
  const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** 整页刷新后不重新登录，只重新打开插件设置弹框。 */
async function reopenPluginSettings(
  screen: Screen,
  browser: Browser,
  label: string
): Promise<Locator> {
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: `${label} 的插件设置` }).click();
  const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function webToolsPluginLabel(): Promise<string> {
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  return row?.label || WEB_TOOLS_PLUGIN_ID;
}

/** 弹框 DOM 里「启用 *」开关出现的 label 顺序（行序的可观察面）。 */
async function enabledSwitchDomLabels(browser: Browser): Promise<string[]> {
  return browser.evaluate<string[]>(
    `[...document.querySelectorAll('[role="dialog"] [role="switch"]')]
      .map((el) => el.getAttribute('aria-label') ?? '')
      .filter((name) => name.startsWith('启用 '))
      .map((name) => name.slice('启用 '.length))`
  );
}

// ── S1–S2：Tier A 基线 ─────────────────────────────────────────────────────────

test('[WSE4-S1] 基线：两播种插件 OFF，仅它们报 WEB_SEARCH，目录恰 26 家', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage4();
  try {
    const probe = await requirePluginRow(PLUGIN_ID);
    const collision = await requirePluginRow(COLLISION_PLUGIN_ID);
    expect(probe.state).toBe('PLUGIN_STATE_OFF');
    expect(collision.state).toBe('PLUGIN_STATE_OFF');
    expect(capCount(probe, WEB_SEARCH_CAP)).toBe(1);
    expect(capCount(collision, WEB_SEARCH_CAP)).toBe(1);

    const rows = await listPluginRows();
    for (const row of rows) {
      const caps = Array.isArray(row.capabilities) ? row.capabilities : [];
      expect(Array.isArray(caps)).toBe(true);
      expect(new Set(caps).size).toBe(caps.length);
      if (row.id !== PLUGIN_ID && row.id !== COLLISION_PLUGIN_ID) {
        expect(caps).not.toContain(WEB_SEARCH_CAP);
      }
    }
    // 不是整列恒空的假绿：至少有一行带既有能力。
    expect(
      rows.some((row) => (row.capabilities ?? []).length > 0)
    ).toBe(true);

    const providers = await listWebToolProviders();
    expectAllBuiltins(providers);
    expect(providers.map((item) => item.id)).not.toContain(PLUGIN_PROVIDER_ID);
    for (const item of providers) {
      expect(item.enabled).toBe(false);
      expect(item.order).toBe(0);
    }

    await app.open();
    await openAdminPage(screen, browser, {
      link: '插件列表',
      heading: '插件列表',
      url: '/admin/quota-plugins',
    });
    await expect(
      screen.getByText(String(probe.label), { exact: true }).first()
    ).toBeVisible();
    await expect(
      screen.getByText(String(collision.label), { exact: true }).first()
    ).toBeVisible();
  } finally {
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
  }
});

test('[WSE4-S2] 基线：OFF 插件配置不投影、provider 不可启停', async () => {
  await resetStage4();
  try {
    const before = await listConfigItems();
    const beforeKeys = new Set(before.map((item) => item.key));
    const pluginKeys = [
      PLUGIN_SECRET_KEY,
      PLUGIN_BASE_KEY,
      PLUGIN_MODE_KEY,
      'E2E_COLLISION_API_KEY',
      'E2E_COLLISION_BASE_URL',
      'E2E_COLLISION_MODE',
    ];
    for (const key of pluginKeys) {
      expect(beforeKeys.has(key)).toBe(false);
    }
    expect(
      before.some(
        (item) => item.pluginId === PLUGIN_ID || item.pluginId === COLLISION_PLUGIN_ID
      )
    ).toBe(false);

    const reply = await adminRawFetch('SetWebToolProviderState', {
      id: PLUGIN_PROVIDER_ID,
      enabled: true,
    });
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.status).toBeLessThan(500);
    expect(reply.headers[ADMIN_ERROR_HEADER] ?? '').toContain(
      'WEB_TOOL_PROVIDER_UNKNOWN'
    );
    expect(reply.body).not.toContain('"ok":true');
    expect(reply.body).not.toContain('"ok": true');

    expectAllBuiltins(await listWebToolProviders());
    const afterKeys = new Set(
      (await listConfigItems()).map((item) => item.key)
    );
    expect(afterKeys).toEqual(beforeKeys);
  } finally {
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
  }
});

// ── S3–S4：能力与配置投影 ──────────────────────────────────────────────────────

test('[WSE4-S3] ListPlugins 报 PLUGIN_CAPABILITY_WEB_SEARCH 与启用', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage4();
  try {
    const beforeRows = await listPluginRows();
    const enable = await setPluginStateWire(PLUGIN_ID, 'PLUGIN_STATE_ACTIVE');
    expect(
      enable.ok === true || enable.plugin?.state === 'PLUGIN_STATE_ACTIVE'
    ).toBe(true);

    const afterRows = await listPluginRows();
    const probe = afterRows.find((row) => row.id === PLUGIN_ID);
    expect(probe).toBeDefined();
    expect(probe?.state).toBe('PLUGIN_STATE_ACTIVE');
    expect(capCount(probe as PluginWire, WEB_SEARCH_CAP)).toBe(1);
    expect(String(probe?.label ?? '').length).toBeGreaterThan(0);

    const webTools = afterRows.find((row) => row.id === WEB_TOOLS_PLUGIN_ID);
    expect(webTools).toBeDefined();
    expect(capCount(webTools as PluginWire, WEB_SEARCH_CAP)).toBe(0);

    // 除合成插件一行外，其他行的能力集合与启用前逐行一致。
    const beforeById = new Map(
      beforeRows.map((row) => [row.id, [...(row.capabilities ?? [])].sort()])
    );
    for (const row of afterRows) {
      if (row.id === PLUGIN_ID) continue;
      expect([...(row.capabilities ?? [])].sort()).toEqual(beforeById.get(row.id));
    }

    await app.open();
    await openAdminPage(screen, browser, {
      link: '插件列表',
      heading: '插件列表',
      url: '/admin/quota-plugins',
    });
    const label = String(probe?.label);
    const row = screen.getByRole('listitem', { name: `插件 ${label}` });
    await expect(row).toBeVisible();
    await expect(
      row.getByRole('button', { name: `${label} 的插件设置` })
    ).toBeVisible();
  } finally {
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
  }
});

test('[WSE4-S4] 插件配置项进 ListConfig：secret 只写不读、非 secret 可读', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage4();
  const fake = await startPluginFake();
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(fake);

    const items = await listConfigItems();
    const secretItem = items.find((item) => item.key === PLUGIN_SECRET_KEY);
    const baseItem = items.find((item) => item.key === PLUGIN_BASE_KEY);
    const modeItem = items.find((item) => item.key === PLUGIN_MODE_KEY);
    expect(secretItem).toBeDefined();
    expect(baseItem).toBeDefined();
    expect(modeItem).toBeDefined();

    expect(secretItem?.label).toBe('E2E 搜索密钥');
    expect(baseItem?.label).toBe('E2E 搜索地址');
    expect(modeItem?.label).toBe('E2E 搜索模式');
    for (const item of [secretItem, baseItem, modeItem]) {
      expect(item?.pluginId).toBe(PLUGIN_ID);
    }

    expect(secretItem?.secret).toBe(true);
    expect(secretItem?.hasValue).toBe(true);
    expect(secretItem?.value ?? '').toBe('');

    expect(baseItem?.secret).not.toBe(true);
    expect(baseItem?.value).toBe(fake.origin);
    expect(baseItem?.hasValue).toBe(true);
    expect(modeItem?.secret).not.toBe(true);
    expect(modeItem?.value).toBe('ok');

    expect(JSON.stringify(items)).not.toContain(SECRET_PLUGIN);
    expect(JSON.stringify(await listPluginRows())).not.toContain(SECRET_PLUGIN);

    const probeRow = await requirePluginRow(PLUGIN_ID);
    const dialog = await openPluginSettings(
      app,
      screen,
      browser,
      String(probeRow.label)
    );
    await expect(dialog.getByText('E2E 搜索密钥', { exact: true })).toBeVisible();
    await expect(dialog.getByText('E2E 搜索地址', { exact: true })).toBeVisible();
    await expect(dialog.getByText('E2E 搜索模式', { exact: true })).toBeVisible();
    const dialogText = (await dialog.textContent()) ?? '';
    expect(dialogText).not.toContain(SECRET_PLUGIN);
    // 非 secret 值在面板可见（文本或输入格值）；secret 不以输入格/文本回显明文。
    const inputValues = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('[role="dialog"] input, [role="dialog"] textarea')]
        .map((el) => el.value ?? '')`
    );
    expect(
      dialogText.includes(fake.origin) ||
        inputValues.some((value) => value.includes(fake.origin))
    ).toBe(true);
    expect(inputValues.some((value) => value.includes(SECRET_PLUGIN))).toBe(false);

    await clearConfigKey(PLUGIN_SECRET_KEY);
    await clearConfigKey(PLUGIN_BASE_KEY);
    const afterItems = await listConfigItems();
    const secretAfter = afterItems.find((item) => item.key === PLUGIN_SECRET_KEY);
    const baseAfter = afterItems.find((item) => item.key === PLUGIN_BASE_KEY);
    expect(secretAfter?.hasValue).not.toBe(true);
    expect(baseAfter).toBeDefined();
    expect(
      baseAfter?.value === 'http://127.0.0.1:1' || baseAfter?.source !== 'database'
    ).toBe(true);
  } finally {
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await fake.close();
  }
});

// ── S5–S6：运行时隔离与注入 ────────────────────────────────────────────────────

test('[WSE4-S5] host.config.get 运行时隔离：secret 读回 null、非 secret 读回写入值', async () => {
  await resetStage4();
  const fake = await startPluginFake();
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(fake);
    await setWebToolProviderState(PLUGIN_PROVIDER_ID, {
      enabled: true,
      aggregate: true,
    });
    const providers = await listWebToolProviders();
    for (const item of providers) {
      if (item.id !== PLUGIN_PROVIDER_ID) {
        expect(item.enabled).toBe(false);
      }
    }

    const init = await openLegacyMcpSession('web');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);
    const full = resultFullText(result);
    expect(full).toContain('secretRead=null');
    expect(full).toContain(`baseRead=${fake.origin}`);
    expect(full).not.toContain(SECRET_PLUGIN);
  } finally {
    await disableProviderQuietly(PLUGIN_PROVIDER_ID);
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await fake.close();
  }
});

test('[WSE4-S6] 经插件调用假上游：宿主按 auth 注入密钥、结果归一、响应与日志无明文', async () => {
  await resetStage4();
  const fake = await startPluginFake();
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(fake);
    await setWebToolProviderState(PLUGIN_PROVIDER_ID, {
      enabled: true,
      aggregate: true,
    });

    const init = await openLegacyMcpSession('web');
    const hitsBefore = fake.hits.length;
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);

    const entries = firstQueryResults(result).results ?? [];
    expect(entries.map((entry) => entry.url)).toEqual([P1.url, P2.url]);
    expect(entries.map((entry) => entry.title)).toEqual([P1.title, P2.title]);
    const full = resultFullText(result);
    expect(full).toContain('secretRead=null');

    expect(fake.hits.length - hitsBefore).toBe(1);
    const hit = fake.hits[hitsBefore];
    expect(hit.method).toBe('POST');
    expect(hit.path).toBe('/search');
    const body = JSON.parse(hit.body) as { q?: string; numResults?: number };
    expect(body.q).toBe(QUERY);
    expect(body.numResults).toBe(5);
    expect(hit.headers['x-api-key']).toBe(SECRET_PLUGIN);
    const secretSpots = [
      ...Object.values(hit.headers),
      ...Object.values(hit.query),
      hit.body,
    ].filter((value) => value.includes(SECRET_PLUGIN)).length;
    expect(secretSpots).toBe(1);

    expect(full).not.toContain(SECRET_PLUGIN);
    expect(serverLogText()).not.toContain(SECRET_PLUGIN);
  } finally {
    await disableProviderQuietly(PLUGIN_PROVIDER_ID);
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await fake.close();
  }
});

// ── S7–S8：调度门控与失败隔离 ──────────────────────────────────────────────────

test('[WSE4-S7] 插件 provider 默认不参与调用，启停/聚合门控生效', async () => {
  await resetStage4();
  const pluginFake = await startPluginFake();
  const searxng = await startFakeSearxngSource([A1, A2, A3]);
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(pluginFake);
    await setConfigValue(KEY_SEARXNG_URL, searxng.url);
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');

    await setWebToolProviderState('searxng', { enabled: true });
    let probe = providerById(await listWebToolProviders(), PLUGIN_PROVIDER_ID);
    expect(probe.enabled).toBe(false);
    expect(probe.order).toBe(0);

    const init = await openLegacyMcpSession('web');
    const sessionId = init.session.sessionId;
    const search = (): ReturnType<typeof callTool> =>
      callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });

    const a0 = searxng.hits.length;
    const p0 = pluginFake.hits.length;
    const first = await search();
    expect(first.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(a0);
    expect(pluginFake.hits.length).toBe(p0);
    expect(urlsOf(first)).toContain(A1.url);

    await setWebToolProviderState(PLUGIN_PROVIDER_ID, { enabled: true });
    probe = providerById(await listWebToolProviders(), PLUGIN_PROVIDER_ID);
    expect(probe.enabled).toBe(true);
    expect(probe.aggregate).toBe(true);
    expect(probe.order).toBe(2);
    expect(providerById(await listWebToolProviders(), 'searxng').order).toBe(1);

    const a1 = searxng.hits.length;
    const p1 = pluginFake.hits.length;
    const second = await search();
    expect(second.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(a1);
    expect(pluginFake.hits.length).toBeGreaterThan(p1);
    expect(urlsOf(second)).toEqual([A1.url, A2.url, A3.url, P1.url, P2.url]);

    await setWebToolProviderState(PLUGIN_PROVIDER_ID, { aggregate: false });
    probe = providerById(await listWebToolProviders(), PLUGIN_PROVIDER_ID);
    expect(probe.enabled).toBe(true);
    expect(probe.aggregate).toBe(false);
    expect(probe.order).toBe(2);

    const a2 = searxng.hits.length;
    const p2 = pluginFake.hits.length;
    const third = await search();
    expect(third.isError).not.toBe(true);
    expect(pluginFake.hits.length).toBe(p2);
    expect(searxng.hits.length).toBeGreaterThan(a2);
    expect(urlsOf(third)).not.toContain(P1.url);
    expect(urlsOf(third)).not.toContain(P2.url);
    expect(init.session.sessionId).toBe(sessionId);
  } finally {
    await disableProviderQuietly(PLUGIN_PROVIDER_ID);
    await disableProviderQuietly('searxng');
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await Promise.all([pluginFake.close(), searxng.close()]);
  }
});

test('[WSE4-S8] 插件失败隔离与错误脱敏', async () => {
  await resetStage4();
  const pluginFake = await startPluginFake();
  const searxng = await startFakeSearxngSource([A1, A2, A3]);
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(pluginFake);
    await setConfigValue(KEY_SEARXNG_URL, searxng.url);
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');

    // 段 1：插件在 fetch 前抛错，聚合内有甲源 → 甲源结果不被拖垮。
    await setConfigValue(PLUGIN_MODE_KEY, 'fail');
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState(PLUGIN_PROVIDER_ID, {
      enabled: true,
      aggregate: true,
    });
    const p0 = pluginFake.hits.length;
    const seg1 = await callTool(
      (await openLegacyMcpSession('web')).session,
      'web_search',
      { query: QUERY, numResults: 5 }
    );
    expect(seg1.isError).not.toBe(true);
    const full1 = resultFullText(seg1);
    expect(full1).toContain(A1.url);
    expect(full1).not.toContain(P1.url);
    expect(full1).not.toContain(P2.url);
    expect(pluginFake.hits.length).toBe(p0);
    expect(full1).not.toContain(SECRET_PLUGIN);

    // 段 2：插件 sole provider 且抛错 → 明确错误，无密钥、无 QUERY 回显。
    await setWebToolProviderState('searxng', { enabled: false });
    const seg2 = await callTool(
      (await openLegacyMcpSession('web')).session,
      'web_search',
      { query: QUERY, numResults: 5 }
    );
    expect(seg2.isError).toBe(true);
    expect(resultText(seg2).trim().length).toBeGreaterThan(0);
    const full2 = resultFullText(seg2);
    expect(full2).not.toContain(SECRET_PLUGIN);
    const structured2 = structuredContentOf(seg2) as {
      queries?: Array<{ error?: string }>;
    } | null;
    const err2 = String(structured2?.queries?.[0]?.error ?? '');
    expect(err2.length).toBeGreaterThan(0);
    expect(err2).not.toContain(QUERY);
    expect(err2).not.toContain(SECRET_PLUGIN);
    expect(serverLogText()).not.toContain(SECRET_PLUGIN);

    // 段 3：插件上游 500、sole provider → 错误含 500 且脱敏。
    await setConfigValue(PLUGIN_MODE_KEY, 'ok');
    pluginFake.setMode('http500');
    const p2 = pluginFake.hits.length;
    const seg3 = await callTool(
      (await openLegacyMcpSession('web')).session,
      'web_search',
      { query: QUERY, numResults: 5 }
    );
    expect(pluginFake.hits.length - p2).toBe(1);
    expect(seg3.isError).toBe(true);
    const full3 = resultFullText(seg3);
    expect(full3).toContain('500');
    expect(full3).not.toContain(SECRET_PLUGIN);
    expect(serverLogText()).not.toContain(SECRET_PLUGIN);
  } finally {
    await disableProviderQuietly(PLUGIN_PROVIDER_ID);
    await disableProviderQuietly('searxng');
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await Promise.all([pluginFake.close(), searxng.close()]);
  }
});

// ── S9：面板搜索源含插件行 ─────────────────────────────────────────────────────

test('[WSE4-S9] 面板「搜索源」含插件行，开关操作与刷新保持，停用插件回落 26 行', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage4();
  const pluginFake = await startPluginFake();
  try {
    await ensureProbePluginActive();
    await writeProbeKeys(pluginFake);

    const providersBefore = await listWebToolProviders();
    expect(providersBefore).toHaveLength(27);
    const probeLabel = String(
      providerById(providersBefore, PLUGIN_PROVIDER_ID).label
    );
    expect(probeLabel).toBe(PLUGIN_PROVIDER_LABEL);
    const webToolsLabel = await webToolsPluginLabel();

    const dialog = await openPluginSettings(app, screen, browser, webToolsLabel);
    await markPage(browser);

    await expect(
      dialog.getByText(probeLabel, { exact: true }).first()
    ).toBeVisible();
    await expect(enableSwitch(dialog, probeLabel)).toBeVisible();
    await expect(aggregateSwitch(dialog, probeLabel)).toBeVisible();
    await expect(enableSwitch(dialog, probeLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(aggregateSwitch(dialog, probeLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(upButton(dialog, probeLabel)).toBeDisabled();
    await expect(downButton(dialog, probeLabel)).toBeDisabled();
    const domLabels = await enabledSwitchDomLabels(browser);
    expect(domLabels).toHaveLength(27);
    expect(domLabels).toEqual(
      providersBefore.map((item) => String(item.label))
    );

    // 开启插件 provider：UI 变、服务端同步变、无整页重载。
    await enableSwitch(dialog, probeLabel).click();
    await expect(enableSwitch(dialog, probeLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(aggregateSwitch(dialog, probeLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    let probe = providerById(await listWebToolProviders(), PLUGIN_PROVIDER_ID);
    expect(probe.enabled).toBe(true);
    expect(probe.order).toBe(1);
    expect(probe.aggregate).toBe(true);
    expect(
      (await listWebToolProviders())
        .filter((item) => item.enabled === true)
        .map((item) => item.id)
    ).toEqual([PLUGIN_PROVIDER_ID]);
    expect(await configItemByKey(LEGACY_SEARCH_PROVIDERS_KEY)).toBeUndefined();
    await expectSamePage(browser);

    // 整页刷新后重开：状态在服务端。
    await browser.reload();
    const reopened = await reopenPluginSettings(screen, browser, webToolsLabel);
    await expect(enableSwitch(reopened, probeLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(aggregateSwitch(reopened, probeLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );

    // 关闭插件 provider。
    await enableSwitch(reopened, probeLabel).click();
    await expect(enableSwitch(reopened, probeLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    probe = providerById(await listWebToolProviders(), PLUGIN_PROVIDER_ID);
    expect(probe.enabled).toBe(false);
    expect(probe.order).toBe(0);
    expect(probe.aggregate).toBe(false);
    expect(
      (await listWebToolProviders()).filter((item) => item.enabled === true)
    ).toEqual([]);

    // 停用插件：目录回落 26 家、弹框行消失。
    await setPluginStateWire(PLUGIN_ID, 'PLUGIN_STATE_OFF');
    expectAllBuiltins(await listWebToolProviders());
    await browser.reload();
    const afterOff = await reopenPluginSettings(screen, browser, webToolsLabel);
    const domLabelsAfterOff = await enabledSwitchDomLabels(browser);
    expect(domLabelsAfterOff).toHaveLength(26);
    expect(domLabelsAfterOff).not.toContain(probeLabel);
    expect((await afterOff.textContent()) ?? '').not.toContain(probeLabel);

    // 插件已 OFF：其 provider 不在目录里，RPC 启用须被拒，不得再调度已停用插件的假上游。
    let enableAfterOffError = '';
    try {
      await setWebToolProviderState(PLUGIN_PROVIDER_ID, { enabled: true });
    } catch (error) {
      enableAfterOffError = String(error);
    }
    expect(enableAfterOffError.length).toBeGreaterThan(0);
    expectAllBuiltins(await listWebToolProviders());
    const hitsBefore = pluginFake.hits.length;
    const init = await openLegacyMcpSession('web');
    if ((await listToolNames(init.session)).includes('web_search')) {
      await callTool(init.session, 'web_search', {
        query: QUERY,
        numResults: 5,
      });
    }
    expect(pluginFake.hits.length).toBe(hitsBefore);
  } finally {
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await pluginFake.close();
  }
});

// ── S10：provider id 冲突不注册、不覆盖 ────────────────────────────────────────

test('[WSE4-S10] provider id 与内置冲突时不注册、不覆盖', async () => {
  await resetStage4();
  const tavilyFake = await startFakeTavilySource();
  try {
    const builtinTavilyLabel = String(
      providerById(await listWebToolProviders(), 'tavily').label
    );

    await setConfigValue(KEY_TAVILY_BASE_URL, tavilyFake.origin);
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);

    // ok:false 是契约响应面；若实现回非 2xx，adminRpc 抛错也收进同一证据面，
    // 后续断言（message 含双 id）仍须成立才不算误绿。
    let enable: { ok?: boolean; message?: string };
    try {
      enable = await setPluginStateWire(
        COLLISION_PLUGIN_ID,
        'PLUGIN_STATE_ACTIVE'
      );
    } catch (error) {
      enable = { ok: false, message: String(error) };
    }
    // proto3 JSON 省略 false：拒绝响应里 ok 可能缺失，只钉「不为 true」。
    expect(enable.ok).not.toBe(true);
    const message = String(enable.message ?? '');
    expect(message.length).toBeGreaterThan(0);
    expect(message).toContain(COLLISION_PLUGIN_ID);
    expect(message).toContain('tavily');

    const providers = await listWebToolProviders();
    const tavilyRows = providers.filter((item) => item.id === 'tavily');
    expect(tavilyRows).toHaveLength(1);
    expect(tavilyRows[0].label).toBe(builtinTavilyLabel);
    expectAllBuiltins(providers);

    await setWebToolProviderState('tavily', { enabled: true });
    const tavily0 = tavilyFake.hits.length;
    const result = await callTool(
      (await openLegacyMcpSession('web')).session,
      'web_search',
      { query: QUERY, numResults: 5 }
    );
    expect(tavilyFake.hits.length - tavily0).toBeGreaterThanOrEqual(1);
    expect(resultFullText(result)).toContain('https://tavily.example.com/one');

    const collisionRow = await requirePluginRow(COLLISION_PLUGIN_ID);
    expect(collisionRow.state).not.toBe('PLUGIN_STATE_ACTIVE');

    const logLines = serverLogText().split('\n');
    const idx = logLines.findIndex((line) =>
      line.includes(COLLISION_PLUGIN_ID)
    );
    expect(idx).toBeGreaterThanOrEqual(0);
    const window = logLines
      .slice(Math.max(0, idx - 2), idx + 3)
      .join('\n');
    expect(window).toContain('tavily');
  } finally {
    await disableProviderQuietly('tavily');
    await clearStage4ConfigQuietly();
    await restoreProbePluginOffQuietly();
    await tavilyFake.close();
  }
  // 收尾复原后再读一次：冲突残留不占行（此时假源已关，只读目录）。
  expectAllBuiltins(await listWebToolProviders());
});
