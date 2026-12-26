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
import { gatewayRequest } from './panel-web-tools.ts';
import {
  CHAT_PATH,
  adminAuthorization,
  chooseChatModel,
  dropChatModelQuietly,
  openChatPage,
  pageText,
  seedChatModel,
  sendChatMessage,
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


/**
 * 直进恢复契约（chat 页的首次进入定会话）：
 *   * 不带 prompt 直接打开 `/admin/chat`：恢复 localStorage 记住且仍在服务端
 *     列表里的会话；记住的已失效则静默回退到服务端最新会话，都没有则新会话；
 *     任何一路都不许出现 `chat session not found` 这样的会话错误条；
 *   * 带 `?prompt=`（「打开聊天」入口）进来：强制全新空会话，老会话内容不出现，
 *     也不恢复 localStorage 里的上次会话。
 * localStorage 的键必须与 web/src/features/chat/index.tsx 的 SESSION_STORAGE_KEY 一致，
 * 这里单独写一份是故意的：键名改了这里应红，而不是跟着实现一起改口径。
 */
const SESSION_STORAGE_KEY = 'agentfacade.chat.sessionId';
const STALE_SESSION_ID = 'chat-stale-does-not-exist-e2e0001';
const SESSION_NOT_FOUND_TEXT = 'chat session not found';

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
 * 把服务端存量会话全部归档（真实 close 入口）。
 * 整套用例共享一份库，前面的用例会留下会话；直进恢复用例需要已知的
 * 「最新会话就是自己刚造的那条」，所以开场先清干净。这不是页面操作本身的断言。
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

/** 收尾用：归档失败不把用例拖红（开场还会再清）。 */
async function archiveAllChatSessionsQuietly(): Promise<void> {
  await archiveAllChatSessions().catch(() => {});
}

/** 按标题（首条用户消息）在服务端列表里找会话；没有就是 undefined。 */
async function sessionByTitle(
  title: string,
): Promise<{ id: string; title: string } | undefined> {
  return (await listChatSessions()).find((item) => item.title === title);
}

/** localStorage 里记住的会话 id（没有就是空串）。 */
async function storedSessionId(browser: Browser): Promise<string> {
  return await browser.evaluate<string>(
    `globalThis.localStorage?.getItem(${JSON.stringify(SESSION_STORAGE_KEY)}) ?? ''`,
  );
}

/** 选中标签的文案（当前会话是哪个标签，一个字符串说清）。 */
async function selectedTabText(browser: Browser): Promise<string> {
  return await browser.evaluate<string>(
    `document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() ?? ''`,
  );
}

/** 不许出现的失败形态：页面正文里有「会话不存在」原文，或留下会话错误条。 */
async function expectNoSessionError(browser: Browser): Promise<void> {
  expect(await pageText(browser), '直进聊天页不该出现 chat session not found').not.toContain(
    SESSION_NOT_FOUND_TEXT,
  );
  const errorBars = await browser.evaluate<number>(
    `document.querySelectorAll('[data-testid="chat-session-error"]').length`,
  );
  expect(errorBars, '直进聊天页不该留下会话错误条').toBe(0);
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
      const chat = document.querySelector('[aria-label="打开聊天"]');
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
    const chatButton = screen.getByRole('link', { name: '打开聊天', exact: true });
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
    const chatButton = screen.getByRole('link', { name: '打开聊天', exact: true });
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

test('直进聊天页（已有历史会话）：重新打开自动恢复最后使用的会话并看到其消息，没有未命名假标签与会话错误', async ({ app, screen, browser }) => {
  const Q_A = '直进甲会话的问题E2E';
  const Q_B = '直进乙会话的问题E2E';
  const A_ANS = '直进甲会话回答E2E';
  const B_ANS = '直进乙会话回答E2E';
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'text', text: A_ANS }
      : { kind: 'text', text: B_ANS },
  );
  try {
    await seedEntryModel(model);
    await archiveAllChatSessions();

    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 造甲、乙两条已落盘会话，最后停在乙上（乙是「最后使用」的那条）。
    await sendChatMessage(screen, Q_A);
    await waitUntil(async () => (await pageText(browser)).includes(A_ANS));
    await screen.getByRole('button', { name: '新对话' }).click();
    await sendChatMessage(screen, Q_B);
    await waitUntil(async () => (await pageText(browser)).includes(B_ANS));
    await waitUntil(async () => (await sessionByTitle(Q_B)) !== undefined);
    const sessionB = await sessionByTitle(Q_B);
    expect(sessionB, '服务端列表应有刚造的乙会话').toBeTruthy();
    // 前置条件钉住：localStorage 记住的正是乙会话——恢复靠的是它，不是靠列表顺序蒙的。
    expect(await storedSessionId(browser)).toBe(sessionB!.id);

    // 直接打开聊天页（整页 goto，不带 prompt、不经侧栏点击）：应回到乙会话。
    await browser.goto('/admin/chat');
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    await waitUntil(async () => (await pageText(browser)).includes(B_ANS));

    const text = await pageText(browser);
    expect(text, '直进恢复后应看到乙会话的完整对话').toContain(Q_B);
    expect(text, '乙的线程里不该混进甲会话的回答').not.toContain(A_ANS);
    await expect(screen.getByRole('tab', { name: Q_B })).toBeVisible();
    expect(await selectedTabText(browser), '直进后选中的标签应是乙会话').toContain(Q_B);
    // 恢复到已落盘会话时不该留着未命名假标签。
    await expect(screen.getByRole('tab', { name: '未命名会话' })).toHaveCount(0);
    await expectNoSessionError(browser);
    expect(await storedSessionId(browser)).toBe(sessionB!.id);
  } finally {
    await archiveAllChatSessionsQuietly();
    await cleanupEntryModel(model);
  }
});

test('直进聊天页（记住的会话已失效）：localStorage 是不存在的 id 时静默回退到服务端最新会话，不报会话不存在', async ({ app, screen, browser }) => {
  const Q = '直进兜底会话的问题E2E';
  const ANS = '直进兜底会话回答E2E';
  const model = await startFakeChatModel(() => ({ kind: 'text', text: ANS }));
  try {
    await seedEntryModel(model);
    await archiveAllChatSessions();

    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, Q);
    await waitUntil(async () => (await pageText(browser)).includes(ANS));
    await waitUntil(async () => (await sessionByTitle(Q)) !== undefined);
    const session = await sessionByTitle(Q);
    expect(session, '服务端列表应有刚造的会话（回退的目标）').toBeTruthy();

    // 把记住的 id 写成不存在的那一个，再直接打开聊天页（整页重载）。
    await browser.evaluate(
      `globalThis.localStorage?.setItem(${JSON.stringify(SESSION_STORAGE_KEY)}, ${JSON.stringify(STALE_SESSION_ID)})`,
    );
    expect(await storedSessionId(browser)).toBe(STALE_SESSION_ID);
    await browser.goto('/admin/chat');
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    await waitUntil(async () => (await pageText(browser)).includes(ANS));

    // 静默回退到服务端最新（也是唯一）会话：内容在、老错误不在、
    // 没有未命名假标签，记住的 id 被校正成真实会话 id。
    expect(await pageText(browser)).toContain(Q);
    await expect(screen.getByRole('tab', { name: Q })).toBeVisible();
    await expect(screen.getByRole('tab', { name: '未命名会话' })).toHaveCount(0);
    await expectNoSessionError(browser);
    expect(await storedSessionId(browser), '失效 id 应被校正为回退到的真实会话').toBe(session!.id);
  } finally {
    await archiveAllChatSessionsQuietly();
    await cleanupEntryModel(model);
  }
});

test('直进聊天页（服务端没有任何会话且记住的 id 已失效）：静默进入全新会话，可以正常对话', async ({ app, screen, browser }) => {
  const Q = '无会话时新开的问题E2E';
  const ANS = '无会话时新会话回答E2E';
  const model = await startFakeChatModel(() => ({ kind: 'text', text: ANS }));
  try {
    await seedEntryModel(model);
    await archiveAllChatSessions();

    await app.open();
    // 先过闸门并落到 MCP 页拿到登录态（不进聊天页，失效 id 还没被消费），
    // 再把记住的 id 写成不存在的（模拟旧浏览器残留的失效 id），然后直进聊天页。
    await openAdminPage(screen, browser, { link: 'MCP', heading: 'MCP 服务器', url: '/admin/mcp' });
    // 还没进过聊天页就把记住的 id 写成不存在的（模拟旧浏览器残留的失效 id）。
    await browser.evaluate(
      `globalThis.localStorage?.setItem(${JSON.stringify(SESSION_STORAGE_KEY)}, ${JSON.stringify(STALE_SESSION_ID)})`,
    );
    expect(await storedSessionId(browser)).toBe(STALE_SESSION_ID);

    await browser.goto('/admin/chat');
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    await expectNoSessionError(browser);
    // 没有任何历史会话：当前是全新未落盘会话，未命名标签是它唯一诚实的身份。
    await expect(screen.getByRole('tab', { name: '未命名会话' })).toBeVisible();

    await chooseChatModel(screen, browser, MODEL_ID);
    const input = chatInput(screen);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('');
    await sendChatMessage(screen, Q);
    await waitUntil(async () => (await pageText(browser)).includes(ANS));
    await expect(screen.getByRole('tab', { name: Q })).toBeVisible();
    expect(model.hits).toHaveLength(1);
    expect(
      await storedSessionId(browser),
      '新会话确认后记住的应是新会话 id，不再是那个失效 id',
    ).not.toBe(STALE_SESSION_ID);
    expect(await storedSessionId(browser)).not.toBe('');
    await expectNoSessionError(browser);
  } finally {
    await archiveAllChatSessionsQuietly();
    await cleanupEntryModel(model);
  }
});

test('MCP 页「打开聊天」带 prompt 进入：即使记住着上次会话也强制全新空会话，预填不自动发送', async ({ app, screen, browser }) => {
  const Q_OLD = '入口前旧会话的问题E2E';
  const OLD_ANS = '入口前旧会话回答E2E不应出现';
  const model = await startFakeChatModel(() => ({ kind: 'text', text: OLD_ANS }));
  try {
    await seedEntryModel(model);
    await archiveAllChatSessions();
    const streamSeen = await watchChatStream(browser);

    // 先造一条已落盘的旧会话并停在它上面（localStorage 记住它）。
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, Q_OLD);
    await waitUntil(async () => (await pageText(browser)).includes(OLD_ANS));
    await waitUntil(async () => (await sessionByTitle(Q_OLD)) !== undefined);
    const oldSession = await sessionByTitle(Q_OLD);
    expect(oldSession, '服务端列表应有入口前的旧会话').toBeTruthy();
    expect(await storedSessionId(browser)).toBe(oldSession!.id);
    const hitsBeforeEntry = model.hits.length;
    const streamsBeforeEntry = streamSeen.length;

    // 从 MCP 页右上角「打开聊天」进来（?prompt=…）：必须无视记住的旧会话。
    await screen.getByRole('link', { name: 'MCP' }).click();
    await expect(screen.getByRole('heading', { name: 'MCP 服务器' })).toBeVisible();
    await expect(browser).toHaveURL('/admin/mcp');
    const chatButton = screen.getByRole('link', { name: '打开聊天', exact: true });
    await expect(chatButton).toBeVisible();
    await chatButton.click();

    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    const pathname = await browser.evaluate<string>('location.pathname');
    expect(pathname.endsWith('/chat'), `点击后应跳到聊天页，实际 pathname=${pathname}`).toBe(true);
    await chooseChatModel(screen, browser, MODEL_ID);
    const input = chatInput(screen);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue(MCP_PREFILL);

    // 全新空会话：旧会话的回答不在眼前（旧标签还在列表里，但内容没被恢复），
    // 当前标签是未命名的新会话，记住的 id 已换成新会话 id。
    await waitUntil(async () => true, { timeoutMs: 300, intervalMs: 100 }).catch(() => {});
    const text = await pageText(browser);
    expect(text, '带 prompt 进入时不该显示旧会话内容').not.toContain(OLD_ANS);
    expect(await selectedTabText(browser), '带 prompt 进入时当前标签应是新的未命名会话').toContain(
      '未命名会话',
    );
    expect(await storedSessionId(browser), '记住的 id 应已换成新会话，不该还是旧会话').not.toBe(
      oldSession!.id,
    );
    expect(await storedSessionId(browser)).not.toBe('');
    await expectNoSessionError(browser);

    // 预填只是文本：没多发聊天流、假模型没被多问一次。
    expect(streamSeen.length, '点「打开聊天」只许预填文本，不许自动请求聊天流').toBe(streamsBeforeEntry);
    expect(model.hits.length, '带 prompt 进入后假模型上游不该被多问（没有自动发送）').toBe(hitsBeforeEntry);
  } finally {
    await archiveAllChatSessionsQuietly();
    await cleanupEntryModel(model);
  }
});
