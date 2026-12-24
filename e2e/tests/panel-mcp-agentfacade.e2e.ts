// tests/panel-mcp-agentfacade.e2e.ts — 网关自身的 MCP 面黑盒验收。
//
// 契约：
//   * GET /v1/mcp/servers（完全公开）包含 id=agentfacade 的条目，endpoint
//     指向 /mcp/agentfacade；
//   * 带网关 key POST /mcp/agentfacade 做旧版 initialize 成功，tools/list
//     含聊天工具 web_fetch / plugin_list / mcp_list_servers，tools/call
//     plugin_list 返回真实插件列表（含 ListPlugins 里的真实插件行）；
//   * 无网关 key（或错 key）被拒（401，与既有前门同形）；
//   * admin AddMcpServer id=agentfacade 与 UpdateMcpServer 改名 agentfacade
//     都被拒，且服务端那一行不被冒充/改名顶掉。
//
// 网关 key 走真实 admin RPC 习得（GetGatewayAPIKey，缺了才种编造的
// GATEWAY_KEY_FALLBACK，标 privacy:allow）；REQUIRE_API_KEY 的开/关快照后
// 还原。MCP 握手复用 panel-web-tools.ts 的旧版会话 helper（openLegacyMcpSession）。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  adminRawFetch,
  callTool,
  gatewayRequest,
  listMcpServerRows,
  listPluginRows,
  listToolNames,
  openLegacyMcpSession,
  resultText,
  listWebProviderRows,
  resetWebToolProvidersToDefaults,
  setEnabledWebToolProviders,
  LEGACY_MCP_VERSION,
  MCP_ACCEPT,
  type McpServerWire,
} from './panel-web-tools.ts';
import {
  bearer,
  ensureGatewayKey,
  getMcpServersList,
  restoreRequireApiKey,
  setRequireApiKey,
  snapshotRequireApiKey,
  WRONG_GATEWAY_KEY,
} from './panel-public-endpoints.ts';

const AGENTFACADE_SERVER_ID = 'agentfacade';
const FAKE_LABEL = 'E2E 冒充 AgentFacade 站';
const FAKE_URL = 'https://agentfacade.example.com/mcp';
const RENAME_LABEL = 'E2E 改名站';

function legacyInitializeBody(id: number): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: LEGACY_MCP_VERSION,
      capabilities: {},
      clientInfo: { name: 'e2e-agentfacade-mcp', version: '1.0.0' },
    },
  });
}

async function agentfacadeRow(): Promise<McpServerWire | undefined> {
  return (await listMcpServerRows()).find((row) => row.id === AGENTFACADE_SERVER_ID);
}

// ── A. 公开清单包含 agentfacade ───────────────────────────────────────────────

test('[AGENTFACADE-MCP-1] GET /v1/mcp/servers 公开包含 id=agentfacade 条目', async () => {
  const beforeGate = await snapshotRequireApiKey();
  try {
    await ensureGatewayKey();
    // gate 开着也要公开：无 key 直打应 200 且清单里有 agentfacade。
    await setRequireApiKey(true);
    const { reply, body } = await getMcpServersList();
    expect(reply.status, `公开清单应 200：${reply.body.slice(0, 300)}`).toBe(200);
    expect(body?.object).toBe('list');
    const entry = (body?.data ?? []).find((item) => item.id === AGENTFACADE_SERVER_ID);
    expect(entry, '公开清单应包含 id=agentfacade 的条目').toBeDefined();
    expect(entry?.endpoint).toBe(`/mcp/${AGENTFACADE_SERVER_ID}`);
  } finally {
    await restoreRequireApiKey(beforeGate);
  }
});

// ── B. 真入口鉴权 + 工具面 ─────────────────────────────────────────────────────

test('[AGENTFACADE-MCP-2] /mcp/agentfacade：无/错 key 被拒，对 key 可 initialize/tools/list，plugin_list 返回真实插件', async () => {
  const beforeGate = await snapshotRequireApiKey();
  const beforeProviders = await listWebProviderRows();
  try {
    const gatewayKey = await ensureGatewayKey();
    await setRequireApiKey(true);

    // fresh 默认：清掉 SEARCH_PROVIDERS override 建立无行态（恢复在 finally），
    // 默认 DuckDuckGo 应使 tools/list 含 web_search。
    await resetWebToolProvidersToDefaults();
    // 无 key：initialize 在鉴权闸门就被拒，不进工具面。
    const noKey = await gatewayRequest({
      path: `/mcp/${AGENTFACADE_SERVER_ID}`,
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: legacyInitializeBody(1),
    });
    expect(noKey.status, `无 key 应 401：${noKey.body.slice(0, 300)}`).toBe(401);

    // 错 key 同样被拒（不是「任意 Bearer 都放行」）。
    const wrongKey = await gatewayRequest({
      path: `/mcp/${AGENTFACADE_SERVER_ID}`,
      headers: {
        'content-type': 'application/json',
        accept: MCP_ACCEPT,
        ...bearer(WRONG_GATEWAY_KEY),
      },
      body: legacyInitializeBody(1),
    });
    expect(wrongKey.status, `错 key 应 401：${wrongKey.body.slice(0, 300)}`).toBe(401);

    // 对 key：旧版 initialize 成功（helper 抛错即红：非 200 / JSON-RPC error 都算）。
    const init = await openLegacyMcpSession(AGENTFACADE_SERVER_ID, bearer(gatewayKey));
    expect(init.reply.status).toBe(200);
    expect(init.payload.result).toBeDefined();

    // tools/list 含聊天工具 web_search / web_fetch / plugin_list / mcp_list_servers。
    // 未配置搜索源时默认启用 DuckDuckGo，故 web_search 必须在清单里（见上 clear 的无行态）。
    const names = await listToolNames(init.session);
    for (const tool of ['web_search', 'web_fetch', 'plugin_list', 'mcp_list_servers']) {
      expect(names, `tools/list 应含 ${tool}，实际 ${JSON.stringify(names)}`).toContain(tool);
    }

    // plugin_list 返回真实插件列表：结果里应有 ListPlugins 中的真实插件 id。
    const plugins = await listPluginRows();
    expect(plugins.length, 'ListPlugins 前置应非空（否则本断言无对象）').toBeGreaterThan(0);
    const result = await callTool(init.session, 'plugin_list', {});
    expect(result.isError, `plugin_list 不应是工具错误：${JSON.stringify(result).slice(0, 300)}`).not.toBe(true);
    const rendered = `${resultText(result)}\n${JSON.stringify(result)}`;
    const knownId = plugins.map((plugin) => String(plugin.id ?? '')).find(
      (id) => id.length > 0 && rendered.includes(id),
    );
    expect(
      knownId,
      `plugin_list 结果应含真实插件 id（ListPlugins 现有 ${plugins.map((p) => p.id).join(',')}），实际 ${rendered.slice(0, 300)}`,
    ).toBeDefined();
  } finally {
    await setEnabledWebToolProviders(
      beforeProviders
        .filter((row) => row.enabled === true)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .map((row) => String(row.id))
    ).catch(() => {});
    await restoreRequireApiKey(beforeGate);
  }
});

// ── C. admin 冒充/改名被拒 ─────────────────────────────────────────────────────

test('[AGENTFACADE-MCP-3] admin Add/Update id=agentfacade 被拒且原行不变', async () => {
  const before = await agentfacadeRow();

  const added = await adminRawFetch('AddMcpServer', {
    id: AGENTFACADE_SERVER_ID,
    label: FAKE_LABEL,
    url: FAKE_URL,
    authMode: 'api_key',
  });
  expect(
    added.status,
    `AddMcpServer(id=agentfacade) 应被拒（>=400）：HTTP ${added.status} ${added.body.slice(0, 300)}`,
  ).toBeGreaterThanOrEqual(400);
  expect(added.body).not.toContain('"ok":true');
  expect(added.body).not.toContain('"ok": true');

  const afterAdd = await agentfacadeRow();
  expect(afterAdd?.label, '被拒的 Add 不许冒充生成 FAKE_LABEL 行').not.toBe(FAKE_LABEL);
  expect(afterAdd?.url, '被拒的 Add 不许把行指到 FAKE_URL').not.toBe(FAKE_URL);
  if (before) {
    expect(afterAdd?.label, '原 agentfacade 行标签不许被 Add 顶掉').toBe(before.label);
    expect(afterAdd?.url, '原 agentfacade 行 URL 不许被 Add 顶掉').toBe(before.url);
  }

  const renamed = await adminRawFetch('UpdateMcpServer', {
    id: AGENTFACADE_SERVER_ID,
    label: RENAME_LABEL,
    url: before?.url ?? FAKE_URL,
    authMode: before?.authMode ?? 'api_key',
    enabled: before?.enabled ?? true,
  });
  expect(
    renamed.status,
    `UpdateMcpServer 改名 agentfacade 应被拒（>=400）：HTTP ${renamed.status} ${renamed.body.slice(0, 300)}`,
  ).toBeGreaterThanOrEqual(400);
  expect(renamed.body).not.toContain('"ok":true');
  expect(renamed.body).not.toContain('"ok": true');

  const afterRename = await agentfacadeRow();
  expect(afterRename?.label, '改名被拒后标签不许变成 RENAME_LABEL').not.toBe(RENAME_LABEL);
  if (before) {
    expect(afterRename?.label, '改名被拒后原标签应原样').toBe(before.label);
  }
});
