// tests/panel-model-billing-override.e2e.ts — 「自定义模型」弹窗里计费的人工覆盖。
//
// 实现分两半，这条链两端都要走到：
//
//   · 界面（web/src/features/open-platforms/models-dialog.tsx 的 BillingFields）：
//     计费直接展开：币种、四个单价（输入 / 输出 / 缓存读 / 缓存维持）
//     与计费倍率同时摆着 —— 不再按「计费方式」四档二选一，填了哪格就发哪格；
//     目录报的价预填在编辑框里，没碰计费时不写回（见 billing 用例的未触碰那条）；
//   · 合成（lib/catalog/catalog-billing.ts 的 overrideBilling，经 lib/catalog/model-overrides.ts
//     在目录上生效）：人工那份盖掉上游报的那份，`overridden` 说明来处。
//
// 目录对着假上游回放 `test/fixtures/panel-e2e/catalog-models-billing.json`（编造的，
// 不是实录），同一个平台里三条模型：PRICED（USD 8/28/2）、PARTIAL、UNPRICED（一个
// 字没报）。上游没报的那条正是最需要手填的场景，所以好几个用例落在它身上。
//
// 七条用例：
//   1. 上游没报也能填：UNPRICED 计费直接展开、币种 CNY、填 8/28/2，保存重开仍在，
//      来源是「人工填写」；
//   2. 人工盖上游：PRICED 目录报的是 USD 8/28/2（预填在编辑框里），把币种换成 CNY ——
//      数字相同币种不同，`overridden` 不比数值，回显必须是人工那份（¥，不是 $）；
//   3. 按倍率：清掉预填单价再填 1.5，库里只有倍率没有人工单价，回显「倍率 ×1.5」；
//   4. 读回旧的人工「不收费」：回显「不收费」；删掉人工条目回到上游报价，库里那格也没了；
//   5. 校验：单价填负数保存被挡，提示指名是哪一格，机器码不上界面；
//   6. 0 是免费：输入 0、输出 5，保存后回显输入是 ¥0，不是「未填写」；
//   7. 预填价可编辑保存：PRICED 输入价 8 改 9，库里落的是人工 $9/$28/$2。
//
// 计费描述符按平台行的 **id** 认（lib/catalog/catalog-billing.ts 的 descriptorFor），
// 现存的非方言描述符只有 `opencode-go` 一条，所以每个用例的平台都得叫这个 id。
// 删平台不清 platform_model_override 表（DeletePlatform 没碰它），同 id 重建会把
// 上一条用例的人工条目带回来 —— 所以每条用例开头先把残留清干净。
//
// 回显那行只读文字是「来源 span + 正文」拼的一段，两个文本节点连着：整行的断言
// 按 `textContent` 判（短的那几个来源词可以直接 getByText）。目录那一趟打在假上游
// 的 `/billing/v1/models` 上（tests/panel-upstream.ts），不碰真上游。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  adminRpc,
  clearLeftoverOverrides,
  dropPlatform,
  openCataloguedPlatform,
  rowOf,
} from './panel.ts';
import {
  ACCOUNT_KEY,
  PRICED,
  UNPRICED,
  expectBillingLine,
  openModels,
  pickModel,
  pickOption,
  saveAndClose,
  saveButton,
  savedOverride,
} from './panel-model-dialog.ts';





/** 「币种」那一格选一个币种。 */
async function pickCurrency(
  screen: Screen,
  dialog: Locator,
  label: string,
): Promise<void> {
  await pickOption(
    screen,
    dialog.getByRole('combobox', { name: '币种' }),
    label,
  );
  await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText(label);
}

/** 计费直接展开在对话框最下面：没有「计费方式」折叠按钮，币种那一格一开弹窗就在。 */
async function expectBillingExpanded(dialog: Locator): Promise<void> {
  await expect(dialog.getByRole('button', { name: '计费方式' })).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: '币种' })).toBeVisible();
}

/** 按 token 的四个单价输入，按标签找（标签带着每百万 token / 每小时的基数）。 */
const PRICE_LABELS = {
  input: '输入 / 1M Tokens',
  output: '输出 / 1M Tokens',
  cacheRead: '缓存读 / 1M Tokens',
  cacheRetention: '缓存维持 / 1M Tokens/Hour',
} as const

function priceField(
  dialog: Locator,
  which: keyof typeof PRICE_LABELS,
): Locator {
  return dialog.getByLabel(PRICE_LABELS[which], { exact: true });
}

/** 「计费倍率」那一格。 */
function multiplierField(scope: Locator): Locator {
  return scope.getByLabel('计费倍率', { exact: true });
}


test('上游没报也能填：UNPRICED 计费直接展开，CNY 8/28/2，保存重开仍在，来源人工填写', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 人工计费站';
  const row = await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
    label,
    catalogPath: '/billing/v1',
    accountAlias: '计费一号',
    key: ACCOUNT_KEY,
    modelCount: 3,
    clearLeftoverOverrides: true,
  });
  try {
    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, UNPRICED);

    // 上游一个字没报，计费那一块照样直接摆开 —— 那正是最需要手填的场景；格子全空。
    await expectBillingExpanded(dialog);
    await expect(priceField(dialog, 'input')).toHaveValue('');
    await expect(priceField(dialog, 'output')).toHaveValue('');
    await expect(priceField(dialog, 'cacheRead')).toHaveValue('');
    await expect(multiplierField(dialog)).toHaveValue('');

    // 币种默认 CNY；下拉能换到 USD 再换回来，存下去的还是选中的 CNY。
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('CNY');
    await pickCurrency(screen, dialog, 'USD');
    await pickCurrency(screen, dialog, 'CNY');
    await priceField(dialog, 'input').fill('8');
    await priceField(dialog, 'output').fill('28');
    await priceField(dialog, 'cacheRead').fill('2');
    await expect(saveButton(dialog)).toBeEnabled();
    await saveAndClose(dialog);

    // 库里存的是人工那份：币种与三个单价都在，方式由后端按填的格推断为 token。
    const saved = await savedOverride('opencode-go', UNPRICED);
    expect(saved?.billingMode).toBe('token');
    expect(saved?.billingCurrency).toBe('CNY');
    expect(saved?.billingInputPerMillion).toBe(8);
    expect(saved?.billingOutputPerMillion).toBe(28);
    expect(saved?.billingCacheReadPerMillion).toBe(2);

    // 重开仍在，来源写「人工填写」，不是上游报价。
    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, UNPRICED);
    await expectBillingLine(
      reopened,
      '人工填写',
      '输入 ¥8 / 输出 ¥28 / 缓存读 ¥2 每百万 token',
    );
    await expectBillingExpanded(reopened);
    await expect(priceField(reopened, 'input')).toHaveValue('8');
    await expect(priceField(reopened, 'output')).toHaveValue('28');
    await expect(priceField(reopened, 'cacheRead')).toHaveValue('2');
    await expect(row).toBeVisible();
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('人工盖上游：目录报 USD 8/28/2，人工写成 CNY 8/28/2，回显是人工那份', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 盖价站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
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
    // 先看见上游那份：来源「平台报价」，美元符号。
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $8 / 输出 $28 / 缓存读 $2 每百万 token',
    );

    // 目录价已预填在编辑框里（USD 8/28/2）：数字照抄上游，只把币种换成 CNY ——
    // `overridden` 不比数值，写下去就是人工的。
    await expectBillingExpanded(dialog);
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('USD');
    await expect(priceField(dialog, 'input')).toHaveValue('8');
    await pickCurrency(screen, dialog, 'CNY');
    await priceField(dialog, 'input').fill('8');
    await priceField(dialog, 'output').fill('28');
    await priceField(dialog, 'cacheRead').fill('2');
    await saveAndClose(dialog);

    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, PRICED);
    // 是人工那份，不是上游那份：来源换了，币种符号也换了。
    await expectBillingLine(
      reopened,
      '人工填写',
      '输入 ¥8 / 输出 ¥28 / 缓存读 ¥2 每百万 token',
    );
    const text = (await reopened.textContent()) ?? '';
    expect(text).not.toContain('$8');
    expect(text).not.toContain('平台报价');

    const saved = await savedOverride('opencode-go', PRICED);
    expect(saved?.billingMode).toBe('token');
    expect(saved?.billingCurrency).toBe('CNY');
    expect(saved?.billingInputPerMillion).toBe(8);
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('按倍率：清掉预填单价后填 1.5，库里只有倍率没有人工单价，回显倍率 ×1.5', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 倍率计费站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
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
    await expectBillingExpanded(dialog);
    // 目录价预填在单价三格里：要纯倍率计费，得先把预填价清掉 —— 留着的话保存会把
    // 预填价当成人工价一起写下去（碰了计费整块一起发）。
    await expect(priceField(dialog, 'input')).toHaveValue('8');
    await priceField(dialog, 'input').fill('');
    await priceField(dialog, 'output').fill('');
    await priceField(dialog, 'cacheRead').fill('');
    // 币种也切回默认的 CNY：只剩币种（预填的 USD）而没单价时，后端会把整块推断成
    // token 模式，倍率就盖不过去 —— 这一步是「纯倍率」的前提条件。
    await pickCurrency(screen, dialog, 'CNY');
    await multiplierField(dialog).fill('1.5');
    await saveAndClose(dialog);

    const saved = await savedOverride('opencode-go', PRICED);
    expect(saved?.billingMode).toBe('multiplier');
    expect(saved?.billingMultiplier).toBe(1.5);
    // 清掉的预填单价没有被当成人工价落库：库里只有倍率这一格是人工的。
    expect(saved?.billingInputPerMillion).toBeUndefined();
    expect(saved?.billingOutputPerMillion).toBeUndefined();
    expect(saved?.billingCacheReadPerMillion).toBeUndefined();

    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, PRICED);
    await expectBillingLine(reopened, '人工填写', '倍率 ×1.5');
    // 回显是人工倍率那份：倍率填着 1.5，按 token 的单价三格空着（目录那份价已被人工
    // 倍率覆盖，编辑框不再摆预填价；和上面库里断言 undefined 是同一件事的两头）。
    await expectBillingExpanded(reopened);
    await expect(multiplierField(reopened)).toHaveValue('1.5');
    await expect(priceField(reopened, 'input')).toHaveValue('');
    await expect(priceField(reopened, 'output')).toHaveValue('');
    await expect(priceField(reopened, 'cacheRead')).toHaveValue('');
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('读回旧的人工「不收费」：回显不收费；删掉人工条目回到上游报价，库里那格也没了', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 不收费站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
    label,
    catalogPath: '/billing/v1',
    accountAlias: '计费一号',
    key: ACCOUNT_KEY,
    modelCount: 3,
    clearLeftoverOverrides: true,
  });
  try {
    // 旧的（或接口直接写的）人工「不收费」条目：界面已不提供设置入口，但读回要认。
    await adminRpc('SetModelOverrides', {
      platformId: 'opencode-go',
      overrides: [{ id: PRICED, billingMode: 'none' }],
    });
    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, PRICED);
    // 明确说了不收费 —— 是「不收费」三个字（人工那份），不是 0，也不是空白。
    await expectBillingLine(dialog, '人工填写', '不收费');
    const charged = (await dialog.textContent()) ?? '';
    expect(charged).not.toContain('$8');

    // 删掉这条人工条目：回到上游报价，库里那格也没了。
    await dialog.getByRole('button', { name: `删除 ${PRICED}` }).click();
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $8 / 输出 $28 / 缓存读 $2 每百万 token',
    );
    await expect(dialog.getByText('人工填写', { exact: true })).toHaveCount(0);
    await expect(
      dialog.getByText('不收费', { exact: true, visible: true }),
    ).toHaveCount(0);

    const saved = await savedOverride('opencode-go', PRICED);
    expect(saved).toBeUndefined();
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('校验：单价填负数保存被挡，提示指名是哪一格，机器码不上界面', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 校验计费站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
    label,
    catalogPath: '/billing/v1',
    accountAlias: '计费一号',
    key: ACCOUNT_KEY,
    modelCount: 3,
    clearLeftoverOverrides: true,
  });
  try {
    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, UNPRICED);
    await expectBillingExpanded(dialog);
    await priceField(dialog, 'input').fill('-1');
    await priceField(dialog, 'output').fill('28');

    // 保存被挡：提示带着是哪一格（带模型 id 与「输入单价」），不是笼统的「格式不对」，
    // 也不把机器码（MODEL_BILLING_INVALID）当人话摆出来。
    const alert = dialog.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('输入单价：不能是负数');
    await expect(alert).toContainText(UNPRICED);
    const text = (await dialog.textContent()) ?? '';
    expect(text).not.toContain('MODEL_BILLING_INVALID');
    await expect(saveButton(dialog)).toBeDisabled();

    // 改成正数：这一格的毛病没了，保存能用。
    await priceField(dialog, 'input').fill('8');
    await expect(alert).toBeHidden();
    await expect(saveButton(dialog)).toBeEnabled();
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('0 是免费：输入 0、输出 5，保存成功，回显输入是 ¥0 不是未填写', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 零价计费站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
    label,
    catalogPath: '/billing/v1',
    accountAlias: '计费一号',
    key: ACCOUNT_KEY,
    modelCount: 3,
    clearLeftoverOverrides: true,
  });
  try {
    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, UNPRICED);
    await expectBillingExpanded(dialog);
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('CNY');
    await priceField(dialog, 'input').fill('0');
    await priceField(dialog, 'output').fill('5');
    await saveAndClose(dialog);

    const saved = await savedOverride('opencode-go', UNPRICED);
    expect(saved?.billingInputPerMillion).toBe(0);
    expect(saved?.billingOutputPerMillion).toBe(5);

    // 回显：0 摆出来是 ¥0 —— 0 是免费，不是「没填」。
    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, UNPRICED);
    await expectBillingLine(
      reopened,
      '人工填写',
      '输入 ¥0 / 输出 ¥5 每百万 token',
    );
    await expectBillingExpanded(reopened);
    await expect(priceField(reopened, 'input')).toHaveValue('0');
    await expect(priceField(reopened, 'output')).toHaveValue('5');
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});

test('预填价可编辑保存：PRICED 输入价 8 改 9，库里落人工 $9/$28/$2，重开回显人工份', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 改预填价站';
  await openCataloguedPlatform(app, screen, browser, {
    id: 'opencode-go',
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

    // 目录价预填直接摆开（USD 8/28/2）：改掉输入价那一格，其余照着目录那份一起发。
    await expectBillingExpanded(dialog);
    await expect(dialog.getByRole('combobox', { name: '币种' })).toContainText('USD');
    await expect(priceField(dialog, 'input')).toHaveValue('8');
    await expect(priceField(dialog, 'output')).toHaveValue('28');
    await expect(priceField(dialog, 'cacheRead')).toHaveValue('2');
    await priceField(dialog, 'input').fill('9');
    await saveAndClose(dialog);

    const saved = await savedOverride('opencode-go', PRICED);
    expect(saved?.billingMode).toBe('token');
    expect(saved?.billingCurrency).toBe('USD');
    expect(saved?.billingInputPerMillion).toBe(9);
    expect(saved?.billingOutputPerMillion).toBe(28);
    expect(saved?.billingCacheReadPerMillion).toBe(2);

    // 重开：来源是人工填写那份，价是改过的 $9/$28/$2，不是目录的 $8 起头那份。
    const reopened = await openModels(screen, label);
    await pickModel(screen, reopened, PRICED);
    await expectBillingLine(
      reopened,
      '人工填写',
      '输入 $9 / 输出 $28 / 缓存读 $2 每百万 token',
    );
    await expectBillingExpanded(reopened);
    await expect(priceField(reopened, 'input')).toHaveValue('9');
    await expect(priceField(reopened, 'output')).toHaveValue('28');
    await expect(priceField(reopened, 'cacheRead')).toHaveValue('2');
  } finally {
    // 删平台不清人工条目那张表：走之前把这一轮写下的清掉，别串给下一轮。
    await clearLeftoverOverrides('opencode-go').catch(() => {});
    await dropPlatform('opencode-go').catch(() => {});
  }
});
