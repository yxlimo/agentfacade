// tests/panel-platform-kind-protocol.e2e.ts — T3：平台 kind 与协议解耦。
//
// 契约（proto 63c1aea + 设计 docs/references/designs/2026-12-24-1825-…）：
//   · kind='api' 是唯一 API 开放平台；responses/messages 是协议不是 kind。
//   · 插件 manifest platforms[] 的每条 kind 是一个可选平台 kind；
//     ListPlatformKinds 只返回 api + 启用中插件的 platforms[] 条目。
//   · 平台行 bases（协议→URL）+ default_protocol 必传且必须属于 bases；
//     只填一个 base 时自动默认是前端表单交互，接口必传不代猜。
//   · 模型可用 ModelOverride.protocol 覆盖协议：
//     模型 protocol 覆盖 > platform.default_protocol → bases[protocol]。
//   · 删除被默认协议或任一模型覆盖引用的 base 必须被拒；
//     平台行级 enabled 停用只影响该行；平台行没有 region 字段/显示。
//
// 合成插件 fixture：fixtures/websearch-plugins/e2e-platform-probe/
// （由 panel-e2e-app.sh 整目录拷进数据目录播种），样例值全编造
// （privacy:allow，只用 example.com）。假上游用测试内 HTTP server。
//
// 表单字段名（Responses/Messages base、默认协议）在实现落地前按契约语义
// 以正则多候选定位；找不到字段即红——那是实现未合入的真实状态，不在这里
// 替实现放宽断言。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import type { ServerResponse } from 'node:http';
import {
  addAccount,
  adminRpc,
  clearLeftoverOverrides,
  clientChat,
  dropPlatform,
  ACCOUNT_KEY,
  modelOverride,
  openPlatforms,
  rowOf,
  setAccountKey,
  setPluginState,
  upstreamById,
  waitUntil,
} from './panel.ts';
import type { UpstreamRow } from './panel.ts';
import { startEphemeralUpstream } from './panel-upstream.ts';
import type { UpstreamHit } from './panel-upstream.ts';

const PLUGIN_ID = 'e2e-platform-probe'; // privacy:allow — 合成 fixture 插件 id
const PROBE_KIND_ALPHA = 'e2e-probe-alpha'; // privacy:allow — 合成 fixture kind
const PROBE_KIND_BETA = 'e2e-probe-beta'; // privacy:allow — 合成 fixture kind

interface PlatformKindRow {
  kind?: string;
  label?: string;
  defaultBaseUrl?: string;
  category?: string;
}

async function listPlatformKinds(): Promise<PlatformKindRow[]> {
  const listed = await adminRpc<{ kinds?: PlatformKindRow[] }>('ListPlatformKinds');
  return listed.kinds ?? [];
}

/** 期望被服务端拒绝：成功了就抛（断言「应该发生什么」的反面必须可见）。 */
async function adminRpcFails(method: string, body: Record<string, unknown>): Promise<string> {
  try {
    await adminRpc(method, body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`期望 ${method} 被拒绝，但它成功了：${JSON.stringify(body).slice(0, 160)}`);
}

/** 服务端返回的原始行（验「没有 region 这个键」要看原始对象，不看类型子集）。 */
async function platformRowRaw(id: string): Promise<Record<string, unknown> | undefined> {
  const listed = await adminRpc<{ upstreams?: Array<Record<string, unknown>> }>(
    'ListUpstreams',
  );
  return (listed.upstreams ?? []).find((row) => row.id === id);
}

async function dropByLabel(label: string): Promise<void> {
  const listed = await adminRpc<{ upstreams?: Array<{ id?: string; label?: string }> }>(
    'ListUpstreams',
  );
  for (const row of listed.upstreams ?? []) {
    if (row.label === label && row.id) await dropPlatform(row.id).catch(() => {});
  }
}

// ── 表单定位（多候选正则：实现文案未定，语义不变） ────────────────────────

async function firstFound(
  scope: Locator,
  make: (name: RegExp) => Locator,
  patterns: RegExp[],
): Promise<Locator> {
  for (const pattern of patterns) {
    const loc = make(pattern);
    if ((await loc.count()) > 0) return loc.first();
  }
  throw new Error(`在弹窗里找不到任一候选字段：${patterns.map(String).join(' | ')}`);
}

const RESPONSES_BASE_PATTERNS = [
  /responses/i,
  /chat\/completions|gpt.{0,12}(地址|base|url)/i,
];
const MESSAGES_BASE_PATTERNS = [/messages/i, /anthropic.{0,12}(地址|base|url)/i];

async function baseField(dialog: Locator, patterns: RegExp[]): Promise<Locator> {
  return firstFound(
    dialog,
    (name) => dialog.getByRole('textbox', { name }),
    patterns,
  );
}

async function submitDialogByKeyboard(browser: Browser, names: string[]): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    await browser.keyboard.press('Tab');
    const focused = await browser.evaluate<string>(
      'document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || ""',
    );
    if (names.some((name) => focused.trim() === name || focused.trim().startsWith(name))) {
      await browser.keyboard.press('Enter');
      return true;
    }
  }
  return false;
}

/** 打开「新增平台」，选中 API 开放平台类型，交回弹窗。 */
async function openApiAddDialog(screen: Screen): Promise<Locator> {
  await screen.getByRole('button', { name: '新增平台' }).click();
  const dialog = screen.getByRole('dialog', { name: '新增平台' });
  await expect(dialog).toBeVisible();
  const kindBox = dialog.getByRole('combobox', { name: '类型' }).first();
  await kindBox.click();
  await screen.getByRole('option', { name: /API 开放平台/ }).click();
  const chosen = String((await kindBox.textContent()) ?? '');
  expect(chosen).toContain('API 开放平台');
  return dialog;
}

// ── 1) API 开放平台 UI：单 base 自动默认、双 base 必选默认 ─────────────────

test('API 开放平台 UI：只填 responses base 时前端自动默认，保存带 bases+default_protocol', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 单responses自动默认站';
  const respUrl = 'https://e2e-single-resp.example.com/v1';
  await app.open();
  await openPlatforms(screen, browser);
  try {
    const dialog = await openApiAddDialog(screen);
    await dialog.getByLabel('名字').fill(label);
    const resp = await baseField(dialog, RESPONSES_BASE_PATTERNS);
    await expect(resp).toBeVisible();
    await resp.fill(respUrl);
    // 默认协议格只填一个 base 时不出现选择框，改为一句「自动设为默认协议：responses」。
    await expect(dialog.getByText(/自动设为默认协议：responses/)).toBeVisible();
    await resp.focus();
    expect(await submitDialogByKeyboard(browser, ['加上', '创建'])).toBe(true);
    await expect(dialog).toBeHidden();

    await expect(rowOf(screen, label)).toBeVisible();
    const created = (await adminRpc<{ upstreams?: UpstreamRow[] }>('ListUpstreams')).upstreams?.find(
      (row) => row.label === label,
    );
    expect(created?.kind).toBe('api');
    expect(created?.bases).toEqual({ responses: respUrl });
    expect(created?.defaultProtocol).toBe('responses');
    expect(created?.platformEnabled).not.toBe(false);
  } finally {
    await dropByLabel(label);
  }
});

test('API 开放平台 UI：只填 messages base 时前端自动默认 messages', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 单messages自动默认站';
  const msgUrl = 'https://e2e-single-msg.example.com/v1';
  await app.open();
  await openPlatforms(screen, browser);
  try {
    const dialog = await openApiAddDialog(screen);
    await dialog.getByLabel('名字').fill(label);
    const msg = await baseField(dialog, MESSAGES_BASE_PATTERNS);
    await expect(msg).toBeVisible();
    await msg.fill(msgUrl);
    // 只填一个 base 时默认协议自动定为 messages 并明说（不弹选择框）。
    await expect(dialog.getByText(/自动设为默认协议：messages/)).toBeVisible();
    await msg.focus();
    expect(await submitDialogByKeyboard(browser, ['加上', '创建'])).toBe(true);
    await expect(dialog).toBeHidden();

    const created = (await adminRpc<{ upstreams?: UpstreamRow[] }>('ListUpstreams')).upstreams?.find(
      (row) => row.label === label,
    );
    expect(created?.kind).toBe('api');
    expect(created?.bases).toEqual({ messages: msgUrl });
    expect(created?.defaultProtocol).toBe('messages');
  } finally {
    await dropByLabel(label);
  }
});

test('API 开放平台 UI：两个 base 都填但不选默认协议不能保存（弹窗不关、平台不建）', async ({
  app,
  screen,
  browser,
}) => {
  const label = 'E2E 双base未选默认站';
  await app.open();
  await openPlatforms(screen, browser);
  try {
    const dialog = await openApiAddDialog(screen);
    await dialog.getByLabel('名字').fill(label);
    const resp = await baseField(dialog, RESPONSES_BASE_PATTERNS);
    const msg = await baseField(dialog, MESSAGES_BASE_PATTERNS);
    await resp.fill('https://e2e-dual-resp.example.com/v1');
    await msg.fill('https://e2e-dual-msg.example.com/v1');
    // 不选默认协议直接提交：前端要么禁用提交、要么拦下并提示，都不许建成。
    await msg.focus();
    await submitDialogByKeyboard(browser, ['加上', '创建', '保存']);
    // 给可能的服务端拒绝一点回弹时间：提示出现或按钮被禁用都算「拦住了」，
    // 等不到就直接往下断言弹窗还开着——前端自动补默认时这里会真关掉而变红。
    await waitUntil(
      async () =>
        (await dialog.getByText(/请选择|必须|必填|不能为空/).count()) > 0 ||
        (await dialog.getByRole('button', { name: /加上|创建|保存/ }).first().isDisabled().catch(() => false)),
      { timeoutMs: 3000 },
    ).catch(() => {});
    await expect(dialog).toBeVisible();
    await expect(rowOf(screen, label)).toHaveCount(0);
    const created = (await adminRpc<{ upstreams?: UpstreamRow[] }>('ListUpstreams')).upstreams?.find(
      (row) => row.label === label,
    );
    expect(created).toBeUndefined();
    await dialog.getByRole('button', { name: '取消' }).click().catch(() => {});
    await browser.keyboard.press('Escape');
  } finally {
    await dropByLabel(label);
  }
});

test('API 开放平台直调：缺 default_protocol / 默认不在 bases / 无 bases 都被拒，合法单 base 能建', async () => {
  const base = 'https://e2e-direct.example.com/v1'; // privacy:allow — 编造的样例
  const cases: Array<{ id: string; body: Record<string, unknown> }> = [
    {
      id: 'e2e-direct-nodefault',
      body: { id: 'e2e-direct-nodefault', label: 'E2E 直调缺默认', kind: 'api', bases: { responses: base } },
    },
    {
      id: 'e2e-direct-baddefault',
      body: {
        id: 'e2e-direct-baddefault',
        label: 'E2E 直调默认不在bases',
        kind: 'api',
        bases: { responses: base },
        defaultProtocol: 'messages',
      },
    },
    {
      id: 'e2e-direct-nobases',
      body: { id: 'e2e-direct-nobases', label: 'E2E 直调旧baseUrl形状', kind: 'api', baseUrl: base },
    },
    {
      id: 'e2e-direct-emptybases',
      body: {
        id: 'e2e-direct-emptybases',
        label: 'E2E 直调空bases',
        kind: 'api',
        bases: {},
        defaultProtocol: 'responses',
      },
    },
  ];
  for (const c of cases) {
    const err = await adminRpcFails('AddPlatform', c.body);
    expect(err).toMatch(/HTTP 4\d\d/);
    expect(await upstreamById(c.id)).toBeUndefined();
  }
  // 对照：同形状但合法（单 base + 正确默认）必须能建——拒绝不是全关。
  await adminRpc('AddPlatform', {
    id: 'e2e-direct-ok',
    label: 'E2E 直调合法站',
    kind: 'api',
    bases: { responses: base },
    defaultProtocol: 'responses',
  });
  try {
    const ok = await upstreamById('e2e-direct-ok');
    expect(ok?.kind).toBe('api');
    expect(ok?.bases).toEqual({ responses: base });
    expect(ok?.defaultProtocol).toBe('responses');
  } finally {
    await dropPlatform('e2e-direct-ok').catch(() => {});
  }
});

// ── 2) ListPlatformKinds 与插件 platforms[] ───────────────────────────────

test('ListPlatformKinds：api 恒在；启用合成插件后两个 platforms[] kind 出现，停用后消失且已建行不删', async () => {
  const rowA = 'e2e-probe-row-a';
  const rowB = 'e2e-probe-row-b';
  await dropPlatform(rowA).catch(() => {});
  await dropPlatform(rowB).catch(() => {});
  await setPluginState(PLUGIN_ID, 'PLUGIN_STATE_OFF');
  try {
    const offKinds = await listPlatformKinds();
    const apiEntries = offKinds.filter((k) => k.kind === 'api');
    expect(apiEntries).toHaveLength(1);
    expect(apiEntries[0]?.label).toBe('API 开放平台');
    expect(apiEntries[0]?.category).toBe('open');
    // 协议名不再是 kind；合成插件停用时它的 kind 不出现（有的只是「不出现」，不锁总数）。
    for (const legacy of ['openai', 'anthropic', 'responses']) {
      expect(offKinds.map((k) => k.kind)).not.toContain(legacy);
    }
    expect(offKinds.map((k) => k.kind)).not.toContain(PROBE_KIND_ALPHA);
    expect(offKinds.map((k) => k.kind)).not.toContain(PROBE_KIND_BETA);
    for (const k of offKinds) {
      expect(k).not.toHaveProperty('region');
      expect(['open', 'plugin']).toContain(k.category);
    }

    // 启用：manifest 的 mcps[]/webProviders[] 多条目不能让宿主拒收整个插件，
    // 两个 platforms[] 条目各自成为一条 kind；label 统一取 manifest 顶层 label，defaultBaseUrl 照条目。
    await adminRpc('SetPluginState', { pluginId: PLUGIN_ID, state: 'PLUGIN_STATE_ACTIVE' });
    const onKinds = await listPlatformKinds();
    const alpha = onKinds.find((k) => k.kind === PROBE_KIND_ALPHA);
    const beta = onKinds.find((k) => k.kind === PROBE_KIND_BETA);
    expect(alpha?.category).toBe('plugin');
    expect(alpha?.label).toBe('E2E 多平台探针');
    expect(alpha?.defaultBaseUrl).toBe('https://e2e-probe-alpha.example.com/v1');
    expect(beta?.category).toBe('plugin');
    expect(beta?.label).toBe('E2E 多平台探针');
    expect(beta?.defaultBaseUrl).toBe('https://e2e-probe-beta.example.com/v1');

    // 用两个插件 kind 各建一行：route_address 互不相同，字段与 plugin_id 绑定正确。
    await adminRpc('AddPlatform', { id: rowA, label: 'E2E 探针甲行', kind: PROBE_KIND_ALPHA });
    await adminRpc('AddPlatform', { id: rowB, label: 'E2E 探针乙行', kind: PROBE_KIND_BETA });
    const a = await upstreamById(rowA);
    const b = await upstreamById(rowB);
    expect(a?.kind).toBe(PROBE_KIND_ALPHA);
    expect(a?.pluginIds).toContain(PLUGIN_ID);
    expect(a?.baseUrl).toBe('https://e2e-probe-alpha.example.com/v1');
    expect(b?.kind).toBe(PROBE_KIND_BETA);
    expect(b?.pluginIds).toContain(PLUGIN_ID);
    expect(b?.baseUrl).toBe('https://e2e-probe-beta.example.com/v1');

    // 停用插件：kind 立刻消失，之后用该 kind 建新行被拒；已建的两行不被删改。
    await setPluginState(PLUGIN_ID, 'PLUGIN_STATE_OFF');
    const afterOff = await listPlatformKinds();
    expect(afterOff.map((k) => k.kind)).not.toContain(PROBE_KIND_ALPHA);
    expect(afterOff.map((k) => k.kind)).not.toContain(PROBE_KIND_BETA);
    expect(afterOff.map((k) => k.kind)).toContain('api');
    const err = await adminRpcFails('AddPlatform', {
      id: 'e2e-probe-row-c',
      label: 'E2E 停用后探针行',
      kind: PROBE_KIND_ALPHA,
    });
    expect(err).toMatch(/HTTP 4\d\d/);
    expect(await upstreamById('e2e-probe-row-c')).toBeUndefined();

    const aAfter = await upstreamById(rowA);
    const bAfter = await upstreamById(rowB);
    expect(aAfter?.kind).toBe(PROBE_KIND_ALPHA);
    expect(aAfter?.pluginIds).toContain(PLUGIN_ID);
    expect(bAfter?.kind).toBe(PROBE_KIND_BETA);
    expect(bAfter?.pluginIds).toContain(PLUGIN_ID);
  } finally {
    await setPluginState(PLUGIN_ID, 'PLUGIN_STATE_OFF');
    await dropPlatform(rowA).catch(() => {});
    await dropPlatform(rowB).catch(() => {});
    await dropPlatform('e2e-probe-row-c').catch(() => {});
  }
});

// ── 3) 双 base + 模型协议覆盖路由、删 base 拒绝、行级停用 ──────────────────

/** 假上游答复：按路径尾巴分 Responses / Messages / models 三种正文。 */
function protocolAnswer(hit: UpstreamHit, res: ServerResponse): void {
  res.setHeader('content-type', 'application/json');
  if (hit.path.endsWith('/models')) {
    res.writeHead(200);
    res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-c' }] }));
    return;
  }
  if (hit.path.endsWith('/responses')) {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        id: 'resp_e2e',
        object: 'response',
        model: hit.model,
        status: 'completed',
        output: [
          {
            type: 'message',
            id: 'msg_e2e',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok-responses' }],
          },
        ],
        output_text: 'ok-responses',
        usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      }),
    );
    return;
  }
  if (hit.path.endsWith('/messages')) {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        id: 'msg_e2e',
        type: 'message',
        role: 'assistant',
        model: hit.model,
        content: [{ type: 'text', text: 'ok-messages' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'e2e fake upstream: unknown path' }));
}

test('双 base 路由：模型覆盖决定协议/base，默认协议兜底；删被引用 base 被拒；行级停用不触达上游', async () => {
  const respUp = await startEphemeralUpstream(protocolAnswer);
  const msgUp = await startEphemeralUpstream(protocolAnswer);
  const platform = 'e2e-proto-platform';
  const respBase = `${respUp.base}/v1`;
  const msgBase = `${msgUp.base}/v1`;
  const published = ['e2e-proto-a', 'e2e-proto-b', 'e2e-proto-c'];
  const dropPublished = () =>
    Promise.all(published.map((id) => adminRpc('DeletePublishedModel', { id }).catch(() => {})));
  await dropPlatform(platform).catch(() => {});
  await dropPublished();
  try {
    await adminRpc('AddPlatform', {
      id: platform,
      label: 'E2E 双协议站',
      kind: 'api',
      bases: { responses: respBase, messages: msgBase },
      // 默认故意选 messages：模型 A 的 responses 覆盖必须压过默认，否则 A 会跑去 messages base。
      defaultProtocol: 'messages',
    });
    const account = await addAccount(platform, '双协议探针');
    await setAccountKey(account, ACCOUNT_KEY);
    const save = (id: string, upstreamModel: string) =>
      adminRpc('SavePublishedModel', {
        model: {
          id,
          displayName: id,
          enabled: true,
          published: true,
          strategy: 'single',
          targets: [{ groupName: platform, upstreamModel, weight: 1, enabled: true }],
        },
      });
    await save('e2e-proto-a', 'model-a');
    await save('e2e-proto-b', 'model-b');
    await save('e2e-proto-c', 'model-c');
    await adminRpc('SetModelOverrides', {
      platformId: platform,
      overrides: [
        { id: 'model-a', protocol: 'responses' },
        { id: 'model-b', protocol: 'messages' },
      ],
    });
    expect((await modelOverride(platform, 'model-a'))?.protocol).toBe('responses');
    expect((await modelOverride(platform, 'model-b'))?.protocol).toBe('messages');

    // A（覆盖 responses）→ responses base；B 与 C（默认 messages）→ messages base。
    const aAnswer = await clientChat({ model: 'e2e-proto-a', content: 'say ok' });
    expect(aAnswer.status).toBe(200);
    const bAnswer = await clientChat({ model: 'e2e-proto-b', content: 'say ok' });
    expect(bAnswer.status).toBe(200);
    const cAnswer = await clientChat({ model: 'e2e-proto-c', content: 'say ok' });
    expect(cAnswer.status).toBe(200);

    const respHits = respUp.hits.filter((h) => h.path.endsWith('/responses'));
    const msgHits = msgUp.hits.filter((h) => h.path.endsWith('/messages'));
    expect(respHits.map((h) => h.model)).toEqual(['model-a']);
    expect(msgHits.map((h) => h.model).sort()).toEqual(['model-b', 'model-c']);
    expect(respUp.hits.some((h) => h.model === 'model-b' || h.model === 'model-c')).toBe(false);
    expect(msgUp.hits.some((h) => h.model === 'model-a')).toBe(false);

    // 删被引用 base 被拒（三种引用各一条），且拒绝后行原样不动。
    const row = await upstreamById(platform);
    expect(row?.primaryId).toBeTruthy();
    const primaryId = row?.primaryId;
    const label = 'E2E 双协议站';
    // ① 删 messages：它同时是默认协议——拒。
    await adminRpcFails('UpdatePlatform', {
      primaryId,
      label,
      bases: { items: { responses: respBase } },
    });
    // ② 删 responses：model-a 的覆盖引用它（默认指着 messages，单靠默认判据测不出来）——拒。
    await adminRpcFails('UpdatePlatform', {
      primaryId,
      label,
      bases: { items: { messages: msgBase } },
    });
    // ③ 默认协议指到 bases 之外——拒。
    await adminRpcFails('UpdatePlatform', { primaryId, label, defaultProtocol: 'chat' });
    const afterRejects = await upstreamById(platform);
    expect(afterRejects?.bases).toEqual({ responses: respBase, messages: msgBase });
    expect(afterRejects?.defaultProtocol).toBe('messages');

    // 行级停用：该行请求不触达任一假上游（新命中为零、答复非 200），
    // 不是账号层停用——账号还在、key 还在。
    const respBefore = respUp.hits.length;
    const msgBefore = msgUp.hits.length;
    await adminRpc('UpdatePlatform', { primaryId, label, enabled: false });
    const disabledRow = await upstreamById(platform);
    expect(disabledRow).toBeTruthy();
    // proto3 默认 false 在 adminRpc 原始 JSON 里会被省略：停用后字段为 undefined，
    // 与显式 false 等价；行必须存在（toBeTruthy 在前），缺行不能靠 ?? false 假绿。
    expect(disabledRow?.platformEnabled ?? false).toBe(false);
    const disabledAnswer = await clientChat({ model: 'e2e-proto-a', content: 'say ok' });
    expect(disabledAnswer.status).not.toBe(200);
    expect(respUp.hits.length).toBe(respBefore);
    expect(msgUp.hits.length).toBe(msgBefore);

    // 重新启用后恢复：另一条模型照常走 messages base（停用没连带弄坏别行/别模型）。
    await adminRpc('UpdatePlatform', { primaryId, label, enabled: true });
    const restored = await clientChat({ model: 'e2e-proto-b', content: 'say ok' });
    expect(restored.status).toBe(200);
    expect(msgUp.hits.filter((h) => h.path.endsWith('/messages')).map((h) => h.model)).toContain(
      'model-b',
    );
  } finally {
    await dropPublished();
    await clearLeftoverOverrides(platform).catch(() => {});
    await respUp.close();
    await msgUp.close();
    await dropPlatform(platform).catch(() => {});
  }
});

// ── 4) 无 region 字段/显示 ────────────────────────────────────────────────

test('无 region：API 行与 kinds 无 region 键，平台页与编辑弹窗不显示区域字段', async ({
  app,
  screen,
  browser,
}) => {
  // id/label/URL 都不能带 region/区域字样：rowText 的「无区域显示」断言会把
  // 自己的样本名也算成命中（假阳性）。断言对象是服务端键与面板字段，不是样本名。
  const platform = 'e2e-noarea';
  await dropPlatform(platform).catch(() => {});
  try {
    await adminRpc('AddPlatform', {
      id: platform,
      label: 'E2E 无区站',
      kind: 'api',
      bases: { responses: 'https://e2e-noarea.example.com/v1' },
      defaultProtocol: 'responses',
    });
    await addAccount(platform, '无区探针');

    const raw = await platformRowRaw(platform);
    expect(raw).toBeTruthy();
    expect(raw).not.toHaveProperty('region');
    for (const k of await listPlatformKinds()) {
      expect(k).not.toHaveProperty('region');
    }

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 无区站');
    await expect(row).toBeVisible();
    const rowText = String((await row.textContent()) ?? '');
    expect(rowText).not.toMatch(/region|区域|中国区|国际区/);
    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: '改平台 E2E 无区站' });
    await expect(dialog).toBeVisible();
    expect(await dialog.getByLabel(/区域|region/i).count()).toBe(0);
    expect(await dialog.getByText(/region/i).count()).toBe(0);
  } finally {
    await dropPlatform(platform).catch(() => {});
  }
});
