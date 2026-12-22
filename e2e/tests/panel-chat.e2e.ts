// tests/panel-chat.e2e.ts — 阶段 6 内置聊天窗口的黑盒端到端验收（真浏览器 + 本地网关）。
//
// 契约（阶段 6 任务书 + `go/internal/agentchat` 的真实实现）：
//   * 后端 `POST /admin/chat/stream`（管理员 bearer）：请求 `{model, messages, maxSteps?}`，
//     SSE 事件 `start|text_delta|reasoning_delta|tool_call|tool_result|step|finish|error`；
//     tool_call 的 data 是 `{toolCallId, toolName, args}`，tool_result 是
//     `{toolCallId, toolName, result, isError}`，finish 是 `{reason, usage}`。
//   * 工具调用走网关自己的 `/mcp/{server}` 真入口（MCP 上游收到的请求经那条路注入账号
//     密钥），模型面向的工具名是 `mcp__<server>__<tool>`。
//   * 内置插件文件工具（`plugin_write_file` / `plugin_read_file` / `plugin_reload`）。
//   * 前端聊天页（侧栏 `聊天`，标题 `聊天`）：模型下拉 `aria-label="聊天模型"`（选项来自
//     已发布模型）、输入框 `输入消息`、`发送`、流式时 `停止`、未选模型时输入禁用、错误
//     文本 + `重试`、工具卡显示工具名/参数/结果、`/compact` 走压缩接口并替换 thread。
//   * 聊天没有开关：ListConfig 里没有 `AGENT_CHAT_ENABLED` 这一类项，导航始终出现。
//
// 假上游一律在测试进程内（`startFakeChatModel` 可编程回话、`startFakeChatMcp` 说
// JSON-RPC），地址由用例填进平台行 / MCP 服务器行；凭据全是编造的合成样例
// （sk-TESTONLY…，标 privacy:allow），响应正文里不许出现它们。
//
// 每个用例自己收尾：删发布模型与平台、删 MCP 服务器（连带账号凭据）、关假上游、删
// 临时插件目录。共享一份库，用例串行跑。
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import { adminRpc, dropQuietly, waitUntil } from './panel.ts';
import { clearConfigKey, gatewayRequest, setConfigValue } from './panel-web-tools.ts';
import { clearWebSearchConfigQuietly, startFakeSearxngSource } from './panel-web-search.ts';
import {
  CHAT_MCP_KEY,
  CHAT_MCP_SERVER,
  CHAT_MCP_TOOL,
  CHAT_MCP_TOOL_NAME,
  CHAT_MODEL_KEY,
  CHAT_PATH,
  CHAT_PLUGIN_PROBE_DIR,
  CHAT_UPSTREAM_MODEL,
  adminAuthorization,
  chooseChatModel,
  dropChatModelQuietly,
  dropMcpServerQuietly,
  expandToolCard,
  frameJson,
  lastToolCallHit,
  openChatPage,
  pageText,
  parseSseFrames,
  toolCardOpen,
  seedChatModel,
  sendChatMessage,
  startFakeChatMcp,
  startFakeChatModel,
} from './panel-chat.ts';

/** 每个用例一条自己的发布名 / 平台 id：共享库，别撞上别的用例留下的行。 */
const MODEL_ID = 'e2e-chat-model';
const PLATFORM_ID = 'e2e-chat-platform';

/** 临时插件目录的绝对位置（`plugins/<dir>`，用例里真的往磁盘写，finally 删掉）。 */
const PLUGIN_PROBE_DIR = fileURLToPath(
  new URL(`../../plugins/${CHAT_PLUGIN_PROBE_DIR}`, import.meta.url),
);
const PLUGIN_PROBE_FILE = `${PLUGIN_PROBE_DIR}/probe.ts`;
/** 写进去的合成源码（不含任何真实凭据）。 */
const PLUGIN_PROBE_SOURCE = 'export const e2eChatProbe = "e2e-chat-probe-marker";\n';

/** 聊天页上的三个控件（契约里的 aria-label / 文案，只在这里写一次）。 */
function chatControls(screen: Screen) {
  return {
    model: screen.getByLabel('聊天模型'),
    input: screen.getByLabel('输入消息'),
    send: screen.getByRole('button', { name: '发送' }),
    stop: screen.getByRole('button', { name: '停止' }),
    retry: screen.getByRole('button', { name: '重试' }),
  };
}

/** 收尾：发布模型、平台、MCP 服务器行都删掉（失败不把用例拖红）。 */
async function cleanupSeed(options: {
  modelId: string;
  platformId: string;
  mcp: boolean;
}): Promise<void> {
  await dropChatModelQuietly(options.modelId);
  await dropQuietly(options.platformId);
  if (options.mcp) await dropMcpServerQuietly(CHAT_MCP_SERVER);
}

/** 脚本里第一轮要点的那条 MCP 工具。 */
function mcpToolCall(args: unknown = { text: 'ping-e2e' }): {
  id: string;
  name: string;
  args: unknown;
} {
  return { id: 'call_e2e_mcp_1', name: CHAT_MCP_TOOL_NAME, args };
}

// ── 1. 后端契约（真实入口；UI 用例的前置证明） ───────────────────────────────

test('聊天流后端契约：工具调用经真入口打到 /mcp/<server>，工具结果带回第二轮，SSE 事件与密钥都不外泄', async () => {
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? {
          kind: 'tool',
          text: '我先查一下。',
          reasoning: '用户想要 ping',
          calls: [mcpToolCall()],
          usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
        }
      : { kind: 'text', text: '工具结果：echo:ping-e2e', usage: { prompt_tokens: 21, completion_tokens: 8, total_tokens: 29 } },
  );
  const mcp = await startFakeChatMcp();
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      mcp: { serverId: CHAT_MCP_SERVER, url: mcp.url },
    });

    // 没有管理员 bearer：401，而且一条模型请求都不许发出去（闸门在流打开之前）。
    const unauthorized = await gatewayRequest({
      path: CHAT_PATH,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    });
    expect(unauthorized.status).toBe(401);
    expect(model.hits).toHaveLength(0);

    const reply = await gatewayRequest({
      path: CHAT_PATH,
      headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
      body: JSON.stringify({
        model: MODEL_ID,
        messages: [{ role: 'user', content: [{ type: 'text', text: '请用工具查 ping' }] }],
      }),
      timeoutMs: 30_000,
    });
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type'] ?? '').toContain('text/event-stream');

    const frames = parseSseFrames(reply.body);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]?.event).toBe('start');
    const events = frames.map((frame) => frame.event);
    // 先钉住「这一轮真的走到模型上游」：没有上游请求的 SSE 只是网关自己空转。
    const errorFrame = frames.find((frame) => frame.event === 'error');
    expect(errorFrame, `聊天流报了错误，没走到工具/回答：${errorFrame?.data}`).toBeUndefined();
    expect(model.hits.length, '模型上游应收到请求（第一轮）').toBeGreaterThanOrEqual(1);
    for (const expected of ['step', 'text_delta', 'reasoning_delta', 'tool_call', 'tool_result', 'finish']) {
      expect(events, `SSE 里应有 ${expected} 事件`).toContain(expected);
    }

    const toolCallFrame = frames.find((frame) => frame.event === 'tool_call');
    expect(toolCallFrame).toBeTruthy();
    const toolCall = frameJson(toolCallFrame!);
    expect(toolCall.toolCallId).toBe('call_e2e_mcp_1');
    expect(toolCall.toolName).toBe(CHAT_MCP_TOOL_NAME);
    expect(toolCall.args).toEqual({ text: 'ping-e2e' });

    const toolResultFrame = frames.find((frame) => frame.event === 'tool_result');
    expect(toolResultFrame).toBeTruthy();
    const toolResult = frameJson(toolResultFrame!);
    expect(toolResult.toolCallId).toBe('call_e2e_mcp_1');
    expect(toolResult.toolName).toBe(CHAT_MCP_TOOL_NAME);
    expect(String(toolResult.result)).toContain('echo:ping-e2e');
    expect(toolResult.isError).toBe(false);

    const finishFrame = frames[frames.length - 1]!;
    expect(finishFrame.event).toBe('finish');
    const finish = frameJson(finishFrame);
    expect(finish.reason).toBe('stop');
    expect(finish.usage).toBeTruthy();

    // 两轮模型请求：第一轮 tools 里就声明了这条 MCP 工具，第二轮带着工具结果回去。
    expect(model.hits).toHaveLength(2);
    const first = model.hits[0]!;
    expect(first.json?.model).toBe(CHAT_UPSTREAM_MODEL);
    expect(first.path).toBe('/v1/chat/completions');
    expect(first.headers.authorization).toBe(`Bearer ${CHAT_MODEL_KEY}`);
    const declaredTools = (first.json?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === 'string');
    expect(declaredTools).toContain(CHAT_MCP_TOOL_NAME);
    // 默认工具口径：web_fetch 是默认工具（抓取默认可用），且没有任何
    // 内置 web MCP 服务器被声明成 mcp__web__* 工具。
    expect(declaredTools).toContain('web_fetch');
    expect(declaredTools.filter((name) => name.startsWith('mcp__web__'))).toEqual([]);

    const second = model.hits[1]!;
    const toolMessages = (second.json?.messages ?? []).filter((message) => message.role === 'tool');
    expect(toolMessages.length).toBeGreaterThan(0);
    expect(JSON.stringify(toolMessages)).toContain('echo:ping-e2e');
    const assistantCalls = (second.json?.messages ?? []).filter(
      (message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
    );
    expect(assistantCalls.length).toBeGreaterThan(0);

    // MCP 上游真收到经网关 `/mcp/<server>` 的调用（注入头是账号密钥，不是调用方的）。
    const call = lastToolCallHit(mcp);
    expect(call).toBeTruthy();
    expect(call?.path).toBe('/mcp');
    expect(call?.headers.authorization).toBe(`Bearer ${CHAT_MCP_KEY}`);
    expect(call?.params.name).toBe(CHAT_MCP_TOOL);
    expect(call?.params.arguments).toEqual({ text: 'ping-e2e' });

    // 两把合成 key 都不许出现在客户端看到的正文里。
    expect(reply.body).not.toContain(CHAT_MCP_KEY);
    expect(reply.body).not.toContain(CHAT_MODEL_KEY);
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: true });
    await model.close();
    await mcp.close();
  }
});

// ── 2. 入口与模型选择 ───────────────────────────────────────────────────────

test('聊天页入口与模型选择：侧栏恒有「聊天」，未选模型时输入禁用，选中已发布模型后可发送并得到回答', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel(() => ({ kind: 'text', text: '你好，我是 E2E 聊天模型' }));
  const mcp = await startFakeChatMcp();
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      mcp: { serverId: CHAT_MCP_SERVER, url: mcp.url },
    });

    await app.open();
    await openChatPage(screen, browser);
    const controls = chatControls(screen);

    // 入口就是侧栏那一条（不是直跳 URL）。
    await expect(screen.getByRole('link', { name: '聊天' })).toBeVisible();
    await expect(controls.model).toBeVisible();
    // 未选模型：输入框禁用（发不出消息）。
    await expect(controls.input).toBeDisabled();

    // 下拉里能看到这条已发布模型（选项显示名来自 PublishedModel.display_name）。
    await controls.model.click();
    await expect(screen.getByRole('option', { name: 'E2E 聊天模型', exact: true })).toBeVisible();
    await screen.getByRole('option', { name: 'E2E 聊天模型', exact: true }).click();
    await expect(controls.input).toBeEnabled();

    await sendChatMessage(screen, '你好');
    await waitUntil(async () => (await pageText(browser)).includes('你好，我是 E2E 聊天模型'));

    // 请求真的到了假模型上游，带的是账号 key 与这个上游模型名。
    expect(model.hits).toHaveLength(1);
    expect(model.hits[0]?.json?.model).toBe(CHAT_UPSTREAM_MODEL);
    expect(model.hits[0]?.headers.authorization).toBe(`Bearer ${CHAT_MODEL_KEY}`);
    // 页面上没有两把合成 key。
    const text = await pageText(browser);
    expect(text).not.toContain(CHAT_MODEL_KEY);
    expect(text).not.toContain(CHAT_MCP_KEY);
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: true });
    await model.close();
    await mcp.close();
  }
});

// ── 3. 文本流 + 工具调用 + 最终回答（浏览器） ───────────────────────────────

test('聊天文本流 + MCP 工具调用 + 最终回答：工具卡显示工具名/参数/结果，第二轮请求带上工具结果', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? {
          kind: 'tool',
          text: '我先查一下。',
          calls: [mcpToolCall()],
          usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
        }
      : { kind: 'text', text: '最终回答：工具说 echo:ping-e2e' },
  );
  const mcp = await startFakeChatMcp();
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      mcp: { serverId: CHAT_MCP_SERVER, url: mcp.url },
    });

    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '请用工具查 ping');

    // 工具卡默认折叠：先只等最终回答出现（卡片 summary 上看得见工具名），
    // 断言卡片初始是折叠的，再点开它核参数/结果真的在页面上。
    await waitUntil(async () => (await pageText(browser)).includes('最终回答：工具说 echo:ping-e2e'));
    expect(await toolCardOpen(browser, CHAT_MCP_TOOL_NAME)).toBe(false);
    await expandToolCard(screen, CHAT_MCP_TOOL_NAME);
    await waitUntil(async () => toolCardOpen(browser, CHAT_MCP_TOOL_NAME));
    await waitUntil(async () => {
      const text = await pageText(browser);
      return text.includes(CHAT_MCP_TOOL_NAME) && text.includes('ping-e2e') && text.includes('echo:ping-e2e');
    });

    // 模型在第一轮被真的问过：tools 里声明了这条 MCP 工具、模型按它点了工具。
    expect(model.hits.length).toBeGreaterThanOrEqual(2);
    const declaredTools = (model.hits[0]?.json?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === 'string');
    expect(declaredTools).toContain(CHAT_MCP_TOOL_NAME);

    // 第二轮模型请求里带着工具结果（历史里 assistant 的 tool_calls + tool 结果）。
    const second = model.hits[1]!;
    expect(JSON.stringify(second.json?.messages ?? [])).toContain('echo:ping-e2e');

    // MCP 上游确实被网关经 `/mcp/<server>` 调了，注入头是账号密钥。
    const call = lastToolCallHit(mcp);
    expect(call).toBeTruthy();
    expect(call?.params.arguments).toEqual({ text: 'ping-e2e' });
    expect(call?.headers.authorization).toBe(`Bearer ${CHAT_MCP_KEY}`);

    const text = await pageText(browser);
    expect(text).not.toContain(CHAT_MODEL_KEY);
    expect(text).not.toContain(CHAT_MCP_KEY);
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: true });
    await model.close();
    await mcp.close();
  }
});

// ── 4. 内置插件文件工具 ─────────────────────────────────────────────────────

test('聊天内置插件工具：plugin_write_file 真的落盘、plugin_read_file 读回同一份内容、plugin_reload 真的重载已有插件', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel((turn) => {
    switch (turn.index) {
      case 0:
        return {
          kind: 'tool',
          text: '写一个探针文件。',
          calls: [
            { id: 'call_e2e_write', name: 'plugin_write_file', args: { pluginId: CHAT_PLUGIN_PROBE_DIR, path: 'probe.ts', content: PLUGIN_PROBE_SOURCE } },
          ],
        };
      case 1:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_read', name: 'plugin_read_file', args: { pluginId: CHAT_PLUGIN_PROBE_DIR, path: 'probe.ts' } },
          ],
        };
      case 2:
        return {
          kind: 'tool',
          calls: [{ id: 'call_e2e_reload', name: 'plugin_reload', args: { id: 'qiniu' } }],
        };
      default:
        return { kind: 'text', text: '插件工具都跑完了' };
    }
  });
  // 被 reload 的那个插件必须是启用态（关着的插件 Reload 会直接拒绝）。
  const beforeState = await pluginStateOf('qiniu');
  try {
    await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_ACTIVE' });
    mkdirSync(PLUGIN_PROBE_DIR, { recursive: true });
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });

    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '把插件探针跑一遍');

    // 页面：三条工具卡的工具名与结果都在，最终回答也在。
    // 页面：三条工具卡默认折叠（summary 上只看得见工具名），最终回答先出现；
    // 再逐个点开卡片核结果——read 的回读内容与 reload 的插件快照都在折叠体里。
    await waitUntil(async () => (await pageText(browser)).includes('插件工具都跑完了'));
    for (const name of ['plugin_write_file', 'plugin_read_file', 'plugin_reload']) {
      expect(await toolCardOpen(browser, name), `${name} 工具卡初始应折叠`).toBe(false);
      await expandToolCard(screen, name);
      await waitUntil(async () => toolCardOpen(browser, name));
    }
    await waitUntil(async () => {
      const text = await pageText(browser);
      return (
        text.includes('plugin_write_file') &&
        text.includes('plugin_read_file') &&
        text.includes('plugin_reload') &&
        text.includes('e2e-chat-probe-marker') &&
        text.includes('qiniu')
      );
    });

    // 磁盘：文件真的被写进去，内容就是模型给的那份。
    await waitUntil(async () => {
      try {
        return readFileSync(PLUGIN_PROBE_FILE, 'utf8') === PLUGIN_PROBE_SOURCE;
      } catch {
        return false;
      }
    });
    // 模型看到的工具目录里确实有这三条插件工具。
    const declaredTools = (model.hits[0]?.json?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === 'string');
    for (const name of ['plugin_write_file', 'plugin_read_file', 'plugin_reload']) {
      expect(declaredTools, `模型请求的 tools 里应有 ${name}`).toContain(name);
    }
    // 四次模型请求：写 → 读 → 重载 → 收尾文本。
    expect(model.hits.length).toBeGreaterThanOrEqual(4);
    // 审计：插件工具的操作写进网关日志（不看日志就没有「谁写了什么」的痕迹）。
    const log = serverLogText();
    expect(log).toContain('agentchat plugin tool');
    expect(log).toContain('plugin_write_file');
    expect(log).toContain('plugin_reload');
  } finally {
    rmSync(PLUGIN_PROBE_DIR, { recursive: true, force: true });
    await restorePluginState('qiniu', beforeState);
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

// ── 5. 停止生成 ─────────────────────────────────────────────────────────────

test('停止生成：点「停止」后页面保留已产出的内容、后续不再有增量，上游那条流被断开', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel(() => ({ kind: 'hold', text: '开始生成：', tail: '这段不应该出现' }));
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await app.open();
    await openChatPage(screen, browser);
    const controls = chatControls(screen);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '写一段很长的回答');

    // 流已经开了：第一段到了页面，停止按钮在（发送按钮换成了它）。
    await waitUntil(async () => (await pageText(browser)).includes('开始生成：'));
    await expect(controls.stop).toBeVisible();

    await controls.stop.click();
    // 停止后：停止按钮退场，已有内容留在页面上。
    await expect(controls.stop).toBeHidden();
    await waitUntil(async () => (await pageText(browser)).includes('开始生成：'));

    // 上游那条流被断开（网关把浏览器的取消带到了假上游）。
    await waitUntil(async () => model.hits.some((hit) => hit.aborted), { timeoutMs: 5_000 });

    // 放开假上游：它已经不该再写任何东西了，页面也不该冒出后半段。
    model.releaseAll();
    await quietWait(500);
    const text = await pageText(browser);
    expect(text).not.toContain('这段不应该出现');
    expect(text).toContain('开始生成：');
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

// ── 6. 上游错误与重试 ───────────────────────────────────────────────────────

test('上游报错：页面显示错误文本与「重试」，点重试再请求一次并成功，原用户消息还在', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'json', status: 500, payload: { error: { message: 'e2e upstream exploded' } } }
      : { kind: 'text', text: '重试后的回答' },
  );
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await app.open();
    await openChatPage(screen, browser);
    const controls = chatControls(screen);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '这条消息要重试');

    // 页面显示的是那次真失败（上游状态码与正文），不是「一切正常」的空回答。
    await waitUntil(async () => {
      const text = await pageText(browser);
      return text.includes('e2e upstream exploded') && text.includes('这条消息要重试');
    });
    await expect(controls.retry).toBeVisible();

    await controls.retry.click();
    await waitUntil(async () => (await pageText(browser)).includes('重试后的回答'));
    // 重试保留了原用户消息（同一段对话，不是新开一条）。
    expect(await pageText(browser)).toContain('这条消息要重试');
    // 上游被问了两次（第一次失败、第二次成功）。
    expect(model.hits).toHaveLength(2);
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

// ── 7. /compact ─────────────────────────────────────────────────────────────

test('/compact：恰好 /compact 不发普通消息，压缩后页面换成摘要并可继续对话', async ({ app, screen, browser }) => {
  const summary = 'E2E 摘要：前面的对话已压缩';
  const model = await startFakeChatModel((turn) => {
    if (turn.index === 0) return { kind: 'text', text: '第一轮回答-旧' };
    if (turn.index === 1) return { kind: 'text', text: summary };
    return { kind: 'text', text: '压缩后回答' };
  });
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    await sendChatMessage(screen, '第一轮问题');
    await waitUntil(async () => (await pageText(browser)).includes('第一轮回答-旧'));

    // `/compact` 是一条命令，不是普通消息：发出去之后页面出现摘要、旧尾部被替换。
    await sendChatMessage(screen, '/compact');
    await waitUntil(async () => (await pageText(browser)).includes(summary));
    // 压缩这次请求确实到了模型（摘要文本来自假模型，页面自己编不出来）。
    expect(model.hits.length).toBeGreaterThanOrEqual(2);
    // thread 被替换：旧回答不在页面上了。
    await waitUntil(async () => !(await pageText(browser)).includes('第一轮回答-旧'));
    // `/compact` 本身没有当成普通用户消息留在气泡里。
    const text = await pageText(browser);
    expect(text.split('/compact').length - 1).toBeLessThanOrEqual(1);

    // 压缩之后还能继续发，并且拿到回答。
    await sendChatMessage(screen, '压缩后的新问题');
    await waitUntil(async () => (await pageText(browser)).includes('压缩后回答'));
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

test('/compact 失败：摘要模型报错时保留原 thread 并显示错误，重发 /compact 成功后换成摘要', async ({ app, screen, browser }) => {
  const summary = 'E2E 摘要：重试后的压缩结果';
  const model = await startFakeChatModel((turn) => {
    if (turn.index === 0) return { kind: 'text', text: '保留回答-原样' };
    if (turn.index === 1 || turn.index === 2) return { kind: 'json', status: 500, payload: { error: { message: 'e2e summary model exploded' } } };
    return { kind: 'text', text: summary };
  });
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    await sendChatMessage(screen, '压缩前的问题');
    await waitUntil(async () => (await pageText(browser)).includes('保留回答-原样'));

    await sendChatMessage(screen, '/compact');
    // 压缩失败：页面显示错误，原 thread 还在（不能被半截替换吃掉）。
    await waitUntil(async () => (await pageText(browser)).includes('e2e summary model exploded'));
    expect(await pageText(browser)).toContain('保留回答-原样');

    // 再发一次 /compact：这次摘要模型成功，页面换成摘要。
    await sendChatMessage(screen, '/compact');
    await waitUntil(async () => (await pageText(browser)).includes(summary));
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

// ── 7b. 工具注册表新契约（默认 web_fetch / 搜索源可用性 / mcp_list_servers 无 web / effort） ──

test('聊天工具注册表新契约：默认含 web_fetch、配好搜索源含 web_search、mcp_list_servers 不含 web、effort 直达模型请求', async () => {
  const searxng = await startFakeSearxngSource([
    { title: 'E2E 注册表假结果', url: 'https://registry.example.com/a', content: 'registry-body' },
  ]);
  await clearWebSearchConfigQuietly();
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'tool', calls: [{ id: 'call_e2e_list', name: 'mcp_list_servers', args: {} }] }
      : { kind: 'text', text: '服务器列表已返回' },
  );
  const mcp = await startFakeChatMcp();
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      effortOptions: ['low', 'high'],
      mcp: { serverId: CHAT_MCP_SERVER, url: mcp.url },
    });
    await setConfigValue('WEB_TOOLS_SEARCH_PROVIDERS', 'searxng');
    await setConfigValue('WEB_TOOLS_SEARXNG_URL', searxng.url);
    await setConfigValue('WEB_TOOLS_ALLOW_PRIVATE_HOSTS', 'true');

    const reply = await gatewayRequest({
      path: CHAT_PATH,
      headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
      body: JSON.stringify({
        model: MODEL_ID,
        effort: 'high',
        messages: [{ role: 'user', content: [{ type: 'text', text: '列一下 MCP 服务器' }] }],
      }),
    });
    expect(reply.status, `聊天流应 200：${reply.body.slice(0, 400)}`).toBe(200);
    const frames = parseSseFrames(reply.body);
    expect(frames.some((frame) => frame.event === 'error')).toBe(false);

    const resultFrame = frames.find((frame) => frame.event === 'tool_result');
    expect(resultFrame).toBeTruthy();
    const result = frameJson(resultFrame!);
    expect(result.toolName).toBe('mcp_list_servers');
    const servers = JSON.parse(String(result.result)) as Array<{ id?: string }>;
    const ids = servers.map((server) => String(server.id ?? ''));
    expect(ids).toContain(CHAT_MCP_SERVER);
    expect(ids, 'mcp_list_servers 不该再列出内置 web 服务器').not.toContain('web');

    const first = model.hits[0]!;
    const declared = (first.json?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === 'string');
    expect(declared).toContain('web_fetch');
    expect(declared).toContain('web_search');
    expect(declared).toContain('mcp_list_servers');
    expect(declared.filter((name) => name.startsWith('mcp__web__'))).toEqual([]);
    expect(first.json?.reasoning_effort).toBe('high');
  } finally {
    await clearWebSearchConfigQuietly().catch(() => {});
    await clearConfigKey('WEB_TOOLS_SEARXNG_URL').catch(() => {});
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: true });
    await model.close();
    await mcp.close();
    await searxng.close();
  }
});

test('聊天页新布局：输入框下方右侧工具条（模型/思考档位/上下文字符数/发送）、Markdown 渲染、会话标签切换与服务端列表', async ({ app, screen, browser }) => {
  const MARKDOWN_TEXT = '前文 **加粗E2E标记** 后文\n\n- 列表项E2E';
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'text', text: MARKDOWN_TEXT }
      : { kind: 'text', text: '乙会话回答E2E' },
  );
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      effortOptions: ['low', 'high'],
    });

    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 思考档位下拉只在模型有可选档位时出现；选 high，下一条请求必须带上它。
    await screen.getByLabel('思考档位').click();
    await screen.getByRole('option', { name: 'high', exact: true }).click();

    // 布局：输入框下方同一横排里有模型下拉、思考档位、上下文字符数与发送钮。
    const layout = await browser.evaluate<{
      textareaBottom: number;
      modelTop: number;
      effortTop: number;
      sendTop: number;
      contextText: string;
      contextTop: number;
    }>(`(() => {
      const rect = (el) => (el ? el.getBoundingClientRect() : null);
      const byLabel = (label) => document.querySelector('[aria-label="' + label + '"]');
      const ta = rect(byLabel('输入消息'));
      const model = rect(byLabel('聊天模型'));
      const effort = rect(byLabel('思考档位'));
      const send = rect(byLabel('发送'));
      const context = [...document.querySelectorAll('span')].find((el) =>
        /上下文 \\d+ 字符/.test(el.textContent ?? ''),
      );
      const ctx = rect(context);
      return {
        textareaBottom: ta ? ta.bottom : -1,
        modelTop: model ? model.top : -1,
        effortTop: effort ? effort.top : -1,
        sendTop: send ? send.top : -1,
        contextText: context ? (context.textContent ?? '') : '',
        contextTop: ctx ? ctx.top : -1,
      };
    })()`);
    expect(layout.modelTop).toBeGreaterThanOrEqual(layout.textareaBottom - 4);
    expect(Math.abs(layout.modelTop - layout.sendTop)).toBeLessThanOrEqual(8);
    expect(Math.abs(layout.modelTop - layout.effortTop)).toBeLessThanOrEqual(8);
    expect(layout.contextText).toMatch(/上下文 \d+ 字符/);

    await sendChatMessage(screen, '发个Markdown看看');
    await waitUntil(async () => (await pageText(browser)).includes('加粗E2E标记'));
    // Markdown 真渲染：加粗标记变成 <strong>，原文的 ** 不出现在页面上，
    // 列表项变成 <li>。
    expect(await pageText(browser)).not.toContain('**加粗E2E标记**');
    const rendered = await browser.evaluate<{ strong: string; item: string }>(`(() => ({
      strong: [...document.querySelectorAll('strong')].map((el) => el.textContent ?? '').join('|'),
      item: [...document.querySelectorAll('li')].map((el) => el.textContent ?? '').join('|'),
    }))()`);
    expect(rendered.strong).toContain('加粗E2E标记');
    expect(rendered.item).toContain('列表项E2E');
    expect(model.hits[0]?.json?.reasoning_effort).toBe('high');

    // 会话标签：本轮结束后服务端会话列表刷新，出现以首条用户消息为标题的标签。
    await expect(screen.getByRole('tab', { name: '发个Markdown看看' })).toBeVisible();

    // 新建会话：thread 清空（看不到甲会话的回答），发第二句得到乙回答。
    await screen.getByRole('button', { name: '新对话' }).click();
    await waitUntil(async () => !(await pageText(browser)).includes('加粗E2E标记'));
    await sendChatMessage(screen, '乙会话的问题');
    await waitUntil(async () => (await pageText(browser)).includes('乙会话回答E2E'));
    expect(await pageText(browser)).not.toContain('加粗E2E标记');

    // 切回甲会话标签：thread 换回甲的内容（从服务端拉详情），乙回答不在眼前。
    await screen.getByRole('tab', { name: '发个Markdown看看' }).click();
    await waitUntil(async () => (await pageText(browser)).includes('加粗E2E标记'));
    expect(await pageText(browser)).not.toContain('乙会话回答E2E');

    // 服务端会话端点：列表里两个标题都在，甲会话详情的消息序列完整。
    const listReply = await gatewayRequest({
      path: '/admin/chat/sessions',
      method: 'GET',
      headers: { authorization: adminAuthorization() },
    });
    expect(listReply.status).toBe(200);
    const listed = JSON.parse(listReply.body) as {
      sessions?: Array<{ id: string; title: string }>;
    };
    const sessionA = (listed.sessions ?? []).find((s) => s.title === '发个Markdown看看');
    const sessionB = (listed.sessions ?? []).find((s) => s.title === '乙会话的问题');
    expect(sessionA, '会话列表应有甲会话').toBeTruthy();
    expect(sessionB, '会话列表应有乙会话').toBeTruthy();
    const detailReply = await gatewayRequest({
      path: `/admin/chat/sessions/${sessionA!.id}`,
      method: 'GET',
      headers: { authorization: adminAuthorization() },
    });
    expect(detailReply.status).toBe(200);
    const detail = JSON.parse(detailReply.body) as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    expect(JSON.stringify(detail.messages ?? [])).toContain('发个Markdown看看');
    expect(JSON.stringify(detail.messages ?? [])).toContain('加粗E2E标记');
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

// ── 8. 没有聊天开关 ─────────────────────────────────────────────────────────

test('聊天没有开关：ListConfig 里没有 AGENT_CHAT_ENABLED 这类项，侧栏入口始终出现', async ({ app, screen, browser }) => {
  await app.open();
  await openChatPage(screen, browser);
  await expect(screen.getByRole('link', { name: '聊天' })).toBeVisible();

  const items = await listConfigKeys();
  const chatKeys = items.filter((key) => /AGENT_CHAT|CHAT_ENABLED|CHAT_TOGGLE/i.test(key));
  expect(chatKeys, `ListConfig 里不该有聊天开关项：${chatKeys.join(', ')}`).toEqual([]);
  // 连名字里带 CHAT 的配置项都不该有（不止某一种拼法）。
  expect(items.filter((key) => key.toUpperCase().includes('CHAT'))).toEqual([]);

  // 切到别的页再回来，入口仍然在（不是只在这一页才渲染）。
  await screen.getByRole('link', { name: '配置' }).click();
  await expect(screen.getByRole('heading', { name: '配置' })).toBeVisible();
  await expect(screen.getByRole('link', { name: '聊天' })).toBeVisible();
});

// ── 小工具 ─────────────────────────────────────────────────────────────────

/** 服务端那个插件的启用态（ListPlugins 的 state 字符串；没有就是 undefined）。 */
async function pluginStateOf(pluginId: string): Promise<string | undefined> {
  const listed = await adminRpc<{ plugins?: Array<{ id?: string; state?: string }> }>('ListPlugins');
  const row = (listed.plugins ?? []).find((plugin) => plugin.id === pluginId);
  return row?.state;
}

/** 把插件状态放回用例开始前那一个（收尾用；恢复不了就算了）。 */
async function restorePluginState(pluginId: string, state: string | undefined): Promise<void> {
  if (!state) return;
  const wire = state === 'off' ? 'PLUGIN_STATE_OFF' : 'PLUGIN_STATE_ACTIVE';
  await adminRpc('SetPluginState', { pluginId, state: wire }).catch(() => {});
}

/** ListConfig 里的配置项键（整套用例共用一份库，这里只查清单，不写配置）。 */
async function listConfigKeys(): Promise<string[]> {
  const listed = await adminRpc<{ items?: Array<{ key?: string }> }>('ListConfig');
  return (listed.items ?? []).map((item) => String(item.key ?? '')).filter((key) => key.length > 0);
}

/** 网关日志（`e2e/.e2e/logs/app.log`）：审计断言用它，没有这个文件就当空串。 */
function serverLogText(): string {
  try {
    return readFileSync(
      fileURLToPath(new URL('../.e2e/logs/app.log', import.meta.url)),
      'utf8',
    );
  } catch {
    return '';
  }
}

/** 静等一小会儿（只用于「停止之后不该再冒出增量」这种否定断言）。 */
async function quietWait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

