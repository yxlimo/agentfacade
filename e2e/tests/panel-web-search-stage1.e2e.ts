// tests/panel-web-search-stage1.e2e.ts — web 搜索多供应商阶段 1 的黑盒 E2E。
//
// 严格按 e2e/tests/web-search-stage1-cases.md 的 13 条用例实现：真实入口是
// /mcp/web 的旧版 MCP 会话与 admin RPC，假上游全是测试进程内 http server。
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  callTool,
  gatewayRequest,
  clearConfigKey,
  firstQueryResults,
  listConfigItems,
  listPluginRows,
  listToolNames,
  listTools,
  openLegacyMcpSession,
  resultText,
  setConfigValue,
} from './panel-web-tools.ts';
import {
  KEY_ALLOW_PRIVATE_HOSTS,
  KEY_BRAVE_API_KEY,
  KEY_OLLAMA_URL,
  KEY_SEARCH_PROVIDERS,
  KEY_SEARXNG_URL,
  KEY_TAVILY_API_KEY,
  clearWebSearchConfigQuietly,
  ensurePublicGateway,
  linkBarrier,
  serverLogText,
  startFakeOllamaSource,
  startFakeSearxngSource,
  type FakeSearchSource,
} from './panel-web-search.ts';

const QUERY = 'agentfacade e2e websearch stage1 合成查询';
const SECRET_TAVILY = 'sk-TESTONLY-WSEARCH-STAGE1-TAVILY'; // privacy:allow — 编造的样例
const SECRET_BRAVE = 'sk-TESTONLY-WSEARCH-STAGE1-BRAVE'; // privacy:allow — 编造的样例

const A1 = {
  title: 'E2E 甲源-结果一',
  url: 'https://search-a.example.com/one',
  content: '合成摘要甲一',
};
const A2 = {
  title: 'E2E 甲源-共享 URL',
  url: 'https://shared.example.com/dup',
  content: '甲源看到的同一个 URL',
};
const A3 = {
  title: 'E2E 甲源-被屏蔽域',
  url: 'https://blocked.example.com/x',
  content: '甲源里应被域过滤掉',
};
const B1 = {
  title: 'E2E 乙源-结果一',
  url: 'https://search-b.example.com/one',
  content: '合成摘要乙一',
};
const B2 = {
  title: 'E2E 乙源-共享 URL 副本',
  url: 'https://shared.example.com/dup',
  content: '乙源也返回同一个 URL',
};
const B3 = {
  title: 'E2E 乙源-被屏蔽域',
  url: 'https://blocked.example.com/y',
  content: '乙源里应被域过滤掉',
};

function urlsOf(result: Awaited<ReturnType<typeof callTool>>): string[] {
  return (firstQueryResults(result).results ?? []).map((entry) =>
    String(entry.url ?? '')
  );
}

function sharedCount(urls: string[]): number {
  return urls.filter((url) => url === A2.url).length;
}

async function startTwoSources(): Promise<{
  searxng: FakeSearchSource;
  ollama: FakeSearchSource;
}> {
  const [searxng, ollama] = await Promise.all([
    startFakeSearxngSource([A1, A2, A3]),
    startFakeOllamaSource([B1, B2, B3]),
  ]);
  await setConfigValue(KEY_SEARXNG_URL, searxng.url);
  await setConfigValue(KEY_OLLAMA_URL, ollama.url);
  await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
  return { searxng, ollama };
}

async function configureBoth(): Promise<{
  searxng: FakeSearchSource;
  ollama: FakeSearchSource;
}> {
  const sources = await startTwoSources();
  await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng,ollama');
  return sources;
}

test('[WSE1-S1] 无启用源时工具目录不含 web_search', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  try {
    // 内置 web MCP server 已删除：/mcp/web 不再是入口，未注册时走普通
    // 缺失服务器 404；本阶段用例经 session 适配打独立 /v1/web/* 端点。
    const mcpWebReply = await gatewayRequest({
      path: '/mcp/web',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'e2e-web-search-stage1', version: '1.0.0' },
        },
      }),
    });
    expect(mcpWebReply.status).toBe(404);
    expect(mcpWebReply.body).toContain('unknown mcp server');
    // fresh 无行态（上面只 clear 不写空）：默认 DuckDuckGo 已启用，目录应含 web_search。
    const freshInit = await openLegacyMcpSession('web');
    expect(await listToolNames(freshInit.session)).toContain('web_search');
    // 全禁用必须显式写空：写空行后 web_search 才从目录消失。
    await setConfigValue(KEY_SEARCH_PROVIDERS, '');
    const init = await openLegacyMcpSession('web');
    const names = await listToolNames(init.session);
    expect(names).not.toContain('web_search');
    for (const name of names) {
      expect(['web_search', 'web_fetch']).toContain(name);
    }
  } finally {
    await clearWebSearchConfigQuietly();
  }
});

test('[WSE1-S2] web_search 输入 schema 不含 provider', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  try {
    const init = await openLegacyMcpSession('web');
    const tools = await listTools(init.session);
    const webSearch = tools.find((tool) => tool.name === 'web_search');
    expect(webSearch).toBeTruthy();
    const schema = webSearch?.inputSchema as
      | { type?: string; properties?: Record<string, unknown>; required?: unknown[] }
      | undefined;
    expect(typeof schema).toBe('object');
    expect(schema?.type).toBe('object');
    const properties = schema?.properties ?? {};
    const keys = Object.keys(properties);
    expect(keys).not.toContain('provider');
    for (const key of keys) {
      expect(/provider/i.test(key)).toBe(false);
    }
    for (const key of [
      'query',
      'queries',
      'numResults',
      'includeContent',
      'recencyFilter',
      'domainFilter',
      'category',
      'objective',
      'model',
    ]) {
      expect(properties[key]).toBeDefined();
    }
    if (Array.isArray(schema?.required)) {
      expect(schema.required).not.toContain('provider');
    }
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S3] 双源并发调用与合并去重', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  linkBarrier(searxng, ollama);
  try {
    const init = await openLegacyMcpSession('web');
    const names = await listToolNames(init.session);
    expect(names).toContain('web_search');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);

    const aHit = searxng.hits.find(
      (hit) =>
        hit.method === 'GET' &&
        hit.path === '/search' &&
        hit.query.q?.includes(QUERY) === true &&
        hit.query.format === 'json'
    );
    expect(aHit).toBeTruthy();
    const bHit = ollama.hits.find((hit) => {
      if (hit.method !== 'POST' || hit.path !== '/api/web_search') return false;
      try {
        const body = JSON.parse(hit.body) as {
          query?: string;
          max_results?: number;
        };
        return body.query === QUERY && body.max_results === 5;
      } catch {
        return false;
      }
    });
    expect(bHit).toBeTruthy();

    expect(searxng.peerSatisfied).toBe(true);
    expect(ollama.peerSatisfied).toBe(true);

    const urls = urlsOf(result);
    expect(urls).toEqual([A1.url, A2.url, A3.url, B1.url, B3.url]);
    expect(sharedCount(urls)).toBe(1);
    const text = resultText(result);
    expect(text).toContain(A1.title);
    expect(text).toContain(B1.title);
    expect(text).not.toMatch(/Provider errors/i);

    for (const fake of [searxng, ollama]) {
      for (const hit of fake.hits) {
        expect(hit.headers.authorization).toBeUndefined();
        expect(hit.headers['x-api-key']).toBeUndefined();
      }
    }
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S4] 单源 HTTP 500 隔离', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  ollama.setMode('http500');
  try {
    const init = await openLegacyMcpSession('web');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);
    const urls = urlsOf(result);
    expect(urls).toContain(A1.url);
    expect(urls).toContain(A2.url);
    expect(urls).toContain(A3.url);
    expect(urls).not.toContain(B1.url);
    expect(urls).not.toContain(B3.url);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBeGreaterThanOrEqual(1);
    const text = resultText(result);
    expect(text).toMatch(/ollama/i);
    expect(text).toContain(A1.title);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S5] 单源非法 JSON 隔离且可恢复', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  ollama.setMode('invalidJson');
  try {
    const init = await openLegacyMcpSession('web');
    const first = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(first.isError).not.toBe(true);
    const firstUrls = urlsOf(first);
    expect(firstUrls).toContain(A1.url);
    expect(firstUrls).toContain(A2.url);
    expect(firstUrls).toContain(A3.url);
    expect(firstUrls).not.toContain(B1.url);
    expect(firstUrls).not.toContain(B3.url);
    expect(resultText(first)).toMatch(/ollama/i);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBeGreaterThanOrEqual(1);

    ollama.setMode('ok');
    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(second.isError).not.toBe(true);
    const secondUrls = urlsOf(second);
    expect(secondUrls).toContain(B1.url);
    expect(sharedCount(secondUrls)).toBe(1);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S6] 全源失败返回 isError:true', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  searxng.setMode('http500');
  ollama.setMode('http500');
  try {
    const init = await openLegacyMcpSession('web');
    const failed = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(failed.isError).toBe(true);
    const failedText = resultText(failed);
    expect(failedText.length).toBeGreaterThan(0);
    expect(failedText).toMatch(/searxng/i);
    expect(failedText).toMatch(/ollama/i);
    const structured = failed.structuredContent as
      | { queries?: Array<{ results?: unknown[] }> }
      | undefined;
    const results = structured?.queries?.[0]?.results ?? [];
    expect(results.length).toBe(0);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBeGreaterThanOrEqual(1);

    searxng.setMode('ok');
    ollama.setMode('ok');
    const recovered = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(recovered.isError).not.toBe(true);
    const urls = urlsOf(recovered);
    expect(urls).toEqual([A1.url, A2.url, A3.url, B1.url, B3.url]);
    expect(sharedCount(urls)).toBe(1);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S7] 传 provider 参数不再改变参与集合', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  try {
    const init = await openLegacyMcpSession('web');
    const baseline = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(baseline.isError).not.toBe(true);
    const baselineUrls = urlsOf(baseline);
    const a0 = searxng.hits.length;
    const b0 = ollama.hits.length;

    const withProvider = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
      provider: 'ollama',
    });
    expect(withProvider.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(a0);

    const a1 = searxng.hits.length;
    const b1 = ollama.hits.length;
    const withUnknown = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
      provider: ['no-such-provider'],
    });
    expect(withUnknown.isError).not.toBe(true);
    expect(searxng.hits.length).toBeGreaterThan(a1);
    expect(ollama.hits.length).toBeGreaterThan(b1);

    for (const next of [withProvider, withUnknown]) {
      const urls = urlsOf(next);
      expect(urls).toEqual(baselineUrls);
      expect(urls).toHaveLength(5);
      expect(sharedCount(urls)).toBe(1);
    }
    expect(b0).toBeGreaterThanOrEqual(1);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S8] 启用源全部不可用时工具不可用', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  try {
    await setConfigValue(KEY_SEARCH_PROVIDERS, 'tavily,brave');
    const init = await openLegacyMcpSession('web');
    const names = await listToolNames(init.session);
    expect(names).not.toContain('web_search');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/not available|no search provider|no enabled search provider/i);
  } finally {
    await clearWebSearchConfigQuietly();
  }
});

test('[WSE1-S9] 合并后域过滤与 numResults 截断', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  try {
    const init = await openLegacyMcpSession('web');
    const filtered = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
      domainFilter: ['-blocked.example.com'],
    });
    expect(filtered.isError).not.toBe(true);
    const filteredUrls = urlsOf(filtered);
    expect(filteredUrls).toEqual([A1.url, A2.url, B1.url]);
    expect(new Set(filteredUrls).size).toBe(filteredUrls.length);
    for (const entry of firstQueryResults(filtered).results ?? []) {
      const host = new URL(String(entry.url)).hostname;
      expect(host === 'blocked.example.com' || host.endsWith('.blocked.example.com')).toBe(false);
    }
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBeGreaterThanOrEqual(1);

    const truncated = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 2,
    });
    expect(truncated.isError).not.toBe(true);
    expect(urlsOf(truncated)).toHaveLength(2);
    const lastOllama = ollama.hits[ollama.hits.length - 1];
    const body = JSON.parse(lastOllama.body) as { max_results?: number };
    expect(body.max_results).toBe(2);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S10] 去重结果的确定性', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await configureBoth();
  try {
    const init = await openLegacyMcpSession('web');
    const expected = [A1.url, A2.url, A3.url, B1.url, B3.url];
    for (let i = 0; i < 3; i += 1) {
      const result = await callTool(init.session, 'web_search', {
        query: QUERY,
        numResults: 5,
      });
      expect(result.isError).not.toBe(true);
      const urls = urlsOf(result);
      expect(urls).toEqual(expected);
      const shared = (firstQueryResults(result).results ?? []).find(
        (entry) => entry.url === A2.url
      );
      expect(shared?.title).toBe(A2.title);
    }

    await setConfigValue(KEY_SEARCH_PROVIDERS, 'ollama,searxng');
    const reversed = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(reversed.isError).not.toBe(true);
    const reversedUrls = urlsOf(reversed);
    expect(reversedUrls).toEqual([B1.url, B2.url, B3.url, A1.url, A3.url]);
    const shared = (firstQueryResults(reversed).results ?? []).find(
      (entry) => entry.url === A2.url
    );
    expect(shared?.title).toBe(B2.title);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S11] 密钥只写不读；响应/日志无密钥、无 query', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const searxng = await startFakeSearxngSource([A1, A2, A3]);
  try {
    await setConfigValue(KEY_SEARXNG_URL, searxng.url);
    await setConfigValue(KEY_ALLOW_PRIVATE_HOSTS, 'true');
    await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng');
    await setConfigValue(KEY_TAVILY_API_KEY, SECRET_TAVILY);
    await setConfigValue(KEY_BRAVE_API_KEY, SECRET_BRAVE);

    const items = await listConfigItems();
    const tavily = items.find((item) => item.key === KEY_TAVILY_API_KEY);
    expect(tavily?.secret).toBe(true);
    expect(tavily?.hasValue).toBe(true);
    expect(tavily?.value ?? '').toBe('');
    const itemsJson = JSON.stringify(items);
    const pluginsJson = JSON.stringify(await listPluginRows());
    for (const secret of [SECRET_TAVILY, SECRET_BRAVE]) {
      expect(itemsJson).not.toContain(secret);
      expect(pluginsJson).not.toContain(secret);
    }

    const init = await openLegacyMcpSession('web');
    const tools = await listTools(init.session);
    const called = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    const responseJson = JSON.stringify({ tools, called });
    const calledText = resultText(called);
    for (const secret of [SECRET_TAVILY, SECRET_BRAVE]) {
      expect(responseJson).not.toContain(secret);
      expect(calledText).not.toContain(secret);
    }
    expect(JSON.stringify(called)).toContain(QUERY);

    const logs = serverLogText();
    for (const secret of [SECRET_TAVILY, SECRET_BRAVE]) {
      expect(logs).not.toContain(secret);
    }
    expect(logs).not.toContain(QUERY);

    await clearConfigKey(KEY_TAVILY_API_KEY);
    await clearConfigKey(KEY_BRAVE_API_KEY);
    const cleared = await listConfigItems();
    expect(
      cleared.find((item) => item.key === KEY_TAVILY_API_KEY)?.hasValue
    ).toBeFalsy();
    expect(JSON.stringify(cleared)).not.toContain(SECRET_TAVILY);
  } finally {
    await clearWebSearchConfigQuietly();
    await searxng.close();
  }
});

test('[WSE1-S12] 只启用一个源时另一个源零调用', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await startTwoSources();
  await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng');
  try {
    const init = await openLegacyMcpSession('web');
    const result = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(result.isError).not.toBe(true);
    const urls = urlsOf(result);
    expect(urls).toEqual([A1.url, A2.url, A3.url]);
    expect(searxng.hits.length).toBeGreaterThanOrEqual(1);
    expect(ollama.hits.length).toBe(0);
    const text = resultText(result);
    expect(text).not.toContain(B1.title);
    expect(urls).not.toContain(B1.url);
    expect(urls).not.toContain(B3.url);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

test('[WSE1-S13] 启用集热生效（改配置不重启）', async () => {
  await ensurePublicGateway();
  await clearWebSearchConfigQuietly();
  const { searxng, ollama } = await startTwoSources();
  await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng');
  try {
    const init = await openLegacyMcpSession('web');
    const first = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(first.isError).not.toBe(true);
    const a0 = searxng.hits.length;
    const b0 = ollama.hits.length;
    expect(a0).toBeGreaterThanOrEqual(1);
    expect(b0).toBe(0);

    await setConfigValue(KEY_SEARCH_PROVIDERS, 'searxng,ollama');
    const second = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(second.isError).not.toBe(true);
    expect(urlsOf(second)).toContain(B1.url);
    expect(ollama.hits.length).toBeGreaterThan(b0);
    expect(searxng.hits.length).toBeGreaterThan(a0);

    await setConfigValue(KEY_SEARCH_PROVIDERS, 'ollama');
    const beforeA = searxng.hits.length;
    const beforeB = ollama.hits.length;
    const third = await callTool(init.session, 'web_search', {
      query: QUERY,
      numResults: 5,
    });
    expect(third.isError).not.toBe(true);
    const thirdUrls = urlsOf(third);
    expect(thirdUrls).toEqual([B1.url, B2.url, B3.url]);
    expect(thirdUrls).not.toContain(A1.url);
    expect(searxng.hits.length).toBe(beforeA);
    expect(ollama.hits.length).toBeGreaterThan(beforeB);
    expect(init.session.sessionId.length).toBeGreaterThan(0);
  } finally {
    await clearWebSearchConfigQuietly();
    await Promise.all([searxng.close(), ollama.close()]);
  }
});

