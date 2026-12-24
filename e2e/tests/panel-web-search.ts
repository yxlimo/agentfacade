// tests/panel-web-search.ts — web 搜索多供应商阶段 1 的共用零件（不是测试文件）。
//
// 假搜索源全部是测试进程内监听的 http server，不访问外网；日志 helper 复用
// panel-web-tools.ts 的 serverLogText（同时读取 app.log 与 auth.log）。
import { createServer } from 'node:http';
import { adminRpc } from './panel.ts';
import {
  clearConfigKey,
  ensureWebToolProviderAdded,
  listWebToolProviderTemplates,
  resetWebToolProvidersToDefaults,
  rpcAddWebToolProvider,
  rpcRemoveWebToolProvider,
  pluginRowById,
  serverLogText,
  setPluginStateWire,
  type PluginWire,
  type WebToolProviderTemplateWire,
} from './panel-web-tools.ts';
export { serverLogText };

export {
  DEFAULT_ENABLED_SEARCH_PROVIDER_IDS,
  LEGACY_SEARCH_PROVIDERS_KEY,
  disableAllWebToolProviders,
  ensureWebToolProviderAdded,
  listWebToolProviderTemplates,
  providerConfigKey,
  resetWebToolProvidersToDefaults,
  rpcAddWebToolProvider,
  rpcRemoveWebToolProvider,
  setEnabledWebToolProviders,
  type WebToolProviderTemplateWire,
} from './panel-web-tools.ts';

/** AddWebToolProvider 的短名别名（与 rpcAddWebToolProvider 同一实现）。 */
export const addWebToolProvider = rpcAddWebToolProvider;
/** RemoveWebToolProvider 的短名别名（与 rpcRemoveWebToolProvider 同一实现）。 */
export const removeWebToolProvider = rpcRemoveWebToolProvider;
export const KEY_SEARXNG_URL = 'WEB_TOOLS_SEARXNG_URL';
export const KEY_OLLAMA_URL = 'WEB_TOOLS_OLLAMA_URL';
export const KEY_TAVILY_API_KEY = 'WEB_TOOLS_TAVILY_API_KEY';
export const KEY_BRAVE_API_KEY = 'WEB_TOOLS_BRAVE_API_KEY';
export const KEY_SEARCH_TIMEOUT_MS = 'WEB_TOOLS_SEARCH_TIMEOUT_MS';

export async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', {
    key: 'REQUIRE_API_KEY',
    value: 'false',
    clear: false,
  });
}

/** 收尾清场：清配置键并经 RPC 回到 fresh 默认六源（不是全禁用；
 * 全禁用须 disableAllWebToolProviders()，且不要把全禁用留给后续 fresh 用例）。 */
export async function clearWebSearchConfigQuietly(): Promise<void> {
  for (const key of [
    KEY_SEARXNG_URL,
    KEY_OLLAMA_URL,
    KEY_TAVILY_API_KEY,
    KEY_BRAVE_API_KEY,
    KEY_SEARCH_TIMEOUT_MS,
  ]) {
    await clearConfigKey(key).catch(() => {});
  }
  await resetWebToolProvidersToDefaults().catch(() => {});
}
export interface FakeSearchHit {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  at: number;
}

export type FakeSearchMode = 'ok' | 'http500' | 'invalidJson';

export interface FakeSearchSource {
  /** 写进配置的地址：甲源带 /search，乙源是 origin。 */
  url: string;
  hits: FakeSearchHit[];
  /** 屏障中对方的请求是否已经到达并放行本次响应。 */
  peerSatisfied: boolean;
  /** 回包前额外延迟毫秒（默认 0；阶段 3 S11 用它让甲源完成序晚于乙源）。 */
  delayMs: number;
  setMode(mode: FakeSearchMode): void;
  close(): Promise<void>;
  /** 由 linkBarrier 安装；测试其他用例不装。 */
  _barrierWait?: () => Promise<boolean>;
}

interface FakeResult {
  title: string;
  url: string;
  content: string;
}

async function startFakeSource(
  kind: 'searxng' | 'ollama',
  results: FakeResult[]
): Promise<FakeSearchSource> {
  let mode: FakeSearchMode = 'ok';
  const hits: FakeSearchHit[] = [];
  const source: FakeSearchSource = {
    url: '',
    hits,
    peerSatisfied: false,
    delayMs: 0,
    setMode: (next) => {
      mode = next;
    },
    close: async () => {},
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const query: Record<string, string> = {};
        url.searchParams.forEach((value, key) => {
          query[key] = value;
        });
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          headers[name.toLowerCase()] = Array.isArray(value)
            ? value.join(', ')
            : String(value);
        }
        hits.push({
          method: req.method ?? '',
          path: url.pathname,
          query,
          headers,
          body,
          at: Date.now(),
        });

        if (mode === 'http500') {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(
            kind === 'searxng'
              ? 'e2e fake searxng failure'
              : 'e2e fake ollama failure'
          );
          return;
        }
        if (mode === 'invalidJson') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<html>not a json body</html>');
          return;
        }
        if (source._barrierWait) {
          const ok = await source._barrierWait();
          if (!ok) {
            res.writeHead(500, {
              'content-type': 'text/plain; charset=utf-8',
            });
            res.end('e2e barrier timeout');
            return;
          }
          source.peerSatisfied = true;
        }
        if (source.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, source.delayMs));
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ results }));
      })();
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error(`假 ${kind} 没拿到端口`);
  }
  source.url =
    kind === 'searxng'
      ? `http://127.0.0.1:${address.port}/search`
      : `http://127.0.0.1:${address.port}`;
  source.close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    });
  return source;
}

export function startFakeSearxngSource(
  results: FakeResult[]
): Promise<FakeSearchSource> {
  return startFakeSource('searxng', results);
}

export function startFakeOllamaSource(
  results: FakeResult[]
): Promise<FakeSearchSource> {
  return startFakeSource('ollama', results);
}

/**
 * 环形屏障：两个源互相等对方的请求都到达；超时则按 http500 语义回包。
 * 串行实现里先被调用的那个必然等不到对方而超时。
 */
export function linkBarrier(
  a: FakeSearchSource,
  b: FakeSearchSource,
  timeoutMs = 4000
): void {
  let arrived = 0;
  let released = false;
  const waiters: Array<(ok: boolean) => void> = [];
  const arrive = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (released) {
        resolve(true);
        return;
      }
      waiters.push(resolve);
      arrived += 1;
      if (arrived >= 2) {
        released = true;
        for (const waiter of waiters.splice(0)) waiter(true);
        return;
      }
      setTimeout(() => {
        if (!released) resolve(false);
      }, timeoutMs);
    });
  a._barrierWait = arrive;
  b._barrierWait = arrive;
}

// ── 阶段 2：投影键清单与通用假 REST 源 ─────────────────────────────────────

export const KEY_SEARCH_TIMEOUT_MS_S2 = 'WEB_TOOLS_SEARCH_TIMEOUT_MS';
export const KEY_FETCH_TIMEOUT_MS = 'WEB_TOOLS_FETCH_TIMEOUT_MS';
export const KEY_FETCH_PROVIDERS = 'WEB_TOOLS_FETCH_PROVIDERS';
export const KEY_MAX_RESULTS = 'WEB_TOOLS_MAX_RESULTS';
export const KEY_FETCH_MAX_BYTES = 'WEB_TOOLS_FETCH_MAX_BYTES';
export const KEY_DUCKDUCKGO_API_KEY_LEGACY = 'WEB_TOOLS_DUCKDUCKGO_API_KEY';

/** 17 个已实现搜索 provider（顺序按用例文档 §1.3 表格）。 */
export const SEARCH_PROVIDER_IDS = [
  'searxng',
  'openai',
  'exa',
  'brave',
  'parallel',
  'tinyfish',
  'searchinfinity',
  'querit',
  'tavily',
  'firecrawl',
  'jina',
  'kagi',
  'ollama',
  'perplexity',
  'gemini',
  'bocha',
  'duckduckgo',
] as const;

export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];

/** 阶段 5 新增进目录的 5 家：xai/mistral 两家模型搜索 + 已核实接入的 serper/serpapi/searchapi 三家 SERP（其余 SERP 未核实，留在 unsupported，不投影）。 */
export const STAGE5_NEW_PROVIDER_IDS = [
  'xai',
  'mistral',
  'serper',
  'serpapi',
  'searchapi',
] as const;

/** 本轮新增的四家零配置源（可选密钥：各有 base URL 与可选 API key 投影）。 */
export const KEYLESS_NEW_PROVIDER_IDS = [
  'parallel-mcp',
  'keenable',
  'anysearch',
  'degoog',
] as const;

/** 全部 26 家有 base 投影的搜索 provider（22 家既有 + 新增 4 家零配置源）。 */
export const ALL_PROJECTED_PROVIDER_IDS: readonly string[] = [
  ...SEARCH_PROVIDER_IDS,
  ...STAGE5_NEW_PROVIDER_IDS,
  ...KEYLESS_NEW_PROVIDER_IDS,
];
/** 四家模型搜索 provider 的默认模型覆盖键（descriptor 声明，阶段 5 起投影）。 */
export const MODEL_CONFIG_KEYS: readonly string[] = [
  'WEB_TOOLS_OPENAI_MODEL',
  'WEB_TOOLS_GEMINI_MODEL',
  'WEB_TOOLS_XAI_MODEL',
  'WEB_TOOLS_MISTRAL_MODEL',
];

const PROVIDERS_WITH_API_KEY: readonly string[] = [
  'openai',
  'exa',
  'brave',
  'parallel',
  'tinyfish',
  'searchinfinity',
  'querit',
  'tavily',
  'firecrawl',
  'jina',
  'kagi',
  'perplexity',
  'gemini',
  'bocha',
  ...STAGE5_NEW_PROVIDER_IDS,
  ...KEYLESS_NEW_PROVIDER_IDS,
];

export function keyForProvider(
  id: SearchProviderId | string,
  kind: 'baseUrl' | 'apiKey'
): string {
  if (kind === 'baseUrl') {
    if (id === 'searxng') return KEY_SEARXNG_URL;
    if (id === 'ollama') return KEY_OLLAMA_URL;
    return `WEB_TOOLS_${id.toUpperCase().replaceAll('-', '_')}_BASE_URL`;
  }
  return `WEB_TOOLS_${id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
}

export const PROJECTED_BASE_URL_KEYS: readonly string[] =
  ALL_PROJECTED_PROVIDER_IDS.map((id) => keyForProvider(id, 'baseUrl'));

export const PROJECTED_API_KEY_KEYS: readonly string[] =
  PROVIDERS_WITH_API_KEY.map((id) => keyForProvider(id, 'apiKey'));

/** 6 个仍带 WEB_TOOLS_ 前缀的基本项（不含 searxng/ollama 的 URL 键；已删的启用列表键不在内）。 */
export const BASIC_WEB_TOOLS_PREFIX_KEYS: readonly string[] = [
  KEY_FETCH_PROVIDERS,
  KEY_SEARCH_TIMEOUT_MS_S2,
  'WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS',
  KEY_FETCH_TIMEOUT_MS,
  KEY_MAX_RESULTS,
  KEY_FETCH_MAX_BYTES,
];

/** 8 个基本配置项（废弃的 MCP_WEB_FETCH_ENABLED 与已删的 WEB_TOOLS_SEARCH_PROVIDERS 都不在登记）。 */
export const BASIC_CONFIG_KEYS: readonly string[] = [
  KEY_FETCH_PROVIDERS,
  KEY_SEARCH_TIMEOUT_MS_S2,
  'WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS',
  KEY_FETCH_TIMEOUT_MS,
  KEY_MAX_RESULTS,
  KEY_FETCH_MAX_BYTES,
  KEY_SEARXNG_URL,
  KEY_OLLAMA_URL,
];

export const EXPECTED_WEB_TOOLS_PREFIX_KEYS: readonly string[] = [
  ...PROJECTED_BASE_URL_KEYS,
  ...PROJECTED_API_KEY_KEYS,
  ...BASIC_WEB_TOOLS_PREFIX_KEYS,
  ...MODEL_CONFIG_KEYS,
];

export async function clearStage2ConfigQuietly(): Promise<void> {
  const keys = [
    ...EXPECTED_WEB_TOOLS_PREFIX_KEYS,
    KEY_DUCKDUCKGO_API_KEY_LEGACY,
  ];
  for (const key of keys) {
    await clearConfigKey(key).catch(() => {});
  }
  await resetWebToolProvidersToDefaults().catch(() => {});
}

export interface FakeRestHit {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  at: number;
}

export interface FakeRestSource {
  /** 写进配置的假上游 origin：http://127.0.0.1:<port>（不带路径）。 */
  origin: string;
  hits: FakeRestHit[];
  setMode(mode: 'ok' | 'http500'): void;
  close(): Promise<void>;
}

export async function startFakeRestSource(
  handler: { path: string; body: unknown; name?: string }
): Promise<FakeRestSource> {
  let mode: 'ok' | 'http500' = 'ok';
  const hits: FakeRestHit[] = [];
  const source: FakeRestSource = {
    origin: '',
    hits,
    setMode: (next) => {
      mode = next;
    },
    close: async () => {},
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      url.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers[name.toLowerCase()] = Array.isArray(value)
          ? value.join(', ')
          : String(value);
      }
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        query,
        headers,
        body,
        at: Date.now(),
      });
      if (mode === 'http500') {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`e2e fake ${handler.name ?? 'rest'} failure`);
        return;
      }
      if (url.pathname !== handler.path) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('e2e fake rest not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(handler.body));
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error(`假 ${handler.name ?? 'rest'} 源没拿到端口`);
  }
  source.origin = `http://127.0.0.1:${address.port}`;
  source.close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    });
  return source;
}

export const DEFAULT_TAVILY_BODY = {
  answer: 'E2E tavily 答案',
  results: [
    {
      title: 'E2E tavily-结果一',
      url: 'https://tavily.example.com/one',
      content: '合成摘要 tavily 一',
    },
    {
      title: 'E2E tavily-结果二',
      url: 'https://tavily.example.com/two',
      content: '合成摘要 tavily 二',
    },
  ],
};

export const DEFAULT_BRAVE_BODY = {
  web: {
    results: [
      {
        title: 'E2E brave-结果一',
        url: 'https://brave.example.com/one',
        description: '合成摘要 brave 一',
      },
      {
        title: 'E2E brave-结果二',
        url: 'https://brave.example.com/two',
        description: '合成摘要 brave 二',
      },
    ],
  },
};

export const DEFAULT_EXA_BODY = {
  results: [
    {
      title: 'E2E exa-结果一',
      url: 'https://exa.example.com/one',
      highlights: ['合成摘要 exa 一'],
    },
  ],
};

export function startFakeTavilySource(
  body: unknown = DEFAULT_TAVILY_BODY
): Promise<FakeRestSource> {
  return startFakeRestSource({ path: '/search', body, name: 'tavily' });
}

export function startFakeBraveSource(
  body: unknown = DEFAULT_BRAVE_BODY
): Promise<FakeRestSource> {
  return startFakeRestSource({
    path: '/res/v1/web/search',
    body,
    name: 'brave',
  });
}

export function startFakeExaSource(
  body: unknown = DEFAULT_EXA_BODY
): Promise<FakeRestSource> {
  return startFakeRestSource({ path: '/search', body, name: 'exa' });
}

// ── 阶段 3：provider 启用/聚合/顺序管理面 RPC ────────────────────────────────

export interface WebToolProviderWire {
  id?: string;
  label?: string;
  capabilities?: string[];
  enabled?: boolean;
  aggregate?: boolean;
  order?: number;
  [key: string]: unknown;
}

export interface WebToolProviderWriteResult {
  ok?: boolean;
  message?: string;
  [key: string]: unknown;
}

/**
 * 列出已添加搜索 provider 行（停用行也在内；未添加模板只在模板目录里）。wire 上 proto3 会省略 false/0 默认值，
 * 这里统一归一化：enabled/aggregate 缺失即 false，order 缺失即 0。
 */
export async function listWebToolProviders(): Promise<WebToolProviderWire[]> {
  const payload = await adminRpc<{ providers?: WebToolProviderWire[] }>(
    'ListWebToolProviders'
  );
  // 没有已添加行时 proto3 JSON 会整个省略 providers 字段（{}），按空列表读而不是报错。
  if (payload.providers !== undefined && !Array.isArray(payload.providers)) {
    throw new Error(
      `ListWebToolProviders 没有 providers 数组：${JSON.stringify(payload).slice(0, 200)}`
    );
  }
  return (payload.providers ?? []).map((raw) => ({
    ...raw,
    id: raw.id ?? '',
    label: raw.label ?? '',
    capabilities: raw.capabilities ?? [],
    enabled: raw.enabled === true,
    aggregate: raw.aggregate === true,
    order: raw.order ?? 0,
  }));
}

/**
 * 只改 patch 里实际给了的字段（optional 语义：没给的字段不以 false 冒充）。
 * 测试铺底便利：patch.enabled===true 且该 id 还没有已添加行时，先经
 * AddWebToolProvider 把模板变成行再改状态——旧用例「直接启用某模板」的写法
 * 在新模型下等价于「先添加、后启用」。严格的 NOT_ADDED/UNKNOWN 契约断言
 * 不走这里，走 adminRawFetch 的原始 RPC（见 stage3/stage4 的契约用例）。
 */
export async function setWebToolProviderState(
  id: string,
  patch: { enabled?: boolean; aggregate?: boolean }
): Promise<WebToolProviderWriteResult> {
  if (patch.enabled === true) {
    await ensureWebToolProviderAdded(id);
  }
  const body: Record<string, unknown> = { id };
  if (patch.enabled !== undefined) body.enabled = patch.enabled;
  if (patch.aggregate !== undefined) body.aggregate = patch.aggregate;
  const result = await adminRpc<WebToolProviderWriteResult>(
    'SetWebToolProviderState',
    body
  );
  if (result.ok !== true) {
    throw new Error(
      `SetWebToolProviderState(${id}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

export async function setWebToolProviderOrder(
  ids: string[]
): Promise<WebToolProviderWriteResult> {
  const result = await adminRpc<WebToolProviderWriteResult>(
    'SetWebToolProviderOrder',
    { ids }
  );
  if (result.ok !== true) {
    throw new Error(
      `SetWebToolProviderOrder(${ids.join(',')}) 被拒绝：${result.message ?? JSON.stringify(result).slice(0, 200)}`
    );
  }
  return result;
}

/** 清回阶段 3 全部键：阶段 2 的投影/基本键（聚合状态已落表，重置到默认六源一并在此）。 */
export async function clearStage3ConfigQuietly(): Promise<void> {
  await clearStage2ConfigQuietly();
}

// ── 阶段 4：合成插件播种件的键、清理与启用/还原 ────────────────────────────────

export const PLUGIN_ID = 'e2e-websearch-probe';
export const PLUGIN_PROVIDER_ID = 'e2eprobe';
export const PLUGIN_PROVIDER_LABEL = 'E2E Probe Search';
export const PLUGIN_SECRET_KEY = 'E2E_WEBSEARCH_API_KEY';
export const PLUGIN_BASE_KEY = 'E2E_WEBSEARCH_BASE_URL';
export const PLUGIN_MODE_KEY = 'E2E_WEBSEARCH_MODE';
export const COLLISION_PLUGIN_ID = 'e2e-websearch-collision';
export const COLLISION_SECRET_KEY = 'E2E_COLLISION_API_KEY';
export const COLLISION_BASE_KEY = 'E2E_COLLISION_BASE_URL';
export const COLLISION_MODE_KEY = 'E2E_COLLISION_MODE';
export const KEY_TAVILY_BASE_URL = 'WEB_TOOLS_TAVILY_BASE_URL';

/** §2.3 插件假上游返回体（路径 /search，与探针插件的 fetch 面对齐）。 */
export const PLUGIN_FAKE_BODY = {
  results: [
    {
      title: 'E2E 插件源-结果一',
      url: 'https://plugin.example.com/one',
      content: '合成摘要插件一',
    },
    {
      title: 'E2E 插件源-结果二',
      url: 'https://plugin.example.com/two',
      content: '合成摘要插件二',
    },
  ],
};

/**
 * clearStage3ConfigQuietly() 之上再清探针/冲突插件三键、插件 provider 聚合键
 * 与内置 tavily 的 base/key 键，全部 catch（实现未合入时清插件键会被
 * SetConfig 拒绝，吞掉即可，不算失败）。
 */
export async function clearStage4ConfigQuietly(): Promise<void> {
  await clearStage3ConfigQuietly();
  for (const key of [
    PLUGIN_SECRET_KEY,
    PLUGIN_BASE_KEY,
    PLUGIN_MODE_KEY,
    COLLISION_SECRET_KEY,
    COLLISION_BASE_KEY,
    COLLISION_MODE_KEY,
    KEY_TAVILY_BASE_URL,
    KEY_TAVILY_API_KEY,
  ]) {
    await clearConfigKey(key).catch(() => {});
  }
}

/**
 * 把探针插件置 ACTIVE 并返回复读行。行不存在即抛「合成插件未播种」
 * （§1.2 方案甲未落地时的明确红点）；启用被拒或复读仍非 ACTIVE 也抛错，
 * 让红因落在用例前置上而不是后面的断言里。
 */
export async function ensureProbePluginActive(): Promise<PluginWire> {
  const before = await pluginRowById(PLUGIN_ID);
  if (!before) {
    throw new Error(
      `合成插件未播种：ListPlugins 里没有 ${PLUGIN_ID} 行（panel-e2e-app.sh 播种接线未生效）`
    );
  }
  if (before.state === 'PLUGIN_STATE_ACTIVE') {
    return before;
  }
  const enable = await setPluginStateWire(PLUGIN_ID, 'PLUGIN_STATE_ACTIVE');
  if (enable.ok === false) {
    throw new Error(
      `合成插件启用被拒：${enable.message ?? JSON.stringify(enable).slice(0, 200)}`
    );
  }
  const after = await pluginRowById(PLUGIN_ID);
  if (!after || after.state !== 'PLUGIN_STATE_ACTIVE') {
    throw new Error(
      `合成插件启用后复读非 ACTIVE：${JSON.stringify(after).slice(0, 200)}`
    );
  }
  return after;
}

/** 收尾专用：只把探针与冲突插件回 OFF，全部 catch。配置与 provider 状态清理由
 * clearStage4ConfigQuietly 负责（其 RPC 重置须在插件仍 ACTIVE 时做，故顺序由调用方保证）。 */
export async function restoreProbePluginOffQuietly(): Promise<void> {
  await setPluginStateWire(PLUGIN_ID, 'PLUGIN_STATE_OFF').catch(() => {});
  await setPluginStateWire(COLLISION_PLUGIN_ID, 'PLUGIN_STATE_OFF').catch(
    () => {}
  );
}

// ── 阶段 5：模型内搜索假源、SERP 体与新键清理 ───────────────────────────────────

export const KEY_MODEL_SEARCH_TIMEOUT_MS = 'WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS';
export const KEY_OPENAI_BASE_URL = 'WEB_TOOLS_OPENAI_BASE_URL';
export const KEY_OPENAI_API_KEY = 'WEB_TOOLS_OPENAI_API_KEY';
export const KEY_GEMINI_BASE_URL = 'WEB_TOOLS_GEMINI_BASE_URL';
export const KEY_GEMINI_API_KEY = 'WEB_TOOLS_GEMINI_API_KEY';
export const KEY_XAI_BASE_URL = 'WEB_TOOLS_XAI_BASE_URL';
export const KEY_XAI_API_KEY = 'WEB_TOOLS_XAI_API_KEY';
export const KEY_MISTRAL_BASE_URL = 'WEB_TOOLS_MISTRAL_BASE_URL';
export const KEY_MISTRAL_API_KEY = 'WEB_TOOLS_MISTRAL_API_KEY';
export const KEY_SERPER_BASE_URL = 'WEB_TOOLS_SERPER_BASE_URL';
export const KEY_SERPER_API_KEY = 'WEB_TOOLS_SERPER_API_KEY';
export const KEY_SERPAPI_BASE_URL = 'WEB_TOOLS_SERPAPI_BASE_URL';
export const KEY_SERPAPI_API_KEY = 'WEB_TOOLS_SERPAPI_API_KEY';

export const STAGE5_PROVIDER_IDS = ['openai', 'xai', 'gemini', 'mistral', 'serper', 'serpapi'] as const;

/** §2.2 openai Responses 体：annotation 给 one 两次，action.sources 给 one+two。 */
export const OPENAI_RESPONSES_BODY = {
  output_text: 'E2E openai 答案',
  output: [
    {
      type: 'message',
      content: [
        {
          type: 'output_text',
          text: 'E2E openai 答案',
          annotations: [
            { type: 'url_citation', url: 'https://openai.example.com/one', title: 'E2E openai-结果一' },
            { type: 'url_citation', url: 'https://openai.example.com/one', title: 'E2E openai-结果一' },
          ],
        },
      ],
    },
    {
      type: 'web_search_call',
      id: 'e2e_ws_1',
      action: {
        type: 'search',
        sources: [
          { type: 'url', url: 'https://openai.example.com/one', title: 'E2E openai-结果一' },
          { type: 'url', url: 'https://openai.example.com/two', title: 'E2E openai-结果二' },
        ],
      },
    },
  ],
};

/** §2.2 xai Responses 体：无 annotation，只有 action.sources 与响应级 citations（首 URL 重复）。 */
export const XAI_RESPONSES_BODY = {
  output: [
    {
      type: 'message',
      content: [{ type: 'output_text', text: 'E2E xai 答案', annotations: [] }],
    },
    {
      type: 'web_search_call',
      id: 'e2e_ws_xai_1',
      action: {
        type: 'search',
        sources: [
          { type: 'url', url: 'https://xai.example.com/one', title: 'E2E xai-结果一' },
          { type: 'url', url: 'https://xai.example.com/two', title: 'E2E xai-结果二' },
        ],
      },
    },
  ],
  citations: ['https://xai.example.com/one'],
};

/** §2.2 gemini Grounding 体：groundingChunks 三条（首条 URL 重复）。 */
export const GEMINI_GROUNDING_BODY = {
  candidates: [
    {
      content: { parts: [{ text: 'E2E gemini 答案' }] },
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: 'https://gemini.example.com/one', title: 'E2E gemini-结果一' } },
          { web: { uri: 'https://gemini.example.com/two', title: 'E2E gemini-结果二' } },
          { web: { uri: 'https://gemini.example.com/one', title: 'E2E gemini-结果一' } },
        ],
      },
    },
  ],
};

/** §2.2 mistral Conversations 体：message.output 答案 + tool_reference 三条（首条重复）。 */
export const MISTRAL_CONVERSATIONS_BODY = {
  outputs: [
    {
      type: 'message.output',
      id: 'e2e_msg_1',
      content: [{ type: 'text', text: 'E2E mistral 答案' }],
    },
    {
      type: 'message.output',
      id: 'e2e_ref_1',
      content: [
        { type: 'tool_reference', id: 'ref_1', url: 'https://mistral.example.com/one', title: 'E2E mistral-结果一', description: 'E2E mistral 摘要一' },
        { type: 'tool_reference', id: 'ref_2', url: 'https://mistral.example.com/two', title: 'E2E mistral-结果二', description: 'E2E mistral 摘要二' },
        { type: 'tool_reference', id: 'ref_3', url: 'https://mistral.example.com/one', title: 'E2E mistral-结果一', description: 'E2E mistral 摘要一' },
      ],
    },
  ],
};

/** §2.2 answerOnly 体（S5 用）：有答案、无 annotation、无 sources。 */
export const OPENAI_ANSWER_ONLY_BODY = {
  output_text: 'E2E openai 无来源答案',
  output: [
    {
      type: 'message',
      content: [{ type: 'output_text', text: 'E2E openai 无来源答案' }],
    },
  ],
};

/** §2.2 empty 体（S5 用）：无答案、无来源。 */
export const OPENAI_EMPTY_BODY = { output_text: '', output: [] as unknown[] };

/** §2.3 serper 体：数组 organic。 */
export const SERPER_FAKE_BODY = {
  organic: [
    { title: 'E2E SERP-结果一', link: 'https://serp.example.com/one', snippet: 'E2E SERP 摘要一' },
    { title: 'E2E SERP-结果二', link: 'https://serp.example.com/two', snippet: 'E2E SERP 摘要二' },
  ],
};

/** §2.3 serpapi 体：数组 organic_results。 */
export const SERPAPI_FAKE_BODY = {
  organic_results: [
    { title: 'E2E SERP-结果一', link: 'https://serp.example.com/one', snippet: 'E2E SERP 摘要一' },
    { title: 'E2E SERP-结果二', link: 'https://serp.example.com/two', snippet: 'E2E SERP 摘要二' },
  ],
};

export type FakeModelMode = 'ok' | 'http500' | 'answerOnly' | 'empty';

export interface FakeModelSource {
  origin: string;
  hits: FakeRestHit[];
  setMode(mode: FakeModelMode): void;
  setDelayMs(ms: number): void;
  close(): Promise<void>;
}

/** 按路径后缀匹配（gemini 的 model 段不可预知），记录每次请求的完整面；支持模式切换与回包前延迟。 */
export async function startFakeModelSource(opts: {
  pathSuffix: string;
  okBody: unknown;
  answerOnlyBody?: unknown;
  emptyBody?: unknown;
  name?: string;
}): Promise<FakeModelSource> {
  let mode: FakeModelMode = 'ok';
  let delayMs = 0;
  const hits: FakeRestHit[] = [];
  const source: FakeModelSource = {
    origin: '',
    hits,
    setMode: (next) => { mode = next; },
    setDelayMs: (ms) => { delayMs = ms; },
    close: async () => {},
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const query: Record<string, string> = {};
        url.searchParams.forEach((value, key) => { query[key] = value; });
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        }
        hits.push({ method: req.method ?? '', path: url.pathname, query, headers, body, at: Date.now() });
        if (mode === 'http500') {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`e2e fake ${opts.name ?? 'model'} failure`);
          return;
        }
        if (!url.pathname.endsWith(opts.pathSuffix)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('e2e fake model not found');
          return;
        }
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const payload =
          mode === 'answerOnly' ? (opts.answerOnlyBody ?? opts.okBody)
          : mode === 'empty' ? (opts.emptyBody ?? opts.okBody)
          : opts.okBody;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      })();
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error(`假 ${opts.name ?? 'model'} 源没拿到端口`);
  }
  source.origin = `http://127.0.0.1:${address.port}`;
  source.close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    });
  return source;
}

/** clearStage4 之上再清阶段 5 新键（xai/mistral/serper/serpapi base/key + 模型搜索超时键），全部 catch。 */
export async function clearStage5ConfigQuietly(): Promise<void> {
  await clearStage4ConfigQuietly();
  for (const key of [
    KEY_MODEL_SEARCH_TIMEOUT_MS,
    KEY_XAI_BASE_URL,
    KEY_XAI_API_KEY,
    KEY_MISTRAL_BASE_URL,
    KEY_MISTRAL_API_KEY,
    KEY_SERPER_BASE_URL,
    KEY_SERPER_API_KEY,
    KEY_SERPAPI_BASE_URL,
    KEY_SERPAPI_API_KEY,
  ]) {
    await clearConfigKey(key).catch(() => {});
  }
}
