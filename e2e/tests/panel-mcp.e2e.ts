// tests/panel-mcp.e2e.ts — 「MCP」页：导航、表格、弹窗新增/编辑、直接删除、管理面 RPC 与清理。
//
// 黑盒契约（阶段 1）：
//   * 面板 /admin/mcp 与侧栏「MCP」，标题「MCP 服务器」；
//   * 列头：服务器 / 地址 / 认证方式 / 状态 / 接入地址 / 操作；行里有 label+id、url、
//     认证方式文案（API Key / OAuth）、与平台页同一套组件渲染的状态徽章文案
//     （未登录 / 已停用 / 就绪，来自 ListMcpServers 的 state）与 /mcp/{id}；
//   * 新增弹窗「新增 MCP 服务器」、编辑弹窗「编辑 MCP 服务器」（id 只读），
//     保存后列表即时刷新（不整页刷新）；删除直接生效，没有二次确认；
//   * 管理 RPC ListMcpServers / AddMcpServer / UpdateMcpServer / DeleteMcpServer，
//     McpServer 字段齐全；AddMcpServer 接受 headers（占位符模板）与 pluginIds；
//     重复 id 报 AlreadyExists、非法参数失败；删除服务器清账号与凭据；
//   * AddAccount / SetProviderKeys 对 MCP 服务器 id 可用；
//   * MCP 服务器不出现在现有开放平台（模型平台）列表与「平台」页。
//
// 凭据全用编造的合成样例；每条用例自己收尾，不把服务器留给下一个。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  credentialsOnServer,
  expectSamePage,
  expectActionColumnCentered,
  listUpstreams,
  markPage,
  openAdminPage,
  openPlatforms,
  rowOf,
  setAccountKey,
} from './panel.ts';
import type { CredentialRow } from './panel.ts';
import { BASE, adminToken } from './paths.ts';

const SERVICE = '/agentfacade.admin.v1.AdminService';
const ID = 'e2e-mcp';
const LABEL = 'E2E MCP 站';
const URL_ = 'https://mcp.example.com/mcp';
const RPC_ID = 'e2e-mcp-rpc';
/** 编造的合成凭据：只用来证明账号凭据能写进去、删服务器后一起被清掉。 */
const MCP_KEY = 'sk-TESTONLY-MCP-E2E-KEY'; // privacy:allow — 编造的样例

/** 注入头模板（与现有平台注入头同一形态：只存占位符，不存明文）。 */
interface HeaderRow {
  name?: string;
  value?: string;
}

/** ListMcpServers 返回的服务器行（字段名按 Connect JSON 的 lowerCamelCase）。 */
interface McpServerRow {
  id?: string;
  label?: string;
  url?: string;
  authMode?: string;
  headers?: HeaderRow[];
  pluginIds?: string[];
  /** OAuth 客户端档案（契约 oauth_client_profile，线上 JSON 为驼峰）：default / opencode / claude-code。 */
  oauthClientProfile?: string;
  oauth_client_profile?: string;
  enabled?: boolean;
  builtin?: boolean;
  endpoint?: string;
  /** 服务端现算的状态（UpstreamState）：Connect JSON 里是枚举名字符串，容忍数字形态。 */
  state?: string | number;
  createdAt?: string;
  updatedAt?: string;
}

/** 认证方式落库的线上取值：按设计文档是 api_key / oauth，容忍枚举序列化形态。 */
const API_KEY_MODE = /api_?key/i;
const OAUTH_MODE = /oauth/i;
/** 重复 id 的失败：Connect AlreadyExists（HTTP 409）+ 响应头/正文里的机器码。 */
const ALREADY_EXISTS = /already/i;

/** 发一个 admin RPC，保留状态码与响应头 —— 失败路径要断 409 / 400。 */
async function adminFetch(method: string, body: Record<string, unknown>): Promise<Response> {
  return await fetch(`${BASE}${SERVICE}/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${adminToken()}`,
    },
    body: JSON.stringify(body),
  });
}

/**
 * 服务端那一份 MCP 服务器清单。
 *
 * 列表字段名不在黑盒契约里（契约只给了 McpServer 自身的字段），这里容忍
 * `servers` / `mcpServers` 两种信封；两个都没有就当场抛，不把空列表当成
 * 「没有这一行」蒙过去。
 */
async function listMcpServers(): Promise<McpServerRow[]> {
  const payload = await adminRpc<{ servers?: McpServerRow[]; mcpServers?: McpServerRow[] }>(
    'ListMcpServers',
  );
  const rows = payload.servers ?? payload.mcpServers ?? [];
  if (!Array.isArray(rows)) {
    throw new Error(`ListMcpServers 列表字段不是数组：${JSON.stringify(payload).slice(0, 200)}`);
  }
  return rows;
}

/** 按 id 取服务端那个 MCP 服务器；没有就是 undefined。 */
async function mcpServerById(id: string): Promise<McpServerRow | undefined> {
  return (await listMcpServers()).find((item) => item.id === id);
}

/** 收尾用：删 MCP 服务器，不在或已删就当成功。 */
async function dropMcpServer(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/** 服务端返回的 OAuth 客户端名称，归一化成空串：契约里空 = 没配。 */
/** 服务端返回的 OAuth 客户端档案，归一化成空串：契约里空 = 没配。 */
function oauthClientProfileOf(row: McpServerRow | undefined): string {
  return row?.oauthClientProfile ?? row?.oauth_client_profile ?? '';
}

/** 档案控件是弹窗里第二个 combobox（第一个是「认证方式」）——不按中英文案定位，按位置钉住它是个 Select。 */
function profileSelect(dialog: Locator): Locator {
  return dialog.getByRole('combobox').nth(1);
}

function isDefaultProfileText(text: string): boolean {
  return /default|默认/i.test(text);
}

/**
 * 档案字段必须不可见：api_key 时弹窗里只剩「认证方式」一个 combobox，
 * 文本框恒为 id/名字/地址三个（档案是 Select，不是自由输入框，出现第四个文本框即红）。
 */
async function expectOAuthClientProfileHidden(dialog: Locator): Promise<void> {
  await expect(dialog.getByRole('combobox')).toHaveCount(1);
  await expect(dialog.getByRole('textbox')).toHaveCount(3);
}

/** 打开档案 Select 并返回当前语言下的选项文案（列表保持打开，由调用方点选项）。 */
async function openProfileOptions(screen: Screen, dialog: Locator): Promise<string[]> {
  await profileSelect(dialog).click();
  return (await screen.getByRole('option').allTextContents()).map((text) => text.trim()).filter(Boolean);
}

/** 在已打开的档案列表里点中指定文案的选项，并断言触发器回显该文案。 */
async function clickProfileOption(screen: Screen, dialog: Locator, optionText: string): Promise<void> {
  await screen.getByRole('option', { name: optionText, exact: true }).click();
  await expect(profileSelect(dialog)).toContainText(optionText);
}

/** 进「MCP」页：过闸门 → 点侧栏「MCP」→ 等标题与地址。 */
async function openMcpPage(screen: Screen, browser: Parameters<typeof openAdminPage>[1]) {
  await openAdminPage(screen, browser, {
    link: 'MCP',
    heading: 'MCP 服务器',
    url: '/admin/mcp',
  });
}

/** 表格的六个列头，按契约逐个钉住，并钉住顺序与总数（多了少了都不行）。 */
async function expectMcpColumns(screen: Screen, browser: Parameters<typeof openAdminPage>[1]): Promise<void> {
  const expected = ['服务器', '地址', '认证方式', '状态', '接入地址', '操作'];
  for (const name of expected) {
    await expect(screen.getByRole('columnheader', { name, exact: true })).toBeVisible();
  }
  await expect(screen.getByRole('columnheader')).toHaveCount(expected.length);
  const actual = await browser.evaluate<string[]>(
    `[...document.querySelectorAll('th')].map((el) => (el.textContent ?? '').trim())`,
  );
  expect(actual, 'MCP 表格列头应按 服务器/地址/认证方式/状态/接入地址/操作 的顺序出现').toEqual(expected);
}
/** 在弹窗里把「认证方式」选成指定选项（下拉展开后点选项）。 */
async function pickAuthMode(screen: Screen, dialog: Locator, option: 'API Key' | 'OAuth'): Promise<void> {
  const select = dialog.getByRole('combobox', { name: '认证方式' });
  await select.click();
  await screen.getByRole('option', { name: option, exact: true }).click();
  await expect(select).toContainText(option);
}

test('MCP 页：侧栏进入 /admin/mcp，标题、列头与新增按钮都在；初始没有 e2e-mcp 这一行', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  await app.open();
  await openMcpPage(screen, browser);

  await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
  await expectMcpColumns(screen, browser);
  await expect(screen.getByRole('button', { name: '新增 MCP 服务器' })).toBeVisible();
  // 空/初始列表里没有测试要用的那个 id（内置服务器以后可以有，不把「整张表为空」当契约）。
  await expect(screen.getByRole('row').filter({ hasText: ID })).toHaveCount(0);
  expect(await mcpServerById(ID)).toBeUndefined();
});

test('新增 MCP 服务器：弹窗保存后列表即时出现（没整页刷新），服务端落库', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  try {
    await app.open();
    await openMcpPage(screen, browser);

    await screen.getByRole('button', { name: '新增 MCP 服务器' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增 MCP 服务器' });
    await expect(dialog).toBeVisible();
    for (const label of ['服务器 id', '名字', '地址', '认证方式']) {
      await expect(dialog.getByLabel(label)).toBeVisible();
    }

    await dialog.getByLabel('服务器 id').fill(ID);
    await dialog.getByLabel('名字').fill(LABEL);
    await dialog.getByLabel('地址').fill(URL_);

    // 认证方式下拉只有 API Key / OAuth 两项。
    const select = dialog.getByRole('combobox', { name: '认证方式' });
    await select.click();
    await expect(screen.getByRole('option', { name: 'API Key', exact: true })).toBeVisible();
    await expect(screen.getByRole('option', { name: 'OAuth', exact: true })).toBeVisible();
    await expect(screen.getByRole('option')).toHaveCount(2);
    await screen.getByRole('option', { name: 'API Key', exact: true }).click();
    await expect(select).toContainText('API Key');

    // 记住这一页没刷新过：改完立刻出现，不能靠刷新混过去。
    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    const row = rowOf(screen, LABEL);
    await expect(row).toBeVisible();
    await expect(row).toContainText(ID);
    await expect(row).toContainText(URL_);
    await expect(row).toContainText('API Key');
    // 状态列（第 4 列）：刚新增、启用着但名下没有账号/凭据，徽章应说「未登录」。
    await expect(row.getByRole('cell').nth(3)).toContainText('未登录');
    await expect(row).toContainText(`/mcp/${ID}`);
    await expect(row.getByRole('button', { name: '编辑' })).toBeEnabled();
    await expect(row.getByRole('button', { name: '删除' })).toBeEnabled();
    await expectSamePage(browser);

    // 服务端读到同一行。
    const saved = await mcpServerById(ID);
    expect(saved).toBeDefined();
    expect(saved?.label).toBe(LABEL);
    expect(saved?.url).toBe(URL_);
    expect(saved?.authMode).toMatch(API_KEY_MODE);
    expect(saved?.endpoint ?? '').toContain(`/mcp/${ID}`);
  } finally {
    await dropMcpServer(ID);
  }
});

test('编辑 MCP 服务器：id 只读，改名字/地址/认证方式为 OAuth 后列表即时刷新，服务端读到新值', async ({
  app,
  screen,
  browser,
}) => {
  const OLD_LABEL = 'E2E MCP 旧站';
  const NEW_LABEL = 'E2E MCP 新站';
  const NEW_URL = 'https://mcp-new.example.com/mcp';
  await dropMcpServer(ID);
  await adminRpc('AddMcpServer', {
    id: ID,
    label: OLD_LABEL,
    url: URL_,
    authMode: 'api_key',
  });
  try {
    await app.open();
    await openMcpPage(screen, browser);

    const row = rowOf(screen, OLD_LABEL);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '编辑 MCP 服务器' });
    await expect(dialog).toBeVisible();
    for (const label of ['服务器 id', '名字', '地址', '认证方式']) {
      await expect(dialog.getByLabel(label)).toBeVisible();
    }

    // 服务器 id 只读：回填原值，试填别的值也改不动（readonly 或 disabled 都算）。
    const idField = dialog.getByLabel('服务器 id');
    await expect(idField).toHaveValue(ID);
    await idField.fill(`${ID}-other`).catch(() => {});
    await expect(idField).toHaveValue(ID);

    await dialog.getByLabel('名字').fill(NEW_LABEL);
    await dialog.getByLabel('地址').fill(NEW_URL);
    await pickAuthMode(screen, dialog, 'OAuth');

    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    await expectSamePage(browser);

    // 列表即时换成新值：旧名字那一行不在了，新名字那一行带着新地址/OAuth/接入地址。
    const updated = rowOf(screen, NEW_LABEL);
    await expect(updated).toBeVisible();
    await expect(updated).toContainText(ID);
    await expect(updated).toContainText(NEW_URL);
    await expect(updated).toContainText('OAuth');
    await expect(updated).not.toContainText('API Key');
    await expect(updated).toContainText(`/mcp/${ID}`);
    await expect(rowOf(screen, OLD_LABEL)).toHaveCount(0);

    const saved = await mcpServerById(ID);
    expect(saved?.label).toBe(NEW_LABEL);
    expect(saved?.url).toBe(NEW_URL);
    expect(saved?.authMode).toMatch(OAUTH_MODE);
  } finally {
    await dropMcpServer(ID);
  }
});

/**
 * 状态列的徽章跟随后端现算的 state 走（与平台页同一套组件/文案）：
 * 启用但没有账号凭据 → 未登录；停用 → 已停用；补上账号并写 key → 就绪。
 * 每一步都同时核对服务端 ListMcpServers 的 state 与面板状态格的文案，
 * 不是只看页面上出现了某个词。
 */
test('MCP 状态列：无凭据显「未登录」、停用显「已停用」、补账号 key 后显「就绪」（与服务端 state 一致）', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  try {
    await adminRpc('AddMcpServer', { id: ID, label: LABEL, url: URL_, authMode: 'api_key' });
    const expectWireState = async (name: string, numeric: number, where: string) => {
      const row = await mcpServerById(ID);
      expect(row, `${where}：服务端应有这台 MCP 服务器`).toBeDefined();
      expect(
        row?.state === name || row?.state === numeric,
        `${where}：服务端 state 应是 ${name}，实际 ${JSON.stringify(row?.state)}`,
      ).toBe(true);
    };

    await app.open();
    await openMcpPage(screen, browser);

    // 1) 刚新增：启用着、名下没有任何账号 → 未登录。
    await expectWireState('UPSTREAM_STATE_NO_CREDENTIAL', 3, '新增后');
    await expect(rowOf(screen, LABEL).getByRole('cell').nth(3)).toContainText('未登录');

    // 2) 停用（走真实 UpdateMcpServer）→ 已停用；徽章在刷新后跟上。
    const disabled = await adminRpc<{ server?: McpServerRow }>('UpdateMcpServer', {
      id: ID,
      label: LABEL,
      url: URL_,
      authMode: 'api_key',
      enabled: false,
    });
    expect(
      disabled.server?.state === 'UPSTREAM_STATE_DISABLED' || disabled.server?.state === 2,
      `停用的 UpdateMcpServer 响应应带 DISABLED 状态，实际 ${JSON.stringify(disabled.server?.state)}`,
    ).toBe(true);
    await browser.reload();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expectWireState('UPSTREAM_STATE_DISABLED', 2, '停用后');
    await expect(rowOf(screen, LABEL).getByRole('cell').nth(3)).toContainText('已停用');
    await expect(rowOf(screen, LABEL).getByRole('cell').nth(3)).not.toContainText('未登录');

    // 3) 重新启用并补上账号与一把可用的 key → 就绪。
    await adminRpc('UpdateMcpServer', {
      id: ID,
      label: LABEL,
      url: URL_,
      authMode: 'api_key',
      enabled: true,
    });
    const accountId = await addAccount(ID, 'E2E MCP 状态账号');
    await setAccountKey(accountId, MCP_KEY);
    await browser.reload();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expectWireState('UPSTREAM_STATE_READY', 1, '补上账号 key 后');
    await expect(rowOf(screen, LABEL).getByRole('cell').nth(3)).toContainText('就绪');
  } finally {
    await dropMcpServer(ID);
  }
});
test('删除 MCP 服务器：点删除直接生效（无二次确认），行消失且服务端不再有', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  await adminRpc('AddMcpServer', { id: ID, label: LABEL, url: URL_, authMode: 'api_key' });
  try {
    await app.open();
    await openMcpPage(screen, browser);
    const row = rowOf(screen, LABEL);
    await expect(row).toBeVisible();

    await markPage(browser);
    await row.getByRole('button', { name: '删除' }).click();
    // 直接生效：不能等二次确认（弹确认框的实现在这里会超时红）。
    await expect(row).toBeHidden();
    await expect(screen.getByRole('dialog')).toHaveCount(0);
    await expectSamePage(browser);
    expect(await mcpServerById(ID)).toBeUndefined();
  } finally {
    await dropMcpServer(ID);
  }
});

test('OAuth 客户端档案：api_key 时隐藏、OAuth 时是 Select（default/opencode/Claude Code），保存后服务端落库、重开回显、显式选 default 落库 default（中英）', async ({
  app,
  screen,
  browser,
}) => {
  const PROFILE_ID = 'e2e-mcp-oauth-profile';
  const PROFILE_LABEL = 'E2E MCP OAuth 档案站';
  await dropMcpServer(PROFILE_ID);
  try {
    await app.open();
    await openMcpPage(screen, browser);

    // 新增：默认 api_key 时没有档案控件；切到 OAuth 才出现一个 Select（第二个 combobox，
    // 不是自由输入框——文本框数仍是 id/名字/地址三件），默认选中 default。
    await screen.getByRole('button', { name: '新增 MCP 服务器' }).click();
    const createDialog = screen.getByRole('dialog', { name: '新增 MCP 服务器' });
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel('服务器 id').fill(PROFILE_ID);
    await createDialog.getByLabel('名字').fill(PROFILE_LABEL);
    await createDialog.getByLabel('地址').fill(URL_);
    await pickAuthMode(screen, createDialog, 'API Key');
    await expectOAuthClientProfileHidden(createDialog);
    await pickAuthMode(screen, createDialog, 'OAuth');
    await expect(createDialog.getByRole('combobox')).toHaveCount(2);
    await expect(createDialog.getByRole('textbox')).toHaveCount(3);
    expect(
      isDefaultProfileText(String(await profileSelect(createDialog).textContent())),
      '新增 OAuth 时档案 Select 应默认收起在 default 上',
    ).toBe(true);

    // 三个选项恰好为 default（中英文案）/ opencode / Claude Code；选 opencode 保存。
    const zhOptions = await openProfileOptions(screen, createDialog);
    expect(zhOptions, '档案 Select 应恰好有三个选项').toHaveLength(3);
    expect(zhOptions).toContain('opencode');
    expect(zhOptions).toContain('Claude Code');
    expect(zhOptions.some(isDefaultProfileText), '三个选项里应有一个 default（中文文案同为默认类）').toBe(true);
    await clickProfileOption(screen, createDialog, 'opencode');
    await markPage(browser);
    await createDialog.getByRole('button', { name: '保存' }).click();
    await expect(createDialog).toBeHidden();
    await expectSamePage(browser);
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_ID)), '选 opencode 保存后 ListMcpServers 应返回 opencode').toBe('opencode');

    const openEdit = async (dialogName: string): Promise<Locator> => {
      await rowOf(screen, PROFILE_LABEL).getByRole('button', { name: dialogName.includes('编辑') ? '编辑' : 'Edit' }).click();
      const dialog = screen.getByRole('dialog', { name: dialogName });
      await expect(dialog).toBeVisible();
      return dialog;
    };

    // 编辑：回显 opencode；显式选 default 保存 → 服务端落库 default（不是保持 opencode）。
    let dialog = await openEdit('编辑 MCP 服务器');
    await expect(dialog.getByRole('combobox')).toHaveCount(2);
    await expect(profileSelect(dialog)).toContainText('opencode');
    const zhEditOptions = await openProfileOptions(screen, dialog);
    const zhDefaultText = zhEditOptions.find(isDefaultProfileText);
    if (!zhDefaultText) throw new Error(`中文档案选项里没有 default 类文案：${zhEditOptions.join(' / ')}`);
    await clickProfileOption(screen, dialog, zhDefaultText);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_ID)), '显式选 default 保存后服务端应落库 default').toBe('default');

    // 重开仍为 default；在编辑弹窗里切回 API Key，档案控件必须消失（取消不保存）。
    dialog = await openEdit('编辑 MCP 服务器');
    expect(
      isDefaultProfileText(String(await profileSelect(dialog).textContent())),
      '重开编辑时档案 Select 应回显 default',
    ).toBe(true);
    await pickAuthMode(screen, dialog, 'API Key');
    await expectOAuthClientProfileHidden(dialog);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_ID)), '取消编辑不应改动已落库的 default').toBe('default');

    // 英文：同一 Select 的选项是 Default / opencode / Claude Code，选 Claude Code 保存落 claude-code。
    await screen.getByRole('button', { name: '语言' }).click();
    await screen.getByRole('menuitem', { name: 'English' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP Servers' })).toBeVisible();
    dialog = await openEdit('Edit MCP server');
    await expect(dialog.getByRole('combobox')).toHaveCount(2);
    await expect(dialog.getByRole('textbox')).toHaveCount(3);
    const enOptions = await openProfileOptions(screen, dialog);
    expect(enOptions, '英文档案 Select 应恰好有三个选项').toHaveLength(3);
    expect(enOptions).toContain('opencode');
    expect(enOptions).toContain('Claude Code');
    expect(enOptions.some((text) => /default/i.test(text)), '英文选项里应有 Default').toBe(true);
    await clickProfileOption(screen, dialog, 'Claude Code');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_ID)), '英文选 Claude Code 保存后应落库 claude-code').toBe('claude-code');
    dialog = await openEdit('Edit MCP server');
    await expect(profileSelect(dialog)).toContainText('Claude Code');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await dropMcpServer(PROFILE_ID);
  }
});
test('MCP 服务器 RPC 的 oauth_client_profile：Add 缺省/空串落 default，Update 省略保持、空串重置 default、非空改写，未知值报 MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID', async () => {
  const PROFILE_RPC_ID = 'e2e-mcp-oauth-profile-rpc';
  const PROFILE_INVALID_CODE = 'MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID';
  const base = {
    id: PROFILE_RPC_ID,
    label: 'E2E MCP OAuth 档案 RPC 站',
    url: 'https://oauth-profile-rpc.example.com/mcp',
    authMode: 'oauth',
  };
  await dropMcpServer(PROFILE_RPC_ID);
  try {
    // Add 省略档案 → default。
    await adminRpc('AddMcpServer', { ...base });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Add 省略 oauth_client_profile 应落库 default').toBe('default');
    await dropMcpServer(PROFILE_RPC_ID);

    // Add 显式空串 → default（与省略同路）。
    await adminRpc('AddMcpServer', { ...base, oauthClientProfile: '' });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Add 显式空串应落库 default').toBe('default');

    // Add 带 opencode → opencode；Update 省略 → 保持 opencode。
    await adminRpc('UpdateMcpServer', { ...base, oauthClientProfile: 'opencode' });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Update 非空 opencode 应改写落库').toBe('opencode');
    await adminRpc('UpdateMcpServer', { ...base });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Update 省略 oauth_client_profile 应保持原值').toBe('opencode');

    // Update 显式空串 → 重置 default。
    await adminRpc('UpdateMcpServer', { ...base, oauthClientProfile: '' });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Update 显式空串应重置为 default').toBe('default');
    await adminRpc('UpdateMcpServer', { ...base, oauthClientProfile: 'claude-code' });
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), 'Update claude-code 应改写落库').toBe('claude-code');

    // 未知档案值：Add 与 Update 都应被拒（400 InvalidArgument + 机器码），且不建行/不改存量。
    const badAdd = await adminFetch('AddMcpServer', {
      id: 'e2e-mcp-oauth-profile-bad',
      label: 'E2E MCP OAuth 档案非法站',
      url: 'https://oauth-profile-bad.example.com/mcp',
      authMode: 'oauth',
      oauthClientProfile: 'bogus-profile',
    });
    expect(badAdd.status, 'Add 未知 oauth_client_profile 应为 400').toBe(400);
    const badAddSignal = `${badAdd.headers.get('buddy-error') ?? ''} ${await badAdd.text()}`;
    expect(badAddSignal, 'Add 未知档案的响应应带机器码').toContain(PROFILE_INVALID_CODE);
    expect(badAddSignal).toMatch(/invalid_argument|InvalidArgument/i);
    expect(await mcpServerById('e2e-mcp-oauth-profile-bad'), '被拒的 Add 不应建行').toBeUndefined();

    const badUpdate = await adminFetch('UpdateMcpServer', { ...base, oauthClientProfile: 'bogus-profile' });
    expect(badUpdate.status, 'Update 未知 oauth_client_profile 应为 400').toBe(400);
    const badUpdateSignal = `${badUpdate.headers.get('buddy-error') ?? ''} ${await badUpdate.text()}`;
    expect(badUpdateSignal, 'Update 未知档案的响应应带机器码').toContain(PROFILE_INVALID_CODE);
    expect(badUpdateSignal).toMatch(/invalid_argument|InvalidArgument/i);
    expect(oauthClientProfileOf(await mcpServerById(PROFILE_RPC_ID)), '被拒的 Update 不应改掉已落库的 claude-code').toBe('claude-code');
  } finally {
    await dropMcpServer(PROFILE_RPC_ID);
    await dropMcpServer('e2e-mcp-oauth-profile-bad');
  }
});

test('MCP 服务器 RPC：headers 与 pluginIds 落库；MCP 服务器可加账号写凭据；删服务器一并清掉', async () => {
  await dropMcpServer(RPC_ID);
  try {
    await adminRpc('AddMcpServer', {
      id: RPC_ID,
      label: 'E2E MCP RPC 站',
      url: 'https://rpc-mcp.example.com/mcp',
      authMode: 'api_key',
      headers: [{ name: 'X-API-Key', value: '{api-key}' }],
      pluginIds: ['e2e-mcp-plugin'],
    });

    const created = await mcpServerById(RPC_ID);
    expect(created).toBeDefined();
    expect(created?.label).toBe('E2E MCP RPC 站');
    expect(created?.url).toBe('https://rpc-mcp.example.com/mcp');
    expect(created?.authMode).toMatch(API_KEY_MODE);
    expect(created?.enabled).not.toBe(false);
    expect(created?.builtin).not.toBe(true);
    expect(created?.endpoint ?? '').toContain(`/mcp/${RPC_ID}`);
    expect(created?.createdAt).toBeTruthy();
    expect(created?.updatedAt).toBeTruthy();
    expect(created?.pluginIds ?? []).toContain('e2e-mcp-plugin');

    // 注入头模板原样保留，且只存占位符，不存明文密钥。
    const headers = created?.headers ?? [];
    const apiKeyHeader = headers.find((item) => (item.name ?? '').toLowerCase() === 'x-api-key');
    expect(apiKeyHeader?.value).toBe('{api-key}');
    expect(JSON.stringify(headers)).not.toContain(MCP_KEY);

    // AddAccount / SetProviderKeys 对 MCP 服务器 id 可用：账号挂在这个平台下，凭据读得到。
    const accountId = await addAccount(RPC_ID, 'E2E MCP 账号');
    await setAccountKey(accountId, MCP_KEY);
    const listed = await adminRpc<{
      accounts?: Array<{ id?: string; platform?: string; credentialCount?: number }>;
    }>('ListAccounts');
    const mine = (listed.accounts ?? []).find((entry) => entry.id === accountId);
    expect(mine?.platform).toBe(RPC_ID);
    expect(mine?.credentialCount ?? 0).toBeGreaterThan(0);
    const creds = await credentialsOnServer(accountId);
    expect(creds.filter((entry) => entry.accountId === accountId).length).toBeGreaterThan(0);

    // 删服务器：服务器行、名下账号与凭据一起清掉。
    await adminRpc('DeleteMcpServer', { id: RPC_ID });
    expect(await mcpServerById(RPC_ID)).toBeUndefined();
    const after = await adminRpc<{ accounts?: Array<{ id?: string; platform?: string }> }>(
      'ListAccounts',
    );
    expect(
      (after.accounts ?? []).filter((entry) => entry.id === accountId || entry.platform === RPC_ID),
    ).toEqual([]);
    let remaining: CredentialRow[] = [];
    try {
      remaining = await credentialsOnServer(accountId);
    } catch {
      // 账号行都没了，按账号查凭据报错同样算「不可用」。
      remaining = [];
    }
    expect(remaining.filter((entry) => entry.accountId === accountId)).toEqual([]);
  } finally {
    await dropMcpServer(RPC_ID);
  }
});

test('AddMcpServer 失败路径：重复 id 报 AlreadyExists，非法参数报 InvalidArgument', async () => {
  await dropMcpServer(RPC_ID);
  try {
    const base = {
      id: RPC_ID,
      label: 'E2E MCP 重复站',
      url: 'https://dup-mcp.example.com/mcp',
      authMode: 'api_key',
    };
    await adminRpc('AddMcpServer', base);

    // 重复 id：409 + AlreadyExists（机器码在 buddy-error 响应头或正文里）。
    const dup = await adminFetch('AddMcpServer', { ...base, label: 'E2E MCP 重复站二号' });
    expect(dup.status).toBe(409);
    const dupBody = await dup.text();
    const dupSignal = `${dup.headers.get('buddy-error') ?? ''} ${dupBody}`;
    expect(dupSignal).toMatch(ALREADY_EXISTS);
    // 重复失败不能把已有那一行改掉，也不能多建一行。
    const rows = (await listMcpServers()).filter((item) => item.id === RPC_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe('E2E MCP 重复站');

    // 非法参数：空 id、空地址、非 http(s) 地址、未知认证方式都该被拒（400 InvalidArgument）。
    const invalidBodies = [
      { id: '', label: '没有 id', url: 'https://bad-mcp.example.com/mcp', authMode: 'api_key' },
      { id: 'e2e-mcp-no-url', label: '没有地址', url: '', authMode: 'api_key' },
      { id: 'e2e-mcp-bad-url', label: '地址不合法', url: 'not-a-url', authMode: 'api_key' },
      {
        id: 'e2e-mcp-bad-auth',
        label: '认证方式不合法',
        url: 'https://bad-mcp.example.com/mcp',
        authMode: 'bogus',
      },
    ];
    for (const body of invalidBodies) {
      const res = await adminFetch('AddMcpServer', body);
      expect(res.status).toBe(400);
      if (body.id) await dropMcpServer(body.id);
    }
    const leftover = await listMcpServers();
    for (const body of invalidBodies) {
      if (body.id) expect(leftover.some((item) => item.id === body.id)).toBe(false);
    }
  } finally {
    await dropMcpServer(RPC_ID);
  }
});

test('MCP 服务器不进入现有开放平台与模型平台列表（ListUpstreams 与「平台」页都没有 e2e-mcp）', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  await adminRpc('AddMcpServer', { id: ID, label: LABEL, url: URL_, authMode: 'api_key' });
  try {
    // 服务端开放平台清单里没有它。
    const upstreams = await listUpstreams();
    expect(upstreams.some((item) => item.id === ID)).toBe(false);
    expect(upstreams.some((item) => item.label === LABEL)).toBe(false);

    // 面板「平台」页也没有它。
    await app.open();
    await openPlatforms(screen, browser);
    await expect(screen.getByRole('row').filter({ hasText: ID })).toHaveCount(0);
    await expect(screen.getByRole('row').filter({ hasText: LABEL })).toHaveCount(0);

    // 它确实在（在「MCP」页上）：不是服务器没建成，是模型平台不读 kind=mcp。
    await screen.getByRole('link', { name: 'MCP' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expect(rowOf(screen, LABEL)).toBeVisible();
  } finally {
    await dropMcpServer(ID);
  }
});

/**
 * 操作列居中回归：修复前 MCP 表头「操作」左对齐、操作按钮组靠右（justify-end），
 * 两半方向不一致。这条在真浏览器里量表头文字与按钮组在列内的中心偏移并看
 * 按钮容器的计算样式；任一半不对齐就红，不拿「按钮能点」冒充居中。
 */
test('MCP 表操作列居中：表头「操作」与操作按钮组都在列内居中', async ({
  app,
  screen,
  browser,
}) => {
  await dropMcpServer(ID);
  await adminRpc('AddMcpServer', { id: ID, label: LABEL, url: URL_, authMode: 'api_key' });
  try {
    await app.open();
    await openMcpPage(screen, browser);
    const row = rowOf(screen, LABEL);
    await expect(row).toBeVisible();
    // 先钉操作按钮真的在（量几何的前提），再量居中。
    await expect(row.getByRole('button', { name: '编辑' })).toBeEnabled();
    await expect(row.getByRole('button', { name: '删除' })).toBeEnabled();
    await expectActionColumnCentered(browser, { rowText: LABEL });
  } finally {
    await dropMcpServer(ID);
  }
});
