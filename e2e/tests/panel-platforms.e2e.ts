// tests/panel-platforms.e2e.ts — 「平台」页：预置平台、新增平台、加账号、删平台。
//
// 前置数据用 admin RPC 铺（面板上要验的是「点了之后立刻变」，把平台一条条点出来
// 只是给断言添噪声）。每条测试自己收尾，不把平台留给下一个。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { ServerResponse } from 'node:http';
import {
  adminRpc,
  clientCatalog,
  dropPlatform,
  ensurePlatform,
  expectSamePage,
  expectActionColumnCentered,
  upstreamById,
  platformExists,
  publishedModel,
  listUpstreams,
  markPage,
  openPlatforms,
  rowOf,
  seedOpenPlatform,
  addAccount,
  ACCOUNT_KEY,
  seedPlatform,
  setAccountKey,
  QINIU_BASE_URL,
} from './panel.ts';
import { startEphemeralUpstream } from './panel-upstream.ts';
import type { UpstreamHit } from './panel-upstream.ts';
/**
 * 弹窗底部的提交按钮在 900px 视口外时（多填几格/几条头就够高，弹窗固定
 * 居中、无滚动，click 点不到）：从当前焦点起逐个 Tab，焦点到目标按钮
 * 就停下。这仍然是页面交互——真实用户在小窗口里一样要 Tab 或缩放。
 */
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
/** 进「平台」页。 */

test('平台页：新库不自动建模拟客户端；按目录建出 qoder 后，行里没有地址与额度插件', async ({
  app,
  screen,
  browser,
}) => {
  // 启动播种已经删掉：这一行得由用例自己建，身份从产品目录取。
  await ensurePlatform('qoder');
  try {
    await app.open();
    await openPlatforms(screen, browser);

    const row = rowOf(screen, 'Qoder（全球区）');
    await expect(row).toBeVisible();
    await expect(row).toContainText('qoder');
    // 新契约：插件目录由宿主经 catalogRefresh 填进内存缓存，建行不调 models 钩子；
    // qoder 声明禁止手动刷新，且建行时未触发启动自动刷新，因此这里是 0 个模型。
    await expect(row).toContainText('0 个模型');
    await expect(row.getByRole('button', { name: '刷新模型目录' })).toHaveCount(0);
    // 模拟客户端的地址与额度归代码，面板不摆这几格 —— 摆出来等于让人以为能填。
    await expect(row).not.toContainText('额度插件');
    await expect(row).not.toContainText('地址');
  } finally {
    await dropPlatform('qoder').catch(() => {});
  }
});

test('新增平台弹窗：类型是 API 开放平台 + 插件 kind；按协议填 base，单 base 自动默认协议，建完列表立刻多一行', async ({
  app,
  screen,
  browser,
}) => {
  await dropPlatform('e2e-dialog').catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    await screen.getByRole('button', { name: '新增平台' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增平台' });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText('先创建平台行；路由地址由上游地址生成，是请求时使用的地址。'),
    ).toBeVisible();
    // 路由地址在新增弹窗里不摆输入框（由上游地址生成，建成后在编辑弹窗里改）。
    await expect(dialog.getByLabel('路由地址')).toHaveCount(0);
    await expect(dialog.getByLabel('额度插件')).toHaveCount(0);
    // 地址这一格拆成两格协议 base（responses / messages），不再有单格「地址」。
    await expect(dialog.getByLabel('地址')).toHaveCount(0);
    const respBase = dialog.getByLabel('OpenAI 兼容地址（responses）');
    const msgBase = dialog.getByLabel('Anthropic 兼容地址（messages）');
    await expect(respBase).toBeVisible();
    await expect(msgBase).toBeVisible();

    // 类型下拉来自服务端 ListPlatformKinds：API 开放平台（kind=api）恒在，
    // 插件平台 kind 来自启用插件的 manifest platforms[]；旧方言名不再是类型。
    await dialog.getByRole('combobox', { name: '类型' }).click();
    await expect(screen.getByRole('option', { name: 'API 开放平台' })).toBeVisible();
    for (const legacy of ['OpenAI 兼容', 'Anthropic 兼容', 'Responses 兼容']) {
      await expect(screen.getByRole('option', { name: legacy, exact: true })).toHaveCount(0);
    }
    await screen.getByRole('option', { name: 'API 开放平台' }).click();
    await expect(dialog.getByRole('combobox', { name: '类型' })).toContainText(
      'API 开放平台',
    );

    await dialog.getByLabel('名字').fill('E2E 探针站');
    await respBase.fill('https://e2e-dialog.example/v1');
    // 只填一个 base：前端自动把它设为默认协议并明说，不要求用户再选。
    await expect(dialog.getByText('只填了一个地址，自动设为默认协议：responses')).toBeVisible();
    await expect(msgBase).toHaveValue('');

    // 记住「这一页没刷新过」：改完立刻生效的断言，不能靠刷新混过去。
    await markPage(browser);
    // 底部「加上」在 900px 视口外时走键盘提交（同回填用例）。
    await respBase.focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(dialog).toBeHidden();

    // 列表立刻多一行（没刷新、没重进页面），id 由地址生成且去掉域名后缀：
    // e2e-dialog.example 只留 e2e-dialog，不再是 e2e-dialog-example。
    const row = rowOf(screen, 'E2E 探针站');
    await expect(row).toBeVisible();
    await expect(row).toContainText('e2e-dialog');
    await expect(row).not.toContainText('e2e-dialog-example');
    await expectSamePage(browser);

    // 库里真是新契约形状：kind=api、协议在 bases 里、默认协议落 responses，
    // baseUrl 是默认协议的 base（服务端兼容口径）。只看列表画出来不算数。
    const created = await upstreamById('e2e-dialog');
    expect(created?.kind).toBe('api');
    expect(created?.label).toBe('E2E 探针站');
    expect(created?.bases).toEqual({ responses: 'https://e2e-dialog.example/v1' });
    expect(created?.defaultProtocol).toBe('responses');
    expect(created?.baseUrl).toBe('https://e2e-dialog.example/v1');
  } finally {
    await dropPlatform('e2e-dialog').catch(() => {});
  }
});

test('加账号：状态说出「未登录」这一条明确原因；表格里没有「账号」列', async ({
  app,
  screen,
  browser,
}) => {
  // 先删一遍：上一条用例失败跳过收尾时，这里不能撞「已存在」。
  await dropPlatform('e2e-account').catch(() => {});
  await seedOpenPlatform('e2e-account', 'E2E 账号站');
  // 先铺一个无凭据账号：平台行的状态格要说出当前这条明确原因。
  await addAccount('e2e-account', '先行探针');
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 账号站');
    await expect(row).toBeVisible();

    // 列序：平台 / 模型 / 状态 / 生效策略 / 操作（「账号」那一列整列删掉了）。
    await expect(screen.getByRole('columnheader', { name: '账号' })).toHaveCount(0);
    for (const name of ['平台', '模型', '状态', '生效策略', '操作']) {
      await expect(screen.getByRole('columnheader', { name })).toBeVisible();
    }
    await expect(row.getByRole('cell').nth(2)).toContainText('未登录');
    await expect(
      row.getByRole('combobox', { name: '生效策略（e2e-account）' }),
    ).toBeVisible();
    const addAccountButton = row.getByRole('button', { name: '新增账号' });
    await expect(addAccountButton).toBeVisible();
    await expect(addAccountButton).toBeEnabled();

    // 面板上加第二个账号：开放平台在同一张弹窗里填别名与推理 Key。
    await addAccountButton.click();
    const dialog = screen.getByRole('dialog', { name: '新增账号' });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText('在「E2E 账号站」下加一个账号。客户端地址不变。'),
    ).toBeVisible();
    await dialog.getByLabel('别名').fill('探针一号');
    await dialog.getByLabel('推理 Key').fill(ACCOUNT_KEY);
    await markPage(browser);
    await dialog.getByRole('button', { name: '加上' }).click();
    await expect(dialog).toBeHidden();

    // 加完立刻生效：有了一把可用的推理 Key，平台状态从「未登录」变成「就绪」。
    await expect(row.getByRole('cell').nth(2)).toContainText('就绪');
    await expect(row).not.toContainText('探针一号');
    // 操作列的按钮仍然可点。
    await expect(row.getByRole('button', { name: '新增账号' })).toBeEnabled();
    await expect(row.getByRole('button', { name: '编辑' })).toBeEnabled();
    await expect(row.getByRole('button', { name: '删除' })).toBeEnabled();
    await expectSamePage(browser);

    // 展开之后账号还在：个数不给看，不等于账号看不到。展开的落点是行首那颗按钮。
    await row.getByRole('button', { name: '展开 e2e-account 的账号与凭据' }).click();
    await expect(screen.getByText('先行探针')).toBeVisible();
    await expect(screen.getByText('探针一号')).toBeVisible();
    await expectSamePage(browser);
  } finally {
    await dropPlatform('e2e-account').catch(() => {});
  }
});

test('平台行的小字里没有 base URL，也没有类型', async ({ app, screen, browser }) => {
  // 先删一遍：上一条用例失败跳过收尾时，这里不能撞「已存在」。
  await dropPlatform('e2e-account').catch(() => {});
  await seedOpenPlatform('e2e-account', 'E2E 账号站');
  // 同上：零账号行在 Go 面不可见，先铺账号再走列表路径。
  await addAccount('e2e-account', '小字探针');
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 账号站');
    await expect(row).toBeVisible();
    // 名字下的小字不给看 base URL（播种时填了 https://probe.example/v1）
    // 与类型（openai 的名字是「OpenAI 兼容」）—— 摆出来只会让人以为能改。
    await expect(row).not.toContainText('https://probe.example/v1');
    await expect(row).not.toContainText('OpenAI 兼容');
    // id 还在小字里：客户端路径里那一段得能认出来。
    await expect(row).toContainText('e2e-account');
  } finally {
    await dropPlatform('e2e-account').catch(() => {});
  }
});

test('删开放平台：确认框说清会连账号凭据一起清掉，删完列表立刻少一行', async ({
  app,
  screen,
  browser,
}) => {
  await seedOpenPlatform('e2e-delete', 'E2E 删站点');
  // 同上：零账号行在 Go 面不可见，先铺账号再走列表路径。
  await addAccount('e2e-delete', '删站探针');
  await app.open();
  await openPlatforms(screen, browser);
  await expect(rowOf(screen, 'E2E 删站点')).toBeVisible();

  await markPage(browser);
  await rowOf(screen, 'E2E 删站点').getByRole('button', { name: '删除' }).click();
  const confirm = screen.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByText('删除 E2E 删站点')).toBeVisible();
  // 文案要说清删的是「连名下账号与凭据一起」、且回不来。
  await expect(confirm.getByText('一并清除', { exact: false })).toBeVisible();
  await expect(confirm.getByText('不可恢复', { exact: false })).toBeVisible();
  // 没有主路由模型引用时，不该凭空列一段引用清单。
  await expect(confirm.getByText('以下主路由模型配置了该平台')).toHaveCount(0);

  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm).toBeHidden();

  // 列表立刻少一行，没刷新。
  await expect(rowOf(screen, 'E2E 删站点')).toHaveCount(0);
  await expectSamePage(browser);

  // 服务端那边也真的没了（不只是这一页把它藏起来）。
  expect((await listUpstreams()).map((item) => item.id)).not.toContain('e2e-delete');
});

/**
 * 删平台与引用它的主路由模型：弹框把模型列出来让人知道哪些路由会变成「平台已停用」，
 * 但确认只发 DeletePlatform —— 主路由模型归用户自己处置，不跟着一起删。
 */
test('删开放平台：确认框列出引用它的主路由模型但不说一并删除，确认后只删平台、模型仍在', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-delete-ref';
  const label = 'E2E 删引用站';
  const modelId = 'e2e-delete-ref-model';
  const displayName = 'E2E 引用模型';
  await dropPlatform(platform).catch(() => {});
  await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
  await seedOpenPlatform(platform, label);
  await addAccount(platform, '引用站探针');
  await adminRpc('SavePublishedModel', {
    model: {
      id: modelId,
      displayName,
      enabled: true,
      strategy: 'single',
      targets: [
        { groupName: platform, upstreamModel: 'fake-model-a', weight: 1, enabled: true },
      ],
    },
  });

  try {
    await app.open();
    await openPlatforms(screen, browser);
    await expect(rowOf(screen, label)).toBeVisible();

    // 记下页面发出的 admin RPC 方法名：确认按钮只该发 DeletePlatform，
    // 不该夹着一条 DeletePublishedModel。
    await browser.evaluate(`(() => {
      const original = window.fetch.bind(window);
      window.__deleteRpcs = [];
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        const parts = new URL(url, location.origin).pathname.split('/');
        const method = parts[parts.length - 1];
        if (method) window.__deleteRpcs.push(method);
        return original(input, init);
      };
    })()`);

    await markPage(browser);
    await rowOf(screen, label).getByRole('button', { name: '删除' }).click();
    const confirm = screen.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText('以下主路由模型配置了该平台')).toBeVisible();
    await expect(confirm).toContainText(modelId);
    await expect(confirm).toContainText(displayName);
    await expect(confirm).not.toContainText('将一并删除');

    await confirm.getByRole('button', { name: '删除' }).click();
    await expect(confirm).toBeHidden();
    await expect(rowOf(screen, label)).toHaveCount(0);
    await expectSamePage(browser);

    const rpcs = await browser.evaluate<string[]>('window.__deleteRpcs || []');
    expect(rpcs).toContain('DeletePlatform');
    expect(rpcs).not.toContain('DeletePublishedModel');

    // 服务端那边也真是这个结果：平台没了，模型与指向它的目标都还在。
    expect(await platformExists(platform)).toBe(false);
    const survived = await publishedModel(modelId);
    expect(survived).toBeDefined();
    expect(survived?.targets.some((t) => t.groupName === platform)).toBe(true);
  } finally {
    await adminRpc('DeletePublishedModel', { id: modelId }).catch(() => {});
    await dropPlatform(platform).catch(() => {});
  }
});
/**
 * 编辑改路由地址能保存（报障钉子）：编辑弹窗的「路由地址」是可改的格子、
 * 下方提示「请求的地址，修改后旧地址失效。」。改名提交时 UpdatePlatform 的
 * id 必须带旧 id（后端按它定位平台）、newId 才带新值；带成新值时服务端会
 * 报「平台不存在」、弹窗不关、列表还是旧 id。断言以产品可见结果为准：
 * 弹窗关闭且无错误、列表立刻显示新 id（不刷新）、服务端新 id 在旧 id 不在。
 */
test('编辑平台改路由地址能保存：新 id 立刻出现在列表与服务端，旧 id 查不到', async ({
  app,
  screen,
  browser,
}) => {
  const oldId = 'e2e-old-route';
  const newId = 'e2e-renamed-route';
  await dropPlatform(newId).catch(() => {});
  await dropPlatform(oldId).catch(() => {});
  await seedOpenPlatform(oldId, 'E2E 改路由站');
  // 同上：先铺一个账号，平台行才在列表里可见。
  await addAccount(oldId, '改路由探针');
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 改路由站');
    await expect(row).toBeVisible();
    await expect(row).toContainText(oldId);

    await markPage(browser);
    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '改平台 E2E 改路由站' });
    await expect(dialog).toBeVisible();
    // 字段已从「平台 id」改名「路由地址」，提示也换了新说法。
    await expect(dialog.getByLabel('路由地址')).toHaveValue(oldId);
    await expect(dialog.getByLabel('平台 id')).toHaveCount(0);
    await expect(dialog.getByText('请求的地址，修改后旧地址失效。')).toBeVisible();
    // 路由地址共用字段：只有一行标签，且下方预览摆完整地址 {origin}/{route}/v1。
    expect(await dialog.getByText('路由地址', { exact: true }).count()).toBe(1);
    const platformOrigin = String(await browser.evaluate<string>('window.location.origin'));
    await expect(dialog.getByText(`${platformOrigin}/${oldId}/v1`, { exact: true })).toBeVisible();

    await dialog.getByLabel('路由地址').fill(newId);
    // 预览跟着输入走：换成新路由后完整地址同步变成 {origin}/<newId>/v1。
    await expect(dialog.getByText(`${platformOrigin}/${newId}/v1`, { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    // 保存失败时服务端那句「平台不存在」会弹出来——弹窗关了也不许它出现。
    await expect(screen.getByText(/平台不存在/)).toHaveCount(0);

    // 列表立刻显示新 id（没刷新），旧 id 不再出现在这一行。
    await expect(row).toContainText(newId);
    await expect(row).not.toContainText(oldId);
    await expectSamePage(browser);

    // 服务端那边：新 id 的平台行在（名字不变），旧 id 查不到。
    const renamed = await upstreamById(newId);
    expect(renamed?.label).toBe('E2E 改路由站');
    expect(await upstreamById(oldId)).toBeUndefined();
  } finally {
    await dropPlatform(newId).catch(() => {});
    await dropPlatform(oldId).catch(() => {});
  }
});

/**
 * 分表回归（platform.primary_id + 独立 mcp_server 表）：UI 新建 model 平台、
 * UI 新建 MCP 服务器并给它加账号（provider.platform 指向 MCP 的 route_address）
 * 后回平台列表——带账号的 MCP 行绝不能被 ListUpstreams 聚合成平台行露出来
 * （修复前正是「带 MCP 账号时」才聚合进来，只有账号行触发，原 MCP 不入列表
 * 用例因为没给 MCP 加账号而漏掉）；再在 UI 上改该 model 平台的路由地址，
 * 保存成功且名下账号随 primary_id 一起迁到新 route_address（后端按主键定位
 * 才不会拿新值当定位键报「平台不存在」），MCP 服务器与它的账号不受误伤。
 */
test('分表隔离：带账号的 MCP 不进平台列表，改平台路由地址不误伤 MCP 服务器', async ({
  app,
  screen,
  browser,
}) => {
  const modelRoute = 'e2e-split-model';
  const modelLabel = 'E2E 分表模型站';
  const newRoute = 'e2e-split-renamed';
  const mcpId = 'e2e-split-mcp';
  const mcpLabel = 'E2E 分表 MCP 站';
  const mcpUrl = 'https://e2e-split-mcp.example.com/mcp';
  const mcpAlias = '分表 MCP 探针';
  const modelAlias = '分表模型探针';
  const dropMcp = () => adminRpc('DeleteMcpServer', { id: mcpId }).catch(() => {});
  const listAccounts = async () =>
    (
      await adminRpc<{
        accounts?: Array<{ id?: string; platform?: string; alias?: string }>;
      }>('ListAccounts')
    ).accounts ?? [];
  await dropPlatform(newRoute).catch(() => {});
  await dropPlatform(modelRoute).catch(() => {});
  await dropMcp();
  await app.open();
  await openPlatforms(screen, browser);

  try {
    // ① UI 新建 model 平台（名字 + 上游地址，路由地址由地址生成）。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const addPlatform = screen.getByRole('dialog', { name: '新增平台' });
    await expect(addPlatform).toBeVisible();
    await addPlatform.getByLabel('名字').fill(modelLabel);
    await addPlatform.getByLabel('OpenAI 兼容地址（responses）').fill('https://e2e-split-model.example/v1');
    await addPlatform.getByLabel('OpenAI 兼容地址（responses）').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(addPlatform).toBeHidden();
    await expect(rowOf(screen, modelLabel)).toBeVisible();
    await expect(rowOf(screen, modelLabel)).toContainText(modelRoute);
    const modelAccountId = await addAccount(modelRoute, modelAlias);

    // ② UI 新建 MCP 服务器，再给它加账号并写 key（provider 行指向 MCP route）。
    await screen.getByRole('link', { name: 'MCP' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await screen.getByRole('button', { name: '新增 MCP 服务器' }).click();
    const addMcp = screen.getByRole('dialog', { name: '新增 MCP 服务器' });
    await expect(addMcp).toBeVisible();
    await addMcp.getByLabel('路由地址').fill(mcpId);
    await addMcp.getByLabel('名字').fill(mcpLabel);
    await addMcp.getByLabel('地址').fill(mcpUrl);
    const authSelect = addMcp.getByRole('combobox', { name: '认证方式' });
    await authSelect.click();
    await screen.getByRole('option', { name: 'API Key', exact: true }).click();
    await expect(authSelect).toContainText('API Key');
    await addMcp.getByRole('button', { name: '保存' }).click();
    await expect(addMcp).toBeHidden();
    await expect(rowOf(screen, mcpLabel)).toBeVisible();
    const mcpAccountId = await addAccount(mcpId, mcpAlias);
    await setAccountKey(mcpAccountId, ACCOUNT_KEY);
    // provider 行真的挂在 MCP route_address 下（触发聚合的那一行存在）。
    const accountsBefore = await listAccounts();
    expect(accountsBefore.find((a) => a.id === mcpAccountId)?.platform).toBe(mcpId);
    expect(accountsBefore.find((a) => a.id === modelAccountId)?.platform).toBe(modelRoute);

    // ③ 平台列表：只有 model 平台，MCP 的名字/route/地址一概不出现（UI 与服务端两边）。
    // 先整页刷新再断言：SPA 内跳转可能吃 React Query 缓存（那份是加 MCP 账号之前
    // 的列表），刷新后列表只能来自服务端现算的 ListUpstreams。
    await screen.getByRole('link', { name: '平台' }).click();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, modelLabel)).toBeVisible();
    await expect(screen.getByRole('row').filter({ hasText: mcpId })).toHaveCount(0);
    await expect(screen.getByRole('row').filter({ hasText: mcpLabel })).toHaveCount(0);
    await expect(screen.getByRole('row').filter({ hasText: mcpUrl })).toHaveCount(0);
    const upstreamsBefore = await listUpstreams();
    expect(upstreamsBefore.some((item) => item.id === mcpId)).toBe(false);
    expect(upstreamsBefore.some((item) => item.label === mcpLabel)).toBe(false);
    expect(upstreamsBefore.some((item) => item.id === modelRoute)).toBe(true);

    // MCP 页上它还在（数据没丢，是平台列表不读 mcp_server 表）。
    await screen.getByRole('link', { name: 'MCP' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expect(rowOf(screen, mcpLabel)).toBeVisible();

    // ④ UI 改 model 平台的路由地址：保存无「平台不存在」、列表即时换新值、
    // 重开编辑弹窗显示新路由地址；名下账号迁到新 route（旧地址失效、新地址生效）。
    await screen.getByRole('link', { name: '平台' }).click();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    const modelRow = rowOf(screen, modelLabel);
    await expect(modelRow).toBeVisible();
    await markPage(browser);
    await modelRow.getByRole('button', { name: '编辑' }).click();
    const editDialog = screen.getByRole('dialog', { name: `改平台 ${modelLabel}` });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByLabel('路由地址')).toHaveValue(modelRoute);
    await editDialog.getByLabel('路由地址').fill(newRoute);
    await editDialog.getByRole('button', { name: '保存' }).click();
    await expect(editDialog).toBeHidden();
    await expect(screen.getByText(/平台不存在/)).toHaveCount(0);
    await expect(rowOf(screen, modelLabel)).toContainText(newRoute);
    await expect(rowOf(screen, modelLabel)).not.toContainText(modelRoute);
    await expectSamePage(browser);
    await rowOf(screen, modelLabel).getByRole('button', { name: '编辑' }).click();
    const reopened = screen.getByRole('dialog', { name: `改平台 ${modelLabel}` });
    await expect(reopened).toBeVisible();
    await expect(reopened.getByLabel('路由地址')).toHaveValue(newRoute);
    await reopened.getByRole('button', { name: '取消' }).click();
    await expect(reopened).toBeHidden();
    // 服务端：新 route 在、旧 route 查不到，账号已随行迁到新 route。
    expect((await upstreamById(newRoute))?.label).toBe(modelLabel);
    expect(await upstreamById(modelRoute)).toBeUndefined();
    const accountsAfter = await listAccounts();
    expect(accountsAfter.find((a) => a.id === modelAccountId)?.platform).toBe(newRoute);
    // 两表隔离：改平台路由没有误伤 MCP——它的账号还挂在自己的 route_address 下。
    expect(accountsAfter.find((a) => a.id === mcpAccountId)?.platform).toBe(mcpId);
    const upstreamsAfter = await listUpstreams();
    expect(upstreamsAfter.some((item) => item.id === mcpId)).toBe(false);

    // ⑤ MCP 页仍能看到该服务器与账号（改路由之后再验一遍，证明没被连带清掉）。
    await screen.getByRole('link', { name: 'MCP' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    const mcpRow = rowOf(screen, mcpLabel);
    await expect(mcpRow).toBeVisible();
    await expect(mcpRow).toContainText(mcpId);
    await expect(mcpRow).toContainText(mcpUrl);
    await browser.reload();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expect(rowOf(screen, mcpLabel).getByRole('cell').nth(3)).toContainText('就绪');
    await rowOf(screen, mcpLabel).getByRole('button', { name: /^账号/ }).click();
    const accountsDialog = screen.getByRole('dialog', { name: 'MCP 账号' });
    await expect(accountsDialog).toBeVisible();
    await expect(accountsDialog.getByText(mcpAlias)).toBeVisible();
    await browser.keyboard.press('Escape');
    await expect(accountsDialog).toBeHidden();
  } finally {
    await dropPlatform(newRoute).catch(() => {});
    await dropPlatform(modelRoute).catch(() => {});
    await dropMcp();
  }
});

/**
 * 新建平台闭环（BUG 回填钉子）：UI 路径新建带名字（label）+ 两条注入头，
 * 关窗后整页刷新、重开编辑，名字框与两条头行必须都在。
 * 根因曾在 Go 侧 ListUpstreams 组装漏 Label/Headers（2eec493 修）：那时
 * 重开编辑名字框是空的、头行全无。刷新这一步不能省——不刷新时弹窗草稿
 * 还在内存里，断言会假绿；刷新后弹窗的值只能来自服务端 ListUpstreams。
 */
test('新建平台重开编辑：名字与两条注入头都回填（刷新后从服务端读回）', async ({ app, screen, browser }) => {
  await dropPlatform('e2e-reopen').catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    await screen.getByRole('button', { name: '新增平台' }).click();
    const add = screen.getByRole('dialog', { name: '新增平台' });
    await expect(add).toBeVisible();
    await add.getByLabel('名字').fill('E2E 重开站');
    await add.getByLabel('OpenAI 兼容地址（responses）').fill('https://e2e-reopen.example/v1');
    await add.getByRole('button', { name: '增加' }).click();
    await add.getByLabel('头名 1').fill('x-e2e-one');
    await add.getByLabel('头值 1').fill('{session-id}');
    await add.getByRole('button', { name: '增加' }).click();
    await add.getByLabel('头名 2').fill('x-e2e-two');
    await add.getByLabel('头值 2').fill('second-value');
    // 两条头把弹窗撑高：底部「加上」在 900px 视口外（弹窗固定居中、无滚动），
    // click 点不到；改走键盘：从「头名 2」起逐个 Tab，焦点到「加上」，
    // 仍然是页面交互，不是直接调 RPC。
    await add.getByLabel('头名 2').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(add).toBeHidden();
    // 列表立刻多一行（零账号的开放平台行也可见）。
    await expect(rowOf(screen, 'E2E 重开站')).toBeVisible();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    const row = rowOf(screen, 'E2E 重开站');
    await expect(row).toBeVisible();
    await expect(row).toContainText('e2e-reopen');
    await expect(row).not.toContainText('e2e-reopen-example');

    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '改平台 E2E 重开站' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('名字')).toHaveValue('E2E 重开站');
    await expect(dialog.getByLabel('路由地址')).toHaveValue('e2e-reopen');
    await expect(dialog.getByLabel('头名 1')).toHaveValue('x-e2e-one');
    await expect(dialog.getByLabel('头值 1')).toHaveValue('{session-id}');
    await expect(dialog.getByLabel('头名 2')).toHaveValue('x-e2e-two');
    await expect(dialog.getByLabel('头值 2')).toHaveValue('second-value');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();

    // 服务端那一份也是这两条头、这个自动生成的 id。
    const saved = await upstreamById('e2e-reopen');
    expect(saved?.label).toBe('E2E 重开站');
    expect(saved?.kind).toBe('api');
    expect(saved?.bases).toEqual({ responses: 'https://e2e-reopen.example/v1' });
    expect(saved?.defaultProtocol).toBe('responses');
    expect(saved?.headers).toEqual([
      { name: 'x-e2e-one', value: '{session-id}' },
      { name: 'x-e2e-two', value: 'second-value' },
    ]);
  } finally {
    await dropPlatform('e2e-reopen').catch(() => {});
  }
});

/**
 * 模型接口 URL：填了整段提交、重开编辑格子在；不填提交走默认、重开为空；
 * 编辑清掉再保存、重开为空。
 */
test('模型接口 URL：填了重开在、不填重开为空、清掉重开为空', async ({ app, screen, browser }) => {
  await dropPlatform('e2e-models-url').catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    // ① 填值新建 → 刷新重开：格子里的值是填的那段。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const add = screen.getByRole('dialog', { name: '新增平台' });
    await expect(add).toBeVisible();
    await add.getByLabel('名字').fill('E2E 模型接口站');
    await add.getByLabel('OpenAI 兼容地址（responses）').fill('https://e2e-models-url.example/v1');
    await add.getByLabel('模型接口 URL').fill('https://e2e-models-url.example/custom-models');
    await add.getByLabel('模型接口 URL').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(add).toBeHidden();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    let row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await expect(row).toContainText('e2e-models-url');
    await expect(row).not.toContainText('e2e-models-url-example');
    await row.getByRole('button', { name: '编辑' }).click();
    let dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL')).toHaveValue(
      'https://e2e-models-url.example/custom-models',
    );

    // ② 编辑清掉该格、保存 → 刷新重开：为空（回落默认 base + /models）。
    await dialog.getByLabel('模型接口 URL').fill('');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL')).toHaveValue('');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await dropPlatform('e2e-models-url').catch(() => {});
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, 'E2E 模型接口站')).toHaveCount(0);

    // ③ 不填新建 → 提交成功 → 刷新重开：格子为空。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const addEmpty = screen.getByRole('dialog', { name: '新增平台' });
    await expect(addEmpty).toBeVisible();
    await addEmpty.getByLabel('名字').fill('E2E 模型接口站');
    await addEmpty.getByLabel('OpenAI 兼容地址（responses）').fill('https://e2e-models-url.example/v1');
    await addEmpty.getByLabel('模型接口 URL').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(addEmpty).toBeHidden();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await expect(row).toContainText('e2e-models-url');
    await expect(row).not.toContainText('e2e-models-url-example');
    await row.getByRole('button', { name: '编辑' }).click();
    dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL')).toHaveValue('');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await dropPlatform('e2e-models-url').catch(() => {});
  }
});

/**
 * 假上游的答复：只答 GET /models（模型目录刷新走的那一条），状态码与正文可配。
 * 收下来的请求记在 `startEphemeralUpstream` 的 hits 里：断言「刷新真的打到了上游」
 * 要靠它，光看面板的说法证明不了请求出了机器。
 */
function catalogAnswer(
  options: { status?: number; models?: string[] } = {},
): (hit: UpstreamHit, res: ServerResponse) => void {
  const status = options.status ?? 200;
  const models = options.models ?? ['e2e-facts-alpha', 'e2e-facts-beta'];
  return (_hit, res) => {
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'fake upstream refuses' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
  };
}


/**
 * 报障钉子（facts 没更新）：刷新模型目录成功后，平台行小字必须从
 * 「0 个模型 · 更新时间：—」变成「2 个模型 · 更新时间：<时间>」——目录与时刻
 * 都来自服务端（ListUpstreams 的 models / modelsFetchedAtMs），面板不
 * 自己留一份；留一份就会跟服务端那份对不上（拉失败的时候尤其明显）。
 */
test('刷新模型目录后 facts 行更新：模型数与更新时间都来自服务端', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startEphemeralUpstream(catalogAnswer());
  const platform = 'e2e-refresh-facts';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 刷新站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '刷新探针');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 刷新站');
    await expect(row).toBeVisible();
    // 刷新前：一条模型都没有，时刻说「没拉过」（不是 0，也不是 1970）。
    // 刷新前：一条模型都没有，时刻说「没拉过」（不是 0，也不是 1970）。
    await expect(row).toContainText('0 个模型');
    await expect(row).toContainText('更新时间：—');

    // 点「刷新模型目录」（UI 操作，不是直调 RPC）。
    await row.getByRole('button', { name: '刷新模型目录' }).click();
    // 成功不另说一句：目录与更新时间本身就是回执，刚拉完显示「刚才」。
    await expect(row).not.toContainText('刷新：');
    await expect(row).not.toContainText('已刷新');
    // facts 行：目录与时刻都更新（i18n openPlatforms.modelsCount / modelsUpdatedAt）。
    await expect(row.getByText('2 个模型', { exact: true })).toBeVisible();
    await expect(row).toContainText('更新时间：刚才');
    await expect(row).not.toContainText('更新时间：—');
    const calls = upstream.hits.filter((hit) => hit.path === '/v1/models');
    expect(calls).toHaveLength(1);
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * 报障钉子（插件不认领）：启用额度插件后，平台行要挂上它——额度不看方言，
 * api 平台（bases.responses、默认协议 responses）只要地址对上插件声明的地址就认领。认领结果（额度面
 * 出现在行上）与插件列表页挂上的平台都断言。
 */
test('启用插件后平台认领：api 平台（responses 默认协议）在额度页与插件页都生效', async ({
  app,
  screen,
  browser,
}) => {
  // Go 面只认 ACTIVE 插件（pluginmatch.go 的 matchPlatformPlugins）。
  await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_ACTIVE' }).catch(() => {});
  const platform = 'e2e-plugin-responses';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E responses 站',
      kind: 'api',
      bases: { responses: QINIU_BASE_URL },
      defaultProtocol: 'responses',
    });
    const account = await addAccount(platform, 'responses 探针');
    await adminRpc('SetProviderKeys', {
      upstreamId: account,
      keys: ['sk-e2e-responses-key', ''], // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
    });
    // 整轮刷一次快照：七牛的探测没 cookie 就翻 missing 结论，不碰网络。
    await adminRpc('GetBalance', {});

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E responses 站');
    await expect(row).toBeVisible();

    // 额度页出现这一行并说出「还没填凭据」：额度插件按地址认领，不看方言 kind。
    await screen.getByRole('link', { name: '额度' }).click();
    await expect(screen.getByRole('heading', { name: '额度' })).toBeVisible();
    const balanceRow = screen.getByLabel(`${platform} 额度行`, { exact: false });
    await expect(balanceRow).toBeVisible();
    await expect(balanceRow).toContainText('还没填凭据');

    // 插件列表页：这家插件匹配到的平台里有它且带账号 → 行上标「已生效」。
    await screen.getByRole('link', { name: '插件列表' }).click();
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
    await expect(screen.getByRole('listitem', { name: '插件 七牛云资源包' })).toContainText(
      '已生效',
    );
  } finally {
    await dropPlatform(platform).catch(() => {});
    await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_OFF' }).catch(() => {});
  }
});

/**
/**
 * 报障钉子（失败可见）：刷新失败时弹出错误提示——含状态码、请求 URL
 * （服务端给的话），平台行内不再另挂一行。
 */
test('刷新失败：弹框报错，含状态码 401 与请求 URL', async ({ app, screen, browser }) => {
  const upstream = await startEphemeralUpstream(catalogAnswer({ status: 401 }));
  const platform = 'e2e-refresh-error';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 报错站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '报错探针');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 报错站');
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: '刷新模型目录' }).click();
    // 错误提示可见：服务端给的那句（无法获取模型目录（URL）：… HTTP 401）原样弹出。
    await expect(screen.getByText(/无法获取模型目录/)).toBeVisible();
    await expect(screen.getByText(/401/)).toBeVisible();
    const alertText = await browser.evaluate<string>('document.body.innerText');
    expect(alertText).toContain(upstream.base);
    await expect(row).not.toContainText('刷新：');
    await expect(row).not.toContainText('401');
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});


/**
 * 手动刷新只改平台目录，不自动发布：面板点「刷新模型目录」把假上游的模型拉进
 * 平台目录（平台行 fact 与假上游命中都要对），但主路由 GET /v1/models 读的是
 * 已发布的主路由模型 —— 没发布之前客户端看不到这些平台模型。
 *
 * e2e harness 关掉了后台轮询（PERIODIC_ENABLED=false），这里由面板动作触发拉取。
 */
test('手动刷新只更新平台目录：未发布的平台模型不出现在主路由 /v1/models', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startEphemeralUpstream(
    catalogAnswer({ models: ['e2e-auto-alpha', 'e2e-auto-beta'] }),
  );
  const platform = 'e2e-auto-models';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 刷新目录站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '刷新目录探针');
    await setAccountKey(account, ACCOUNT_KEY);
    await app.open();
    await openPlatforms(screen, browser);

    // 从面板点刷新：目录经网关拉进平台目录行。
    const row = rowOf(screen, 'E2E 刷新目录站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '刷新模型目录' }).click();
    await expect(row).toContainText('2 个模型');
    expect(upstream.hits.filter((hit) => hit.path === '/v1/models').length).toBeGreaterThanOrEqual(1);

    // 客户端主路由读的是已发布的模型：平台目录里刚拉回的这两个还没发布，不能露出去。
    // 走真网关 HTTP 面（BASE），不是只看 admin RPC。
    const ids = await clientCatalog();
    expect(ids).not.toContain('e2e-auto-alpha');
    expect(ids).not.toContain('e2e-auto-beta');
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * 操作列居中回归（sticky 列）：修复前平台表操作列整体靠右。这条量表头与按钮组
 * 在列内的中心偏移与容器计算样式，并同时钉住居中之后仍是 sticky right-0——
 * 横向滚动时操作列不该跑走。列宽贴着按钮走（w-max）时几何本身分不出左右，
 * 所以按钮那半还要看容器样式（flex 必须 justify-center），不许几何冒充。
 */
test('平台表 sticky 操作列居中：表头与操作按钮居中且仍 sticky', async ({
  app,
  screen,
  browser,
}) => {
  await dropPlatform('e2e-actions-center').catch(() => {});
  await seedOpenPlatform('e2e-actions-center', 'E2E 操作列站');
  // 零账号行在列表里不可见（见本文件其他用例的注释），先铺账号再量这一行。
  await addAccount('e2e-actions-center', '操作列探针');
  try {
    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 操作列站');
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: '编辑' })).toBeEnabled();
    await expectActionColumnCentered(browser, {
      rowText: 'E2E 操作列站',
      expectSticky: true,
    });
  } finally {
    await dropPlatform('e2e-actions-center').catch(() => {});
  }
});
