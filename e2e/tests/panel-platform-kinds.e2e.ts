// tests/panel-platform-kinds.e2e.ts — 「新增平台」的类型下拉与迁移后的开放平台行。
//
// 下拉的内容来自服务端 `ListPlatformKinds`：只有三种方言（openai /
// anthropic / responses）。厂商专用 kind 与模拟客户端预置都不再出现在能建
// 的清单里；路由地址由地址生成（去域名后缀），新增弹窗没有路由地址输入框。
//
// 老平台行：厂商 kind 从代码里拿掉后迁移成 `openai` + 规范推理地址；额度
// 插件按地址认出来。这里验迁移后的行照旧能显示、编辑、保存，凭据栏两段还在。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  addAccount,
  adminRpc,
  dropPlatform,
  expectSamePage,
  markPage,
  openPlatforms,
  QINIU_BASE_URL,
  seedPlatform,
  upstreamById,
} from './panel.ts';
import type { UpstreamRow } from './panel.ts';

/** 厂商专用的那几种 kind：它们不再出现在「新增平台」的类型下拉里。 */
const VENDOR_ONLY = ['七牛云', '讯飞星火', 'TokenRhythm', 'SenseNova', '书生·端砚'];

/** 下拉里仅剩的三种方言。 */
const DIALECT = ['OpenAI 兼容', 'Anthropic 兼容', 'Responses 兼容'];

/** 找到平台上那一行（按名字或 id）。 */
function rowOf(screen: Screen, text: string): Locator {
  return screen.getByRole('row').filter({ hasText: text });
}

/** 打开「新增平台」弹窗，展开类型下拉，把它交回去。 */
async function openKindDropdown(screen: Screen): Promise<Locator> {
  await screen.getByRole('button', { name: '新增平台' }).click();
  const dialog = screen.getByRole('dialog', { name: '新增平台' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: '类型' }).click();
  return dialog;
}

/** 弹窗底部提交按钮在窄视口外时，从当前焦点逐个 Tab 到目标按钮再回车。 */
async function submitDialogByKeyboard(
  browser: Browser,
  submitName: string,
): Promise<void> {
  let found = false
  for (let i = 0; i < 40; i++) {
    await browser.keyboard.press('Tab')
    const focused = await browser.evaluate<string>(
      'document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || ""',
    )
    if (focused.trim() === submitName) {
      found = true
      break
    }
  }
  if (!found) {
    throw new Error(`焦点在 40 次 Tab 内没有到「${submitName}」按钮`)
  }
  await browser.keyboard.press('Enter')
}

/** 服务端现在认的那一行（断言库里的状态，不只看这一页把它画成什么）。 */
async function rowInStore(id: string): Promise<UpstreamRow | undefined> {
  return await upstreamById(id);
}

/**
 * 凭据栏里每一行的「类型」列。
 *
 * 按「指纹」列认那张表：账号表里也有一列叫「凭据」（那一格是条数），按列名认会
 * 撞上外层那张表。
 */
async function credentialBadges(screen: Screen): Promise<string[]> {
  const table = screen
    .getByRole('table')
    .filter({ has: screen.getByRole('columnheader', { name: '指纹' }) })
    .filter({ hasNot: screen.getByRole('columnheader', { name: '账号' }) });
  const rows = await table
    .getByRole('row')
    .filter({ has: screen.getByRole('cell') })
    .all();
  const out: string[] = [];
  for (const row of rows) {
    out.push(String(await row.getByRole('cell').nth(1).textContent()).trim());
  }
  return out;
}

test('新增平台的类型下拉：只有三种方言，厂商专用与模拟客户端预置都不在', async ({
  app,
  screen,
  browser,
}) => {
  await app.open();
  await openPlatforms(screen, browser);

  await openKindDropdown(screen);
  await expect(screen.getByRole('listbox')).toBeVisible();

  // 先证明下拉真的展开了：选项渲染出来且恰好三条。少了这一步，下面那一串
  // 「不存在」在「下拉根本没开」的时候也会全绿 —— 那验的是空白，不是结果。
  for (const label of DIALECT) {
    await expect(screen.getByRole('option', { name: label })).toBeVisible();
  }
  await expect(screen.getByRole('option')).toHaveCount(DIALECT.length);
  await expect(screen.getByRole('option', { name: 'MiniMax Code' })).toHaveCount(0);

  // 厂商专用的那几种一个都不在。
  for (const label of VENDOR_ONLY) {
    await expect(screen.getByRole('option', { name: label })).toHaveCount(0);
  }
});

test('新增平台：选「Anthropic 兼容」建得出来，列表立刻有这一行，id 由地址生成', async ({
  app,
  screen,
  browser,
}) => {
  // 路由地址由地址生成且去掉域名后缀：e2e-kind-anthropic.example 只留 e2e-kind-anthropic。
  const id = 'e2e-kind-anthropic';
  await dropPlatform(id).catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const dialog = screen.getByRole('dialog', { name: '新增平台' });
    await screen.getByRole('button', { name: '新增平台' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('路由地址')).toHaveCount(0);
    await dialog.getByRole('combobox', { name: '类型' }).click();
    await screen.getByRole('option', { name: 'Anthropic 兼容' }).click();
    await expect(dialog.getByRole('combobox', { name: '类型' })).toContainText(
      'Anthropic 兼容',
    );

    await dialog.getByLabel('名字').fill('E2E 方言站');
    await dialog.getByLabel('地址').fill('https://e2e-kind-anthropic.example/v1');

    // 记住「这一页没刷新过」：过滤如果把该留的也滤掉了，这里就没有行可看。
    await markPage(browser);
    await dialog.getByLabel('地址').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(dialog).toBeHidden();

    await expect(rowOf(screen, 'E2E 方言站')).toBeVisible();
    await expect(rowOf(screen, 'E2E 方言站')).toContainText(id);
    await expect(rowOf(screen, 'E2E 方言站')).not.toContainText('e2e-kind-anthropic-example');
    await expectSamePage(browser);

    // 库里的那一行也真是这一种：面板画得出来不等于服务端收下了。
    const created = await rowInStore(id);
    expect(created?.kind).toBe('anthropic');
    expect(created?.label).toBe('E2E 方言站');
  } finally {
    await dropPlatform(id).catch(() => {});
  }
});

test('迁移过来的老平台行：openai 形状照旧好用 —— 能显示、能编辑、能保存，凭据栏仍是推理 Key + 额度 Cookie', async ({
  app,
  screen,
  browser,
}) => {
  // 迁移后的形状：厂商 kind 已经没了，老行改成 kind=openai，规范推理地址落在
  // 行上。额度插件不再存平台上：地址对上七牛声明的地址，额度那一段凭据就跟着
  // 匹配出来。
  await seedPlatform({
    id: 'e2e-migrated',
    label: 'E2E 迁移站',
    kind: 'openai',
    baseUrl: QINIU_BASE_URL,
  });
  const account = await addAccount('e2e-migrated', '迁移一号');
  // 两段凭据按位置写：推理 Key，然后是额度插件要的那一格（七牛的门户 cookie）。
  // 两段都是编造的样例值：推理 Key 与插件那一格（七牛的门户 cookie）。
  const migratedKey = 'sk-e2e-migrated-key'; // privacy:allow — 编造的样例
  await adminRpc('SetProviderKeys', {
    upstreamId: account,
    keys: [migratedKey, 'e2e-portal-cookie'],
  });

  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 迁移站');
    await expect(row).toBeVisible();

    // 编辑能打开，改名字能保存（迁移后的行与自建的那行一样能改）。
    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '改平台 E2E 迁移站' });
    await expect(dialog).toBeVisible();
    // 开放平台的类型仍可编辑：当前值回填成清单里的方言名。
    await expect(dialog.getByRole('combobox', { name: '类型' })).toContainText(
      'OpenAI 兼容',
    );
    await expect(dialog.getByLabel('名字')).toHaveValue('E2E 迁移站');

    await dialog.getByLabel('名字').fill('E2E 迁移站改名');
    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    await expect(rowOf(screen, 'E2E 迁移站改名')).toBeVisible();
    await expectSamePage(browser);

    // 展开看凭据栏：迁移只换 kind，不动凭据，也不动额度插件 —— 两段都还在。
    await screen
      .getByRole('button', { name: '展开 e2e-migrated 的账号与凭据' })
      .click();
    await expect(
      screen.getByRole('button', { name: '收起 e2e-migrated 的账号与凭据' }),
    ).toBeVisible();
    const badges = await credentialBadges(screen);
    expect(badges).toHaveLength(2);
    expect(badges).toContain('推理 Key');
    expect(badges).toContain('额度 Cookie');

    // 库里那一行也真是这个形状：kind 换成 openai、规范推理地址落在行上 ——
    // 额度插件就是按这个地址认出来的（地址对上谁，额度就是谁的）。
    const saved = await rowInStore('e2e-migrated');
    expect(saved?.label).toBe('E2E 迁移站改名');
    expect(saved?.kind).toBe('openai');
    expect(saved?.baseUrl).toBe(QINIU_BASE_URL);
  } finally {
    await dropPlatform('e2e-migrated').catch(() => {});
  }
});
