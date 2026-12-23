// tests/panel-models.e2e.ts — 「自定义模型」弹窗。
//
// 弹窗现在的样子（web/src/features/open-platforms/models-dialog.tsx）：
//
//   · 「是否支持 thinking」一个下拉，三档：不支持 thinking / 固定档位 / 档位可选；
//   · 「是否支持 Tool Call」一个下拉：用原来的值 / 是 / 否；
//   · 「可选档位」是一个多选下拉按钮（共享组件 model-levels-field.tsx），按钮正文就是
//     现在选着的那几档，点开是固定七档（off/minimal/low/medium/high/xhigh/max）的
//     复选项 `menuitemcheckbox`；目录报的档位默认选着，人工改过的写回 `effort_options`；
//   · 选「不支持 thinking」或「固定档位」时，「可选档位」按钮仍在原地但灰着不可展开；
//   · 新填一条模型的默认值是：档位可选、选着 low/medium/high，Tool Call 是「是」。
//
// 两条用例分别走这两条路：
//
//   1. 空目录（平台还没拉过目录）：手填一个 id → 默认值就在 → 档位全取消时当场挡住，
//      再勾两档存下来。
//   2. 目录里报了档位：默认选着目录那三档；勾掉一档切走再切回来，摆出来的仍是目录
//      那三档（不是这一行上一回改剩的那串）；再勾掉并存下来，重开只剩两档；换到另一条
//      模型时摆的是那一条自己的目录档位。
//
// 目录那份答复由假上游回放。带档位的那一份**不是实录**：真录到的那份里没有一个
// 模型报档位，而这条路必须由上游报出来才验得到（见 `tests/panel-upstream.ts` 里
// `/efforts/v1/models` 那一段）。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  addAccount,
  adminRpc,
  dropPlatform,
  expectSamePage,
  expectActionColumnCentered,
  login,
  markPage,
  publishedModel,
  seedOpenPlatform,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import {
  ACCOUNT_KEY,
  LARGE,
  LEVEL_OPTIONS,
  SMALL,
  closeLevels,
  enterPanel,
  levelItem,
  levelTrigger,
  openLevels,
  openModels,
  pickModel,
  pickOption,
  rowOf,
  savedOverride,
} from './panel-model-dialog.ts';
import { UPSTREAM_BASE, startPanelUpstream } from './panel-upstream.ts';

/** 弹窗里那条挡住保存的说明（`model-overrides.ts` 的原文）。 */
const EFFORT_PROBLEM = '档位可选，就至少留一档';

/** 「是否支持 thinking」的三个选项，逐字（契约就写这几个字）。 */
const THINKING_OPTIONS = ['不支持 thinking', '固定档位', '档位可选'] as const;

/** 「是否支持 Tool Call」的三个选项，逐字。 */
const TOOL_OPTIONS = ['用原来的值', '是', '否'] as const;


test('自定义模型（目录空）：新行默认档位可选并选着 low/medium/high，Tool Call 默认是；档位全取消时挡住并当场说清', async ({
  app,
  screen,
  browser,
}) => {
  // 空的开放平台：目录是空的，所以一进去就是「手填一个 id」那种形态。
  await seedOpenPlatform('e2e-models', 'E2E 模型站');
  try {
    await app.open();
    await enterPanel(screen, browser);
    const dialog = await openModels(screen, 'E2E 模型站');
    await expect(dialog.getByLabel('模型 id')).toBeVisible();

    // 手填一个新 id：这一格就是「要加的模型」，保存能点。
    await dialog.getByLabel('模型 id').fill('my-own-model');
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();

    // 新模型默认：档位可选、选着三档；Tool Call 默认「是」。
    const thinking = dialog.getByRole('combobox', { name: '是否支持 thinking' });
    await expect(thinking).toContainText('档位可选');
    const trigger = levelTrigger(dialog);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('low, medium, high');
    const toolCall = dialog.getByRole('combobox', { name: '是否支持 Tool Call' });
    await expect(toolCall).toContainText('是');

    // 「是否支持 thinking」三档逐字；切到不支持后档位按钮灰着仍在原地。
    await thinking.click();
    for (const label of THINKING_OPTIONS) {
      await expect(screen.getByRole('option', { name: label, exact: true })).toBeVisible();
    }
    await screen.getByRole('option', { name: '不支持 thinking', exact: true }).click();
    await expect(screen.getByRole('option', { name: '档位可选', exact: true })).toBeHidden();
    await expect(trigger).toBeVisible();
    await expect(trigger).toBeDisabled();

    // 「是否支持 Tool Call」三档逐字。
    await toolCall.click();
    for (const label of TOOL_OPTIONS) {
      await expect(screen.getByRole('option', { name: label, exact: true })).toBeVisible();
    }
    await browser.keyboard.press('Escape');
    await expect(screen.getByRole('option', { name: '用原来的值', exact: true })).toBeHidden();

    // 切回「档位可选」：这一行自己的三档仍选着。
    await pickOption(screen, thinking, '档位可选');
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('low, medium, high');

    // 七档固定都在，默认选着三档；把三档全取消 → 当场挡住并说清。
    await openLevels(screen, dialog);
    for (const level of LEVEL_OPTIONS) {
      await expect(levelItem(screen, level)).toBeVisible();
    }
    for (const level of ['low', 'medium', 'high']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'true');
      await levelItem(screen, level).click();
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'false');
    }
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('—');
    await expect(dialog.getByRole('alert')).toContainText(EFFORT_PROBLEM);
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();

    // 再勾 low / high 两档：那一句没了，保存又能点了。
    await openLevels(screen, dialog);
    await levelItem(screen, 'low').click();
    await levelItem(screen, 'high').click();
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('low, high');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();

    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    await expectSamePage(browser);

    // 存下来了：服务端那边这一条带着勾上的那两档（按固定顺序），thinking 与 toolCall 是默认的。
    const mine = await savedOverride('e2e-models', 'my-own-model');
    expect(mine).toBeTruthy();
    expect(mine?.effortOptions?.levels).toEqual(['low', 'high']);
    expect(mine?.reasoning).toBe(true);
    expect(mine?.toolCall).toBe(true);

    // 再打开弹窗还在（不是只活在这一次渲染里）。
    const row = rowOf(screen, 'E2E 模型站');
    await row.getByRole('button', { name: /个模型/ }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('共 1 个模型')).toBeVisible();
    const shown = await dialog
      .getByRole('combobox', { name: '模型 id' })
      .textContent();
    expect(shown).toContain('my-own-model');
    await expect(levelTrigger(dialog)).toContainText('low, high');
    await browser.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    await adminRpc('DeleteModelOverride', {
      platformId: 'e2e-models',
      modelId: 'my-own-model',
    }).catch(() => {});
    await dropPlatform('e2e-models').catch(() => {});
  }
});

test('自定义模型（目录报了档位）：默认选着目录三档，切走再切回仍是目录那三档，勾掉并存下来重开只剩两档', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startPanelUpstream();
  upstream.reset();

  const platform = 'e2e-model-tiers';
  const label = 'E2E 档位站';
  try {
    // 平台的地址就是假上游那条「带档位的目录」的路由。
    await seedPlatform({
      id: platform,
      label,
      kind: 'openai',
      baseUrl: `${UPSTREAM_BASE}/efforts/v1`,
    });
    const account = await addAccount(platform, '档位一号');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    // 先把目录拉进面板（这一颗数据来自假上游那份答复，不是面板自己编的）。
    await enterPanel(screen, browser);
    const row = rowOf(screen, label);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '刷新模型目录' }).click();
    await expect(row).toContainText('2 个模型');
    expect(
      upstream.hits.filter((hit) => hit.path === '/efforts/v1/models'),
    ).toHaveLength(1);

    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, LARGE);

    // 目录报了三档：默认就是「档位可选」，按钮正文是目录那三档。
    const thinking = dialog.getByRole('combobox', { name: '是否支持 thinking' });
    await expect(thinking).toContainText('档位可选');
    const trigger = levelTrigger(dialog);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('low, medium, high');

    // 勾得动、也勾得掉：取消第三档。
    await openLevels(screen, dialog);
    for (const level of ['low', 'medium', 'high']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'true');
    }
    for (const level of ['off', 'minimal', 'xhigh', 'max']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'false');
    }
    await levelItem(screen, 'high').click();
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('low, medium');

    // 切到「不支持 thinking」：按钮仍在原地但灰着不可展开。
    await pickOption(screen, thinking, '不支持 thinking');
    await expect(trigger).toBeVisible();
    await expect(trigger).toBeDisabled();

    // 切回「档位可选」：摆出来的还是目录那三档，不是这一行上一回改剩的两档。
    await pickOption(screen, thinking, '档位可选');
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('low, medium, high');

    // 再勾掉 high，留前面两档，存下来。
    await openLevels(screen, dialog);
    await levelItem(screen, 'high').click();
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('low, medium');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    // 存的就是勾上的那两档（顺序按固定档位顺序）。
    const mine = await savedOverride(platform, LARGE);
    expect(mine?.effortOptions?.levels).toEqual(['low', 'medium']);

    // 再打开：人工条目叠进目录，所以这一条现在只有两档选着；high 那一项仍在菜单里但没勾。
    await row.getByRole('button', { name: /个模型/ }).click();
    await expect(dialog).toBeVisible();
    await pickModel(screen, dialog, LARGE);
    await expect(levelTrigger(dialog)).toContainText('low, medium');
    await openLevels(screen, dialog);
    await expect(levelItem(screen, 'low')).toHaveAttribute('aria-checked', 'true');
    await expect(levelItem(screen, 'medium')).toHaveAttribute('aria-checked', 'true');
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);

    // 切「不支持」再切回「档位可选」：仍是从目录（含人工覆盖）现取的两档。
    const thinkingAgain = dialog.getByRole('combobox', {
      name: '是否支持 thinking',
    });
    await pickOption(screen, thinkingAgain, '不支持 thinking');
    await expect(levelTrigger(dialog)).toBeVisible();
    await expect(levelTrigger(dialog)).toBeDisabled();
    await pickOption(screen, thinkingAgain, '档位可选');
    await expect(levelTrigger(dialog)).toBeEnabled();
    await expect(levelTrigger(dialog)).toContainText('low, medium');

    // 换一条目录模型（它没被人工改过）：档位跟着这一条自己的目录值走，不串上一条。
    await pickModel(screen, dialog, SMALL);
    await expect(dialog.getByRole('combobox', { name: '是否支持 thinking' })).toContainText(
      '档位可选',
    );
    await expect(levelTrigger(dialog)).toContainText('low, high');
    await openLevels(screen, dialog);
    await expect(levelItem(screen, 'low')).toHaveAttribute('aria-checked', 'true');
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'true');
    await expect(levelItem(screen, 'medium')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);

    await browser.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    await adminRpc('DeleteModelOverride', { platformId: platform, modelId: LARGE }).catch(
      () => {},
    );
    await adminRpc('DeleteModelOverride', { platformId: platform, modelId: SMALL }).catch(
      () => {},
    );
    await dropPlatform(platform).catch(() => {});
  }
});

test('主路由模型：策略选按会话负载均衡，列表徽章、刷新与重新打开都回填这个策略', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-strategy-balance';
  const label = 'E2E 策略站';
  const modelId = 'e2e-balance-model';
  let saved = false;
  try {
    await seedOpenPlatform(platform, label);

    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '主路由模型' }).click();
    await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();

    // 先建一条默认策略的模型：用户看到的是「单一目标」。
    await screen.getByRole('button', { name: '新增' }).click();
    const create = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(create).toBeVisible();
    await create.getByLabel('对外 id').fill(modelId);
    await create.getByRole('tab', { name: /平台目标/ }).click();
    await create.getByLabel('平台组').click();
    await screen.getByRole('option', { name: /E2E 策略站/ }).click();
    await create
      .getByRole('textbox', { name: '平台模型 id' })
      .fill('fake-model-balance');
    await create.getByRole('button', { name: '保存' }).click();
    await expect(create).toBeHidden();
    saved = true;

    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await expect(row.getByText('单一目标')).toBeVisible();

    // 编辑：下拉里三档都在，选「按会话负载均衡」后权重说明跟着出现。
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(edit).toBeVisible();
    // 编辑对话框记住上次停的页签：新建时点过「平台目标」，策略在「基本」页，先切回去读。
    await edit.getByRole('tab', { name: '基本' }).click();
    const strategy = edit.getByRole('combobox', { name: '策略' });
    await expect(strategy).toHaveText('单一目标');
    await strategy.click();
    for (const option of ['单一目标', '依次回退', '按会话负载均衡']) {
      await expect(
        screen.getByRole('option', { name: option, exact: true }),
      ).toBeVisible();
    }
    await screen.getByRole('option', { name: '按会话负载均衡', exact: true }).click();
    await expect(
      screen.getByRole('option', { name: '按会话负载均衡', exact: true }),
    ).toBeHidden();
    await edit.getByRole('tab', { name: /平台目标/ }).click();
    await expect(
      edit.getByText('权重是被路由到这个目标的概率', { exact: false }),
    ).toBeVisible();

    // 权重说明是 balance 专属：切回 single / fallback 时同一句必须消失。
    const weightHint = edit.getByText('权重是被路由到这个目标的概率', { exact: false });
    for (const label of ['单一目标', '依次回退']) {
      await edit.getByRole('tab', { name: '基本' }).click();
      await pickOption(screen, strategy, label);
      await edit.getByRole('tab', { name: /平台目标/ }).click();
      await expect(weightHint).toHaveCount(0);
    }
    // 选回 balance 再保存：权重说明回来，落库的才是这个策略。
    await edit.getByRole('tab', { name: '基本' }).click();
    await pickOption(screen, strategy, '按会话负载均衡');
    await edit.getByRole('tab', { name: /平台目标/ }).click();
    await expect(weightHint).toBeVisible();

    await markPage(browser);
    await edit.getByRole('button', { name: '保存' }).click();
    await expect(edit).toBeHidden();
    await expectSamePage(browser);

    // 列表徽章换成新策略，旧的不再出现。
    await expect(row.getByText('按会话负载均衡')).toBeVisible();
    await expect(row.getByText('单一目标')).toHaveCount(0);

    // 整页刷新后仍是这个策略。
    await browser.goto('/admin/models');
    await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();
    const fresh = rowOf(screen, modelId);
    await expect(fresh.getByText('按会话负载均衡')).toBeVisible();

    // 重新打开对话框：下拉当前值回填 balance，不是退回单一目标。
    await fresh.getByRole('button', { name: '编辑' }).click();
    const again = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(again).toBeVisible();
    await again.getByRole('tab', { name: '基本' }).click();
    await expect(again.getByRole('combobox', { name: '策略' })).toHaveText(
      '按会话负载均衡',
    );
    await browser.keyboard.press('Escape');
    await expect(again).toBeHidden();
  } finally {
    if (saved) {
      await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
    }
    await dropPlatform(platform).catch(() => {});
  }
});

test('主路由模型：balance 下手填权重 7 / 3 存住，切回依次回退按位次推导成 2 / 1', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-weight-balance';
  const label = 'E2E 权重站';
  const modelId = 'e2e-weight-model';
  let saved = false;
  try {
    // 开放平台、没有模型目录：平台模型 id 是手填的输入框。
    await seedOpenPlatform(platform, label);

    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '主路由模型' }).click();
    await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();

    // 先建一条两目标的模型（默认策略是单一目标）。
    await screen.getByRole('button', { name: '新增' }).click();
    const create = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(create).toBeVisible();
    await create.getByLabel('对外 id').fill(modelId);
    await create.getByRole('tab', { name: /平台目标/ }).click();

    await create.getByLabel('平台组').click();
    await screen.getByRole('option', { name: /E2E 权重站/ }).click();
    await create.getByRole('textbox', { name: '平台模型 id' }).fill('fake-model-one');

    await create.getByRole('button', { name: '加一个目标' }).click();
    await create.getByLabel('平台组').nth(1).click();
    await screen.getByRole('option', { name: /E2E 权重站/ }).click();
    await create
      .getByRole('textbox', { name: '平台模型 id' })
      .nth(1)
      .fill('fake-model-two');

    // 换成「按会话负载均衡」：那里权重是份额，两行各有一格手填。
    await create.getByRole('tab', { name: '基本' }).click();
    await pickOption(
      screen,
      create.getByRole('combobox', { name: '策略' }),
      '按会话负载均衡',
    );
    await create.getByRole('tab', { name: /平台目标/ }).click();

    const weights = create.getByRole('spinbutton', { name: '权重' });
    await expect(weights).toHaveCount(2);
    // 切到 balance 的那一刻草稿被填成 2、1 —— 不是空，也不是 0。
    await expect(weights.nth(0)).toHaveValue('2');
    await expect(weights.nth(1)).toHaveValue('1');

    // ── e：填 7 / 3 → 保存 → 刷新 → 重开还是 7 / 3（走真后端，不是 mock） ──
    await weights.nth(0).fill('7');
    await weights.nth(1).fill('3');
    await create.getByRole('button', { name: '保存' }).click();
    await expect(create).toBeHidden();
    saved = true;

    const stored = await publishedModel(modelId);
    expect(stored?.strategy).toBe('balance');
    expect(stored?.targets.map((target) => [target.upstreamModel, target.weight])).toEqual([
      ['fake-model-one', 7],
      ['fake-model-two', 3],
    ]);

    // 整页刷新：权重是从库里读回来的，不是只活在这一次渲染里。
    await browser.goto('/admin/models');
    await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();
    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(edit).toBeVisible();
    await edit.getByRole('tab', { name: /平台目标/ }).click();
    await expect(edit.getByRole('spinbutton', { name: '权重' }).nth(0)).toHaveValue('7');
    await expect(edit.getByRole('spinbutton', { name: '权重' }).nth(1)).toHaveValue('3');

    // ── f：切回依次回退 → 权重回到位次推导（2 / 1），顺序没变 ──
    await edit.getByRole('tab', { name: '基本' }).click();
    await pickOption(
      screen,
      edit.getByRole('combobox', { name: '策略' }),
      '依次回退',
    );
    await edit.getByRole('tab', { name: /平台目标/ }).click();
    // 输入框让位给只读的位次权重。
    await expect(edit.getByRole('spinbutton', { name: '权重' })).toHaveCount(0);
    await expect(edit.getByText('权重 2')).toBeVisible();
    await expect(edit.getByText('权重 1')).toBeVisible();

    await edit.getByRole('button', { name: '保存' }).click();
    await expect(edit).toBeHidden();

    const after = await publishedModel(modelId);
    expect(after?.strategy).toBe('fallback');
    // 份额不跨策略留着：同一批目标、同样的先后，权重是位次推导的 2 / 1。
    expect(after?.targets.map((target) => [target.upstreamModel, target.weight])).toEqual([
      ['fake-model-one', 2],
      ['fake-model-two', 1],
    ]);
  } finally {
    if (saved) {
      await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
    }
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * 操作列居中回归（主路由模型表）：与 MCP/平台表同一契约——表头「操作」与操作
 * 按钮组都要在列内居中。单独钉这一张表，防止「只修了平台/MCP 两张表」漏掉它
 * （修复前它的表头与按钮同为靠右，和居中要求不一致，这里量出来就是红）。
 */
test('主路由模型表操作列居中：表头「操作」与操作按钮组都在列内居中', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-actions-center-model';
  const label = 'E2E 操作列模型站';
  const modelId = 'e2e-actions-center-model-id';
  let saved = false;
  await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
  await dropPlatform(platform).catch(() => {});
  try {
    await seedOpenPlatform(platform, label);

    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '主路由模型' }).click();
    await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();

    // 走真实 UI 建一条主路由模型（对话框路径与本文件其他用例一致）。
    await screen.getByRole('button', { name: '新增' }).click();
    const create = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(create).toBeVisible();
    await create.getByLabel('对外 id').fill(modelId);
    await create.getByRole('tab', { name: /平台目标/ }).click();
    await create.getByLabel('平台组').click();
    await screen.getByRole('option', { name: /E2E 操作列模型站/ }).click();
    await create.getByRole('textbox', { name: '平台模型 id' }).fill('fake-model-actions-center');
    await create.getByRole('button', { name: '保存' }).click();
    await expect(create).toBeHidden();
    saved = true;

    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: '编辑' })).toBeEnabled();
    await expectActionColumnCentered(browser, { rowText: modelId });
  } finally {
    if (saved) {
      await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
    }
    await dropPlatform(platform).catch(() => {});
  }
});
