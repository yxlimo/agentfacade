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
import { dropPlatform, ensurePlatform, openPlatforms, QINIU_BASE_URL, seedPlatform } from './panel.ts';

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
