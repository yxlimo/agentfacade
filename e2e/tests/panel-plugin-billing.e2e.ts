// tests/panel-plugin-billing.e2e.ts — 插件 catalogRefresh 报出的计费倍率在面板模型弹窗里回显。
//
// 链路：合成计费探针插件（fixtures/websearch-plugins/e2e-billing-probe，形状对齐
// 插件 catalogRefresh 的 billing.mode=multiplier + credits 与 modalities）
// → 启用插件、建插件 kind 平台行、手动刷新模型目录 → 宿主内存目录 → 面板
// 「自定义模型」弹窗的只读计费行显示「平台报价 倍率 ×0.69」；没报计费的同目录
// 模型什么都不摆。
//
// 这里不直接写库伪造 stored catalog：目录只经真宿主 RPC 与插件 catalogRefresh 落地，
// 再走宿主 → 面板的倍率回显段。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import { adminRpc, dropPlatform, openPlatforms, setPluginState } from './panel.ts';
import {
  expectBillingLine,
  expectNoBilling,
  openModels,
  pickModel,
} from './panel-model-dialog.ts';

const PLUGIN_ID = 'e2e-billing-probe'; // privacy:allow — 合成 fixture 插件 id
const KIND = 'e2e-billing-workbuddy';
const PLATFORM_ID = 'e2e-billing-row';
const LABEL = 'E2E 计费探针站';
const PRICED = 'e2e-wb-0.69';
const UNPRICED = 'e2e-wb-unpriced';

type CatalogModel = {
  id?: string;
  displayName?: string;
  credits?: number;
  billing?: { mode?: string; credits?: number };
};

test('插件目录的计费倍率透到面板模型弹窗：平台报价倍率 ×0.69；未报计费的模型不摆价格', async ({
  app,
  screen,
  browser,
}) => {
  await dropPlatform(PLATFORM_ID).catch(() => {});
  await setPluginState(PLUGIN_ID, 'PLUGIN_STATE_ACTIVE');
  await adminRpc('AddPlatform', { id: PLATFORM_ID, label: LABEL, kind: KIND });

  try {
    // 手动刷新触发插件 catalogRefresh，宿主把完整 CatalogModel 收进内存目录。
    const refreshed = await adminRpc<{ ok?: boolean; models?: string[] }>(
      'RefreshPlatformModels',
      { platformId: PLATFORM_ID },
    );
    expect(refreshed.ok).toBe(true);
    expect(refreshed.models).toEqual([PRICED, UNPRICED]);

    // 服务端目录确实是插件报出来的那份：倍率由插件报出（模态只进宿主内部目录，admin RPC 不暴露），未报价那条没有 billing。
    const listed = await adminRpc<{ models?: CatalogModel[] }>('ListModels', {
      upstreamId: PLATFORM_ID,
    });
    const models = listed.models ?? [];
    const priced = models.find((item) => item.id === PRICED);
    const unpriced = models.find((item) => item.id === UNPRICED);
    expect(priced?.credits).toBe(0.69);
    expect(priced?.billing?.mode).toBe('multiplier');
    expect(priced?.billing?.credits).toBe(0.69);
    expect(unpriced?.billing).toBeUndefined();

    await app.open();
    await openPlatforms(screen, browser);
    const dialog = await openModels(screen, LABEL);

    await pickModel(screen, dialog, PRICED);
    await expectBillingLine(dialog, '平台报价', '倍率 ×0.69');
    // 计费直接展开：目录报的倍率已经预填在编辑框里（0.69），不用先点开「计费方式」
    // —— 这是目录预填，不是人工覆盖值（来源行仍是「平台报价」）。
    await expect(dialog.getByRole('button', { name: '计费方式' })).toHaveCount(0);
    await expect(dialog.getByLabel('计费倍率', { exact: true })).toHaveValue('0.69');
    await expect(dialog.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('');
    // 同目录里没报计费的那条不摆价格（不是 0，也不是 ×0）。
    await pickModel(screen, dialog, UNPRICED);
    await expectNoBilling(dialog);
  } finally {
    await setPluginState(PLUGIN_ID, 'PLUGIN_STATE_OFF').catch(() => {});
    await dropPlatform(PLATFORM_ID).catch(() => {});
  }
});
