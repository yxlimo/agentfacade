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
import { adminAuthorization, dropChatModelQuietly, seedChatModel, startFakeChatModel } from './panel-chat.ts';
import {
  WRONG_GATEWAY_KEY,
  ensureGatewayKey,
  restoreRequireApiKey,
  setRequireApiKey,
  snapshotRequireApiKey,
} from './panel-public-endpoints.ts';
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
    '未命名会话 ses_e2***p3-s01',
    '未命名会话 ses_e2***p3-s02',
    '未命名会话 ses_e2***p3-s03',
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

  // 按会话：12 桶。每桶取事件记下的 session_name（这里子代理带的是「wNN · e2e4-sNN」）。
  const sessions = await readCard(browser, '按会话');
  expect(sessions.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `w${pad2(n)} · e2e4-s${pad2(n)}`).slice(0, 10),
  );
  expect(sessions.description).toBe('共 12 条，显示前 10');

  // 按主会话：每个子代理各有自己的父会话，12 桶；父会话自己没发过请求、
  // 也没记下名字，所以按缺名显示「未命名会话 + 父会话 id」（短 id 原样保留）。
  const parents = await readCard(browser, '按主会话');
  expect(parents.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `未命名会话 ses_e2e4-p${pad2(n)}`).slice(0, 10),
  );
  expect(parents.description).toBe('共 12 条，显示前 10');

  // 按子代理：标签是子代理 role（事件 agent_name，如 seed 的 wNN），
  // 不再是子代理自己的 session_name（那是「按会话」卡片的事）。
  const subagents = await readCard(browser, '按子代理');
  expect(subagents.rows.map((r) => r.key)).toEqual(
    countUp().map((n) => `w${pad2(n)}`).slice(0, 10),
  );
  expect(subagents.description).toBe('共 12 条，显示前 10');

  expect(await consoleErrors(browser)).toEqual([]);
});

// ── 会话名：agentfacade-session-name 进 session_name 并作为用量页会话标签 ────────
//
// 契约：真实网关入口的模型请求带 `agentfacade-session-name` 时，用量事件把
// 它记为 session_name（优先于 x-agent-name / opencode 头的回退）；子代理 role
// 只认 agentfacade-subagent-role / x-agent-name，会话名不再冒充 role。
// GetUsageSummary 的 bySession / byParentSession 用解析后的会话名作标签
// （缺名回退成「未命名会话 + 头尾省略的 id」），bySubagent 用 role；byAgentName 恒空，且用量页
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
  parentSessionId?: string;
  parentSessionName?: string;
  agentName?: string;
  agentModel?: string;
  model?: string;
}

async function listUsageEventsBySession(
  sessionId: string,
  upstreamId: string = HARNESS_PLATFORM_ID,
): Promise<UsageEventWire | undefined> {
  const byPlatform = await adminRpc<{ events?: UsageEventWire[] }>('ListUsageEvents', {
    limit: 50,
    upstreamId,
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

    // 明细（读时解析后的投影）：session_name 优先 agentfacade-session-name；
    // agent_name（子代理 role）只认 agentfacade-subagent-role / x-agent-name，
    // 会话名不再冒充 role。
    await waitUntil(async () => (await listUsageEventsBySession(HARNESS_SESSION_A)) !== undefined);
    await waitUntil(async () => (await listUsageEventsBySession(HARNESS_SESSION_B)) !== undefined);
    const eventA = (await listUsageEventsBySession(HARNESS_SESSION_A))!;
    const eventB = (await listUsageEventsBySession(HARNESS_SESSION_B))!;
    expect(eventA.sessionName, 'session_name 应为 agentfacade-session-name 头的值').toBe('coder-main');
    expect(eventA.agentName ?? '', '无 subagent-role / x-agent-name 时 agent_name 为空，会话名不冒充 role').toBe('');
    expect(eventB.sessionName, 'session_name 优先于 x-agent-name').toBe('coder-main-x-session');
    expect(eventB.agentName, 'x-agent-name 仍记在 agent_name（role 回退）').toBe(HARNESS_X_NAME);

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

// ── 会话名头优先级：percent-encoded 解码、回退链、subagent role 独立 ─────────────
//
// 契约（go/internal/httpapi/usage.go usageMetaOf）：session_name 优先
// agentfacade-session-name（percent-encoded UTF-8，先解码再清理），回退
// x-agent-name、再回退 x-opencode-session-name；agent_name（role）优先
// agentfacade-subagent-role、回退 x-agent-name，session-name 头永不冒充 role。
// 主会话卡片 / 按会话卡片显示解析后的会话名，按子代理卡片显示 role；明细表
// 「会话」列显示自身会话名、「上级会话」列显示父会话名（完整 id 只在 title 里）。
const HDR_MODEL_ID = 'e2e-sessionname-hdr-model';
const HDR_PLATFORM_ID = 'e2e-sessionname-hdr-platform';
const HDR_PARENT_ID = 'e2e-sessionname-hdr-parent';
const HDR_CHILD_ID = 'e2e-sessionname-hdr-child';
const HDR_FBX_ID = 'e2e-sessionname-hdr-fbx';
const HDR_FBO_ID = 'e2e-sessionname-hdr-fbo';
const HDR_PARENT_NAME = '主会话 甲,测试!';
const HDR_CHILD_NAME = '子任务 名,丙?';
const HDR_ROLE = 'e2e-sessionname-reviewer';
const HDR_X_BLOCKER = 'e2e-sessionname-xblocker';
const HDR_FBX_NAME = 'e2e-fallback-x-name';
const HDR_FBO_NAME = 'e2e-fallback-opencode-name';

/** GetUsageSummary 三个会话维度的桶 key（服务端标签，不是页面渲染）。 */
async function summaryBucketKeys(platformId: string): Promise<{
  bySession: string[];
  byParentSession: string[];
  bySubagent: string[];
}> {
  const payload = await adminRpc<{
    bySession?: Array<{ key?: string }>;
    byParentSession?: Array<{ key?: string }>;
    bySubagent?: Array<{ key?: string }>;
  }>('GetUsageSummary', { upstreamId: platformId });
  const keys = (buckets?: Array<{ key?: string }>) =>
    (buckets ?? []).map((bucket) => String(bucket.key ?? ''));
  return {
    bySession: keys(payload.bySession),
    byParentSession: keys(payload.byParentSession),
    bySubagent: keys(payload.bySubagent),
  };
}

/** 用量明细表里「会话」列文本等于 sessionText 的那一行：全部单元格文本 + 两列的 title 属性。 */
async function readUsageDetailRow(
  browser: Browser,
  sessionText: string,
): Promise<{ cells: string[]; sessionTitle: string | null; parentTitle: string | null } | null> {
  return browser.evaluate(
    `(function(){
      const target = ${JSON.stringify(sessionText)};
      const rows = document.querySelectorAll('table tbody tr');
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('td'));
        const texts = cells.map(function (c) { return (c.textContent || '').trim(); });
        if (texts[4] !== target) continue;
        const sSpan = cells[4] ? cells[4].querySelector('span') : null;
        const pSpan = cells[5] ? cells[5].querySelector('span') : null;
        return {
          cells: texts,
          sessionTitle: sSpan ? sSpan.getAttribute('title') : null,
          parentTitle: pSpan ? pSpan.getAttribute('title') : null,
        };
      }
      return null;
    })()`,
  );
}

test('会话名头：percent-encoded 中文名解码后成为会话标签，x-agent-name/opencode 回退，子代理 role 不用会话名', async ({
  app,
  screen,
  browser,
}) => {
  const model = await startFakeChatModel(() => ({
    kind: 'text',
    text: 'E2E 会话名头回答',
    usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
  }));
  try {
    await seedChatModel({ modelId: HDR_MODEL_ID, platformId: HDR_PLATFORM_ID, upstreamBase: model.base });
    const send = (headers: Record<string, string>, content: string) =>
      gatewayRequest({
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          model: HDR_MODEL_ID,
          messages: [{ role: 'user', content }],
        }),
      });

    // 1) 主会话：只有 percent-encoded 的 agentfacade-session-name。
    const parentReply = await send(
      {
        'agentfacade-session-id': HDR_PARENT_ID,
        'agentfacade-session-name': encodeURIComponent(HDR_PARENT_NAME),
      },
      '主会话头E2E',
    );
    expect(parentReply.status, `主会话请求应成功：${parentReply.body.slice(0, 300)}`).toBe(200);

    // 2) 子代理：session-name 与 subagent-role 都带（还混一个 x-agent-name 做干扰项）。
    const childReply = await send(
      {
        'agentfacade-session-id': HDR_CHILD_ID,
        'agentfacade-parent-session-id': HDR_PARENT_ID,
        'agentfacade-session-name': encodeURIComponent(HDR_CHILD_NAME),
        'agentfacade-subagent-role': HDR_ROLE,
        'x-agent-name': HDR_X_BLOCKER,
      },
      '子代理头E2E',
    );
    expect(childReply.status, `子代理请求应成功：${childReply.body.slice(0, 300)}`).toBe(200);

    // 3) 回退一：没有 session-name，只有 x-agent-name。
    const fbxReply = await send(
      { 'agentfacade-session-id': HDR_FBX_ID, 'x-agent-name': HDR_FBX_NAME },
      'x-agent-name 回退E2E',
    );
    expect(fbxReply.status, `x-agent-name 回退请求应成功：${fbxReply.body.slice(0, 300)}`).toBe(200);

    // 4) 回退二：没有 session-name 与 x-agent-name，只有 opencode 头。
    const fboReply = await send(
      { 'agentfacade-session-id': HDR_FBO_ID, 'x-opencode-session-name': HDR_FBO_NAME },
      'opencode 回退E2E',
    );
    expect(fboReply.status, `opencode 回退请求应成功：${fboReply.body.slice(0, 300)}`).toBe(200);

    // 四条都真的到了假上游（子代理那条带显式 x-agent-name 头，不靠明细倒推）。
    // agentfacade-* 头由网关消费、不转发，所以不在上游头上断言编码后的原值；
    // 解码由下面事件里的 sessionName/agentName 断言钉住。
    expect(model.hits.length).toBeGreaterThanOrEqual(4);
    expect(model.hits[1]?.headers['x-agent-name']).toBe(HDR_X_BLOCKER);

    // 明细投影（ListUsageEvents 读时解析）：名字已解码、role 与会话名各归各的字段。
    for (const sessionId of [HDR_PARENT_ID, HDR_CHILD_ID, HDR_FBX_ID, HDR_FBO_ID]) {
      await waitUntil(async () => (await listUsageEventsBySession(sessionId, HDR_PLATFORM_ID)) !== undefined);
    }
    const parentEvent = (await listUsageEventsBySession(HDR_PARENT_ID, HDR_PLATFORM_ID))!;
    const childEvent = (await listUsageEventsBySession(HDR_CHILD_ID, HDR_PLATFORM_ID))!;
    const fbxEvent = (await listUsageEventsBySession(HDR_FBX_ID, HDR_PLATFORM_ID))!;
    const fboEvent = (await listUsageEventsBySession(HDR_FBO_ID, HDR_PLATFORM_ID))!;
    expect(parentEvent.sessionName, '主会话名应为 percent 解码后的中文名').toBe(HDR_PARENT_NAME);
    expect(parentEvent.agentName ?? '', '主会话的 session-name 不得冒充 role').toBe('');
    expect(childEvent.sessionName, '子代理会话名应优先 session-name 头（解码后）').toBe(HDR_CHILD_NAME);
    expect(childEvent.agentName, '子代理 role 应优先 agentfacade-subagent-role 而不是 x-agent-name').toBe(HDR_ROLE);
    expect(childEvent.parentSessionId).toBe(HDR_PARENT_ID);
    expect(childEvent.parentSessionName, '上级会话名应读时解析为父会话的会话名').toBe(HDR_PARENT_NAME);
    expect(fbxEvent.sessionName, '缺 session-name 时会话名回退 x-agent-name').toBe(HDR_FBX_NAME);
    expect(fbxEvent.agentName, 'role 同样回退 x-agent-name').toBe(HDR_FBX_NAME);
    expect(fboEvent.sessionName, '再缺名时会话名回退 opencode 头').toBe(HDR_FBO_NAME);
    expect(fboEvent.agentName ?? '', 'opencode 会话名头不产生 role').toBe('');

    // 聚合标签：按会话 / 按主会话用会话名，按子代理用 role（不是子代理会话名）。
    await waitUntil(async () =>
      (await summaryBucketKeys(HDR_PLATFORM_ID)).bySession.includes(HDR_PARENT_NAME),
    );
    const buckets = await summaryBucketKeys(HDR_PLATFORM_ID);
    expect(buckets.bySession, 'bySession 应有四个解析后的会话名').toEqual(
      expect.arrayContaining([HDR_PARENT_NAME, HDR_CHILD_NAME, HDR_FBX_NAME, HDR_FBO_NAME]),
    );
    expect(buckets.byParentSession, 'byParentSession 应以主会话名作标签').toContain(HDR_PARENT_NAME);
    expect(buckets.byParentSession, 'byParentSession 不应拿主会话 id 作标签').not.toContain(HDR_PARENT_ID);
    expect(buckets.bySubagent, 'bySubagent 应以 role 作标签').toContain(HDR_ROLE);
    expect(buckets.bySubagent, 'bySubagent 不得拿子代理会话名作标签').not.toContain(HDR_CHILD_NAME);
    expect(buckets.bySubagent, 'bySubagent 不得拿被 role 压过的 x-agent-name 作标签').not.toContain(HDR_X_BLOCKER);

    // 页面卡片：同一批标签在真实渲染里成立（按子代理只有子代理那一桶）。
    await app.open();
    await openUsage(browser, screen, HDR_PLATFORM_ID);
    const sessionsCard = await readCard(browser, '按会话');
    expect(sessionsCard.rows.map((r) => r.key)).toEqual(
      expect.arrayContaining([HDR_PARENT_NAME, HDR_CHILD_NAME, HDR_FBX_NAME, HDR_FBO_NAME]),
    );
    const parentsCard = await readCard(browser, '按主会话');
    expect(parentsCard.rows.map((r) => r.key)).toContain(HDR_PARENT_NAME);
    const subagentsCard = await readCard(browser, '按子代理');
    expect(subagentsCard.rows.map((r) => r.key)).toEqual([HDR_ROLE]);

    // 明细表：子代理行按列序断言（Harness 列=role、会话列=子会话名、上级会话列=父会话名），
    // 完整 id 只留在 title 属性里当次要信息；主会话行的上级列是「主代理」。
    await waitUntil(async () => (await readUsageDetailRow(browser, HDR_CHILD_NAME)) !== null);
    const childRow = (await readUsageDetailRow(browser, HDR_CHILD_NAME))!;
    expect(childRow.cells[3], '子代理行 Harness 列应显示 role').toBe(HDR_ROLE);
    expect(childRow.cells[4], '子代理行会话列应显示自身会话名').toBe(HDR_CHILD_NAME);
    expect(childRow.cells[5], '子代理行上级会话列应显示父会话名').toBe(HDR_PARENT_NAME);
    expect(childRow.sessionTitle, '会话列 title 应保留完整子会话 id').toBe(HDR_CHILD_ID);
    expect(childRow.parentTitle, '上级会话列 title 应保留完整父会话 id').toBe(HDR_PARENT_ID);

    await waitUntil(async () => (await readUsageDetailRow(browser, HDR_PARENT_NAME)) !== null);
    const parentRow = (await readUsageDetailRow(browser, HDR_PARENT_NAME))!;
    expect(parentRow.cells[4], '主会话行会话列应显示主会话名').toBe(HDR_PARENT_NAME);
    expect(parentRow.cells[5], '主会话行上级会话列应显示「主代理」').toBe('主代理');

    expect(await consoleErrors(browser)).toEqual([]);
  } finally {
    await dropChatModelQuietly(HDR_MODEL_ID).catch(() => {});
    await dropQuietly(HDR_PLATFORM_ID);
    await model.close();
  }
});

// ── POST /v1/session-meta：真实接口改名后用量页与缓存保持页读时显示新名 ──────────
//
// 契约（go/internal/httpapi/session_meta.go）：端点在网关 API key 闸门后（无/错
// key 401、管理员凭据不算数），接受批量 {sessions:[...]} 与单条 {sessionId,name}，
// 逐条清理后 upsert 进 session_name 表并同步外部快照 title，回复 {updated:<存入条数>}。
// 读时解析让改名立刻出现在用量页卡片和缓存保持列表，无需重写历史事件（事件里
// 的旧快照由 Go 单测钉住）；缓存保持主标题永不等于 session id，无名时显示「未命名会话」。
const SM_MODEL_ID = 'e2e-sessionmeta-model';
const SM_PLATFORM_ID = 'e2e-sessionmeta-platform';
const SM_NAMED_ID = 'e2e-sessionmeta-named';
const SM_SECOND_ID = 'e2e-sessionmeta-second';
const SM_UNNAMED_ID = 'e2e-sessionmeta-unnamed';
const SM_OLD_NAME = '旧快照名E2E';
const SM_NAME1 = '中文 会话,标题:甲!';
const SM_NAME2 = '改名之后 会话,乙?';
const SM_SECOND_NAME = '批量写入,乙!';

/** 缓存保持列表（管理员凭据的真实 GET）。 */
async function cacheKeepEntries(): Promise<Array<{ sessionId: string; title: string }>> {
  const reply = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'GET',
    headers: { authorization: adminAuthorization() },
  });
  expect(reply.status, `GET /admin/chat/cache-keep 应 200：${reply.body.slice(0, 300)}`).toBe(200);
  const parsed = JSON.parse(reply.body) as { sessions?: Array<{ sessionId: string; title: string }> };
  return parsed.sessions ?? [];
}

test('session-meta：未鉴权 401 不写入，批量/单条改名后用量卡片与缓存保持主标题显示新名，无名会话显示「未命名会话 + 头尾省略 id」', async ({
  app,
  screen,
  browser,
}) => {
  const model = await startFakeChatModel(() => ({
    kind: 'text',
    text: 'E2E session-meta 回答',
    usage: { prompt_tokens: 17, completion_tokens: 6, total_tokens: 23 },
  }));
  const beforeGate = await snapshotRequireApiKey();
  try {
    // seedChatModel 内部会把网关强制成公开模式（REQUIRE_API_KEY=false），
    // 所以先铺模型路，再开 API key 闸门；后面的模型请求都带上这把 key。
    await seedChatModel({ modelId: SM_MODEL_ID, platformId: SM_PLATFORM_ID, upstreamBase: model.base });
    const gatewayKey = await ensureGatewayKey();
    await setRequireApiKey(true);
    // 闸门开关落库后不一定立刻对前门生效：先用一条空名条目探针（闸门开着时
    // 401、关着时 200 且不写入任何名字）轮询到 401，再走下面的未鉴权断言，
    // 免得探针请求本身把「不该写入」的名字写进去污染断言。
    await waitUntil(
      async () => {
        const probe = await gatewayRequest({
          path: '/v1/session-meta',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'e2e-sessionmeta-gate-probe', name: '' }),
        });
        return probe.status === 401;
      },
      { timeoutMs: 30_000 },
    );
    const auth = { authorization: `Bearer ${gatewayKey}` };

    const send = (headers: Record<string, string>, content: string) =>
      gatewayRequest({
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', ...auth, ...headers },
        body: JSON.stringify({
          model: SM_MODEL_ID,
          messages: [{ role: 'user', content }],
        }),
      });

    // 三条真实模型请求造出事件与外部快照：两条带旧名（批量改名对象），一条不带任何名字。
    const namedReply = await send(
      { 'agentfacade-session-id': SM_NAMED_ID, 'agentfacade-session-name': encodeURIComponent(SM_OLD_NAME) },
      '待改名会话E2E',
    );
    expect(namedReply.status, `待改名会话请求应成功：${namedReply.body.slice(0, 300)}`).toBe(200);
    const secondReply = await send(
      { 'agentfacade-session-id': SM_SECOND_ID, 'agentfacade-session-name': encodeURIComponent('第二条旧名E2E') },
      '批量第二条E2E',
    );
    expect(secondReply.status, `第二条会话请求应成功：${secondReply.body.slice(0, 300)}`).toBe(200);
    const unnamedReply = await send({ 'agentfacade-session-id': SM_UNNAMED_ID }, '无名会话E2E');
    expect(unnamedReply.status, `无名会话请求应成功：${unnamedReply.body.slice(0, 300)}`).toBe(200);
    expect(model.hits.length).toBeGreaterThanOrEqual(3);
    await waitUntil(async () => (await listUsageEventsBySession(SM_NAMED_ID, SM_PLATFORM_ID)) !== undefined);
    expect((await listUsageEventsBySession(SM_NAMED_ID, SM_PLATFORM_ID!))?.sessionName).toBe(SM_OLD_NAME);

    // ── 鉴权：无 key 与错 key 都在 handler 之前被拒（401），且什么都不写入 ──
    const noKey = await gatewayRequest({
      path: '/v1/session-meta',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: SM_NAMED_ID, name: '不该写入E2E' }),
    });
    expect(noKey.status, `无 key POST /v1/session-meta 应 401：${noKey.body.slice(0, 300)}`).toBe(401);
    const wrongKey = await gatewayRequest({
      path: '/v1/session-meta',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WRONG_GATEWAY_KEY}` },
      body: JSON.stringify({ sessionId: SM_NAMED_ID, name: '不该写入E2E' }),
    });
    expect(wrongKey.status, `错 key POST /v1/session-meta 应 401：${wrongKey.body.slice(0, 300)}`).toBe(401);
    // 被拒之后读时解析仍是旧快照名——401 的请求体确实没有生效。
    expect(
      (await listUsageEventsBySession(SM_NAMED_ID, SM_PLATFORM_ID))?.sessionName,
      '401 的改名请求不得写入任何会话名',
    ).toBe(SM_OLD_NAME);

    // ── 批量写入：两条真条目 + 空 id + 空名各一条无效条目，回复 updated=2 ──
    const batch = await gatewayRequest({
      path: '/v1/session-meta',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({
        sessions: [
          { sessionId: SM_NAMED_ID, name: SM_NAME1 },
          { sessionId: SM_SECOND_ID, name: SM_SECOND_NAME },
          { sessionId: '', name: '跳过我E2E' },
          { sessionId: SM_UNNAMED_ID, name: '   ' },
        ],
      }),
    });
    expect(batch.status, `批量 POST /v1/session-meta 应 200：${batch.body.slice(0, 300)}`).toBe(200);
    expect((JSON.parse(batch.body) as { updated?: number }).updated, '批量回复应只数真正存入的 2 条').toBe(2);

    // 服务端两面（用量聚合 + 缓存保持列表）立刻读到新名；无名条目空白被跳过，
    // 后端 title 仍回退 session id（页面再把它译成「未命名会话 + 头尾省略 id」）。
    await waitUntil(async () =>
      (await summaryBucketKeys(SM_PLATFORM_ID)).bySession.includes(SM_NAME1),
    );
    await waitUntil(async () =>
      (await cacheKeepEntries()).find((entry) => entry.sessionId === SM_NAMED_ID)?.title === SM_NAME1,
    );
    const entriesAfterBatch = await cacheKeepEntries();
    expect(entriesAfterBatch.find((entry) => entry.sessionId === SM_SECOND_ID)?.title).toBe(SM_SECOND_NAME);
    expect(
      entriesAfterBatch.find((entry) => entry.sessionId === SM_UNNAMED_ID)?.title,
      '空白名条目被跳过，无名会话后端 title 仍是 session id',
    ).toBe(SM_UNNAMED_ID);

    // ── 页面（改名前）：用量卡片与缓存保持主标题显示批量写入的新名 ──
    await app.open();
    await watchConsole(browser);
    await login(screen);
    await browser.goto(`/admin/usage?upstream=${SM_PLATFORM_ID}`);
    await expect(screen.getByText('按会话')).toBeVisible();
    await waitUntil(async () => {
      try {
        const card = await readCard(browser, '按会话');
        return card.rows.some((row) => row.key === SM_NAME1);
      } catch {
        return false;
      }
    });
    const sessionsBefore = await readCard(browser, '按会话');
    expect(sessionsBefore.rows.map((row) => row.key)).toEqual(
      expect.arrayContaining([SM_NAME1, SM_SECOND_NAME]),
    );

    await browser.goto('/admin/cache-keep');
    await expect(screen.getByRole('heading', { name: '缓存保持' })).toBeVisible();
    await expect(screen.getByRole('checkbox', { name: `保持缓存 ${SM_NAME1}` })).toBeVisible();
    await expect(screen.getByRole('checkbox', { name: '保持缓存 未命名会话 e2e-se***nnamed' })).toBeVisible();
    const unnamedRow = screen.getByRole('row').filter({ hasText: 'e2e-se***nnamed' });
    await expect(unnamedRow.getByText('未命名会话 e2e-se***nnamed', { exact: true })).toBeVisible();
    expect(await unnamedRow.getByText(SM_UNNAMED_ID, { exact: true }).count()).toBe(0);

    // ── 单条改名：再 POST 一次后刷新两个页面，主标题/卡片立刻换新名 ──
    const single = await gatewayRequest({
      path: '/v1/session-meta',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ sessionId: SM_NAMED_ID, name: SM_NAME2 }),
    });
    expect(single.status, `单条 POST /v1/session-meta 应 200：${single.body.slice(0, 300)}`).toBe(200);
    expect((JSON.parse(single.body) as { updated?: number }).updated).toBe(1);

    // 明细读时解析跟着换新名（历史事件里的旧快照不重写，由 Go 单测钉住）。
    expect(
      (await listUsageEventsBySession(SM_NAMED_ID, SM_PLATFORM_ID))?.sessionName,
      '改名后明细投影应为新名',
    ).toBe(SM_NAME2);

    await browser.goto(`/admin/usage?upstream=${SM_PLATFORM_ID}`);
    await expect(screen.getByText('按会话')).toBeVisible();
    await waitUntil(async () => {
      try {
        const card = await readCard(browser, '按会话');
        return card.rows.some((row) => row.key === SM_NAME2);
      } catch {
        return false;
      }
    });
    const sessionsAfter = await readCard(browser, '按会话');
    const sessionKeysAfter = sessionsAfter.rows.map((row) => row.key);
    expect(sessionKeysAfter).toContain(SM_NAME2);
    expect(sessionKeysAfter, '改名后旧名不得再出现在按会话卡片').not.toContain(SM_NAME1);
    expect(sessionKeysAfter, '改名后历史快照旧名不得再作标签').not.toContain(SM_OLD_NAME);
    expect(sessionKeysAfter, '有名字后主显示不再是 session id').not.toContain(SM_NAMED_ID);
    const parentsAfter = await readCard(browser, '按主会话');
    expect(parentsAfter.rows.map((row) => row.key)).toContain(SM_NAME2);

    await browser.goto('/admin/cache-keep');
    await expect(screen.getByRole('heading', { name: '缓存保持' })).toBeVisible();
    await expect(screen.getByRole('checkbox', { name: `保持缓存 ${SM_NAME2}` })).toBeVisible();
    expect(
      await screen.getByText(SM_NAME1, { exact: true }).count(),
      '改名后缓存保持页不得再出现旧批量名',
    ).toBe(0);
    await expect(screen.getByRole('checkbox', { name: '保持缓存 未命名会话 e2e-se***nnamed' })).toBeVisible();
    expect((await cacheKeepEntries()).find((entry) => entry.sessionId === SM_NAMED_ID)?.title).toBe(SM_NAME2);

    expect(await consoleErrors(browser)).toEqual([]);
  } finally {
    await restoreRequireApiKey(beforeGate).catch(() => {});
    await dropChatModelQuietly(SM_MODEL_ID).catch(() => {});
    await dropQuietly(SM_PLATFORM_ID);
    await model.close();
  }
});
