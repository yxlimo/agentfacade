// tests/panel-zcode-claim.e2e.ts — ZCode 领取：入口在插件列表页、用通用 InvokePluginAction。
//
// 新契约（实现由 go-feature 并行开发，本文件先行钉住黑盒行为）：
//   · 平台账号页任何行都不出现 ZCode 领取按钮；领取入口只在插件列表页（QuotaPluginsPage）
//     的 ZCode 插件行：行可展开/行内显示专属领取面板，按账号分块展示状态/活动/领取按钮/结果。
//   · 所有领取调用走 AdminService/InvokePluginAction：plugin_id="zcode"、account_id=账号行 id、
//     action="claimStatus"|"claimManual"、input_json 为字符串 JSON。
//     claimStatus 输出 {ok,message,claimable,offers:[{id,title,priority,claimed,offer}],
//       captcha:{provider:"aliyun-traceless",params:{scriptUrl,sceneId,prefix,region,language}}}
//     claimManual 输入 {offer,challenge:{provider,token}}，输出
//       {ok,message,outcome,title,effectiveAtMs,upstreamMessage}，
//       outcome ∈ claimed|already|captcha_rejected|no_offer|failed|unknown。
//   · 验证码 scriptUrl 从 claimStatus 返回取（不再写死阿里云 URL）；每个账号实例的
//     element/button 选择器互不相同。
//
// 验证码 SDK 是第三方浏览器脚本：CI 没有外网，测试绝不能去加载 CDN。
// 用 browser.route 把响应给的那个 scriptUrl（以及旧硬编码 URL，作为必须不被请求的对照）
// 换成假 SDK，并拦下 InvokePluginAction —— 面板按真流程走：查状态 → 渲染活动 →
// 点领取 → init（节点真的在页面上）→ 假 SDK 回调 param → claimManual → 显示结论。
// 断言用的是路由记下来的请求体、假 SDK 收到的参数、面板显示的结论，不是页面自证。
//
// 实现合入前这些用例预期红（红在「插件页没有领取面板 / 没有 InvokePluginAction」），
// 红的原因写进 .pi/worklogs；不为让未实现功能变绿而改生产代码。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  ensurePlatform,
  login,
  openAccountsOf,
  platformExists,
  setPluginState,
} from './panel.ts';

const INVOKE_PATH = '/agentfacade.admin.v1.AdminService/InvokePluginAction';
// 旧入口的两条 RPC 只作对照：新实现不应再调用它们（平台页用例专门断言）。
const OLD_STATUS_PATH = '/agentfacade.admin.v1.AdminService/GetZcodeClaimStatus';
const OLD_CLAIM_PATH = '/agentfacade.admin.v1.AdminService/ClaimZcodePlan';
const OLD_SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
// 响应给的脚本地址 —— 编造的样例，host 不是真上游。 // privacy:allow
const SCRIPT_URL = 'https://captcha.example.com/AliyunCaptcha-TESTONLY.js'; // privacy:allow
const SCRIPT_GLOB = '**/AliyunCaptcha-TESTONLY.js';

/** 假 SDK：记下每次 init 的节点与配置、每次无感验证的入参；按计数发不同的 param。 */
const FAKE_SDK = `
(() => {
  window.__captchaCalls = [];
  window.__captchaSeq = 0;
  window.__captchaConfigAtScript = window.AliyunCaptchaConfig;
  window.initAliyunCaptcha = (params) => {
    if (!['popup', 'embed'].includes(params.mode)) throw new Error('modeError');
    if (typeof params.element !== 'string' || typeof params.button !== 'string') throw new Error('elementError');
    if (typeof params.getInstance !== 'function' || typeof params.success !== 'function' ||
        typeof params.fail !== 'function' || typeof params.onError !== 'function') {
      throw new Error('paramsError');
    }
    const el = document.querySelector(params.element);
    const btn = document.querySelector(params.button);
    window.__captchaCalls.push({
      sceneId: params.SceneId ?? params.sceneId,
      prefix: params.prefix,
      region: params.region,
      mode: params.mode,
      language: params.language,
      element: params.element,
      button: params.button,
      elementExists: !!el,
      buttonExists: !!btn,
      elementId: el ? (el.id || el.tagName) : '',
      buttonId: btn ? (btn.id || btn.tagName) : '',
    });
    const instance = {
      startTracelessVerification() {
        window.__captchaCalls.push({ started: true, startArgs: arguments.length });
        window.__captchaSeq += 1;
        params.success('param-TESTONLY-' + window.__captchaSeq);
      },
    };
    params.getInstance(instance);
    return instance;
  };
})();
`;

interface InvokeRecord {
  pluginId: string;
  accountId: string;
  action: string;
  inputRaw: string;
  input: Record<string, unknown>;
}

interface StubOptions {
  /** claimStatus 的输出对象；缺省给一个可领活动 + 完整验证码参数。 */
  statusOutput?: unknown;
  /** claimStatus 输出非法时回这段原文（如 'not-json-{{{TESTONLY'）。 */
  statusRaw?: string;
  /** claimManual 的输出对象；缺省 claimed。 */
  manualOutput?: unknown;
  /** claimManual 输出非法时回这段原文。 */
  manualRaw?: string;
  /** 按 accountId 定制 claimStatus 输出（如多账号各一个活动标题）。 */
  statusForAccount?: (accountId: string) => unknown;
}

/** 请求体里取字段：wire 上 camelCase 与 snake_case 都认（契约写的是 snake，Connect JSON 是 camel）。 */
function fieldOf(body: Record<string, unknown>, camel: string, snake: string): string {
  const value = body[camel] ?? body[snake];
  return value === undefined || value === null ? '' : String(value);
}

function parseBody(postData: string | null): Record<string, unknown> {
  try {
    return JSON.parse(postData ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 默认 claimStatus 输出：一个未领取活动 + 完整 aliyun-traceless 参数（scriptUrl 走响应）。 */
function defaultStatusOutput(title = '周积分包TESTONLY'): Record<string, unknown> {
  return {
    ok: true,
    message: '',
    claimable: true,
    offers: [{
      id: 'offer-TESTONLY-1',
      title,
      priority: 10,
      claimed: false,
      offer: { id: 'offer-TESTONLY-1', planId: 'plan-TESTONLY-1', campaignId: 'camp-TESTONLY-1' },
    }],
    captcha: {
      provider: 'aliyun-traceless',
      params: {
        scriptUrl: SCRIPT_URL,
        sceneId: 'scene-TESTONLY',
        prefix: 'prefix-TESTONLY',
        region: 'cn',
        language: 'cn',
      },
    },
  };
}

function defaultManualOutput(outcome = 'claimed'): Record<string, unknown> {
  return {
    ok: true,
    message: '',
    outcome,
    title: '周积分包TESTONLY',
    effectiveAtMs: 1798761600000,
    upstreamMessage: outcome === 'failed' ? '上游驳回-TESTONLY' : '',
  };
}

/**
 * 拦 InvokePluginAction、两个可能的脚本 URL、旧两条 RPC。
 * 返回记录器：invoke 分动作记，脚本请求记 URL，旧 RPC 只计数（新实现应为 0）。
 */
async function stubInvoke(browser: Browser, options: StubOptions = {}) {
  const invoke: InvokeRecord[] = [];
  const scriptRequests: string[] = [];
  const oldRpc: string[] = [];
  const serveScript = async (
    route: Parameters<NonNullable<Parameters<Browser['route']>[1]>>[0],
  ) => {
    scriptRequests.push(String(route.request.url ?? ''));
    await route.fulfill({ status: 200, contentType: 'application/javascript', body: FAKE_SDK });
  };
  await browser.route(SCRIPT_GLOB, serveScript);
  await browser.route(`**${'/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'}`, serveScript);
  await browser.route(`**${OLD_SDK_URL}`, serveScript);
  await browser.route(`**${INVOKE_PATH}`, async (route) => {
    const body = parseBody(route.request.postData ?? null);
    const inputRaw = fieldOf(body, 'inputJson', 'input_json');
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(inputRaw || '{}') as Record<string, unknown>;
    } catch {
      input = { __unparseable: inputRaw };
    }
    const record: InvokeRecord = {
      pluginId: fieldOf(body, 'pluginId', 'plugin_id'),
      accountId: fieldOf(body, 'accountId', 'account_id'),
      action: fieldOf(body, 'action', 'action'),
      inputRaw,
      input,
    };
    invoke.push(record);
    let outputJson: string;
    if (record.action === 'claimStatus') {
      const out = options.statusForAccount
        ? options.statusForAccount(record.accountId)
        : (options.statusOutput ?? defaultStatusOutput());
      outputJson = options.statusRaw ?? JSON.stringify(out);
    } else {
      const out = options.manualOutput ?? defaultManualOutput();
      outputJson = options.manualRaw ?? JSON.stringify(out);
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      json: { ok: true, message: '', outputJson },
    });
  });
  for (const path of [OLD_STATUS_PATH, OLD_CLAIM_PATH]) {
    await browser.route(`**${path}`, async (route) => {
      oldRpc.push(path);
      await route.fulfill({ status: 200, contentType: 'application/json', json: { ok: true, message: '' } });
    });
  }
  return {
    invoke,
    scriptRequests,
    oldRpc,
    statusCalls: () => invoke.filter((r) => r.action === 'claimStatus'),
    manualCalls: () => invoke.filter((r) => r.action === 'claimManual'),
  };
}

/** 插件列表页上 ZCode 那一行（行容器的 aria-label 恒为 `插件 <label>`）。 */
function zcodeRow(screen: Screen): Locator {
  return screen.getByRole('listitem', { name: /ZCode/ });
}

async function openPluginList(screen: Screen, app: { open(): Promise<void> }): Promise<void> {
  await app.open();
  await login(screen);
  await screen.getByRole('link', { name: '插件列表' }).click();
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
}

/** ZCode 行若是可展开行就展开；行内直显面板时这一步跳过（展开钮不存在）。 */
async function expandIfPresent(row: Locator): Promise<void> {
  const expander = row.getByRole('button', { name: /展开/ });
  if ((await expander.count()) > 0) await expander.first().click();
}

async function delay(browser: Browser, ms: number): Promise<void> {
  await browser.evaluate(`new Promise((resolve) => setTimeout(() => resolve(null), ${ms}))`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 点某账号块里活动旁的领取按钮：按钮名带活动标题时按标题点，否则按序号点对应块的按钮。 */
async function clickClaim(row: Locator, title?: string, ordinal = 0): Promise<void> {
  if (title) {
    const titled = row.getByRole('button', { name: new RegExp(`领取.*${escapeRegExp(title)}`) });
    if ((await titled.count()) > 0) {
      await titled.first().click();
      return;
    }
  }
  await row.getByRole('button', { name: /领取/ }).nth(ordinal).click();
}

/**
 * 铺 zcode 账号并启用插件；收尾删账号、关插件、（平台是本次新建的才）删平台行。
 * 返回清理 ids 及收尾函数（测试 finally 调）。
 */
async function seedZcode(aliases: string[]): Promise<{ ids: string[]; cleanup: () => Promise<void> }> {
  const existed = await platformExists('zcode');
  await setPluginState('zcode', 'PLUGIN_STATE_ACTIVE');
  const ids: string[] = [];
  for (const alias of aliases) ids.push(await addAccount('zcode', alias));
  return {
    ids,
    cleanup: async () => {
      for (const id of ids) await adminRpc('DeleteAccount', { id }).catch(() => {});
      await setPluginState('zcode', 'PLUGIN_STATE_OFF');
      if (!existed) await adminRpc('DeletePlatform', { id: 'zcode' }).catch(() => {});
    },
  };
}

interface CaptchaCall {
  sceneId?: string;
  prefix?: string;
  region?: string;
  mode?: string;
  language?: string;
  element?: string;
  button?: string;
  elementExists?: boolean;
  buttonExists?: boolean;
  elementId?: string;
  buttonId?: string;
  started?: boolean;
  startArgs?: number;
}

async function captchaCalls(browser: Browser): Promise<CaptchaCall[]> {
  const raw = await browser.evaluate<string>('JSON.stringify(window.__captchaCalls || null)');
  return (JSON.parse(raw || 'null') as CaptchaCall[] | null) ?? [];
}

// ── 1. 平台页：zcode 账号行不得再出现领取按钮，也不许再走旧 RPC ──────────────

test('平台页展开 zcode 账号行：没有任何领取按钮，不发旧领取 RPC，也不发 InvokePluginAction', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser);
    await app.open();
    await openAccountsOf(screen, browser, 'zcode');
    await expect(screen.getByText('领取测试账号')).toBeVisible();
    // 整页（含展开的账号区）没有领取按钮：入口已经搬走，平台页只剩账号/凭据操作。
    await expect(screen.getByRole('button', { name: /^领取额度/ })).toHaveCount(0);
    await delay(browser, 300);
    expect(rec.oldRpc).toEqual([]);
    expect(rec.manualCalls()).toEqual([]);
    // 平台页更不该为这个账号发 claimStatus（状态查询只属于插件页面板）。
    expect(rec.statusCalls().filter((r) => r.accountId === seeded.ids[0])).toEqual([]);
  } finally {
    await seeded.cleanup();
  }
});

// ── 2. 插件页：专属面板 + claimStatus 请求体 + 按 offers 渲染 ─────────────────

test('插件页 ZCode 行显示领取面板：InvokePluginAction claimStatus 的 plugin/account/action 对，按 offers 显示活动', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser);
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);

    // 面板真的为这个账号查了状态：请求体逐项对（plugin_id/account_id/action/input_json）。
    await expect.poll(() => rec.statusCalls().length, { timeout: 10_000 }).toBeGreaterThan(0);
    const status = rec.statusCalls()[0];
    expect(status?.pluginId).toBe('zcode');
    expect(status?.accountId).toBe(seeded.ids[0]);
    expect(status?.action).toBe('claimStatus');
    expect(typeof status?.inputRaw).toBe('string');

    // 按 offers 摆活动：标题在面板里，账号别名也在（按账号分块）。
    await expect(row).toContainText('领取测试账号');
    await expect(row).toContainText('周积分包TESTONLY');
    await expect(row.getByRole('button', { name: /领取/ }).first()).toBeVisible();
    expect(rec.oldRpc).toEqual([]);
  } finally {
    await seeded.cleanup();
  }
});

// ── 3. 点领取：验证码走响应 scriptUrl，claimManual 带 offer + challenge ──────

test('点领取：加载 claimStatus 给的 scriptUrl（不走硬编码阿里云 URL）、假 SDK init 参数对、claimManual 带 offer 与 challenge 并显示已领到', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser);
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);
    await expect(row).toContainText('周积分包TESTONLY');

    await clickClaim(row, '周积分包TESTONLY');

    // 结论显示在面板里（不是只断言按钮存在）。
    await expect(row).toContainText(/已领到/);
    await expect(row).toContainText('周积分包TESTONLY');

    // claimManual 请求体：plugin/account/action + input_json 含 offer（plan/campaign 对得上）与 challenge。
    await expect.poll(() => rec.manualCalls().length, { timeout: 10_000 }).toBe(1);
    const manual = rec.manualCalls()[0];
    expect(manual?.pluginId).toBe('zcode');
    expect(manual?.accountId).toBe(seeded.ids[0]);
    expect(manual?.action).toBe('claimManual');
    const offerJson = JSON.stringify(manual?.input.offer ?? null);
    expect(offerJson).toContain('plan-TESTONLY-1');
    expect(offerJson).toContain('camp-TESTONLY-1');
    const challenge = manual?.input.challenge as { provider?: string; token?: string } | undefined;
    expect(challenge?.provider).toBe('aliyun-traceless');
    expect(challenge?.token).toMatch(/^param-TESTONLY-\d+$/);

    // 脚本只从响应给的 URL 加载：出现 TESTONLY 脚本 URL，且不出现硬编码的阿里云 URL。
    expect(rec.scriptRequests.some((u) => u.includes('AliyunCaptcha-TESTONLY.js'))).toBe(true);
    expect(rec.scriptRequests.some((u) => u.includes('o.alicdn.com'))).toBe(false);

    // SDK 那一侧：init 收到响应给的 scene/prefix/region/language，节点真在页面上，无参启动。
    const calls = await captchaCalls(browser);
    const init = calls.find((c) => c.element !== undefined);
    expect(init).toMatchObject({
      sceneId: 'scene-TESTONLY',
      prefix: 'prefix-TESTONLY',
      region: 'cn',
      language: 'cn',
      elementExists: true,
      buttonExists: true,
    });
    expect(['popup', 'embed']).toContain(init?.mode);
    expect(calls.some((c) => c.started === true && c.startArgs === 0)).toBe(true);
    // token 就是假 SDK 这一次 success 给的那个（与 init 的先后对得上，不是另编的）。
    expect(challenge?.token).toBe(`param-TESTONLY-${calls.filter((c) => c.started).length}`);
    const configAtScript = await browser.evaluate<{ region?: string; prefix?: string }>(
      'window.__captchaConfigAtScript',
    );
    expect(configAtScript).toEqual({ region: 'cn', prefix: 'prefix-TESTONLY' });
  } finally {
    await seeded.cleanup();
  }
});

// ── 4. 多账号：各块独立，验证码 element/button 选择器互不相同 ─────────────────

test('两个 zcode 账号：各块活动各显各的，点领取后两个实例的 element/button 选择器互不相同且都落在真实节点上', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取账号甲', '领取账号乙']);
  const titleOf = (accountId: string): string =>
    accountId === seeded.ids[0] ? '活动甲TESTONLY' : '活动乙TESTONLY';
  try {
    const rec = await stubInvoke(browser, {
      statusForAccount: (accountId) => defaultStatusOutput(titleOf(accountId)),
    });
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);

    // 两块状态查询各一：account_id 集合正好是这两个账号（不串块、不重复查同一个）。
    await expect.poll(() => rec.statusCalls().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    const queried = new Set(rec.statusCalls().map((r) => r.accountId));
    expect(queried.has(seeded.ids[0])).toBe(true);
    expect(queried.has(seeded.ids[1])).toBe(true);
    await expect(row).toContainText('活动甲TESTONLY');
    await expect(row).toContainText('活动乙TESTONLY');

    // 两块各点一次领取（真按钮路径）：按各块活动标题点对应的按钮。
    await clickClaim(row, '活动甲TESTONLY', 0);
    await expect.poll(() => rec.manualCalls().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    await clickClaim(row, '活动乙TESTONLY', 1);
    await expect.poll(() => rec.manualCalls().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);

    // 两次 claimManual 分属两个账号，challenge token 各不同（各跑各的验证码实例）。
    const manuals = rec.manualCalls().slice(0, 2);
    expect(new Set(manuals.map((m) => m.accountId))).toEqual(new Set(seeded.ids));
    const tokens = manuals.map((m) => (m.input.challenge as { token?: string } | undefined)?.token);
    expect(tokens[0]).toBeTruthy();
    expect(tokens[1]).toBeTruthy();
    expect(tokens[0]).not.toBe(tokens[1]);

    // 验证码实例：至少两个 init，element/button 选择器两两不同，解析到的 DOM 节点也不同。
    const inits = (await captchaCalls(browser)).filter((c) => c.element !== undefined);
    expect(inits.length).toBeGreaterThanOrEqual(2);
    const firstTwo = inits.slice(0, 2);
    expect(firstTwo[0]?.element).not.toBe(firstTwo[1]?.element);
    expect(firstTwo[0]?.button).not.toBe(firstTwo[1]?.button);
    expect(firstTwo[0]?.elementId).toBeTruthy();
    expect(firstTwo[0]?.elementId).not.toBe(firstTwo[1]?.elementId);
    expect(firstTwo[0]?.buttonId).not.toBe(firstTwo[1]?.buttonId);
    for (const call of firstTwo) {
      expect(call.elementExists).toBe(true);
      expect(call.buttonExists).toBe(true);
    }
    // 不许出现写死的单例选择器（旧形态 #zcode-captcha-* 一套打天下）。
    for (const call of firstTwo) {
      expect(call.element).not.toMatch(/^#zcode-captcha-(element|button)$/);
    }
  } finally {
    await seeded.cleanup();
  }
});

// ── 5. claimManual 结果文案矩阵 ───────────────────────────────────────────────

for (const outcomeCase of [
  { outcome: 'already', text: /已经领过/, extra: [] as string[] },
  { outcome: 'captcha_rejected', text: /没能通过验证码/, extra: ['官方客户端'] },
  { outcome: 'no_offer', text: /没有可领/, extra: [] as string[] },
  { outcome: 'failed', text: /领取失败/, extra: ['上游驳回-TESTONLY'] },
  { outcome: 'unknown', text: /还不知道/, extra: [] as string[] },
]) {
  test(`结果 outcome=${outcomeCase.outcome}：界面显示对应文案，不误报已领到`, async ({ app, screen, browser }) => {
    const seeded = await seedZcode(['领取测试账号']);
    try {
      const rec = await stubInvoke(browser, {
        manualOutput: defaultManualOutput(outcomeCase.outcome),
      });
      await openPluginList(screen, app);
      const row = zcodeRow(screen);
      await expect(row).toBeVisible();
      await expandIfPresent(row);
      await expect(row).toContainText('周积分包TESTONLY');
      await clickClaim(row, '周积分包TESTONLY');
      await expect.poll(() => rec.manualCalls().length, { timeout: 10_000 }).toBe(1);
      await expect(row).toContainText(outcomeCase.text);
      for (const extra of outcomeCase.extra) await expect(row).toContainText(extra);
      await expect(row).not.toContainText(/已领到/);
    } finally {
      await seeded.cleanup();
    }
  });
}

// ── 6. 已领取的 offer：显示已领取，不给领取按钮 ───────────────────────────────

test('offer 已领取（claimed=true）：面板显示已领取，不出现领取按钮，也不发 claimManual', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const output = defaultStatusOutput();
    (output.offers as Array<Record<string, unknown>>)[0] = {
      ...(output.offers as Array<Record<string, unknown>>)[0],
      claimed: true,
    };
    const rec = await stubInvoke(browser, { statusOutput: output });
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);
    await expect.poll(() => rec.statusCalls().length, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(row).toContainText(/已领取/);
    await expect(row.getByRole('button', { name: /领取/ })).toHaveCount(0);
    await delay(browser, 300);
    expect(rec.manualCalls()).toEqual([]);
  } finally {
    await seeded.cleanup();
  }
});

// ── 7. 验证码不可用：缺失 / 参数不全 / 未知 provider 时不可发起领取 ───────────

for (const variant of [
  {
    name: 'captcha 缺失',
    make: () => ({ ...defaultStatusOutput(), captcha: undefined }),
  },
  {
    name: 'captcha 参数不完整（缺 sceneId）',
    make: () => {
      const out = defaultStatusOutput();
      const captcha = out.captcha as { params: Record<string, unknown> };
      delete captcha.params.sceneId;
      return out;
    },
  },
  {
    name: 'captcha provider 未知',
    make: () => {
      const out = defaultStatusOutput();
      (out.captcha as { provider: string }).provider = 'mystery-TESTONLY';
      return out;
    },
  },
]) {
  test(`验证码不可用（${variant.name}）：不显示可点的领取或按钮禁用，不发 claimManual、不启验证码`, async ({
    app, screen, browser,
  }) => {
    const seeded = await seedZcode(['领取测试账号']);
    try {
      const rec = await stubInvoke(browser, { statusOutput: variant.make() });
      await openPluginList(screen, app);
      const row = zcodeRow(screen);
      await expect(row).toBeVisible();
      await expandIfPresent(row);
      await expect.poll(() => rec.statusCalls().length, { timeout: 10_000 }).toBeGreaterThan(0);
      await expect(row).toContainText('领取测试账号');
      const claim = row.getByRole('button', { name: /领取/ });
      if ((await claim.count()) > 0) {
        await expect(claim.first()).toBeDisabled();
      }
      await delay(browser, 300);
      expect(rec.manualCalls()).toEqual([]);
      const inits = (await captchaCalls(browser)).filter((c) => c.element !== undefined);
      expect(inits).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });
}

// ── 8. 非法 outputJson：不崩溃、不误报 ────────────────────────────────────────

test('claimStatus 回非法 outputJson：面板不崩（插件页与 ZCode 行还在）、不误报已领到、不发 claimManual', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser, { statusRaw: 'not-json-{{{TESTONLY' });
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);
    await expect.poll(() => rec.statusCalls().length, { timeout: 10_000 }).toBeGreaterThan(0);
    await delay(browser, 500);
    // 页面还活着：标题与插件行都在正文里（不是白屏/崩溃页）。
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
    const bodyText = String(await browser.evaluate<string>('document.body.innerText'));
    expect(bodyText).toContain('ZCode');
    await expect(row).not.toContainText(/已领到/);
    expect(rec.manualCalls()).toEqual([]);
  } finally {
    await seeded.cleanup();
  }
});

test('claimManual 回非法 outputJson：不崩、不误报已领到', async ({ app, screen, browser }) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser, { manualRaw: 'not-json-{{{TESTONLY' });
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);
    await expect(row).toContainText('周积分包TESTONLY');
    await clickClaim(row, '周积分包TESTONLY');
    await expect.poll(() => rec.manualCalls().length, { timeout: 10_000 }).toBe(1);
    await delay(browser, 500);
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText(/已领到/);
  } finally {
    await seeded.cleanup();
  }
});

// ── 9. 非 ZCode 插件行：没有 ZCode 领取面板 ───────────────────────────────────

test('非 ZCode 插件行（Qoder 七牛）没有 ZCode 领取面板；Invoke 只为 zcode 账号发', async ({
  app, screen, browser,
}) => {
  const seeded = await seedZcode(['领取测试账号']);
  try {
    const rec = await stubInvoke(browser);
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    await expandIfPresent(row);
    // 对照组先在：ZCode 行确实有领取入口（证明不是整页都没摆）。
    await expect(row.getByRole('button', { name: /领取/ }).first()).toBeVisible();

    for (const label of ['Qoder（全球区）', '七牛云资源包']) {
      const other = screen.getByRole('listitem', { name: new RegExp(label) });
      await expect(other).toBeVisible();
      await expandIfPresent(other);
      await expect(other.getByRole('button', { name: /领取/ })).toHaveCount(0);
      await expect(other).not.toContainText('周积分包TESTONLY');
    }
    await delay(browser, 300);
    expect(rec.invoke.length).toBeGreaterThan(0);
    expect([...new Set(rec.invoke.map((r) => r.pluginId))]).toEqual(['zcode']);
  } finally {
    await seeded.cleanup();
  }
});

// ── 10. 空态：插件停用 / 无匹配账号 ───────────────────────────────────────────

test('插件停用时：ZCode 行没有领取面板，也不为该插件发 claimStatus', async ({ app, screen, browser }) => {
  const existed = await platformExists('zcode');
  await setPluginState('zcode', 'PLUGIN_STATE_ACTIVE');
  const account = await addAccount('zcode', '领取测试账号');
  try {
    await setPluginState('zcode', 'PLUGIN_STATE_OFF');
    const rec = await stubInvoke(browser);
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    // 开关确实是关的（前提钉住：这条测的是「停用」不是「没找到开关」）。
    await expect(row.getByRole('switch').first()).toHaveAttribute('aria-checked', 'false');
    await expandIfPresent(row);
    await delay(browser, 500);
    await expect(row.getByRole('button', { name: /领取/ })).toHaveCount(0);
    expect(rec.statusCalls()).toEqual([]);
    expect(rec.manualCalls()).toEqual([]);
  } finally {
    await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await setPluginState('zcode', 'PLUGIN_STATE_OFF');
    if (!existed) await adminRpc('DeletePlatform', { id: 'zcode' }).catch(() => {});
  }
});

test('无匹配账号时：ZCode 行是空态，没有领取按钮，也不发 claimStatus', async ({ app, screen, browser }) => {
  await ensurePlatform('zcode');
  await setPluginState('zcode', 'PLUGIN_STATE_ACTIVE');
  try {
    const rec = await stubInvoke(browser);
    await openPluginList(screen, app);
    const row = zcodeRow(screen);
    await expect(row).toBeVisible();
    // 前提钉住：插件是启用着的，空只能是「没有账号」造成的。
    await expect(row.getByRole('switch').first()).toHaveAttribute('aria-checked', 'true');
    await expandIfPresent(row);
    await delay(browser, 500);
    await expect(row.getByRole('button', { name: /领取/ })).toHaveCount(0);
    expect(rec.statusCalls()).toEqual([]);
    expect(rec.manualCalls()).toEqual([]);
  } finally {
    await setPluginState('zcode', 'PLUGIN_STATE_OFF');
  }
});
