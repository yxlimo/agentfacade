// tests/panel-web-search-stage5.e2e.ts — web 搜索多供应商阶段 5 的黑盒 E2E。
//
// 严格按 e2e/tests/web-search-stage5-cases.md 的 WSE5-S1..S11 实现：真实入口是
// admin RPC（ListConfig / SetConfig / ListWebToolProviders /
// SetWebToolProviderState）、/mcp/web 的旧版 MCP 会话与真实浏览器面板；
// 假上游全是测试进程内 http server（模型搜索按路径后缀匹配，SERP 复用
// startFakeRestSource 全等路径）。
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { openAdminPage } from './panel.ts';
import {

  WEB_TOOLS_PLUGIN_ID,
  callTool,
  clearConfigKey,
  configItemByKey,
  firstQueryResults,
  listConfigItems,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  setConfigValue,
} from './panel-web-tools.ts';
import {
  GEMINI_GROUNDING_BODY,
  KEY_GEMINI_API_KEY,
  KEY_GEMINI_BASE_URL,
  KEY_MISTRAL_API_KEY,
  KEY_MISTRAL_BASE_URL,
  KEY_SEARCH_TIMEOUT_MS,
  disableAllWebToolProviders,
  KEY_MODEL_SEARCH_TIMEOUT_MS,
  KEY_OPENAI_API_KEY,
  KEY_OPENAI_BASE_URL,
  KEY_SERPAPI_API_KEY,
  KEY_SERPAPI_BASE_URL,
  KEY_SERPER_API_KEY,
  KEY_SERPER_BASE_URL,
  KEY_XAI_API_KEY,
  KEY_XAI_BASE_URL,
  MISTRAL_CONVERSATIONS_BODY,
  OPENAI_ANSWER_ONLY_BODY,
  OPENAI_EMPTY_BODY,
  OPENAI_RESPONSES_BODY,
  SERPAPI_FAKE_BODY,
  SERPER_FAKE_BODY,
  XAI_RESPONSES_BODY,
  clearStage5ConfigQuietly,
  ensurePublicGateway,
  listWebToolProviders,
  listWebToolProviderTemplates,
  rpcAddWebToolProvider,
  ALL_PROJECTED_PROVIDER_IDS,
  serverLogText,
  setWebToolProviderState,
  startFakeModelSource,
  startFakeRestSource,

  type FakeRestSource,
  type WebToolProviderWire,
} from './panel-web-search.ts';

const QUERY = 'agentfacade e2e websearch stage5 合成查询';
const SECRET_OPENAI = 'sk-TESTONLY-WSEARCH-STAGE5-OPENAI'; // privacy:allow — 编造的样例
const SECRET_XAI = 'sk-TESTONLY-WSEARCH-STAGE5-XAI'; // privacy:allow — 编造的样例
const SECRET_GEMINI = 'sk-TESTONLY-WSEARCH-STAGE5-GEMINI'; // privacy:allow — 编造的样例
const SECRET_MISTRAL = 'sk-TESTONLY-WSEARCH-STAGE5-MISTRAL'; // privacy:allow — 编造的样例
const SECRET_SERPER = 'sk-TESTONLY-WSEARCH-STAGE5-SERPER'; // privacy:allow — 编造的样例
const SECRET_SERPAPI = 'sk-TESTONLY-WSEARCH-STAGE5-SERPAPI'; // privacy:allow — 编造的样例
const ALL_SECRETS = [
  SECRET_OPENAI,
  SECRET_XAI,
  SECRET_GEMINI,
  SECRET_MISTRAL,
  SECRET_SERPER,
  SECRET_SERPAPI,
];

// ── 共用前置与断言 ─────────────────────────────────────────────────────────────

async function resetStage5(): Promise<void> {
  await ensurePublicGateway();
  await clearStage5ConfigQuietly();
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  // 规范基线必须是显式空行：clear 只恢复 fresh 默认 DuckDuckGo（启用且会真实外呼），
  // 本文件各源经 RPC 启用时不应让默认源参与聚合/外呼。
  await disableAllWebToolProviders();
  expect(row).toBeDefined();
  expect(row?.state).toBe('PLUGIN_STATE_ACTIVE');
}

function providerById(
  providers: WebToolProviderWire[],
  id: string
): WebToolProviderWire {
  const found = providers.find((item) => item.id === id);
  expect(found).toBeDefined();
  return found as WebToolProviderWire;
}

type ToolResult = Awaited<ReturnType<typeof callTool>>;

function resultFullText(result: ToolResult): string {
  return `${resultText(result)}\n${JSON.stringify(result)}`;
}

function urlsOf(result: ToolResult): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.url ?? '')
  );
}

function titlesOf(result: ToolResult): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.title ?? '')
  );
}

function snippetsOf(result: ToolResult): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.snippet ?? entry.content ?? '')
  );
}

function parseBody(hit: { body: string }): Record<string, any> {
  return JSON.parse(hit.body || '{}') as Record<string, any>;
}

async function disableProviderQuietly(id: string): Promise<void> {
  await setWebToolProviderState(id, { enabled: false }).catch(() => {});
}

async function cleanup(ids: string[], close: Array<() => Promise<void>>): Promise<void> {
  for (const id of ids) await disableProviderQuietly(id);
  await clearStage5ConfigQuietly();
  for (const fn of close) await fn().catch(() => {});
}

async function enableModelProvider(
  id: string,
  baseKey: string,
  keyKey: string,
  origin: string,
  secret: string
): Promise<void> {
  await setConfigValue(baseKey, origin);
  await setConfigValue(keyKey, secret);
  await setWebToolProviderState(id, { enabled: true, aggregate: true });
}

async function searchOnce(): Promise<{ session: any; result: ToolResult }> {
  const init = await openLegacyMcpSession('web');
  const names = await listToolNames(init.session);
  expect(names).toContain('web_search');
  const result = await callTool(init.session, 'web_search', {
    query: QUERY,
    numResults: 5,
  });
  return { session: init.session, result };
}

function expectNoSecrets(surfaces: Record<string, string>, secrets: string[]): void {
  for (const text of Object.values(surfaces)) {
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
  }
}

function expectConfigKey(
  item: Awaited<ReturnType<typeof configItemByKey>>,
  key: string
): NonNullable<Awaited<ReturnType<typeof configItemByKey>>> {
  expect(item).toBeDefined();
  const found = item as NonNullable<Awaited<ReturnType<typeof configItemByKey>>>;
  expect(found.pluginId).toBe('web-tools');
  expect(found.group).toBe('gateway');
  expect(String(found.label ?? '').length).toBeGreaterThan(0);
  expect(found.key ?? key).toBe(key);
  return found;
}

// ── 面板弹框零件（沿阶段 3 口径） ─────────────────────────────────────────────

function enableSwitch(dialog: Locator, label: string): Locator {
  return dialog.getByRole('switch', { name: `启用 ${label}` });
}

function aggregateSwitch(dialog: Locator, label: string): Locator {
  return dialog.getByRole('switch', { name: `参与聚合 ${label}` });
}

async function webToolsPluginLabel(): Promise<string> {
  const row = await pluginRowById(WEB_TOOLS_PLUGIN_ID);
  return row?.label || WEB_TOOLS_PLUGIN_ID;
}

async function openWebToolsSettings(
  app: { open(): Promise<void> },
  screen: Screen,
  browser: Browser
): Promise<Locator> {
  const label = await webToolsPluginLabel();
  await app.open();
  await openAdminPage(screen, browser, {
    link: '插件列表',
    heading: '插件列表',
    url: '/admin/quota-plugins',
  });
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: `${label} 的插件设置` }).click();
  const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function reopenWebToolsSettings(
  screen: Screen,
  browser: Browser
): Promise<Locator> {
  const label = await webToolsPluginLabel();
  await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
  const row = screen.getByRole('listitem', { name: `插件 ${label}` });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: `${label} 的插件设置` }).click();
  const dialog = screen.getByRole('dialog', { name: `${label} 的插件设置` });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function enabledSwitchDomLabels(browser: Browser): Promise<string[]> {
  return browser.evaluate<string[]>(
    `[...document.querySelectorAll('[role="dialog"] [role="switch"]')]
      .map((el) => el.getAttribute('aria-label') ?? '')
      .filter((name) => name.startsWith('启用 '))
      .map((name) => name.slice('启用 '.length))`
  );
}

// ── S1–S5：模型内搜索四协议族 ─────────────────────────────────────────────────

test('[WSE5-S1] openai Responses 答案与来源解析', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: OPENAI_RESPONSES_BODY,
    name: 'openai',
  });
  try {
    await enableModelProvider('openai', KEY_OPENAI_BASE_URL, KEY_OPENAI_API_KEY, fake.origin, SECRET_OPENAI);

    const row = providerById(await listWebToolProviders(), 'openai');
    expect(String(row.label ?? '').length).toBeGreaterThan(0);
    expect(row.capabilities?.filter((c) => c === 'answer').length).toBe(1);
    expect(row.enabled).toBe(true);

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);

    const first = firstQueryResults(result);
    expect(first.providers).toEqual(['openai']);
    expect(first.answer).toBe('E2E openai 答案');
    expect(urlsOf(result)).toEqual([
      'https://openai.example.com/one',
      'https://openai.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E openai-结果一', 'E2E openai-结果二']);

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.path.endsWith('/responses')).toBe(true);
    expect(hit.headers['authorization']).toBe(`Bearer ${SECRET_OPENAI}`);
    const body = parseBody(hit);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    expect(tools.filter((t: any) => t?.type === 'web_search').length).toBe(1);
    const include = Array.isArray(body.include) ? body.include : [];
    expect(include.filter((v: any) => v === 'web_search_call.action.sources').length).toBe(1);
    expect(typeof body.input).toBe('string');
    expect(String(body.input)).toContain(QUERY);
    expect(typeof body.model).toBe('string');
    expect(String(body.model).length).toBeGreaterThan(0);

    expectNoSecrets(
      { result: resultFullText(result), logs: serverLogText() },
      [SECRET_OPENAI]
    );
  } finally {
    await cleanup(['openai'], [() => fake.close()]);
  }
});

test('[WSE5-S2] xai Responses 答案与来源解析', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: XAI_RESPONSES_BODY,
    name: 'xai',
  });
  try {
    await enableModelProvider('xai', KEY_XAI_BASE_URL, KEY_XAI_API_KEY, fake.origin, SECRET_XAI);

    const row = providerById(await listWebToolProviders(), 'xai');
    expect(String(row.label ?? '').length).toBeGreaterThan(0);
    expect(row.capabilities?.filter((c) => c === 'answer').length).toBe(1);
    expect(row.enabled).toBe(true);
    expect(row.order).toBe(1);

    const baseItem = expectConfigKey(await configItemByKey(KEY_XAI_BASE_URL), KEY_XAI_BASE_URL);
    expect(baseItem.secret).not.toBe(true);
    expect(baseItem.value).toBe(fake.origin);
    expect(baseItem.fallback).toBe('https://api.x.ai/v1/responses');
    const keyItem = expectConfigKey(await configItemByKey(KEY_XAI_API_KEY), KEY_XAI_API_KEY);
    expect(keyItem.secret).toBe(true);
    expect(keyItem.hasValue).toBe(true);
    expect(keyItem.value ?? '').toBe('');

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);

    const first = firstQueryResults(result);
    expect(first.providers).toEqual(['xai']);
    expect(first.answer).toBe('E2E xai 答案');
    expect(urlsOf(result)).toEqual([
      'https://xai.example.com/one',
      'https://xai.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E xai-结果一', 'E2E xai-结果二']);

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.path.endsWith('/responses')).toBe(true);
    expect(hit.headers['authorization']).toBe(`Bearer ${SECRET_XAI}`);
    const body = parseBody(hit);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    expect(tools.filter((t: any) => t?.type === 'web_search').length).toBe(1);
    const include = Array.isArray(body.include) ? body.include : [];
    expect(include.filter((v: any) => v === 'web_search_call.action.sources').length).toBe(1);
    expect(String(body.input ?? '')).toContain(QUERY);
    expect(typeof body.model).toBe('string');
    expect(String(body.model).length).toBeGreaterThan(0);

    expectNoSecrets(
      {
        result: resultFullText(result),
        logs: serverLogText(),
        config: JSON.stringify(await listConfigItems()),
      },
      [SECRET_XAI]
    );
  } finally {
    await cleanup(['xai'], [() => fake.close()]);
  }
});

test('[WSE5-S3] gemini Grounding 答案与来源解析', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: ':generateContent',
    okBody: GEMINI_GROUNDING_BODY,
    name: 'gemini',
  });
  try {
    await enableModelProvider('gemini', KEY_GEMINI_BASE_URL, KEY_GEMINI_API_KEY, fake.origin, SECRET_GEMINI);

    const row = providerById(await listWebToolProviders(), 'gemini');
    expect(row.capabilities?.filter((c) => c === 'answer').length).toBe(1);
    expect(row.enabled).toBe(true);

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);

    const first = firstQueryResults(result);
    expect(first.providers).toEqual(['gemini']);
    expect(first.answer).toBe('E2E gemini 答案');
    expect(urlsOf(result)).toEqual([
      'https://gemini.example.com/one',
      'https://gemini.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E gemini-结果一', 'E2E gemini-结果二']);

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.path.endsWith(':generateContent')).toBe(true);
    expect(hit.path).toContain('/models/');
    expect(hit.headers['x-goog-api-key']).toBe(SECRET_GEMINI);
    expect(hit.body).toContain('google_search');
    const body = parseBody(hit);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    expect(
      tools.filter((t: any) => t && typeof t === 'object' && 'google_search' in t).length
    ).toBe(1);
    expect(JSON.stringify(body.contents ?? '')).toContain(QUERY);

    expectNoSecrets(
      { result: resultFullText(result), logs: serverLogText() },
      [SECRET_GEMINI]
    );
  } finally {
    await cleanup(['gemini'], [() => fake.close()]);
  }
});

test('[WSE5-S4] mistral Conversations 答案与来源解析', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: '/conversations',
    okBody: MISTRAL_CONVERSATIONS_BODY,
    name: 'mistral',
  });
  try {
    await enableModelProvider('mistral', KEY_MISTRAL_BASE_URL, KEY_MISTRAL_API_KEY, fake.origin, SECRET_MISTRAL);

    const row = providerById(await listWebToolProviders(), 'mistral');
    expect(String(row.label ?? '').length).toBeGreaterThan(0);
    expect(row.capabilities?.filter((c) => c === 'answer').length).toBe(1);
    expect(row.enabled).toBe(true);

    const baseItem = expectConfigKey(await configItemByKey(KEY_MISTRAL_BASE_URL), KEY_MISTRAL_BASE_URL);
    expect(baseItem.value).toBe(fake.origin);
    expect(baseItem.fallback).toBe('https://api.mistral.ai/v1/conversations');
    const keyItem = expectConfigKey(await configItemByKey(KEY_MISTRAL_API_KEY), KEY_MISTRAL_API_KEY);
    expect(keyItem.secret).toBe(true);
    expect(keyItem.value ?? '').toBe('');

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);

    const first = firstQueryResults(result);
    expect(first.providers).toEqual(['mistral']);
    expect(first.answer).toBe('E2E mistral 答案');
    expect(urlsOf(result)).toEqual([
      'https://mistral.example.com/one',
      'https://mistral.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E mistral-结果一', 'E2E mistral-结果二']);
    const snippets = snippetsOf(result);
    expect(snippets[0]).toContain('E2E mistral 摘要一');
    expect(snippets[1]).toContain('E2E mistral 摘要二');

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.path.endsWith('/conversations')).toBe(true);
    expect(hit.headers['authorization']).toBe(`Bearer ${SECRET_MISTRAL}`);
    const body = parseBody(hit);
    expect(typeof body.model).toBe('string');
    expect(String(body.model).length).toBeGreaterThan(0);
    expect('inputs' in body).toBe(true);
    expect(JSON.stringify(body.inputs ?? '')).toContain(QUERY);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    expect(tools.filter((t: any) => t?.type === 'web_search').length).toBe(1);

    expectNoSecrets(
      {
        result: resultFullText(result),
        logs: serverLogText(),
        config: JSON.stringify(await listConfigItems()),
      },
      [SECRET_MISTRAL]
    );
  } finally {
    await cleanup(['mistral'], [() => fake.close()]);
  }
});

test('[WSE5-S5] 无来源有答案算成功、空响应报错', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: OPENAI_RESPONSES_BODY,
    answerOnlyBody: OPENAI_ANSWER_ONLY_BODY,
    emptyBody: OPENAI_EMPTY_BODY,
    name: 'openai',
  });
  try {
    await enableModelProvider('openai', KEY_OPENAI_BASE_URL, KEY_OPENAI_API_KEY, fake.origin, SECRET_OPENAI);
    const init = await openLegacyMcpSession('web');
    expect(await listToolNames(init.session)).toContain('web_search');

    fake.setMode('answerOnly');
    const before1 = fake.hits.length;
    const r1 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r1.isError).not.toBe(true);
    expect(firstQueryResults(r1).answer).toBe('E2E openai 无来源答案');
    expect(firstQueryResults(r1).results ?? []).toEqual([]);
    expect(fake.hits.length - before1).toBe(1);

    fake.setMode('empty');
    const before2 = fake.hits.length;
    const r2 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r2.isError).toBe(true);
    expect(resultText(r2).length).toBeGreaterThan(0);
    expect(resultFullText(r2)).not.toContain(SECRET_OPENAI);
    expect(fake.hits.length - before2).toBe(1);
  } finally {
    await cleanup(['openai'], [() => fake.close()]);
  }
});

// ── S6–S7：SERP 数据化两代表 ──────────────────────────────────────────────────

test('[WSE5-S6] serper SERP 结果映射（header 认证）', async () => {
  await resetStage5();
  const fake: FakeRestSource = await startFakeRestSource({
    path: '/search',
    body: SERPER_FAKE_BODY,
    name: 'serper',
  });
  try {
    await enableModelProvider('serper', KEY_SERPER_BASE_URL, KEY_SERPER_API_KEY, fake.origin, SECRET_SERPER);

    const row = providerById(await listWebToolProviders(), 'serper');
    expect(String(row.label ?? '').length).toBeGreaterThan(0);
    expect(row.enabled).toBe(true);

    const baseItem = expectConfigKey(await configItemByKey(KEY_SERPER_BASE_URL), KEY_SERPER_BASE_URL);
    expect(baseItem.value).toBe(fake.origin);
    expect(baseItem.fallback).toBe('https://google.serper.dev/search');
    const keyItem = expectConfigKey(await configItemByKey(KEY_SERPER_API_KEY), KEY_SERPER_API_KEY);
    expect(keyItem.secret).toBe(true);
    expect(keyItem.value ?? '').toBe('');

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);
    expect(firstQueryResults(result).providers).toEqual(['serper']);
    expect(urlsOf(result)).toEqual([
      'https://serp.example.com/one',
      'https://serp.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E SERP-结果一', 'E2E SERP-结果二']);
    const snippets = snippetsOf(result);
    expect(snippets[0]).toContain('E2E SERP 摘要一');
    expect(snippets[1]).toContain('E2E SERP 摘要二');

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('POST');
    expect(hit.path).toBe('/search');
    expect(hit.headers['x-api-key']).toBe(SECRET_SERPER);
    const body = parseBody(hit);
    expect(String(body.q ?? '')).toContain(QUERY);
    // 认证只在声明位置：query/body/其它头不出现明文密钥。
    for (const value of Object.values(hit.query)) expect(value).not.toContain(SECRET_SERPER);
    expect(hit.body).not.toContain(SECRET_SERPER);
    for (const [name, value] of Object.entries(hit.headers)) {
      if (name === 'x-api-key') continue;
      expect(value).not.toContain(SECRET_SERPER);
    }

    expectNoSecrets(
      {
        result: resultFullText(result),
        logs: serverLogText(),
        config: JSON.stringify(await listConfigItems()),
      },
      [SECRET_SERPER]
    );
  } finally {
    await cleanup(['serper'], [() => fake.close()]);
  }
});

test('[WSE5-S7] serpapi SERP 结果映射（query 认证）', async () => {
  await resetStage5();
  const fake: FakeRestSource = await startFakeRestSource({
    path: '/search.json',
    body: SERPAPI_FAKE_BODY,
    name: 'serpapi',
  });
  try {
    await enableModelProvider('serpapi', KEY_SERPAPI_BASE_URL, KEY_SERPAPI_API_KEY, fake.origin, SECRET_SERPAPI);

    const row = providerById(await listWebToolProviders(), 'serpapi');
    expect(String(row.label ?? '').length).toBeGreaterThan(0);
    expect(row.enabled).toBe(true);
    const baseItem = expectConfigKey(await configItemByKey(KEY_SERPAPI_BASE_URL), KEY_SERPAPI_BASE_URL);
    expect(baseItem.value).toBe(fake.origin);
    expect(baseItem.fallback).toBe('https://serpapi.com/search.json');
    const keyItem = expectConfigKey(await configItemByKey(KEY_SERPAPI_API_KEY), KEY_SERPAPI_API_KEY);
    expect(keyItem.secret).toBe(true);
    expect(keyItem.value ?? '').toBe('');

    const before = fake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);
    expect(firstQueryResults(result).providers).toEqual(['serpapi']);
    expect(urlsOf(result)).toEqual([
      'https://serp.example.com/one',
      'https://serp.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual(['E2E SERP-结果一', 'E2E SERP-结果二']);
    const snippets = snippetsOf(result);
    expect(snippets[0]).toContain('E2E SERP 摘要一');
    expect(snippets[1]).toContain('E2E SERP 摘要二');

    expect(fake.hits.length - before).toBe(1);
    const hit = fake.hits[fake.hits.length - 1];
    expect(hit.method).toBe('GET');
    expect(hit.path).toBe('/search.json');
    expect(hit.query['api_key']).toBe(SECRET_SERPAPI);
    expect(hit.query['q']).toBe(QUERY);
    expect(String(hit.query['engine'] ?? '').length).toBeGreaterThan(0);
    for (const value of Object.values(hit.headers)) {
      expect(value).not.toContain(SECRET_SERPAPI);
    }

    expectNoSecrets(
      {
        result: resultFullText(result),
        logs: serverLogText(),
        config: JSON.stringify(await listConfigItems()),
      },
      [SECRET_SERPAPI]
    );
  } finally {
    await cleanup(['serpapi'], [() => fake.close()]);
  }
});

// ── S8–S9：独立超时配置与行为 ─────────────────────────────────────────────────

test('[WSE5-S8] ListConfig 投影模型搜索超时键', async () => {
  await resetStage5();
  try {
    await clearConfigKey(KEY_MODEL_SEARCH_TIMEOUT_MS).catch(() => {});
    const items = await listConfigItems();
    const matches = items.filter((item) => item.key === KEY_MODEL_SEARCH_TIMEOUT_MS);
    expect(matches.length).toBe(1);
    const item = matches[0];
    expect(item.fallback).toBe('120000');
    expect(item.pluginId).toBe('web-tools');
    expect(item.group).toBe('gateway');
    expect(String(item.label ?? '').length).toBeGreaterThan(0);
    expect(item.secret).not.toBe(true);
    expect(item.value).toBe('120000');

    await setConfigValue(KEY_MODEL_SEARCH_TIMEOUT_MS, '45000');
    const afterSet = await configItemByKey(KEY_MODEL_SEARCH_TIMEOUT_MS);
    expect(afterSet?.value).toBe('45000');
    expect(afterSet?.hasValue).toBe(true);

    await clearConfigKey(KEY_MODEL_SEARCH_TIMEOUT_MS);
    const afterClear = await configItemByKey(KEY_MODEL_SEARCH_TIMEOUT_MS);
    expect(afterClear?.value).toBe('120000');

    const ordinary = await configItemByKey(KEY_SEARCH_TIMEOUT_MS);
    expect(ordinary).toBeDefined();
    expect(ordinary?.fallback).toBe('30000');
    expect(ordinary?.value).toBe('30000');
  } finally {
    await clearStage5ConfigQuietly();
  }
});

test('[WSE5-S9] 独立超时行为', async () => {
  await resetStage5();
  const fake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: OPENAI_RESPONSES_BODY,
    name: 'openai',
  });
  try {
    fake.setDelayMs(1200);
    await enableModelProvider('openai', KEY_OPENAI_BASE_URL, KEY_OPENAI_API_KEY, fake.origin, SECRET_OPENAI);
    const init = await openLegacyMcpSession('web');
    expect(await listToolNames(init.session)).toContain('web_search');

    // 段 1：普通超时短、模型超时默认 → 不截断。
    await setConfigValue(KEY_SEARCH_TIMEOUT_MS, '300');
    await clearConfigKey(KEY_MODEL_SEARCH_TIMEOUT_MS).catch(() => {});
    const before1 = fake.hits.length;
    const r1 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r1.isError).not.toBe(true);
    expect(firstQueryResults(r1).answer).toBe('E2E openai 答案');
    expect(urlsOf(r1)).toEqual([
      'https://openai.example.com/one',
      'https://openai.example.com/two',
    ]);
    expect(fake.hits.length - before1).toBe(1);

    // 段 2：普通超时长、模型超时短 → 被自己的值截断。
    await setConfigValue(KEY_SEARCH_TIMEOUT_MS, '30000');
    await setConfigValue(KEY_MODEL_SEARCH_TIMEOUT_MS, '300');
    const before2 = fake.hits.length;
    const r2 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r2.isError).toBe(true);
    expect(fake.hits.length - before2).toBe(1);
    expect(resultFullText(r2)).not.toContain(SECRET_OPENAI);
  } finally {
    fake.setDelayMs(0);
    await cleanup(['openai'], [() => fake.close()]);
  }
});

// ── S10：面板目录与开关 ───────────────────────────────────────────────────────

test('[WSE5-S10] 面板目录含新 provider，开关经真实 UI 控制调度', async ({
  app,
  screen,
  browser,
}) => {
  await resetStage5();
  const openaiFake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: OPENAI_RESPONSES_BODY,
    name: 'openai',
  });
  const xaiFake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: XAI_RESPONSES_BODY,
    name: 'xai',
  });
  try {
    await setConfigValue(KEY_OPENAI_BASE_URL, openaiFake.origin);
    await setConfigValue(KEY_OPENAI_API_KEY, SECRET_OPENAI);
    await setConfigValue(KEY_XAI_BASE_URL, xaiFake.origin);
    await setConfigValue(KEY_XAI_API_KEY, SECRET_XAI);

    // 新模型：全部 26 家只在模板目录里；model provider 的 answer 能力从模板读。
    const templates0 = await listWebToolProviderTemplates();
    const templateIds0 = templates0.map((item) => item.id);
    expect(new Set(templateIds0).size).toBe(templateIds0.length);
    for (const id of ALL_PROJECTED_PROVIDER_IDS) expect(templateIds0).toContain(id);
    for (const id of ['openai', 'xai', 'gemini', 'mistral']) {
      const row = templates0.find((item) => item.id === id);
      expect(row, `模板应含 ${id}`).toBeDefined();
      expect(row?.capabilities?.filter((c) => c === 'answer').length).toBe(1);
    }

    // 面板行须先 Add 成行：xai/openai 经 RPC 添加后再全禁用（行在、开关关），
    // 之后启停走 UI 点击；其余未添加模板不进弹框主列表。
    await rpcAddWebToolProvider('xai');
    await rpcAddWebToolProvider('openai');
    await disableAllWebToolProviders();
    const providers0 = await listWebToolProviders();
    const ids0 = providers0.map((item) => item.id);
    expect(new Set(ids0).size).toBe(ids0.length);
    expect(ids0).toContain('xai');
    expect(ids0).toContain('openai');
    expect(ids0).not.toContain('gemini');
    const openaiLabel = String(providerById(providers0, 'openai').label);
    const xaiLabel = String(providerById(providers0, 'xai').label);
    expect(openaiLabel.length).toBeGreaterThan(0);
    expect(xaiLabel.length).toBeGreaterThan(0);

    const dialog = await openWebToolsSettings(app, screen, browser);
    await expect(dialog.getByText('搜索源', { exact: true })).toBeVisible();
    const domLabels = await enabledSwitchDomLabels(browser);
    expect(domLabels).toEqual(providers0.map((item) => String(item.label)));
    await expect(enableSwitch(dialog, xaiLabel)).toHaveAttribute('aria-checked', 'false');
    await expect(aggregateSwitch(dialog, xaiLabel)).toHaveAttribute('aria-checked', 'false');
    await expect(enableSwitch(dialog, openaiLabel)).toHaveAttribute('aria-checked', 'false');

    await enableSwitch(dialog, xaiLabel).click();
    await expect(enableSwitch(dialog, xaiLabel)).toHaveAttribute('aria-checked', 'true');
    await enableSwitch(dialog, openaiLabel).click();
    await expect(enableSwitch(dialog, openaiLabel)).toHaveAttribute('aria-checked', 'true');

    let providers = await listWebToolProviders();
    const xaiOn = providerById(providers, 'xai');
    const openaiOn = providerById(providers, 'openai');
    expect(xaiOn.enabled).toBe(true);
    expect(xaiOn.aggregate).toBe(true);
    expect(xaiOn.order).toBe(1);
    expect(openaiOn.enabled).toBe(true);
    expect(openaiOn.aggregate).toBe(true);
    expect(openaiOn.order).toBe(2);

    const openaiBefore1 = openaiFake.hits.length;
    const xaiBefore1 = xaiFake.hits.length;
    const init = await openLegacyMcpSession('web');
    expect(await listToolNames(init.session)).toContain('web_search');
    const r1 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r1.isError).not.toBe(true);
    expect(openaiFake.hits.length - openaiBefore1).toBeGreaterThanOrEqual(1);
    expect(xaiFake.hits.length - xaiBefore1).toBeGreaterThanOrEqual(1);
    const full1 = resultFullText(r1);
    expect(full1).toContain('https://openai.example.com/one');
    expect(full1).toContain('https://xai.example.com/one');

    await aggregateSwitch(dialog, xaiLabel).click();
    await expect(aggregateSwitch(dialog, xaiLabel)).toHaveAttribute('aria-checked', 'false');
    providers = await listWebToolProviders();
    const xaiAggOff = providerById(providers, 'xai');
    expect(xaiAggOff.enabled).toBe(true);
    expect(xaiAggOff.aggregate).toBe(false);
    expect(xaiAggOff.order).toBe(1);

    const openaiBefore2 = openaiFake.hits.length;
    const xaiBefore2 = xaiFake.hits.length;
    const r2 = await callTool(init.session, 'web_search', { query: QUERY, numResults: 5 });
    expect(r2.isError).not.toBe(true);
    expect(xaiFake.hits.length - xaiBefore2).toBe(0);
    expect(openaiFake.hits.length - openaiBefore2).toBeGreaterThanOrEqual(1);
    expect(resultFullText(r2)).not.toContain('https://xai.example.com/one');

    await browser.reload();
    const reopened = await reopenWebToolsSettings(screen, browser);
    await expect(enableSwitch(reopened, xaiLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(reopened, xaiLabel)).toHaveAttribute('aria-checked', 'false');
    await expect(enableSwitch(reopened, openaiLabel)).toHaveAttribute('aria-checked', 'true');
    await expect(aggregateSwitch(reopened, openaiLabel)).toHaveAttribute('aria-checked', 'true');
    // reload 后 RPC 仍是同一服务端状态（不是浏览器本地状态）。
    providers = await listWebToolProviders();
    expect(providerById(providers, 'xai').aggregate).toBe(false);
    expect(providerById(providers, 'openai').enabled).toBe(true);

  } finally {
    await cleanup(['openai', 'xai'], [() => openaiFake.close(), () => xaiFake.close()]);
  }
});

// ── S11：聚合失败隔离 + 全面脱敏 ─────────────────────────────────────────────

test('[WSE5-S11] 聚合失败隔离与全面脱敏', async () => {
  await resetStage5();
  const openaiFake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: OPENAI_RESPONSES_BODY,
    name: 'openai',
  });
  const mistralFake = await startFakeModelSource({
    pathSuffix: '/conversations',
    okBody: MISTRAL_CONVERSATIONS_BODY,
    name: 'mistral',
  });
  mistralFake.setMode('http500');
  const xaiFake = await startFakeModelSource({
    pathSuffix: '/responses',
    okBody: XAI_RESPONSES_BODY,
    name: 'xai',
  });
  const geminiFake = await startFakeModelSource({
    pathSuffix: ':generateContent',
    okBody: GEMINI_GROUNDING_BODY,
    name: 'gemini',
  });
  const serperFake: FakeRestSource = await startFakeRestSource({
    path: '/search',
    body: SERPER_FAKE_BODY,
    name: 'serper',
  });
  const serpapiFake: FakeRestSource = await startFakeRestSource({
    path: '/search.json',
    body: SERPAPI_FAKE_BODY,
    name: 'serpapi',
  });
  try {
    // 六家 base/key 全写好（未启用四家只为脱敏全扫面供值）。
    await setConfigValue(KEY_OPENAI_BASE_URL, openaiFake.origin);
    await setConfigValue(KEY_OPENAI_API_KEY, SECRET_OPENAI);
    await setConfigValue(KEY_XAI_BASE_URL, xaiFake.origin);
    await setConfigValue(KEY_XAI_API_KEY, SECRET_XAI);
    await setConfigValue(KEY_GEMINI_BASE_URL, geminiFake.origin);
    await setConfigValue(KEY_GEMINI_API_KEY, SECRET_GEMINI);
    await setConfigValue(KEY_MISTRAL_BASE_URL, mistralFake.origin);
    await setConfigValue(KEY_MISTRAL_API_KEY, SECRET_MISTRAL);
    await setConfigValue(KEY_SERPER_BASE_URL, serperFake.origin);
    await setConfigValue(KEY_SERPER_API_KEY, SECRET_SERPER);
    await setConfigValue(KEY_SERPAPI_BASE_URL, serpapiFake.origin);
    await setConfigValue(KEY_SERPAPI_API_KEY, SECRET_SERPAPI);
    await setWebToolProviderState('openai', { enabled: true, aggregate: true });
    await setWebToolProviderState('mistral', { enabled: true, aggregate: true });

    const openaiBefore = openaiFake.hits.length;
    const mistralBefore = mistralFake.hits.length;
    const { result } = await searchOnce();
    expect(result.isError).not.toBe(true);

    const first = firstQueryResults(result);
    expect(first.providers).toEqual(['openai']);
    expect(urlsOf(result)).toEqual([
      'https://openai.example.com/one',
      'https://openai.example.com/two',
    ]);
    expect(resultFullText(result)).not.toContain('mistral.example.com');
    expect(resultText(result)).toContain('500');
    expect(resultText(result)).toContain('E2E openai 答案');
    expect(openaiFake.hits.length - openaiBefore).toBe(1);
    expect(mistralFake.hits.length - mistralBefore).toBe(1);

    const openaiHit = openaiFake.hits[openaiFake.hits.length - 1];
    const mistralHit = mistralFake.hits[mistralFake.hits.length - 1];
    expect(openaiHit.headers['authorization']).toBe(`Bearer ${SECRET_OPENAI}`);
    expect(mistralHit.headers['authorization']).toBe(`Bearer ${SECRET_MISTRAL}`);

    expectNoSecrets(
      {
        resultText: resultText(result),
        resultJson: JSON.stringify(result),
        logs: serverLogText(),
        config: JSON.stringify(await listConfigItems()),
        providers: JSON.stringify(await listWebToolProviders()),
      },
      ALL_SECRETS
    );
  } finally {
    await cleanup(
      ['openai', 'mistral'],
      [
        () => openaiFake.close(),
        () => mistralFake.close(),
        () => xaiFake.close(),
        () => geminiFake.close(),
        () => serperFake.close(),
        () => serpapiFake.close(),
      ]
    );
  }
});
