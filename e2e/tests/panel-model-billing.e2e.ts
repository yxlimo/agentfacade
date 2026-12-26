// tests/panel-model-billing.e2e.ts — 「自定义模型」弹窗里那行只读的「平台报价 …」。
//
// 实现是 `web/src/features/open-platforms/model-billing.ts` 的 billingLine()：
// 目录里这条模型报了计费就摆一行，写不出来就一个字都不摆。这份用例对着假上游
// 回放一份**编出来的**目录（`test/fixtures/panel-e2e/catalog-models-billing.json`，
// 不是实录），同一个平台里三条模型各占一种情形：
//
//   · billing-probe-priced   输入 8 / 输出 28 / 缓存读 2（每百万 token，美元）；
//   · billing-probe-partial  没有缓存读 → 只有前两项；
//   · billing-probe-unpriced 完全没有报价 → 一个字都不摆。
//
// 最后切回有价的再切回没价的：那行跟着选中项走，不是残留在页面上。
//
// 计费描述符按平台行的**id** 认（`lib/catalog/catalog-billing.ts` 的 `descriptorFor`）。
// 厂商那几族的描述符随它们的 kind 一起没了，还活着的非方言描述符只剩
// `opencode-go` 这一条（一行 kind=openai、自己的 base_url）——所以这一行就叫
// 那个 id。厂商 kind 已经不在了，建平台用的就是 openai。目录那一趟打在假上游的
// `/billing/v1/models` 上（tests/panel-upstream.ts），不碰真上游。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import { adminRpc, clearLeftoverOverrides, dropPlatform, openCataloguedPlatform, rowOf } from './panel.ts';
import { startPanelUpstream } from './panel-upstream.ts';
import {
  ACCOUNT_KEY,
  PARTIAL,
  PRICED,
  UNPRICED,
  enterPanel,
  expectBillingLine,
  expectNoBilling,
  openModels,
  pickModel,
  saveAndClose,
  savedOverride,
} from './panel-model-dialog.ts';

test('自定义模型（上游报了价）：有价的摆一行、没报价的一个字不摆；那行跟着选中项走', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startPanelUpstream();
  upstream.reset();

  // 描述符按行的 id 认：这一行就叫 `opencode-go`（见文件开头）。
  const platform = 'opencode-go';
  const label = 'E2E 计费站';
  try {
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/billing/v1',
      accountAlias: '计费一号',
      key: ACCOUNT_KEY,
      modelCount: 3,
    });
    expect(
      upstream.hits.filter((hit) => hit.path === '/billing/v1/models'),
    ).toHaveLength(1);

    const dialog = await openModels(screen, label);

    // ── 三个价都在，单位也在 ──────────────────────────────────────
    await pickModel(screen, dialog, PRICED);
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $8 / 输出 $28 / 缓存读 $2 每百万 token',
    );
    const pricedText = (await dialog.textContent()) ?? '';
    expect(pricedText).toContain('$8');
    expect(pricedText).toContain('$28');
    expect(pricedText).toContain('$2');
    expect(pricedText).toContain('每百万 token');
    // 计费直接展开、目录价预填：币种是目录的 USD，输入 8 / 输出 28 / 缓存读 2 已经摆在
    // 编辑框里，倍率那格是空的（目录没报倍率）；不用先点开「计费方式」。
    await expect(dialog.getByRole('button', { name: '计费方式' })).toHaveCount(0);
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('USD');
    await expect(dialog.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('8');
    await expect(dialog.getByLabel('输出 / 1M Tokens', { exact: true })).toHaveValue('28');
    await expect(dialog.getByLabel('缓存读 / 1M Tokens', { exact: true })).toHaveValue('2');
    await expect(dialog.getByLabel('计费倍率', { exact: true })).toHaveValue('');
    // ── 没报缓存读：就只有前两项 ───────────────────────────────────
    await pickModel(screen, dialog, PARTIAL);
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $3 / 输出 $15 每百万 token',
    );
    const partialText = (await dialog.textContent()) ?? '';
    expect(partialText).not.toContain('缓存读 $');
    // 预填跟着目录走：输入 3 / 输出 15 摆着，目录没报的缓存读那格是空的（不是 0）。
    await expect(dialog.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('3');
    await expect(dialog.getByLabel('输出 / 1M Tokens', { exact: true })).toHaveValue('15');
    await expect(dialog.getByLabel('缓存读 / 1M Tokens', { exact: true })).toHaveValue('');
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('USD');

    // ── 完全没有报价：一个字都不摆 ───────────────────────────────
    await pickModel(screen, dialog, UNPRICED);
    await expectNoBilling(dialog);
    // 编辑框也不预填「不知道」：四个单价与倍率全空、币种回落默认 CNY —— 不许把未知摆成 0。
    await expect(dialog.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('输出 / 1M Tokens', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('缓存读 / 1M Tokens', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('计费倍率', { exact: true })).toHaveValue('');
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('CNY');

    // ── 跟着选中项走：切回有价的，那行回来；再切回没价的，那行消失 ────
    await pickModel(screen, dialog, PRICED);
    await expectBillingLine(dialog, '平台报价', '输入 $8');
    await pickModel(screen, dialog, UNPRICED);
    await expectNoBilling(dialog);

    // ── 网关那一侧的解析也对得上（界面「不摆」不能是「billing 丢了」）──
    // 有价那条带币种与那三个数；没报价那条是缺键（undefined），不是 0。
    const listed = await adminRpc<{
      models?: Array<{
        id: string;
        billing?: {
          unknown?: boolean;
          currency?: string;
          inputPerMillion?: number;
          outputPerMillion?: number;
        };
      }>;
    }>('ListModels', { upstreamId: platform });
    const models = listed.models ?? [];
    const unpriced = models.find((model) => model.id === UNPRICED);
    expect(unpriced?.billing).toBeUndefined();
    const priced = models.find((model) => model.id === PRICED);
    expect(priced?.billing?.currency).toBe('USD');
    expect(priced?.billing?.inputPerMillion).toBe(8);
    expect(priced?.billing?.outputPerMillion).toBe(28);

    await browser.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    await dropPlatform(platform).catch(() => {});
  }
});

test('目录预填价未触碰不写回：PRICED 只改显示名保存，库里只有显示名、计费整块没落库，重开仍是平台报价', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startPanelUpstream();
  upstream.reset();
  const platform = 'opencode-go';
  const label = 'E2E 预填价站';
  await openCataloguedPlatform(app, screen, browser, {
    id: platform,
    label,
    catalogPath: '/billing/v1',
    accountAlias: '计费一号',
    key: ACCOUNT_KEY,
    modelCount: 3,
    clearLeftoverOverrides: true,
  });
  try {
    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, PRICED);

    // 目录价预填在编辑框里摆着（USD 8/28/2），这一轮只碰显示名。
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('USD');
    await expect(dialog.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('8');
    await expect(dialog.getByLabel('输出 / 1M Tokens', { exact: true })).toHaveValue('28');
    await expect(dialog.getByLabel('缓存读 / 1M Tokens', { exact: true })).toHaveValue('2');
    await dialog.getByLabel('显示名').fill('E2E 预填价改名');
    await saveAndClose(dialog);

    // 库里只有显示名那一格：预填的计费整块（方式/币种/三格单价/倍率）一个都没写回。
    const saved = await savedOverride(platform, PRICED);
    expect(saved?.displayName).toBe('E2E 预填价改名');
    expect(saved?.billingMode).toBeUndefined();
    expect(saved?.billingCurrency).toBeUndefined();
    expect(saved?.billingInputPerMillion).toBeUndefined();
    expect(saved?.billingOutputPerMillion).toBeUndefined();
    expect(saved?.billingCacheReadPerMillion).toBeUndefined();
    expect(saved?.billingMultiplier).toBeUndefined();

    // 重开：来源仍是平台报价（不是人工填写），显示名是改过的那份，
    // 编辑框里摆的仍是目录预填价。
    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, PRICED);
    await expectBillingLine(
      reopened,
      '平台报价',
      '输入 $8 / 输出 $28 / 缓存读 $2 每百万 token',
    );
    await expect(reopened.getByLabel('显示名')).toHaveValue('E2E 预填价改名');
    await expect(reopened.getByLabel('输入 / 1M Tokens', { exact: true })).toHaveValue('8');
    await expect(reopened.getByRole('combobox', { name: '币种' })).toContainText('USD');

    await browser.keyboard.press('Escape');
    await expect(reopened).toBeHidden();
  } finally {
    await clearLeftoverOverrides(platform).catch(() => {});
    await dropPlatform(platform).catch(() => {});
  }
});
