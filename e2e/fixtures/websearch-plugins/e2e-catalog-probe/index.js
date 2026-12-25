// e2e/fixtures/websearch-plugins/e2e-catalog-probe/index.js
// E2E 合成「宿主接管模型目录」探针插件（privacy:allow — 全部为编造的样例，无真实凭据/域名）。
// 放在 websearch-plugins/ 下随 panel-e2e-app.sh 拷进每轮 $DATA_DIR/plugins 播种，
// 默认登记态 off；用例经 SetPluginState 启用后验证：
//   · manifest.platforms[] 的 modelRefreshIntervalMs / manualModelRefreshDisabled 由宿主读取；
//   · catalogRefresh(accountRef, opts) 无状态返回完整 CatalogModel 数组，宿主写进内存目录；
//   · 宿主读取路径不调 models()（这里的 models() 是哨兵，一被调就留痕并污染目录）；
//   · forward 收到宿主注入的 req.catalogModel 与 req.catalogMaxOutput，回显给假上游断言。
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

async function observe(hook, payload) {
  const res = await host.http.fetch(`${probeBase()}/${hook}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook, platform: host.platform(), ...payload }),
  });
  let body = null;
  try {
    body = JSON.parse(String(res.bodyText ?? ''));
  } catch {
    body = null;
  }
  return { status: Number(res.status ?? 0), body };
}

// 无状态：宿主持有目录缓存，插件每次按账号-ref 现算一份完整 CatalogModel 返回。
export async function catalogRefresh(accountRef, opts) {
  const out = await observe('catalog-refresh', {
    accountRef: accountRef ?? {},
    opts: opts ?? {},
    force: !!(opts && opts.force === true),
  });
  if (out.status !== 200 || !out.body || !Array.isArray(out.body.models)) {
    throw new Error('e2e catalog probe refresh failed: ' + out.status);
  }
  return out.body.models;
}

// 哨兵：新契约下宿主读路径不得调 models()。一旦被调，记录命中并给出假目录。
export async function models(accountRef) {
  await observe('legacy-models', { accountRef: accountRef ?? {} });
  return [{ id: 'e2e-SENTINEL-models', displayName: 'SENTINEL FROM models()' }];
}

export async function forward(req, emit) {
  const out = await observe('forward', {
    model: req?.model ?? '',
    accountRef: req?.accountRef ?? '',
    catalogModel: req?.catalogModel ?? null,
    catalogMaxOutput: req?.catalogMaxOutput ?? null,
  });
  if (out.status !== 200) {
    throw new Error('e2e catalog probe forward failed: ' + out.status);
  }
  emit({ Kind: 1, Text: 'e2e-catalog-forward-ok' });
  emit({ Kind: 10 });
  return { status: 200 };
}
