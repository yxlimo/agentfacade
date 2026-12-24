// tests/panel-mcp-servers-web.e2e.ts — 两个新公开端点的黑盒 E2E：
// GET /v1/mcp/servers（完全公开的 MCP 服务器清单）与 POST /v1/web/search、
// POST /v1/web/fetch（网关 API KEY 门控的 web 搜索/抓取）。
//
// 契约要点（按任务书黑盒契约落地，实现合入前红灯归属到具体用例，不改实现）：
//   A. /v1/mcp/servers：REQUIRE_API_KEY 开时无 key 也 200；形状
//      {object:"list",data:[{id,name,endpoint,transport}]}，endpoint=/mcp/{id}、
//      transport=streamable-http、按 id 升序；保留内置条目 agentfacade 恒在（无可用
//      用户服务器时 data 只剩它一条）；条目没有
//      builtin/created/object/auth/description 等多余字段；用户服务器只列 enabled 且非内置、
//      且至少有一个启用账号已配置凭据（api_key 有 key:provider:<acct>:key、
//      oauth 有 session:provider:<acct>，会话过期但仍保存也要列）的服务器。
//   B. /v1/web/search、/v1/web/fetch：gate 开时无 key/错 key 401（与既有前门同形），
//      正确 key 放行，gate 关时公开；请求体沿用 webaccess 的 SearchParams/FetchParams；
//      成功 200 返回结构化 responseId+queries / responseId+urls；非法/空 JSON 400；
//      webaccess IsError 返回 502 标准错误信封。
//
// 搜索成功路径走既有假 SearXNG 源（测试进程内 http server）；抓取成功路径走假 Jina
// 提供方（WEB_TOOLS_JINA_BASE_URL 指到测试内 http server）：内置 http 抓取提供方对
// 回环目标有 SSRF 拦截（既有 panel-web-tools 用例已钉住），Jina 提供方的可用性不查
// 目标地址，且请求体里带着目标 URL，正好用来证明链路真的走了提供方而不是在网关里造结果。
// 凭据全是编造的 sk-TESTONLY…（标 privacy:allow）；每条用例自己收尾，不把服务器/配置留给下一个。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import { waitUntil } from './panel.ts';
import {
  KEY_ALLOW_PRIVATE_HOSTS,
  disableAllWebToolProviders,
  setEnabledWebToolProviders,
  KEY_SEARXNG_URL,
  startFakeSearxngSource,
  type FakeSearchSource,
} from './panel-web-search.ts';
import {
  setConfigValue,
  startFakeFetchTarget,
  type FakeFetchTargetHandle,
} from './panel-web-tools.ts';
import {
  MCP_LIST_A_KEY,
  MCP_LIST_C_KEY,
  MCP_LIST_G_KEY,
  MCP_LIST_TOGGLE_KEY,
  WRONG_GATEWAY_KEY,
  addAccount,
  addMcpServer,
  bearer,
  builtinServerId,
  clearWebEndpointsConfigQuietly,
  dropAllNonBuiltinMcpServers,
  dropMcpServer,
  ensureGatewayKey,
  expectErrorEnvelope,
  expectInvalidKey401,
  getMcpServersList,
  postWebEndpoint,
  restoreRequireApiKey,
  seedOauthSession,
  setAccountEnabled,
  setAccountKey,
  setMcpServerEnabled,
  setRequireApiKey,
  snapshotRequireApiKey,
  structuredOf,
  xApiKey,
  KEY_FETCH_PROVIDERS,
  KEY_JINA_BASE_URL,
  type McpListEntry,
} from './panel-public-endpoints.ts';

// ── 共用前置 ───────────────────────────────────────────────────────────────────

const MATRIX_IDS = {
  apiOk: 'e2e-ms-a-api-ok',
  apiNoKey: 'e2e-ms-b-api-nokey',
  apiMixed: 'e2e-ms-c-mixed',
  oauthOk: 'e2e-ms-d-oauth-ok',
  oauthExpired: 'e2e-ms-e-oauth-expired',
  oauthNone: 'e2e-ms-f-oauth-none',
  serverDisabled: 'e2e-ms-g-srvdisabled',
  noAccount: 'e2e-ms-h-noacct',
} as const;

const MATRIX_LABELS: Record<string, string> = {
  [MATRIX_IDS.apiOk]: 'E2E MS 甲站',
  [MATRIX_IDS.apiNoKey]: 'E2E MS 乙站',
  [MATRIX_IDS.apiMixed]: 'E2E MS 丙站',
  [MATRIX_IDS.oauthOk]: 'E2E MS 丁站',
  [MATRIX_IDS.oauthExpired]: 'E2E MS 戊站',
  [MATRIX_IDS.oauthNone]: 'E2E MS 己站',
  [MATRIX_IDS.serverDisabled]: 'E2E MS 庚站',
  [MATRIX_IDS.noAccount]: 'E2E MS 辛站',
};

async function dropMatrixServers(): Promise<void> {
  for (const id of Object.values(MATRIX_IDS)) await dropMcpServer(id);
}

function listedIds(data: McpListEntry[]): string[] {
  return data.map((entry) => String(entry.id ?? ''));
}

/** 轮询公开列表直到期望 id 都出现（种子脚本直写库后网关可能有一小会儿读不到）。 */
async function waitForListed(want: string[]): Promise<McpListEntry[]> {
  let data: McpListEntry[] = [];
  await waitUntil(async () => {
    const { reply, body } = await getMcpServersList();
    if (reply.status !== 200 || !body || !Array.isArray(body.data)) return false;
    data = body.data;
    const ids = listedIds(data);
    return want.every((id) => ids.includes(id));
  });
  return data;
}

/** 断言一条公开列表条目的字段集不多不少（契约的四个字段，一个多余字段都没有）。 */
function expectListEntry(entry: McpListEntry): void {
  expect(Object.keys(entry).sort()).toEqual(['endpoint', 'id', 'name', 'transport']);
  const id = String(entry.id ?? '');
  expect(entry.name).toBe(MATRIX_LABELS[id]);
  expect(entry.endpoint).toBe(`/mcp/${id}`);
  expect(entry.transport).toBe('streamable-http');
  for (const forbidden of ['builtin', 'created', 'createdAt', 'object', 'auth', 'authMode', 'description', 'url']) {
    expect(entry[forbidden], `条目 ${id} 不许带多余字段 ${forbidden}`).toBeUndefined();
  }
}

// 假搜索源：结果与 stage1 同形态，URL 全是 example.com 合成值。
const SEARCH_QUERY = 'agentfacade e2e 公开端点合成查询';
const SEARCH_RESULTS = [
  { title: 'E2E 公开端点-结果一', url: 'https://pub-search.example.com/one', content: '合成摘要一' },
  { title: 'E2E 公开端点-结果二', url: 'https://pub-search.example.com/two', content: '合成摘要二' },
];

async function configureFakeSearch(): Promise<FakeSearchSource> {
  const fake = await startFakeSearxngSource(SEARCH_RESULTS);
  await setConfigValue(KEY_SEARXNG_URL, fake.url);
  await setEnabledWebToolProviders(['searxng']);
  await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
  return fake;
}

const FETCH_TARGET_URL = 'https://fetch-target.example.com/e2e-page';
const FETCH_BODY_MARKER = 'E2E FETCH MARKER 公开端点抓取正文';

async function configureFakeFetch(): Promise<FakeFetchTargetHandle> {
  const fake = await startFakeFetchTarget(FETCH_BODY_MARKER);
  await setConfigValue(KEY_FETCH_PROVIDERS, 'jina');
  await setConfigValue(KEY_JINA_BASE_URL, fake.origin);
  return fake;
}

// ── A. GET /v1/mcp/servers ─────────────────────────────────────────────────────

test('[SERVERS-1] 没有任何可用用户服务器时 data 只剩内置 agentfacade 一条，顶层形状精确', async () => {
  const beforeGate = await snapshotRequireApiKey();
  try {
    await setRequireApiKey(false);
    await dropAllNonBuiltinMcpServers();

    const { reply, body } = await getMcpServersList();
    expect(reply.status, `无可用用户服务器应 200：${reply.body.slice(0, 200)}`).toBe(200);
    expect(body).toBeDefined();
    expect(Object.keys(body ?? {}).sort()).toEqual(['data', 'object']);
    expect(body?.object).toBe('list');
    // 内置 agentfacade 条目恒在：没有可用用户服务器时清单不是空数组，而是只剩它一条，
    // 字段集与四字段值都要钉住（少了它或多了用户条目都算红）。
    expect(body?.data).toEqual([
      { id: 'agentfacade', name: 'AgentFacade', endpoint: '/mcp/agentfacade', transport: 'streamable-http' },
    ]);
  } finally {
    await restoreRequireApiKey(beforeGate);
  }
});

test('[SERVERS-2] 完全公开：gate 开启时无 key / 错 key / 对 key 都返回 200 且内容一样', async () => {
  const beforeGate = await snapshotRequireApiKey();
  const id = 'e2e-ms-public';
  await dropMcpServer(id);
  try {
    const gatewayKey = await ensureGatewayKey();
    await addMcpServer({ id, label: 'E2E MS 公开站', authMode: 'api_key' });
    const account = await addAccount(id, 'E2E MS 公开站账号');
    await setAccountKey(account, MCP_LIST_A_KEY);
    await setRequireApiKey(true);

    const noKey = await getMcpServersList();
    expect(noKey.reply.status, `gate 开、无 key 应 200：${noKey.reply.body.slice(0, 200)}`).toBe(200);
    const wrongKey = await getMcpServersList(bearer(WRONG_GATEWAY_KEY));
    expect(wrongKey.reply.status, 'gate 开、错 key 也应 200（该端点完全公开）').toBe(200);
    const rightKey = await getMcpServersList(bearer(gatewayKey));
    expect(rightKey.reply.status, 'gate 开、对 key 应 200').toBe(200);

    const listed = (noKey.body?.data ?? []).find((entry) => entry.id === id);
    expect(listed, '公开站应出现在列表里').toBeDefined();
    expect(listed?.endpoint).toBe(`/mcp/${id}`);
    expect(rightKey.body?.data).toEqual(noKey.body?.data);
    expect(wrongKey.body?.data).toEqual(noKey.body?.data);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await dropMcpServer(id);
  }
});

test('[SERVERS-3] 凭据过滤矩阵：api_key 有/无、混合账号、oauth 有/过期/无、服务器禁用、无账号、builtin 排除、排序与字段', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await dropMatrixServers();
  try {
    await setRequireApiKey(false);
    const builtinId = await builtinServerId();

    // 故意倒序建：列表按 id 升序的话跟插入序无关。
    await addMcpServer({ id: MATRIX_IDS.noAccount, label: MATRIX_LABELS[MATRIX_IDS.noAccount], authMode: 'api_key' });

    await addMcpServer({ id: MATRIX_IDS.serverDisabled, label: MATRIX_LABELS[MATRIX_IDS.serverDisabled], authMode: 'api_key' });
    const gAccount = await addAccount(MATRIX_IDS.serverDisabled, 'E2E MS 庚站账号');
    await setAccountKey(gAccount, MCP_LIST_G_KEY);
    await setMcpServerEnabled(MATRIX_IDS.serverDisabled, false);

    await addMcpServer({ id: MATRIX_IDS.oauthNone, label: MATRIX_LABELS[MATRIX_IDS.oauthNone], authMode: 'oauth' });
    await addAccount(MATRIX_IDS.oauthNone, 'E2E MS 己站账号');

    await addMcpServer({ id: MATRIX_IDS.oauthExpired, label: MATRIX_LABELS[MATRIX_IDS.oauthExpired], authMode: 'oauth' });
    const eAccount = await addAccount(MATRIX_IDS.oauthExpired, 'E2E MS 戊站账号');
    seedOauthSession(eAccount, 'expired');

    await addMcpServer({ id: MATRIX_IDS.oauthOk, label: MATRIX_LABELS[MATRIX_IDS.oauthOk], authMode: 'oauth' });
    const dAccount = await addAccount(MATRIX_IDS.oauthOk, 'E2E MS 丁站账号');
    seedOauthSession(dAccount, 'fresh');

    // 混合账号：只有「禁用账号有 key」时不列；给启用账号补 key 后应列出。
    await addMcpServer({ id: MATRIX_IDS.apiMixed, label: MATRIX_LABELS[MATRIX_IDS.apiMixed], authMode: 'api_key' });
    const cDisabled = await addAccount(MATRIX_IDS.apiMixed, 'E2E MS 丙站禁用账号');
    await setAccountKey(cDisabled, MCP_LIST_C_KEY);
    await setAccountEnabled(cDisabled, false);
    const cEnabled = await addAccount(MATRIX_IDS.apiMixed, 'E2E MS 丙站启用账号');

    await addMcpServer({ id: MATRIX_IDS.apiNoKey, label: MATRIX_LABELS[MATRIX_IDS.apiNoKey], authMode: 'api_key' });
    await addAccount(MATRIX_IDS.apiNoKey, 'E2E MS 乙站账号');

    await addMcpServer({ id: MATRIX_IDS.apiOk, label: MATRIX_LABELS[MATRIX_IDS.apiOk], authMode: 'api_key' });
    const aAccount = await addAccount(MATRIX_IDS.apiOk, 'E2E MS 甲站账号');
    await setAccountKey(aAccount, MCP_LIST_A_KEY);

    // 第一相：丙站只有禁用账号有凭据，不应出现。
    const first = await getMcpServersList();
    expect(first.reply.status, `矩阵第一响应应 200：${first.reply.body.slice(0, 200)}`).toBe(200);
    const firstIds = listedIds(first.body?.data ?? []);
    expect(
      firstIds.filter((id) => id === 'agentfacade'),
      '内置 agentfacade 条目应恰好出现一次（矩阵里没有同名用户服务器时不许缺席或重复）',
    ).toHaveLength(1);
    expect(firstIds).toContain(MATRIX_IDS.apiOk);
    expect(firstIds).toContain(MATRIX_IDS.oauthOk);
    expect(firstIds).toContain(MATRIX_IDS.oauthExpired);
    expect(firstIds, '丙站（仅禁用账号有 key）不应列出').not.toContain(MATRIX_IDS.apiMixed);
    expect(firstIds, '乙站（api_key 无 key）不应列出').not.toContain(MATRIX_IDS.apiNoKey);
    expect(firstIds, '己站（oauth 无会话）不应列出').not.toContain(MATRIX_IDS.oauthNone);
    expect(firstIds, '庚站（服务器 disabled）不应列出').not.toContain(MATRIX_IDS.serverDisabled);
    expect(firstIds, '辛站（无账号）不应列出').not.toContain(MATRIX_IDS.noAccount);
    expect(firstIds, '内置 web 服务器不应列出').not.toContain(builtinId);

    // 给丙站的启用账号补上 key：至少一个启用且有凭据的账号成立，应立刻出现。
    await setAccountKey(cEnabled, MCP_LIST_C_KEY);
    const data = await waitForListed([
      MATRIX_IDS.apiOk,
      MATRIX_IDS.apiMixed,
      MATRIX_IDS.oauthOk,
      MATRIX_IDS.oauthExpired,
    ]);

    const ids = listedIds(data);
    expect(ids).toEqual([...ids].sort());
    const oursInOrder = ids.filter((id) => (Object.values(MATRIX_IDS) as string[]).includes(id));
    expect(oursInOrder).toEqual([
      MATRIX_IDS.apiOk,
      MATRIX_IDS.apiMixed,
      MATRIX_IDS.oauthOk,
      MATRIX_IDS.oauthExpired,
    ]);
    for (const entry of data) {
      if (entry.id && entry.id in MATRIX_LABELS) expectListEntry(entry);
    }
    expect(ids, '戊站（oauth 会话已过期但仍保存）必须列出').toContain(MATRIX_IDS.oauthExpired);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await dropMatrixServers();
  }
});

test('[SERVERS-4] 开关即时生效：禁用唯一账号 / 禁用服务器后条目消失，恢复后回来', async () => {
  const beforeGate = await snapshotRequireApiKey();
  const id = 'e2e-ms-toggle';
  await dropMcpServer(id);
  try {
    await setRequireApiKey(false);
    await addMcpServer({ id, label: 'E2E MS 开关站', authMode: 'api_key' });
    const account = await addAccount(id, 'E2E MS 开关站账号');
    await setAccountKey(account, MCP_LIST_TOGGLE_KEY);

    let data = await waitForListed([id]);
    expect(listedIds(data)).toContain(id);

    await setAccountEnabled(account, false);
    let list = await getMcpServersList();
    expect(listedIds(list.body?.data ?? []), '唯一账号被禁用后不应列出').not.toContain(id);

    await setAccountEnabled(account, true);
    data = await waitForListed([id]);
    expect(listedIds(data), '账号恢复启用后应回来').toContain(id);

    await setMcpServerEnabled(id, false);
    list = await getMcpServersList();
    expect(listedIds(list.body?.data ?? []), '服务器 disabled 后不应列出').not.toContain(id);

    await setMcpServerEnabled(id, true);
    data = await waitForListed([id]);
    expect(listedIds(data), '服务器恢复启用后应回来').toContain(id);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await dropMcpServer(id);
  }
});

// ── B. POST /v1/web/search 与 /v1/web/fetch ────────────────────────────────────

test('[WEB-1] gate 开启：search/fetch 无 key 与错 key 401 同形且不落假上游，对 key（Bearer 与 x-api-key）放行', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const search = await configureFakeSearch();
  const fetch = await configureFakeFetch();
  try {
    const gatewayKey = await ensureGatewayKey();
    await setRequireApiKey(true);

    const searchBody = { query: SEARCH_QUERY, numResults: 5 };
    const fetchBody = { url: FETCH_TARGET_URL };

    for (const headers of [{}, bearer(WRONG_GATEWAY_KEY), xApiKey(WRONG_GATEWAY_KEY)]) {
      const s = await postWebEndpoint('/v1/web/search', searchBody, headers);
      expectInvalidKey401(s.reply, s.body);
      const f = await postWebEndpoint('/v1/web/fetch', fetchBody, headers);
      expectInvalidKey401(f.reply, f.body);
    }
    expect(search.hits, '401 时假搜索源不许被调用').toHaveLength(0);
    expect(fetch.hits, '401 时假抓取提供方不许被调用').toHaveLength(0);

    const bearerSearch = await postWebEndpoint('/v1/web/search', searchBody, bearer(gatewayKey));
    expect(bearerSearch.reply.status, `对 Bearer 应放行：${bearerSearch.reply.body.slice(0, 200)}`).toBe(200);
    const xFetch = await postWebEndpoint('/v1/web/fetch', fetchBody, xApiKey(gatewayKey));
    expect(xFetch.reply.status, `对 x-api-key 应放行：${xFetch.reply.body.slice(0, 200)}`).toBe(200);
    expect(search.hits.length).toBeGreaterThanOrEqual(1);
    expect(fetch.hits.length).toBeGreaterThanOrEqual(1);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await Promise.all([search.close(), fetch.close()]);
  }
});

test('[WEB-2] gate 关闭：无 key 调 search/fetch 都 200（公开模式）', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const search = await configureFakeSearch();
  const fetch = await configureFakeFetch();
  try {
    await setRequireApiKey(false);
    const s = await postWebEndpoint('/v1/web/search', { query: SEARCH_QUERY, numResults: 5 });
    expect(s.reply.status, `gate 关、无 key 搜索应 200：${s.reply.body.slice(0, 300)}`).toBe(200);
    const f = await postWebEndpoint('/v1/web/fetch', { url: FETCH_TARGET_URL });
    expect(f.reply.status, `gate 关、无 key 抓取应 200：${f.reply.body.slice(0, 300)}`).toBe(200);
    expect(search.hits.length).toBeGreaterThanOrEqual(1);
    expect(fetch.hits.length).toBeGreaterThanOrEqual(1);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await Promise.all([search.close(), fetch.close()]);
  }
});

test('[WEB-3] 非法/空 JSON：search 与 fetch 都 400 标准错误信封且不落假上游', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const search = await configureFakeSearch();
  const fetch = await configureFakeFetch();
  try {
    await setRequireApiKey(false);
    const badBodies = ['', '{not json', '[]'];
    for (const path of ['/v1/web/search', '/v1/web/fetch'] as const) {
      for (const raw of badBodies) {
        const { reply, body } = await postWebEndpoint(path, raw);
        expect(reply.status, `${path} body=${JSON.stringify(raw)} 应 400：${reply.body.slice(0, 200)}`).toBe(400);
        expectErrorEnvelope(body, reply);
      }
    }
    expect(search.hits, '400 时假搜索源不许被调用').toHaveLength(0);
    expect(fetch.hits, '400 时假抓取提供方不许被调用').toHaveLength(0);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await Promise.all([search.close(), fetch.close()]);
  }
});

test('[WEB-4] IsError 返回 502 标准错误信封：search 无可用 provider、fetch 走默认 http 被 SSRF 拦下、fetch 源未实现', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const fetch = await startFakeFetchTarget(FETCH_BODY_MARKER);
  try {
    await setRequireApiKey(false);
    // 搜索侧：显式空搜索源 = 没有可用 provider（只 clear 会恢复默认 DuckDuckGo，
    // 那会真的外呼默认源，所以这里必须写显式空行）。
    await disableAllWebToolProviders();
    const s = await postWebEndpoint('/v1/web/search', { query: SEARCH_QUERY });
    expect(s.reply.status, `无 provider 搜索应 502：${s.reply.body.slice(0, 300)}`).toBe(502);
    const sErr = expectErrorEnvelope(s.body, s.reply);
    expect(sErr.message).toMatch(/provider|search/i);

    // 抓取侧（新契约）：没有任何开关时默认 provider=http 就启用着，所以
    // 打回环假目标不是「未启用」的 502，而是 http 提供方的 SSRF 拦截 502，
    // 且假目标一个请求都收不到。
    const f = await postWebEndpoint('/v1/web/fetch', { url: `${fetch.origin}/e2e-page` });
    expect(f.reply.status, `默认 http 抓取回环目标应 502：${f.reply.body.slice(0, 300)}`).toBe(502);
    const fErr = expectErrorEnvelope(f.body, f.reply);
    expect(fErr.message).toMatch(/blocked|internal|loopback|private/i);
    expect(fetch.hits, 'SSRF 拦截时假目标不许被调用').toHaveLength(0);

    // 配置了未实现的标准 fetch 源时同样是明确的 502，不是静默成功/失败。
    await setConfigValue(KEY_FETCH_PROVIDERS, 'crawl4ai');
    const unsupported = await postWebEndpoint('/v1/web/fetch', { url: FETCH_TARGET_URL });
    expect(unsupported.reply.status, `未实现的 fetch 源应 502：${unsupported.reply.body.slice(0, 300)}`).toBe(502);
    const uErr = expectErrorEnvelope(unsupported.body, unsupported.reply);
    expect(uErr.message).toMatch(/not implemented|provider/i);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await fetch.close();
  }
});
test('[WEB-5] search 成功：200 带 responseId+queries，假 SearXNG 收到带查询词的请求且结果原样回来', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const search = await configureFakeSearch();
  try {
    await setRequireApiKey(false);
    const { reply, body } = await postWebEndpoint('/v1/web/search', {
      query: SEARCH_QUERY,
      numResults: 5,
    });
    expect(reply.status, `搜索应 200：${reply.body.slice(0, 300)}`).toBe(200);
    expect(body).toBeDefined();
    const structured = structuredOf(body as Record<string, unknown>);
    expect(typeof structured.responseId, 'responseId 应为非空字符串').toBe('string');
    expect(String(structured.responseId).length).toBeGreaterThan(0);
    const queries = structured.queries as Array<Record<string, unknown>> | undefined;
    expect(Array.isArray(queries), `queries 应为数组：${JSON.stringify(structured).slice(0, 300)}`).toBe(true);
    expect(queries).toHaveLength(1);
    expect(queries?.[0]?.query).toBe(SEARCH_QUERY);
    const results = queries?.[0]?.results as Array<Record<string, unknown>> | undefined;
    expect(Array.isArray(results)).toBe(true);
    expect(results?.map((entry) => entry.url)).toEqual(SEARCH_RESULTS.map((r) => r.url));
    expect(results?.map((entry) => entry.title)).toEqual(SEARCH_RESULTS.map((r) => r.title));

    const hit = search.hits.find(
      (h) => h.method === 'GET' && h.path === '/search' && h.query.q?.includes(SEARCH_QUERY) === true,
    );
    expect(hit, '假 SearXNG 应收到带原查询词的 GET /search 请求').toBeDefined();
    expect(hit?.query.format).toBe('json');
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await search.close();
  }
});

test('[WEB-6] fetch 成功：200 带 responseId+urls，假 Jina 提供方收到目标 URL 且正文原样回来', async () => {
  const beforeGate = await snapshotRequireApiKey();
  await clearWebEndpointsConfigQuietly();
  const fetch = await configureFakeFetch();
  try {
    await setRequireApiKey(false);
    const { reply, body } = await postWebEndpoint('/v1/web/fetch', { url: FETCH_TARGET_URL });
    expect(reply.status, `抓取应 200：${reply.body.slice(0, 300)}`).toBe(200);
    expect(body).toBeDefined();
    const structured = structuredOf(body as Record<string, unknown>);
    expect(typeof structured.responseId, 'responseId 应为非空字符串').toBe('string');
    expect(String(structured.responseId).length).toBeGreaterThan(0);
    const urls = structured.urls as Array<Record<string, unknown>> | undefined;
    expect(Array.isArray(urls), `urls 应为数组：${JSON.stringify(structured).slice(0, 300)}`).toBe(true);
    expect(urls).toHaveLength(1);
    expect(urls?.[0]?.url).toBe(FETCH_TARGET_URL);
    expect(String(urls?.[0]?.content ?? '')).toContain(FETCH_BODY_MARKER);
    expect(urls?.[0]?.error).toBeFalsy();

    expect(fetch.hits.length, '假 Jina 提供方应被调用').toBeGreaterThanOrEqual(1);
    expect(
      fetch.hits.some((h) => h.path.includes('fetch-target.example.com')),
      `假 Jina 收到的路径应带目标 URL：${JSON.stringify(fetch.hits)}`,
    ).toBe(true);
  } finally {
    await restoreRequireApiKey(beforeGate);
    await clearWebEndpointsConfigQuietly();
    await fetch.close();
  }
});
