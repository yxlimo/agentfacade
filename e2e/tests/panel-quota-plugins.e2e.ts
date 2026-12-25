// tests/panel-quota-plugins.e2e.ts — 额度插件按平台地址自动匹配的端到端。
//
// 插件不再在平台上选：插件在登记表里声明自己服务哪些地址，服务端按 base_url
// 对上其中一个，把匹配结果（quota_plugin_id / quota_plugin_label /
// quota_plugin_fields）随平台行带给面板，面板原样消费。对不上任何插件的平台
// 没有额度接口，额度页整块不摆、也不提示。
//
// 这里验三件事（都是当前产品形态）：
//   1. 匹配是地址说了算：额度页按平台清单摆「有额度能力」的行，对得上的平台在
//      且给结论（还没填凭据）；对不上的整行不摆，页面上也没有「没有插件」这类提示。
//   2. 「插件列表」页：登记插件都在（名字是插件声明的 label）；带 BENEFITS 的
//      插件（Qoder）可展开看「平台签到」详情、齿轮打开设置弹框（签到开关 + 该
//      插件的配置项）；只有额度能力的插件（七牛）没有可展开的签到、也没有设置
//      项；已生效的插件在名字旁标「已生效」。
//   3. 凭据从平台页填：展开平台账号，插件那格叫「额度 Cookie」，服务端真收到值
//      （按指纹比，不看提示）。
//
// 七牛那条探测路在「没填门户 cookie」时翻成结论（missing）就返回，不碰网络
// —— 答复是确定的，整套不发一个出机器的请求。平台与账号用 admin RPC 铺，
// 收尾自己删掉，不给下一个用例留数据。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  addAccount,
  adminRpc,
  credentialsOnServer,
  dropPlatform,
  fingerprintOf,
  login,
  openPlatforms,
  platformExists,
  QINIU_BASE_URL,
  seedPlatform,
} from './panel.ts';

/**
 * 四个额度插件在插件列表页上的名字。Go 面 ListPlugins 报顶层 manifest
 * label（plugins 下各 index.js 的 label），TS 面报 quota 子声明的 label
 * （如七牛云资源包 / SenseNova 资源池等），
 * 这里按 Go 面现行口径断言，差异钉进报告，不改产品代码迁就。
 */
const PLUGIN_LABELS = ['七牛云资源包', 'SenseNova 资源池', '书生·端砚墨点', 'TokenRhythm 钱包'] as const;
const QODER_LABEL = 'Qoder（全球区）';

/** 弹窗里贴的两段值 —— 都是编造的样例。 */
const KEY = 'sk-E2E-PLUGIN-TESTONLY'; // privacy:allow — 编造的样例
const COOKIE = 'c=E2E-PLUGIN-TESTONLY'; // privacy:allow — 编造的样例

/** 服务端那边这个账号的凭据行。 */
interface CredentialRow {
  accountId?: string;
  kind?: string;
  label?: string;
  fingerprint?: string;
}


/** 进「平台」页。 */

/** 进「额度」页：有额度能力的平台一行一个（默认收起）。 */
async function openBalance(screen: Screen): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: '额度' }).click();
  await expect(screen.getByRole('heading', { name: '额度' })).toBeVisible();
}

/** 额度页上某个平台那一行（行容器 aria-label 恒为 `<平台id> 额度行`）。 */
function balanceRow(screen: Screen, id: string): Locator {
  return screen.getByLabel(`${id} 额度行`, { exact: true });
}
/** 进「插件列表」页。 */
async function openPluginList(screen: Screen): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: '插件列表' }).click();
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
}

/** 插件列表里的一行（行容器的 aria-label 恒为 `插件 <label>`）。 */
function pluginRow(screen: Screen, label: string): Locator {
  return screen.getByRole('listitem', { name: `插件 ${label}` });
}

/**
 * 铺一对平台：地址对得上七牛的（带一个没填门户 cookie 的账号），与地址
 * 对不上任何插件的。返回账号 id（对得上的那家名下）。
 *
 * 对得上的那家随后给一条确定的额度结论：没填门户 cookie 的探测在发请求
 * 之前就翻成 missing —— 先打一趟 GetBalance 把快照喂饱，平台卡与额度页
 * 读的都是它。
 */
async function seedMatchedAndUnmatched(): Promise<string> {
  // Go 面匹配只认 ACTIVE 插件（pluginmatch.go）：先启用七牛，建行时
  // plugin_ids 才落盘；TS 面是即时判定、不看启停。差异钉进报告。
  await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_ACTIVE' }).catch(() => {});
  await seedPlatform({
    id: 'e2e-plugin-hit',
    label: 'E2E 对上七牛的站',
    kind: 'openai',
    baseUrl: QINIU_BASE_URL,
  });
  await seedPlatform({
    id: 'e2e-plugin-miss',
    label: 'E2E 对不上的站',
    kind: 'openai',
    // 默认地址（probe.example）不在任何插件的声明里：这家没有额度接口。
  });
  const account = await addAccount('e2e-plugin-hit', '没填 cookie 的那家');
  await adminRpc('SetProviderKeys', {
    upstreamId: account,
    keys: ['sk-e2e-plugin-hit-key', ''], // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
  });
  // 整轮刷一次快照：七牛的探测没 cookie 就翻结论，不碰网络。
  await adminRpc('GetBalance', {});
  return account;
}

/** 收尾：这对平台（连账号与凭据）一起删掉。 */
async function dropPair(accountId: string): Promise<void> {
  await adminRpc('DeleteAccount', { id: accountId }).catch(() => {});
  await dropPlatform('e2e-plugin-hit').catch(() => {});
  await dropPlatform('e2e-plugin-miss').catch(() => {});
  await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_OFF' }).catch(() => {});
}

test('按地址自动匹配：对得上的平台额度页有行且给结论；对不上的整行不摆，也没有提示', async ({
  app,
  screen,
  browser,
}) => {
  let account = '';
  try {
    account = await seedMatchedAndUnmatched();

    await app.open();
    await openBalance(screen);

    // 对得上的那家：额度页有一行，给的是那条确定的结论（还没填凭据）。
    const hit = balanceRow(screen, 'e2e-plugin-hit');
    await expect(hit).toBeVisible();
    await expect(hit).toContainText('1 个账号');
    await expect(hit).toContainText('还没填凭据');

    // 对不上的那家：没有额度能力，额度页整块不摆 —— 那一行不存在，
    // 页面上也不出现「没有插件/未配插件」这类提示（对不上不是错误）。
    await expect(balanceRow(screen, 'e2e-plugin-miss')).toHaveCount(0);
    const text = String(await browser.evaluate<string>('document.body.innerText'));
    expect(text).not.toContain('没有插件');
    expect(text).not.toContain('未配插件');
  } finally {
    await dropPair(account);
  }
});

test('插件列表页：四个额度插件都在；七牛没有签到与设置；Qoder 可展开签到详情、齿轮打开设置弹框', async ({
  app,
  screen,
}) => {
  let account = '';
  let qoderCreated = false;
  try {
    qoderCreated = !(await platformExists('qoder'));
    // 启用 Qoder（带 BENEFITS 能力）：行可展开看平台签到、齿轮有设置。
    await adminRpc('SetPluginState', { pluginId: 'qoder', state: 'PLUGIN_STATE_ACTIVE' }).catch(() => {});
    account = await seedMatchedAndUnmatched();

    await app.open();
    await openPluginList(screen);

    // 四个额度插件一行一个，都在。
    for (const label of PLUGIN_LABELS) {
      await expect(pluginRow(screen, label)).toBeVisible();
    }

    // 七牛：匹配到有账号的平台，名字旁标「已生效」；只有额度能力，没有可展开的
    // 签到、也没有设置项（不摆齿轮）。
    const qiniuRow = pluginRow(screen, '七牛云资源包');
    await expect(qiniuRow).toContainText('已生效');
    await expect(
      screen.getByRole('button', { name: '展开 七牛云资源包 的签到' }),
    ).toHaveCount(0);
    await expect(
      screen.getByRole('button', { name: '七牛云 的插件设置' }),
    ).toHaveCount(0);

    // Qoder 行可展开：展开区是当前产品的「平台签到」详情（没有签到数据时说没有
    // 需要签到的平台），不是别的插件能展开的内容。
    const qoderRow = pluginRow(screen, QODER_LABEL);
    await screen
      .getByRole('button', { name: `展开 ${QODER_LABEL} 的签到` })
      .click();
    await expect(qoderRow).toContainText('平台签到');
    await expect(qoderRow).toContainText('没有需要签到的平台');

    // 齿轮打开设置弹框：签到开关 + 归属这个插件的配置项（ListConfig 按 plugin_id 归位）。
    await screen
      .getByRole('button', { name: `${QODER_LABEL} 的插件设置` })
      .click();
    const dialog = screen.getByRole('dialog', { name: `${QODER_LABEL} 的插件设置` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('是否开启签到', { exact: true })).toBeVisible();
    await expect(
      dialog.getByRole('switch', { name: `${QODER_LABEL} 的签到开关` }),
    ).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByText('排队重试间隔', { exact: true })).toBeVisible();
    await expect(dialog.getByText('排队时不等待', { exact: true })).toBeVisible();
  } finally {
    await dropPair(account);
    await adminRpc('SetPluginState', { pluginId: 'qoder', state: 'PLUGIN_STATE_OFF' }).catch(() => {});
    if (qoderCreated) await dropPlatform('qoder').catch(() => {});
  }
});

test('插件字段能从平台页填：展开平台账号，填「额度 Cookie」，服务端真收到那一段', async ({
  app,
  screen,
  browser,
}) => {
  let account = '';
  try {
    account = await seedMatchedAndUnmatched();

    await app.open();
    await openPlatforms(screen, browser);

    // 平台页展开这家平台的账号与凭据（当前产品的凭据入口在平台页，不在插件列表页）。
    await screen
      .getByRole('button', { name: '展开 e2e-plugin-hit 的账号与凭据' })
      .click();
    await expect(
      screen.getByRole('button', { name: '收起 e2e-plugin-hit 的账号与凭据' }),
    ).toBeVisible();

    // 两格（推理 Key + 插件那一段）= 「凭据」入口。格子数由地址匹配结果说了算。
    const row = screen
      .getByRole('table')
      .filter({ has: screen.getByRole('columnheader', { name: '权重' }) })
      .filter({ hasNot: screen.getByRole('columnheader', { name: '平台' }) })
      .getByRole('row')
      .filter({ hasText: '没填 cookie 的那家' });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '凭据' }).click();
    const dialog = screen.getByRole('dialog', { name: 'E2E 对上七牛的站的凭据' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('推理 Key')).toBeVisible();
    await expect(dialog.getByLabel('额度 Cookie')).toBeVisible();

    // 两段都填：位置就是顺序，插件那一段也要真存下来。
    await dialog.getByLabel('推理 Key').fill(KEY);
    await dialog.getByLabel('额度 Cookie').fill(COOKIE);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toHaveCount(0);

    // 服务端真收到：两段各按指纹比对（提示说成功不算）。
    const rows = await credentialsOnServer(account);
    const inference = rows.filter((r) => r.kind === 'api_key');
    expect(inference).toHaveLength(1);
    expect(inference[0].fingerprint).toBe(fingerprintOf(KEY));
    const quota = rows.filter((r) => r.kind === 'cookie');
    expect(quota).toHaveLength(1);
    expect(quota[0].label).toBe('额度 Cookie');
    expect(quota[0].fingerprint).toBe(fingerprintOf(COOKIE));
  } finally {
    await dropPair(account);
  }
});

// ── 额度行高：摘要固定预留三行槽位 ─────────────────────────────────────────────
//
// 契约（QuotaSummary）：一行/两行额度的摘要不收缩，统一预留三行高度
// （3 × 行高 + 2 × 行距）；没有数字、只有状态句的那一份同样占三行。
// 这里两家平台都是「还没填凭据」的一行状态句——若没有最小高度，两行摘要
// 只有一行高，额度页各行就会参差。断言不钉像素：拿页面量到的行高与行距
// 算出三行应占的高度，要求摘要实际高度与 min-height 都不低于它，且两家一致。
test('额度行高固定三行：只有一行状态句的额度摘要也占满三行槽位且两行一致', async ({
  app,
  screen,
  browser,
}) => {
  let account = '';
  const second = 'e2e-plugin-hit-2';
  try {
    account = await seedMatchedAndUnmatched();
    // 第二家对得上七牛、同样没填 cookie：两行摘要内容相同、都只有一行状态句。
    await seedPlatform({
      id: second,
      label: 'E2E 对上七牛的第二站',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    const secondAccount = await addAccount(second, '第二站没填 cookie 的账号');
    await adminRpc('SetProviderKeys', {
      upstreamId: secondAccount,
      // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
      keys: ['sk-e2e-plugin-hit2-key', ''], // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
    });
    await adminRpc('GetBalance', { upstreamId: second, force: true });

    await app.open();
    await openBalance(screen);
    await expect(balanceRow(screen, 'e2e-plugin-hit')).toContainText('还没填凭据');
    await expect(balanceRow(screen, second)).toContainText('还没填凭据');

    const measure = async (platformId: string) =>
      browser.evaluate<{
        height: number;
        minHeight: number;
        threeLines: number;
      }>(
        `(function(){
  const row = document.querySelector('[aria-label="${platformId} 额度行"]');
  if (!row) return null;
  const leaf = Array.from(row.querySelectorAll('span')).find(function (s) {
    return s.children.length === 0 && (s.textContent || '').trim() === '还没填凭据';
  });
  if (!leaf || !leaf.parentElement) return null;
  const outer = leaf.parentElement;
  const outerStyle = getComputedStyle(outer);
  const leafStyle = getComputedStyle(leaf);
  const lineHeight = parseFloat(leafStyle.lineHeight);
  const gap = parseFloat(outerStyle.rowGap || '0');
  return {
    height: outer.getBoundingClientRect().height,
    minHeight: parseFloat(outerStyle.minHeight || '0'),
    threeLines: 3 * lineHeight + 2 * gap,
  };
})()`,
      );

    const first = await measure('e2e-plugin-hit');
    const secondRow = await measure(second);
    expect(first, '第一家额度行应量到只有状态句的额度摘要').not.toBeNull();
    expect(secondRow, '第二家额度行应量到只有状态句的额度摘要').not.toBeNull();
    for (const summary of [first!, secondRow!]) {
      expect(Number.isFinite(summary.threeLines)).toBe(true);
      expect(summary.threeLines).toBeGreaterThan(0);
      // 摘要实际高度与它的最小高度都不低于三行槽位——少了 min-height 时
      // 一行状态句只会占一行高，这里就会红。
      expect(summary.height).toBeGreaterThanOrEqual(summary.threeLines - 1);
      expect(summary.minHeight).toBeGreaterThanOrEqual(summary.threeLines - 1);
    }
    // 两家同为一行状态句，摘要高度一致（行高不随内容行数参差）。
    expect(Math.abs(first!.height - secondRow!.height)).toBeLessThanOrEqual(1);
  } finally {
    await dropPair(account);
    await dropPlatform(second).catch(() => {});
  }
});
