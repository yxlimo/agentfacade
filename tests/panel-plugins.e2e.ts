// tests/panel-plugins.e2e.ts — 平台行的插件状态徽章，端到端。
//
// 平台行上并排两个独立结论：state（账号与额度层面能不能接）与 plugin（配置层
// 平台行上并排两个独立结论：state（账号与额度层面能不能接）与 plugin（配置层
// 的扩展点齐不齐）。plugin 这格由后端在平台登记了插件时才填；缺 forward 的
// 平台黄标说「接不了请求：没给转发」，其余缺件按项数点数。面板只照后端的
// PluginStatus 画，不自己算。
//
// 七牛的插件只登记了额度（ctx.quota），没给 forward —— 这是登记表里的真实
// 缺件，不是测试造出来的：seed 一个 id 为 qiniu 的开放平台，平台行就该有黄标。
// qoder 是齐全的插件，作为对照。平台与账号用 admin RPC 铺，收尾自己删掉。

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

test('缺 forward 的平台行有黄标「接不了请求」；缺别的按项数点数', async ({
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

    // 对照行：qoder 的插件登记了转发但不是十项全齐（还缺几项），真实行为是
    // 黄标点数 —— 面板照后端说，不编一个「就绪」。全齐那档（「插件就绪」）
    // 由单测钉住：登记表里眼下没有十项全齐的插件。
    const qoderRow = screen
      .getByRole('row')
      .filter({ hasText: 'Qoder（全球区）' });
    await expect(qoderRow).toBeVisible();
    await expect(qoderRow).toContainText('缺少 3 项能力');
  } finally {
    await dropPlatform('qiniu').catch(() => {});
  }
});
