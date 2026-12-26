// tests/panel-web-search-stage2.e2e.ts — web 搜索多供应商阶段 2 黑盒 E2E。
//
// 严格按 e2e/tests/web-search-stage2-cases.md 实现 S1–S9：真实入口是 admin
// ListConfig/SetConfig/ListPlugins 与 /mcp/web 旧版 MCP 会话，假上游全是
// 测试进程内 http server（origin 写法，见用例文档 §1.4）。
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import { adminRpc } from './panel.ts';
import {
  callTool,
  clearConfigKey,
  configItemByKey,
  firstQueryResults,
  listConfigItems,
  listPluginRows,
  listToolNames,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  setConfigValue,
  type ConfigItemWire,
  type ConfigWriteResult,
} from './panel-web-tools.ts';
import {
  BASIC_CONFIG_KEYS,
  EXPECTED_WEB_TOOLS_PREFIX_KEYS,
  KEY_BRAVE_API_KEY,
  KEY_DUCKDUCKGO_API_KEY_LEGACY,
  KEY_OLLAMA_URL,
  LEGACY_SEARCH_PROVIDERS_KEY,
  disableAllWebToolProviders,
  resetWebToolProvidersToDefaults,
  setEnabledWebToolProviders,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  MODEL_CONFIG_KEYS,
  PROJECTED_API_KEY_KEYS,
  PROJECTED_BASE_URL_KEYS,
  clearStage2ConfigQuietly,
  ensurePublicGateway,
  keyForProvider,
  serverLogText,
  startFakeBraveSource,
  startFakeExaSource,
  startFakeTavilySource,
  type FakeRestHit,
} from './panel-web-search.ts';

const QUERY = 'agentfacade e2e websearch stage2 合成查询';
const SECRET_TAVILY = 'sk-TESTONLY-WSEARCH-STAGE2-TAVILY'; // privacy:allow — 编造的样例
const SECRET_BRAVE = 'sk-TESTONLY-WSEARCH-STAGE2-BRAVE'; // privacy:allow — 编造的样例
const SECRET_EXA = 'sk-TESTONLY-WSEARCH-STAGE2-EXA'; // privacy:allow — 编造的样例
const SECRET_NOPE = 'sk-TESTONLY-WSEARCH-STAGE2-NOPE'; // privacy:allow — 编造的样例

const KEY_TAVILY_BASE_URL = keyForProvider('tavily', 'baseUrl');
const KEY_BRAVE_BASE_URL = keyForProvider('brave', 'baseUrl');
const KEY_EXA_BASE_URL = keyForProvider('exa', 'baseUrl');
const KEY_EXA_API_KEY = keyForProvider('exa', 'apiKey');

function urlsOf(result: Awaited<ReturnType<typeof callTool>>): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.url ?? '')
  );
}

function titlesOf(result: Awaited<ReturnType<typeof callTool>>): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.title ?? '')
  );
}

function parseBody(hit: FakeRestHit): Record<string, unknown> {
  return JSON.parse(hit.body) as Record<string, unknown>;
}

async function prepareStage2(): Promise<void> {
  await ensurePublicGateway();
  await clearStage2ConfigQuietly();
  // web-tools 不再是伪插件：配置仍由网关固定组提供（group=gateway、pluginId 空）。
  expect(await pluginRowById('web-tools')).toBeUndefined();
  const config = await listConfigItems();
  const gatewayItem = config.find((item) => item.key === 'WEB_TOOLS_SEARCH_TIMEOUT_MS');
  expect(gatewayItem?.group).toBe('gateway');
  expect(gatewayItem?.pluginId ?? '').toBe('');
}

function expectStringKind(item: ConfigItemWire): void {
  expect(item.kind === 1 || item.kind === 'CONFIG_KIND_STRING').toBe(true);
}

function itemByKey(
  items: ConfigItemWire[],
  key: string
): ConfigItemWire {
  const item = items.find((entry) => entry.key === key);
  expect(item).toBeTruthy();
  return item as ConfigItemWire;
}

async function rawSetConfig(
  key: string,
  value: string,
  clear = false
): Promise<ConfigWriteResult> {
  return adminRpc<ConfigWriteResult>('SetConfig', { key, value, clear });
}

test('[WSE2-S1] 目录投影全集与字段', async () => {
  await prepareStage2();
  try {
    const items = await listConfigItems();
    const webToolsItems = items.filter((item) =>
      String(item.key ?? '').startsWith('WEB_TOOLS_')
    );
    const keys = webToolsItems.map((item) => String(item.key ?? ''));

    // key 去重：任何 key 出现两次即红。
    expect(new Set(keys).size).toBe(keys.length);

    // 全集：59 个期望键（base 26 + api-key 23 + 基本前缀 6 + _MODEL 4）+ 至多一个历史遗留 duckduckgo API key（最多 60）；已删的 WEB_TOOLS_SEARCH_PROVIDERS 与已移除的 WEB_TOOLS_ALLOW_PRIVATE_HOSTS 都不在其中（provider 基址无私网校验门禁，本地假上游无需开关）。
    expect(keys.length).toBeGreaterThanOrEqual(59);
    expect(keys).not.toContain(LEGACY_SEARCH_PROVIDERS_KEY);
    expect(keys).not.toContain('WEB_TOOLS_ALLOW_PRIVATE_HOSTS');
    expect(keys.length).toBeLessThanOrEqual(60);
    const withoutLegacy = keys.filter(
      (key) => key !== KEY_DUCKDUCKGO_API_KEY_LEGACY
    );
    expect([...withoutLegacy].sort()).toEqual(
      [...EXPECTED_WEB_TOOLS_PREFIX_KEYS].sort()
    );
    expect(new Set(withoutLegacy).size).toBe(59);
    expect(PROJECTED_BASE_URL_KEYS.length).toBe(26);
    expect(PROJECTED_API_KEY_KEYS.length).toBe(23);

    for (const key of [
      ...PROJECTED_BASE_URL_KEYS,
      ...PROJECTED_API_KEY_KEYS,
    ]) {
      const item = itemByKey(items, key);
      expect(item.pluginId ?? '').toBe('');
      expect(item.group).toBe('gateway');
      expect(typeof item.label).toBe('string');
      expect(String(item.label ?? '').length).toBeGreaterThan(0);
      expect(typeof item.description).toBe('string');
      expect(String(item.description ?? '').length).toBeGreaterThan(0);
      expectStringKind(item);
    }

    for (const key of PROJECTED_API_KEY_KEYS) {
      const item = itemByKey(items, key);
      expect(item.secret).toBe(true);
      expect(String(item.description ?? '')).toContain('只写不读');
    }
    expect(itemByKey(items, KEY_TAVILY_API_KEY).label).toMatch(/Tavily/);
    expect(itemByKey(items, KEY_BRAVE_API_KEY).label).toMatch(/Brave/);
    expect(itemByKey(items, KEY_EXA_API_KEY).label).toMatch(/Exa/);

    for (const key of PROJECTED_BASE_URL_KEYS) {
      const item = itemByKey(items, key);
      expect(item.secret).not.toBe(true);
    }
    expect(itemByKey(items, KEY_TAVILY_BASE_URL).fallback).toBe(
      'https://api.tavily.com/search'
    );
    expect(itemByKey(items, KEY_BRAVE_BASE_URL).fallback).toBe(
      'https://api.search.brave.com/res/v1/web/search'
    );
    expect(itemByKey(items, KEY_EXA_BASE_URL).fallback).toBe(
      'https://api.exa.ai/search'
    );
    expect(itemByKey(items, KEY_SEARXNG_URL).fallback ?? '').toBe('');
    expect(itemByKey(items, KEY_OLLAMA_URL).fallback ?? '').toBe('');
    for (const key of PROJECTED_BASE_URL_KEYS) {
      if (
        key === KEY_SEARXNG_URL ||
        key === KEY_OLLAMA_URL
      ) {
        continue;
      }
      const fallback = itemByKey(items, key).fallback;
      expect(typeof fallback).toBe('string');
      expect(String(fallback ?? '').length).toBeGreaterThan(0);
    }

    // 历史遗留项若出现，须满足与其他 API key 项相同的投影字段。
    const legacy = items.find(
      (item) => item.key === KEY_DUCKDUCKGO_API_KEY_LEGACY
    );
    if (legacy) {
      expect(legacy.secret).toBe(true);
      expect(legacy.pluginId ?? '').toBe('');
      expect(legacy.group).toBe('gateway');
      expect(String(legacy.label ?? '').length).toBeGreaterThan(0);
    }

    // 8 个基本配置项仍在（废弃的 MCP_WEB_FETCH_ENABLED 与已移除的 WEB_TOOLS_ALLOW_PRIVATE_HOSTS 已从面板配置目录删除；阶段 5 起含模型搜索超时键）。
    expect(BASIC_CONFIG_KEYS.length).toBe(8);
    for (const key of BASIC_CONFIG_KEYS) {
      const item = itemByKey(items, key);
      expect(item.pluginId ?? '').toBe('');
      expect(item.group).toBe('gateway');
      expect(String(item.label ?? '').length).toBeGreaterThan(0);
    }
    expect(items.some((item) => item.key === LEGACY_SEARCH_PROVIDERS_KEY)).toBe(false);
    // 四个 _MODEL 键同为 web-tools/gateway 投影、非 secret（阶段 5 descriptor 配置面）。
    for (const key of MODEL_CONFIG_KEYS) {
      const item = itemByKey(items, key);
      expect(item.pluginId ?? '').toBe('');
      expect(item.group).toBe('gateway');
      expect(String(item.label ?? '').length).toBeGreaterThan(0);
      expect(item.secret).not.toBe(true);
    }
  } finally {
    await clearStage2ConfigQuietly();
  }
});

test('[WSE2-S2] secret 只写不读；base URL 可读回', async () => {
  await prepareStage2();
  const tavily = await startFakeTavilySource();
  const brave = await startFakeBraveSource();
  try {
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);
    await setConfigValue(KEY_BRAVE_API_KEY, SECRET_BRAVE);
    await setConfigValue(KEY_TAVILY_BASE_URL, tavily.origin);

    const items = await listConfigItems();
    const tavilyKey = itemByKey(items, KEY_TAVILY_API_KEY);
    const braveKey = itemByKey(items, KEY_BRAVE_API_KEY);
    const tavilyBase = itemByKey(items, KEY_TAVILY_BASE_URL);

    for (const item of [tavilyKey, braveKey]) {
      expect(item.secret).toBe(true);
      expect(item.hasValue).toBe(true);
      expect(item.value ?? '').toBe('');
      expect(item.overrideValue ?? '').toBe('');
    }
    expect(JSON.stringify(items)).not.toContain(SECRET_TAVILY);
    expect(JSON.stringify(items)).not.toContain(SECRET_BRAVE);
    expect(JSON.stringify(await listPluginRows())).not.toContain(SECRET_TAVILY);
    expect(JSON.stringify(await listPluginRows())).not.toContain(SECRET_BRAVE);

    expect(tavilyBase.secret).not.toBe(true);
    expect(tavilyBase.hasValue).toBe(true);
    expect(tavilyBase.value).toBe(tavily.origin);
    expect(tavilyBase.overrideValue).toBe(tavily.origin);

    await clearConfigKey(KEY_TAVILY_API_KEY);
    await clearConfigKey(KEY_BRAVE_API_KEY);
    const cleared = await listConfigItems();
    expect(itemByKey(cleared, KEY_TAVILY_API_KEY).hasValue).toBeFalsy();
    expect(itemByKey(cleared, KEY_BRAVE_API_KEY).hasValue).toBeFalsy();
    expect(JSON.stringify(cleared)).not.toContain(SECRET_TAVILY);
    expect(JSON.stringify(cleared)).not.toContain(SECRET_BRAVE);
  } finally {
    await clearStage2ConfigQuietly();
    await Promise.all([tavily.close(), brave.close()]);
  }
});

test('[WSE2-S3] tavily 经投影配置打到假上游（body 认证）', async () => {
  await prepareStage2();
  const fake = await startFakeTavilySource();
  try {
    await setEnabledWebToolProviders(['tavily']);
    await setConfigValue(KEY_TAVILY_BASE_URL, fake.origin);
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);

    const init = await openLegacyMcpSession('web');
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');

    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(result.isError).not.toBe(true);

    const hit = fake.hits.find((entry) => {
      if (entry.method !== 'POST' || entry.path !== '/search') return false;
      try {
        const body = parseBody(entry);
        return (
          body.api_key === SECRET_TAVILY &&
          body.query === QUERY &&
          body.max_results === 2
        );
      } catch {
        return false;
      }
    });
    expect(hit).toBeTruthy();
    expect(fake.hits.length).toBeGreaterThanOrEqual(1);

    expect(urlsOf(result)).toEqual([
      'https://tavily.example.com/one',
      'https://tavily.example.com/two',
    ]);
    expect(titlesOf(result)).toEqual([
      'E2E tavily-结果一',
      'E2E tavily-结果二',
    ]);
    expect(resultText(result)).toContain('E2E tavily 答案');

    expect(JSON.stringify(result)).not.toContain(SECRET_TAVILY);
    expect(resultText(result)).not.toContain(SECRET_TAVILY);
    const logs = serverLogText();
    expect(logs).not.toContain(SECRET_TAVILY);
    expect(logs).not.toContain(QUERY);

    // 密钥只在声明位置（body.api_key）：query 参数与全部请求头都不含。
    const found = hit as FakeRestHit;
    for (const value of Object.values(found.query)) {
      expect(value).not.toContain(SECRET_TAVILY);
    }
    for (const value of Object.values(found.headers)) {
      expect(value).not.toContain(SECRET_TAVILY);
    }
  } finally {
    await clearStage2ConfigQuietly();
    await fake.close();
  }
});

test('[WSE2-S4] brave 经投影配置打到假上游（header 认证）', async () => {
  await prepareStage2();
  const fake = await startFakeBraveSource();
  try {
    await setEnabledWebToolProviders(['brave']);
    await setConfigValue(KEY_BRAVE_BASE_URL, fake.origin);
    await setConfigValue(KEY_BRAVE_API_KEY, SECRET_BRAVE);

    const init = await openLegacyMcpSession('web');
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');

    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
      recencyFilter: 'week',
    });
    expect(result.isError).not.toBe(true);

    const hit = fake.hits.find(
      (entry) =>
        entry.method === 'GET' &&
        entry.path === '/res/v1/web/search' &&
        entry.headers['x-subscription-token'] === SECRET_BRAVE &&
        String(entry.query.q ?? '').includes(QUERY) &&
        entry.query.count === '2' &&
        entry.query.freshness === 'week'
    );
    expect(hit).toBeTruthy();
    expect(fake.hits.length).toBeGreaterThanOrEqual(1);

    expect(urlsOf(result)).toEqual([
      'https://brave.example.com/one',
      'https://brave.example.com/two',
    ]);
    expect(resultText(result)).toContain('E2E brave-结果一');
    expect(titlesOf(result)[0]).toContain('E2E brave-结果一');

    expect(JSON.stringify(result)).not.toContain(SECRET_BRAVE);
    expect(resultText(result)).not.toContain(SECRET_BRAVE);
    const logs = serverLogText();
    expect(logs).not.toContain(SECRET_BRAVE);
    expect(logs).not.toContain(QUERY);

    // 密钥只在声明位置（x-subscription-token 头）：query 与 body 不含。
    const found = hit as FakeRestHit;
    for (const value of Object.values(found.query)) {
      expect(value).not.toContain(SECRET_BRAVE);
    }
    expect(found.body).not.toContain(SECRET_BRAVE);
    for (const [name, value] of Object.entries(found.headers)) {
      if (name === 'x-subscription-token') continue;
      expect(value).not.toContain(SECRET_BRAVE);
    }
  } finally {
    await clearStage2ConfigQuietly();
    await fake.close();
  }
});

test('[WSE2-S5] exa 参数映射完整性', async () => {
  await prepareStage2();
  const fake = await startFakeExaSource();
  try {
    await setEnabledWebToolProviders(['exa']);
    await setConfigValue(KEY_EXA_BASE_URL, fake.origin);
    await setConfigValue(KEY_EXA_API_KEY, SECRET_EXA);

    const init = await openLegacyMcpSession('web');
    expect(await listToolNames(init.session)).toContain('web_search');

    const first = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 3,
    });
    expect(first.isError).not.toBe(true);
    expect(urlsOf(first)).toContain('https://exa.example.com/one');
    expect(resultText(first)).toContain('E2E exa-结果一');
    const hitsAfterFirst = fake.hits.length;
    expect(hitsAfterFirst).toBeGreaterThanOrEqual(1);
    const firstHit = fake.hits[hitsAfterFirst - 1] as FakeRestHit;
    expect(firstHit.method).toBe('POST');
    expect(firstHit.path).toBe('/search');
    expect(firstHit.headers['x-api-key']).toBe(SECRET_EXA);
    const firstBody = parseBody(firstHit);
    expect(firstBody.query).toBe(QUERY);
    expect(firstBody.numResults).toBe(3);

    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 3,
      recencyFilter: 'week',
      domainFilter: ['example.com'], // privacy:allow — 编造的样例
    });
    expect(second.isError).not.toBe(true);
    expect(urlsOf(second)).toContain('https://exa.example.com/one');
    expect(resultText(second)).toContain('E2E exa-结果一');
    expect(fake.hits.length).toBeGreaterThan(hitsAfterFirst);
    const secondHit = fake.hits[fake.hits.length - 1] as FakeRestHit;
    const secondBody = parseBody(secondHit);
    expect(secondBody.includeDomains).toEqual(['example.com']); // privacy:allow — 编造的样例
    expect(typeof secondBody.startPublishedDate).toBe('string');
    expect(
      String(secondBody.startPublishedDate ?? '').length
    ).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(String(secondBody.startPublishedDate)))).toBe(
      false
    );
    expect(secondBody.query).toBe(QUERY);
    expect(secondBody.numResults).toBe(3);

    for (const result of [first, second]) {
      expect(JSON.stringify(result)).not.toContain(SECRET_EXA);
      expect(resultText(result)).not.toContain(SECRET_EXA);
    }
    const logs = serverLogText();
    expect(logs).not.toContain(SECRET_EXA);
    expect(logs).not.toContain(QUERY);
  } finally {
    await clearStage2ConfigQuietly();
    await fake.close();
  }
});

test('[WSE2-S6] 清回默认后行为回退', async () => {
  await prepareStage2();
  const fake = await startFakeTavilySource();
  try {
    await setEnabledWebToolProviders(['tavily']);
    await setConfigValue(KEY_TAVILY_BASE_URL, fake.origin);
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);

    const init = await openLegacyMcpSession('web');
    const sessionId = init.session.sessionId;
    expect(sessionId.length).toBeGreaterThan(0);

    const baseline = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(baseline.isError).not.toBe(true);
    expect(urlsOf(baseline)).toContain('https://tavily.example.com/one');
    const h0 = fake.hits.length;
    expect(h0).toBeGreaterThanOrEqual(1);

    await clearConfigKey(KEY_TAVILY_API_KEY);
    const afterKeyClear = itemByKey(
      await listConfigItems(),
      KEY_TAVILY_API_KEY
    );
    expect(afterKeyClear.hasValue).toBeFalsy();
    expect(afterKeyClear.value ?? '').toBe('');
    expect(JSON.stringify(await listConfigItems())).not.toContain(SECRET_TAVILY);

    await clearConfigKey(KEY_TAVILY_BASE_URL);
    const afterBaseClear = itemByKey(
      await listConfigItems(),
      KEY_TAVILY_BASE_URL
    );
    expect(afterBaseClear.value).toBe('https://api.tavily.com/search');
    expect(afterBaseClear.overrideValue ?? '').toBe('');

    expect(init.session.sessionId).toBe(sessionId);
    const namesAfterKeyClear = await listToolNames(init.session);
    expect(namesAfterKeyClear).not.toContain('web_search');
    const unavailable = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(unavailable.isError).toBe(true);
    expect(resultText(unavailable)).toMatch(/not available|no search provider|no enabled search provider/i);
    expect(fake.hits.length).toBe(h0);

    await resetWebToolProvidersToDefaults();
    expect(init.session.sessionId).toBe(sessionId);
    // RPC 回到默认六源后 web_search 重新出现在目录里；但本用例不触发搜索调用
    // （默认源基址未全指到假源，触发会真外呼），只钉目录与假 tavily 源零新增命中。
    const namesAfterDefaultsReset = await listToolNames(init.session);
    expect(namesAfterDefaultsReset).toContain('web_search');
    expect(fake.hits.length).toBe(h0);
    // 全禁用只能经 RPC 禁用全部：禁用后 web_search 再次消失且不复活，假源仍不被打。
    await disableAllWebToolProviders();
    const namesAfterDisableAll = await listToolNames(init.session);
    expect(namesAfterDisableAll).not.toContain('web_search');
    const namesAfterDisableAllAgain = await listToolNames(init.session);
    expect(namesAfterDisableAllAgain).not.toContain('web_search');
    expect(fake.hits.length).toBe(h0);
  } finally {
    await clearStage2ConfigQuietly();
    await fake.close();
  }
});

test('[WSE2-S7] 投影键可写、未投影键被拒', async () => {
  await prepareStage2();
  try {
    const unknown = await rawSetConfig('WEB_TOOLS_NOPE_API_KEY', SECRET_NOPE);
    expect(unknown.ok).not.toBe(true);
    expect(String(unknown.message ?? '')).toContain('无法识别的配置项');

    // 已删的启用列表键与聚合键同样不可再写（状态只在 web_tool_provider 表）。
    const legacyList = await rawSetConfig(LEGACY_SEARCH_PROVIDERS_KEY, 'tavily');
    expect(legacyList.ok).not.toBe(true);
    const legacyAggregate = await rawSetConfig('WEB_TOOLS_TAVILY_AGGREGATE', 'false');
    expect(legacyAggregate.ok).not.toBe(true);
    // 已移除的私网开关键同样不可再写（provider 基址不再有私网校验门禁）。
    const removedPrivate = await rawSetConfig('WEB_TOOLS_ALLOW_PRIVATE_HOSTS', 'true');
    expect(removedPrivate.ok).not.toBe(true);

    const projected = await rawSetConfig(
      KEY_TAVILY_BASE_URL,
      'http://127.0.0.1:1'
    );
    expect(projected.ok).toBe(true);
    await clearConfigKey(KEY_TAVILY_BASE_URL);
    const cleared = await configItemByKey(KEY_TAVILY_BASE_URL);
    expect(cleared?.overrideValue ?? '').toBe('');

    const emptyKey = await rawSetConfig('', 'x');
    expect(emptyKey.ok).not.toBe(true);
    expect(String(emptyKey.message ?? '').length).toBeGreaterThan(0);
  } finally {
    await clearStage2ConfigQuietly();
  }
});

test('[WSE2-S8] base URL 热更新（换假上游端口）', async () => {
  await prepareStage2();
  const fakeA = await startFakeTavilySource({
    results: [
      {
        title: 'E2E tavily-甲源',
        url: 'https://tavily-a.example.com/one',
        content: '合成摘要甲源',
      },
    ],
  });
  const fakeB = await startFakeTavilySource({
    results: [
      {
        title: 'E2E tavily-乙源',
        url: 'https://tavily-b.example.com/one',
        content: '合成摘要乙源',
      },
    ],
  });
  try {
    await setEnabledWebToolProviders(['tavily']);
    await setConfigValue(KEY_TAVILY_BASE_URL, fakeA.origin);
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);

    const init = await openLegacyMcpSession('web');
    const sessionId = init.session.sessionId;
    const first = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(first.isError).not.toBe(true);
    expect(urlsOf(first)).toContain('https://tavily-a.example.com/one');
    expect(urlsOf(first)).not.toContain('https://tavily-b.example.com/one');
    expect(fakeA.hits.length).toBeGreaterThanOrEqual(1);
    expect(fakeB.hits.length).toBe(0);
    const aHitsAfterFirst = fakeA.hits.length;

    await setConfigValue(KEY_TAVILY_BASE_URL, fakeB.origin);
    expect(init.session.sessionId).toBe(sessionId);
    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(second.isError).not.toBe(true);
    expect(urlsOf(second)).toContain('https://tavily-b.example.com/one');
    expect(urlsOf(second)).not.toContain('https://tavily-a.example.com/one');
    expect(fakeB.hits.length).toBeGreaterThanOrEqual(1);
    expect(fakeA.hits.length).toBe(aHitsAfterFirst);
  } finally {
    await clearStage2ConfigQuietly();
    await Promise.all([fakeA.close(), fakeB.close()]);
  }
});

test('[WSE2-S9] 迁移后单源失败隔离仍成立且错误不泄密', async () => {
  await prepareStage2();
  const tavily = await startFakeTavilySource();
  const brave = await startFakeBraveSource();
  try {
    tavily.setMode('http500');
    await setEnabledWebToolProviders(['tavily', 'brave']);
    await setConfigValue(KEY_TAVILY_BASE_URL, tavily.origin);
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);
    await setConfigValue(KEY_BRAVE_BASE_URL, brave.origin);
    await setConfigValue(KEY_BRAVE_API_KEY, SECRET_BRAVE);

    const init = await openLegacyMcpSession('web');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);

    const urls = urlsOf(result);
    expect(urls).toContain('https://brave.example.com/one');
    expect(urls).toContain('https://brave.example.com/two');
    for (const url of urls) {
      expect(url).not.toContain('tavily.example.com');
    }
    expect(tavily.hits.length).toBeGreaterThanOrEqual(1);
    expect(brave.hits.length).toBeGreaterThanOrEqual(1);

    const text = resultText(result);
    expect(text).toMatch(/tavily/i);
    expect(text).toContain('E2E brave-结果一');

    expect(JSON.stringify(result)).not.toContain(SECRET_TAVILY);
    expect(JSON.stringify(result)).not.toContain(SECRET_BRAVE);
    expect(text).not.toContain(SECRET_TAVILY);
    expect(text).not.toContain(SECRET_BRAVE);
    const logs = serverLogText();
    expect(logs).not.toContain(SECRET_TAVILY);
    expect(logs).not.toContain(SECRET_BRAVE);
    expect(logs).not.toContain(QUERY);
    expect(text).not.toContain('x-subscription-token');
    expect(text).not.toContain('api_key');
  } finally {
    await clearStage2ConfigQuietly();
    await Promise.all([tavily.close(), brave.close()]);
  }
});
