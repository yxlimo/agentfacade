// tests/panel-web-search.ts — web 搜索多供应商阶段 1 的共用零件（不是测试文件）。
//
// 假搜索源全部是测试进程内监听的 http server，不访问外网；日志 helper 复用
// panel-web-tools.ts 的 serverLogText（同时读取 app.log 与 auth.log）。
import { createServer } from 'node:http';
import { adminRpc } from './panel.ts';
import { clearConfigKey, serverLogText } from './panel-web-tools.ts';

export { serverLogText };

export const KEY_SEARCH_PROVIDERS = 'WEB_TOOLS_SEARCH_PROVIDERS';
export const KEY_SEARXNG_URL = 'WEB_TOOLS_SEARXNG_URL';
export const KEY_OLLAMA_URL = 'WEB_TOOLS_OLLAMA_URL';
export const KEY_ALLOW_PRIVATE_HOSTS = 'WEB_TOOLS_ALLOW_PRIVATE_HOSTS';
export const KEY_TAVILY_API_KEY = 'WEB_TOOLS_TAVILY_API_KEY';
export const KEY_BRAVE_API_KEY = 'WEB_TOOLS_BRAVE_API_KEY';
export const KEY_WEB_FETCH_ENABLED = 'MCP_WEB_FETCH_ENABLED';
export const KEY_SEARCH_TIMEOUT_MS = 'WEB_TOOLS_SEARCH_TIMEOUT_MS';

export async function ensurePublicGateway(): Promise<void> {
  await adminRpc('SetConfig', {
    key: 'REQUIRE_API_KEY',
    value: 'false',
    clear: false,
  });
}

export async function clearWebSearchConfigQuietly(): Promise<void> {
  for (const key of [
    KEY_SEARCH_PROVIDERS,
    KEY_SEARXNG_URL,
    KEY_OLLAMA_URL,
    KEY_ALLOW_PRIVATE_HOSTS,
    KEY_TAVILY_API_KEY,
    KEY_BRAVE_API_KEY,
    KEY_WEB_FETCH_ENABLED,
    KEY_SEARCH_TIMEOUT_MS,
  ]) {
    await clearConfigKey(key).catch(() => {});
  }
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
