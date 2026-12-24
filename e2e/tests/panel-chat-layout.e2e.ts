// tests/panel-chat-layout.e2e.ts — 聊天页布局修复的黑盒端到端验收（真浏览器 + 本地网关）。
//
// 黑盒契约（布局那一路的任务书，前端实现未合入前本文件应红在布局断言上）：
//   * 聊天卡片 `[data-testid="chat-window"]`：默认高度固定（约 clamp(20rem,60vh,44rem)），
//     不随消息条数增长；内部消息区可滚动，composer 保持在卡片内底部。
//   * 会话栏 `[data-testid="chat-session-bar"]`：`position: sticky` 吸附在全局 header
//     （h-16）下方，页面滚动后会话标签 / 新对话按钮仍可见且不被聊天内容遮挡。
//   * 右下角 resize handle `[data-testid="chat-window-resize-handle"]`（aria-label
//     「拖动调整聊天窗口高度」）：真实指针向下拖增加卡片高度、向上拖减小，高度写
//     localStorage（重载后仍生效），最小约 320px。
//   * 消息发送 / 标签切换行为不变（本文件至少钉住「布局调整后仍能发送并看到回答」）。
//
// 假上游用 panel-chat.ts 现成的可编程假模型，凭据全是编造的合成样例（sk-TESTONLY…）。
// 用例串行跑、共用一份库，所以每例按 panel-chat.e2e.ts 的形状收尾：删发布模型与平台，
// 并在开场把存量会话经真实 close 入口归档，保证测的卡片里只有本例的对话。
import { expect } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { dropQuietly, waitUntil } from './panel.ts';
import { gatewayRequest } from './panel-web-tools.ts';
import {
  CHAT_MODEL_KEY,
  CHAT_UPSTREAM_MODEL,
  adminAuthorization,
  chooseChatModel,
  clearChatEffectiveOverrideQuietly,
  dropChatModelQuietly,
  openChatPage,
  pageText,
  seedChatModel,
  sendChatMessage,
  startFakeChatModel,
} from './panel-chat.ts';

/** 本文件每例一条自己的发布名 / 平台 id（与 panel-chat.e2e.ts 错开，避免并行改库时撞名）。 */
const MODEL_ID = 'e2e-chat-layout-model';
const PLATFORM_ID = 'e2e-chat-layout-platform';

/** 收尾：发布模型、平台都删掉（失败不把用例拖红）。 */
async function cleanupSeed(): Promise<void> {
  await dropChatModelQuietly(MODEL_ID);
  await clearChatEffectiveOverrideQuietly(PLATFORM_ID);
  await dropQuietly(PLATFORM_ID);
}

/** 服务端会话列表（真实入口 GET /admin/chat/sessions）。 */
async function listChatSessions(): Promise<Array<{ id: string; title: string }>> {
  const reply = await gatewayRequest({
    path: '/admin/chat/sessions',
    method: 'GET',
    headers: { authorization: adminAuthorization() },
  });
  expect(reply.status).toBe(200);
  const listed = JSON.parse(reply.body) as {
    sessions?: Array<{ id: string; title: string }>;
  };
  return listed.sessions ?? [];
}

/**
 * 把服务端现有的全部会话归档掉（真实 close 入口）。整套用例共享一份库，前面的用例会
 * 留下会话；进聊天页时前端会按服务端列表恢复一条，所以开场先归档存量会话，
 * 保证量到的初始卡片高度对应空 thread、且后续断言只看本例的消息。
 */
async function archiveAllChatSessions(): Promise<void> {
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

/** 一次量到的聊天页布局几何（全在页面里量，不猜 CSS 类名）。 */
type LayoutMetrics = {
  /** chat-window 高度；元素不在就是 0。 */
  cardHeight: number;
  cardTop: number;
  cardBottom: number;
  /** 卡片内最能滚的那个后代（消息区）：scrollHeight-clientHeight 最大者；没有就为负。 */
  bestScrollDiff: number;
  bestScrollHeight: number;
  bestClientHeight: number;
  /** composer（输入框）的底边，量它是否还在卡片内。 */
  composerBottom: number;
  composerTop: number;
  handleX: number;
  handleY: number;
  handleLabel: string;
  barTop: number;
  barBottom: number;
  barPosition: string;
  headerBottom: number;
  /** 会话栏里「新对话」按钮在视口中的位置（不在就是 -1）。 */
  newButtonTop: number;
  newButtonBottom: number;
  /** bar 中心点 elementFromPoint 是否命中会话栏本身或其后代（没被聊天内容盖住）。 */
  barHitTest: boolean;
  pageScrollHeight: number;
  scrollY: number;
  innerHeight: number;
};

/** 量一次布局。元素缺席时对应格子留哨兵值，让断言那一行把话说清楚。 */
async function layoutMetrics(browser: Browser): Promise<LayoutMetrics> {
  return await browser.evaluate<LayoutMetrics>(`(() => {
    const card = document.querySelector('[data-testid="chat-window"]');
    const cardRect = card ? card.getBoundingClientRect() : null;
    const handle = document.querySelector('[data-testid="chat-window-resize-handle"]');
    const handleRect = handle ? handle.getBoundingClientRect() : null;
    const bar = document.querySelector('[data-testid="chat-session-bar"]');
    const barRect = bar ? bar.getBoundingClientRect() : null;
    const headers = [...document.querySelectorAll('header')];
    const header =
      headers.find((el) => {
        const h = el.getBoundingClientRect().height;
        return h >= 60 && h <= 68;
      }) ?? headers[0] ?? null;
    const headerRect = header ? header.getBoundingClientRect() : null;
    const composer = document.querySelector('[aria-label="输入消息"]');
    const composerRect = composer ? composer.getBoundingClientRect() : null;
    let best = null;
    if (card) {
      for (const el of [card, ...card.querySelectorAll('*')]) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY !== 'auto' && overflowY !== 'scroll') continue;
        const diff = el.scrollHeight - el.clientHeight;
        if (!best || diff > best.diff) {
          best = { diff, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
        }
      }
    }
    let newButtonTop = -1;
    let newButtonBottom = -1;
    let barHitTest = false;
    if (bar && barRect) {
      const buttons = [...bar.querySelectorAll('button')];
      const newButton = buttons.find((el) => (el.textContent ?? '').includes('新对话'));
      if (newButton) {
        const r = newButton.getBoundingClientRect();
        newButtonTop = r.top;
        newButtonBottom = r.bottom;
      }
      const hit = document.elementFromPoint(
        barRect.left + barRect.width / 2,
        barRect.top + barRect.height / 2,
      );
      barHitTest = !!hit && (hit === bar || bar.contains(hit));
    }
    return {
      cardHeight: cardRect ? cardRect.height : 0,
      cardTop: cardRect ? cardRect.top : -1,
      cardBottom: cardRect ? cardRect.bottom : -1,
      bestScrollDiff: best ? best.diff : -1,
      bestScrollHeight: best ? best.scrollHeight : 0,
      bestClientHeight: best ? best.clientHeight : 0,
      composerBottom: composerRect ? composerRect.bottom : -1,
      composerTop: composerRect ? composerRect.top : -1,
      handleX: handleRect ? handleRect.left + handleRect.width / 2 : -1,
      handleY: handleRect ? handleRect.top + handleRect.height / 2 : -1,
      handleLabel: handle ? (handle.getAttribute('aria-label') ?? '') : '',
      barTop: barRect ? barRect.top : -1,
      barBottom: barRect ? barRect.bottom : -1,
      barPosition: bar ? getComputedStyle(bar).position : '',
      headerBottom: headerRect ? headerRect.bottom : -1,
      newButtonTop,
      newButtonBottom,
      barHitTest,
      pageScrollHeight: document.documentElement.scrollHeight,
      scrollY: window.scrollY,
      innerHeight: window.innerHeight,
    };
  })()`);
}

/** 等卡片真的出现在页面上（前端没合入时这里超时，红点即「chat-window 不存在」）。 */
async function waitForChatWindow(browser: Browser): Promise<LayoutMetrics> {
  try {
    await waitUntil(async () => (await layoutMetrics(browser)).cardHeight > 0);
  } catch {
    throw new Error(
      'chat-window [data-testid="chat-window"] 10s 内未出现在聊天页上（当前实现尚无该卡片时布局断言应红在这里）',
    );
  }
  return await layoutMetrics(browser);
}

/**
 * 用真实鼠标指针拖 handle：move 到把手中心、down、分步 move、up。
 * 发出的是浏览器级指针事件（pointerdown/move/up 会跟着发生），不是在 DOM 里派发合成事件。
 */
async function dragResizeHandle(browser: Browser, dy: number): Promise<void> {
  const before = await layoutMetrics(browser);
  expect(
    before.handleX,
    `resize handle [data-testid="chat-window-resize-handle"] 应存在，当前卡片高度 ${before.cardHeight}`,
  ).toBeGreaterThanOrEqual(0);
  const startX = before.handleX;
  const startY = before.handleY;
  await browser.mouse.move(startX, startY);
  await browser.mouse.down();
  const steps = 10;
  for (let step = 1; step <= steps; step += 1) {
    await browser.mouse.move(startX, startY + (dy * step) / steps);
  }
  await browser.mouse.up();
  // 等拖动后的渲染追上指针，量到的才是落手后的高度。
  await browser.evaluate<null>('new Promise((resolve) => setTimeout(() => resolve(null), 50))');
}

/** 一段足够长的假回答：多行重复 + 本轮专属尾标（用来等流结束、并构造可滚动的消息区）。 */
function longReply(marker: string, tail: string): string {
  const line = `布局长内容${marker}：同一段话重复出现，用来把消息区撑到需要滚动。`;
  return `${Array.from({ length: 60 }, () => line).join('\n')}\n${tail}`;
}

test('聊天窗口布局：卡片固定高度不随长内容增长、消息区内部滚动、页面不变长', async ({
  app,
  screen,
  browser,
}) => {
  const tails = ['布局长回答尾标一E2E', '布局长回答尾标二E2E', '布局长回答尾标三E2E'];
  const model = await startFakeChatModel((turn) => ({
    kind: 'text',
    text: longReply(`第${turn.index + 1}轮`, tails[turn.index] ?? `布局长回答尾标${turn.index + 1}E2E`),
  }));
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
    });
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 空 thread 的初始卡片：高度应在合理固定范围（任务书示例 300..800px），
    // 且这个数下面要和「塞满长内容后」逐像素对上——固定高度不是「看起来差不多」。
    const initial = await waitForChatWindow(browser);
    expect(initial.cardHeight, '初始聊天卡片高度应 ≥300px').toBeGreaterThanOrEqual(300);
    expect(initial.cardHeight, '初始聊天卡片高度应 ≤800px').toBeLessThanOrEqual(800);
    expect(initial.composerBottom, '初始 composer 应在卡片内').toBeLessThanOrEqual(
      initial.cardBottom + 1,
    );

    // 三轮长回答：核心聊天行为不能因为布局改动坏掉——每轮都等到本轮尾标真的显示，
    // 且请求真的到了假上游（带账号 key、打的是发布目标模型）。
    for (let round = 0; round < 3; round += 1) {
      await sendChatMessage(screen, `布局长内容问题${round + 1}`);
      const tail = tails[round]!;
      await waitUntil(async () => (await pageText(browser)).includes(tail), {
        timeoutMs: 20_000,
      });
    }
    expect(model.hits).toHaveLength(3);
    expect(model.hits[2]?.json?.model).toBe(CHAT_UPSTREAM_MODEL);
    expect(model.hits[2]?.headers.authorization).toBe(`Bearer ${CHAT_MODEL_KEY}`);

    const after = await layoutMetrics(browser);
    // 高度不变：长内容只进消息区，不把卡片撑高（容忍 2px 取整）。
    expect(
      Math.abs(after.cardHeight - initial.cardHeight),
      `卡片高度不应随消息增长：初始 ${initial.cardHeight}px，长内容后 ${after.cardHeight}px`,
    ).toBeLessThanOrEqual(2);
    // 消息区可滚动：卡片内存在 overflow auto/scroll 的后代，其内容高度已超过可视高度。
    expect(after.bestScrollHeight, '消息区应有可滚动内容（scrollHeight>0）').toBeGreaterThan(0);
    expect(
      after.bestScrollHeight,
      `消息区内容应超过可视高度（scrollHeight ${after.bestScrollHeight} vs clientHeight ${after.bestClientHeight}）`,
    ).toBeGreaterThan(after.bestClientHeight);
    expect(after.bestScrollDiff).toBeGreaterThan(0);
    // composer 仍在卡片内底部一带：变长的是消息区，不是把输入框推出卡片。
    expect(after.composerTop, 'composer 顶部应在卡片内').toBeGreaterThanOrEqual(after.cardTop);
    expect(after.composerBottom, 'composer 应保持在卡片内底部').toBeLessThanOrEqual(
      after.cardBottom + 1,
    );
    expect(after.composerBottom, 'composer 应贴近卡片底部（不是悬在卡片上半截）').toBeGreaterThanOrEqual(
      after.cardBottom - 260,
    );
    // 页面整体不因消息变长而大幅变长（旧布局就是把整页撑长）。
    expect(
      after.pageScrollHeight - initial.pageScrollHeight,
      `页面高度不应随长内容大幅增长：初始 ${initial.pageScrollHeight}px，后 ${after.pageScrollHeight}px`,
    ).toBeLessThanOrEqual(50);
  } finally {
    await cleanupSeed();
    await model.close();
  }
});

test('聊天窗口布局：resize handle 真指针拖拽改高、重载后 localStorage 高度生效、最小高度钳住', async ({
  app,
  screen,
  browser,
}) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: '布局短回答E2E' }));
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
    });
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '布局高度问题');
    await waitUntil(async () => (await pageText(browser)).includes('布局短回答E2E'));

    const initial = await waitForChatWindow(browser);
    expect(initial.handleLabel, 'resize handle 应有 aria-label「拖动调整聊天窗口高度」').toBe(
      '拖动调整聊天窗口高度',
    );

    // 向下拖 120px：卡片变高至少 40px（钳上限时也应明显增加），且方向是「变高」不是反着来。
    await dragResizeHandle(browser, 120);
    const draggedUp = await layoutMetrics(browser);
    expect(
      draggedUp.cardHeight - initial.cardHeight,
      `向下拖后卡片应变高至少 40px：初始 ${initial.cardHeight}px，拖后 ${draggedUp.cardHeight}px`,
    ).toBeGreaterThanOrEqual(40);
    // 拉高之后 composer 仍在卡片内（消息区吸收新增高度，不是把输入框推出去）。
    expect(draggedUp.composerBottom, '拖高后 composer 应仍在卡片内').toBeLessThanOrEqual(
      draggedUp.cardBottom + 1,
    );

    // 重载页面：高度应从 localStorage 恢复到拖后的值（容忍 6px），不是每次开页都回默认高度。
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    const afterReload = await waitForChatWindow(browser);
    expect(
      Math.abs(afterReload.cardHeight - draggedUp.cardHeight),
      `重载后卡片高度应恢复为拖后值 ${draggedUp.cardHeight}px，实际 ${afterReload.cardHeight}px（localStorage 未生效或被清）`,
    ).toBeLessThanOrEqual(6);

    // 向上拖 80px：高度减小至少 40px。
    await dragResizeHandle(browser, -80);
    const draggedDown = await layoutMetrics(browser);
    expect(
      afterReload.cardHeight - draggedDown.cardHeight,
      `向上拖后卡片应变矮至少 40px：重载值 ${afterReload.cardHeight}px，拖后 ${draggedDown.cardHeight}px`,
    ).toBeGreaterThanOrEqual(40);

    // 一路往上拖到底：应被最小高度（约 320px）钳住，而不是缩到输入框都露不出来。
    for (let stroke = 0; stroke < 3; stroke += 1) {
      await dragResizeHandle(browser, -300);
    }
    const atMin = await layoutMetrics(browser);
    expect(
      atMin.cardHeight,
      `拖到最小后卡片高度应钳在约 320px（≥300px），实际 ${atMin.cardHeight}px`,
    ).toBeGreaterThanOrEqual(300);
    expect(atMin.cardHeight, '拖到最小后卡片不应还停在高位').toBeLessThan(draggedDown.cardHeight);
    expect(atMin.composerBottom, '最小高度下 composer 应仍在卡片内').toBeLessThanOrEqual(
      atMin.cardBottom + 1,
    );

    // 布局折腾完核心行为不回归：重选模型再发一条，能收到回答且真的打到假上游。
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '拖完再发一条E2E');
    await waitUntil(
      async () =>
        model.hits.length >= 2 && (await pageText(browser)).includes('布局短回答E2E'),
    );
    expect(model.hits.length).toBeGreaterThanOrEqual(2);
    expect(model.hits[model.hits.length - 1]?.json?.model).toBe(CHAT_UPSTREAM_MODEL);
  } finally {
    await cleanupSeed();
    await model.close();
  }
});

test('聊天窗口布局：会话栏 sticky 吸附在 header 下方，拖高卡片超过视口后滚动页面仍可见', async ({
  app,
  screen,
  browser,
}) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: '布局吸附回答E2E' }));
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
    });
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '布局吸附问题');
    await waitUntil(async () => (await pageText(browser)).includes('布局吸附回答E2E'));
    // 会话标签出现，会话栏里才有「标签 + 新对话按钮」这组要被吸附住的内容。
    await expect(screen.getByRole('tab', { name: '布局吸附问题' })).toBeVisible();
    await expect(screen.getByRole('button', { name: '新对话' })).toBeVisible();

    const before = await waitForChatWindow(browser);
    expect(before.barPosition, '会话栏应为 position: sticky').toBe('sticky');
    expect(before.headerBottom, '全局 header 应在页面上（h-16，底边约 64px）').toBeGreaterThan(0);

    // 把卡片向下拖长到超过视口：页面变得可滚动，滚动后普通文档流里的会话栏会离场，
    // sticky 的才该留着。把手随卡片底边移动，必要时先滚到页面底部再继续拖。
    for (let stroke = 0; stroke < 5; stroke += 1) {
      const current = await layoutMetrics(browser);
      if (
        current.cardHeight > current.innerHeight + 80 &&
        current.pageScrollHeight > current.innerHeight + 80
      ) {
        break;
      }
      if (current.handleY > current.innerHeight - 30) {
        await browser.evaluate<null>(
          'window.scrollTo(0, document.documentElement.scrollHeight)'
        );
      }
      await dragResizeHandle(browser, 240);
    }
    const tall = await layoutMetrics(browser);
    expect(
      tall.cardHeight,
      `拖长后卡片应超过视口高度：卡片 ${tall.cardHeight}px vs 视口 ${tall.innerHeight}px`,
    ).toBeGreaterThan(tall.innerHeight);
    expect(
      tall.pageScrollHeight,
      '卡片超过视口后页面应长到可以滚动',
    ).toBeGreaterThan(tall.innerHeight + 80);

    // 真实页面滚动到底部附近：会话栏若不在文档流原位，就只能靠 sticky 留在 header 下方。
    await browser.evaluate<null>('window.scrollTo(0, document.documentElement.scrollHeight)');
    await waitUntil(async () => (await layoutMetrics(browser)).scrollY > 100);
    const scrolled = await layoutMetrics(browser);
    expect(scrolled.barPosition, '滚动后会话栏应仍为 position: sticky').toBe('sticky');
    expect(
      Math.abs(scrolled.barTop - scrolled.headerBottom),
      `滚动后会话栏顶边应贴住 header 底边：栏顶 ${scrolled.barTop}px vs header 底 ${scrolled.headerBottom}px`,
    ).toBeLessThanOrEqual(6);
    expect(scrolled.barTop, '会话栏顶边应在视口内').toBeGreaterThanOrEqual(0);
    expect(scrolled.barBottom, '会话栏底边应在视口内（标签/按钮整条可见）').toBeLessThanOrEqual(
      scrolled.innerHeight,
    );
    // 「新对话」按钮本体也在视口内（栏可见但按钮被裁掉也算不合格）。
    expect(scrolled.newButtonTop, '「新对话」按钮应找到并在视口内').toBeGreaterThanOrEqual(0);
    expect(scrolled.newButtonBottom, '「新对话」按钮底边应在视口内').toBeLessThanOrEqual(
      scrolled.innerHeight,
    );
    // 中心点命中会话栏自身（不是被聊天卡片盖住、露出底边颜色冒充可见）。
    expect(scrolled.barHitTest, '会话栏中心点应命中会话栏本身（不被聊天内容遮挡）').toBe(true);
  } finally {
    await cleanupSeed();
    await model.close();
  }
});
