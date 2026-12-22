// tests/panel-chat.ts — 阶段 6 内置聊天窗口 e2e 的共用零件（不是测试文件：文件名不带 .e2e）。
//
// 三件事：
//   * 一台**可编程的假模型上游**：按用例给的脚本回话（SSE 文本、工具调用、错误、
//     拖住不答），并把收到的每个请求（头、体、是否被中途断开）记下来；
//   * 一台**假 MCP 上游**：说现代 JSON-RPC（tools/list、tools/call），供聊天后端经
//     网关自己的 `/mcp/{server}` 真入口调用；
//   * 把「已发布模型 → 假模型目标」和「MCP 服务器行 → 假 MCP」铺进库里，再进聊天页。
//
// 约定：这个文件里没有一条出机器的请求。假模型与假 MCP 都 listen(0) 在 127.0.0.1，
// 地址由用例填进平台行 / MCP 服务器行。凭据全是编造的合成样例（sk-TESTONLY…）。
//
// 聊天后端（`go/internal/agentchat`）与前端的黑盒契约见阶段 6 任务书：
//   模型面向的 MCP 工具名是 `mcp__<server>__<tool>`（非字母数字换成 `_`）。
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect } from 'e2e';
import type { Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  login,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { BASE, adminToken } from './paths.ts';

/** 聊天流的真实入口（管理员 bearer 闸门）。 */
export const CHAT_PATH = '/admin/chat/stream';
/** 上下文压缩的真实入口。 */
export const COMPACT_PATH = '/admin/chat/compact';

/** 平台行上那把模型 key —— 编造的样例，只用来证明它真的被带到了上游。 */
export const CHAT_MODEL_KEY = 'sk-TESTONLY-CHAT-MODEL-KEY'; // privacy:allow — 编造的样例
/** MCP 服务器账号上那把 key —— 编造的样例，网关要把它注入到 MCP 上游的头上。 */
export const CHAT_MCP_KEY = 'sk-TESTONLY-CHAT-MCP-KEY'; // privacy:allow — 编造的样例

/** 假上游那一侧的模型名（发布名的目标）。 */
export const CHAT_UPSTREAM_MODEL = 'e2e-chat-upstream-model';
/** 发布模型在下拉里的显示名（seedChatModel 与选模型辅助共用）。 */
export const CHAT_MODEL_DISPLAY_NAME = 'E2E 聊天模型';

/** MCP 服务器 id：假上游登记在它名下（`/mcp/<id>` 就是网关的真入口）。 */
export const CHAT_MCP_SERVER = 'e2e-chat-mcp';
/** 假 MCP 上游报的工具名。 */
export const CHAT_MCP_TOOL = 'echo';
/**
 * 模型面向的 MCP 工具名：`mcp__<server>__<tool>`，段里的非字母数字换成 `_`
 * （服务器 id 里的 `-` → `_`）。用例断言的正是这个名字出现在模型请求的 tools 里。
 */
export const CHAT_MCP_TOOL_NAME = `mcp__${CHAT_MCP_SERVER.replace(/[^A-Za-z0-9_]/g, '_')}__${CHAT_MCP_TOOL}`;

/** 用例写进 plugins/ 的临时插件目录（收尾必须删掉）。 */
export const CHAT_PLUGIN_PROBE_DIR = 'e2e-chat-probe';

// ── 假模型上游 ─────────────────────────────────────────────────────────────

/** 假模型上游收到的一次请求。 */
export interface ChatHit {
  method: string;
  /** 路径（不含查询串）：聊天方言是 `/v1/chat/completions`。 */
  path: string;
  headers: Record<string, string>;
  /** 原始请求体。 */
  body: string;
  /** 解析出来的请求体（不是 JSON 就是 null）。 */
  json: ChatBody | null;
  /** 客户端在答复写完之前断了连接（停止生成、页面关掉）。 */
  aborted: boolean;
  /** 这次答复有没有正常收尾。 */
  finished: boolean;
}

/** 聊天方言请求体里用例要用到的几格（其余的留着宽）。 */
export interface ChatBody {
  model?: string;
  stream?: boolean;
  messages?: Array<{
    role?: string;
    content?: unknown;
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
    tool_call_id?: string;
  }>;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
  [key: string]: unknown;
}

/** 一次答复的脚本。`index` 是这台假上游收到的第几个模型请求（0 起）。 */
export interface ChatTurn {
  hit: ChatHit;
  index: number;
  body: ChatBody;
}

export interface ChatUsageWire {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/** 用例给假上游的答复脚本：返回什么就照什么答。 */
export type ChatReply =
  /** 文本（流式分块；`stream:false` 的请求答非流式 JSON）。 */
  | { kind: 'text'; text: string; reasoning?: string; usage?: ChatUsageWire; delayMs?: number }
  /** 文本 + 工具调用（第一轮让模型要点工具）。 */
  | {
      kind: 'tool';
      text?: string;
      reasoning?: string;
      calls: Array<{ id: string; name: string; args: unknown }>;
      usage?: ChatUsageWire;
    }
  /** 先吐一段文本，然后**拖住**不答，直到用例 `releaseAll()`（停止生成用）。 */
  | { kind: 'hold'; text: string; tail?: string }
  /** 非 2xx 的 JSON 错误答复（上游拒绝）。 */
  | { kind: 'json'; status: number; payload: unknown }
  /** 直接断开 TCP（不上状态码，模拟上游半路没了）。 */
  | { kind: 'destroy' };

export type ChatScript = (turn: ChatTurn) => ChatReply | Promise<ChatReply>;

export interface FakeChatModel {
  /** 平台行该填的基址（`http://127.0.0.1:<port>`，方言会再拼 `/v1/chat/completions`）。 */
  base: string;
  /** 收过的模型请求，按先后。 */
  hits: ChatHit[];
  /** 忘掉收过的请求。 */
  reset(): void;
  /** 放开所有被 `hold` 拖住的答复（收尾与停止生成用例用）。 */
  releaseAll(): void;
  close(): Promise<void>;
}

function normalizeHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function sseChunk(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** 一段流式 chat 补全的公共外壳（id/object/model 与方言解析只吃这几格）。 */
function chunkOf(delta: Record<string, unknown>, finish: string | null, usage?: ChatUsageWire): Record<string, unknown> {
  return {
    id: 'chatcmpl-e2e',
    object: 'chat.completion.chunk',
    model: CHAT_UPSTREAM_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

/** 非流式答复（压缩那一路可能用 stream:false 问模型）。 */
function jsonAnswer(res: ServerResponse, text: string, usage?: ChatUsageWire): void {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion',
      model: CHAT_UPSTREAM_MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      ...(usage ? { usage } : {}),
    }),
  );
}

/** 把一段文本切成几块（分块发是为了证明面板是逐块显示，不是等整段）。 */
function textChunks(text: string): string[] {
  const size = Math.max(1, Math.ceil(text.length / 3));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length > 0 ? out : [''];
}

/**
 * 起一台可编程的假模型上游。
 *
 * 只认 `POST` + `/v1/chat/completions`（其余路径 404 并记下来）。答复形状按
 * `ChatReply` 走；`stream:false` 的请求答非流式 JSON（压缩那一段很可能这样问）。
 */
export async function startFakeChatModel(script: ChatScript): Promise<FakeChatModel> {
  const hits: ChatHit[] = [];
  const gates = new Set<() => void>();
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed: ChatBody | null = null;
      try {
        parsed = body ? (JSON.parse(body) as ChatBody) : null;
      } catch {
        parsed = null;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const hit: ChatHit = {
        method: req.method ?? 'GET',
        path: url.pathname,
        headers: normalizeHeaders(req.headers),
        body,
        json: parsed,
        aborted: false,
        finished: false,
      };
      hits.push(hit);
      res.on('close', () => {
        if (!hit.finished) hit.aborted = true;
        // 客户端断了：标记这一条，写帧之前先看它（不再往死连接上写）。
      });
      if (hit.method !== 'POST' || !hit.path.endsWith('/chat/completions') || !parsed) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'e2e fake model expects POST chat/completions' }));
        return;
      }
      const index = hits.filter((item) => item.json !== null).length - 1;
      let reply: ChatReply;
      try {
        reply = await script({ hit, index, body: parsed });
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: `e2e fake model script failed: ${String(error)}` } }));
        return;
      }
      // 只有请求里真的要流（`stream: true`）才发 SSE；`stream` 缺席就是普通补全，
      // 要答非流式 JSON（前门与压缩那一路会这样问）。
      const streaming = parsed.stream === true;
      try {
        if (reply.kind === 'json') {
          res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(reply.payload));
          hit.finished = true;
          return;
        }
        if (reply.kind === 'destroy') {
          res.destroy();
          return;
        }
        if (!streaming) {
          const text = reply.kind === 'text' ? reply.text : '';
          jsonAnswer(res, text, reply.kind === 'text' ? reply.usage : undefined);
          hit.finished = true;
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        if (reply.kind === 'text') {
          if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
          if (reply.reasoning) sseChunk(res, chunkOf({ reasoning_content: reply.reasoning }, null));
          for (const piece of textChunks(reply.text)) {
            if (res.writableEnded || res.destroyed) return;
            sseChunk(res, chunkOf({ content: piece }, null));
          }
          sseChunk(res, chunkOf({}, 'stop', reply.usage));
          res.write('data: [DONE]\n\n');
          res.end();
          hit.finished = true;
          return;
        }
        if (reply.kind === 'tool') {
          if (reply.reasoning) sseChunk(res, chunkOf({ reasoning_content: reply.reasoning }, null));
          if (reply.text) sseChunk(res, chunkOf({ content: reply.text }, null));
          reply.calls.forEach((call, callIndex) => {
            sseChunk(
              res,
              chunkOf(
                {
                  tool_calls: [
                    {
                      index: callIndex,
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                },
                null,
              ),
            );
          });
          sseChunk(res, chunkOf({}, 'tool_calls', reply.usage));
          res.write('data: [DONE]\n\n');
          res.end();
          hit.finished = true;
          return;
        }
        // hold：先吐一段，然后等用例放行
        sseChunk(res, chunkOf({ content: reply.text }, null));
        let openGate: (() => void) | undefined;
        await new Promise<void>((gate) => {
          openGate = gate;
          gates.add(gate);
        });
        if (openGate) gates.delete(openGate);
        // 客户端已经断开就什么也别写：这条连接上的答复到此为止。
        if (res.writableEnded || res.destroyed || hit.aborted) return;
        if (reply.tail) sseChunk(res, chunkOf({ content: reply.tail }, null));
        sseChunk(res, chunkOf({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        hit.finished = true;
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: String(error) } }));
        } else {
          res.end();
        }
      }
    })();
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`假模型上游起不来：${error.message}`)),
    );
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    hits,
    reset: () => hits.splice(0, hits.length),
    releaseAll: () => {
      for (const resolve of [...gates]) resolve();
      gates.clear();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const resolveGate of [...gates]) resolveGate();
        gates.clear();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

// ── 假 MCP 上游 ─────────────────────────────────────────────────────────────

/** 假 MCP 上游收到的一次 JSON-RPC 请求。 */
export interface FakeMcpHit {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  /** JSON-RPC 方法名；不是 JSON-RPC 就是空串。 */
  rpc: string;
  /** JSON-RPC params（解析出来的）。 */
  params: Record<string, unknown>;
}

export interface FakeChatMcp {
  /** MCP 服务器行要填的地址（`http://127.0.0.1:<port>/mcp`）。 */
  url: string;
  hits: FakeMcpHit[];
  close(): Promise<void>;
}

/** 假 MCP 上游报的工具（名字与调用结果都由这里定，用例断言同源）。 */
const ECHO_TOOL = {
  name: CHAT_MCP_TOOL,
  description: 'E2E synthetic echo tool',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
} as const;

/**
 * 起一台假 MCP 上游。
 *
 * 说现代 JSON-RPC（聊天后端先走现代：`Mcp-Method` 头 + 体里 `_meta`），也接旧版
 * `initialize`（现代被拒时的退路）。业务两条：`tools/list` 报一个 `echo`，
 * `tools/call` 回 `echo:<text>`。请求经网关 `/mcp/{server}` 进来，那条路的
 * 注入头由网关渲染（这里断言账号密钥真的到上游）。
 */
export async function startFakeChatMcp(): Promise<FakeChatMcp> {
  const hits: FakeMcpHit[] = [];
  const sessionId = `e2e-chat-upstream-session-${randomUUID()}`;
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = body ? (JSON.parse(body) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      const rpc = typeof parsed?.method === 'string' ? parsed.method : '';
      const params =
        parsed && typeof parsed.params === 'object' && parsed.params !== null
          ? (parsed.params as Record<string, unknown>)
          : {};
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        headers: normalizeHeaders(req.headers),
        body,
        rpc,
        params,
      });
      const sendJson = (status: number, payload: unknown, extra: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extra });
        res.end(JSON.stringify(payload));
      };
      const id = parsed?.id ?? null;
      if (!rpc) {
        sendJson(400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'fake mcp expects JSON-RPC' } });
        return;
      }
      if (rpc.startsWith('notifications/')) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc === 'initialize') {
        sendJson(
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: String(params.protocolVersion ?? '2025-06-18'),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'e2e-chat-fake-mcp', version: '1.0.0' },
            },
          },
          { 'mcp-session-id': sessionId },
        );
        return;
      }
      if (rpc === 'tools/list') {
        sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: { tools: [ECHO_TOOL], resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
        });
        return;
      }
      if (rpc === 'tools/call') {
        const args =
          typeof params.arguments === 'object' && params.arguments !== null
            ? (params.arguments as Record<string, unknown>)
            : {};
        const text = typeof args.text === 'string' ? args.text : JSON.stringify(args);
        sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `echo:${text}` }],
            structuredContent: { echo: text },
            isError: false,
            resultType: 'complete',
          },
        });
        return;
      }
      sendJson(200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `fake mcp does not implement ${rpc}` },
      });
    })();
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`假 MCP 上游起不来：${error.message}`)),
    );
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** 假 MCP 上游收到过的那条 `tools/call`（没有就是 undefined）。 */
export function lastToolCallHit(mcp: FakeChatMcp): FakeMcpHit | undefined {
  const calls = mcp.hits.filter((hit) => hit.rpc === 'tools/call');
  return calls[calls.length - 1];
}

// ── 铺数据（面板侧 RPC） ───────────────────────────────────────────────────

/**
 * 面板 e2e 默认是公开模式（没有网关 API KEY）。这里显式把开关置 false：整套用例
 * 共用一份数据库，别的用例失败时可能把开关留在 true，聊天入口就会被 401 挡住。
 */
export async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', { key: 'REQUIRE_API_KEY', value: 'false', clear: false });
}

/** 删 MCP 服务器行（不在就当成功：收尾用）。 */
export async function dropMcpServerQuietly(id: string): Promise<void> {
  await adminRpc('DeleteMcpServer', { id }).catch(() => {});
}

/** 删发布模型（不在就当成功：收尾用）。 */
export async function dropChatModelQuietly(id: string): Promise<void> {
  await adminRpc('DeletePublishedModel', { id }).catch(() => {});
}

/** 删掉 seedChatModel 经目录写的那条人工元数据（收尾用；没有或平台已删都当成功）。 */
export async function clearChatEffectiveOverrideQuietly(platformId: string): Promise<void> {
  await adminRpc('DeleteModelOverride', {
    platformId,
    modelId: CHAT_UPSTREAM_MODEL,
  }).catch(() => {});
}

/**
 * 铺一条「已发布模型 → 假模型上游」的路，外加一台登记的 MCP 服务器。
 *
 * 平台是开放平台（`kind: openai`），地址指到假模型；账号上写一把编造的 key（模型
 * 后端要把它带到上游）；主路由模型工具调用能力显式打开（聊天后端按它判
 * `SupportsTools`，关着就直接 400）。MCP 服务器行挂在一个账号上、账号上写一把编造的
 * key：网关 `/mcp/{server}` 那一层就是拿它渲染注入头的。
 *
 * 返回平台 id 与 MCP 服务器 id，收尾用 `dropChatModelQuietly` / `dropMcpServerQuietly`。
 */
export async function seedChatModel(input: {
  modelId: string;
  platformId: string;
  label?: string;
  upstreamBase: string;
  mcp?: { serverId: string; label?: string; url: string };
  /** 发布模型的可选思考档位（effortOptions）；给了才带进 SavePublishedModel。 */
  effortOptions?: string[];
  /**
   * 期望的 effective（服务端现算的继承值）：档位与上下文窗口经平台目录人工
   * 元数据喂进去，使 ListPublishedModels 回的 effective 与发布行旧字段不同
   * （旧字段保持为空），聊天页只能从 effective 取到值。
   */
  effectiveEffortOptions?: string[];
  effectiveContextWindow?: number;
}): Promise<void> {
  await ensurePublicGateway();
  await seedPlatform({
    id: input.platformId,
    label: input.label ?? 'E2E 聊天模型站',
    kind: 'openai',
    baseUrl: `${input.upstreamBase}/v1`,
  });
  const account = await addAccount(input.platformId, '聊天模型账号');
  await setAccountKey(account, CHAT_MODEL_KEY);
  await adminRpc('SavePublishedModel', {
    model: {
      id: input.modelId,
      displayName: CHAT_MODEL_DISPLAY_NAME,
      enabled: true,
      published: true,
      strategy: 'single',
      toolCall: true,
      ...(input.effortOptions ? { effortOptions: input.effortOptions } : {}),
      targets: [
        {
          groupName: input.platformId,
          upstreamModel: CHAT_UPSTREAM_MODEL,
          weight: 1,
          enabled: true,
        },
      ],
    },
  });
  // effective 是只读现算值：写不进 SavePublishedModel（保存时忽略），只能让
  // 服务端从目标平台目录算出来。这里走真实接口 SetModelOverrides 给假上游
  // 模型 id 写一条人工元数据，目录层覆盖后 ListPublishedModels 的 effective
  // 就带这些值，而发布行自己的旧字段保持为空。
  if (input.effectiveEffortOptions || input.effectiveContextWindow !== undefined) {
    await adminRpc('SetModelOverrides', {
      platformId: input.platformId,
      overrides: [
        {
          id: CHAT_UPSTREAM_MODEL,
          ...(input.effectiveContextWindow !== undefined
            ? { contextWindow: input.effectiveContextWindow }
            : {}),
          ...(input.effectiveEffortOptions
            ? { effortOptions: { levels: input.effectiveEffortOptions } }
            : {}),
        },
      ],
    });
  }
  if (input.mcp) {
    await dropMcpServerQuietly(input.mcp.serverId);
    await adminRpc('AddMcpServer', {
      id: input.mcp.serverId,
      label: input.mcp.label ?? 'E2E 聊天 MCP 站',
      url: input.mcp.url,
      authMode: 'api_key',
    });
    const mcpAccount = await addAccount(input.mcp.serverId, '聊天 MCP 账号');
    await setAccountKey(mcpAccount, CHAT_MCP_KEY);
  }
}

// ── 聊天页 ─────────────────────────────────────────────────────────────────

/**
 * 进聊天页：过闸门 → 点侧栏「聊天」→ 等标题可见。
 *
 * 地址不钉（面板的路由前缀在实现里可能叫 `/admin/chat`，钉死会在微调时误红）：
 * 用户看到的入口就是侧栏那一条。
 */
export async function openChatPage(screen: Screen, browser: Browser): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: '聊天' }).click();
  await expect(screen.getByRole('heading', { name: '聊天' })).toBeVisible();
  void browser;
}

/**
 * 在「聊天模型」下拉里选一个模型。
 *
 * 契约只说它是带 `aria-label="聊天模型"` 的下拉、选项 value 是模型 id，没说一定是
 * 原生 `<select>` 还是自绘下拉。这里按控件类型分派：原生 select 用 `selectOption`，
 * 自绘的（点击展开 + 点选项）走用户那两步。两种都不猜。
 */
export async function chooseChatModel(
  screen: Screen,
  browser: Browser,
  modelId: string,
): Promise<void> {
  const kind = await browser.evaluate<string>(`(() => {
    const el = document.querySelector('[aria-label="聊天模型"]');
    if (!el) return 'missing';
    return el.tagName === 'SELECT' ? 'native' : 'custom';
  })()`);
  if (kind === 'missing') throw new Error('聊天页上没有 aria-label="聊天模型" 的控件（前端还没合入？）');
  const control = screen.getByLabel('聊天模型');
  if (kind === 'native') {
    await control.selectOption(modelId);
    return;
  }
  await control.click();
  await screen.getByRole('option', { name: CHAT_MODEL_DISPLAY_NAME, exact: true }).click();
}

/** 在输入框里打字并点「发送」。 */
export async function sendChatMessage(screen: Screen, text: string): Promise<void> {
  await screen.getByLabel('输入消息').fill(text);
  await screen.getByRole('button', { name: '发送' }).click();
}

/** 页面正文（断言「页面上确实显示了什么」时用它，别只数元素）。 */
export async function pageText(browser: Browser): Promise<string> {
  return await browser.evaluate<string>('document.body.innerText');
}

// ── SSE 帧解析（后端契约用；真实入口的响应正文按行解开） ────────────────────

export interface SseFrame {
  event: string;
  /** 这一帧的 data（原样，未解析）。 */
  data: string;
}

/** 把一段 SSE 正文解成帧（`event:` + 紧随的 `data:`，空行结束一帧）。 */
export function parseSseFrames(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  let event = '';
  let data: string[] = [];
  const flush = (): void => {
    if (!event && data.length === 0) return;
    frames.push({ event: event || 'message', data: data.join('\n') });
    event = '';
    data = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  flush();
  return frames;
}

/** 某个事件的 data 解析成对象（data 不是 JSON 时直接报错，免得断言落在字符串上）。 */
export function frameJson(frame: SseFrame): Record<string, unknown> {
  try {
    return JSON.parse(frame.data) as Record<string, unknown>;
  } catch {
    throw new Error(`SSE 帧 ${frame.event} 的 data 不是 JSON：${frame.data.slice(0, 200)}`);
  }
}

/** 管理员 bearer（聊天入口与 compact 入口都要它）；令牌的位置定义在 `paths.ts`。 */
export function adminAuthorization(): string {
  return `Bearer ${adminToken()}`;
}

/** 聊天入口的绝对地址（`BASE + /admin/chat/stream`）。 */
export function chatUrl(path: string): string {
  return `${BASE}${path}`;
}

/**
 * 工具卡是默认折叠的 <details>：summary 上只有工具名与状态徽章，参数/结果
 * 要点开才看得见。按工具名点开对应卡片的 summary（真实用户路径：点标题）。
 */
export async function expandToolCard(screen: Screen, toolName: string): Promise<void> {
  await screen.getByText(toolName, { exact: true }).click();
}

/** 某张工具卡（按 summary 里的工具名找）当前是否展开。 */
export async function toolCardOpen(browser: Browser, toolName: string): Promise<boolean> {
  return await browser.evaluate<boolean>(`(() => {
    const cards = [...document.querySelectorAll('details')];
    const card = cards.find((el) =>
      el.querySelector('summary')?.textContent?.includes(${JSON.stringify(toolName)}),
    );
    return card ? card.open : false;
  })()`);
}

/**
 * 过程面板（`data-testid="chat-process-panel"`）标题按钮的 aria-expanded：
 * 运行中应为 true（展开）、结束后应自动折叠为 false；面板还没出现时为 null。
 */
export async function processPanelExpanded(browser: Browser): Promise<boolean | null> {
  return await browser.evaluate<boolean | null>(`(() => {
    const btn = document.querySelector('[data-testid="chat-process-panel"] > button');
    if (!btn) return null;
    return btn.getAttribute('aria-expanded') === 'true';
  })()`);
}

/** 点过程面板标题展开它（真实用户路径：点标题），展开后推理与工具卡才可见。 */
export async function expandProcessPanel(screen: Screen): Promise<void> {
  await screen.getByText('执行过程', { exact: true }).click();
}
