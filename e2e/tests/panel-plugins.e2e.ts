// tests/panel-plugins.e2e.ts — 平台行的插件状态徽章，端到端。
//
// 平台行上并排两个独立结论：state（账号与额度层面能不能接）与 plugin（配置层
// 的扩展点齐不齐）。plugin 这格由后端在平台登记了插件时才填。
//
// 徽章只回答一个问题：这个平台还能不能接请求。因此只有 failed 红标
// （后端 why 原话）会画；缺 forward / quota / catalogRefresh / job 都不是故障，
// 一率不渲染。
//
// 七牛的插件只登记了额度（ctx.quota），没给 forward —— 这是登记表里的真实
// 缺件，不是测试造出来的：seed 一个 id 为 qiniu 的开放平台，平台行不该有徽章。
// qoder 有 forward、只缺 quota 之类，作为对照行同样不该有任何插件徽章。
// 平台与账号用 admin RPC 铺，收尾自己删掉。
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Screen } from 'e2e';
import {
  adminRpc,
  dropPlatform,
  ensurePlatform,
  openPlatforms,
  QINIU_BASE_URL,
  seedPlatform,
  setPluginState,
  upstreamById,
} from './panel.ts';
import { rowOf } from './panel-model-dialog.ts';
/** 进「平台」页。 */

test('缺 forward 的平台行不再出徽章；只缺 quota 之类的不出徽章', async ({
  app,
  screen,
  browser,
}) => {
  try {
    // 七牛：插件只登记了额度，forward 真缺 —— 不塞假数据，缺件是登记表自己的。
    await seedPlatform({
      id: 'qiniu',
      label: 'E2E 缺转发的那家',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    await ensurePlatform('qoder');

    await app.open();
    await openPlatforms(screen, browser);

    const missingRow = screen
      .getByRole('row')
      .filter({ hasText: 'E2E 缺转发的那家' });
    await expect(missingRow).toBeVisible();
    await expect(missingRow).not.toContainText('接不了请求');
    await expect(missingRow).not.toContainText('没给转发');
    await expect(missingRow).not.toContainText('缺少');
    await expect(missingRow).not.toContainText('插件加载失败');
    // 对照行：qoder 给得了转发，只缺 quota / catalogRefresh / job 之类 —— 同样
    // 不该有任何插件徽章。
    const qoderRow = screen
      .getByRole('row')
      .filter({ hasText: 'Qoder（全球区）' });
    await expect(qoderRow).toBeVisible();
    await expect(qoderRow).not.toContainText('接不了请求');
    await expect(qoderRow).not.toContainText('缺少');
    await expect(qoderRow).not.toContainText('插件加载失败');
  } finally {
    await dropPlatform('qiniu').catch(() => {});
  }
});

test('插件 manifest 顶层 label：插件列表、新增平台类型下拉与缺省名字都用 WorkBuddy', async ({
  app,
  screen,
  browser,
}) => {
  const newPlatform = 'e2e-wb-default-label';
  await dropPlatform(newPlatform).catch(() => {});
  await setPluginState('workbuddy', 'PLUGIN_STATE_ACTIVE');
  // 不填 label 建插件平台：服务端回退到 manifest 顶层 label（面板的名字格本身必填，
  // 这里用 admin RPC 铺这一单，验的是服务端缺省与面板回显）。
  await adminRpc('AddPlatform', { id: newPlatform, kind: 'workbuddy' });

  try {
    await app.open();
    await openPlatforms(screen, browser);

    // 平台行回显的就是顶层 label，服务端存的也是它。
    const createdRow = rowOf(screen, newPlatform);
    await expect(createdRow).toBeVisible();
    await expect(createdRow).toContainText('WorkBuddy');
    expect((await upstreamById(newPlatform))?.label).toBe('WorkBuddy');

    // 插件列表：顶层 label 是 WorkBuddy，不再是首条平台行的「WorkBuddy（中国区）」。
    await screen.getByRole('link', { name: '插件列表' }).click();
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
    await expect(
      screen.getByRole('listitem', { name: '插件 WorkBuddy', exact: true }),
    ).toBeVisible();
    await expect(
      screen.getByRole('listitem', { name: '插件 WorkBuddy（中国区）', exact: true }),
    ).toHaveCount(0);

    // 新增平台类型下拉：workbuddy 与 workbuddy-ai 两条插件 kind 都顶着 WorkBuddy。
    await screen.getByRole('link', { name: '平台' }).click();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await screen.getByRole('button', { name: '新增平台' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增平台' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('combobox', { name: '类型' }).click();
    const options = screen.getByRole('option', { name: 'WorkBuddy', exact: true });
    await expect(options).toHaveCount(2);
    await expect(
      screen.getByRole('option', { name: 'WorkBuddy（中国区）', exact: true }),
    ).toHaveCount(0);
    await expect(
      screen.getByRole('option', { name: 'WorkBuddy（国际区）', exact: true }),
    ).toHaveCount(0);

    // 两条同名选项确实分别是 workbuddy 与 workbuddy-ai，且选中后名字自动带 WorkBuddy。
    for (const [index, kind] of ['workbuddy', 'workbuddy-ai'].entries()) {
      await (await options.all())[index]?.click();
      await expect(dialog.getByText(kind, { exact: true })).toBeVisible();
      await expect(dialog.getByLabel('名字')).toHaveValue('WorkBuddy');
      await dialog.getByRole('combobox', { name: '类型' }).click();
    }
    await browser.keyboard.press('Escape');
    await expect(screen.getByRole('option', { name: 'WorkBuddy', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await setPluginState('workbuddy', 'PLUGIN_STATE_OFF').catch(() => {});
    await dropPlatform(newPlatform).catch(() => {});
  }
});
