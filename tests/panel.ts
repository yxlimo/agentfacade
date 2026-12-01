// tests/panel.ts — 面板 e2e 的共用零件（不是测试文件：文件名不带 .e2e）。
//
// 三件事：
//   * 进面板（令牌闸门那一步，每个 attempt 都是一台新浏览器，所以每个测试都要走一遍）；
//   * 读这次运行的数据目录与令牌，用 admin RPC 铺数据（面板上要验的是「点了之后
//     立刻变」，前置数据没必要一条条点出来）；
//   * 数控制台的报错条数。
//
// 令牌只在这个文件里读，不打印、不进日志。

import { readFileSync } from 'node:fs';
import { expect, credentials } from 'e2e';
import type { Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { ADMIN_ERROR_HEADER, PLATFORM_ALREADY_EXISTS } from '../lib/admin/error-codes.ts';
import { isSimulatedClientId, SIMULATED_CLIENTS } from '../lib/upstream/platform-catalog.ts';

/** 被测实例的地址（`e2e.config.ts` 里给网关定的端口）。 */
export const BASE = 'http://127.0.0.1:6799';

/** app 命令把这次运行的数据目录写在这儿（见 `test/panel-e2e-app.sh`）。 */
const DATA_DIR_MARKER = new URL('../.e2e/tmp/panel-data-dir', import.meta.url);

/** 这次运行的数据目录。 */
export function dataDir(): string {
  return readFileSync(DATA_DIR_MARKER, 'utf8').trim();
}

/** 面板的访问令牌。 */
function adminToken(): string {
  return readFileSync(`${dataDir()}/admin-token`, 'utf8').trim();
}

const SERVICE = '/agentfacade.admin.v1.AdminService';

/** 发一个 admin RPC，保留状态码与响应头（机器码在头上），留给幂等建行判断。 */
async function adminFetch(method: string, body: Record<string, unknown>): Promise<Response> {
  return await fetch(`${BASE}${SERVICE}/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${adminToken()}`,
    },
    body: JSON.stringify(body),
  });
}

/** 打一个 admin RPC 方法（Connect 的 JSON 形态，跟面板发的一样）。 */
export async function adminRpc<T = Record<string, unknown>>(
  method: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const res = await adminFetch(method, body);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} 失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * 补一行预置模拟客户端的平台：启动播种没了，用例要用它就得自己建。
 *
 * 身份只从产品那份目录取（id / 名字 / kind），不在这里抄第二份。同一个网关实例
 * 在整轮 e2e 里共用，所以「已经建过」当成功；重名的机器码在响应头上，不是正文。
 */
export async function ensurePlatform(id: string): Promise<void> {
  if (!isSimulatedClientId(id)) {
    throw new Error(`ensurePlatform 只认预置模拟客户端：${id}`);
  }
  const preset = SIMULATED_CLIENTS.find((client) => client.id === id && !client.hidden);
  if (!preset) throw new Error(`预置目录里没有可见的 ${id}`);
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

/** 铺一个开放平台（方言类），返回它的 id。名字留着给测试当锚点。 */
export async function seedOpenPlatform(id: string, label: string): Promise<string> {
  await adminRpc('AddPlatform', {
    id,
    label,
    baseUrl: 'https://probe.example/v1',
    kind: 'openai',
  });
  return id;
}

/**
 * 铺一个平台，任一类都行，返回它的 id。
 *
 * `kind` 决定的是两件事：路由按它分派，登录也按它分派（哪一页、要不要链接）。
 * 额度插件不是平台上选的：它按 `baseUrl` 对登记表里插件声明的地址自动匹配
 * （`lib/core/quota-plugin-registry.ts`）。要验「额度那几段凭据」的用例把地址填成
 * 某个插件声明的地址（比如七牛的 `https://api.qnaigc.com/v1`）—— 凭据栏里那
 * 几行由匹配结果说了算；对不上任何插件的平台就是没有额度接口。
 */
export async function seedPlatform(input: {
  id: string;
  label: string;
  kind: string;
  baseUrl?: string;
}): Promise<string> {
  await adminRpc('AddPlatform', {
    id: input.id,
    label: input.label,
    kind: input.kind,
    baseUrl: input.baseUrl ?? 'https://probe.example/v1',
  });
  return input.id;
}

/** 七牛插件声明的规范推理地址：把平台地址填成它，额度插件就是七牛那一个。 */
export const QINIU_BASE_URL = 'https://api.qnaigc.com/v1';

/** 在平台下加一个账号，返回账号 id（凭据落在它上面）。 */
export async function addAccount(
  platform: string,
  alias: string,
): Promise<string> {
  // 启动不再播种预置行：模拟客户端用到它时按目录补建（已建过当成功）。
  // 开放平台的行由用例自己 seedPlatform，不在这里凭空造。
  if (isSimulatedClientId(platform)) await ensurePlatform(platform);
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
