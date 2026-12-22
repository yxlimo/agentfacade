// tests/panel-chat-entry.e2e.ts — 页面「打开聊天」入口的黑盒端到端验收（真浏览器）。
//
// 契约（即将合入的实现，测试先行；实现未合入时本文件应红在「入口不存在」）：
//   * `/admin/upstreams`（平台页）「新增平台」按钮右侧有一个小图标按钮，可访问名称
//     「打开聊天」；点击跳到聊天页（pathname 以 `/chat` 结尾），输入框
//     （aria-label「输入消息」）预填 `帮我新增一个平台：`。
//   * `/admin/mcp`（MCP 页）「新增 MCP 服务器」按钮右侧同样有「打开聊天」；点击跳到
//     聊天页并预填 `帮我新增一个MCP：`。
//   * 预填只是文本，不自动发送：不请求 `/admin/chat/stream`、假模型上游一条请求都
//     不收到、页面上不出现回答气泡。直接进聊天页（不带 prompt）输入框为空。
//   * 未选模型时输入框可能禁用：先按真实 UI 选好已发布模型，再断言预填值，
//     不绕过模型选择伪造输入状态。
//
// 假模型上游在测试进程内（panel-chat.ts 的 startFakeChatModel）；凭据全是编造的
// 合成样例（sk-TESTONLY…，标 privacy:allow），不打任何真上游。
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { dropQuietly, openAdminPage, openPlatforms, waitUntil } from './panel.ts';
import {
  CHAT_PATH,
  chooseChatModel,
  dropChatModelQuietly,
  openChatPage,
  pageText,
  seedChatModel,
  startFakeChatModel,
} from './panel-chat.ts';

const MODEL_ID = 'e2e-chat-entry-model';
const PLATFORM_ID = 'e2e-chat-entry-platform';
const PLATFORM_PREFILL = '帮我新增一个平台：';
const MCP_PREFILL = '帮我新增一个MCP：';
const NO_AUTO_ANSWER = '入口预填不应自动发送出的回答';

type FakeModel = Awaited<ReturnType<typeof startFakeChatModel>>;

/** 铺一条已发布模型 → 假模型上游的路（聊天页模型下拉需要它）。 */
async function seedEntryModel(model: FakeModel): Promise<void> {
  await seedChatModel({
    modelId: MODEL_ID,
    platformId: PLATFORM_ID,
    upstreamBase: model.base,
  });
}

async function cleanupEntryModel(model: FakeModel): Promise<void> {
  await dropChatModelQuietly(MODEL_ID);
  await dropQuietly(PLATFORM_ID);
  await model.close();
}

/** 监听聊天流入口：只计数并放行真请求，不替服务端回答。 */
async function watchChatStream(browser: Browser): Promise<string[]> {
  const seen: string[] = [];
  await browser.route(`**${CHAT_PATH}`, async (route) => {
    seen.push(route.request.url);
    await route.continue();
  });
  return seen;
}

function chatInput(screen: Screen) {
  return screen.getByLabel('输入消息');
}

/**
 * 「打开聊天」按钮必须在新增按钮的右侧。几何位置从真实 DOM 读：新增按钮按其
 * 可见文案找，打开聊天按 aria-label 找；右缘比较的是两个元素的矩形。
 */
async function expectChatButtonRightOf(browser: Browser, addButtonName: string): Promise<void> {
  const geometry = await browser.evaluate<{ addRight: number; chatLeft: number }>(
    `(() => {
      const buttons = [...document.querySelectorAll('button')];
      const add = buttons.find((el) => (el.textContent ?? '').trim() === ${JSON.stringify(addButtonName)});
      const chat = document.querySelector('button[aria-label="打开聊天"]');
      if (!add || !chat) return { addRight: -1, chatLeft: -1 };
      const addRect = add.getBoundingClientRect();
      const chatRect = chat.getBoundingClientRect();
      return { addRight: addRect.right, chatLeft: chatRect.left };
    })()`,
  );
  expect(geometry.addRight, `页面上应同时有「${addButtonName}」与「打开聊天」两个按钮（几何读取：${JSON.stringify(geometry)}）`).toBeGreaterThan(0);
  expect(geometry.chatLeft, '「打开聊天」应在新增按钮右侧（同一行、x 在新增按钮右缘之后）').toBeGreaterThanOrEqual(geometry.addRight);
}

/** 选好模型（真实 UI）后断言：预填值在输入框里、没自动发送、模型上游没被问过。 */
async function expectPrefillWithoutAutoSend(
  screen: Screen,
  browser: Browser,
  model: FakeModel,
  streamSeen: string[],
  expected: string,
): Promise<void> {
  await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
  const pathname = await browser.evaluate<string>('location.pathname');
  expect(pathname.endsWith('/chat'), `点击后应跳到聊天页，实际 pathname=${pathname}`).toBe(true);

  await chooseChatModel(screen, browser, MODEL_ID);
  const input = chatInput(screen);
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue(expected);

  // 预填只是文本：流入口零请求、假模型零命中、页面上没有回答气泡。
  await waitUntil(async () => true, { timeoutMs: 300, intervalMs: 100 }).catch(() => {});
  expect(streamSeen, '点「打开聊天」只许预填文本，不许自动请求聊天流').toEqual([]);
  expect(model.hits, '预填后假模型上游不该收到任何请求（没有自动发送）').toHaveLength(0);
  const text = await pageText(browser);
  expect(text).not.toContain(NO_AUTO_ANSWER);
}

test('平台页入口：新增平台右侧「打开聊天」跳聊天页并预填「帮我新增一个平台：」，不自动发送', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: NO_AUTO_ANSWER }));
  try {
    await seedEntryModel(model);
    const streamSeen = await watchChatStream(browser);

    await app.open();
    await openPlatforms(screen, browser);
    await expect(screen.getByRole('button', { name: '新增平台' })).toBeVisible();
    const chatButton = screen.getByRole('button', { name: '打开聊天', exact: true });
    await expect(chatButton).toBeVisible();
    await expectChatButtonRightOf(browser, '新增平台');

    await chatButton.click();
    await expectPrefillWithoutAutoSend(screen, browser, model, streamSeen, PLATFORM_PREFILL);
  } finally {
    await cleanupEntryModel(model);
  }
});

test('MCP 页入口：新增 MCP 服务器右侧「打开聊天」跳聊天页并预填「帮我新增一个MCP：」，不自动发送', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: NO_AUTO_ANSWER }));
  try {
    await seedEntryModel(model);
    const streamSeen = await watchChatStream(browser);

    await app.open();
    await openAdminPage(screen, browser, { link: 'MCP', heading: 'MCP 服务器', url: '/admin/mcp' });
    await expect(screen.getByRole('button', { name: '新增 MCP 服务器' })).toBeVisible();
    const chatButton = screen.getByRole('button', { name: '打开聊天', exact: true });
    await expect(chatButton).toBeVisible();
    await expectChatButtonRightOf(browser, '新增 MCP 服务器');

    await chatButton.click();
    await expectPrefillWithoutAutoSend(screen, browser, model, streamSeen, MCP_PREFILL);
  } finally {
    await cleanupEntryModel(model);
  }
});

test('直接进聊天页（不带 prompt）：选好模型后输入框为空，也不自动发送', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: NO_AUTO_ANSWER }));
  try {
    await seedEntryModel(model);
    const streamSeen = await watchChatStream(browser);

    await app.open();
    await openChatPage(screen, browser);
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();

    await chooseChatModel(screen, browser, MODEL_ID);
    const input = chatInput(screen);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('');

    expect(streamSeen, '直接进聊天页不该自动请求聊天流').toEqual([]);
    expect(model.hits, '直接进聊天页假模型上游不该收到请求').toHaveLength(0);
    expect(await pageText(browser)).not.toContain(NO_AUTO_ANSWER);
  } finally {
    await cleanupEntryModel(model);
  }
});
