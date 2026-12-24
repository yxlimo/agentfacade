// tests/panel-web-tools-tab.e2e.ts — 面板「Web 工具」独立 tab 的黑盒验收。
//
// 契约：
//   * 真实浏览器登录后侧栏点「Web 工具」进入 /admin/web-tools，能看到 provider 列表；
//   * 点启用/停用开关、聚合开关、上移/下移后，ListWebToolProviders 与
//     启用中的搜索源集合（状态落表，无配置行）同步变化，刷新页面后
//     状态保持（以服务端为准，不是浏览器本地草稿）；
//   * 停用后该源从启用搜索源集合移除，重新启用后回到集合（且按既有语义
//     重新启用不自动恢复聚合，聚合要单独再开）。
//
// 控件按既有 WebSearchSourcesSection 的 aria 口径定位（启用 <label> /
// 参与聚合 <label> / 上移 <label> / 下移 <label>），label 取自
// ListWebToolProviders 的真实行。前置两条源（searxng/ollama）是测试进程内
// 假源；启停一律走本用例的浏览器点击，RPC 只用来复读服务端状态（不拿它
// 替 UI 铺启用态——开场两条启用也走 RPC，这是为已知的规范初态，非被测行为）。

import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import { openAdminPage, waitUntil } from './panel.ts';
import { setConfigValue } from './panel-web-tools.ts';
import {
  KEY_OLLAMA_URL,
  KEY_SEARXNG_URL,
  clearStage3ConfigQuietly,
  DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
  disableAllWebToolProviders,
  listWebToolProviderTemplates,
  ensureWebToolProviderAdded,
  rpcRemoveWebToolProvider,
  listWebToolProviders,
  setWebToolProviderState,
  startFakeOllamaSource,
  startFakeSearxngSource,
  type FakeSearchSource,
  type WebToolProviderWire,
} from './panel-web-search.ts';

const ID_SEARXNG = 'searxng';
const ID_OLLAMA = 'ollama';

const SEARXNG_RESULTS = [
  {
    title: 'E2E WebToolsTab 甲源结果',
    url: 'https://tab-a.example.com/a',
    content: '合成摘要甲',
  },
];
const OLLAMA_RESULTS = [
  {
    title: 'E2E WebToolsTab 乙源结果',
    url: 'https://tab-b.example.com/b',
    content: '合成摘要乙',
  },
];

function providerById(providers: WebToolProviderWire[], id: string): WebToolProviderWire {
  const found = providers.find((item) => item.id === id);
  expect(found, `ListWebToolProviders 应有 ${id} 行`).toBeDefined();
  return found as WebToolProviderWire;
}

/** 启用集合的同形字符串（按 order）：状态只在表里，由 ListWebToolProviders 派生。 */
async function searchProvidersConfigValue(): Promise<string> {
  return (await enabledIds()).join(',');
}

async function enabledIds(): Promise<string[]> {
  const providers = await listWebToolProviders();
  return providers
    .filter((item) => item.enabled === true)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((item) => String(item.id));
}

function enableSwitch(screen: Screen, label: string) {
  return screen.getByRole('switch', { name: `启用 ${label}` });
}
function aggregateSwitch(screen: Screen, label: string) {
  return screen.getByRole('switch', { name: `参与聚合 ${label}` });
}
function upButton(screen: Screen, label: string) {
  return screen.getByRole('button', { name: `上移 ${label}` });
}

test('[WEBTOOLS-TAB] 侧栏进 /admin/web-tools：启停/聚合/上下移即时同步服务端且刷新保持，停用移出启用集合、重启用回归', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  // fresh 默认钉住后再 RPC 禁用全部建立规范基线：clear 回到的默认六源已启用
  // 并占 order 1..6，会污染下方 searxng,ollama 的序断言；全禁用须 RPC 禁用全部（clear 只恢复默认）。
  const freshDdg = providerById(await listWebToolProviders(), 'duckduckgo');
  expect(freshDdg.enabled).toBe(true);
  expect(freshDdg.aggregate).toBe(true);
  expect(freshDdg.order).toBe(6);
  expect(await searchProvidersConfigValue()).toBe(DEFAULT_ENABLED_SEARCH_PROVIDER_IDS.join(','));
  await disableAllWebToolProviders();
  const [searxngFake, ollamaFake] = await Promise.all([
    startFakeSearxngSource(SEARXNG_RESULTS),
    startFakeOllamaSource(OLLAMA_RESULTS),
  ]);
  const fakes: FakeSearchSource[] = [searxngFake, ollamaFake];
  try {
    // 地址走 SetConfig（与 stage3 同口径，本地假上游无需私网开关）；规范初态：两源启用、都参与聚合，序 searxng,ollama。
    await setConfigValue(KEY_SEARXNG_URL, searxngFake.url);
    await setConfigValue(KEY_OLLAMA_URL, ollamaFake.url);
    await setWebToolProviderState(ID_SEARXNG, { enabled: true });
    await setWebToolProviderState(ID_OLLAMA, { enabled: true });

    const initial = await listWebToolProviders();
    const searxngLabel = String(providerById(initial, ID_SEARXNG).label ?? '');
    const ollamaLabel = String(providerById(initial, ID_OLLAMA).label ?? '');
    expect(searxngLabel.length).toBeGreaterThan(0);
    expect(ollamaLabel.length).toBeGreaterThan(0);
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    // ── 进 tab：侧栏「Web 工具」→ /admin/web-tools，provider 列表与两源开关都在 ──
    await app.open();
    await openAdminPage(screen, browser, {
      link: 'Web 工具',
      heading: 'Web 工具',
      url: '/admin/web-tools',
    });
    await expect(enableSwitch(screen, searxngLabel)).toBeVisible();
    await expect(enableSwitch(screen, ollamaLabel)).toBeVisible();
    await expect(enableSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(enableSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'true');

    // ── 上移 ollama：服务端序与启用集合同步翻成 ollama,searxng ──
    await upButton(screen, ollamaLabel).click();
    await waitUntil(async () => (await enabledIds()).join(',') === 'ollama,searxng');
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');
    const afterMove = await listWebToolProviders();
    expect(providerById(afterMove, ID_OLLAMA).order).toBe(1);
    expect(providerById(afterMove, ID_SEARXNG).order).toBe(2);

    // ── 关 ollama 聚合：只动 aggregate，启用与序不动 ──
    await aggregateSwitch(screen, ollamaLabel).click();
    await waitUntil(async () => {
      const providers = await listWebToolProviders();
      return providerById(providers, ID_OLLAMA).aggregate === false;
    });
    await expect(aggregateSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'false');
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');
    expect((await enabledIds()).join(',')).toBe('ollama,searxng');

    // ── 停用 searxng：从启用搜索源集合移除（配置与 RPC 同步），聚合随停用清掉 ──
    await enableSwitch(screen, searxngLabel).click();
    await waitUntil(async () => (await enabledIds()).join(',') === 'ollama');
    expect(await searchProvidersConfigValue()).toBe('ollama');
    const afterDisable = await listWebToolProviders();
    expect(providerById(afterDisable, ID_SEARXNG).enabled).toBe(false);
    expect(providerById(afterDisable, ID_SEARXNG).aggregate).toBe(false);
    expect(providerById(afterDisable, ID_SEARXNG).order).toBe(0);

    // ── 刷新：状态以服务端为准保持（searxng 停用、ollama 启用且不聚合）──
    await browser.reload();
    await expect(screen.getByRole('heading', { name: 'Web 工具' })).toBeVisible();
    await expect(enableSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'false');
    await expect(enableSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'false');
    expect(await searchProvidersConfigValue()).toBe('ollama');

    // ── 重新启用 searxng：回到启用集合尾部，聚合不自动恢复（既有语义） ──
    await enableSwitch(screen, searxngLabel).click();
    await waitUntil(async () => (await enabledIds()).join(',') === 'ollama,searxng');
    expect(await searchProvidersConfigValue()).toBe('ollama,searxng');
    const afterReenable = await listWebToolProviders();
    expect(providerById(afterReenable, ID_SEARXNG).enabled).toBe(true);
    expect(providerById(afterReenable, ID_SEARXNG).aggregate).toBe(false);
    await expect(aggregateSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'false');

    // ── 再开聚合并上移到首位，刷新后仍保持 ──
    await aggregateSwitch(screen, searxngLabel).click();
    await waitUntil(async () => {
      const providers = await listWebToolProviders();
      return providerById(providers, ID_SEARXNG).aggregate === true;
    });
    await upButton(screen, searxngLabel).click();
    await waitUntil(async () => (await enabledIds()).join(',') === 'searxng,ollama');
    expect(await searchProvidersConfigValue()).toBe('searxng,ollama');

    await browser.reload();
    await expect(screen.getByRole('heading', { name: 'Web 工具' })).toBeVisible();
    await expect(enableSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(enableSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, ollamaLabel)).toHaveAttribute('aria-checked', 'false');
    expect((await enabledIds()).join(',')).toBe('searxng,ollama');
  } finally {
    await clearStage3ConfigQuietly().catch(() => {});
    for (const fake of fakes) await fake.close().catch(() => {});
  }
});

test('[WEBTOOLS-TAB] fresh 默认：Web 工具页显示 DuckDuckGo 已启用并参与聚合', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  try {
    const providers = await listWebToolProviders();
    const ddg = providerById(providers, 'duckduckgo');
    const ddgLabel = String(ddg.label ?? '');
    expect(ddgLabel.length).toBeGreaterThan(0);
    expect(ddg.enabled).toBe(true);
    expect(ddg.aggregate).toBe(true);
    expect(ddg.order).toBe(6);
    expect(await enabledIds()).toEqual([...DEFAULT_ENABLED_SEARCH_PROVIDER_IDS]);
    expect(await searchProvidersConfigValue()).toBe(DEFAULT_ENABLED_SEARCH_PROVIDER_IDS.join(','));

    await app.open();
    await openAdminPage(screen, browser, {
      link: 'Web 工具',
      heading: 'Web 工具',
      url: '/admin/web-tools',
    });
    await expect(enableSwitch(screen, ddgLabel)).toBeVisible();
    await expect(enableSwitch(screen, ddgLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, ddgLabel)).toHaveAttribute('aria-checked', 'true');
  } finally {
    await clearStage3ConfigQuietly().catch(() => {});
  }
});

test('[WEBTOOLS-TAB] 添加/移除搜索源：空态、添加弹窗选模板成行、移除取消不删、确认移除回模板', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  try {
    // 用 RPC Remove 删光全部已添加行 → 主列表空（模板仍在目录里）。
    for (const row of await listWebToolProviders()) {
      await rpcRemoveWebToolProvider(String(row.id));
    }
    expect(await listWebToolProviders()).toEqual([]);
    const searxngTemplate = (await listWebToolProviderTemplates()).find(
      (template) => template.id === 'searxng'
    );
    expect(searxngTemplate, '模板目录应含 searxng').toBeDefined();
    const searxngLabel = String(searxngTemplate?.label ?? '');
    expect(searxngLabel.length).toBeGreaterThan(0);

    await app.open();
    await openAdminPage(screen, browser, {
      link: 'Web 工具',
      heading: 'Web 工具',
      url: '/admin/web-tools',
    });
    // 空态：旧 emptyHint 已删，只剩空态标题；未添加模板没有行与开关。
    await expect(screen.getByText('还没有搜索源', { exact: true })).toBeVisible();
    expect(screen.getByText('已实现的搜索源会列在这里', { exact: true })).toHaveCount(0);
    await expect(enableSwitch(screen, searxngLabel)).toHaveCount(0);

    // 添加弹窗取消：不开成行，服务端仍空。
    await screen.getByRole('button', { name: '添加搜索源' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeVisible();
    await screen.getByRole('button', { name: '取消' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeHidden();
    expect(await listWebToolProviders()).toEqual([]);

    // 经弹窗选模板添加：行出现且 enabled+aggregate（Add 语义），服务端可复读。
    await screen.getByRole('button', { name: '添加搜索源' }).click();
    await screen.getByRole('combobox', { name: '搜索源' }).click();
    await screen.getByRole('option', { name: searxngLabel }).click();
    await screen.getByRole('button', { name: '添加' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeHidden();
    await waitUntil(async () =>
      (await listWebToolProviders()).some((item) => item.id === 'searxng')
    );
    const added = providerById(await listWebToolProviders(), 'searxng');
    expect(added.enabled).toBe(true);
    expect(added.aggregate).toBe(true);
    expect(added.order).toBe(1);
    await expect(enableSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(screen, searxngLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(screen.getByText('还没有搜索源', { exact: true })).toBeHidden();

    // 移除取消：确认弹框点「取消」不删行。
    await screen.getByRole('button', { name: `移除 ${searxngLabel}` }).click();
    const alert1 = screen.getByRole('alertdialog');
    await expect(alert1.getByRole('heading', { name: `移除 ${searxngLabel}？` })).toBeVisible();
    await alert1.getByRole('button', { name: '取消' }).click();
    await expect(alert1).toBeHidden();
    expect((await listWebToolProviders()).map((item) => item.id)).toContain('searxng');

    // 移除确认：行消失并回空态，服务端复读为空。
    await screen.getByRole('button', { name: `移除 ${searxngLabel}` }).click();
    const alert2 = screen.getByRole('alertdialog');
    await expect(alert2.getByRole('heading', { name: `移除 ${searxngLabel}？` })).toBeVisible();
    await alert2.getByRole('button', { name: '移除' }).click();
    await waitUntil(async () => (await listWebToolProviders()).length === 0);
    await expect(screen.getByText('还没有搜索源', { exact: true })).toBeVisible();
    await expect(enableSwitch(screen, searxngLabel)).toHaveCount(0);

    // 移除后该模板在添加弹窗里重新可选（回到模板）。
    await screen.getByRole('button', { name: '添加搜索源' }).click();
    await screen.getByRole('combobox', { name: '搜索源' }).click();
    await expect(screen.getByRole('option', { name: searxngLabel })).toBeVisible();
    // 下拉开着时弹窗底部按钮不可达：先 Escape 收起下拉（同 catalog 用例的既有口径），再点取消。
    await browser.keyboard.press('Escape');
    await expect(screen.getByRole('option', { name: searxngLabel })).toBeHidden();
    await screen.getByRole('button', { name: '取消' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeHidden();
    expect(await listWebToolProviders()).toEqual([]);
  } finally {
    await clearStage3ConfigQuietly().catch(() => {});
  }
});

test('[WEBTOOLS-TAB] 添加搜索源弹窗无可选时显示「没有可添加的搜索源」并禁用添加', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  try {
    // 模板目录全量 Add 成行：弹窗的「模板 − 已添加」差集为空。
    const templates = await listWebToolProviderTemplates();
    expect(templates.length).toBeGreaterThan(0);
    for (const template of templates) {
      await ensureWebToolProviderAdded(String(template.id));
    }
    expect((await listWebToolProviders()).length).toBe(templates.length);

    await app.open();
    await openAdminPage(screen, browser, {
      link: 'Web 工具',
      heading: 'Web 工具',
      url: '/admin/web-tools',
    });
    await screen.getByRole('button', { name: '添加搜索源' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeVisible();
    await expect(screen.getByText('没有可添加的搜索源', { exact: true })).toBeVisible();
    await expect(screen.getByRole('button', { name: '添加' })).toBeDisabled();
    await screen.getByRole('button', { name: '取消' }).click();
    await expect(screen.getByRole('heading', { name: '添加搜索源' })).toBeHidden();
    // 取消只是关弹窗，不删任何行。
    expect((await listWebToolProviders()).length).toBe(templates.length);
  } finally {
    await clearStage3ConfigQuietly().catch(() => {});
  }
});
