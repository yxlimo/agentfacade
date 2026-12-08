// tests/panel-plugins.e2e.ts — 平台行的插件状态徽章，端到端。
//
// 平台行上并排两个独立结论：state（账号与额度层面能不能接）与 plugin（配置层
// 的扩展点齐不齐）。plugin 这格由后端在平台登记了插件时才填。
//
// 徽章只回答一个问题：这个平台还能不能接请求。因此只有两档会画：failed 红标
// （后端 why 原话）与缺 forward 黄标。缺 quota / catalogRefresh / job 是「这个
// 平台不提供那种能力」，不是故障 —— 登记表里眼下没有任何插件十项全齐，按缺项
// 点数会让每个平台常年挂黄标，真警告（没给转发）也跟着被稀释。
//
// 七牛的插件只登记了额度（ctx.quota），没给 forward —— 这是登记表里的真实
// 缺件，不是测试造出来的：seed 一个 id 为 qiniu 的开放平台，平台行就该有黄标。
// qoder 有 forward、只缺 quota 之类，作为对照行不该有任何插件徽章。
// 平台与账号用 admin RPC 铺，收尾自己删掉。
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Screen } from 'e2e';
import { dropPlatform, ensurePlatform, login, QINIU_BASE_URL, seedPlatform } from './panel.ts';

/** 进「平台」页。 */
async function openPlatforms(screen: Screen, browser: Browser): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: '平台' }).click();
  await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
  await expect(browser).toHaveURL('/admin/upstreams');
}

test('缺 forward 的平台行有黄标「接不了请求」；只缺 quota 之类的不出徽章', async ({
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
    await expect(missingRow).toContainText('接不了请求：没给转发');

    // 对照行：qoder 给得了转发，只缺 quota / catalogRefresh / job 之类 —— 那是
    // 「这个平台不提供那种能力」，不是故障，所以这一行不该有任何插件徽章。
    // 缺件明细只留在 tooltip 里，正文一个字都不该出现。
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
