// tests/catalog-probe-server.ts — 宿主接管目录 E2E 的合成探针记录器（不是测试文件）。
//
// 合成 fixture 插件（fixtures/websearch-plugins/e2e-catalog-probe）经全局 fetch
// 把 catalogRefresh / models 哨兵 / handle 的调用与载荷送到这里：
//   · 记录每次调用（含宿主构造的 ctx：pluginId/platform/account、input.force、
//     handle 的 call.modelId/dialect/body）；
//   · 按 catalogProbeControl.version 现答一份 CatalogModel 数组，让「手动刷新后
//     目录真的变了」可由宿主与面板两条路径同时作证；
//   · 答复是编造的合成值，无真实上游。
//
// 两个监听点共用这一份处理逻辑：主 e2e 的假上游（panel-upstream.ts，固定
// 6820 端口）与「独立网关重启/自动刷新」用例自己起的临时记录器（listen(0)）。

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** 一份合成 CatalogModel：字段覆盖计费/上下文/最大输出/推理/工具/模态/档位。 */
export interface ProbeModel {
  id: string;
  displayName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  effortOptions?: string[];
  credits?: number;
  billing?: { mode: string; credits?: number };
  modalitiesInput?: string[];
  modalitiesOutput?: string[];
}

export const PROBE_MODEL_FULL: ProbeModel = {
  id: 'e2e-cat-full',
  displayName: 'E2E 完整目录模型',
  contextWindow: 200000,
  maxOutputTokens: 65536,
  reasoning: true,
  toolCall: true,
  effortOptions: ['low', 'high'],
  credits: 0.69,
  billing: { mode: 'multiplier', credits: 0.69 },
  modalitiesInput: ['text', 'image'],
  modalitiesOutput: ['text'],
};

export const PROBE_MODEL_UNPRICED: ProbeModel = {
  id: 'e2e-cat-unpriced',
  displayName: 'E2E 无计费模型',
  maxOutputTokens: 16384,
  reasoning: false,
  toolCall: false,
};

export const PROBE_MODEL_EXTRA: ProbeModel = {
  id: 'e2e-cat-extra',
  displayName: 'E2E 二版新增模型',
  maxOutputTokens: 8192,
  credits: 1.5,
  billing: { mode: 'multiplier', credits: 1.5 },
};

/** 探针插件一次钩子调用的载荷（新 hook(ctx, input) / handle(ctx, call) 契约）。 */
export interface ProbeCall {
  /** 插件侧钩子名（catalogRefresh / models / handle）。 */
  hook: string;
  /** 宿主每调用构造的 ctx：pluginId、绑定的平台行、绑定的账号（未绑定为 null）。 */
  ctx?: {
    pluginId?: string | null;
    platform?: { platformId?: string; kind?: string; label?: string; baseUrl?: string } | null;
    account?: { id?: string } | null;
  } | null;
  /** catalogRefresh / models 收到的 input（手动刷新时为 {force:true}）。 */
  input?: Record<string, unknown>;
  force?: boolean;
  /** handle 收到的 call：标准方言请求面。 */
  modelId?: string;
  dialect?: string;
  body?: Record<string, unknown> | null;
  at: number;
}

/** 这个探针的全局可控状态（每个用例开头 reset）。 */
export const catalogProbeControl = {
  /** 按先后记录每次钩子调用。 */
  hits: [] as ProbeCall[],
  /** catalogRefresh 回答哪一版目录：1 = 两条，2 = 多一条 e2e-cat-extra。 */
  version: 1 as 1 | 2,
  /** 清掉命中并回到第一版目录。 */
  reset(): void {
    this.hits.length = 0;
    this.version = 1;
  },
};

/** 当前这一版目录的完整模型数组。 */
export function catalogModelsForVersion(version = catalogProbeControl.version): ProbeModel[] {
  return version === 2
    ? [PROBE_MODEL_FULL, PROBE_MODEL_UNPRICED, PROBE_MODEL_EXTRA]
    : [PROBE_MODEL_FULL, PROBE_MODEL_UNPRICED];
}

/** 按钩子名取已记录的调用。 */
export function probeHits(hook: string): ProbeCall[] {
  return catalogProbeControl.hits.filter((hit) => hit.hook === hook);
}

function answerJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

/** 处理探针的三个路径；命中返回 true，没命中（交回调用方答 404）。 */
export async function handleCatalogProbe(
  req: IncomingMessage,
  res: ServerResponse,
  raw: string,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (req.method !== 'POST') return false;
  const hookByPath: Record<string, string> = {
    '/catalog-refresh': 'catalogRefresh',
    '/legacy-models': 'models',
    '/handle': 'handle',
  };
  const hook = hookByPath[path];
  if (!hook) return false;
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(raw) as Record<string, any>;
  } catch {
    body = {};
  }
  catalogProbeControl.hits.push({ ...body, hook, at: Date.now() } as ProbeCall);
  if (path === '/catalog-refresh') {
    answerJson(res, 200, { models: catalogModelsForVersion() });
    return true;
  }
  if (path === '/legacy-models') {
    answerJson(res, 200, {
      models: [{ id: 'e2e-SENTINEL-models', displayName: 'SENTINEL FROM models hook' }],
    });
    return true;
  }
  answerJson(res, 200, { ok: true });
  return true;
}

/** 给独立网关用例起的临时探针服务器（端口由系统挑）。 */
export async function startCatalogProbeServer(): Promise<{
  base: string;
  close(): Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (await handleCatalogProbe(req, res, Buffer.concat(chunks).toString('utf8'))) return;
      answerJson(res, 404, { error: 'no probe route', path: req.url });
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('探针服务器没有拿到端口');
  return {
    base: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
