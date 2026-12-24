// tests/panel-web-search-stage3.e2e.ts — web 搜索多供应商阶段 3 的黑盒 E2E。
//
// 严格按 e2e/tests/web-search-stage3-cases.md 的 WSE3-S1..S14 实现：真实入口是
// admin RPC（ListWebToolProviders / SetWebToolProviderState / SetWebToolProviderOrder）、
// /mcp/web 的旧版 MCP 会话与真实浏览器面板；假上游全是测试进程内 http server。
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expectSamePage, markPage, openAdminPage, waitUntil } from './panel.ts';
import {
  ADMIN_ERROR_HEADER,
  LEGACY_SEARCH_PROVIDERS_KEY,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  WEB_TOOLS_PLUGIN_ID,
  adminRawFetch,
  callTool,
  configItemByKey,
  firstQueryResults,
  listConfigItems,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  setConfigValue,
} from './panel-web-tools.ts';
import {
  KEY_OLLAMA_URL,
  ALL_PROJECTED_PROVIDER_IDS,
  DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
  clearStage3ConfigQuietly,
  disableAllWebToolProviders,
  ensurePublicGateway,
  linkBarrier,
  listWebToolProviders,
  listWebToolProviderTemplates,
  rpcAddWebToolProvider,
  rpcRemoveWebToolProvider,
  serverLogText,
  setWebToolProviderOrder,
  setWebToolProviderState,
  startFakeOllamaSource,
  startFakeSearxngSource,
  type FakeSearchSource,
  type WebToolProviderWire,
} from './panel-web-search.ts';

const QUERY = 'agentfacade e2e websearch stage3 合成查询';
const SECRET_TAVILY = 'sk-TESTONLY-WSEARCH-STAGE3-TAVILY'; // privacy:allow — 编造的样例
const BARRIER_TIMEOUT_MS = 4000;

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
const B1 = {
  title: 'E2E 乙源-结果一',
  url: 'https://search-b.example.com/one',
  content: '合成摘要乙一',
};
const B2 = {
  title: 'E2E 乙源-共享 URL 副本',
  url: 'https://shared.example.com/dup',
  content: '乙源也返回同一个 URL',
};
const B3 = {
  title: 'E2E 乙源-被屏蔽域',
  url: 'https://blocked.example.com/y',
  content: '乙源里应被域过滤掉',
};

// ── 共用断言与铺底 ────────────────────────────────────────────────────────────

async function resetStage3(): Promise<void> {
  await ensurePublicGateway();
  await clearStage3ConfigQuietly();
  // 规范基线必须是全禁用：clear 只恢复 fresh 默认六源（启用且占 order 1..6），
  // 会污染本文件全部序/集合断言；RPC 禁用全部后启停经 RPC 自然长出（且不复活）。
  await disableAllWebToolProviders();
  // §1.2：web-tools 必须已启用（wire 上 PLUGIN_STATE_ACTIVE），否则环境未就绪直接红。
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  expect(row).toBeDefined();
  expect(row?.state).toBe('PLUGIN_STATE_ACTIVE');
}

function providerById(
  providers: WebToolProviderWire[],
  id: string
): WebToolProviderWire {
  const found = providers.find((item) => item.id === id);
  expect(found).toBeDefined();
  return found as WebToolProviderWire;
}

/** 全集通用口径：已启用段按 order 1..N 升序在前，未启用项 order===0 且 aggregate===false。 */
function expectProviderInvariants(providers: WebToolProviderWire[]): void {
  const enabled = providers.filter((item) => item.enabled === true);
  expect(providers.slice(0, enabled.length).every((item) => item.enabled === true)).toBe(
    true
  );
  expect(enabled.map((item) => item.order)).toEqual(
    enabled.map((_, index) => index + 1)
  );
  for (const item of providers) {
    if (item.enabled === true) continue;
    expect(item.order).toBe(0);
    expect(item.aggregate).toBe(false);
  }
}

/** 启用中的搜索源集合（按 order）：状态只在表里，这里由 ListWebToolProviders 派生同形字符串。 */
async function searchProvidersConfigValue(): Promise<string> {
  const providers = await listWebToolProviders();
  return providers
    .filter((item) => item.enabled === true)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((item) => String(item.id))
    .join(',');
}

async function startTwoSources(): Promise<{
  searxng: FakeSearchSource;
  ollama: FakeSearchSource;
}> {
  const [searxng, ollama] = await Promise.all([
    startFakeSearxngSource([A1, A2, A3]),
    startFakeOllamaSource([B1, B2, B3]),
  ]);
  // 地址以 SetConfig 铺底（本地假上游无需任何私网开关，provider 基址无门禁）；启停一律走本阶段 RPC。
  await setConfigValue(KEY_SEARXNG_URL, searxng.url);
  await setConfigValue(KEY_OLLAMA_URL, ollama.url);
  return { searxng, ollama };
}

function urlsOf(result: Awaited<ReturnType<typeof callTool>>): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.url ?? '')
  );
}

function sharedEntry(result: Awaited<ReturnType<typeof callTool>>) {
  return (firstQueryResults(result).results ?? []).find(
    (entry) => entry.url === A2.url
  );
}

// ── 面板弹框零件 ──────────────────────────────────────────────────────────────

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

async function webToolsPluginLabel(): Promise<string> {
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  return row?.label || WEB_TOOLS_PLUGIN_ID;
}

async function openWebToolsSettings(
  app: { open(): Promise<void> },
  screen: Screen,
  browser: Browser
): Promise<Locator> {
  const label = await webToolsPluginLabel();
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

/** 整页刷新后不重新登录（令牌留在浏览器里），只重新打开插件设置弹框。 */
async function reopenWebToolsSettings(
  screen: Screen,
  browser: Browser
): Promise<Locator> {
  const label = await webToolsPluginLabel();
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: `${label} 的插件设置` }).click();
  const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
  await expect(dialog).toBeVisible();
  return dialog;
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

/** 插件设置弹框里某个配置项的那一行（按可见标题精确匹配，同阶段 5B 口径）。 */
function configItemRow(dialog: Locator, screen: Screen, title: string): Locator {
  return dialog
    .getByRole('row')
    .filter({ has: screen.getByText(title, { exact: true }) });
}

/** 通过配置表格的「改 → 弹框填值 → 保存」改一个文本项（同阶段 5B 的 saveTextConfigViaUi）。 */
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

async function labelByIdFromList(): Promise<Map<string, string>> {
  const providers = await listWebToolProviders();
  const map = new Map<string, string>();
  for (const item of providers) map.set(String(item.id), String(item.label));
  return map;
}

/** 模板目录的 label 索引：未添加模板的行不存在于主列表，UI 定位要用它的模板 label。 */
async function labelByIdFromTemplates(): Promise<Map<string, string>> {
  const templates = await listWebToolProviderTemplates();
  const map = new Map<string, string>();
  for (const item of templates) map.set(String(item.id), String(item.label));
  return map;
}

// ── S1..S5：管理面 RPC ────────────────────────────────────────────────────────

test('[WSE3-S1] ListWebToolProviders 只回已添加行、模板目录回全集与字段口径', async () => {
  await resetStage3();
  try {
    const first = await listWebToolProviders();
    const second = await listWebToolProviders();

    expect(Array.isArray(first)).toBe(true);
    // resetStage3 基线：clear 回默认六行 + 全禁用 → 主列表恰好默认六个已添加行（全部停用），
    // 不是全部 26 家模板；未添加模板（searxng/ollama/tavily 等）只在模板目录里。
    const ids = first.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ids)).toEqual(new Set<string>([...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS]));
    expect(ids).not.toContain('http');
    expect(ids).not.toContain('searxng');
    expectProviderInvariants(first);

    const templates = await listWebToolProviderTemplates();
    const templateIds = templates.map((item) => item.id);
    expect(templateIds).toHaveLength(26);
    expect(new Set(templateIds).size).toBe(26);
    expect(new Set(templateIds)).toEqual(new Set(ALL_PROJECTED_PROVIDER_IDS));
    expect(templateIds).not.toContain('http');
    // 默认六行同时出现在模板目录（已添加的模板仍是可选模板全集的一员）。
    for (const id of DEFAULT_ENABLED_SEARCH_PROVIDER_IDS) {
      expect(templateIds).toContain(id);
    }

    for (const item of first) {
      expect(String(item.label ?? '').length).toBeGreaterThan(0);
      expect(Array.isArray(item.capabilities)).toBe(true);
      const caps = item.capabilities ?? [];
      for (const cap of caps) {
        expect(typeof cap).toBe('string');
        expect(cap.length).toBeGreaterThan(0);
      }
      expect(new Set(caps).size).toBe(caps.length);
      expect(item.enabled).toBe(false);
      expect(item.aggregate).toBe(false);
      expect(item.order).toBe(0);
    }
    for (const item of templates) {
      expect(String(item.label ?? '').length).toBeGreaterThan(0);
      expect(Array.isArray(item.capabilities)).toBe(true);
      const caps = item.capabilities ?? [];
      expect(new Set(caps).size).toBe(caps.length);
      // 模板不是状态行：不得携带 enabled/aggregate/order 语义字段的肯定值。
      expect(item.enabled).not.toBe(true);
      expect(item.aggregate).not.toBe(true);
      expect(item.order ?? 0).toBe(0);
    }

    expect(second).toEqual(first);
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S2] SetWebToolProviderState 启停/聚合与配置同步', async () => {
  await resetStage3();
  try {
    const step1 = await setWebToolProviderState('searxng', { enabled: true });
    expect(step1.ok).toBe(true);
    let providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    let searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.order).toBe(1);
    expect(searxng.aggregate).toBe(true);
    expect(
      providers.filter((item) => item.id !== 'searxng').every((item) => !item.enabled)
    ).toBe(true);
    expect(await searchProvidersConfigValue()).toBe('searxng');

    const step2 = await setWebToolProviderState('ollama', { enabled: true });
    expect(step2.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    const ollama2 = providerById(providers, 'ollama');
    expect(ollama2.enabled).toBe(true);
    expect(ollama2.order).toBe(2);
    expect(ollama2.aggregate).toBe(true);
    expect(providerById(providers, 'searxng').order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    const step3 = await setWebToolProviderState('ollama', { aggregate: false });
    expect(step3.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    const ollama3 = providerById(providers, 'ollama');
    expect(ollama3.enabled).toBe(true);
    expect(ollama3.aggregate).toBe(false);
    expect(ollama3.order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    const step4 = await setWebToolProviderState('searxng', { enabled: false });
    expect(step4.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(false);
    expect(searxng.order).toBe(0);
    expect(searxng.aggregate).toBe(false);
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('ollama');

    // re-enable 后聚合仍为 false（disable 已清掉聚合，不自动恢复）。
    const step5 = await setWebToolProviderState('searxng', { enabled: true });
    expect(step5.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.order).toBe(2);
    expect(searxng.aggregate).toBe(false);
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');

    const step6 = await setWebToolProviderState('searxng', { enabled: false });
    expect(step6.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(false);
    expect(searxng.order).toBe(0);
    expect(searxng.aggregate).toBe(false);
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('ollama');

    const step7 = await setWebToolProviderState('ollama', { enabled: false });
    expect(step7.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    for (const item of providers) {
      expect(item.enabled).toBe(false);
      expect(item.aggregate).toBe(false);
      expect(item.order).toBe(0);
    }
    expect(await searchProvidersConfigValue()).toBe('');
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S3] SetWebToolProviderState 未知/空 id 被拒', async () => {
  await resetStage3();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });
    const before = await listWebToolProviders();
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    for (const badId of ['no-such-provider', '']) {
      const reply = await adminRawFetch('SetWebToolProviderState', {
        id: badId,
        enabled: true,
      });
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.status).toBeLessThan(500);
      expect(reply.headers[ADMIN_ERROR_HEADER] ?? '').toContain(
        'WEB_TOOL_PROVIDER_UNKNOWN'
      );
      expect(reply.body).not.toContain('"ok":true');
      expect(reply.body).not.toContain('"ok": true');

      const after = await listWebToolProviders();
      expect(after).toEqual(before);
      expect(await searchProvidersConfigValue()).toBe('searxng,ollama');
    }
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S15] Add/Remove/SetState 对未添加模板的契约：NOT_ADDED 不复活、重复 ADD 已添加、Remove 重排行', async () => {
  await resetStage3();
  try {
    const expectRawError = async (
      method: string,
      body: Record<string, unknown>,
      code: string
    ): Promise<void> => {
      const reply = await adminRawFetch(method, body);
      expect(reply.status, `${method}(${JSON.stringify(body)}) 应 4xx：${reply.body.slice(0, 200)}`).toBeGreaterThanOrEqual(400);
      expect(reply.status).toBeLessThan(500);
      expect(reply.headers[ADMIN_ERROR_HEADER] ?? '').toContain(code);
      expect(reply.body).not.toContain('"ok":true');
      expect(reply.body).not.toContain('"ok": true');
    };
    const idsOf = async (): Promise<string[]> =>
      (await listWebToolProviders()).map((item) => String(item.id));

    // 基线：searxng/ollama 未添加，只在模板目录里。
    expect(await idsOf()).not.toContain('searxng');
    expect((await listWebToolProviderTemplates()).map((t) => t.id)).toContain('searxng');

    // SetState 未添加模板 → NOT_ADDED，且不得复活出行。
    await expectRawError('SetWebToolProviderState', { id: 'searxng', enabled: true }, 'WEB_TOOL_PROVIDER_NOT_ADDED');
    expect(await idsOf()).not.toContain('searxng');
    // Remove 未添加 → NOT_ADDED。
    await expectRawError('RemoveWebToolProvider', { id: 'searxng' }, 'WEB_TOOL_PROVIDER_NOT_ADDED');
    // Add 未知 id → UNKNOWN。
    await expectRawError('AddWebToolProvider', { id: 'no-such-provider' }, 'WEB_TOOL_PROVIDER_UNKNOWN');

    // Add 落行：enabled=true、aggregate=true、排末尾（基线全禁用 → order 1）。
    const added = await rpcAddWebToolProvider('searxng');
    expect(added.ok).toBe(true);
    let providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    let searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.aggregate).toBe(true);
    expect(searxng.order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('searxng');

    // 重复 Add → ALREADY_ADDED，状态不变。
    await expectRawError('AddWebToolProvider', { id: 'searxng' }, 'WEB_TOOL_PROVIDER_ALREADY_ADDED');
    providers = await listWebToolProviders();
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.order).toBe(1);

    // 停用行仍留在列表里（disabled/order 0/aggregate false），不是被删回模板。
    await setWebToolProviderState('searxng', { enabled: false });
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(false);
    expect(searxng.aggregate).toBe(false);
    expect(searxng.order).toBe(0);
    expect(await searchProvidersConfigValue()).toBe('');

    // 再启 ollama（order 1）与 searxng（order 2），Remove searxng 后 ollama 重排为 1。
    await setWebToolProviderState('ollama', { enabled: true });
    await setWebToolProviderState('searxng', { enabled: true });
    providers = await listWebToolProviders();
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(providerById(providers, 'searxng').order).toBe(2);
    const removed = await rpcRemoveWebToolProvider('searxng');
    expect(removed.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    expect(providers.map((item) => item.id)).not.toContain('searxng');
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(await searchProvidersConfigValue()).toBe('ollama');
    // 移除后回到模板可选，但 SetState 再次 NOT_ADDED（不得复活）。
    expect((await listWebToolProviderTemplates()).map((t) => t.id)).toContain('searxng');
    await expectRawError('SetWebToolProviderState', { id: 'searxng', enabled: true }, 'WEB_TOOL_PROVIDER_NOT_ADDED');
    expect(providers.map((item) => item.id)).not.toContain('searxng');

    // 重新 Add 回到末尾：enabled+aggregate、order 2。
    await rpcAddWebToolProvider('searxng');
    providers = await listWebToolProviders();
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.aggregate).toBe(true);
    expect(searxng.order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S4] SetWebToolProviderOrder 合法重排', async () => {
  await resetStage3();
  try {
    for (const id of ['searxng', 'ollama', 'exa']) {
      await setWebToolProviderState(id, { enabled: true });
    }

    const reordered = await setWebToolProviderOrder(['exa', 'ollama', 'searxng']);
    expect(reordered.ok).toBe(true);
    let providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    expect(providers.slice(0, 3).map((item) => item.id)).toEqual([
      'exa',
      'ollama',
      'searxng',
    ]);
    expect(providerById(providers, 'exa').order).toBe(1);
    expect(providerById(providers, 'ollama').order).toBe(2);
    expect(providerById(providers, 'searxng').order).toBe(3);
    for (const id of ['exa', 'ollama', 'searxng']) {
      expect(providerById(providers, id).enabled).toBe(true);
    }
    expect(await searchProvidersConfigValue()).toBe('exa,ollama,searxng');

    const restored = await setWebToolProviderOrder(['searxng', 'ollama', 'exa']);
    expect(restored.ok).toBe(true);
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    expect(providers.slice(0, 3).map((item) => item.id)).toEqual([
      'searxng',
      'ollama',
      'exa',
    ]);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama,exa');
    expect(providers.filter((item) => item.enabled === true)).toHaveLength(3);
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S5] SetWebToolProviderOrder 非法排列被拒', async () => {
  await resetStage3();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });
    const before = await listWebToolProviders();
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    const illegalPermutations: string[][] = [
      ['searxng', 'no-such-provider'],
      ['searxng', 'searxng'],
      ['searxng'],
      ['searxng', 'ollama', 'exa'],
      [],
    ];
    for (const ids of illegalPermutations) {
      const reply = await adminRawFetch('SetWebToolProviderOrder', { ids });
      expect(reply.status).toBe(400);
      expect(reply.headers[ADMIN_ERROR_HEADER] ?? '').toContain(
        'WEB_TOOL_PROVIDER_ORDER_INVALID'
      );
      const after = await listWebToolProviders();
      expect(after).toEqual(before);
      expect(await searchProvidersConfigValue()).toBe('searxng,ollama');
    }
  } finally {
    await clearStage3ConfigQuietly();
  }
});

// ── S6：热生效 ────────────────────────────────────────────────────────────────

test('[WSE3-S6] 热生效：RPC 改聚合后同一会话调度即变', async () => {
  await resetStage3();
  const { searxng, ollama } = await startTwoSources();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });

    const init = await openLegacyMcpSession('web');
    const sessionId = init.session.sessionId;
    expect(sessionId.length).toBeGreaterThan(0);

    const first = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(first.isError).not.toBe(true);
    const a0 = searxng.hits.length;
    const b0 = ollama.hits.length;
    expect(a0).toBeGreaterThanOrEqual(1);
    expect(b0).toBeGreaterThanOrEqual(1);
    expect(urlsOf(first)).toContain(A1.url);
    expect(urlsOf(first)).toContain(B1.url);

    await setWebToolProviderState('ollama', { aggregate: false });
    expect(providerById(await listWebToolProviders(), 'ollama').aggregate).toBe(
      false
    );

    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(second.isError).not.toBe(true);
    const a1 = searxng.hits.length;
    const b1 = ollama.hits.length;
    expect(a1).toBeGreaterThan(a0);
    expect(b1).toBe(b0);
    const secondUrls = urlsOf(second);
    expect(secondUrls).toContain(A1.url);
    expect(secondUrls).toContain(A2.url);
    expect(secondUrls).toContain(A3.url);
    expect(secondUrls).not.toContain(B1.url);
    expect(secondUrls).not.toContain(B3.url);

    await setWebToolProviderState('ollama', { aggregate: true });
    expect(providerById(await listWebToolProviders(), 'ollama').aggregate).toBe(true);

    const third = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(third.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(a1);
    expect(ollama.hits.length).toBeGreaterThan(b1);
    expect(urlsOf(third)).toContain(B1.url);
    expect(init.session.sessionId).toBe(sessionId);
  } finally {
    await clearStage3ConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

// ── S7..S10：面板 ─────────────────────────────────────────────────────────────

test('[WSE3-S7] 面板「搜索源」区域呈现与禁用态', async ({ app, screen, browser }) => {
  await resetStage3();
  try {
    const providers = await listWebToolProviders();
    const dialog = await openWebToolsSettings(app, screen, browser);

    await expect(dialog.getByText('搜索源', { exact: true })).toBeVisible();
    const dialogText = (await dialog.textContent()) ?? '';
    expect(dialogText.indexOf('搜索源')).toBeGreaterThanOrEqual(0);
    // 已删的「Web 搜索源」配置行不再出现在弹框里（状态只在搜索源开关区）。
    expect(dialogText).not.toContain('Web 搜索源');

    for (const item of providers) {
      const label = String(item.label);
      await expect(dialog.getByText(label, { exact: true }).first()).toBeVisible();
      const enable = enableSwitch(dialog, label);
      const aggregate = aggregateSwitch(dialog, label);
      await expect(enable).toBeVisible();
      await expect(aggregate).toBeVisible();
      await expect(upButton(dialog, label)).toBeVisible();
      await expect(downButton(dialog, label)).toBeVisible();
      // 清空态：开关关、聚合开关不可操作、排序按钮禁用。
      await expect(enable).toHaveAttribute('aria-checked', 'false');
      await expect(aggregate).toHaveAttribute('aria-checked', 'false');
      await expect(aggregate).toBeDisabled();
      await expect(upButton(dialog, label)).toBeDisabled();
      await expect(downButton(dialog, label)).toBeDisabled();
    }

    const domLabels = await enabledSwitchDomLabels(browser);
    expect(domLabels).toEqual(providers.map((item) => String(item.label)));

    // 未添加模板不在搜索源区主列表里：SearXNG 只在模板目录中，弹框里没有它的行与开关；
    // 但「添加搜索源」按钮在区头，入口存在。
    const searxngTemplateLabel = (await labelByIdFromTemplates()).get('searxng') as string;
    expect(searxngTemplateLabel.length).toBeGreaterThan(0);
    expect(domLabels).not.toContain(searxngTemplateLabel);
    await expect(dialog.getByRole('switch', { name: `启用 ${searxngTemplateLabel}` })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '添加搜索源' })).toBeVisible();
    // 空态文案已删的旧 hint 不得再出现（webTools.emptyHint 已删除）。
    expect((await dialog.textContent()) ?? '').not.toContain('已实现的搜索源会列在这里');

    // 配置表格仍在（别的配置项照常带「改」按钮）；已删的启用列表键不在 ListConfig 里。
    expect(await configItemByKey(LEGACY_SEARCH_PROVIDERS_KEY)).toBeUndefined();
    await expect(configItemRow(dialog, screen, 'SearXNG 地址')).toBeVisible();
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S8] 面板开关操作、刷新保持与配置项双向同步', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage3();
  try {
    // 新模型：searxng/ollama 先经 Add 成行，再全禁用建「行在、开关关」初态，
    // 之后启停一律走 UI 点击（聚合旗标由 disableAll 的两次写恢复，重新启用即参与聚合）。
    await rpcAddWebToolProvider('searxng');
    await rpcAddWebToolProvider('ollama');
    await disableAllWebToolProviders();
    const labelById = await labelByIdFromList();
    const searxngLabel = labelById.get('searxng') as string;
    const ollamaLabel = labelById.get('ollama') as string;
    const dialog = await openWebToolsSettings(app, screen, browser);

    await markPage(browser);

    await enableSwitch(dialog, searxngLabel).click();
    await expect(enableSwitch(dialog, searxngLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    let providers = await listWebToolProviders();
    let searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(true);
    expect(searxng.order).toBe(1);
    expect(searxng.aggregate).toBe(true);
    expect(await searchProvidersConfigValue()).toBe('searxng');
    await expectSamePage(browser);

    await enableSwitch(dialog, ollamaLabel).click();
    await expect(enableSwitch(dialog, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    providers = await listWebToolProviders();
    const ollamaOn = providerById(providers, 'ollama');
    expect(ollamaOn.enabled).toBe(true);
    expect(ollamaOn.order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    await expect(aggregateSwitch(dialog, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await aggregateSwitch(dialog, ollamaLabel).click();
    await expect(aggregateSwitch(dialog, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    providers = await listWebToolProviders();
    const ollamaAggOff = providerById(providers, 'ollama');
    expect(ollamaAggOff.enabled).toBe(true);
    expect(ollamaAggOff.aggregate).toBe(false);
    expect(ollamaAggOff.order).toBe(2);
    expect(providerById(providers, 'searxng').aggregate).toBe(true);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    // 整页刷新后重进弹框：状态在服务端，不在浏览器本地。
    await browser.reload();
    const reopened = await reopenWebToolsSettings(screen, browser);
    await expect(enableSwitch(reopened, searxngLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(enableSwitch(reopened, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(aggregateSwitch(reopened, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(aggregateSwitch(reopened, searxngLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    providers = await listWebToolProviders();
    expect(providerById(providers, 'searxng').enabled).toBe(true);
    expect(providerById(providers, 'ollama').aggregate).toBe(false);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    // 聚合开关点回 true。
    await aggregateSwitch(reopened, ollamaLabel).click();
    await expect(aggregateSwitch(reopened, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    expect(providerById(await listWebToolProviders(), 'ollama').aggregate).toBe(
      true
    );

    // 反向同步：配置表格已无启用列表项，改走 RPC 把启用集改成仅 ollama，面板刷新后须如实反映。
    await setWebToolProviderState('searxng', { enabled: false });
    await browser.reload();
    const reversed = await reopenWebToolsSettings(screen, browser);
    providers = await listWebToolProviders();
    expect(
      providers.filter((item) => item.enabled === true).map((item) => item.id)
    ).toEqual(['ollama']);
    expect(providerById(providers, 'ollama').order).toBe(1);
    searxng = providerById(providers, 'searxng');
    expect(searxng.enabled).toBe(false);
    expect(searxng.order).toBe(0);
    expect(searxng.aggregate).toBe(false);
    expect(await searchProvidersConfigValue()).toBe('ollama');
    await expect(enableSwitch(reversed, searxngLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(enableSwitch(reversed, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(aggregateSwitch(reversed, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(aggregateSwitch(reversed, searxngLabel)).toBeDisabled();

    // 收尾关闭 ollama，回清空态。
    await enableSwitch(reversed, ollamaLabel).click();
    await expect(enableSwitch(reversed, ollamaLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    providers = await listWebToolProviders();
    expectProviderInvariants(providers);
    for (const item of providers) {
      expect(item.enabled).toBe(false);
      expect(item.aggregate).toBe(false);
      expect(item.order).toBe(0);
    }
    expect(await searchProvidersConfigValue()).toBe('');
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S9] 面板排序按钮操作与刷新保持', async ({ app, screen, browser }) => {
  await resetStage3();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });
    const labelById = await labelByIdFromList();
    const searxngLabel = labelById.get('searxng') as string;
    const ollamaLabel = labelById.get('ollama') as string;
    const exaLabel = labelById.get('exa') as string;
    const dialog = await openWebToolsSettings(app, screen, browser);

    // 初始禁用态：首位无上移、末位无下移；未启用行按钮全禁用。
    await expect(upButton(dialog, searxngLabel)).toBeDisabled();
    await expect(downButton(dialog, ollamaLabel)).toBeDisabled();
    await expect(downButton(dialog, searxngLabel)).toBeEnabled();
    await expect(upButton(dialog, ollamaLabel)).toBeEnabled();
    await expect(upButton(dialog, exaLabel)).toBeDisabled();
    await expect(downButton(dialog, exaLabel)).toBeDisabled();

    await downButton(dialog, searxngLabel).click();
    await waitUntil(async () => {
      const labels = await enabledSwitchDomLabels(browser);
      return labels.indexOf(ollamaLabel) < labels.indexOf(searxngLabel);
    });
    let providers = await listWebToolProviders();
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(providerById(providers, 'searxng').order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');
    await expect(upButton(dialog, ollamaLabel)).toBeDisabled();
    await expect(downButton(dialog, ollamaLabel)).toBeEnabled();
    await expect(downButton(dialog, searxngLabel)).toBeDisabled();

    await upButton(dialog, searxngLabel).click();
    await waitUntil(async () => {
      const labels = await enabledSwitchDomLabels(browser);
      return labels.indexOf(searxngLabel) < labels.indexOf(ollamaLabel);
    });
    providers = await listWebToolProviders();
    expect(providerById(providers, 'searxng').order).toBe(1);
    expect(providerById(providers, 'ollama').order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    // 整页刷新重开后顺序与禁用态保持。
    await browser.reload();
    const reopened = await reopenWebToolsSettings(screen, browser);
    const labels = await enabledSwitchDomLabels(browser);
    expect(labels.indexOf(searxngLabel)).toBeLessThan(labels.indexOf(ollamaLabel));
    await expect(upButton(reopened, searxngLabel)).toBeDisabled();
    await expect(downButton(reopened, ollamaLabel)).toBeDisabled();
    providers = await listWebToolProviders();
    expect(providerById(providers, 'searxng').order).toBe(1);
    expect(providerById(providers, 'ollama').order).toBe(2);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');
  } finally {
    await clearStage3ConfigQuietly();
  }
});

test('[WSE3-S10] 面板 RPC 失败不伪造成功', async ({ app, screen, browser }) => {
  await resetStage3();
  let intercept = true;
  try {
    // 新模型：两源先 Add 成行再全禁用，行在但开关关；被拦截的点击不得伪造成功。
    await rpcAddWebToolProvider('searxng');
    await rpcAddWebToolProvider('ollama');
    await disableAllWebToolProviders();
    const labelById = await labelByIdFromList();
    const searxngLabel = labelById.get('searxng') as string;
    const ollamaLabel = labelById.get('ollama') as string;
    const dialog = await openWebToolsSettings(app, screen, browser);

    // 点击前挂拦截：SetWebToolProviderState 一律回人为失败，且不带 buddy-error 头，
    // 让前端 toast 显示服务端正文 message（钉服务端正文进入 toast）。
    await browser.route('**/SetWebToolProviderState', async (route) => {
      if (!intercept) {
        const response = await route.fetch();
        await route.fulfill({
          status: response.status,
          headers: { ...response.headers },
          body: await response.text(),
        });
        return;
      }
      await route.fulfill({
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: 'failed_precondition',
          message: 'e2e forced provider state failure',
        }),
      });
    });

    await enableSwitch(dialog, searxngLabel).click();
    await expect(
      screen.getByText(/e2e forced provider state failure/)
    ).toBeVisible();
    intercept = false;

    // 开关不伪造成功：停回 false；弹框与其它控件仍可用。
    await expect(enableSwitch(dialog, searxngLabel)).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await expect(dialog).toBeVisible();
    await expect(enableSwitch(dialog, ollamaLabel)).toBeVisible();
    await expect(enableSwitch(dialog, ollamaLabel)).toBeEnabled();

    const searxng = providerById(await listWebToolProviders(), 'searxng');
    expect(searxng.enabled).toBe(false);
    expect(searxng.order).toBe(0);
    expect(await searchProvidersConfigValue()).toBe('');
  } finally {
    intercept = false;
    await clearStage3ConfigQuietly();
  }
});

// ── S11..S13：调度后果 ────────────────────────────────────────────────────────

test('[WSE3-S11] 双源聚合并发调用与顺序（屏障）', async () => {
  await resetStage3();
  const { searxng, ollama } = await startTwoSources();
  try {
    // 屏障放行后给甲源加 50ms 延迟：完成序变成乙→甲，按完成序合并的变异必须红。
    searxng.delayMs = 50;
    linkBarrier(searxng, ollama, BARRIER_TIMEOUT_MS);
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });

    const init = await openLegacyMcpSession('web');
    expect(await listToolNames(init.session)).toContain('web_search');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);

    expect(searxng.peerSatisfied).toBe(true);
    expect(ollama.peerSatisfied).toBe(true);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBeGreaterThanOrEqual(1);

    const aHit = searxng.hits.find(
      (hit) =>
        hit.method === 'GET' &&
        hit.path === '/search' &&
        hit.query.q?.includes(QUERY) === true &&
        hit.query.format === 'json'
    );
    expect(aHit).toBeTruthy();
    const bHit = ollama.hits.find((hit) => {
      if (hit.method !== 'POST' || hit.path !== '/api/web_search') return false;
      try {
        const body = JSON.parse(hit.body) as {
          query?: string;
          max_results?: number;
        };
        return body.query === QUERY && body.max_results === 5;
      } catch {
        return false;
      }
    });
    expect(bHit).toBeTruthy();

    const urls = urlsOf(result);
    expect(urls).toEqual([A1.url, A2.url, A3.url, B1.url, B3.url]);
    expect(urls.filter((url) => url === A2.url)).toHaveLength(1);
    expect(sharedEntry(result)?.title).toBe(A2.title);
  } finally {
    await clearStage3ConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE3-S12] 关闭一个源的聚合后只调用另一个', async () => {
  await resetStage3();
  const { searxng, ollama } = await startTwoSources();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });
    const init = await openLegacyMcpSession('web');

    const baseline = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(baseline.isError).not.toBe(true);
    expect(urlsOf(baseline)).toEqual([A1.url, A2.url, A3.url, B1.url, B3.url]);
    const aBase = searxng.hits.length;
    const bBase = ollama.hits.length;
    expect(aBase).toBeGreaterThanOrEqual(1);
    expect(bBase).toBeGreaterThanOrEqual(1);

    await setWebToolProviderState('searxng', { aggregate: false });
    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(second.isError).not.toBe(true);
    expect(searxng.hits.length).toBe(aBase);
    expect(ollama.hits.length).toBeGreaterThan(bBase);
    const secondUrls = urlsOf(second);
    expect(secondUrls).toEqual([B1.url, B2.url, B3.url]);
    expect(sharedEntry(second)?.title).toBe(B2.title);
    expect(secondUrls).not.toContain(A1.url);
    expect(secondUrls).not.toContain(A3.url);

    await setWebToolProviderState('searxng', { aggregate: true });
    await setWebToolProviderOrder(['ollama', 'searxng']);
    const third = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(third.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(aBase);
    expect(ollama.hits.length).toBeGreaterThan(bBase + 1);
    expect(urlsOf(third)).toEqual([B1.url, B2.url, B3.url, A1.url, A3.url]);
    expect(sharedEntry(third)?.title).toBe(B2.title);

    const providers = await listWebToolProviders();
    expect(providerById(providers, 'ollama').order).toBe(1);
    expect(providerById(providers, 'searxng').order).toBe(2);
    expect(providerById(providers, 'ollama').aggregate).toBe(true);
    expect(providerById(providers, 'searxng').aggregate).toBe(true);
  } finally {
    await clearStage3ConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE3-S13] 无参与聚合源时 web_search 不暴露/明确错误', async () => {
  await resetStage3();
  const { searxng, ollama } = await startTwoSources();
  try {
    await setWebToolProviderState('searxng', { enabled: true });
    await setWebToolProviderState('ollama', { enabled: true });
    await setWebToolProviderState('searxng', { aggregate: false });
    await setWebToolProviderState('ollama', { aggregate: false });

    const expectUnavailable = async (): Promise<void> => {
      const init = await openLegacyMcpSession('web');
      expect(await listToolNames(init.session)).not.toContain('web_search');
      const result = await callTool(init.session, 'web_search', { query: QUERY });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(
        /not available|no search provider|no provider|aggregat/i
      );
    };

    await expectUnavailable();
    expect(searxng.hits).toHaveLength(0);
    expect(ollama.hits).toHaveLength(0);

    await setWebToolProviderState('ollama', { enabled: false });
    await expectUnavailable();
    expect(searxng.hits).toHaveLength(0);
    expect(ollama.hits).toHaveLength(0);

    await setWebToolProviderState('searxng', { aggregate: true });
    const restored = await openLegacyMcpSession('web');
    expect(await listToolNames(restored.session)).toContain('web_search');
    const result = await callTool(restored.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);
    expect(urlsOf(result)).toContain(A1.url);
    expect(urlsOf(result)).not.toContain(B1.url);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits).toHaveLength(0);
  } finally {
    await clearStage3ConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

// ── S14：脱敏 ─────────────────────────────────────────────────────────────────

test('[WSE3-S14] 新 RPC 面与日志不泄漏合成密钥', async () => {
  await resetStage3();
  try {
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);
    // 新模型：tavily 先 Add 成行（未添加时 SetState 是 NOT_ADDED，见 S15），再走原始 RPC 面验脱敏。
    await rpcAddWebToolProvider('tavily');

    const replies = [
      await adminRawFetch('SetWebToolProviderState', {
        id: 'tavily',
        enabled: true,
      }),
      await adminRawFetch('SetWebToolProviderState', {
        id: 'tavily',
        aggregate: false,
      }),
      await adminRawFetch('SetWebToolProviderOrder', { ids: ['tavily'] }),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.body).not.toContain(SECRET_TAVILY);
      expect(JSON.stringify(reply.headers)).not.toContain(SECRET_TAVILY);
    }

    const providers = await listWebToolProviders();
    expect(JSON.stringify(providers)).not.toContain(SECRET_TAVILY);
    const tavily = providerById(providers, 'tavily');
    expect(tavily.enabled).toBe(true);
    expect(`${tavily.label ?? ''} ${(tavily.capabilities ?? []).join(' ')}`).not.toContain(
      SECRET_TAVILY
    );

    const items = await listConfigItems();
    expect(JSON.stringify(items)).not.toContain(SECRET_TAVILY);
    const tavilyKey = items.find((item) => item.key === KEY_TAVILY_API_KEY);
    expect(tavilyKey?.secret).toBe(true);
    expect(tavilyKey?.hasValue).toBe(true);
    expect(tavilyKey?.value ?? '').toBe('');

    const logs = serverLogText();
    expect(logs).not.toContain(SECRET_TAVILY);
    expect(logs).not.toContain(QUERY);
  } finally {
    await clearStage3ConfigQuietly();
  }
});
