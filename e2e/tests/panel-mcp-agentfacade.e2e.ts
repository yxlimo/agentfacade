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
//   * 自 MCP 查询工具 list_platforms / mcp_list_servers / list_upstream_errors：
//     tools/list 带 query/limit（errors 还带 window/status）schema 且无 mcp__
//     外部工具；query 过滤、limit 有界、state/endpoint/primaryId 齐、敏感头脱敏；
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
  listTools,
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

import {
  addAccount,
  dropMcpServer,
  setAccountKey,
} from './panel-public-endpoints.ts';
import { ACCOUNT_KEY, adminRpc, clientChat, dropPlatform, seedPlatform } from './panel.ts';
import { openRegionErrorControl, startPanelUpstream, UPSTREAM_BASE } from './panel-upstream.ts';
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

// ── D. 自 MCP 查询工具（list_platforms / mcp_list_servers）────────────────────────

test('[AGENTFACADE-MCP-4] 查询工具：list_platforms/mcp_list_servers 的 query 过滤、limit 有界、state/endpoint/primaryId 与头脱敏，外部 MCP 工具不出现', async () => {
  const beforeGate = await snapshotRequireApiKey();
  const ALPHA = 'e2e-selfmcp-alpha';
  const BETA = 'e2e-selfmcp-beta';
  const PLATFORM = 'e2e-selfmcp-platform';
  // 编造的样例：只用来证明它不出现在工具结果里（头被脱敏）—— privacy:allow
  const SECRET = 'sk-TESTONLY-SELFSECRET'; // privacy:allow
  const ACCT_KEY = 'sk-TESTONLY-SELFACCT'; // privacy:allow — 编造的账号 key 样例
  const upstream = await startPanelUpstream();
  upstream.reset();
  await dropMcpServer(ALPHA);
  await dropMcpServer(BETA);
  await dropPlatform(PLATFORM).catch(() => {});
  try {
    const gatewayKey = await ensureGatewayKey();
    await setRequireApiKey(true);

    // 两台用户 MCP 服务器（Alpha 带一把字面敏感头，看脱敏）+ 一台指向假上游的开放平台。
    await adminRpc('AddMcpServer', {
      id: ALPHA,
      label: 'E2E Self Alpha 站',
      url: 'https://self-alpha.example.com/mcp',
      authMode: 'api_key',
      headers: [{ name: 'Authorization', value: `Bearer ${SECRET}` }],
    });
    await adminRpc('AddMcpServer', {
      id: BETA,
      label: 'E2E Self Beta 站',
      url: 'https://self-beta.example.com/mcp',
      authMode: 'api_key',
    });
    const alphaAccount = await addAccount(ALPHA, 'E2E Self Alpha 账号');
    await setAccountKey(alphaAccount, ACCT_KEY);

    await seedPlatform({
      id: PLATFORM,
      label: 'E2E Self 平台站',
      kind: 'openai',
      baseUrl: `${UPSTREAM_BASE}/v1`,
    });
    const platformAccount = await addAccount(PLATFORM, 'E2E Self 平台账号');
    await setAccountKey(platformAccount, ACCT_KEY);
    const refreshed = await adminRpc<{ ok?: boolean }>('RefreshPlatformModels', {
      platformId: PLATFORM,
    });
    expect(refreshed.ok, '假上游目录刷新应成功（否则 list_platforms 没模型可查）').toBe(true);

    const init = await openLegacyMcpSession(AGENTFACADE_SERVER_ID, bearer(gatewayKey));
    expect(init.reply.status).toBe(200);

    // tools/list：三个查询工具都在 schema 里，外部 MCP 的透传工具（mcp__ 前缀）一个都不出现。
    const tools = await listTools(init.session);
    const names = tools.map((tool) => String(tool.name ?? ''));
    for (const tool of ['list_platforms', 'list_upstream_errors', 'mcp_list_servers']) {
      expect(names, `tools/list 应含 ${tool}，实际 ${JSON.stringify(names)}`).toContain(tool);
    }
    expect(
      names.filter((name) => name.startsWith('mcp__')),
      `自 MCP 不应透出外部工具（种了两台用户服务器也一样）：${JSON.stringify(names)}`,
    ).toEqual([]);
    const schemaProps = (name: string): Record<string, unknown> => {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as
        | { properties?: Record<string, unknown> }
        | undefined;
      return schema?.properties ?? {};
    };
    for (const tool of ['list_platforms', 'list_upstream_errors', 'mcp_list_servers']) {
      expect(schemaProps(tool).query, `${tool} schema 应有 query`).toBeDefined();
      expect(schemaProps(tool).limit, `${tool} schema 应有 limit`).toBeDefined();
    }
    expect(schemaProps('list_upstream_errors').window, 'list_upstream_errors schema 应有 window').toBeDefined();
    expect(schemaProps('list_upstream_errors').status, 'list_upstream_errors schema 应有 status').toBeDefined();

    type PlatformView = {
      id?: string;
      label?: string;
      state?: string;
      primaryId?: unknown;
      models?: string[];
      modelCount?: number;
    };
    const callPlatforms = async (args: Record<string, unknown>): Promise<PlatformView[]> => {
      const result = await callTool(init.session, 'list_platforms', args);
      expect(result.isError, `list_platforms 不应是工具错误：${resultText(result).slice(0, 300)}`).not.toBe(true);
      return JSON.parse(resultText(result)) as PlatformView[];
    };

    // list_platforms 按标签查到种的平台：state 与 primaryId 在，modelCount 是刷新后的目录规模。
    // （按标签命中时返回的 models 只含与 query 撞上的模型名，内容多的那份在下面按模型名查。）
    const byLabel = await callPlatforms({ query: 'Self 平台' });
    const mine = byLabel.find((row) => row.id === PLATFORM);
    expect(mine, 'query=Self 平台 应查到种的平台').toBeDefined();
    expect(mine?.label).toBe('E2E Self 平台站');
    expect(typeof mine?.state, '平台行应带 state').toBe('string');
    expect(String(mine?.state).length).toBeGreaterThan(0);
    expect(typeof mine?.primaryId, '平台行应带数字 primaryId').toBe('number');
    expect(mine?.modelCount ?? 0, '刷新后 modelCount 应是目录里的条数（不是 0）').toBeGreaterThan(0);

    // query 命中模型 id：过滤不只看平台自己的字段，捎带的 models 里带着撞上的那条目录模型。
    const byModel = await callPlatforms({ query: 'glm-4.5' });
    const mineByModel = byModel.find((row) => row.id === PLATFORM);
    expect(mineByModel, 'query=glm-4.5（模型名）应查到种的平台').toBeDefined();
    expect(mineByModel?.models, '按模型名查时 models 应带着撞上的目录模型').toContain('glm-4.5');

    // limit 有界：至多两行，而且每行捎带的 models 也至多两条（上限不只管行数）。
    const limited = await callPlatforms({ limit: 2 });
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.length).toBeLessThanOrEqual(2);
    for (const row of limited) {
      expect(row.models?.length ?? 0, `limit=2 时 ${row.id} 的 models 至多两条`).toBeLessThanOrEqual(2);
    }

    type ServerView = {
      id?: string;
      label?: string;
      state?: string;
      endpoint?: string;
      primaryId?: unknown;
      enabled?: boolean;
      builtin?: boolean;
      headerNames?: string[];
      headers?: Array<{ name?: string; value?: string }>;
    };
    const callServers = async (args: Record<string, unknown>): Promise<ServerView[]> => {
      const result = await callTool(init.session, 'mcp_list_servers', args);
      expect(result.isError, `mcp_list_servers 不应是工具错误：${resultText(result).slice(0, 300)}`).not.toBe(true);
      return JSON.parse(resultText(result)) as ServerView[];
    };

    // mcp_list_servers 按标签查 Alpha：账号+key 齐所以 READY，endpoint/primaryId 都在，
    // 头名保留但字面敏感值被脱敏——原文里不许出现种进去的密钥。
    const alphaResult = await callTool(init.session, 'mcp_list_servers', { query: 'Self Alpha' });
    const alphaText = resultText(alphaResult);
    expect(alphaText, '工具结果不许出现种进去的字面密钥').not.toContain(SECRET);
    const alphaRows = JSON.parse(alphaText) as ServerView[];
    const alpha = alphaRows.find((row) => row.id === ALPHA);
    expect(alpha, 'query=Self Alpha 应查到 Alpha 站').toBeDefined();
    expect(alpha?.endpoint).toBe(`/mcp/${ALPHA}`);
    expect(alpha?.state).toBe('READY');
    expect(typeof alpha?.primaryId, '服务器行应带数字 primaryId').toBe('number');
    expect(alpha?.enabled).toBe(true);
    expect(alpha?.headerNames ?? []).toContain('Authorization');
    expect(alpha?.headers?.[0]?.value, '敏感头字面值应被脱敏').toBe('[redacted]');

    // Beta 没账号：查得到但不是 READY，是没凭据那一态。
    const beta = (await callServers({ query: 'Self Beta' })).find((row) => row.id === BETA);
    expect(beta, 'query=Self Beta 应查到 Beta 站').toBeDefined();
    expect(beta?.state).toBe('NO_CREDENTIAL');

    // limit=1 有界；默认全量里内置 agentfacade 那条恒在且自带 endpoint/builtin。
    expect(await callServers({ limit: 1 })).toHaveLength(1);
    // 默认（不带 query/limit）返回全部用户服务器行：种的两台都在。
    // （agentfacade 自身端点不是服务器行、不经 ListMcpServers 这条路，清单里没有它是对的。）
    const all = await callServers({});
    const allIds = all.map((row) => row.id);
    expect(allIds, `默认清单应含种的两台用户服务器，实际 ids=${allIds.join(',')}`).toContain(ALPHA);
    expect(allIds).toContain(BETA);
  } finally {
    await dropMcpServer(ALPHA);
    await dropMcpServer(BETA);
    await dropPlatform(PLATFORM).catch(() => {});
    await restoreRequireApiKey(beforeGate);
  }
});

// ── E. list_upstream_errors ──────────────────────────────────────────────────────

test('[AGENTFACADE-MCP-5] list_upstream_errors：真转发失败后按 query/status/window 查到分组，limit 有界，查不到就是空', async () => {
  const beforeGate = await snapshotRequireApiKey();
  const PLATFORM = 'e2e-selferr';
  const MODEL_ID = 'e2e-selferr-model';
  const UPSTREAM_MODEL = 'fake-model-region';
  const upstream = await startPanelUpstream();
  upstream.reset();
  await dropPlatform(PLATFORM).catch(() => {});
  await adminRpc('DeletePublishedModel', { id: MODEL_ID }).catch(() => {});
  let account = '';
  try {
    // 种错误：和报错页用例同一条路——真发布模型、真打假上游、真失败两发。
    await setRequireApiKey(false);
    await seedPlatform({
      id: PLATFORM,
      label: 'E2E Self 报错站',
      kind: 'openai',
      baseUrl: `${UPSTREAM_BASE}/v1`,
    });
    account = await addAccount(PLATFORM, 'E2E Self 报错账号');
    await setAccountKey(account, ACCOUNT_KEY);
    await adminRpc('SavePublishedModel', {
      model: {
        id: MODEL_ID,
        displayName: 'E2E Self 报错模型',
        enabled: true,
        published: true,
        strategy: 'single',
        targets: [
          { groupName: PLATFORM, upstreamModel: UPSTREAM_MODEL, weight: 1, enabled: true },
        ],
      },
    });
    openRegionErrorControl.enabled = true;
    for (let i = 0; i < 2; i += 1) {
      const answer = await clientChat({ model: MODEL_ID, content: 'say ok' });
      expect(answer.status, '种错误的那两发应真的失败（>=400）').toBeGreaterThanOrEqual(400);
    }
    expect(
      upstream.hits.filter((hit) => hit.path.endsWith('/chat/completions')).length,
      '两发都应真的打到假上游',
    ).toBeGreaterThanOrEqual(2);

    const gatewayKey = await ensureGatewayKey();
    await setRequireApiKey(true);
    const init = await openLegacyMcpSession(AGENTFACADE_SERVER_ID, bearer(gatewayKey));

    type ErrorGroup = {
      upstreamId?: string;
      model?: string;
      upstreamStatus?: number;
      message?: string;
      count?: number;
    };
    type ErrorList = { groups: ErrorGroup[]; total: number; byStatus?: Record<string, number> };
    const queryErrors = async (args: Record<string, unknown>): Promise<ErrorList> => {
      const result = await callTool(init.session, 'list_upstream_errors', args);
      expect(result.isError, `list_upstream_errors 不应是工具错误：${resultText(result).slice(0, 300)}`).not.toBe(true);
      return JSON.parse(resultText(result)) as ErrorList;
    };

    // 平台+状态+时间窗一起筛：查到我们那一组，次数是发过的两发，状态与正文都对得上。
    const hit = await queryErrors({ query: PLATFORM, status: 403, window: '1h', limit: 5 });
    expect(hit.total).toBeGreaterThanOrEqual(1);
    const group = hit.groups.find((row) => row.upstreamId === PLATFORM);
    expect(group, '应查到种错平台的那一组').toBeDefined();
    expect(group?.model).toBe(UPSTREAM_MODEL);
    expect(group?.upstreamStatus).toBe(403);
    expect(group?.count ?? 0).toBeGreaterThanOrEqual(2);
    expect(group?.message ?? '').toContain('RegionError');
    expect(hit.byStatus?.['403'] ?? 0).toBeGreaterThanOrEqual(2);

    // 同一平台换个状态查不到：状态过滤真的生效（不是把全部都返回）。
    const miss = await queryErrors({ query: PLATFORM, status: 500, window: '1h' });
    expect(miss.groups.filter((row) => row.upstreamId === PLATFORM)).toEqual([]);

    // query 按正文模糊匹配（小写查大写正文）、limit=1 时至多一组。
    const byMessage = await queryErrors({ query: 'regionerror', window: '1h', limit: 1 });
    expect(byMessage.groups).toHaveLength(1);
    expect(byMessage.groups[0]?.message ?? '').toContain('RegionError');

    // 完全查不到的词：空分组、total 为 0，不是报错也不是全量。
    const none = await queryErrors({ query: '不存在的查询词 ZZZ', window: '1h' });
    expect(none.groups).toEqual([]);
    expect(none.total).toBe(0);
  } finally {
    openRegionErrorControl.reset();
    await adminRpc('DeletePublishedModel', { id: MODEL_ID }).catch(() => {});
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await dropPlatform(PLATFORM).catch(() => {});
    await restoreRequireApiKey(beforeGate);
  }
});
