// tests/panel-host-catalog.e2e.ts — 宿主接管模型目录 + 插件无状态 catalogRefresh 的真实 E2E。
//
// 覆盖黑盒契约的五个面，全部经真实网关入口（面板按钮 / admin RPC / 客户端前门）：
//   1. 手动 RefreshPlatformModels（面板按钮）触发一次 catalogRefresh(ctx, {force:true})，
//      宿主内存目录、ListModels 与面板模型数/元数据都来自插件返回的完整 CatalogModel；
//      读取路径不调 models 钩子，平台行 platform.models 不被插件写入；
//   2. manifest.manualModelRefreshDisabled 的平台手动刷新被拒、面板不渲染刷新按钮；
//      开放平台与普通插件平台显示并可点刷新按钮；
//   3. 独立网关重启：启动自动刷新无需任何手动 RPC 就能拉回目录；
//   4. manifest.modelRefreshIntervalMs 覆盖自动刷新间隔（短周期平台反复刷新，
//      默认 30min 的平台不跟着刷）；
//   5. 非流式与流式推理都经 handle(ctx, call)：ctx 带宿主绑定的平台/账号，
//      call 只带标准 modelId/dialect/body（不再注入目录条目），由合成探针回显断言。
//
// 合成 fixture 插件在 fixtures/websearch-plugins/e2e-catalog-probe，全部样例凭据为
// sk-TESTONLY* / example.com。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  adminRpc,
  addAccount,
  clientChat,
  dropPlatform,
  openPlatforms,
  rowOf,
  setAccountKey,
  setPluginState,
  upstreamById,
  waitUntil,
} from './panel.ts';
import { startPanelUpstream, UPSTREAM_BASE } from './panel-upstream.ts';
import {
  catalogProbeControl,
  probeHits,
  PROBE_MODEL_FULL,
  startCatalogProbeServer,
} from './catalog-probe-server.ts';
import { freshDataDir, launchGateway, removeDataDir } from './host-catalog-gateway.ts';

const PROBE_PLUGIN = 'e2e-catalog-probe'; // privacy:allow — 合成 fixture 插件 id
const PROBE_BASE_KEY = 'E2E_CATALOG_PROBE_BASE';

const MANUAL_PLATFORM = 'e2e-cat-manual'; // privacy:allow
const LOCKED_PLATFORM = 'e2e-cat-locked'; // privacy:allow
const FAST_PLATFORM = 'e2e-cat-fast'; // privacy:allow
const OPEN_PLATFORM = 'e2e-cat-open'; // privacy:allow
const FWD_PLATFORM = 'e2e-cat-fwd'; // privacy:allow
const STR_PLATFORM = 'e2e-cat-str'; // privacy:allow

const PROBE_KEY = 'sk-TESTONLY-CATALOG-KEY'; // privacy:allow — 编造的样例凭据
const PUB_FWD = 'e2e-pub-cat-fwd'; // privacy:allow
const PUB_STR = 'e2e-pub-cat-str'; // privacy:allow

/** ListModels 回的 CatalogModel（Connect JSON 为 camelCase）。 */
interface CatalogWire {
  id: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  effortOptions?: string[];
  credits?: number;
  billing?: { mode?: string; credits?: number };
}

async function setProbeBase(base: string): Promise<void> {
  await adminRpc('SetConfig', { key: PROBE_BASE_KEY, value: base });
}

async function refreshPlatform(platformId: string): Promise<{ ok?: boolean; message?: string; models?: string[] }> {
  return await adminRpc('RefreshPlatformModels', { platformId });
}

async function listModels(upstreamId: string): Promise<CatalogWire[]> {
  const res = await adminRpc<{ models?: CatalogWire[] }>('ListModels', { upstreamId });
  return res.models ?? [];
}

function refreshHitsOf(platformId: string): ReturnType<typeof probeHits> {
  return probeHits('catalogRefresh').filter((hit) => hit.ctx?.platform?.platformId === platformId);
}

/** handle(ctx, call) 的 ctx 绑定与标准 call 面断言（新契约：目录不再注入 call）。 */
function expectHandleCall(
  hit: ReturnType<typeof probeHits>[number],
  expected: { platformId: string; accountId: string },
): void {
  expect(hit.ctx?.pluginId).toBe(PROBE_PLUGIN);
  expect(hit.ctx?.platform?.platformId).toBe(expected.platformId);
  expect(hit.ctx?.account?.id).toBe(expected.accountId);
  expect(hit.modelId).toBe(PROBE_MODEL_FULL.id);
  expect(hit.dialect).toBe('chat');
  expect(hit.body?.model).toBe(PROBE_MODEL_FULL.id);
  // call.body 只是标准方言请求对象：除 model/messages 外不带任何宿主额外字段；
  // 流式请求多带一个 stream=true。
  const bodyKeys = Object.keys(hit.body ?? {}).sort();
  expect(bodyKeys).toContain('messages');
  expect(bodyKeys).toContain('model');
  for (const key of bodyKeys) {
    expect(['messages', 'model', 'stream']).toContain(key);
  }
}

test('宿主目录：面板手动刷新触发一次 catalogRefresh(ctx, {force:true}) 并更新模型数/元数据；禁刷平台拒绝且隐藏按钮', async ({
  app,
  screen,
  browser,
}) => {
  catalogProbeControl.reset();
  const upstream = await startPanelUpstream();
  upstream.reset();
  await setProbeBase(UPSTREAM_BASE);
  await setPluginState(PROBE_PLUGIN, 'PLUGIN_STATE_ACTIVE');
  await adminRpc('AddPlatform', {
    id: MANUAL_PLATFORM,
    label: 'E2E 目录手刷站',
    kind: 'e2e-catalog-manual',
  });
  await adminRpc('AddPlatform', {
    id: LOCKED_PLATFORM,
    label: 'E2E 目录禁刷站',
    kind: 'e2e-catalog-locked',
  });
  await adminRpc('AddPlatform', {
    id: OPEN_PLATFORM,
    label: 'E2E 目录开放站',
    kind: 'api',
    bases: { chat: `${UPSTREAM_BASE}/v1` },
    defaultProtocol: 'chat',
  });

  try {
    expect((await upstreamById(MANUAL_PLATFORM))?.manualRefreshDisabled ?? false).toBe(false);
    expect((await upstreamById(LOCKED_PLATFORM))?.manualRefreshDisabled).toBe(true);
    expect((await upstreamById(OPEN_PLATFORM))?.manualRefreshDisabled ?? false).toBe(false);

    await app.open();
    await openPlatforms(screen, browser);

    const manualRow = rowOf(screen, 'E2E 目录手刷站');
    const lockedRow = rowOf(screen, 'E2E 目录禁刷站');
    const openRow = rowOf(screen, 'E2E 目录开放站');
    await expect(manualRow.getByRole('button', { name: '刷新模型目录' })).toBeVisible();
    await expect(openRow.getByRole('button', { name: '刷新模型目录' })).toBeVisible();
    // manifest.manualModelRefreshDisabled=true 的平台不摆刷新按钮。
    await expect(lockedRow.getByRole('button', { name: '刷新模型目录' })).toHaveCount(0);
    await expect(manualRow).toContainText('0 个模型');

    // 真点面板按钮：一次点击恰好一次 catalogRefresh，force=true。
    await manualRow.getByRole('button', { name: '刷新模型目录' }).click();
    await waitUntil(() => probeHits('catalogRefresh').length === 1);
    const first = probeHits('catalogRefresh')[0]!;
    expect(first.force).toBe(true);
    expect(first.input).toEqual({ force: true });
    expect(first.ctx?.pluginId).toBe(PROBE_PLUGIN);
    expect(first.ctx?.platform?.platformId).toBe(MANUAL_PLATFORM);
    // 无账号平台刷新：ctx 不绑账号（null），不再有空对象形态的身份入参。
    expect(first.ctx?.account ?? null).toBeNull();
    expect(probeHits('models')).toHaveLength(0);

    await expect(manualRow).toContainText('2 个模型');
    const v1 = await listModels(MANUAL_PLATFORM);
    expect(v1.map((m) => m.id)).toEqual(['e2e-cat-full', 'e2e-cat-unpriced']);
    expect(v1[0]).toMatchObject({
      displayName: 'E2E 完整目录模型',
      contextWindow: 200000,
      maxOutputTokens: 65536,
      reasoning: true,
      toolCall: true,
      effortOptions: ['low', 'high'],
      credits: 0.69,
      billing: { mode: 'multiplier', credits: 0.69 },
    });
    expect(v1[1]?.credits).toBeUndefined();
    expect(v1[1]?.billing).toBeUndefined();
    // 目录在宿主内存缓存里：ListUpstreams 的 models 来自动态有效目录，
    // 而平台行自己的 models 表列（modelsFetchedAtMs）未被插件写回。
    const stored = await upstreamById(MANUAL_PLATFORM);
    expect(stored?.models).toEqual(['e2e-cat-full', 'e2e-cat-unpriced']);
    expect(String(stored?.modelsFetchedAtMs ?? '0')).toBe('0');

    // 第二版目录再多一个模型：再点一次，面板与 ListModels 都跟着变。
    catalogProbeControl.version = 2;
    await manualRow.getByRole('button', { name: '刷新模型目录' }).click();
    await waitUntil(() => probeHits('catalogRefresh').length === 2);
    await expect(manualRow).toContainText('3 个模型');
    expect((await listModels(MANUAL_PLATFORM)).map((m) => m.id)).toEqual([
      'e2e-cat-full',
      'e2e-cat-unpriced',
      'e2e-cat-extra',
    ]);

    // 禁刷平台经 RPC 手动刷新也被拒，且不会触发 catalogRefresh。
    const refused = await refreshPlatform(LOCKED_PLATFORM);
    expect(refused.ok ?? false).toBe(false);
    expect(refused.message).toContain('禁止手动刷新');
    expect(refused.models ?? []).toEqual([]);
    expect(probeHits('catalogRefresh')).toHaveLength(2);
    expect(probeHits('models')).toHaveLength(0);
  } finally {
    catalogProbeControl.reset();
    await setPluginState(PROBE_PLUGIN, 'PLUGIN_STATE_OFF');
    await dropPlatform(MANUAL_PLATFORM).catch(() => {});
    await dropPlatform(LOCKED_PLATFORM).catch(() => {});
    await dropPlatform(OPEN_PLATFORM).catch(() => {});
    await adminRpc('SetConfig', { key: PROBE_BASE_KEY, clear: true }).catch(() => {});
  }
});

test('handle(ctx, call)：非流式与流式推理的 ctx 绑定平台/账号且 call 只带标准请求面', async () => {
  catalogProbeControl.reset();
  const upstream = await startPanelUpstream();
  upstream.reset();
  await setProbeBase(UPSTREAM_BASE);
  await setPluginState(PROBE_PLUGIN, 'PLUGIN_STATE_ACTIVE');
  await adminRpc('AddPlatform', {
    id: FWD_PLATFORM,
    label: 'E2E 目录转发站',
    kind: 'e2e-catalog-manual',
  });
  await adminRpc('AddPlatform', {
    id: STR_PLATFORM,
    label: 'E2E 目录流站',
    kind: 'e2e-catalog-manual',
  });

  const pubIds: string[] = [];
  try {
    expect((await refreshPlatform(FWD_PLATFORM)).ok).toBe(true);
    expect((await refreshPlatform(STR_PLATFORM)).ok).toBe(true);
    const fwdAccount = await addAccount(FWD_PLATFORM, '转发一号');
    await setAccountKey(fwdAccount, PROBE_KEY);
    const strAccount = await addAccount(STR_PLATFORM, '流转发一号');
    await setAccountKey(strAccount, PROBE_KEY);

    await adminRpc('SavePublishedModel', {
      model: {
        id: PUB_FWD,
        displayName: 'E2E 目录转发模型',
        enabled: true,
        published: true,
        strategy: 'single',
        targets: [
          { groupName: FWD_PLATFORM, upstreamModel: PROBE_MODEL_FULL.id, weight: 1, enabled: true },
        ],
      },
    });
    pubIds.push(PUB_FWD);
    await adminRpc('SavePublishedModel', {
      model: {
        id: PUB_STR,
        displayName: 'E2E 目录流模型',
        enabled: true,
        published: true,
        strategy: 'single',
        targets: [
          { groupName: STR_PLATFORM, upstreamModel: PROBE_MODEL_FULL.id, weight: 1, enabled: true },
        ],
      },
    });
    pubIds.push(PUB_STR);

    // 两个请求都经真网关前门 → 插件 handle(ctx, call)：ctx 由宿主按命中行构造，call 只带标准面。
    const fwdRes = await clientChat({ model: PUB_FWD });
    expect(fwdRes.status).toBe(200);
    expect(await fwdRes.text()).toContain('e2e-catalog-handle-ok');
    expect(probeHits('handle')).toHaveLength(1);
    expectHandleCall(probeHits('handle')[0]!, { platformId: FWD_PLATFORM, accountId: fwdAccount });
    const strRes = await clientChat({ model: PUB_STR, stream: true });
    expect(strRes.status).toBe(200);
    expect(await strRes.text()).toContain('e2e-catalog-handle-ok');
    expect(probeHits('handle')).toHaveLength(2);
    expectHandleCall(probeHits('handle')[1]!, { platformId: STR_PLATFORM, accountId: strAccount });

    expect(probeHits('models')).toHaveLength(0);
  } finally {
    catalogProbeControl.reset();
    for (const id of pubIds) await adminRpc('DeletePublishedModel', { id }).catch(() => {});
    await setPluginState(PROBE_PLUGIN, 'PLUGIN_STATE_OFF');
    await dropPlatform(FWD_PLATFORM).catch(() => {});
    await dropPlatform(STR_PLATFORM).catch(() => {});
    await adminRpc('SetConfig', { key: PROBE_BASE_KEY, clear: true }).catch(() => {});
  }
});

test('启动自动刷新与 modelRefreshIntervalMs：重启拉回宿主目录，短周期平台按 manifest 间隔重复刷新', async () => {
  catalogProbeControl.reset();
  const probe = await startCatalogProbeServer();
  const dataDir = freshDataDir();
  const bootPlatform = 'e2e-cat-boot'; // privacy:allow
  let gw: Awaited<ReturnType<typeof launchGateway>> | undefined;
  try {
    const seed = await launchGateway({ dataDir, port: 0, periodicEnabled: false });
    gw = seed;
    await seed.rpc('SetConfig', { key: PROBE_BASE_KEY, value: probe.base });
    await seed.rpc('SetPluginState', { pluginId: PROBE_PLUGIN, state: 'PLUGIN_STATE_ACTIVE' });
    await seed.rpc('AddPlatform', {
      id: bootPlatform,
      label: 'E2E 启动刷新站',
      kind: 'e2e-catalog-manual',
    });
    await seed.rpc('AddPlatform', {
      id: LOCKED_PLATFORM,
      label: 'E2E 启动禁刷站',
      kind: 'e2e-catalog-locked',
    });
    await seed.rpc('AddPlatform', {
      id: FAST_PLATFORM,
      label: 'E2E 启动短周期站',
      kind: 'e2e-catalog-fast',
    });
    expect(
      (
        await seed.rpc<{ models?: CatalogWire[] }>('ListModels', {
          upstreamId: bootPlatform,
        })
      ).models ?? [],
    ).toEqual([]);
    await seed.stop();
    gw = undefined;

    // 重启，不给任何手动刷新 RPC：启动生命周期自动拉目录（PERIODIC_ENABLED=false）。
    catalogProbeControl.hits.length = 0;
    const boot = await launchGateway({ dataDir, port: seed.port, periodicEnabled: false });
    gw = boot;
    try {
      await waitUntil(() => refreshHitsOf(bootPlatform).length >= 1, { timeoutMs: 15_000 });
      await waitUntil(() => refreshHitsOf(FAST_PLATFORM).length >= 1, { timeoutMs: 15_000 });
      await waitUntil(() => refreshHitsOf(LOCKED_PLATFORM).length >= 1, { timeoutMs: 15_000 });
    } catch (e) {
      throw new Error(`${String(e)} | hits=${JSON.stringify(catalogProbeControl.hits)} | logs=${gw.logs().slice(-4000)}`);
    }
    const bootHit = refreshHitsOf(bootPlatform)[0]!;
    expect(bootHit.force).toBe(true);
    expect(bootHit.ctx?.account ?? null).toBeNull();
    expect(probeHits('models')).toHaveLength(0);
    const bootModels = await boot.rpc<{ models?: CatalogWire[] }>('ListModels', {
      upstreamId: bootPlatform,
    });
    expect((bootModels.models ?? []).map((m) => m.id)).toEqual([
      'e2e-cat-full',
      'e2e-cat-unpriced',
    ]);
    expect(bootModels.models?.[0]?.maxOutputTokens).toBe(65536);
    expect(bootModels.models?.[0]?.credits).toBe(0.69);
    const lockedUp = await boot.rpc<{ upstreams?: Array<{ id?: string; manualRefreshDisabled?: boolean }> }>(
      'ListUpstreams',
    );
    expect(lockedUp.upstreams?.find((u) => u.id === LOCKED_PLATFORM)?.manualRefreshDisabled).toBe(true);
    await boot.stop();
    gw = undefined;

    // 再起带周期 sweeper 的网关：短周期（400ms）按 manifest 覆盖默认 30min。
    catalogProbeControl.hits.length = 0;
    const sweep = await launchGateway({
      dataDir,
      port: seed.port,
      periodicEnabled: true,
      healthCacheMs: 200,
    });
    gw = sweep;
    await waitUntil(() => refreshHitsOf(FAST_PLATFORM).length >= 3, { timeoutMs: 10_000 });
    expect(refreshHitsOf(bootPlatform)).toHaveLength(1);
    expect(refreshHitsOf(LOCKED_PLATFORM)).toHaveLength(1);
    expect(probeHits('models')).toHaveLength(0);
  } finally {
    await gw?.stop();
    await probe.close();
    removeDataDir(dataDir);
    catalogProbeControl.reset();
  }
});
