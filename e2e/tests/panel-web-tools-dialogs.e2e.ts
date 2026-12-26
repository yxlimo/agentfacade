// tests/panel-web-tools-dialogs.e2e.ts — 「Web 工具」页搜索源配置/测试弹框的端到端验收。
//
// 黑盒契约：
//   * 页面 description 为 API 路径 `POST /v1/web/search、POST /v1/web/fetch`；
//     搜索源表头无「顺序」列，状态列只摆状态徽章（已启用/未启用），
//     启用开关与参与聚合开关各自成列；每源都有「配置」「测试」「移除」操作。
//   * 「配置」弹框按 ListWebToolProviders.config_fields 与 ListConfig 对齐，
//     编辑经 SetConfig 落库；敏感项只写不读，重开不留上一次的错值。
//   * 「测试」弹框调 TestWebToolProvider，原样显示 ok / message / result；
//     成功与失败都走真请求到假上游，失败时不泄漏凭据。
//   * 「添加搜索源」弹框展示所选模板的 config_fields（配置项 / 默认值）。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import { openAdminPage } from './panel.ts';
import {
  configItemByKey,
  setConfigValue,
  startFakeSearxng,
} from './panel-web-tools.ts';
import {
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  KEY_TAVILY_BASE_URL,
  clearStage3ConfigQuietly,
  listWebToolProviderTemplates,
  listWebToolProviders,
  rpcAddWebToolProvider,
  rpcRemoveWebToolProvider,
  type WebToolProviderWire,
} from './panel-web-search.ts';

const TAVILY_SECRET = 'sk-TESTONLY-WEBTOOL-DLG-KEY'; // privacy:allow — 编造的样例

interface ConfigFieldWire {
  key?: string;
  label?: string;
  type?: string;
  secret?: boolean;
  fallback?: string;
  description?: string;
}

function providerById(
  providers: WebToolProviderWire[],
  id: string
): WebToolProviderWire {
  const found = providers.find((item) => item.id === id);
  expect(found, `ListWebToolProviders 应有 ${id}`).toBeDefined();
  return found as WebToolProviderWire;
}

async function openWebToolsPage(
  app: { open(): Promise<void> },
  screen: Screen,
  browser: Parameters<typeof openAdminPage>[1]
): Promise<Locator> {
  await app.open();
  await openAdminPage(screen, browser, {
    link: 'Web 工具',
    heading: 'Web 工具',
    url: '/admin/web-tools',
  });
  return screen.getByRole('main').last();
}

/** 通过 ConfigItemsTable 的「改 → 新值 → 保存」改一个文本项。 */
async function saveTextConfigViaUi(
  screen: Screen,
  dialog: Locator,
  title: string,
  value: string
): Promise<void> {
  const row = dialog
    .getByRole('row')
    .filter({ has: screen.getByText(title, { exact: true }) });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '改' }).click();
  const edit = screen.getByRole('dialog', { name: title });
  await expect(edit).toBeVisible();
  await edit.getByLabel('新值').fill(value);
  await edit.getByRole('button', { name: '保存' }).click();
  await expect(edit).toBeHidden();
}

test('[WEBTOOLS-DLG-1] 搜索源页描述与表头口径：无顺序列、状态仅徽章、启停与聚合各成列、每源有配置/测试/移除', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  try {
    const providers = await listWebToolProviders();
    expect(providers.length).toBeGreaterThan(0);
    const main = await openWebToolsPage(app, screen, browser);

    await expect(
      main.getByText('POST /v1/web/search、POST /v1/web/fetch', { exact: true })
    ).toBeVisible();
    const headers = await main
      .getByRole('table')
      .getByRole('columnheader')
      .allTextContents();
    expect(headers).toEqual(['搜索源', '能力', '状态', '启用', '参与聚合', '操作']);
    expect(headers).not.toContain('顺序');

    // 每一行的几何列位：状态格只有状态徽章，启用与聚合开关分别落在两个格子。
    const layout = await browser.evaluate<Record<string, { stateText: string; enableCell: number; aggregateCell: number }>>(`(() => {
      const out = {};
      for (const tr of document.querySelectorAll('table tbody tr')) {
        const cells = [...tr.querySelectorAll('td')];
        let label = '';
        for (const cell of cells) {
          const strong = cell.querySelector('.font-medium');
          if (strong) { label = (strong.textContent ?? '').trim(); break; }
        }
        const switches = [...tr.querySelectorAll('[role="switch"]')];
        const enable = switches.find((s) => (s.getAttribute('aria-label') ?? '').startsWith('启用 '));
        const aggregate = switches.find((s) => (s.getAttribute('aria-label') ?? '').startsWith('参与聚合 '));
        out[label] = {
          stateText: (cells[2]?.textContent ?? '').trim(),
          enableCell: enable ? cells.findIndex((c) => c.contains(enable)) : -1,
          aggregateCell: aggregate ? cells.findIndex((c) => c.contains(aggregate)) : -1,
        };
      }
      return out;
    })()`);

    for (const provider of providers) {
      const label = String(provider.label);
      const row = main
        .getByRole('table')
        .getByRole('row')
        .filter({ has: screen.getByText(label, { exact: true }) });
      await expect(row.getByRole('switch', { name: `启用 ${label}` })).toBeVisible();
      await expect(row.getByRole('switch', { name: `参与聚合 ${label}` })).toBeVisible();
      await expect(row.getByRole('button', { name: '编辑' })).toBeVisible();
      await expect(row.getByRole('button', { name: `移除 ${label}` })).toBeVisible();
      expect(layout[label]?.stateText).toBe(provider.enabled ? '已启用' : '未启用');
      expect(layout[label]?.enableCell).toBeGreaterThanOrEqual(0);
      expect(layout[label]?.aggregateCell).toBeGreaterThanOrEqual(0);
      expect(layout[label]?.enableCell).not.toBe(layout[label]?.aggregateCell);
    }
  } finally {
    await clearStage3ConfigQuietly().catch(() => {});
  }
});

test('[WEBTOOLS-DLG-2] 配置弹框读写 config_fields，敏感项只写不读且重开不留错值', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  let added = false;
  try {
    await rpcAddWebToolProvider('tavily');
    added = true;
    const provider = providerById(await listWebToolProviders(), 'tavily');
    const label = String(provider.label);
    const fields = (provider.configFields ?? []) as ConfigFieldWire[];
    const secretField = fields.find((field) => field.secret === true);
    const urlField = fields.find((field) => field.key === KEY_TAVILY_BASE_URL);
    expect(secretField, 'tavily 应声明 secret 配置字段').toBeDefined();
    expect(urlField, 'tavily 应声明 base URL 配置字段').toBeDefined();
    expect(secretField?.key).toBe(KEY_TAVILY_API_KEY);
    const secretLabel = String(secretField?.label);

    const main = await openWebToolsPage(app, screen, browser);
    const row = main.getByRole('row').filter({ has: screen.getByText(label, { exact: true }) });
    await row.getByRole('button', { name: '编辑' }).click();
    let dialog = screen.getByRole('dialog', { name: `编辑 ${label}` });
    await expect(dialog).toBeVisible();
    // 弹框里的行与 config_fields 一一对应。
    const dialogLabels = (await dialog.getByRole('columnheader').allTextContents());
    expect(dialogLabels.length).toBeGreaterThan(0);
    for (const field of fields) {
      await expect(
        dialog.getByText(String(field.label), { exact: true }).first()
      ).toBeVisible();
    }
    const secretRow = () =>
      dialog
        .getByRole('row')
        .filter({ has: screen.getByText(secretLabel, { exact: true }) });
    await expect(secretRow()).toContainText('未设置');

    // 编辑敏感项：经真实 SetConfig 落库，但 ListConfig 只报 hasValue，不回显明文。
    await secretRow().getByRole('button', { name: '改' }).click();
    const editSecret = screen.getByRole('dialog', { name: secretLabel });
    const secretInputMeta = await browser.evaluate<{ type: string; empty: boolean }>(`(() => {
      const input = document.querySelector('[role="dialog"] input[type="password"]');
      return { type: input?.getAttribute('type') ?? '', empty: (input?.value ?? '') === '' };
    })()`);
    expect(secretInputMeta).toEqual({ type: 'password', empty: true });
    await editSecret.getByLabel('新值').fill(TAVILY_SECRET);
    await editSecret.getByRole('button', { name: '保存' }).click();
    await expect(editSecret).toBeHidden();
    const secretItem = await configItemByKey(KEY_TAVILY_API_KEY);
    expect(secretItem?.secret).toBe(true);
    expect(secretItem?.hasValue).toBe(true);
    expect(secretItem?.value ?? '').toBe('');
    expect(JSON.stringify(secretItem)).not.toContain(TAVILY_SECRET);
    await expect(secretRow()).toContainText('已设置');
    expect(await dialog.textContent()).not.toContain(TAVILY_SECRET);

    // 关闭并重开配置弹框：敏感项不回显真值，编辑框也不带旧值（不留错值）。
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await row.getByRole('button', { name: '编辑' }).click();
    dialog = screen.getByRole('dialog', { name: `编辑 ${label}` });
    await expect(dialog).toBeVisible();
    expect(await dialog.textContent()).not.toContain(TAVILY_SECRET);
    await secretRow().getByRole('button', { name: '改' }).click();
    const editAgain = screen.getByRole('dialog', { name: secretLabel });
    const clearedSecret = await browser.evaluate<boolean>(
      `((document.querySelector('[role="dialog"] input[type="password"]')?.value ?? '') === '')`
    );
    expect(clearedSecret, '重开敏感项编辑框应为空，不留错值').toBe(true);
    await editAgain.getByRole('button', { name: '取消' }).click();
    await expect(editAgain).toBeHidden();

    // 非敏感项经同一弹框读写，服务端 ListConfig 真收到新值。
    const fakeBase = 'http://127.0.0.1:9/tavily';
    await saveTextConfigViaUi(screen, dialog, String(urlField?.label), fakeBase);
    expect((await configItemByKey(KEY_TAVILY_BASE_URL))?.value).toBe(fakeBase);
    await expect(
      dialog
        .getByRole('row')
        .filter({ has: screen.getByText(String(urlField?.label), { exact: true }) })
    ).toContainText(fakeBase);
  } finally {
    if (added) await rpcRemoveWebToolProvider('tavily').catch(() => {});
    await clearStage3ConfigQuietly().catch(() => {});
  }
});

test('[WEBTOOLS-DLG-3] 测试弹框调 TestWebToolProvider 显示成功结果与失败消息，添加弹框展示模板配置字段', async ({
  app,
  screen,
  browser,
}) => {
  await clearStage3ConfigQuietly();
  const fake = await startFakeSearxng([
    {
      title: 'E2E 测试弹框命中',
      url: 'https://dlg-hit.example.com/one',
      content: '合成摘要弹框',
    },
  ]);
  let added = false;
  try {
    const template = (await listWebToolProviderTemplates()).find(
      (item) => item.id === 'searxng'
    );
    expect(template, '模板目录应含 searxng').toBeDefined();
    const searxngLabel = String(template?.label);
    const templateFields = (template?.configFields ?? []) as ConfigFieldWire[];
    expect(templateFields.length).toBeGreaterThan(0);

    const main = await openWebToolsPage(app, screen, browser);
    // 添加弹窗展示所选模板的配置字段（配置项 + 默认值）。
    await main.getByRole('button', { name: '添加搜索源' }).click();
    const addDialog = screen.getByRole('dialog', { name: '添加搜索源' });
    await expect(addDialog).toBeVisible();
    await expect(addDialog.getByRole('columnheader', { name: '配置项' })).toBeVisible();
    await expect(addDialog.getByRole('columnheader', { name: '默认值' })).toBeVisible();
    await screen.getByRole('combobox', { name: '搜索源' }).click();
    await screen.getByRole('option', { name: searxngLabel }).click();
    for (const field of templateFields) {
      await expect(
        addDialog.getByText(String(field.label), { exact: true }).first()
      ).toBeVisible();
    }
    await screen.getByRole('button', { name: '添加' }).click();
    await expect(addDialog).toBeHidden();
    added = true;
    await setConfigValue(KEY_SEARXNG_URL, fake.url);

    await main.getByRole('button', { name: '测试' }).click();
    const dialog = screen.getByRole('dialog', { name: '测试搜索源' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('combobox', { name: '搜索源' }).click();
    await screen.getByRole('option', { name: searxngLabel }).click();
    await dialog.getByLabel('关键词').fill('e2e 测试弹框查询');

    let testRequest = '';
    let testResponse = '';
    await browser.route('**/TestWebToolProvider', async (route) => {
      testRequest = route.request.postData ?? '';
      const response = await route.fetch();
      testResponse = await response.text();
      await route.fulfill({
        status: response.status,
        headers: { ...response.headers },
        body: testResponse,
      });
    });
    await dialog.getByRole('button', { name: '测试' }).click();
    await expect(dialog.getByText('成功', { exact: true })).toBeVisible();
    const request = JSON.parse(testRequest) as {
      id?: string;
      query?: string;
      numResults?: number;
    };
    expect(request.id).toBe('searxng');
    expect(request.query).toBe('e2e 测试弹框查询');
    expect(request.numResults ?? 0).toBe(0);
    await expect(dialog.getByText(/搜索到 1 个条目/)).toBeVisible();
    const okBody = JSON.parse(testResponse) as {
      ok?: boolean;
      message?: string;
      result?: string;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.result ?? '').toContain('E2E 测试弹框命中');
    expect(fake.hits.length).toBeGreaterThan(0);
    const preText = await browser.evaluate<string>(
      `document.querySelector('[role="dialog"] pre')?.textContent ?? ''`
    );
    expect(preText).toContain('E2E 测试弹框命中');

    // 失败路径：假上游改回 500，测试弹框显示「失败」与 message，不伪造成功。
    fake.setMode('fail');
    await dialog.getByRole('button', { name: '测试' }).click();
    await expect(dialog.getByText('失败', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('alert')).toBeVisible();
    expect(await dialog.textContent()).not.toContain(fake.url);
  } finally {
    if (added) await rpcRemoveWebToolProvider('searxng').catch(() => {});
    await setConfigValue(KEY_SEARXNG_URL, '').catch(() => {});
    await clearStage3ConfigQuietly().catch(() => {});
    await fake.close();
  }
});
