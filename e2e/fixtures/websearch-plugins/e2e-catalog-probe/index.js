// e2e/fixtures/websearch-plugins/e2e-catalog-probe/index.js
// E2E 合成「宿主接管模型目录」探针插件（privacy:allow — 全部为编造的样例，无真实凭据/域名）。
// 放在 websearch-plugins/ 下随 panel-e2e-app.sh 拷进每轮 $DATA_DIR/plugins 播种，
// 默认登记态 off；用例经 SetPluginState 启用后验证：
//   · manifest.platforms[] 的 modelRefreshIntervalMs / manualModelRefreshDisabled 由宿主读取；
//   · catalogRefresh(ctx, input) 无状态返回完整 CatalogModel 数组，宿主写进内存目录；
//   · 宿主读取路径不调 models 钩子（这里的 models 是哨兵，一被调就留痕并污染目录）；
//   · handle(ctx, call) 收到宿主按平台/账号构造的 ctx 与标准 call（modelId/dialect/body），
//     把 ctx 与 call 回显给探针记录器断言，并返回标准方言 Response。
const PROBE_BASE_KEY = 'E2E_CATALOG_PROBE_BASE';
const DEFAULT_PROBE = 'http://127.0.0.1:6820'; // privacy:allow — 本机假上游默认端口

export const manifest = {
  id: 'e2e-catalog-probe',
  api: '^1',
  version: '1.0.0',
  label: 'E2E 目录探针',
  allowedHosts: ['127.0.0.1'],
  configFields: [
    {
      key: PROBE_BASE_KEY,
      label: 'E2E 目录探针地址',
      type: 'string',
      secret: false,
      fallback: DEFAULT_PROBE,
    },
  ],
  platforms: [
    {
      kind: 'e2e-catalog-manual',
      label: 'E2E 目录手刷站',
      login: 'none',
      inferWith: 'apikey',
      policies: ['single'],
      defaultBaseUrl: 'https://e2e-catalog-manual.example.com/v1', // privacy:allow — 合成域名
      allowedHosts: ['127.0.0.1'],
      modelRefreshIntervalMs: 1800000,
    },
    {
      kind: 'e2e-catalog-locked',
      label: 'E2E 目录禁刷站',
      login: 'none',
      inferWith: 'apikey',
      policies: ['single'],
      defaultBaseUrl: 'https://e2e-catalog-locked.example.com/v1', // privacy:allow — 合成域名
      allowedHosts: ['127.0.0.1'],
      modelRefreshIntervalMs: 1800000,
      manualModelRefreshDisabled: true,
    },
    {
      kind: 'e2e-catalog-fast',
      label: 'E2E 目录短周期站',
      login: 'none',
      inferWith: 'apikey',
      policies: ['single'],
      defaultBaseUrl: 'https://e2e-catalog-fast.example.com/v1', // privacy:allow — 合成域名
      allowedHosts: ['127.0.0.1'],
      modelRefreshIntervalMs: 400,
    },
  ],
};

function probeBase() {
  const configured = host.config.get(PROBE_BASE_KEY);
  return String(configured || DEFAULT_PROBE).replace(/\/$/, '');
}

async function observe(hook, ctx, payload) {
  const res = await fetch(`${probeBase()}/${hook}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      hook,
      ctx: {
        pluginId: ctx?.pluginId ?? null,
        platform: ctx?.platform ?? null,
        account: ctx?.account ?? null,
      },
      ...payload,
    }),
    signal: ctx?.signal,
  });
  let body = null;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = null;
  }
  return { status: Number(res.status ?? 0), body };
}

// 无状态：宿主持有目录缓存，插件每次按 ctx 的平台/账号上下文现算一份完整 CatalogModel 返回。
export async function catalogRefresh(ctx, input) {
  const out = await observe('catalog-refresh', ctx, {
    input: input ?? {},
    force: !!(input && input.force === true),
  });
  if (out.status !== 200 || !out.body || !Array.isArray(out.body.models)) {
    throw new Error('e2e catalog probe refresh failed: ' + out.status);
  }
  return out.body.models;
}

// 哨兵：新契约下宿主读路径不得调 models 钩子。一旦被调，记录命中并给出假目录。
export async function models(ctx, input) {
  await observe('legacy-models', ctx, { input: input ?? {} });
  return [{ id: 'e2e-SENTINEL-models', displayName: 'SENTINEL FROM models hook' }];
}

export async function handle(ctx, call) {
  const out = await observe('handle', ctx, {
    modelId: call?.modelId ?? '',
    dialect: call?.dialect ?? '',
    body: call?.body ?? null,
  });
  if (out.status !== 200) {
    throw new Error('e2e catalog probe handle failed: ' + out.status);
  }
  const modelId = String(call?.modelId ?? call?.body?.model ?? '');
  if (call?.body?.stream === true) {
    const chunk = {
      id: 'e2e-catalog-handle',
      object: 'chat.completion.chunk',
      created: 0,
      model: modelId,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'e2e-catalog-handle-ok' }, finish_reason: null }],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  return new Response(
    JSON.stringify({
      id: 'e2e-catalog-handle',
      object: 'chat.completion',
      created: 0,
      model: modelId,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'e2e-catalog-handle-ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
