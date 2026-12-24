// tests/panel-checkin.e2e.ts — 签到详情的端到端：签到入口在「插件列表」页的插件行
// 展开区（没有独立签到页）。带 BENEFITS 能力的插件行可展开，展开区是该插件名下
// 平台的签到详情：摘要三态（今日已签到 / 今日尚未签到 / 今日签到状态未知）、默认
// 收起点开看明细、立即签到与本次结果；总览已改为数量统计，不再有「每日签到」卡。
//
// 数据从哪来：行集合是平台清单（ListUpstreams），签到结论是真问回来的 ——
// 网关的 GetBenefitStatus 读签到跑腿器上次的结果，RunBenefitNow 真的跑一遍。
// 对面是 tests/panel-upstream.ts 里那个假上游：WorkBuddy 的会话由
// tests/seed-session.ts 铺（令牌是编造的），workbuddyCheckinControl 开了之后
// 它才认签到状态那一条路径，其余路径照旧 404 —— 报告的每一行都是假上游
// 的答复推出来的固定文本，一个真上游都不碰。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  dropPlatform,
  login,
  platformExists,
  runSeed,
  setPluginState,
} from './panel.ts';
import { startPanelUpstream, workbuddyCheckinControl } from './panel-upstream.ts';

const WORKBUDDY_PLUGIN_LABEL = 'WorkBuddy（中国区）';

/** 插件列表页上 WorkBuddy 插件行。 */
function pluginRow(screen: Screen): Locator {
  return screen.getByRole('listitem', {
    name: `插件 ${WORKBUDDY_PLUGIN_LABEL}`,
    exact: true,
  });
}

/** 展开插件行后的签到详情区（`role=region`，收起时不挂载）。 */
function pluginRegion(screen: Screen): Locator {
  return screen.getByRole('region', {
    name: `插件 ${WORKBUDDY_PLUGIN_LABEL}`,
    exact: true,
  });
}

/** 签到详情里平台的那一行（行容器 aria-label 恒为 `<平台id> 签到行`）。 */
function rowOf(screen: Screen, id: string): Locator {
  return screen.getByLabel(`${id} 签到行`, { exact: true });
}

/** 平台行上的开合按钮（`aria-label="<平台id> 签到"`，带 aria-expanded）。 */
function rowButton(screen: Screen, id: string): Locator {
  return screen.getByRole('button', { name: `${id} 签到`, exact: true });
}

/** 平台展开区（`role=region`，收起时不挂载）。 */
function detailOf(screen: Screen, id: string): Locator {
  return screen.getByRole('region', { name: `${id} 签到明细`, exact: true });
}

/** 进插件列表页并展开 WorkBuddy 插件行。 */
async function openWorkBuddyCheckin(
  screen: Screen,
  app: { open(): Promise<void> },
): Promise<Locator> {
  await app.open();
  await login(screen);
  await screen.getByRole('link', { name: '插件列表' }).click();
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
  const expand = screen.getByRole('button', {
    name: `展开 ${WORKBUDDY_PLUGIN_LABEL} 的签到`,
  });
  await expand.click();
  const region = pluginRegion(screen);
  await expect(region).toBeVisible();
  return region;
}

/**
 * 启用 workbuddy-cn 插件并返回「启动前平台行在不在」。
 *
 * 插件平台行由启用插件建出来；收尾只删这一趟新建的那一行，并在最后关掉
 * 插件，避免串进下一条用例。
 */
async function enableWorkBuddy(): Promise<boolean> {
  const existed = await platformExists('workbuddy-cn');
  await setPluginState('workbuddy-cn', 'PLUGIN_STATE_ACTIVE');
  return existed;
}

async function disableWorkBuddy(existed: boolean): Promise<void> {
  await setPluginState('workbuddy-cn', 'PLUGIN_STATE_OFF');
  if (!existed) await dropPlatform('workbuddy-cn').catch(() => {});
}

/**
 * 给 workbuddy-cn 铺一个带会话的账号。
 *
 * 会话是铺进去的（形状与 test/shared/fake-sessions.ts 那份一致），令牌是编造的：
 * 假上游不看它们，签到的每一条请求都落在假上游上。
 */
async function seedWorkBuddyAccount(alias: string): Promise<string> {
  const account = await addAccount('workbuddy-cn', alias);
  // 新装的账号默认是关着的；签到跑腿器只看开着的账号（benefitUpstreams），
  // 不打开它就没有任何一行有结论、总览的签到卡也不出现。
  await adminRpc('SetAccountEnabled', { accountId: account, enabled: true });
  runSeed('seed-session', ['workbuddy-cn', account]);
  return account;
}

/**
 * 跑一遍签到（admin RPC 直接点网关的 RunBenefitNow），返回本次的逐条结果。
 *
 * 假上游开着、签到控制不开：签到状态那条 404，报告是它推出来的固定文本。
 * 逐条结果的形状是 `[<账号id>] <报告>`，账号id 是播种时拿到的那个。
 */
async function runBenefitsOnce(): Promise<string[]> {
  const answer = await adminRpc<{ lines: string[] }>('RunBenefitNow');
  return answer.lines ?? [];
}

test('插件详情只摆有签到结论的平台行，摘要用三态措辞', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  const accounts: string[] = [];
  const existed = await enableWorkBuddy();
  try {
    // 同一平台下的两个账号真跑了一遍：假上游的签到状态路径没开 → 两个账号
    // 都是「未知」；签到是账号的事，行的结论是这一家平台合起来的。
    accounts.push(await seedWorkBuddyAccount('签到了的那家甲'));
    accounts.push(await seedWorkBuddyAccount('签到了的那家乙'));
    await runBenefitsOnce();

    const region = await openWorkBuddyCheckin(screen, app);

    // 行集合恰为有签到结论的平台：这一趟只有 workbuddy-cn 在答复里。
    const list = region.getByLabel('平台签到');
    const labels: string[] = [];
    const count = await list.getByRole('listitem').count();
    for (let index = 0; index < count; index += 1) {
      labels.push(
        String(
          await list
            .getByRole('listitem')
            .nth(index)
            .getAttribute('aria-label')
        )
      );
    }
    expect(labels).toEqual(['workbuddy-cn 签到行']);

    // 摘要三态：两个账号都问过、都问出来「未知」→「今日签到状态未知」，
    // 不是替它说「还没签」，也不是退役的「暂无新活动 / 平台不支持」。
    await expect(rowOf(screen, 'workbuddy-cn')).toContainText('今日签到状态未知');
    const summary = String(await rowOf(screen, 'workbuddy-cn').textContent());
    expect(summary).not.toContain('暂无新活动');
    expect(summary).not.toContain('平台不支持');
    expect(summary).not.toContain('没有签到记录');
  } finally {
    workbuddyCheckinControl.reset();
    for (const account of accounts) {
      await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    }
    await disableWorkBuddy(existed);
  }
});

test('平台行默认收起，点开看账号明细，再收起明细区从 DOM 消失', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  const accounts: string[] = [];
  const existed = await enableWorkBuddy();
  try {
    // 同一平台下两个账号、各自有签到结论：展开后要能看到两条账号明细。
    const aliasA = '要点开看明细的那家甲';
    const aliasB = '要点开看明细的那家乙';
    accounts.push(await seedWorkBuddyAccount(aliasA));
    accounts.push(await seedWorkBuddyAccount(aliasB));
    await runBenefitsOnce();
    // 每个账号一条（`[<账号id>] <报告>`）：两条都要落到明细里。明细区里
    // 逐条记录按账号分开（能看出是哪个账号），报告本身是假上游 404 推出来的
    // 固定文本，两个账号一样 —— 所以拿别名认账号，拿报告文本认内容。
    const report = '查签到状态失败（HTTP 404）';

    const region = await openWorkBuddyCheckin(screen, app);
    const button = rowButton(screen, 'workbuddy-cn');
    const detail = detailOf(screen, 'workbuddy-cn');

    // 收起：aria-expanded 是 false，明细区根本不挂载。
    await expect(region).toContainText('平台签到');
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(detail).toHaveCount(0);
    // 收起态摘要在行上。
    await expect(
      screen.getByLabel('workbuddy-cn 签到摘要', { exact: true })
    ).toBeVisible();

    // 点开：明细区出现，两个账号各自的明细都在。
    await button.click();
    await expect(detail).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(detail).toContainText(aliasA);
    await expect(detail).toContainText(aliasB);
    await expect(detail).toContainText(report);

    // 再收起：明细区从 DOM 消失（不是 hidden），aria-expanded 回到 false。
    await button.click();
    await expect(detail).toHaveCount(0);
    await expect(button).toHaveAttribute('aria-expanded', 'false');
  } finally {
    workbuddyCheckinControl.reset();
    for (const account of accounts) {
      await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    }
    await disableWorkBuddy(existed);
  }
});

test('摘要三态之「今日已签到」：假上游答今天签过，行摘要跟着说已签', async ({
  app,
  screen,
}) => {
  const upstream = await startPanelUpstream();
  let account = '';
  const existed = await enableWorkBuddy();
  try {
    account = await seedWorkBuddyAccount('真签到了的那家');
    // 假上游的签到状态路径打开：今天已签、连签 3 天 → checkin_state 是 SIGNED。
    workbuddyCheckinControl.enabled = true;
    await runBenefitsOnce();

    await openWorkBuddyCheckin(screen, app);

    await expect(rowOf(screen, 'workbuddy-cn')).toContainText('今日已签到');
    // 不是拿「未知」或「未签」冒充的：这一行确实说已签。
    const summary = String(await rowOf(screen, 'workbuddy-cn').textContent());
    expect(summary).not.toContain('未知');
    expect(summary).not.toContain('尚未签到');
    // 这一趟真的走过网关：签到状态问的是假上游。
    const paths = upstream.hits.map((hit) => hit.path);
    expect(paths).toContain('/v2/billing/meter/checkin-activity-status');
  } finally {
    workbuddyCheckinControl.reset();
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await disableWorkBuddy(existed);
  }
});

test('总览统计：已启用平台数、MCP 数、搜索源数量与服务端一致，且总览不再摆每日签到卡与平台签到面板', async ({
  app,
  screen,
  browser,
}) => {
  await startPanelUpstream();
  let account = '';
  const existed = await enableWorkBuddy();
  try {
    // 即使真跑出一条签到结论，总览里也不该再出现签到卡或签到平台面板。
    account = await seedWorkBuddyAccount('总览统计的那家');
    await runBenefitsOnce();

    const upstreams = await adminRpc<{ upstreams?: Array<{ enabled?: boolean }> }>(
      'ListUpstreams'
    );
    const enabledPlatforms = (upstreams.upstreams ?? []).filter(
      (item) => item.enabled === true
    ).length;
    const mcp = await adminRpc<{ servers?: unknown[] }>('ListMcpServers');
    const mcpCount = mcp.servers?.length ?? 0;
    const providers = await adminRpc<{ providers?: unknown[] }>(
      'ListWebToolProviders'
    );
    const providerCount = providers.providers?.length ?? 0;

    await app.open();
    await login(screen);
    await expect(screen.getByRole('heading', { name: '总览' })).toBeVisible();

    const stats = await browser.evaluate<Record<string, string>>(`(() => {
      const card = [...document.querySelectorAll('[data-slot="card"]')].find((c) =>
        (c.querySelector('[data-slot="card-title"]')?.textContent ?? '').includes('数量'));
      const out = {};
      for (const cell of card ? card.querySelectorAll('[data-slot="card-content"] > div') : []) {
        const ps = cell.querySelectorAll('p');
        if (ps.length >= 2) out[ps[0].textContent.trim()] = ps[1].textContent.trim();
      }
      return out;
    })()`);
    expect(stats).toEqual({
      '已启用平台': String(enabledPlatforms),
      'MCP': String(mcpCount),
      '搜索源': String(providerCount),
    });
    const text = await browser.evaluate<string>('document.body.innerText');
    expect(text).not.toContain('每日签到');
    expect(text).not.toContain('平台签到');
    await expect(screen.getByRole('link', { name: '签到', exact: true })).toHaveCount(0);
    expect(await browser.evaluate<string>('location.pathname')).not.toContain('/checkin');
  } finally {
    workbuddyCheckinControl.reset();
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await disableWorkBuddy(existed);
  }
});

test('立即签到：按钮停在「签到中…」，结束摆出本次的逐条结果', async ({
  app,
  screen,
}) => {
  const upstream = await startPanelUpstream();
  let account = '';
  const existed = await enableWorkBuddy();
  try {
    account = await seedWorkBuddyAccount('立即签到的那家');
    // 假上游拖着才答签到状态：按钮能稳定停在「签到中…」。
    workbuddyCheckinControl.enabled = true;
    workbuddyCheckinControl.delayMs = 1500;

    const region = await openWorkBuddyCheckin(screen, app);

    await region.getByRole('button', { name: '立即签到' }).click();
    await expect(
      region.getByRole('button', { name: '签到中…' })
    ).toBeDisabled();

    // 结束后「本次签到」摆出假上游推出来的逐条结果（固定文本）。
    const result = region.getByLabel('本次签到', { exact: true });
    await expect(result).toBeVisible({ timeout: 15000 });
    await expect(result).toContainText('今日已签到（连签 3 天）');
    // 按钮回到可点的那一档。
    await expect(
      region.getByRole('button', { name: '立即签到' })
    ).toBeEnabled();

    // 这一趟真的走过网关打到了假上游：请求是发出去的，不是面板自己编的。
    const paths = upstream.hits.map((hit) => hit.path);
    expect(paths).toContain('/v2/billing/meter/checkin-activity-status');
  } finally {
    workbuddyCheckinControl.reset();
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await disableWorkBuddy(existed);
  }
});
