// tests/panel-chat.e2e.ts — 阶段 6 内置聊天窗口的黑盒端到端验收（真浏览器 + 本地网关）。
//
// 契约（阶段 6 任务书 + `go/internal/agentchat` 的真实实现）：
//   * 后端 `POST /admin/chat/stream`（管理员 bearer）：请求 `{model, messages, maxSteps?}`，
//     SSE 事件 `start|text_delta|reasoning_delta|tool_call|tool_result|step|finish|error`；
//     tool_call 的 data 是 `{toolCallId, toolName, args}`，tool_result 是
//     `{toolCallId, toolName, result, isError}`，finish 是 `{reason, usage}`。
//   * 工具调用走网关自己的 `/mcp/{server}` 真入口（MCP 上游收到的请求经那条路注入账号
//     密钥），模型面向的工具名是 `mcp__<server>__<tool>`。
//   * 内置插件工具走 agentkit/files：`create_plugin` 建目录、写入必填
//     `manifest.json`（`manifest.id` 须等于 `plugin_id`、`api` 为 `^1`）并锁定工具集，
//     `plugin_fs_write`/`plugin_fs_list`/`plugin_fs_read`/`plugin_fs_edit`/
//     `plugin_fs_grep` 都带 `plugin_id` 选根，`plugin_reload` 也只认
//     `plugin_id`；旧名 `plugin_write_file`/`plugin_read_file` 与从未上线的
//     `plugin_fs_upload` 不再注册。
//   * 前端聊天页（侧栏 `聊天`，标题 `聊天`）：模型下拉 `aria-label="聊天模型"`（选项来自
//     已发布模型）、输入框 `输入消息`、`发送`、流式时 `停止`、未选模型时输入禁用、错误
//     文本 + `重试`、工具卡显示工具名/参数/结果、`/compact` 走压缩接口并替换 thread。
//     文本 + `重试`、工具卡显示工具名/参数/结果、`/compact` 走压缩接口并替换 thread。
//   * 会话落盘在 `<dataDir>/chats/<id>.jsonl`（pi 风格 JSONL：首行 session/version=3/id，
//     之后 model_change/session_info/message 条目）；关闭会话移到 `chats/archive/` 不删。
//   * 会话标签铅笔按钮（`重命名会话`）/双击进入重命名，输入框 `会话标题` 回车保存、
//     空标题报 `标题不能为空` 且不保存；`恢复会话` 按钮展开 `历史会话` 对话框（无历史时
//     显示 `还没有历史会话`），点一条恢复该会话并可继续对话。
//   * 聊天没有开关：ListConfig 里没有 `AGENT_CHAT_ENABLED` 这一类项，导航始终出现。
//
// 假上游一律在测试进程内（`startFakeChatModel` 可编程回话、`startFakeChatMcp` 说
// JSON-RPC），地址由用例填进平台行 / MCP 服务器行；凭据全是编造的合成样例
// （sk-TESTONLY…，标 privacy:allow），响应正文里不许出现它们。
//
// 每个用例自己收尾：删发布模型与平台、删 MCP 服务器（连带账号凭据）、关假上游、删
// 临时插件目录。共享一份库，用例串行跑。
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import { adminRpc, dataDir, dropQuietly, publishedModel, waitUntil } from './panel.ts';
import { clearConfigKey, gatewayRequest, setConfigValue } from './panel-web-tools.ts';
import { clearWebSearchConfigQuietly, setEnabledWebToolProviders, startFakeSearxngSource } from './panel-web-search.ts';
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
  clearChatEffectiveOverrideQuietly,
  dropMcpServerQuietly,
  expandToolCard,
  expandProcessPanel,
  frameJson,
  processPanelExpanded,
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

/** 临时插件目录的绝对位置（数据目录扫描根副本 `plugin-root/<dir>`，用例里真的往磁盘写，finally 删掉；网关的 FACADE_PLUGINS_DIR 已指过去）。惰性求值：marker 在收集期还不存在，dataDir() 只能在用例执行时读。 */
function pluginProbeDir(): string {
  return join(dataDir(), 'plugin-root', CHAT_PLUGIN_PROBE_DIR);
}
/** 写进去的合成源码（不含任何真实凭据）。 */
const PLUGIN_PROBE_SOURCE = 'export const e2eChatProbe = "e2e-chat-probe-marker";\n';
/** create_plugin 的 manifest 里给的 label：只应出现在落盘的 manifest.json 与读回它的工具结果里。 */
const CHAT_PROBE_MANIFEST_LABEL = 'e2e-chat-probe-manifest-label';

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
  await clearChatEffectiveOverrideQuietly(options.platformId);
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

/** GET /admin/chat/sessions/{id} 详情（真实入口）。 */
async function getChatSessionDetail(
  id: string,
): Promise<{ id: string; title?: string; messages?: Array<{ role?: string; content?: unknown }> }> {
  const reply = await gatewayRequest({
    path: `/admin/chat/sessions/${id}`,
    method: 'GET',
    headers: { authorization: adminAuthorization() },
  });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as {
    id: string;
    title?: string;
    messages?: Array<{ role?: string; content?: unknown }>;
  };
}

/**
 * 把服务端现有的全部会话归档掉（真实 close 入口）。
 * 整套用例共享一份库，前面的用例会留下会话；重命名/resume 用例需要一个
 * 已知干净的列表（铅笔按钮不被别的标签干扰、历史列表的空态才成立），
 * 所以开场先把存量会话归档，再进页面。这不是页面操作本身的断言。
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

/** pi 风格 JSONL 的一行（只 modeled 用例要断言的格子）。 */
interface PiJsonlEntry {
  type?: string;
  version?: number;
  id?: string;
  timestamp?: string;
  cwd?: string;
  parentId?: string | null;
  name?: string;
  modelId?: string;
  message?: { role?: string; content?: string | Array<{ type?: string; text?: string }> };
}

/** 把一整份 JSONL 解开（任一行不是 JSON 就直接红，免得断言落在原始字符串上）。 */
function parsePiJsonl(raw: string): PiJsonlEntry[] {
  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  expect(lines.length).toBeGreaterThanOrEqual(3);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as PiJsonlEntry;
    } catch {
      throw new Error(`JSONL 第 ${index + 1} 行不是合法 JSON：${line.slice(0, 200)}`);
    }
  });
}

/**
 * 钉住「落盘文件是 pi 风格 JSONL」（commit 67c7937 的当前实现）：
 * 首行是 type=session/version=3/id 的会话头，其后是 model_change 与
 * message 条目、parentId 链条相接；标题则落在 session_info 的 name 里
 * （给了期望标题才查，没重命名过的会话没有 session_info 行）。
 */
function expectPiJsonl(raw: string, sessionId: string, markers: string[], sessionInfoName?: string): void {
  const entries = parsePiJsonl(raw);
  const header = entries[0]!;
  expect(header.type).toBe('session');
  expect(header.version).toBe(3);
  expect(header.id).toBe(sessionId);
  expect(typeof header.timestamp).toBe('string');
  expect((header.timestamp ?? '').length).toBeGreaterThan(0);
  expect(typeof header.cwd).toBe('string');

  const body = entries.slice(1);
  for (const entry of body) {
    expect(typeof entry.id, '会话头之后的每行都应带条目 id').toBe('string');
    expect((entry.id ?? '').length).toBeGreaterThan(0);
  }
  for (let i = 1; i < body.length; i += 1) {
    expect(body[i]!.parentId, `第 ${i + 1} 行应链回上一行`).toBe(body[i - 1]!.id);
  }
  const types = body.map((entry) => entry.type);
  expect(types).toContain('message');
  const messageTexts = body
    .filter((entry) => entry.type === 'message')
    .flatMap((entry) => {
      const content = entry.message?.content;
      if (typeof content === 'string') return [content];
      return (content ?? []).map((part) => part.text ?? '');
    })
    .join('\n');
  for (const marker of markers) {
    expect(messageTexts, `消息条目里应有「${marker}」`).toContain(marker);
  }
  if (sessionInfoName !== undefined) {
    const names = body.filter((entry) => entry.type === 'session_info').map((entry) => entry.name);
    expect(names[names.length - 1], '最后一条 session_info 应是新标题').toBe(sessionInfoName);
  }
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

    await archiveAllChatSessions();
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
  const model = await startFakeChatModel(async (turn) => {
    if (turn.index === 0) {
      return {
        kind: 'tool',
        text: '我先查一下。',
        reasoning: '推理E2E：用户想要 ping-e2e',
        calls: [mcpToolCall()],
        usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
      };
    }
    // 第二轮故意停顿：这期间消息还在 running，过程面板应展开着（结束后才折叠）。
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return { kind: 'text', text: '最终回答：工具说 echo:ping-e2e' };
  });
  const mcp = await startFakeChatMcp();
  try {
    await seedChatModel({
      modelId: MODEL_ID,
      platformId: PLATFORM_ID,
      upstreamBase: model.base,
      mcp: { serverId: CHAT_MCP_SERVER, url: mcp.url },
    });

    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '请用工具查 ping');

    // 运行中（第二轮停顿窗口）：过程面板展开，推理与工具名都可见。
    await waitUntil(async () => (await processPanelExpanded(browser)) === true);
    await waitUntil(async () => {
      const text = await pageText(browser);
      return text.includes('推理E2E：用户想要 ping-e2e') && text.includes(CHAT_MCP_TOOL_NAME);
    });

    // 结束后：最终回答出现，过程面板自动折叠，推理与工具卡内容从页面上收起
    //（只保留用户消息、面板标题与最后的文本报告）。
    await waitUntil(async () => (await pageText(browser)).includes('最终回答：工具说 echo:ping-e2e'));
    await waitUntil(async () => (await processPanelExpanded(browser)) === false);
    const collapsedText = await pageText(browser);
    expect(collapsedText).not.toContain('推理E2E：用户想要 ping-e2e');
    expect(collapsedText).not.toContain(CHAT_MCP_TOOL_NAME);
    expect(collapsedText).toContain('请用工具查 ping');

    // 点过程面板标题展开：推理与工具卡再现；工具卡仍是默认折叠的 details，
    // 再点开它核参数/结果真的在页面上。
    await expandProcessPanel(screen);
    await waitUntil(async () => (await processPanelExpanded(browser)) === true);
    expect(await toolCardOpen(browser, CHAT_MCP_TOOL_NAME)).toBe(false);
    await expandToolCard(screen, CHAT_MCP_TOOL_NAME);
    await waitUntil(async () => toolCardOpen(browser, CHAT_MCP_TOOL_NAME));
    await waitUntil(async () => {
      const text = await pageText(browser);
      return (
        text.includes('推理E2E：用户想要 ping-e2e') &&
        text.includes(CHAT_MCP_TOOL_NAME) &&
        text.includes('ping-e2e') &&
        text.includes('echo:ping-e2e')
      );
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

// ── 4. 内置插件工具（create_plugin + plugin_fs_* + plugin_reload） ─────────

test('聊天内置插件工具：create_plugin 建目录锁定文件工具集，plugin_fs_write/list/read/edit/grep 真落盘，plugin_reload 只认 plugin_id', async ({ app, screen, browser }) => {
  const probePluginId = CHAT_PLUGIN_PROBE_DIR;
  const editedProbeSource = PLUGIN_PROBE_SOURCE.replace('e2e-chat-probe-marker', 'e2e-chat-probe-edited');
  const model = await startFakeChatModel((turn) => {
    switch (turn.index) {
      case 0:
        return {
          kind: 'tool',
          text: '建一个插件目录。',
          calls: [
            { id: 'call_e2e_create', name: 'create_plugin', args: { plugin_id: probePluginId, manifest: { id: probePluginId, api: '^1', label: CHAT_PROBE_MANIFEST_LABEL } } },
          ],
        };
      case 1:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_write', name: 'plugin_fs_write', args: { plugin_id: probePluginId, path: 'probe.ts', content: PLUGIN_PROBE_SOURCE } },
          ],
        };
      case 2:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_list', name: 'plugin_fs_list', args: { plugin_id: probePluginId, path: '.' } },
          ],
        };
      // 同一回合两次读：前端硬编码 maxSteps=8，多拆一回合工具就会吃掉最终回答那一步。
      case 3:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_read_manifest', name: 'plugin_fs_read', args: { plugin_id: probePluginId, path: 'manifest.json' } },
            { id: 'call_e2e_read', name: 'plugin_fs_read', args: { plugin_id: probePluginId, path: 'probe.ts' } },
          ],
        };
      case 4:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_edit', name: 'plugin_fs_edit', args: { plugin_id: probePluginId, path: 'probe.ts', edits: [{ old: 'e2e-chat-probe-marker', new: 'e2e-chat-probe-edited' }] } },
          ],
        };
      case 5:
        return {
          kind: 'tool',
          calls: [
            { id: 'call_e2e_grep', name: 'plugin_fs_grep', args: { plugin_id: probePluginId, pattern: 'e2e-chat-probe-edited', literal: true } },
          ],
        };
      case 6:
        return {
          kind: 'tool',
          calls: [{ id: 'call_e2e_reload', name: 'plugin_reload', args: { plugin_id: 'qiniu' } }],
        };
      default:
        return { kind: 'text', text: '插件工具都跑完了' };
    }
  });
  // 被 reload 的那个插件必须是启用态（关着的插件 Reload 会直接拒绝）。
  const beforeState = await pluginStateOf('qiniu');
  try {
    await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_ACTIVE' });
    // 目录由 create_plugin 建（用例不预建）：预建会让 create_plugin 按重复 id 拒绝。
    rmSync(pluginProbeDir(), { recursive: true, force: true });
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });

    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, '把插件探针跑一遍');

    // 结束后过程面板自动折叠：工具卡都收在面板里（只留面板标题与最终回答），
    // 先断言折叠，再点标题展开，逐个点开卡片核结果——list 的文件名、read/edit/grep
    // 的标记与 reload 的插件快照都在折叠体里。
    await waitUntil(async () => (await pageText(browser)).includes('插件工具都跑完了'));
    await waitUntil(async () => (await processPanelExpanded(browser)) === false);
    await expandProcessPanel(screen);
    await waitUntil(async () => (await processPanelExpanded(browser)) === true);
    for (const name of ['create_plugin', 'plugin_fs_write', 'plugin_fs_list', 'plugin_fs_read', 'plugin_fs_edit', 'plugin_fs_grep', 'plugin_reload']) {
      expect(await toolCardOpen(browser, name), `${name} 工具卡初始应折叠`).toBe(false);
      if (name === 'plugin_fs_read') {
        // 两次 plugin_fs_read（manifest.json 与 probe.ts）各一张卡，按名点会撞多张，逐张点开。
        await screen.getByText(name, { exact: true }).nth(0).click();
        await screen.getByText(name, { exact: true }).nth(1).click();
      } else {
        await expandToolCard(screen, name);
      }
      await waitUntil(async () => toolCardOpen(browser, name));
    }
    await waitUntil(async () => {
      const text = await pageText(browser);
      return (
        text.includes('create_plugin') &&
        text.includes('plugin_fs_write') &&
        text.includes('plugin_fs_list') &&
        text.includes('plugin_fs_read') &&
        text.includes('plugin_fs_edit') &&
        text.includes('plugin_fs_grep') &&
        text.includes('plugin_reload') &&
        text.includes('probe.ts') &&
        text.includes('e2e-chat-probe-marker') &&
        text.includes('e2e-chat-probe-edited') &&
        text.includes(CHAT_PROBE_MANIFEST_LABEL) &&
        text.includes('qiniu')
      );
    });

    // 磁盘：文件真的经 plugin_fs_write/edit 落进 create_plugin 建的目录，
    // 内容是编辑后的那一份（不是模型给的原文，也不是用例自己写的）。
    await waitUntil(async () => {
      try {
        return readFileSync(join(pluginProbeDir(), 'probe.ts'), 'utf8') === editedProbeSource;
      } catch {
        return false;
      }
    });
    // 磁盘：create_plugin 应把必填 manifest 写成 manifest.json，id 等于 plugin_id、api 为 ^1，
    // 调用方给的其余字段原样保留。
    const manifestOnDisk = JSON.parse(readFileSync(join(pluginProbeDir(), 'manifest.json'), 'utf8')) as {
      id?: unknown;
      api?: unknown;
      label?: unknown;
    };
    expect(manifestOnDisk.id, 'manifest.json 的 id 应等于 create_plugin 的 plugin_id').toBe(probePluginId);
    expect(manifestOnDisk.api, 'manifest.json 的 api 应为 ^1').toBe('^1');
    expect(manifestOnDisk.label, 'manifest.json 应保留调用方给的 label 字段').toBe(CHAT_PROBE_MANIFEST_LABEL);
    // 模型看到的工具目录里确实有这组新插件工具，旧名与 upload 一个都不许有。
    const declaredTools = (model.hits[0]?.json?.tools ?? [])
      .map((tool) => tool.function?.name)
      .filter((name): name is string => typeof name === 'string');
    for (const name of ['create_plugin', 'plugin_fs_write', 'plugin_fs_list', 'plugin_fs_read', 'plugin_fs_edit', 'plugin_fs_grep', 'plugin_reload', 'plugin_update', 'account_test_inference']) {
      expect(declaredTools, `模型请求的 tools 里应有 ${name}`).toContain(name);
    }
    for (const gone of ['plugin_write_file', 'plugin_read_file', 'plugin_fs_upload']) {
      expect(declaredTools, `模型请求的 tools 里不该再有 ${gone}`).not.toContain(gone);
    }
    expect(model.hits.length).toBeGreaterThanOrEqual(8);
    // 第二轮起的每次模型请求里，历史中的工具调用参数都带着 plugin_id 选根键。
    const laterArgs = JSON.stringify(model.hits.slice(1).map((hit) => hit.json?.messages ?? []));
    expect(laterArgs, '历史工具调用参数应带 plugin_id 选根键').toContain('plugin_id');
    expect(laterArgs, '历史工具调用参数不该再出现旧的 pluginId 形参').not.toContain('pluginId');
    // manifest.json 真被 plugin_fs_read 读回并喂给了模型：只存在于 manifest.json 的 label
    // 应出现在后续请求的工具结果（tool 角色）里；create 的参数在 assistant 消息里，不算读回。
    const toolResultText = JSON.stringify(
      model.hits.slice(1).flatMap((hit) => (hit.json?.messages ?? []).filter((message) => message.role === 'tool')),
    );
    expect(toolResultText, '模型的工具结果应含 plugin_fs_read 读回的 manifest.json 内容').toContain(CHAT_PROBE_MANIFEST_LABEL);
    // 审计：插件工具的操作写进网关日志（不看日志就没有「谁写了什么」的痕迹）。
    const log = serverLogText();
    expect(log).toContain('agentchat plugin tool');
    expect(log).toContain('plugin_fs_write');
    expect(log).toContain('plugin_reload');
    expect(log).toContain('plugin_create');
  } finally {
    rmSync(pluginProbeDir(), { recursive: true, force: true });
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
    await archiveAllChatSessions();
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
    await archiveAllChatSessions();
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
    await archiveAllChatSessions();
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
    await archiveAllChatSessions();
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
    await setEnabledWebToolProviders(['searxng']);
    await setConfigValue('WEB_TOOLS_SEARXNG_URL', searxng.url);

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

test('聊天页新布局：输入框下方右侧工具条（模型/思考档位/上下文用量/发送）、Markdown 渲染、会话标签切换与服务端列表', async ({ app, screen, browser }) => {
  const MARKDOWN_TEXT =
    '前文 **加粗E2E标记** 后文 https://markdown.example.com/e2e-link\n\n| 列一E2E | 列二E2E |\n| --- | --- |\n| 格一E2E | 格二E2E |\n\n- 列表项E2E';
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
      effectiveEffortOptions: ['medium', 'max'],
      effectiveContextWindow: 1_000_000,
    });


    // 前置条件钉住：发布行旧字段为空，effective 是目录喂进去的档位与 1M 上下文。
    // 下面的下拉与上下文分母若从旧字段取，这里就该红，证明测的确实是 effective。
    const seeded = await publishedModel(MODEL_ID);
    expect(seeded?.effortOptions ?? []).toEqual([]);
    expect(seeded?.effective?.effortOptions).toEqual(['medium', 'max']);
    expect(seeded?.effective?.contextWindow).toBe(1_000_000);
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 思考档位下拉只在模型有可选档位时出现；档位来自 effective（旧字段为空），选 max，下一条请求必须带上它。
    await screen.getByLabel('思考档位').click();
    await screen.getByRole('option', { name: 'max', exact: true }).click();

    // 布局：输入框下方同一横排里有模型下拉、思考档位、上下文用量与发送钮。
    const layout = await browser.evaluate<{
      textareaBottom: number;
      modelTop: number;
      effortTop: number;
      sendTop: number;
      sendText: string;
      contextText: string;
      contextTop: number;
      modelMid: number;
      contextMid: number;
    }>(`(() => {
      const rect = (el) => (el ? el.getBoundingClientRect() : null);
      const byLabel = (label) => document.querySelector('[aria-label="' + label + '"]');
      const ta = rect(byLabel('输入消息'));
      const model = rect(byLabel('聊天模型'));
      const effort = rect(byLabel('思考档位'));
      const sendEl = byLabel('发送');
      const send = rect(sendEl);
      const contextEl = document.querySelector('[aria-label="上下文"]');
      const ctx = rect(contextEl);
      return {
        textareaBottom: ta ? ta.bottom : -1,
        modelTop: model ? model.top : -1,
        effortTop: effort ? effort.top : -1,
        sendTop: send ? send.top : -1,
        sendText: sendEl ? (sendEl.textContent ?? '') : '',
        contextText: contextEl ? (contextEl.textContent ?? '') : '',
        contextTop: ctx ? ctx.top : -1,
        modelMid: model ? (model.top + model.bottom) / 2 : -1,
        contextMid: ctx ? (ctx.top + ctx.bottom) / 2 : -1,
      };
    })()`);
    expect(layout.modelTop).toBeGreaterThanOrEqual(layout.textareaBottom - 4);
    expect(Math.abs(layout.modelTop - layout.sendTop)).toBeLessThanOrEqual(8);
    expect(Math.abs(layout.modelTop - layout.effortTop)).toBeLessThanOrEqual(8);
    expect(Math.abs(layout.modelMid - layout.contextMid)).toBeLessThanOrEqual(8);
    // 上下文是「已用/上限」紧凑形式，分母由 effective.contextWindow=1M 决定，不是旧的字符数文案。
    expect(layout.contextText.trim()).toMatch(/^\d+(\.\d+)?[KM]?\/(1M|\d+[KM])$/);
    expect(layout.contextText.trim().endsWith('/1M')).toBe(true);
    // 发送是图标按钮：仍按 aria-label「发送」可达，但按钮内没有「发送」文字。
    expect(layout.sendText.trim()).toBe('');
    await expect(screen.getByRole('button', { name: '发送' })).toBeVisible();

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
    // GFM 真渲染：表格变成 <table>/<th>/<td>，裸 URL 自动成链接且在新窗口打开。
    const gfm = await browser.evaluate<{
      headers: string;
      cells: string;
      tableCount: number;
      linkHref: string;
      linkTarget: string;
    }>(`(() => {
      const link = document.querySelector('a[href="https://markdown.example.com/e2e-link"]');
      return {
        headers: [...document.querySelectorAll('th')].map((el) => el.textContent ?? '').join('|'),
        cells: [...document.querySelectorAll('td')].map((el) => el.textContent ?? '').join('|'),
        tableCount: document.querySelectorAll('table').length,
        linkHref: link ? (link.getAttribute('href') ?? '') : '',
        linkTarget: link ? (link.getAttribute('target') ?? '') : '',
      };
    })()`);
    expect(gfm.tableCount).toBeGreaterThanOrEqual(1);
    expect(gfm.headers).toContain('列一E2E');
    expect(gfm.headers).toContain('列二E2E');
    expect(gfm.cells).toContain('格一E2E');
    expect(gfm.cells).toContain('格二E2E');
    expect(gfm.linkHref).toBe('https://markdown.example.com/e2e-link');
    expect(gfm.linkTarget).toBe('_blank');
    expect(model.hits[0]?.json?.reasoning_effort).toBe('max');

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

// ── 7c. 会话重命名与历史恢复（resume）────────────────────────────────────────

test('聊天会话重命名：铅笔入口回车保存新标题，空标题被拦下不保存，列表/详情/落盘/刷新后都保留新标题', async ({ app, screen, browser }) => {
  const ORIGINAL_TITLE = '原标题会话的问题E2E';
  const NEW_TITLE = '新标题E2E会话';
  const model = await startFakeChatModel(() => ({ kind: 'text', text: '原会话回答E2E' }));
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    // 干净列表开场：铅笔按钮只属于本用例这条会话（存量会话先归档走真实 close 入口）。
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);
    await sendChatMessage(screen, ORIGINAL_TITLE);
    await waitUntil(async () => (await pageText(browser)).includes('原会话回答E2E'));
    // 落盘后标签以首条用户消息为标题（还没有 session_info，标题是派生的）。
    await expect(screen.getByRole('tab', { name: ORIGINAL_TITLE })).toBeVisible();

    const listed = await listChatSessions();
    const session = listed.find((item) => item.title === ORIGINAL_TITLE);
    expect(session, '服务端列表应有这条刚落盘的会话').toBeTruthy();

    // 铅笔按钮（aria-label「重命名会话」）进入编辑态后，输入框里先是原标题。
    await screen.getByRole('button', { name: '重命名会话' }).click();
    const titleInput = screen.getByLabel('会话标题');
    await expect(titleInput).toBeVisible();
    await expect(titleInput).toHaveValue(ORIGINAL_TITLE);

    // 空标题（全空格）回车：显示「标题不能为空」，编辑态不退出，服务端标题不变。
    await titleInput.fill('   ');
    await titleInput.press('Enter');
    await expect(screen.getByText('标题不能为空', { exact: true })).toBeVisible();
    await expect(titleInput).toBeVisible();
    const stillOriginal = (await listChatSessions()).find((item) => item.id === session!.id);
    expect(stillOriginal?.title, '空标题不该被保存到服务端').toBe(ORIGINAL_TITLE);
    const detailBefore = await getChatSessionDetail(session!.id);
    expect(JSON.stringify(detailBefore.messages ?? [])).toContain('原会话回答E2E');

    // 输入新标题回车保存：标签换成新标题、旧标签消失、错误条消除。
    await titleInput.fill(NEW_TITLE);
    await titleInput.press('Enter');
    await expect(screen.getByRole('tab', { name: NEW_TITLE })).toBeVisible();
    await expect(screen.getByRole('tab', { name: ORIGINAL_TITLE })).toHaveCount(0);
    await expect(screen.getByText('标题不能为空', { exact: true })).toHaveCount(0);

    // 服务端：列表与详情都是新标题（rename 落在 session_info 里，详情的 title 直接回新值）。
    const renamed = (await listChatSessions()).find((item) => item.id === session!.id);
    expect(renamed?.title, 'GET /admin/chat/sessions 应持久化新标题').toBe(NEW_TITLE);
    const detail = await getChatSessionDetail(session!.id);
    expect(detail.title, 'GET /admin/chat/sessions/{id} 应回新标题').toBe(NEW_TITLE);
    expect(JSON.stringify(detail.messages ?? [])).toContain('原会话回答E2E');

    // 磁盘：<dataDir>/chats/<id>.jsonl 的最后一条 session_info 就是新标题。
    const sessionFile = `${dataDir()}/chats/${session!.id}.jsonl`;
    await waitUntil(async () => existsSync(sessionFile));
    expectPiJsonl(readFileSync(sessionFile, 'utf8'), session!.id, [ORIGINAL_TITLE, '原会话回答E2E'], NEW_TITLE);

    // 刷新页面：标签仍是新标题，服务端列表也还是新标题（不是只在内存里改了个名）。
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    await expect(screen.getByRole('tab', { name: NEW_TITLE })).toBeVisible();
    const afterReload = (await listChatSessions()).find((item) => item.id === session!.id);
    expect(afterReload?.title).toBe(NEW_TITLE);
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

test('聊天会话恢复（resume）：无历史时显示空态，恢复另一条历史会话后窗口换回其内容并可继续对话', async ({ app, screen, browser }) => {
  const TITLE_A = '恢复甲会话的问题E2E';
  const TITLE_B = '恢复乙会话的问题E2E';
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'text', text: '恢复甲回答E2E' }
      : turn.index === 1
        ? { kind: 'text', text: '恢复乙回答E2E' }
        : { kind: 'text', text: '恢复后继续回答E2E' },
  );
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    // 干净开场：先断言「没有历史」的空态，存量会话要先归档（走真实 close 入口）。
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 无历史：点「恢复会话」，历史对话框显示空态文案而不是空白或报错。
    await screen.getByRole('button', { name: '恢复会话' }).click();
    const dialog = screen.getByRole('dialog', { name: '历史会话' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('还没有历史会话', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '关闭当前会话' }).click();
    await expect(screen.getByRole('dialog', { name: '历史会话' })).toHaveCount(0);

    // 造甲、乙两条已落盘会话，最后停在空白新会话上。
    await sendChatMessage(screen, TITLE_A);
    await waitUntil(async () => (await pageText(browser)).includes('恢复甲回答E2E'));
    await screen.getByRole('button', { name: '新对话' }).click();
    await sendChatMessage(screen, TITLE_B);
    await waitUntil(async () => (await pageText(browser)).includes('恢复乙回答E2E'));
    await screen.getByRole('button', { name: '新对话' }).click();
    await waitUntil(async () => !(await pageText(browser)).includes('恢复甲回答E2E'));
    expect(await pageText(browser)).not.toContain('恢复乙回答E2E');

    // 打开历史列表：两条都在对话框里（作用域到 dialog，避免和会话标签撞名）。
    await screen.getByRole('button', { name: '恢复会话' }).click();
    const history = screen.getByRole('dialog', { name: '历史会话' });
    await expect(history).toBeVisible();
    await expect(history.getByText(TITLE_A, { exact: true })).toBeVisible();
    await expect(history.getByText(TITLE_B, { exact: true })).toBeVisible();

    // 点甲那一行：对话框关掉，窗口换回甲会话的完整内容，乙的内容不在眼前。
    await history.getByText(TITLE_A, { exact: true }).click();
    await waitUntil(async () => (await pageText(browser)).includes('恢复甲回答E2E'));
    expect(await pageText(browser)).toContain(TITLE_A);
    expect(await pageText(browser)).not.toContain('恢复乙回答E2E');
    await expect(screen.getByRole('dialog', { name: '历史会话' })).toHaveCount(0);

    // 恢复后可继续聊：追问得到回答，且这次请求带着甲会话的历史（不是另起一条空会话）。
    await sendChatMessage(screen, '恢复后的追问E2E');
    await waitUntil(async () => (await pageText(browser)).includes('恢复后继续回答E2E'));
    expect(model.hits).toHaveLength(3);
    const resumedHit = JSON.stringify(model.hits[2]?.json?.messages ?? []);
    expect(resumedHit).toContain(TITLE_A);
    expect(resumedHit).toContain('恢复后的追问E2E');

    // 服务端甲会话详情里多了这一轮（继续聊是写回同一条会话，不是新开一条）。
    const listed = await listChatSessions();
    const sessionA = listed.find((item) => item.title === TITLE_A);
    expect(sessionA, '服务端列表应有甲会话').toBeTruthy();
    const detailA = await getChatSessionDetail(sessionA!.id);
    expect(JSON.stringify(detailA.messages ?? [])).toContain('恢复后的追问E2E');
    expect(JSON.stringify(detailA.messages ?? [])).toContain('恢复后继续回答E2E');
  } finally {
    await cleanupSeed({ modelId: MODEL_ID, platformId: PLATFORM_ID, mcp: false });
    await model.close();
  }
});

test('聊天页关闭会话：归档不删除、列表与详情都消失、自动跳回上一个停留会话，未落盘的新会话关掉不报错', async ({ app, screen, browser }) => {
  const model = await startFakeChatModel((turn) =>
    turn.index === 0
      ? { kind: 'text', text: '甲回答E2E' }
      : turn.index === 1
        ? { kind: 'text', text: '乙回答E2E' }
        : { kind: 'text', text: '丙回答E2E' },
  );
  try {
    await seedChatModel({ modelId: MODEL_ID, platformId: PLATFORM_ID, upstreamBase: model.base });
    await archiveAllChatSessions();
    await app.open();
    await openChatPage(screen, browser);
    await chooseChatModel(screen, browser, MODEL_ID);

    // 甲、乙两个已落盘会话：乙是停留过的最后一个。
    await sendChatMessage(screen, '甲会话的问题E2E');
    await waitUntil(async () => (await pageText(browser)).includes('甲回答E2E'));
    await screen.getByRole('button', { name: '新对话' }).click();
    await sendChatMessage(screen, '乙会话的问题E2E');
    await waitUntil(async () => (await pageText(browser)).includes('乙回答E2E'));
    await expect(screen.getByRole('tab', { name: '乙会话的问题E2E' })).toBeVisible();

    const before = await listChatSessions();
    const sessionA = before.find((s) => s.title === '甲会话的问题E2E');
    const sessionB = before.find((s) => s.title === '乙会话的问题E2E');
    expect(sessionA, '服务端列表应有甲会话').toBeTruthy();
    expect(sessionB, '服务端列表应有乙会话').toBeTruthy();
    expect(sessionA!.id).not.toBe(sessionB!.id);

    // 点「关闭当前会话」：自动跳回上一个停留会话（甲），页面显示甲内容、乙内容不在眼前。
    await screen.getByRole('button', { name: '关闭当前会话' }).click();
    await waitUntil(async () => (await pageText(browser)).includes('甲回答E2E'));
    expect(await pageText(browser)).not.toContain('乙回答E2E');
    await expect(screen.getByRole('tab', { name: '乙会话的问题E2E' })).toHaveCount(0);
    await expect(screen.getByRole('tab', { name: '甲会话的问题E2E' })).toBeVisible();

    // 服务端：乙不在列表、详情 404；磁盘：文件进了 chats/archive（没删），原位已移走。
    const afterCloseB = await listChatSessions();
    expect(afterCloseB.map((s) => s.id)).not.toContain(sessionB!.id);
    expect(afterCloseB.map((s) => s.id)).toContain(sessionA!.id);
    const detailB = await gatewayRequest({
      path: `/admin/chat/sessions/${sessionB!.id}`,
      method: 'GET',
      headers: { authorization: adminAuthorization() },
    });
    expect(detailB.status).toBe(404);
    const archiveB = `${dataDir()}/chats/archive/${sessionB!.id}.jsonl`;
    await waitUntil(async () => existsSync(archiveB));
    // 归档文件是 pi 风格 JSONL：首行 session/version=3/id，其后 model_change+message，
    // 消息条目里是乙会话的完整对话（不是旧的单行 .json 记录，旧路径也确实不存在）。
    expectPiJsonl(readFileSync(archiveB, 'utf8'), sessionB!.id, ['乙会话的问题E2E', '乙回答E2E']);
    expect(existsSync(`${dataDir()}/chats/${sessionB!.id}.jsonl`)).toBe(false);
    expect(existsSync(`${dataDir()}/chats/${sessionB!.id}.json`)).toBe(false);
    expect(existsSync(`${dataDir()}/chats/archive/${sessionB!.id}.json`)).toBe(false);
    // 再关甲：没有上一个会话了，落到空白新会话，页面不再显示甲，甲也进归档。
    await screen.getByRole('button', { name: '关闭当前会话' }).click();
    await waitUntil(async () => !(await pageText(browser)).includes('甲回答E2E'));
    const afterCloseA = await listChatSessions();
    expect(afterCloseA.map((s) => s.id)).not.toContain(sessionA!.id);
    const archiveA = `${dataDir()}/chats/archive/${sessionA!.id}.jsonl`;
    await waitUntil(async () => existsSync(archiveA));
    expectPiJsonl(readFileSync(archiveA, 'utf8'), sessionA!.id, ['甲会话的问题E2E', '甲回答E2E']);
    expect(existsSync(`${dataDir()}/chats/${sessionA!.id}.jsonl`)).toBe(false);
    expect(existsSync(`${dataDir()}/chats/archive/${sessionA!.id}.json`)).toBe(false);
    // 关闭未落盘的新会话不报错：当前是空白临时会话（不在服务端列表里），
    // 点关闭只换一个新会话，没有错误条，页面仍可正常对话。
    await screen.getByRole('button', { name: '关闭当前会话' }).click();
    await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
    const errorCount = await browser.evaluate<number>(
      "document.querySelectorAll('[data-testid=\"chat-session-error\"]').length",
    );
    expect(errorCount, '关闭未落盘会话不该留下会话错误条').toBe(0);
    await sendChatMessage(screen, '丙会话的问题E2E');
    await waitUntil(async () => (await pageText(browser)).includes('丙回答E2E'));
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

