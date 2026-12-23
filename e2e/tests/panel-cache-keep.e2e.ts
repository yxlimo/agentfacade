// tests/panel-cache-keep.e2e.ts — 「缓存保持」独立 tab 的黑盒验收（任务 #28）。
//
// 契约（前端 `web/src/features/cache-keep/*` + 后端 `go/internal/agentchat/cache_keep.go`）：
//   * 侧栏独立入口「缓存保持」→ `/admin/cache-keep`（页面标题同名）；无会话时空态
//     「还没有会话」+「有会话记录后会列在这里」，保存按钮不可用。
//   * 列表接口 `GET /admin/chat/cache-keep`（管理员 bearer）：{sessions:[{sessionId,
//     title, model, updatedAt, kept, lastHeartbeatAt, nextHeartbeatAt, lastError}]}；
//     未保持的会话 kept=false 且心跳字段为 0/空。
//   * 保存走 `POST /admin/chat/cache-keep`，请求体 {sessionIds:[...]} 原子替换保持
//     集合：勾选未保存时出现「待保存」/「有未保存的更改」徽章；保存后服务端立刻
//     kept=true 且 nextHeartbeatAt 被排上（now+间隔），未选的仍是 false；未知
//     sessionId → 400 且集合不变（原子拒绝，不部分生效）。
//   * 页面心跳列：已保持显示「最近心跳：<时刻>」「下次心跳：<时刻>」及 lastError
//     （有才显示）；未保持显示「暂无心跳记录」。
//   * 保持状态以服务端为准：刷新页面后仍保持；取消勾选保存后 kept=false。
//
// 心跳的实际触发间隔：后端只认环境变量 FACADE_CHAT_CACHE_KEEP_INTERVAL_MS
// （下限 10s，默认 240s）。e2e 网关的环境白名单在 e2e.config.ts / panel-e2e-app.sh，
// 不在本任务允许修改的路径里，测试内无法把它调短，所以这里不断言「心跳真的发过」
// （lastHeartbeatAt>0），而是钉住可达的那半边契约：保持后 nextHeartbeatAt>0 且在
// 保存时刻之后、lastHeartbeatAt=0、lastError 为空字段存在，页面两行心跳文案都在。
// 真发一次心跳的上游请求形状由 Go 单测覆盖。
//
// 会话用真实聊天路造（seedChatModel → 聊天页选模型 → 发送两条不同会话），与
// panel-chat.e2e.ts 的 resume 用例同走法；收尾归档自己造的会话、清空保持集合、
// 删发布模型与平台。整套共享一份库、串行跑：开场先归档存量会话并清空保持集合，
// 免得别的用例留下的状态串场（这只是前置状态，不是被断言的行为本身）。
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import { dropQuietly, openAdminPage, waitUntil } from './panel.ts';
import { gatewayRequest } from './panel-web-tools.ts';
import {
  adminAuthorization,
  chooseChatModel,
  dropChatModelQuietly,
  openChatPage,
  pageText,
  seedChatModel,
  sendChatMessage,
  startFakeChatModel,
} from './panel-chat.ts';

/** 本文件专属的发布名 / 平台 id，不与 panel-chat.e2e.ts 的撞行。 */
const MODEL_ID = 'e2e-cache-keep-model';
const PLATFORM_ID = 'e2e-cache-keep-platform';

const TITLE_A = '缓存保持甲会话E2E';
const TITLE_B = '缓存保持乙会话E2E';
const ANSWER_A = '缓存保持甲回答E2E';
const ANSWER_B = '缓存保持乙回答E2E';

/** GET /admin/chat/cache-keep 里的一行（后端 chatCacheKeepEntry 的形状）。 */
interface CacheKeepEntry {
  sessionId: string;
  title: string;
  model: string;
  updatedAt: number;
  kept: boolean;
  lastHeartbeatAt: number;
  nextHeartbeatAt: number;
  lastError: string;
}

/** 浏览器里记下的 POST /admin/chat/cache-keep 请求（fetch 包一层记的，原请求照发）。 */
interface CacheKeepPost {
  url: string;
  method: string;
  body: string;
}

async function getCacheKeepEntries(): Promise<CacheKeepEntry[]> {
  const reply = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'GET',
    headers: { authorization: adminAuthorization() },
  });
  expect(reply.status, `GET /admin/chat/cache-keep 应 200：${reply.body.slice(0, 300)}`).toBe(200);
  const parsed = JSON.parse(reply.body) as { sessions?: CacheKeepEntry[] };
  return parsed.sessions ?? [];
}

async function postCacheKeep(sessionIds: string[]): Promise<{ status: number; body: string }> {
  const reply = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
    body: JSON.stringify({ sessionIds }),
  });
  return { status: reply.status, body: reply.body };
}

/** 服务端现在被保持的会话 id 集合（按 id 排好，比较集合用）。 */
async function keptIdsOnServer(): Promise<string[]> {
  const entries = await getCacheKeepEntries();
  return entries
    .filter((entry) => entry.kept)
    .map((entry) => entry.sessionId)
    .sort();
}

/** 服务端会话列表（真实入口 GET /admin/chat/sessions）。 */
async function listChatSessions(): Promise<Array<{ id: string; title: string }>> {
  const reply = await gatewayRequest({
    path: '/admin/chat/sessions',
    method: 'GET',
    headers: { authorization: adminAuthorization() },
  });
  expect(reply.status).toBe(200);
  const listed = JSON.parse(reply.body) as { sessions?: Array<{ id: string; title: string }> };
  return listed.sessions ?? [];
}

/**
 * 把服务端现有的全部会话归档掉并清空保持集合（真实 close / cache-keep 入口）。
 * 整套共享一份库，别的用例会留下会话与保持行；本文件的空态与「初始未勾选」
 * 需要已知干净的开场，所以先归档、再 POST [] 清空。
 */
async function resetChatAndKeepState(): Promise<void> {
  const cleared = await postCacheKeep([]);
  expect(cleared.status, '开场清空保持集合应 200').toBe(200);
  for (let round = 0; round < 50; round += 1) {
    const listed = await listChatSessions();
    if (listed.length === 0) return;
    for (const session of listed) {
      const reply = await gatewayRequest({
        path: `/admin/chat/sessions/${session.id}/close`,
        method: 'POST',
        headers: { authorization: adminAuthorization() },
      });
      expect(reply.status).toBe(200);
    }
  }
  throw new Error('归档存量会话 50 轮后仍有残留，服务端列表没有清空');
}

/** 收尾：发布模型与平台删掉（失败不把用例拖红）。 */
async function cleanupSeed(): Promise<void> {
  await dropChatModelQuietly(MODEL_ID);
  await dropQuietly(PLATFORM_ID);
}

/** 进缓存保持页：点侧栏「缓存保持」，标题可见且地址钉住 /admin/cache-keep。 */
async function openCacheKeepPage(screen: Screen, browser: Parameters<typeof openAdminPage>[1]): Promise<void> {
  await openAdminPage(screen, browser, {
    link: '缓存保持',
    heading: '缓存保持',
    url: '/admin/cache-keep',
  });
}

/**
 * 在当前页面上给 fetch 包一层，记下发往缓存保持接口的 POST（原请求照常发出，
 * 服务端是真的收到了——断言的是请求体 shape 与服务端状态，不只看页面）。
 * reload 后页面换了文档，记号没了，要重新包。
 */
async function watchCacheKeepPosts(browser: Parameters<typeof openAdminPage>[1]): Promise<void> {
  await browser.evaluate(`(() => {
    const original = window.fetch.bind(window);
    window.__cacheKeepPosts = [];
    window.fetch = async (input, init) => {
      try {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || (input && input.method) || 'GET');
        if (url.includes('/admin/chat/cache-keep') && method.toUpperCase() === 'POST') {
          window.__cacheKeepPosts.push({ url, method, body: String((init && init.body) || '') });
        }
      } catch {
        // 记不下也不挡真请求（断言会在读记号时红，而不是让请求本身失败）。
      }
      return original(input, init);
    };
  })()`);
}

async function cacheKeepPosts(browser: Parameters<typeof openAdminPage>[1]): Promise<CacheKeepPost[]> {
  const raw = await browser.evaluate<string>('JSON.stringify(window.__cacheKeepPosts || [])');
  return JSON.parse(raw) as CacheKeepPost[];
}

/** 两条会话的勾选框（aria-label 按标题认，与页面 keepAria 文案同源）。 */
function keepCheckbox(screen: Screen, title: string) {
  return screen.getByRole('checkbox', { name: `保持缓存 ${title}` });
}

// ── 1. 入口与空态 ─────────────────────────────────────────────────────────────

test('缓存保持：侧栏有独立入口进 /admin/cache-keep，无会话时显示空态且保存不可用', async ({ app, screen, browser }) => {
  await resetChatAndKeepState();
  try {
    await app.open();
    // 入口本身就是断言对象：侧栏点「缓存保持」→ 标题与地址都对上（不是直跳 URL）。
    await openCacheKeepPage(screen, browser);

    await expect(screen.getByText('还没有会话', { exact: true })).toBeVisible();
    await expect(screen.getByText('有会话记录后会列在这里', { exact: true })).toBeVisible();
    // 空态下没有可保存的更改：保存与「恢复到服务端状态」都不可用。
    await expect(screen.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
    await expect(screen.getByRole('button', { name: '恢复到服务端状态', exact: true })).toBeDisabled();
    // 服务端同一份真相：列表是空的，保持集合也是空的（页面空态不是前端假装的）。
    expect(await getCacheKeepEntries()).toEqual([]);
    expect(await keptIdsOnServer()).toEqual([]);
  } finally {
    // 本用例不造会话也不保持任何会话；清空只为不把开场动作留给下一个用例。
    await postCacheKeep([]).catch(() => {});
  }
});

// ── 2. 全流程：造两条真会话 → 勾选保存 → 服务端与刷新 → 取消保存 ──────────────

test('缓存保持：两条真会话初始未勾选，勾选保存后服务端保持且刷新不丢，取消保存后恢复未保持', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'text', text: ANSWER_A }
      : { kind: 'text', text: ANSWER_B },
  );
  let sessionA = '';
  let sessionB = '';
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await resetChatAndKeepState();

    // ── 造两条已落盘的真会话（聊天页真实发送，标题即首条用户消息）──
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, TITLE_A);
    await waitUntil(async () => (await pageText(browser)).includes(ANSWER_A));
    await screen.getByRole('button', { name: '新对话' }).click();
    await sendChatMessage(screen, TITLE_B);
    await waitUntil(async () => (await pageText(browser)).includes(ANSWER_B));

    // 两条请求真的到了假模型上游（会话不是凭空造的行）。
    expect(model.hits.length).toBeGreaterThanOrEqual(2);

    const listed = await listChatSessions();
    sessionA = listed.find((item) => item.title === TITLE_A)?.id ?? '';
    sessionB = listed.find((item) => item.title === TITLE_B)?.id ?? '';
    expect(sessionA, '服务端会话列表应有甲会话（标题即首条用户消息）').toBeTruthy();
    expect(sessionB, '服务端会话列表应有乙会话（标题即首条用户消息）').toBeTruthy();
    expect(sessionA).not.toBe(sessionB);

    // ── API 层初始态：两条都在、都未保持、心跳字段是 0/空（字段必须在）──
    const initial = await getCacheKeepEntries();
    const initialA = initial.find((entry) => entry.sessionId === sessionA);
    const initialB = initial.find((entry) => entry.sessionId === sessionB);
    expect(initialA, '缓存保持列表应有甲会话').toBeTruthy();
    expect(initialB, '缓存保持列表应有乙会话').toBeTruthy();
    expect(initialA!.title).toBe(TITLE_A);
    expect(initialA!.model).toContain(MODEL_ID);
    expect(initialA!.updatedAt).toBeGreaterThan(0);
    for (const entry of [initialA!, initialB!]) {
      expect(entry.kept, `${entry.sessionId} 开场应未保持`).toBe(false);
      expect(entry.lastHeartbeatAt).toBe(0);
      expect(entry.nextHeartbeatAt).toBe(0);
      expect(entry.lastError).toBe('');
    }

    // ── 进缓存保持页：两条都列出、都未勾选、都是「未保持」──
    await screen.getByRole('link', { name: '缓存保持' }).click();
    await expect(screen.getByRole('heading', { name: '缓存保持' })).toBeVisible();
    const boxA = keepCheckbox(screen, TITLE_A);
    const boxB = keepCheckbox(screen, TITLE_B);
    await expect(boxA).toBeVisible();
    await expect(boxA).toHaveAttribute('aria-checked', 'false');
    await expect(boxB).toHaveAttribute('aria-checked', 'false');
    const rowA = screen.getByRole('row').filter({ hasText: TITLE_A });
    const rowB = screen.getByRole('row').filter({ hasText: TITLE_B });
    await expect(rowA.getByText(sessionA, { exact: true })).toBeVisible();
    await expect(rowA.getByText('未保持', { exact: true })).toBeVisible();
    await expect(rowB.getByText(sessionB, { exact: true })).toBeVisible();
    await expect(rowB.getByText('未保持', { exact: true })).toBeVisible();
    await expect(rowA.getByText('暂无心跳记录', { exact: true })).toBeVisible();
    await expect(screen.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

    // ── 勾选甲：本地先变（待保存徽章 + 未保存提示），乙不动；服务端此刻还没变 ──
    await watchCacheKeepPosts(browser);
    await boxA.click();
    await expect(boxA).toHaveAttribute('aria-checked', 'true');
    await expect(boxB).toHaveAttribute('aria-checked', 'false');
    await expect(rowA.getByText('待保存', { exact: true })).toBeVisible();
    await expect(screen.getByText('有未保存的更改', { exact: true })).toBeVisible();
    expect(await keptIdsOnServer()).toEqual([]);
    expect(await cacheKeepPosts(browser)).toEqual([]);

    // ── 保存：POST 请求体里只有甲的 sessionId；服务端立刻 kept=true ──
    const saveClickedAt = Date.now();
    await screen.getByRole('button', { name: '保存', exact: true }).click();
    await waitUntil(async () => (await cacheKeepPosts(browser)).length >= 1);
    await waitUntil(async () => (await keptIdsOnServer()).includes(sessionA));

    const posts = await cacheKeepPosts(browser);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.method).toBe('POST');
    expect(posts[0]!.url).toContain('/admin/chat/cache-keep');
    expect(JSON.parse(posts[0]!.body)).toEqual({ sessionIds: [sessionA] });

    // 服务端状态：甲保持、乙没动；甲的下次心跳已排上（晚于保存时刻、
    // 不超过一个默认间隔），最近心跳仍是 0、错误为空（字段都在）。
    expect(await keptIdsOnServer()).toEqual([sessionA]);
    const afterSave = await getCacheKeepEntries();
    const savedA = afterSave.find((entry) => entry.sessionId === sessionA)!;
    const savedB = afterSave.find((entry) => entry.sessionId === sessionB)!;
    expect(savedA.kept).toBe(true);
    expect(savedB.kept).toBe(false);
    expect(savedA.lastHeartbeatAt).toBe(0);
    expect(savedA.lastError).toBe('');
    expect(savedA.nextHeartbeatAt).toBeGreaterThan(saveClickedAt);
    expect(savedA.nextHeartbeatAt).toBeLessThanOrEqual(saveClickedAt + 240_000 + 10_000);

    // 页面心跳列（已保持行）：最近/下次两行都在；最近心跳格式化为占位符「—」。
    await waitUntil(async () => {
      const text = await pageText(browser);
      return text.includes('最近心跳：—') && text.includes('下次心跳：');
    });
    await expect(rowA.getByText('已保持', { exact: true })).toBeVisible();
    await expect(boxA).toHaveAttribute('aria-checked', 'true');
    // 保存成功后没有待保存的更改了（徽章退场，保存按钮回到不可用）。
    await expect(screen.getByText('待保存', { exact: true })).toHaveCount(0);
    await expect(screen.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

    // ── 未知 sessionId 原子拒绝：混进真 id 也不部分生效（独立用例再钉 400 本身）──
    const unknownId = 'e2e-cache-keep-no-such-session';
    const rejected = await postCacheKeep([sessionB, unknownId]);
    expect(rejected.status).toBe(400);
    expect(rejected.body).toContain(unknownId);
    expect(await keptIdsOnServer()).toEqual([sessionA]);

    // ── 刷新页面：仍保持（服务端那份，不是浏览器本地草稿）──
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '缓存保持' })).toBeVisible();
    await expect(keepCheckbox(screen, TITLE_A)).toHaveAttribute('aria-checked', 'true');
    await expect(keepCheckbox(screen, TITLE_B)).toHaveAttribute('aria-checked', 'false');
    await expect(screen.getByRole('row').filter({ hasText: TITLE_A }).getByText('已保持', { exact: true })).toBeVisible();
    expect(await keptIdsOnServer()).toEqual([sessionA]);

    // ── 取消勾选甲并保存：POST 体为空数组，服务端与页面都回到未保持 ──
    await watchCacheKeepPosts(browser);
    await keepCheckbox(screen, TITLE_A).click();
    await expect(keepCheckbox(screen, TITLE_A)).toHaveAttribute('aria-checked', 'false');
    await expect(screen.getByRole('row').filter({ hasText: TITLE_A }).getByText('待保存', { exact: true })).toBeVisible();
    await screen.getByRole('button', { name: '保存', exact: true }).click();
    await waitUntil(async () => (await cacheKeepPosts(browser)).length >= 1);
    await waitUntil(async () => (await keptIdsOnServer()).length === 0);

    const clearPosts = await cacheKeepPosts(browser);
    expect(clearPosts).toHaveLength(1);
    expect(JSON.parse(clearPosts[0]!.body)).toEqual({ sessionIds: [] });

    const afterClear = await getCacheKeepEntries();
    expect(afterClear.find((entry) => entry.sessionId === sessionA)?.kept).toBe(false);
    expect(afterClear.find((entry) => entry.sessionId === sessionB)?.kept).toBe(false);
    await expect(screen.getByRole('row').filter({ hasText: TITLE_A }).getByText('未保持', { exact: true })).toBeVisible();
    await expect(screen.getByRole('row').filter({ hasText: TITLE_A }).getByText('暂无心跳记录', { exact: true })).toBeVisible();
  } finally {
    // 收尾不污染共享库：清空保持集合、归档本用例造的两条会话、删模型与平台、关假上游。
    await postCacheKeep([]).catch(() => {});
    for (const id of [sessionA, sessionB]) {
      if (!id) continue;
      await gatewayRequest({
        path: `/admin/chat/sessions/${id}/close`,
        method: 'POST',
        headers: { authorization: adminAuthorization() },
      }).catch(() => {});
    }
    await cleanupSeed();
    await model.close();
  }
});

// ── 3. API 层：未知 sessionId 与缺字段 ─────────────────────────────────────────

test('缓存保持：后端 POST 未知 sessionId 返回 400 且保持集合一字不变，缺 sessionIds 也 400，无凭据 401', async () => {
  // 先钉住跑之前服务端的保持集合与每条保持着的心跳安排，拒绝之后逐格比对。
  const before = await getCacheKeepEntries();
  const keptBefore = before
    .filter((entry) => entry.kept)
    .map((entry) => ({
      sessionId: entry.sessionId,
      lastHeartbeatAt: entry.lastHeartbeatAt,
      nextHeartbeatAt: entry.nextHeartbeatAt,
      lastError: entry.lastError,
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));

  const unknownId = 'e2e-cache-keep-unknown-404-session';
  const unknown = await postCacheKeep([unknownId]);
  expect(unknown.status, `未知 sessionId 应 400：${unknown.body.slice(0, 300)}`).toBe(400);
  expect(unknown.body).toContain(unknownId);

  // 混进已保持的真 id：整批拒绝，真 id 那条的安排也不能被重置。
  const mixed = await postCacheKeep([...keptBefore.map((row) => row.sessionId), unknownId]);
  expect(mixed.status).toBe(400);

  // sessionIds 缺席（null）与根本不是数组：同样 400，不许当成「清空」。
  const missing = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
    body: JSON.stringify({}),
  });
  expect(missing.status).toBe(400);
  const wrongType = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
    body: JSON.stringify({ sessionIds: 'not-an-array' }),
  });
  expect(wrongType.status).toBe(400);

  // 没有管理员凭据：闸门在 handler 之前，401 而且不改变集合。
  const unauthenticated = await gatewayRequest({
    path: '/admin/chat/cache-keep',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionIds: [] }),
  });
  expect(unauthenticated.status).toBe(401);

  const after = await getCacheKeepEntries();
  const keptAfter = after
    .filter((entry) => entry.kept)
    .map((entry) => ({
      sessionId: entry.sessionId,
      lastHeartbeatAt: entry.lastHeartbeatAt,
      nextHeartbeatAt: entry.nextHeartbeatAt,
      lastError: entry.lastError,
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  expect(keptAfter, '被拒绝的 POST 不许改变保持集合与既有心跳安排').toEqual(keptBefore);
});

// ── 4. 外部会话（非网页聊天）：真实模型请求的 session 也要能被保持 ──────────────
//
// 契约：带 `agentfacade-session-id: e2e-ext-session` 的真实模型请求（假上游
// 成功）之后，GET /admin/chat/cache-keep 列表里应出现该外部 session（它没有
// 网页聊天 transcript 行，靠请求侧记录进列表）；POST 选中它返回 kept=true；
// 一次心跳后假上游应收到 replay 请求：消息前缀保留、上限等价为 1
// （max_tokens / max_output_tokens / max_completion_tokens 任一为 1）。
// 网页聊天会话的既有行为由本文件前三条用例钉住，不在这里重复。

const EXT_SESSION_ID = 'e2e-ext-session';
const EXT_SYSTEM = '外部系统前缀E2E';
const EXT_USER = '外部用户消息E2E';
const EXT_ANSWER = '外部会话回答E2E';

test('缓存保持：外部 session 出现在列表里，选中后 kept=true，心跳 replay 保留前缀且上限为 1', async () => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: EXT_ANSWER }));
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await resetChatAndKeepState();

    const originalMessages = [
      { role: 'system', content: EXT_SYSTEM },
      { role: 'user', content: EXT_USER },
    ];
    const sent = await gatewayRequest({
      path: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        'agentfacade-session-id': EXT_SESSION_ID,
        'agentfacade-session-name': 'e2e-ext-session-name',
      },
      body: JSON.stringify({
        model: MODEL_ID,
        messages: originalMessages,
        max_tokens: 64,
      }),
    });
    expect(sent.status, `外部会话模型请求应成功：${sent.body.slice(0, 300)}`).toBe(200);
    expect(sent.body).toContain(EXT_ANSWER);
    expect(model.hits.length).toBeGreaterThanOrEqual(1);
    expect(model.hits[0]?.json?.messages).toEqual(originalMessages);

    // 列表应出现该外部 session，且初始未保持。
    await waitUntil(async () =>
      (await getCacheKeepEntries()).some((entry) => entry.sessionId === EXT_SESSION_ID),
    );
    const beforeKeep = (await getCacheKeepEntries()).find(
      (entry) => entry.sessionId === EXT_SESSION_ID,
    )!;
    expect(beforeKeep.kept, '外部 session 初始应未保持').toBe(false);
    expect(beforeKeep.updatedAt, '外部 session 应有更新时间（请求真的被记下）').toBeGreaterThan(0);

    // POST 选中它：响应里该条 kept=true，GET 复读一致。
    const posted = await postCacheKeep([EXT_SESSION_ID]);
    expect(posted.status, `POST 选中外部 session 应 200：${posted.body.slice(0, 300)}`).toBe(200);
    const postedBody = JSON.parse(posted.body) as { sessions?: CacheKeepEntry[] };
    const postedEntry = (postedBody.sessions ?? []).find(
      (entry) => entry.sessionId === EXT_SESSION_ID,
    );
    if (postedEntry) {
      expect(postedEntry.kept, 'POST 响应里外部 session 应 kept=true').toBe(true);
    }
    const afterKeep = (await getCacheKeepEntries()).find(
      (entry) => entry.sessionId === EXT_SESSION_ID,
    )!;
    expect(afterKeep.kept, 'POST 后 GET 复读外部 session 应 kept=true').toBe(true);
    expect(
      afterKeep.nextHeartbeatAt,
      '保持后应排上下一次心跳（nextHeartbeatAt>0）',
    ).toBeGreaterThan(0);

    // 等一次心跳：允许的时间窗按服务端排的 nextHeartbeatAt 走（e2e 配置若把
    // FACADE_CHAT_CACHE_KEEP_INTERVAL_MS 调短，这里几秒就到；没调时按 next 走）。
    const waitMs = Math.min(
      360_000,
      Math.max(30_000, afterKeep.nextHeartbeatAt - Date.now() + 60_000),
    );
    await waitUntil(
      () =>
        model.hits.length > 1 &&
        model.hits
          .slice(1)
          .some((hit) => {
            const cap =
              hit.json?.max_tokens ??
              hit.json?.max_output_tokens ??
              hit.json?.max_completion_tokens;
            return cap === 1;
          }),
      { timeoutMs: waitMs, intervalMs: 250 },
    );

    // replay 的形状：消息前缀就是原请求的前缀，上限为 1（不是原请求的 64）。
    const replay = model.hits
      .slice(1)
      .find((hit) => {
        const cap =
          hit.json?.max_tokens ??
          hit.json?.max_output_tokens ??
          hit.json?.max_completion_tokens;
        return cap === 1;
      })!;
    expect(replay, '心跳应向假上游发过一条 replay 请求').toBeDefined();
    const replayCap =
      replay.json?.max_tokens ??
      replay.json?.max_output_tokens ??
      replay.json?.max_completion_tokens;
    expect(replayCap, 'replay 上限应等价为 1').toBe(1);
    expect(
      replay.json?.messages?.slice(0, originalMessages.length),
      'replay 应保留原请求的消息前缀（system + user）',
    ).toEqual(originalMessages);

    // 心跳真的记账：lastHeartbeatAt 应被推进到 0 之后。
    await waitUntil(
      async () => {
        const entry = (await getCacheKeepEntries()).find(
          (item) => item.sessionId === EXT_SESSION_ID,
        );
        return (entry?.lastHeartbeatAt ?? 0) > 0;
      },
      { timeoutMs: 30_000 },
    );
  } finally {
    await postCacheKeep([]).catch(() => {});
    await cleanupSeed();
    await model.close();
  }
});
