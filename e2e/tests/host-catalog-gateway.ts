// tests/host-catalog-gateway.ts — 宿主目录 E2E 的独立网关夹具（不是测试文件）。
//
// 主面板 e2e 的网关在测试前就起好了，平台的启动自动刷新（RunPluginStartup →
// refreshStalePluginCatalogs）那一段没法从测试里再触发一次。这里按主 e2e 同一份
// Go 二进制另起一个独立网关进程，用独立 $DATA_DIR 与独立端口：
//   · 第一趟起完并用 admin RPC 铺好平台行；
//   · 停掉再用同一份 $DATA_DIR 重启，观察没有手动 RPC 的启动自动刷新；
//   · 再带 PERIODIC_ENABLED=true / HEALTH_CACHE_MS=200 重启，验证 manifest
//     modelRefreshIntervalMs 覆盖自动刷新间隔。
//
// 插件目录只指到本仓库的合成 fixture 目录（cwd 是 go/，没有 ./plugins），不会
// 加载真实插件，也不碰 /data、不碰主 e2e 的数据目录。所有临时文件在收尾删干净。

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE_PLUGINS = join(REPO_ROOT, 'e2e/fixtures/websearch-plugins');
const PANEL_DIST = join(REPO_ROOT, 'web/dist');

/** 整轮共用的临时根（二进制 + Go 构建缓存 + 各用例的数据目录）。 */
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'buddy-e2e-host-catalog-'));
let binaryPath = '';

process.on('exit', () => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function goBinary(): string {
  if (binaryPath && existsSync(binaryPath)) return binaryPath;
  binaryPath = join(TMP_ROOT, 'server');
  execFileSync('go', ['build', '-o', binaryPath, './cmd/server'], {
    cwd: join(REPO_ROOT, 'go'),
    env: { ...process.env, CGO_ENABLED: '0', GOCACHE: join(TMP_ROOT, 'gocache') },
    stdio: 'pipe',
  });
  return binaryPath;
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('拿不到临时端口'));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
  });
}

export interface GatewayOptions {
  dataDir: string;
  port: number;
  periodicEnabled: boolean;
  healthCacheMs?: number;
}

export interface StandaloneGateway {
  base: string;
  port: number;
  token: string;
  rpc<T = Record<string, unknown>>(method: string, body?: Record<string, unknown>): Promise<T>;
  stop(): Promise<void>;
  logs(): string;
}

/** 起一个独立网关并等 /health 就绪。 */
export async function launchGateway(opts: GatewayOptions): Promise<StandaloneGateway> {
  const bin = goBinary();
  const port = opts.port || (await freePort());
  const base = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(bin, [], {
    cwd: join(REPO_ROOT, 'go'),
    env: {
      ...process.env,
      FACADE_DATA_DIR: opts.dataDir,
      ROUTER_PORT: String(port),
      FACADE_PLUGINS_DIR: FIXTURE_PLUGINS,
      FACADE_PANEL_DIST: PANEL_DIST,
      PERIODIC_ENABLED: opts.periodicEnabled ? 'true' : 'false',
      HEALTH_CACHE_MS: String(opts.healthCacheMs ?? 200),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs += chunk.toString();
  });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((done) => child.once('exit', () => done())),
      new Promise<void>((done) => setTimeout(done, 5000)),
    ]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`独立网关提前退出 code=${child.exitCode}\n${logs.slice(-3000)}`);
    }
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch {
      // 还没 listen。
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  const tokenPath = join(opts.dataDir, 'admin-token');
  if (!existsSync(tokenPath)) throw new Error(`独立网关没生成 admin-token\n${logs.slice(-3000)}`);
  const token = readFileSync(tokenPath, 'utf8').trim();
  const rpc = async <T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown> = {},
  ): Promise<T> => {
    const res = await fetch(`${base}/agentfacade.admin.v1.AdminService/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} 失败：HTTP ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  };
  return { base, port, token, rpc, stop, logs: () => logs };
}

/** 新建一轮用例自己的独立数据目录。 */
export function freshDataDir(): string {
  return mkdtempSync(join(TMP_ROOT, 'data-'));
}

/** 删掉用例的数据目录。 */
export function removeDataDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
