// tests/panel-login.e2e.ts — 账号登录入口：哪些账号行给「登录」，哪些只给凭据入口。
//
// 当前产品里「登录」按钮按平台关联插件的能力显隐（`platformPluginFacts` 的
// canLogin = 关联插件启用中且带 LOGIN 能力；`provider-accounts.tsx` 的
// showLoginFor 再按账号有没有可用登录会话决定）。开放平台（openai 这类用户
// 自建平台）没有登录会话：账号行不给「登录」按钮，只给填推理 key 的入口；
// 旧版「点登录当场说没有登录方式」的交互在面板上已经不可达（OpenAPI 的
// BeginLogin 仍会对无登录插件的平台回那句话，但面板不会再发出这个请求）。
//
// 这一套只碰面板与面板接口：上游一律关着，一次真请求都不发。设备码 /
// 浏览器流的真实登录由 tests/panel-login-flows.e2e.ts 对着假上游覆盖。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import {
  accountRow,
  addAccount,
  adminRpc,
  dropPlatform,
  openAccountsOf,
  platformExists,
  seedPlatform,
  setPluginState,
} from './panel.ts';

test('没有登录方式的平台（开放平台）：账号行不给「登录」按钮，只给填 API Key 的入口', async ({
  app,
  screen,
  browser,
}) => {
  // 开放平台没有会话登录：凭据就是一把 key。账号行不该出现「登录」，只该给
  // 「API Key」这个填 key 的入口（旧交互里点登录才提示没有登录方式，已取消）。
  await seedPlatform({ id: 'e2e-open-platform', label: 'E2E 开放站', kind: 'openai' });
  await addAccount('e2e-open-platform', '开放一号');

  try {
    await app.open();
    await openAccountsOf(screen, browser, 'e2e-open-platform');

    const row = accountRow(screen, '开放一号');
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: '登录' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'API Key' })).toBeVisible();
    // 没有发起登录：没有弹窗、也没有写入 login_id。
    await expect(screen.getByRole('dialog')).toHaveCount(0);
    expect(await browser.evaluate<string>('window.location.hash')).toBe('');
  } finally {
    await dropPlatform('e2e-open-platform').catch(() => {});
  }
});

// ── 登录记住密码：LoginSession.password_remember_disabled 说了算 ─────────────
//
// BeginLogin/GetLoginStatus 用 route 拦下回一个 password 形态的 session（不打真上游）：
//   · password_remember_disabled=true → 不给「记住密码」复选框（给了也存不下来，说了不算）。
//   · 字段缺省（服务端没关）→ 复选框照常显示。
// 断言的是弹窗里到底有没有这一格、账号/密码两格是否还在，不是元素存在性展示。

const BEGIN_LOGIN_PATH = '/agentfacade.admin.v1.AdminService/BeginLogin';
const GET_LOGIN_STATUS_PATH = '/agentfacade.admin.v1.AdminService/GetLoginStatus';

async function openPasswordLoginForm(
  browser: import('@e2e-dev/web').Browser,
  screen: import('e2e').Screen,
  app: { open(): Promise<void> },
  options: { accountId: string; rememberDisabled?: boolean },
): Promise<import('e2e').Locator> {
  const session: Record<string, string | boolean> = {
    loginId: 'login-TESTONLY',
    upstreamId: 'zcode',
    accountId: options.accountId,
    status: 'pending',
    method: 'password',
    username: 'tester-TESTONLY',
  };
  if (options.rememberDisabled !== undefined) {
    session.passwordRememberDisabled = options.rememberDisabled;
  }
  type RouteArg = Parameters<NonNullable<Parameters<Browser['route']>[1]>>[0];
  const fulfill = async (route: RouteArg) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      json: { ok: true, message: '', session },
    });
  };
  await browser.route(`**${BEGIN_LOGIN_PATH}`, fulfill);
  await browser.route(`**${GET_LOGIN_STATUS_PATH}`, fulfill);

  await app.open();
  await openAccountsOf(screen, browser, 'zcode');
  const row = accountRow(screen, '记住密码测试');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '登录' }).click();
  const dialog = screen.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // password 形态默认先给 Cookie 导入，点「改用账号密码登录」才到账号/密码页（在场才点）。
  const switchToPassword = dialog.getByRole('button', { name: '改用账号密码登录' });
  if ((await switchToPassword.count()) > 0) await switchToPassword.click();
  await expect(dialog.getByLabel('账号名')).toBeVisible();
  await expect(dialog.getByLabel('密码')).toBeVisible();
  return dialog;
}

async function seedLoginAccount(): Promise<{ id: string; cleanup: () => Promise<void> }> {
  const existed = await platformExists('zcode');
  await setPluginState('zcode', 'PLUGIN_STATE_ACTIVE');
  const id = await addAccount('zcode', '记住密码测试');
  return {
    id,
    cleanup: async () => {
      await adminRpc('DeleteAccount', { id }).catch(() => {});
      await setPluginState('zcode', 'PLUGIN_STATE_OFF');
      if (!existed) await dropPlatform('zcode').catch(() => {});
    },
  };
}

test('password_remember_disabled=true：登录弹窗不给「记住密码」，账号/密码两格照常在', async ({
  app,
  screen,
  browser,
}) => {
  const seeded = await seedLoginAccount();
  try {
    const dialog = await openPasswordLoginForm(browser, screen, app, {
      accountId: seeded.id,
      rememberDisabled: true,
    });
    await expect(dialog.getByText(/记住密码吗/)).toHaveCount(0);
  } finally {
    await seeded.cleanup();
  }
});

test('password_remember_disabled 缺省：登录弹窗照常显示「记住密码吗」复选框', async ({
  app,
  screen,
  browser,
}) => {
  const seeded = await seedLoginAccount();
  try {
    const dialog = await openPasswordLoginForm(browser, screen, app, {
      accountId: seeded.id,
    });
    await expect(dialog.getByText(/记住密码吗/)).toBeVisible();
  } finally {
    await seeded.cleanup();
  }
});
