// tests/panel.ts — 面板 e2e 的共用零件（不是测试文件：文件名不带 .e2e）。
//
// 三件事：
//   * 进面板（令牌闸门那一步，每个 attempt 都是一台新浏览器，所以每个测试都要走一遍）；
//   * 读这次运行的数据目录与令牌，用 admin RPC 铺数据（面板上要验的是「点了之后
//     立刻变」，前置数据没必要一条条点出来）；
//   * 数控制台的报错条数。
//
// 地址、数据目录与令牌的定义在 `paths.ts`（config 也要读它）；令牌不打印、不进日志。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expect, credentials } from 'e2e';
import type { Locator, Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { BASE, adminToken, dataDir } from './paths.ts';
import { UPSTREAM_BASE, startPanelUpstream } from './panel-upstream.ts';
const ADMIN_ERROR_HEADER = 'buddy-error';
const PLATFORM_ALREADY_EXISTS = 'PLATFORM_ALREADY_EXISTS';

/** 六个插件注册平台的固定 id / 显示名 / kind，与 plugins/<id> 的 manifest 一致。 */
/** 六个插件注册平台的固定 id / 显示名 / kind 与所属插件 id，与 plugins/<id> 的 manifest 一致。 */
const PLUGIN_PLATFORMS = [
  { id: 'minimax', label: 'MiniMax Code', kind: 'minimax', pluginId: 'minimax' },
  { id: 'qoder', label: 'Qoder（全球区）', kind: 'qoder', pluginId: 'qoder' },
  { id: 'qoder-cn', label: 'Qoder（中国区）', kind: 'qoder-cn', pluginId: 'qoder-cn' },
  { id: 'workbuddy-cn', label: 'WorkBuddy（中国区）', kind: 'workbuddy', pluginId: 'workbuddy' },
  { id: 'workbuddy-global', label: 'WorkBuddy（国际区）', kind: 'workbuddy-ai', pluginId: 'workbuddy' },
  { id: 'zcode', label: 'ZCode', kind: 'zcode', pluginId: 'zcode' },
] as const;
/** 地址与数据目录的定义在 `paths.ts`；这里转出去，用例照旧从 `panel.ts` 拿。 */
export { BASE, dataDir };

const SERVICE = '/agentfacade.admin.v1.AdminService';

/** 发一个 admin RPC，保留状态码与响应头（机器码在头上），留给幂等建行判断。 */
async function adminFetch(
  method: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return await fetch(`${BASE}${SERVICE}/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${adminToken()}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

/** 打一个 admin RPC 方法（Connect 的 JSON 形态，跟面板发的一样）。 */
export async function adminRpc<T = Record<string, unknown>>(
  method: string,
  body: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const res = await adminFetch(method, body, extraHeaders);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} 失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** 补一行插件平台：启动不再播种，用例要用它时按固定目录建。 */
export async function ensurePlatform(id: string): Promise<void> {
  const preset = PLUGIN_PLATFORMS.find((item) => item.id === id);
  if (!preset) throw new Error(`ensurePlatform 只认插件注册平台：${id}`);
  // 新契约：插件 kind 只有所属插件启用时可建（ListPlatformKinds 只给启用插件的
  // platforms[]），先把插件切到 ACTIVE，再建行；建行被拒依然照实抛错。
  await adminRpc('SetPluginState', { pluginId: preset.pluginId, state: 'PLUGIN_STATE_ACTIVE' });
  const res = await adminFetch('AddPlatform', {
    id: preset.id,
    label: preset.label,
    baseUrl: '',
    kind: preset.kind,
  });
  if (res.ok) return;
  if (res.status === 409 && res.headers.get(ADMIN_ERROR_HEADER) === PLATFORM_ALREADY_EXISTS) {
    return;
  }
  const text = await res.text();
  throw new Error(`AddPlatform 失败：HTTP ${res.status} ${text.slice(0, 200)}`);
}

/**
 * 进面板。
 *
 * 没令牌时先看到闸门；填对就进总览。每个测试都从这一步开始 —— 浏览器是新的，
 * localStorage 里什么都没有。
 */
export async function login(screen: Screen): Promise<void> {
  // 闸门上的标题是个 div（不是 heading），所以按文字找。
  await expect(screen.getByText('输入访问令牌')).toBeVisible();
  await screen.getByLabel('访问令牌').fill(credentials.user('admin').password);
  await screen.getByRole('button', { name: '进入面板' }).click();
  await expect(screen.getByRole('heading', { name: '总览' })).toBeVisible();
}

/**
 * 旧测试方言 kind → 新契约协议 key 的迁移表（只在 E2E helper 里转，生产代码
 * 不再认旧 kind）：openai 的线缆方言是 chat/completions，所以进 bases 的键是
 * `chat`；anthropic → `messages`；responses → `responses`。
 */
export const LEGACY_KIND_PROTOCOL: Record<string, string> = {
  openai: 'chat',
  anthropic: 'messages',
  responses: 'responses',
  chat: 'chat',
  messages: 'messages',
  gemini: 'gemini',
};

/** 铺一个开放平台（API 开放平台 kind='api'，协议在 bases 里），返回它的 id。 */
export async function seedOpenPlatform(id: string, label: string): Promise<string> {
  await adminRpc('AddPlatform', {
    id,
    label,
    kind: 'api',
    bases: { chat: 'https://probe.example/v1' },
    defaultProtocol: 'chat',
  });
  return id;
}

/**
 * 铺一个平台，任一类都行，返回它的 id。
 *
 * `kind` 可保留旧测试语义：`openai`/`anthropic`/`responses` 在这里转成新形状
 * `kind:'api'` + `bases:{<协议>: baseUrl}` + `defaultProtocol:<协议>`；`api`
 * 直接按 chat 默认协议建（或用 input.bases/defaultProtocol）；插件 kind
 * （qoder/zcode/workbuddy/minimax 等）直传，服务端按启用插件的 manifest
 * `platforms[]` 条目定行。
 *
 * 登录也按 kind 分派（哪一页、要不要链接）。额度插件不是平台上选的：它按
 * `baseUrl`（api 行即默认协议的 base）对登记表里插件声明的地址自动匹配。
 * 要验「额度那几段凭据」的用例把地址填成某个插件声明的地址（比如七牛的
 * `https://api.qnaigc.com/v1`）—— 凭据栏里那几行由匹配结果说了算；对不上
 * 任何插件的平台就是没有额度接口。
 */
export async function seedPlatform(input: {
  id: string;
  label: string;
  kind: string;
  baseUrl?: string;
  bases?: Record<string, string>;
  defaultProtocol?: string;
}): Promise<string> {
  const baseUrl = input.baseUrl ?? 'https://probe.example/v1';
  const legacyProtocol = LEGACY_KIND_PROTOCOL[input.kind];
  if (input.bases) {
    await adminRpc('AddPlatform', {
      id: input.id,
      label: input.label,
      kind: legacyProtocol || input.kind === 'api' ? 'api' : input.kind,
      baseUrl,
      bases: input.bases,
      defaultProtocol: input.defaultProtocol ?? Object.keys(input.bases)[0],
    });
  } else if (legacyProtocol) {
    await adminRpc('AddPlatform', {
      id: input.id,
      label: input.label,
      kind: 'api',
      bases: { [legacyProtocol]: baseUrl },
      defaultProtocol: input.defaultProtocol ?? legacyProtocol,
    });
  } else if (input.kind === 'api') {
    await adminRpc('AddPlatform', {
      id: input.id,
      label: input.label,
      kind: 'api',
      bases: { chat: baseUrl },
      defaultProtocol: input.defaultProtocol ?? 'chat',
    });
  } else {
    await adminRpc('AddPlatform', {
      id: input.id,
      label: input.label,
      kind: input.kind,
      baseUrl,
    });
  }
  return input.id;
}
/** 七牛插件声明的规范推理地址：把平台地址填成它，额度插件就是七牛那一个。 */
export const QINIU_BASE_URL = 'https://api.qnaigc.com/v1';

/** 账号上那把 key —— 编造的样例，只用来证明它真的被带到了上游。 */
export const ACCOUNT_KEY = 'sk-E2E-ACCOUNT-TESTONLY'; // privacy:allow — 编造的样例

/** 在平台下加一个账号，返回账号 id（凭据落在它上面）。 */
export async function addAccount(
  platform: string,
  alias: string,
): Promise<string> {
  // 启动不再播种预置行：模拟客户端用到它时按目录补建（已建过当成功）。
  // 开放平台的行由用例自己 seedPlatform，不在这里凭空造。
  if (PLUGIN_PLATFORMS.some((item) => item.id === platform)) await ensurePlatform(platform);
  const result = await adminRpc<{ id?: string }>('AddAccount', {
    platform,
    alias,
  });
  const id = String(result.id ?? '');
  if (!id) throw new Error(`给 ${platform} 加账号没拿到账号 id`);
  return id;
}

/** 给开放平台的账号写一把推理用的 key（第一把就是它）。 */
export async function setAccountKey(
  accountId: string,
  key: string,
): Promise<void> {
  await adminRpc('SetProviderKeys', { upstreamId: accountId, keys: [key] });
}

/** 按 id 删掉一个平台（测试自己收尾用，别把数据留给下一个测试）。 */
export async function dropPlatform(id: string): Promise<void> {
  await adminRpc('DeletePlatform', { id });
}

/**
 * 记一下「这一页没有重新加载过」。
 *
 * 挂在 window 上的记号在刷新后就没了：改完立刻生效的断言要证明的是「没刷新也
 * 变了」，光看到新行不够（刷新同样能看到新行）。
 */
export async function markPage(browser: Browser): Promise<void> {
  await browser.evaluate("window.__e2ePageMark = 'kept'");
}

/** 断言还是同一个页面（没被刷新过）。 */
export async function expectSamePage(browser: Browser): Promise<void> {
  const mark = await browser.evaluate<string>('window.__e2ePageMark');
  expect(mark).toBe('kept');
}

/** 面板自己记的报错条数（见 `watchConsole`）。 */
const CONSOLE_KEY = '__e2ePanelConsole';

/**
 * 开始收集控制台的报错。
 *
 * 页面每跳一次就换一个文档，所以攒在 sessionStorage 里（同一个标签页、同一个源
 * 都还在），最后一次性读出来。收三类：`console.error`、`window.onerror`、
 * 未处理的 promise。
 */
export async function watchConsole(browser: Browser): Promise<void> {
  await browser.addInitScript(`
    (() => {
      const KEY = ${JSON.stringify(CONSOLE_KEY)};
      const push = (message) => {
        try {
          const raw = window.sessionStorage.getItem(KEY);
          const list = raw ? JSON.parse(raw) : [];
          list.push(message);
          window.sessionStorage.setItem(KEY, JSON.stringify(list.slice(-50)));
        } catch {
          // about:blank 这种没有 storage：不记就是了。
        }
      };
      const original = console.error;
      console.error = (...args) => {
        push('console.error: ' + args.map((arg) => String(arg)).join(' '));
        original.apply(console, args);
      };
      window.addEventListener('error', (event) => {
        push('window.onerror: ' + (event.message || String(event.error)));
      });
      window.addEventListener('unhandledrejection', (event) => {
        push('unhandledrejection: ' + String(event.reason));
      });
    })();
  `);
}

/** 到目前为止攒下的报错（按出现的先后）。 */
export async function consoleErrors(browser: Browser): Promise<string[]> {
  const raw = await browser.evaluate<string>(
    `window.sessionStorage.getItem(${JSON.stringify(CONSOLE_KEY)}) || '[]'`,
  );
  return JSON.parse(raw) as string[];
}

// ── 进面板的某一页 ─────────────────────────────────────────────────────────

/**
 * 进面板的某一页：过闸门 → 点左侧那一项 → 等页面标题可见。
 *
 * `url` 只在用例要钉住那一页的地址时给：没给就不查地址（不是每一页都值得钉，
 * 多查一条会在路由微调时误红）。
 */
export async function openAdminPage(
  screen: Screen,
  browser: Browser,
  options: { link: string; heading: string; url?: string },
): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: options.link }).click();
  await expect(screen.getByRole('heading', { name: options.heading })).toBeVisible();
  if (options.url) await expect(browser).toHaveURL(options.url);
}

/** 进「平台」页（地址也钉住：这一页是大部分用例的落点）。 */
export async function openPlatforms(screen: Screen, browser: Browser): Promise<void> {
  await openAdminPage(screen, browser, {
    link: '平台',
    heading: '平台',
    url: '/admin/upstreams',
  });
}

/** 进「平台」页并展开某个平台那一行的账号区。 */
export async function openAccountsOf(
  screen: Screen,
  browser: Browser,
  platformId: string,
): Promise<void> {
  await openPlatforms(screen, browser);
  await screen.getByRole('button', { name: `展开 ${platformId} 的账号与凭据` }).click();
  await expect(
    screen.getByRole('button', { name: `收起 ${platformId} 的账号与凭据` }),
  ).toBeVisible();
}

/**
 * 账号那一行。
 *
 * 展开之后有两层 `<tr>` 名字里都带别名：外面那一行包着整张账号子表。账号那一行
 * 自己（子表里的）名字**以别名开头**（第一列就是账号），外层那行以表头开头。
 */
export function accountRow(screen: Screen, alias: string): Locator {
  return screen.getByRole('row', { name: new RegExp(`^${alias}`) });
}

/**
 * 凭据那张表。
 *
 * 三条判据，缺一不可：
 *   · 有「指纹」列 —— 只有凭据表有；按「凭据」认不行，账号表里也有一列叫
 *     「凭据」（那一格是条数）。
 *   · 没有「账号」列 —— 平台那一行把整张凭据表包在**自己**那张表里，光看
 *     「有没有指纹列」外层那张也会命中（`has` 认的是后代）。
 */
export function credentialTable(screen: Screen): Locator {
  return screen
    .getByRole('table')
    .filter({ has: screen.getByRole('columnheader', { name: '指纹' }) })
    .filter({ hasNot: screen.getByRole('columnheader', { name: '账号' }) });
}

/** 凭据表里的数据行（表头那行没有 `cell`，只有 `columnheader`）。 */
export function credentialRows(screen: Screen): Locator {
  return credentialTable(screen)
    .getByRole('row')
    .filter({ has: screen.getByRole('cell') });
}

// ── 服务端回查 ─────────────────────────────────────────────────────────────

/** 服务端那边一个账号的凭据行。 */
export interface CredentialRow {
  accountId?: string;
  kind?: string;
  label?: string;
  fingerprint?: string;
  masked?: string;
  status?: string;
}

/** 服务端现在有这个账号的哪几条凭据（没登录就是空数组）。 */
export async function credentialsOnServer(accountId: string): Promise<CredentialRow[]> {
  const listed = await adminRpc<{ credentials?: CredentialRow[] }>('ListCredentials', {
    accountId,
  });
  return listed.credentials ?? [];
}

/** 服务端那边一个平台（upstream）行。字段按用例要用到的写，其余留宽。 */
export interface UpstreamRow {
  id: string;
  label?: string;
  kind?: string;
  baseUrl?: string;
  headers?: Array<Record<string, unknown>>;
  models?: Array<Record<string, unknown>>;
  modelsFetchedAtMs?: string;
  /** API 开放平台的协议 base（协议 key → URL）。 */
  bases?: Record<string, string>;
  defaultProtocol?: string;
  /** 平台行级开关（与账号 enabled 是两格）。 */
  platformEnabled?: boolean;
  /** 挂在这行上的插件 id（插件平台行 = 注册它的插件）。 */
  pluginIds?: string[];
  pluginRegistered?: boolean;
  /** 插件 manifest 声明禁止手动刷新，或宿主标记不可手动刷新。 */
  manualRefreshDisabled?: boolean;
  primaryId?: string | number;
}

/** 服务端那一份平台清单。 */
export async function listUpstreams(): Promise<UpstreamRow[]> {
  const listed = await adminRpc<{ upstreams?: UpstreamRow[] }>('ListUpstreams');
  return listed.upstreams ?? [];
}

/** 按 id 取服务端那个平台行；没有就是 undefined。 */
export async function upstreamById(id: string): Promise<UpstreamRow | undefined> {
  return (await listUpstreams()).find((item) => item.id === id);
}

/** 这个平台在不在服务端（按 id 认）。 */
export async function platformExists(id: string): Promise<boolean> {
  return (await upstreamById(id)) !== undefined;
}

/** 删平台，不在就当成功（收尾用；失败不该把用例拖红）。 */
export async function dropQuietly(id: string): Promise<void> {
  await dropPlatform(id).catch(() => {});
}

/** 主路由模型的一个目标（顺序按权重从大到小）。 */
export interface PublishedTargetRow {
  groupName?: string;
  upstreamModel?: string;
  weight?: number;
  enabled?: boolean;
  requests?: string;
  /** 主路由目标才有：指向的已发布主路由 id（直连目标为空）。 */
  targetModel?: string;
}

/** 服务端存下来的一个时间段规则（schedule 策略）。 */
export interface ScheduleRuleRow {
  weekdays?: number[];
  start?: string;
  end?: string;
  target?: PublishedTargetRow;
}
/** 服务端存下来的一个主路由模型。 */
export interface PublishedModelRow {
  id: string;
  enabled?: boolean;
  strategy?: string;
  /** 库里存的那份（空 = 继承）；effective 是服务端现算的继承结果，两者不是一回事。 */
  effortOptions?: string[];
  contextWindow?: number;
  effective?: { effortOptions?: string[]; contextWindow?: number };
  targets: PublishedTargetRow[];
  /** schedule 策略的时间段规则（顺序即判断顺序）；非 schedule 为空。 */
  scheduleRules?: ScheduleRuleRow[];
  /** schedule 策略的兜底目标；非 schedule 没有。 */
  scheduleFallback?: PublishedTargetRow;
}
/** 按对外 id 取服务端那个主路由模型；没有就是 undefined。 */
export async function publishedModel(id: string): Promise<PublishedModelRow | undefined> {
  const listed = await adminRpc<{
    models?: Array<{ id: string; strategy?: string; targets?: PublishedTargetRow[] }>;
  }>('ListPublishedModels', {});
  const found = (listed.models ?? []).find((model) => model.id === id);
  if (!found) return undefined;
  return { ...found, targets: found.targets ?? [] };
}

/** 弹窗里那一条模型的人工元数据（服务端存下来的样子）。 */
export interface ModelOverrideRow {
  id: string;
  displayName?: string;
  thinking?: string;
  reasoning?: boolean;
  toolCall?: boolean;
  effortOptions?: { levels?: string[] };
  billingMode?: string;
  billingCurrency?: string;
  billingInputPerMillion?: number;
  billingOutputPerMillion?: number;
  billingCacheReadPerMillion?: number;
  billingCacheRetentionPerMillion?: number;
  billingMultiplier?: number;
  /** 模型强制协议（bases 的 key）；空/没给 = 跟随平台默认协议。 */
  protocol?: string;
}

/** 按平台 + 模型 id 取那一条人工元数据；没有就是 undefined。 */
export async function modelOverride(
  platformId: string,
  modelId: string,
): Promise<ModelOverrideRow | undefined> {
  const listed = await adminRpc<{ overrides?: ModelOverrideRow[] }>('ListModelOverrides', {
    platformId,
  });
  return (listed.overrides ?? []).find((item) => item.id === modelId);
}

/** 值的指纹：与 lib/account/credentials.ts 的 fingerprintOf 同一个算法。 */
export function fingerprintOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12);
}

// ── 轮询 ───────────────────────────────────────────────────────────────────

/**
 * 轮询等到条件成立，超时就抛。
 *
 * 默认十秒、每 100 毫秒看一次：面板上的「过一会儿才变」（后台轮询、缓存过期）
 * 都在这个量级；等不到就是红，不拿一个固定的 sleep 赌。
 */
export async function waitUntil(
  condition: () => Promise<boolean> | boolean,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`条件在 ${timeoutMs}ms 内没有成立`);
}

// ── 插件开关 ───────────────────────────────────────────────────────────────

/** 把插件切到某个状态（失败不抛：收尾用）。 */
export async function setPluginState(
  id: string,
  state: 'PLUGIN_STATE_ACTIVE' | 'PLUGIN_STATE_OFF',
): Promise<void> {
  await adminRpc('SetPluginState', { pluginId: id, state }).catch(() => {});
}

/**
 * 在某个插件启用的状态里跑 fn，跑完（无论成败）切回 OFF。
 *
 * 插件状态是全局的，用例忘了关就会串给下一个；try/finally 只写一遍。
 */
export async function withPluginState(id: string, fn: () => Promise<void>): Promise<void> {
  await setPluginState(id, 'PLUGIN_STATE_ACTIVE');
  try {
    await fn();
  } finally {
    await setPluginState(id, 'PLUGIN_STATE_OFF');
  }
}

// ── 种子脚本 ───────────────────────────────────────────────────────────────

/**
 * 跑一遍 `tests/seed-*.ts`：把这次运行的数据目录指给子进程，写进同一份库。
 *
 * 「平台本来在不在」之类的判断留在用例里 —— 这里只负责把脚本跑起来。
 */
export function runSeed(
  script: 'seed-session' | 'seed-usage' | 'seed-credentials',
  args: string[],
): void {
  execFileSync(process.execPath, ['--experimental-strip-types', `tests/${script}.ts`, ...args], {
    env: { ...process.env, FACADE_DATA_DIR: dataDir() },
    stdio: 'pipe',
  });
}

// ── 网关前门的客户端请求 ───────────────────────────────────────────────────

/**
 * 客户端用 OpenAI 方言打网关前门：发一次 `chat/completions`，把原始答复交回去
 * （状态码与正文由用例自己断：这里不替它决定什么叫成功）。
 */
export async function clientChat(options: {
  model: string;
  content?: string;
  headers?: Record<string, string>;
  stream?: boolean;
}): Promise<Response> {
  return await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...options.headers },
    body: JSON.stringify({
      model: options.model,
      messages: [{ role: 'user', content: options.content ?? 'hi' }],
      ...(options.stream ? { stream: true } : {}),
    }),
  });
}

/**
 * 同一个前门，但从**浏览器上下文里**发（同源请求）。
 *
 * 不能与 `clientChat` 合并：这一路要看的是浏览器那头拿到的状态码与正文（比如
 * 前端自己带上的凭据），不是测试进程的 fetch。
 */
export async function clientChatFromPage(
  browser: Browser,
  options: { model?: string; content?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string }> {
  const requestHeaders = { 'content-type': 'application/json', ...options.headers };
  const body = JSON.stringify({
    model: options.model ?? 'm',
    messages: [{ role: 'user', content: options.content ?? 'hi' }],
  });
  return await browser.evaluate<{ status: number; text: string }>(`(async () => {
    const res = await fetch('${BASE}/v1/chat/completions', {
      method: 'POST',
      headers: ${JSON.stringify(requestHeaders)},
      body: ${JSON.stringify(body)},
    });
    return { status: res.status, text: await res.text() };
  })()`);
}

/** 客户端看到的模型目录（OpenAI 方言的 `/v1/models`）。 */
export async function clientCatalog(): Promise<string[]> {
  const res = await fetch(`${BASE}/v1/models`);
  const payload = (await res.json()) as { data?: Array<{ id?: string }> };
  return (payload.data ?? []).map((model) => String(model.id ?? '')).filter(Boolean);
}

/** 一行拖拽列表的几何（横向取行中点）。 */
type DragRect = {
  x: number;
  top: number;
  height: number;
};

/**
 * 用真实指针序列在页内走半场拖动：`mouse.down` 起于第 `from` 行、分步
 * `mouse.move` 移到第 `to` 行上沿，不落手 —— 拖动过程的状态留在 DOM 里给断言看，
 * 之后由调用方 `mouse.up` 落位（`finishDrag`）。
 *
 * 落点取第 `to` 行的上沿而不是中心：DragSortList 的悬停判定按各行中点切
 * （`hoverFromPointer`），正中那一点会被切到下一行 —— 上沿的悬停位就是第 `to` 行。
 * 移动分多步：组件靠 pointermove 逐次算切行，一步到位收到的 move 不够。指针被
 * setPointerCapture 抓在起拖行上，移出行外也收得到 move / up。行位移只改
 * transform 不改行高，起拖前量一次的行几何整场有效。
 */
export async function dragByPointer(
  browser: Browser,
  options: { listLabel: string; from: number; to: number },
): Promise<void> {
  const rects = await browser.evaluate<DragRect[]>(
    `[...document.querySelectorAll('ul[aria-label="${options.listLabel}"] > li')].map((li) => {
      const r = li.getBoundingClientRect();
      return { x: r.x + r.width / 2, top: r.top, height: r.height };
    })`,
  );
  const startY = rects[options.from].top + rects[options.from].height / 2;
  const targetY = rects[options.to].top + 2;
  await browser.mouse.move(rects[options.from].x, startY);
  await browser.mouse.down();
  const steps = 8;
  for (let step = 1; step <= steps; step++) {
    await browser.mouse.move(
      rects[options.from].x,
      startY + ((targetY - startY) * step) / steps,
    );
  }
  // 等拖动状态的渲染追上指针：后面的断言读的是 DOM 里的拖拽态。
  await browser.evaluate<null>(
    'new Promise((resolve) => setTimeout(() => resolve(null), 50))',
  );
}

/** 收半场拖动：落手，让次序真正提交。 */
export async function finishDrag(browser: Browser): Promise<void> {
  await browser.mouse.up();
}

// ── 目录来自假上游的平台 ───────────────────────────────────────────────────

/** 表格里含某段文字的那一行（平台、账号、模型列表都用它）。 */
export function rowOf(screen: Screen, text: string): Locator {
  return screen.getByRole('row').filter({ hasText: text });
}

/** 一张表「操作」列的实测几何与计算样式（真浏览器里量出来的，不是类名快照）。 */
export interface ActionColumnMeasure {
  found: boolean;
  headTextAlign?: string;
  headFlexCenter?: boolean;
  headCenterOffset?: number;
  headWidth?: number;
  headTextWidth?: number;
  cellTextAlign?: string;
  headPosition?: string;
  headRight?: string;
  cellPosition?: string;
  cellRight?: string;
  groupWidth?: number;
  cellWidth?: number;
  groupCenterOffsetVsCell?: number;
  groupCenterOffsetVsHead?: number;
  flexCenter?: boolean;
  gridCenter?: boolean;
  anyFlexContainer?: boolean;
  buttonCount?: number;
}

/**
 * 量「操作」列：表头文字、操作按钮组在单元格/表头里的水平居中程度，以及按钮容器的排布方式。
 *
 * 居中不能只看元素存在：修复前 MCP 是表头左对齐、按钮靠右，平台/模型是整体靠右，
 * 这里要能把这三种都量红。列宽贴着内容走时（平台 sticky 列 w-max），按钮组几何上
 * 左右都「居中」，所以按钮那半还要看容器计算样式：有 flex 容器就必须 justify-center，
 * 没有 flex 容器才接受 text-align 或大空隙下的几何居中（内联按钮靠 text-align 居中）。
 * 表头那半同理：text-align center，或表头内有 flex 容器 justify-center，都算居中机制，
 * 但几何中心偏移必须在 3px 内——机制对但量不对仍是红。
 */
export async function measureActionColumn(
  browser: Browser,
  rowText: string,
): Promise<ActionColumnMeasure> {
  return JSON.parse(
    await browser.evaluate<string>(`
(() => {
  const rowText = ${JSON.stringify(rowText)};
  const tables = [...document.querySelectorAll('table')];
  for (const table of tables) {
    const heads = [...table.querySelectorAll(':scope > thead > tr > th')];
    const idx = heads.findIndex((el) => (el.textContent || '').trim() === '操作');
    if (idx < 0) continue;
    const rows = [...table.querySelectorAll(':scope > tbody > tr')];
    const row = rows.find((el) => {
      const cells = el.querySelectorAll(':scope > td');
      return cells.length > idx && (el.textContent || '').includes(rowText);
    });
    if (!row) continue;
    const head = heads[idx];
    const cell = row.querySelectorAll(':scope > td')[idx];
    const headRect = head.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(head);
    const textRect = range.getBoundingClientRect();
    const headStyle = getComputedStyle(head);
    const cellStyle = getComputedStyle(cell);
    let headFlexCenter = false;
    for (const el of [head, ...head.querySelectorAll('*')]) {
      const s = getComputedStyle(el);
      if ((s.display === 'flex' || s.display === 'inline-flex') && s.justifyContent === 'center') {
        headFlexCenter = true;
      }
    }
    const buttons = [...cell.querySelectorAll('button')];
    let groupLeft = 0;
    let groupRight = 0;
    if (buttons.length) {
      const rects = buttons.map((b) => b.getBoundingClientRect());
      groupLeft = Math.min(...rects.map((r) => r.left));
      groupRight = Math.max(...rects.map((r) => r.right));
    }
    let flexCenter = false;
    let gridCenter = false;
    let anyFlexContainer = false;
    if (buttons.length) {
      let cur = buttons[0].parentElement;
      while (cur && cur !== cell.parentElement) {
        const s = getComputedStyle(cur);
        if (s.display === 'flex' || s.display === 'inline-flex') {
          anyFlexContainer = true;
          if (s.justifyContent === 'center') flexCenter = true;
        }
        if (s.display === 'grid' && s.justifyItems === 'center') gridCenter = true;
        if (cur === cell) break;
        cur = cur.parentElement;
      }
    }
    const center = (r) => r.left + r.width / 2;
    return JSON.stringify({
      found: true,
      headTextAlign: headStyle.textAlign,
      headFlexCenter,
      headCenterOffset: Math.abs(center(textRect) - center(headRect)),
      headWidth: headRect.width,
      headTextWidth: textRect.width,
      cellTextAlign: cellStyle.textAlign,
      headPosition: headStyle.position,
      headRight: headStyle.right,
      cellPosition: cellStyle.position,
      cellRight: cellStyle.right,
      groupWidth: buttons.length ? groupRight - groupLeft : 0,
      cellWidth: cellRect.width,
      groupCenterOffsetVsCell: buttons.length
        ? Math.abs((groupLeft + groupRight) / 2 - center(cellRect))
        : -1,
      groupCenterOffsetVsHead: buttons.length
        ? Math.abs((groupLeft + groupRight) / 2 - center(headRect))
        : -1,
      flexCenter,
      gridCenter,
      anyFlexContainer,
      buttonCount: buttons.length,
    });
  }
  return JSON.stringify({ found: false });
})()
`)) as ActionColumnMeasure;
}

/**
 * 断言「操作」列表头与操作按钮都在列内居中。`expectSticky` 时另钉表头与单元格
 * 仍是 sticky right-0（平台表横向滚动时操作列不跑走）。失败消息带上实测值，
 * 红在哪半（表头/按钮/样式）一眼可见。
 */
export async function expectActionColumnCentered(
  browser: Browser,
  options: { rowText: string; expectSticky?: boolean },
): Promise<ActionColumnMeasure> {
  const measure = await measureActionColumn(browser, options.rowText);
  const shown = JSON.stringify(measure);
  expect(measure.found, `应找到含「${options.rowText}」行与「操作」表头的表：${shown}`).toBe(true);
  expect((measure.buttonCount ?? 0) > 0, `操作列应有可量几何的操作按钮：${shown}`).toBe(true);
  const TOL = 3;
  // 表头半边：对齐机制必须是居中（text-align 或表头内 flex 居中），且文字几何居中。
  const headMechanism =
    measure.headTextAlign === 'center' || measure.headFlexCenter === true;
  expect(
    headMechanism && (measure.headCenterOffset ?? Infinity) <= TOL,
    `「操作」表头应居中（textAlign=${measure.headTextAlign}、表头内flex居中=${measure.headFlexCenter}、文字中心偏移=${measure.headCenterOffset}px、表头宽=${measure.headWidth}、文字宽=${measure.headTextWidth}）`,
  ).toBe(true);
  // 按钮半边：按钮组几何居中于单元格；容器若为 flex/grid 则必须真居中排布，
  // 不许拿「列宽刚好贴着按钮」冒充居中。无 flex 容器时接受 text-align 居中，
  // 或列内有足够空隙且几何居中（内联按钮等其他居中机制）。
  const slack = (measure.cellWidth ?? 0) - (measure.groupWidth ?? 0);
  const containerCentered =
    measure.flexCenter === true ||
    measure.gridCenter === true ||
    (measure.anyFlexContainer !== true &&
      (measure.cellTextAlign === 'center' || slack > 24));
  expect(
    containerCentered &&
      (measure.groupCenterOffsetVsCell ?? Infinity) <= TOL &&
      (measure.groupCenterOffsetVsHead ?? Infinity) <= TOL,
    `操作按钮容器应居中（flex居中=${measure.flexCenter}、grid居中=${measure.gridCenter}、有flex容器=${measure.anyFlexContainer}、单元格textAlign=${measure.cellTextAlign}、按钮组中心偏移(对单元格)=${measure.groupCenterOffsetVsCell}px、(对表头)=${measure.groupCenterOffsetVsHead}px、列宽=${measure.cellWidth}、按钮组宽=${measure.groupWidth}）`,
  ).toBe(true);
  if (options.expectSticky) {
    expect(
      measure.headPosition === 'sticky' &&
        measure.cellPosition === 'sticky' &&
        measure.headRight === '0px' &&
        measure.cellRight === '0px',
      `操作列居中后仍应 sticky right-0（表头 position=${measure.headPosition} right=${measure.headRight}，单元格 position=${measure.cellPosition} right=${measure.cellRight}）`,
    ).toBe(true);
  }
  return measure;
}

/**
 * 清掉这个平台名下残留的人工条目。
 *
 * 删平台不动这张表：同 id 的平台重建时，上一轮写下的条目会跟着回来（弹窗里那条
 * 模型带着「已改」，单价也还是上一次的）。不清，用例之间就互相串场。
 */
export async function clearLeftoverOverrides(platformId: string): Promise<void> {
  const listed = await adminRpc<{ overrides?: Array<{ id?: string }> }>('ListModelOverrides', {
    platformId,
  });
  for (const item of listed.overrides ?? []) {
    await adminRpc('DeleteModelOverride', { platformId, modelId: item.id }).catch(() => {});
  }
}

/**
 * 铺一个「目录来自假上游」的平台，并把它打开到「平台」页。
 *
 * 地址填成 `${UPSTREAM_BASE}<catalogPath>`，账号上写一把 key；给了 `modelCount`
 * 就点一次「刷新模型目录」并等行上出现那个条数（不给就不点 —— 有些用例要先看
 * 点之前的样子）。返回平台那一行（这时还在「平台」页上）。
 *
 * `clearLeftoverOverrides` 只给计费覆盖那几条用例：默认不清，别把别的用例的
 * 前置状态顺手改了。
 */
export async function openCataloguedPlatform(
  app: { open(): Promise<void> },
  screen: Screen,
  browser: Browser,
  input: {
    id: string;
    label: string;
    /** 目录路由前缀：`/v1`、`/efforts/v1`、`/billing/v1`。 */
    catalogPath: string;
    accountAlias: string;
    key: string;
    modelCount?: number | string;
    clearLeftoverOverrides?: boolean;
  },
): Promise<Locator> {
  const upstream = await startPanelUpstream();
  upstream.reset();
  await seedPlatform({
    id: input.id,
    label: input.label,
    kind: 'openai',
    baseUrl: `${UPSTREAM_BASE}${input.catalogPath}`,
  });
  if (input.clearLeftoverOverrides) await clearLeftoverOverrides(input.id);
  const account = await addAccount(input.id, input.accountAlias);
  await setAccountKey(account, input.key);

  await app.open();
  await openPlatforms(screen, browser);
  const row = rowOf(screen, input.label);
  await expect(row).toBeVisible();
  if (input.modelCount !== undefined) {
    await row.getByRole('button', { name: '刷新模型目录' }).click();
    await expect(row).toContainText(`${input.modelCount} 个模型`);
  }
  return row;
}
