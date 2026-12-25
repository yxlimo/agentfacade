// tests/panel-usage-top.e2e.ts — 用量页「按主会话 / 按子代理 / 按会话」三块卡片只摆前 10。
//
// 实现：`web/src/features/usage/index.tsx` 的 BreakdownCard（截断由调用方做，
// 「按会话」直接 slice，「按主会话」「按子代理」走 `top-buckets.ts` 的
// topBuckets），说明文案「共 N 条，显示前 10」只在超过 10 条时摆出来。
//
// 数据是铺进去的（tests/seed-usage.ts）：事件走 `lib/store/usage.ts` 的
// `recordUsage` 落库，面板照常从 GetUsageSummary 聚出来。每个用例用自己
// 的 upstreamId 记账，再用地址参数 `/admin/usage?upstream=<id>` 把页面筛
// 到这一份上 —— 签到跑腿那种会记账的用例留下的用量混不进来。
//
// 播种时每个事件的令牌数都不一样（序号越大越少），分桶按令牌从大到小排
// （`lib/admin/usage.ts` 的 byTokens），所以「截的是排序后的前 10」才有
// 确定的答案可以断言。展开/翻页不在这一份的范围里。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { consoleErrors, adminRpc, dropPlatform, dropQuietly, login, runSeed, seedPlatform, waitUntil, watchConsole } from './panel.ts';
import { dropChatModelQuietly, seedChatModel, startFakeChatModel } from './panel-chat.ts';
import { gatewayRequest } from './panel-web-tools.ts';
import type { Screen } from 'e2e';

/** 一张 BreakdownCard 摆出来的东西：说明文案 + 每行的桶 key 与右侧统计。 */
interface CardView {
  description: string;
  rows: { key: string; stat: string }[];
}

/** evaluate 的返回值要能当 JSON 搬回来，卡片视图按行数组走，正好够用。 */
type CardRows = { title: string | null; description: string; rows: { key: string; stat: string }[] }[];

async function readCard(browser: Browser, title: string): Promise<CardView> {
  const view = await browser.evaluate<CardRows>(
    `(function(){
  const cards = document.querySelectorAll('[data-slot="card"]');
  const out = [];
  for (const card of cards) {
    const t = card.querySelector('[data-slot="card-title"]');
    if (!t) continue;
    const rows = Array.from(
      card.querySelectorAll('[data-slot="card-content"] > div.flex.items-center'),
    ).map(function (r) {
      return {
        key: r.children[0] ? r.children[0].textContent : '',
        stat: r.children[1] ? r.children[1].textContent : '',
      };
    });
    out.push({
      title: t.textContent,
      description: card.querySelector('[data-slot="card-description"]')
        ? card.querySelector('[data-slot="card-description"]').textContent
        : '',
      rows: rows,
    });
  }
  return out;
})()`,
  );
  const card = view.find((item) => item.title === title);
  if (!card) throw new Error(`页面上没有找到「${title}」这张卡片`);
  return card;
}

/** 每个用例自己的记账口径：播种与筛选用同一个 id。 */
const UPSTREAM_12 = 'e2e-usage-top-12';
const UPSTREAM_3 = 'e2e-usage-top-3';
const UPSTREAM_10 = 'e2e-usage-top-10';
const UPSTREAM_4 = 'e2e-usage-top-4';

/** 铺一份用量事件（形状见 tests/seed-usage.ts）。 */
function seedUsage(preset: string, upstreamId: string): void {
  runSeed('seed-usage', [preset, upstreamId]);
}

/** 进面板再跳到这一份用量的深链接（每个 attempt 都是新浏览器）。 */
async function openUsage(browser: Browser, screen: Screen, upstreamId: string): Promise<void> {
  await watchConsole(browser);
  await login(screen);
  await browser.goto(`/admin/usage?upstream=${upstreamId}`);
  // 分桶在 GetUsageSummary 回来之后才渲染；等卡片标题出现再去读，否则读到的
  // 是加载态（只有「正在加载用量…」，没有卡片）。
  await expect(screen.getByText('按会话')).toBeVisible();
}

/** 12 个序号从小到大（1 → 12）的两位数；播种时序号越大令牌越少，正好是分桶的顺序。 */
function countUp(): number[] {
  return Array.from({ length: 12 }, (_, i) => i + 1);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

test('按会话超过 10 条：正好摆 10 行，说明写「共 12 条，显示前 10」，截的是排序后的前 10', async ({
  app,
  screen,
  browser,
}) => {
  seedUsage('sessions-12', UPSTREAM_12);
  await app.open();
  await openUsage(browser, screen, UPSTREAM_12);

  const card = await readCard(browser, '按会话');
  expect(card.rows.length).toBe(10);
  expect(card.description).toBe('共 12 条，显示前 10');
  // 排序后的前 10：令牌多的排前面（播种时 1 号最多、12 号最少），
  // 落下的正好是最少的 11 号与 12 号。
  expect(card.rows.map((r) => r.key)).toEqual(
    countUp().slice(0, 10).map((n) => `e2e-top e2etop-s${pad2(n)}`),
  );
  // 每行左侧是桶 key、右侧是「N 次 · 入 X / 出 Y」的统计，两边都有内容。
  for (const row of card.rows) {
    expect(row.key).not.toBe('');
    expect(row.stat).toMatch(/1 次 · 入 .+ \/ 出 .+/);
  }
  expect(await consoleErrors(browser)).toEqual([]);
});

test('按会话不足 10 条：3 条全摆，没有那句说明', async ({ app, screen, browser }) => {
  seedUsage('sessions-3', UPSTREAM_3);
  await app.open();
  await openUsage(browser, screen, UPSTREAM_3);

  const card = await readCard(browser, '按会话');
  expect(card.rows.map((r) => r.key)).toEqual([
    'ses_e2etop3-s01',
    'ses_e2etop3-s02',
    'ses_e2etop3-s03',
  ]);
  expect(card.description).toBe('');
  expect(await consoleErrors(browser)).toEqual([]);
});

test('按会话正好 10 条：10 条全摆，没有那句说明（截断的边界）', async ({ app, screen, browser }) => {
  seedUsage('sessions-10', UPSTREAM_10);
  await app.open();
  await openUsage(browser, screen, UPSTREAM_10);

  const card = await readCard(browser, '按会话');
  expect(card.rows.length).toBe(10);
  expect(card.rows.map((r) => r.key)).toEqual(
    Array.from({ length: 10 }, (_, i) => `e2e-top e2etop10-s${pad2(i + 1)}`),
  );
  expect(card.description).toBe('');
  expect(await consoleErrors(browser)).toEqual([]);
});

test('同一次播种里三块卡片的截断一致：12 个子代理，按会话 / 按主会话 / 按子代理都只摆前 10', async ({
  app,
  screen,
  browser,
}) => {
  seedUsage('subagents-12', UPSTREAM_4);
  await app.open();
  await openUsage(browser, screen, UPSTREAM_4);

  // 按会话：12 桶。每桶取事件记下的 session_name（缺名回退完整会话 id）。
  // 这里子代理带的是「wNN · e2e4-sNN」。

  const sessions = await readCard(browser, '按会话');
  expect(sessions.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `w${pad2(n)} · e2e4-s${pad2(n)}`).slice(0, 10),
  );
  expect(sessions.description).toBe('共 12 条，显示前 10');

  // 按主会话：每个子代理各有自己的父会话，12 桶；父会话自己没发过请求、
  // 也没记下名字，所以按缺名回退显示完整父会话 id。
  const parents = await readCard(browser, '按主会话');
  expect(parents.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `ses_e2e4-p${pad2(n)}`).slice(0, 10),
  );
  expect(parents.description).toBe('共 12 条，显示前 10');

  // 按子代理：按子代理自己的 session_name 展示。
  const subagents = await readCard(browser, '按子代理');
  expect(subagents.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `w${pad2(n)} · e2e4-s${pad2(n)}`).slice(0, 10),
  );
  expect(subagents.description).toBe('共 12 条，显示前 10');

  expect(await consoleErrors(browser)).toEqual([]);
});

// ── 会话名：agentfacade-session-name 进 session_name 并作为用量页会话标签 ────────
//
// 契约：真实网关入口的模型请求带 `agentfacade-session-name` 时，用量事件把
// 它记为 session_name；GetUsageSummary 的 bySession / byParentSession / bySubagent
// 用这个名字作标签（缺名回退完整 session id）；byAgentName 恒空，且用量页
// 不再画「按 Harness 名」卡片与明细「Harness 名」列。
// 这里全程走真实入口（/v1/chat/completions → 已发布模型 → 测试进程内假上游），
// 不用 seed-usage 直写库——直写库测不到请求头解析那一跳。

const HARNESS_MODEL_ID = 'e2e-usage-harness-model';
const HARNESS_PLATFORM_ID = 'e2e-usage-harness-platform';
const HARNESS_SESSION_A = 'e2e-usage-harness-session-a';
const HARNESS_SESSION_B = 'e2e-usage-harness-session-b';
const HARNESS_X_NAME = 'e2e-harness-x-agent';

interface UsageEventWire {
  sessionId?: string;
  sessionName?: string;
  agentName?: string;
  agentModel?: string;
  model?: string;
}

async function listUsageEventsBySession(sessionId: string): Promise<UsageEventWire | undefined> {
  const byPlatform = await adminRpc<{ events?: UsageEventWire[] }>('ListUsageEvents', {
    limit: 50,
    upstreamId: HARNESS_PLATFORM_ID,
  });
  const found =
    (byPlatform.events ?? []).find((event) => event.sessionId === sessionId) ??
    (
      await adminRpc<{ events?: UsageEventWire[] }>('ListUsageEvents', { limit: 50 })
    ).events?.find((event) => event.sessionId === sessionId);
  return found;
}

async function sessionBucketKeys(): Promise<string[]> {
  const payload = await adminRpc<{ bySession?: Array<{ key?: string }>; byAgentName?: Array<{ key?: string }> }>(
    'GetUsageSummary',
    { upstreamId: HARNESS_PLATFORM_ID },
  );
  let keys = (payload.bySession ?? []).map((bucket) => String(bucket.key ?? ''));
  if (!keys.includes('coder-main') && !keys.includes('coder-main-x-session')) {
    // upstream 维度对不上时不拿空桶冒充通过：退到全量聚合再找这两个专属名。
    const all = await adminRpc<{ bySession?: Array<{ key?: string }> }>(
      'GetUsageSummary',
      {},
    );
    keys = (all.bySession ?? []).map((bucket) => String(bucket.key ?? ''));
  }
  return keys;
}

test('用量会话名：agentfacade-session-name 进 session_name 并成为按会话标签，Harness 卡片与列已移除', async ({
  app,
  screen,
  browser,
}) => {
  const model = await startFakeChatModel(() => ({
    kind: 'text',
    text: 'E2E Harness 回答',
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  }));
  try {
    await seedChatModel({
      modelId: HARNESS_MODEL_ID,
      platformId: HARNESS_PLATFORM_ID,
      upstreamBase: model.base,
    });

    // 第一条：只有 agentfacade-session-name: coder-main。
    const first = await gatewayRequest({
      path: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'agentfacade-session-id': HARNESS_SESSION_A,
        'agentfacade-session-name': 'coder-main',
      },
      body: JSON.stringify({
        model: HARNESS_MODEL_ID,
        messages: [{ role: 'user', content: 'Harness 名回退查询E2E' }],
      }),
    });
    expect(first.status, `第一条模型请求应成功：${first.body.slice(0, 300)}`).toBe(200);
    expect(first.body).toContain('E2E Harness 回答');

    // 第二条：x-agent-name 与 session-name 同带，两者各记各的字段。
    const second = await gatewayRequest({
      path: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'agentfacade-session-id': HARNESS_SESSION_B,
        'agentfacade-session-name': 'coder-main-x-session',
        'x-agent-name': HARNESS_X_NAME,
      },
      body: JSON.stringify({
        model: HARNESS_MODEL_ID,
        messages: [{ role: 'user', content: 'Harness 名优先查询E2E' }],
      }),
    });
    expect(second.status, `第二条模型请求应成功：${second.body.slice(0, 300)}`).toBe(200);

    // 两条都真的到了假模型上游（且第二条带的是显式 harness 头，不靠明细行倒推）。
    expect(model.hits.length).toBeGreaterThanOrEqual(2);
    expect(model.hits[1]?.headers['x-agent-name']).toBe(HARNESS_X_NAME);

    // 明细：x-agent-name 仍记在 agent_name（session_name 只在 GetUsageSummary 里投影为标签）。
    await waitUntil(async () => (await listUsageEventsBySession(HARNESS_SESSION_A)) !== undefined);
    await waitUntil(async () => (await listUsageEventsBySession(HARNESS_SESSION_B)) !== undefined);
    const eventA = (await listUsageEventsBySession(HARNESS_SESSION_A))!;
    const eventB = (await listUsageEventsBySession(HARNESS_SESSION_B))!;
    expect(eventA.agentName, '无 x-agent-name 时 agent_name 回退为 session-name').toBe('coder-main');
    expect(eventB.agentName, 'x-agent-name 仍记在 agent_name').toBe(HARNESS_X_NAME);

    // 聚合：bySession 用 session_name 作标签；byAgentName 恒空。
    await waitUntil(async () => (await sessionBucketKeys()).includes('coder-main'));
    const keys = await sessionBucketKeys();
    expect(keys, 'bySession 应有 coder-main 桶').toContain('coder-main');
    expect(keys, 'bySession 应有 coder-main-x-session 桶').toContain('coder-main-x-session');
    const summary = await adminRpc<{ byAgentName?: unknown[] }>('GetUsageSummary', {
      upstreamId: HARNESS_PLATFORM_ID,
    });
    expect(summary.byAgentName ?? []).toEqual([]);

    // 页面：按会话卡片使用 session_name；按 Harness 名卡片与明细 Harness 名列都不存在。
    await app.open();
    await watchConsole(browser);
    await login(screen);
    await browser.goto(`/admin/usage?upstream=${HARNESS_PLATFORM_ID}`);
    await expect(screen.getByText('按会话')).toBeVisible();
    const sessions = await readCard(browser, '按会话');
    expect(sessions.rows.map((row) => row.key)).toEqual(expect.arrayContaining(['coder-main', 'coder-main-x-session']));
    expect(await screen.getByText('按 Harness 名', { exact: true }).count()).toBe(0);
    expect(await screen.getByRole('columnheader', { name: 'Harness 名' }).count()).toBe(0);
    expect(await consoleErrors(browser)).toEqual([]);
  } finally {
    await dropChatModelQuietly(HARNESS_MODEL_ID).catch(() => {});
    await dropQuietly(HARNESS_PLATFORM_ID);
    await model.close();
  }
});

// ── 按主路由：agent_model 分桶、display_name 标签、空值归未知 ──────────────────
//
// 契约：GetUsageSummary 的 by_primary_route 按客户端请求的主路由 alias
// （agent_model）聚合，标签优先已发布模型的 display_name；同一 alias 下的
// 不同上游模型并成一桶（与按模型卡按解析后上游模型分开正相反）；没有
// display_name 的 alias 用 alias 本身；空 agent_model 归「未知」。
const PRIMARY_PLATFORM = 'e2e-primaryroute-platform';
const PRIMARY_ALPHA = 'e2e-route-alpha';
const PRIMARY_BETA = 'e2e-route-beta';

test('按主路由卡片：display_name 作标签、同 alias 跨上游模型合并、空 agent_model 归未知、无发布模型回退 alias', async ({
  app,
  screen,
  browser,
}) => {
  await dropPlatform(PRIMARY_PLATFORM).catch(() => {});
  await adminRpc('DeletePublishedModel', { id: PRIMARY_ALPHA }).catch(() => {});
  await adminRpc('DeletePublishedModel', { id: PRIMARY_BETA }).catch(() => {});
  try {
    await seedPlatform({
      id: PRIMARY_PLATFORM,
      label: 'E2E 主路由用量站',
      kind: 'openai',
      baseUrl: 'https://e2e-primaryroute.example.com/v1',
    });
    // 两个已发布主路由各带自己的 display_name（与 alias 不同，断言标签来自 display_name）。
    for (const [modelId, displayName] of [
      [PRIMARY_ALPHA, 'E2E 主路由甲'],
      [PRIMARY_BETA, 'E2E 主路由乙'],
    ] as const) {
      await adminRpc('SavePublishedModel', {
        model: {
          id: modelId,
          displayName,
          enabled: true,
          published: true,
          strategy: 'single',
          targets: [
            { groupName: PRIMARY_PLATFORM, upstreamModel: 'e2e-upstream-a', weight: 1, enabled: true },
          ],
        },
      });
    }

    seedUsage('primary-routes', PRIMARY_PLATFORM);
    await app.open();
    await openUsage(browser, screen, PRIMARY_PLATFORM);

    const primary = await readCard(browser, '按主路由');
    // 排序按令牌总量：甲（两条 alpha 事件合并 5150）> plain alias 本身（1010，
    // 没有已发布模型，标签回退 alias）> 乙（440）> 未知（空 agent_model，110）。
    expect(primary.rows.map((r) => r.key)).toEqual([
      'E2E 主路由甲',
      'e2e-route-plain',
      'E2E 主路由乙',
      '未知',
    ]);
    // 甲这一桶合并了 upstream-a 与 upstream-b 两条事件：2 次，入 5K（3000+2000）/ 出 150。
    expect(primary.rows[0]?.stat).toMatch(/^2 次 · 入 .+ \/ 出 .+/);
    expect(primary.rows[2]?.stat).toMatch(/^1 次 · 入 .+ \/ 出 .+/);
    expect(primary.rows[3]?.stat).toMatch(/^1 次 · 入 .+ \/ 出 .+/);

    // 对照面：按模型卡仍按上游模型分开，alpha 的两个上游模型是两行、不是一行。
    const byModel = await readCard(browser, '按模型');
    expect(byModel.rows.map((r) => r.key)).toContain(`${PRIMARY_PLATFORM}/e2e-upstream-a`);
    expect(byModel.rows.map((r) => r.key)).toContain(`${PRIMARY_PLATFORM}/e2e-upstream-b`);
    expect(byModel.rows.map((r) => r.key)).not.toContain('E2E 主路由甲');

    expect(await consoleErrors(browser)).toEqual([]);
  } finally {
    await adminRpc('DeletePublishedModel', { id: PRIMARY_ALPHA }).catch(() => {});
    await adminRpc('DeletePublishedModel', { id: PRIMARY_BETA }).catch(() => {});
    await dropPlatform(PRIMARY_PLATFORM).catch(() => {});
  }
});
