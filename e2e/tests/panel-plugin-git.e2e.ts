// tests/panel-plugin-git.e2e.ts — 插件 Git 下载/更新、MCP 插件文件工具与
// account_test_inference 的黑盒端到端验收（真浏览器 + 本地网关）。
//
// 契约（任务 05 + 已合并的 02/03/04 实现）：
//   * 插件列表页顶部有 GitHub 下载地址输入框（aria-label「GitHub 插件下载地址」）
//     与「下载」按钮；填 `https://github.com/<owner>/<repo>/tree/<ref>/packages/<id>`
//     点下载，新插件以 off 出现在列表，行上 `<label> 的开关` 可以启用它。
//   * 下载/更新的远程地址由网关进程的 `FACADE_GIT_BASE_URL` 决定（file:// 本地裸
//     仓库）：测试在该基址下现造裸仓库，不访问外网。
//   * `/mcp/agentfacade`（网关 key）tools/call `plugin_update {plugin_id}` 拉新版
//     并（启用时）重载；返回 plugin_id/source/revision/previous_revision/changed/
//     reloaded。manifest.id 与已登记插件 id 不一致、或插件不是 Git 来源时以工具
//     错误拒绝，旧 checkout 与插件行原样不动。
//   * 同一 MCP 面注册 create_plugin/plugin_fs_write/plugin_fs_list/plugin_fs_read/
//     plugin_fs_edit/plugin_fs_grep/plugin_reload/plugin_update 与
//     account_test_inference；旧名 plugin_write_file/plugin_read_file 与
//     plugin_fs_upload 不注册；plugin_fs_* 的路径越界被拒绝且不泄漏界外内容。
//     `create_plugin` 必填 manifest（`id` 须等于 `plugin_id`、`api` 为 `^1`），
//     成功时写入 `manifest.json`。
//   * account_test_inference {platform_id, account_id, model} 对测试平台/账号走
//     假上游返回结构化结果（ok/reply/model/token 用量/credentialId），探针请求带
//     的是该账号的推理凭据；平台不属于该账号时 ok=false 且不发探针。
//
// 凭据全是编造的合成样例（sk-TESTONLY…，标 privacy:allow）。假上游都是测试进程
// 内 HTTP server。共享一份库，用例串行跑；下载的插件无卸载 RPC，收尾只切回 off。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  dataDir,
  dropPlatform,
  login,
  seedPlatform,
  setAccountKey,
  waitUntil,
} from './panel.ts';
import {
  callTool,
  gatewayRequest,
  listTools,
  openLegacyMcpSession,
  pluginRowById,
  resultText,
  type ToolCallResult,
} from './panel-web-tools.ts';
import {
  bearer,
  ensureGatewayKey,
  restoreRequireApiKey,
  setRequireApiKey,
  snapshotRequireApiKey,
} from './panel-public-endpoints.ts';
import { startEphemeralUpstream } from './panel-upstream.ts';
import {
  CHAT_PATH,
  adminAuthorization,
  dropChatModelQuietly,
  frameJson,
  parseSseFrames,
  seedChatModel,
  startFakeChatModel,
} from './panel-chat.ts';

const SELF_MCP_SERVER = 'agentfacade';
const GIT_OWNER = 'testowner';
const GIT_REPO = 'testrepo';
const GIT_PLUGIN_ID = 'e2e-git-probe';
const GIT_PLUGIN_LABEL_V1 = 'E2E Git 插件 V1';
const GIT_PLUGIN_LABEL_V2 = 'E2E Git 插件 V2';
const FS_PROBE_PLUGIN_ID = 'e2e-git-fs-probe';
const FS_PROBE_MANIFEST_LABEL = 'e2e-git-fs-probe-manifest-label';
const FS_OUTSIDE_MARKER = 'E2E-FS-OUTSIDE-SECRET-MARKER';
const INFER_PLATFORM_ID = 'e2e-infer-platform';
const CHAT_MODEL_ID = 'e2e-infer-chat-model';
const CHAT_PLATFORM_ID = 'e2e-infer-chat-platform';
const INFER_KEY = 'sk-TESTONLY-INFER-ACCOUNT-KEY'; // privacy:allow — 编造的样例
const INFER_MODEL = 'e2e-infer-model';
const INFER_REPLY = 'pong-inference-e2e';

// 插件落盘探针都写在数据目录的扫描根副本（plugin-root/）里：网关的
// FACADE_PLUGINS_DIR 指向它，create_plugin 在这儿建目录，不碰仓库 plugins/。
// 惰性求值：marker 在收集期还不存在，dataDir() 只能在用例执行时读。
function fsProbeDir(): string {
  return join(dataDir(), 'plugin-root', FS_PROBE_PLUGIN_ID);
}
function fsOutsideFile(): string {
  return join(dataDir(), 'plugin-root', 'e2e-git-fs-outside.txt');
}
function fsEscapeFile(): string {
  return join(dataDir(), 'plugin-root', 'e2e-git-fs-escape.ts');
}

// ── 本地假 GitHub（裸仓库） ─────────────────────────────────────────────────────

/**
 * 网关进程的 `FACADE_GIT_BASE_URL`（file:// 基址）。测试与网关同机、共用这条基址：
 * 裸仓库由测试现造，网关 clone 时读的正是它。
 *
 * 优先用环境里的非空 file:// 基址；为空时回退到 `file://${dataDir()}/git-repos/`，
 * 与 panel-e2e-app.sh 未透传时的默认一致。非 file:// 的非空基址不兜底——
 * 测试要在那儿现造裸仓库，指向别处会把用例带歪，红着说明白。
 */
function gitBaseUrl(): string {
  const base = (process.env.FACADE_GIT_BASE_URL ?? '').trim();
  if (base === '') {
    return `file://${dataDir()}/git-repos/`;
  }
  if (!/^file:\/\//.test(base)) {
    throw new Error(
      `FACADE_GIT_BASE_URL 不是 file:// 基址：${base}。` +
        '本测试要在该基址下现造裸仓库，只支持本地 file:// 基址（或留空走数据目录默认）。',
    );
  }
  return base.endsWith('/') ? base : `${base}/`;
}

function reposRoot(): string {
  return fileURLToPath(new URL(gitBaseUrl()));
}

/** 测试用的 git 子进程环境：剥掉继承的 GIT_*（会把 clone 指到调用方仓库），身份全合成。 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.GIT_AUTHOR_NAME = 'E2E Test';
  env.GIT_AUTHOR_EMAIL = 'e2e@example.com'; // privacy:allow — 合成身份
  env.GIT_COMMITTER_NAME = 'E2E Test';
  env.GIT_COMMITTER_EMAIL = 'e2e@example.com'; // privacy:allow — 合成身份
  return env;
}

function runGit(dir: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', dir, ...args], { env: gitEnv(), encoding: 'utf8' }).trim();
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(`git ${args.join(' ')} 失败：${(e.stderr ?? e.stdout ?? e.message ?? '').slice(0, 400)}`);
  }
}

/** 一份插件源码（与网关单测的离线 fixture 同形状：manifest + handle + credential）。 */
function pluginJs(id: string, label: string): string {
  return (
    'export const manifest = {\n' +
    `  id: "${id}",\n` +
    '  api: "^1",\n' +
    '  version: "1.0.0",\n' +
    '  kind: "",\n' +
    `  label: "${label}",\n` +
    '  login: "api_key",\n' +
    '  inferWith: "api_key",\n' +
    '};\n' +
    `export async function handle(ctx, call) { return new Response(JSON.stringify({ text: "${label}" }), { status: 200 }); }\n` +
    'export async function credential() { return null; }\n'
  );
}

interface FakeGitRepo {
  work: string;
  bare: string;
  writePlugin(id: string, label: string): void;
  commitAll(message: string): string;
  publish(): void;
  push(): void;
  cleanup(): void;
}

function pluginSubpath(): string {
  return `packages/${GIT_PLUGIN_ID}`;
}

/** 造一台假 GitHub：工作仓库写插件、提交，裸仓库 publish 之后供网关 clone。 */
function newFakeGitRepo(): FakeGitRepo {
  const base = mkdtempSync(join(tmpdir(), 'panel-e2e-git-'));
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  runGit(work, ['init', '-b', 'main']);
  const bare = join(reposRoot(), GIT_OWNER, `${GIT_REPO}.git`);
  const writePlugin = (id: string, label: string): void => {
    const dir = join(work, 'packages', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), pluginJs(id, label));
  };
  return {
    work,
    bare,
    writePlugin,
    commitAll: (message: string): string => {
      runGit(work, ['add', '-A']);
      runGit(work, ['commit', '-m', message]);
      return runGit(work, ['rev-parse', 'HEAD']);
    },
    publish: (): void => {
      mkdirSync(dirname(bare), { recursive: true });
      rmSync(bare, { recursive: true, force: true });
      execFileSync('git', ['clone', '--bare', work, bare], { env: gitEnv(), encoding: 'utf8' });
    },
    push: (): void => {
      runGit(work, ['push', bare, 'HEAD:refs/heads/main']);
    },
    cleanup: (): void => {
      rmSync(base, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    },
  };
}

// ── 自 MCP（/mcp/agentfacade） ──────────────────────────────────────────────────

type SelfMcpSession = Awaited<ReturnType<typeof openLegacyMcpSession>>['session'];

/** 在网关 key 门禁下开一台自 MCP 会话；收尾由调用方 restoreRequireApiKey。 */
async function openSelfMcp(): Promise<SelfMcpSession> {
  const gatewayKey = await ensureGatewayKey();
  await setRequireApiKey(true);
  const init = await openLegacyMcpSession(SELF_MCP_SERVER, bearer(gatewayKey));
  expect(init.reply.status).toBe(200);
  return init.session;
}

function toolJson(result: ToolCallResult): Record<string, unknown> {
  const text = resultText(result);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`工具结果不是 JSON：${text.slice(0, 300)}`);
  }
}

/** 插件行的 state 归一（服务端可能回短词或 PLUGIN_STATE_* 全名，两种都认）。 */
function isActiveState(state: string | undefined): boolean {
  return String(state ?? '').toLowerCase().includes('active');
}
function isOffState(state: string | undefined): boolean {
  const s = String(state ?? '').toLowerCase();
  return s === 'off' || s.endsWith('_off');
}

// ── 1. 面板下载 → 启用 → plugin_update 拉新版（manifest 不匹配先被拒） ─────────

test('插件 Git 下载/更新：面板下载 packages 子目录插件并启用，plugin_update 拉新版重载，manifest.id 不匹配被拒且旧版原样', async ({
  app,
  screen,
}) => {
  const beforeGate = await snapshotRequireApiKey();
  const repo = newFakeGitRepo();
  const checkoutIndex = join(
    dataDir(),
    'plugins',
    'github',
    GIT_OWNER,
    GIT_REPO,
    'packages',
    GIT_PLUGIN_ID,
    'index.js',
  );
  let shaV1 = '';
  try {
    repo.writePlugin(GIT_PLUGIN_ID, GIT_PLUGIN_LABEL_V1);
    shaV1 = repo.commitAll('v1');
    repo.publish();

    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '插件列表' }).click();
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();

    const url = `https://github.com/${GIT_OWNER}/${GIT_REPO}/tree/main/${pluginSubpath()}`;
    await screen.getByLabel('GitHub 插件下载地址').fill(url);
    await screen.getByRole('button', { name: '下载' }).click();

    // 下载成功：服务端行出现，来源是规范形、状态 off；面板行紧跟着出现同一插件。
    await waitUntil(async () => {
      const row = await pluginRowById(GIT_PLUGIN_ID);
      return row !== undefined && isOffState(row.state);
    });
    const downloaded = await pluginRowById(GIT_PLUGIN_ID);
    expect(downloaded?.source, '下载行来源应是规范形 git 来源').toBe(
      `github/${GIT_OWNER}/${GIT_REPO}/${pluginSubpath()}@main`,
    );
    expect(downloaded?.label).toBe(GIT_PLUGIN_LABEL_V1);
    await expect(
      screen.getByRole('listitem', { name: `插件 ${GIT_PLUGIN_LABEL_V1}`, exact: true }),
    ).toBeVisible();
    // 新插件默认 off：开关明确没启用（不是「下载完已经能接请求」）。
    const toggle = screen.getByRole('switch', { name: `${GIT_PLUGIN_LABEL_V1} 的开关` });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    // 启用后可用：开关切到 active，服务端行同变。
    await toggle.click();
    await waitUntil(async () => isActiveState((await pluginRowById(GIT_PLUGIN_ID))?.state));
    await expect(toggle).toHaveAttribute('aria-checked', 'true');

    const session = await openSelfMcp();
    try {
      // 无新提交时 update：revision 不变、changed=false、不重载。
      const noop = toolJson(await callTool(session, 'plugin_update', { plugin_id: GIT_PLUGIN_ID }));
      expect(noop.plugin_id).toBe(GIT_PLUGIN_ID);
      expect(noop.source).toBe(`github/${GIT_OWNER}/${GIT_REPO}/${pluginSubpath()}@main`);
      expect(noop.revision).toBe(shaV1);
      expect(noop.previous_revision).toBe(shaV1);
      expect(noop.changed).toBe(false);
      expect(noop.reloaded).toBe(false);

      // 新版本 manifest.id 改错：update 被拒，旧 checkout 与插件行（label）原样不动。
      // 把插件自己那份 index.js 的 manifest.id 改错（不是另建一个同级包——那不会被 update 的子路径检查看到）。
      writeFileSync(join(repo.work, 'packages', GIT_PLUGIN_ID, 'index.js'), pluginJs('e2e-git-wrong-id', GIT_PLUGIN_LABEL_V2));
      const shaBad = repo.commitAll('bad manifest id');
      repo.push();
      const rejected = await callTool(session, 'plugin_update', { plugin_id: GIT_PLUGIN_ID });
      expect(rejected.isError, 'manifest.id 不匹配必须以工具错误拒绝').toBe(true);
      const rejectedText = resultText(rejected);
      expect(rejectedText).toContain('manifest id');
      expect(rejectedText).toContain('does not match');
      expect((await pluginRowById(GIT_PLUGIN_ID))?.label, '被拒后插件行仍是旧版').toBe(GIT_PLUGIN_LABEL_V1);
      expect(readFileSync(checkoutIndex, 'utf8'), '被拒后 checkout 仍是旧版代码').toContain(GIT_PLUGIN_LABEL_V1);
      expect(readFileSync(checkoutIndex, 'utf8')).not.toContain('e2e-git-wrong-id');

      // 把 manifest.id 改回、label 升到 V2 再推：update 拉新版并重载启用中的插件。
      // 把 manifest.id 改回（写回正确的 id）、label 升到 V2 再推：update 拉新版并重载启用中的插件。
      repo.writePlugin(GIT_PLUGIN_ID, GIT_PLUGIN_LABEL_V2);
      const shaV2 = repo.commitAll('v2');
      expect(shaBad).not.toBe(shaV2);
      repo.push();
      const updated = toolJson(await callTool(session, 'plugin_update', { plugin_id: GIT_PLUGIN_ID }));
      expect(updated.changed).toBe(true);
      expect(updated.reloaded).toBe(true);
      expect(updated.previous_revision, '被拒的坏版本从未进 checkout，前一修订仍是 V1').toBe(shaV1);
      expect(updated.revision).toBe(shaV2);

      // 新版本生效：服务端行的 label 与 checkout 代码都是 V2，reload 也拿到新快照。
      await waitUntil(async () => (await pluginRowById(GIT_PLUGIN_ID))?.label === GIT_PLUGIN_LABEL_V2);
      expect(readFileSync(checkoutIndex, 'utf8')).toContain(GIT_PLUGIN_LABEL_V2);
      const reloaded = toolJson(await callTool(session, 'plugin_reload', { plugin_id: GIT_PLUGIN_ID }));
      expect(JSON.stringify(reloaded), 'reload 快照应是新版本').toContain(GIT_PLUGIN_LABEL_V2);
    } finally {
      await restoreRequireApiKey(beforeGate);
    }
  } finally {
    await adminRpc('SetPluginState', { pluginId: GIT_PLUGIN_ID, state: 'PLUGIN_STATE_OFF' }).catch(() => {});
    repo.cleanup();
  }
});

// ── 2. 非 Git 插件 plugin_update 被拒 ──────────────────────────────────────────

test('plugin_update 对非 Git 插件拒绝：dir 来源插件更新失败且插件行不变', async () => {
  const beforeGate = await snapshotRequireApiKey();
  try {
    const before = await pluginRowById('qiniu');
    expect(before, '前置：qiniu 插件行应已登记（本地 dir 插件）').toBeDefined();
    expect(String(before?.source ?? ''), '前置：qiniu 不是 git 来源').not.toMatch(/^github\//);

    const session = await openSelfMcp();
    const result = await callTool(session, 'plugin_update', { plugin_id: 'qiniu' });
    expect(result.isError, '非 Git 插件的 plugin_update 必须是工具错误').toBe(true);
    expect(resultText(result)).toContain('not a git plugin');

    const after = await pluginRowById('qiniu');
    expect(after?.label).toBe(before?.label);
    expect(after?.source).toBe(before?.source);
  } finally {
    await restoreRequireApiKey(beforeGate);
  }
});

// ── 3. MCP 工具面：新工具齐、旧名消失、plugin_id 为必填 ───────────────────────

test('自 MCP 工具面：plugin_fs_*/create_plugin/plugin_update/account_test_inference 在册，旧名与 plugin_fs_upload 不在册，plugin_id 必填', async () => {
  const beforeGate = await snapshotRequireApiKey();
  try {
    const session = await openSelfMcp();
    const tools = await listTools(session);
    const byName = new Map(tools.map((tool) => [String(tool.name ?? ''), tool]));
    for (const name of [
      'create_plugin',
      'plugin_fs_write',
      'plugin_fs_list',
      'plugin_fs_read',
      'plugin_fs_edit',
      'plugin_fs_grep',
      'plugin_reload',
      'plugin_update',
      'account_test_inference',
    ]) {
      expect(byName.has(name), `tools/list 应含 ${name}`).toBe(true);
    }
    for (const gone of ['plugin_write_file', 'plugin_read_file', 'plugin_fs_upload']) {
      expect(byName.has(gone), `tools/list 不该再有 ${gone}`).toBe(false);
    }
    // plugin_fs_* 与 plugin_reload 的 schema 都以 plugin_id 选根（必填），不再是旧 id/pluginId。
    for (const name of ['plugin_fs_write', 'plugin_fs_list', 'plugin_fs_read', 'plugin_fs_edit', 'plugin_fs_grep', 'plugin_reload', 'create_plugin', 'plugin_update']) {
      const schema = byName.get(name)?.inputSchema as
        | { properties?: Record<string, unknown>; required?: string[] }
        | undefined;
      expect(schema?.properties?.plugin_id, `${name} schema 应有 plugin_id`).toBeDefined();
      expect(schema?.required ?? [], `${name} schema 应要求 plugin_id`).toContain('plugin_id');
    }
    const grepSchema = JSON.stringify(byName.get('plugin_fs_grep')?.inputSchema ?? {});
    expect(grepSchema, 'plugin_fs_grep schema 应有 literal 开关').toContain('literal');
    // create_plugin 的 schema 还必须要求 manifest 必填（不只是 plugin_id）。
    const createSchema = byName.get('create_plugin')?.inputSchema as
      | { properties?: Record<string, unknown>; required?: string[] }
      | undefined;
    expect(createSchema?.properties?.manifest, 'create_plugin schema 应有 manifest 属性').toBeDefined();
    expect(createSchema?.required ?? [], 'create_plugin schema 应要求 manifest 必填').toContain('manifest');
  } finally {
    await restoreRequireApiKey(beforeGate);
  }
});

// ── 4. plugin_fs_* 路径越界拒绝 ────────────────────────────────────────────────

test('plugin_fs_* 路径越界：界外读与越界写都被拒，界外文件不泄漏、不被新建', async () => {
  const beforeGate = await snapshotRequireApiKey();
  rmSync(fsProbeDir(), { recursive: true, force: true });
  writeFileSync(fsOutsideFile(), `${FS_OUTSIDE_MARKER}\n`);
  try {
    const session = await openSelfMcp();
    const created = toolJson(await callTool(session, 'create_plugin', { plugin_id: FS_PROBE_PLUGIN_ID, manifest: { id: FS_PROBE_PLUGIN_ID, api: '^1', label: FS_PROBE_MANIFEST_LABEL } }));
    expect(created.created).toBe(true);
    expect(created.plugin_id).toBe(FS_PROBE_PLUGIN_ID);
    // create_plugin 必填 manifest：成功时应写入 manifest.json（id 等于 plugin_id、api 为 ^1），
    // 调用方给的其余字段原样保留，且 plugin_fs_read 能把它读回来。
    const manifestPath = join(fsProbeDir(), 'manifest.json');
    expect(existsSync(manifestPath), 'create_plugin 成功后应写入 manifest.json').toBe(true);
    const manifestOnDisk = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: unknown; api?: unknown; label?: unknown };
    expect(manifestOnDisk.id, 'manifest.json 的 id 应等于 plugin_id').toBe(FS_PROBE_PLUGIN_ID);
    expect(manifestOnDisk.api, 'manifest.json 的 api 应为 ^1').toBe('^1');
    expect(manifestOnDisk.label, 'manifest.json 应保留调用方给的 label 字段').toBe(FS_PROBE_MANIFEST_LABEL);
    const manifestRead = await callTool(session, 'plugin_fs_read', { plugin_id: FS_PROBE_PLUGIN_ID, path: 'manifest.json' });
    expect(manifestRead.isError, 'plugin_fs_read 读 manifest.json 不应是工具错误').not.toBe(true);
    expect(resultText(manifestRead), 'plugin_fs_read 应读回 manifest.json 的内容').toContain(FS_PROBE_MANIFEST_LABEL);
    expect(resultText(manifestRead), 'plugin_fs_read 读回的 manifest 应带本插件 id').toContain(FS_PROBE_PLUGIN_ID);

    // 界内写读闭环先成立（拒绝断言才有对照：不是工具整体坏掉）。
    const written = await callTool(session, 'plugin_fs_write', {
      plugin_id: FS_PROBE_PLUGIN_ID,
      path: 'probe.ts',
      content: 'export const e2eFsProbe = "fs-probe-marker";\n',
    });
    expect(written.isError).not.toBe(true);
    const readBack = await callTool(session, 'plugin_fs_read', {
      plugin_id: FS_PROBE_PLUGIN_ID,
      path: 'probe.ts',
    });
    expect(resultText(readBack)).toContain('fs-probe-marker');

    // 越界读：相对路径逃出插件根目录——拒绝，且界外标记不出现在结果里。
    const escapeRead = await callTool(session, 'plugin_fs_read', {
      plugin_id: FS_PROBE_PLUGIN_ID,
      path: '../e2e-git-fs-outside.txt',
    });
    expect(escapeRead.isError, '越界读必须是工具错误').toBe(true);
    expect(resultText(escapeRead), '越界读结果不许泄漏界外内容').not.toContain(FS_OUTSIDE_MARKER);

    // 越界写：同样拒绝，界外目标文件不许被新建。
    const escapeWrite = await callTool(session, 'plugin_fs_write', {
      plugin_id: FS_PROBE_PLUGIN_ID,
      path: '../e2e-git-fs-escape.ts',
      content: 'export const escaped = true;\n',
    });
    expect(escapeWrite.isError, '越界写必须是工具错误').toBe(true);
    expect(existsSync(fsEscapeFile()), '越界写不许在插件根外新建文件').toBe(false);
    expect(readFileSync(fsOutsideFile(), 'utf8')).toBe(`${FS_OUTSIDE_MARKER}\n`);
  } finally {
    await restoreRequireApiKey(beforeGate);
    rmSync(fsProbeDir(), { recursive: true, force: true });
    rmSync(fsOutsideFile(), { force: true });
    rmSync(fsEscapeFile(), { force: true });
  }
});

// ── 5. account_test_inference 走假上游 ─────────────────────────────────────────

test('account_test_inference：对测试平台账号走假上游返回结构化结果，平台归属不对时不发探针', async () => {
  const inferUpstream = await startEphemeralUpstream((hit, res) => {
    if (hit.method === 'POST' && hit.path.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-e2e-infer',
          object: 'chat.completion',
          model: INFER_MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: INFER_REPLY }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'no fixture for this path', path: hit.path }));
  });

  let accountId = '';
  const model = await startFakeChatModel((turn) => {
    if (turn.index === 0) {
      return {
        kind: 'tool',
        calls: [
          {
            id: 'call_e2e_infer_ok',
            name: 'account_test_inference',
            args: {
              platform_id: INFER_PLATFORM_ID,
              account_id: accountId,
              model: INFER_MODEL,
              prompt: 'ping-infer',
            },
          },
        ],
      };
    }
    if (turn.index === 1) {
      return {
        kind: 'tool',
        calls: [
          {
            id: 'call_e2e_infer_bad_platform',
            name: 'account_test_inference',
            args: {
              platform_id: CHAT_PLATFORM_ID,
              account_id: accountId,
              model: INFER_MODEL,
              prompt: 'ping-infer',
            },
          },
        ],
      };
    }
    return { kind: 'text', text: '推理测试跑完了' };
  });

  try {
    await seedChatModel({ modelId: CHAT_MODEL_ID, platformId: CHAT_PLATFORM_ID, upstreamBase: model.base });
    await seedPlatform({
      id: INFER_PLATFORM_ID,
      label: 'E2E 推理测试平台',
      kind: 'openai',
      baseUrl: `${inferUpstream.base}/v1`,
    });
    accountId = await addAccount(INFER_PLATFORM_ID, 'E2E 推理测试账号');
    await setAccountKey(accountId, INFER_KEY);

    const listed = await adminRpc<{ credentials?: Array<{ id?: string; inference?: boolean }> }>(
      'ListCredentials',
      { accountId },
    );
    const inferenceCred = (listed.credentials ?? []).find((cred) => cred.inference === true);
    expect(inferenceCred?.id, '账号应有一条 inference 凭据（默认选凭据要靠它）').toBeTruthy();

    const reply = await gatewayRequest({
      path: CHAT_PATH,
      headers: { 'content-type': 'application/json', authorization: adminAuthorization() },
      body: JSON.stringify({
        model: CHAT_MODEL_ID,
        maxSteps: 8,
        messages: [{ role: 'user', content: [{ type: 'text', text: '测一下推理账号' }] }],
      }),
      timeoutMs: 30_000,
    });
    expect(reply.status, `聊天流应 200：${reply.body.slice(0, 400)}`).toBe(200);
    const frames = parseSseFrames(reply.body);
    expect(frames.find((frame) => frame.event === 'error'), '不应有 SSE error 事件').toBeUndefined();

    const results = frames
      .filter((frame) => frame.event === 'tool_result')
      .map((frame) => frameJson(frame));
    const byId = new Map(results.map((r) => [String(r.toolCallId), r]));

    // 成功探针：结构化结果逐格对上假上游的回包，用量分开报，凭据 id 是选中的那条。
    const okResult = byId.get('call_e2e_infer_ok');
    expect(okResult, '应有成功探针的 tool_result').toBeTruthy();
    expect(okResult?.toolName).toBe('account_test_inference');
    expect(okResult?.isError).not.toBe(true);
    const okJson = JSON.parse(String(okResult?.result)) as Record<string, unknown>;
    expect(okJson.ok).toBe(true);
    expect(okJson.reply).toBe(INFER_REPLY);
    expect(okJson.model).toBe(INFER_MODEL);
    expect(okJson.promptTokens).toBe(3);
    expect(okJson.completionTokens).toBe(2);
    expect(okJson.totalTokens).toBe(5);
    expect(okJson.credentialId).toBe(inferenceCred?.id);

    // 探针真的打到假上游：用的模型、prompt 与账号凭据都对（凭据从账号来，不是聊天模型那把）。
    const probes = inferUpstream.hits.filter((hit) => hit.path.endsWith('/chat/completions'));
    expect(probes, '假上游应收到一次推理探针').toHaveLength(1);
    expect(probes[0]?.authorization).toBe(`Bearer ${INFER_KEY}`);
    expect(probes[0]?.model).toBe(INFER_MODEL);
    expect(probes[0]?.body).toContain('ping-infer');

    // 平台归属不对：ok=false 并点名归属拒绝，且不发第二次探针（计数仍是 1）。
    const badResult = byId.get('call_e2e_infer_bad_platform');
    expect(badResult, '应有归属拒绝的 tool_result').toBeTruthy();
    const badJson = JSON.parse(String(badResult?.result)) as Record<string, unknown>;
    expect(badJson.ok).toBe(false);
    expect(String(badJson.message ?? '')).toContain('does not belong to platform');
    expect(
      inferUpstream.hits.filter((hit) => hit.path.endsWith('/chat/completions')),
      '归属拒绝后不许再发探针',
    ).toHaveLength(1);

    // 合成账号凭据不许出现在聊天流正文里。
    expect(reply.body).not.toContain(INFER_KEY);
  } finally {
    await dropChatModelQuietly(CHAT_MODEL_ID);
    await dropPlatform(INFER_PLATFORM_ID).catch(() => {});
    await dropPlatform(CHAT_PLATFORM_ID).catch(() => {});
    await model.close();
    await inferUpstream.close();
  }
});
