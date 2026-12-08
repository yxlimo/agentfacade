// test/runtime/platform-modules.ts — the composition root: what a plain import of it registers.
//
//   node --experimental-strip-types test/runtime/platform-modules.ts
//
// Offline: the registry and the declarations are loaded; no request is made and no
// upstream is touched. What this file pins is the whole point of the composition
// root: importing it once is enough for kinds, login chains and quota plugins to be
// there, in the order the panel and the routers already rely on. A platform plugin
// that stops being applied — or a capability that silently drops out of one —
// turns one of these red.

// 第一个 static import：组合根会走到 store()（system/config 那一条），数据目录必须已经指好。
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { check, equal, section, finish } from "../shared/harness.ts";

await import("../../lib/runtime/platform-modules.ts");

const { allKinds, kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { loginKinds, loginFlowOf } = await import("../../lib/account/login-flow.ts");
const { allQuotaPlugins, quotaPluginOf } = await import(
  "../../lib/core/quota-plugin-registry.ts"
);
const { platformPlugins } = await import("../../lib/upstream/platform-plugin.ts");
const {
  forwardOf,
  healthOf,
  credentialOf,
  startupEntries,
  periodicJobs,
  pluginStatuses,
} = await import("../../lib/upstream/plugin-registries.ts");
const { QINIU_QUOTA_PLUGIN_ID } = await import("../../lib/qiniu/quota-plugin-id.ts");
const { SENSE_NOVA_POOLS_PLUGIN_ID } = await import("../../lib/sensenova/quota-plugin-id.ts");
const { INTERN_AI_CREDITS_PLUGIN_ID } = await import("../../lib/intern-ai/quota-plugin-id.ts");
const { TOKENRHYTHM_WALLET_PLUGIN_ID } = await import("../../lib/tokenrhythm/quota-plugin-id.ts");

/* ------------------------------------------------------------------ *
 * The registries, as the routers and the panel read them
 * ------------------------------------------------------------------ */

section("种类：六个，顺序与今天一致");

equal(
  "allKinds() 逐项相同",
  allKinds().map((kind) => kind.kind),
  ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"],
);

section("登录链：恰好七条");

equal(
  "loginKinds() 逐项相同",
  loginKinds(),
  ["intern-ai", "minimax", "qoder", "sensenova", "tokenrhythm", "workbuddy", "zcode"],
);
equal(
  "每条登录链都查得到",
  loginKinds().filter((kind) => loginFlowOf(kind) === null),
  [],
);
// 启动校验读的就是这一条：种类都在，登录链也在，没有哪个平台只会回「没有这个方法」。
check(
  "每个种类都有登录链（或显式声明没有）",
  allKinds().every((kind) => loginFlowOf(kind.kind) !== null || kind.kind === "openai" || kind.kind === "anthropic"),
);

section("额度插件：恰好四个");

equal(
  "allQuotaPlugins() 逐项相同",
  allQuotaPlugins().map((plugin) => plugin.id),
  [QINIU_QUOTA_PLUGIN_ID, SENSE_NOVA_POOLS_PLUGIN_ID, INTERN_AI_CREDITS_PLUGIN_ID, TOKENRHYTHM_WALLET_PLUGIN_ID],
);

/* ------------------------------------------------------------------ *
 * Every declared capability really landed in its registry
 * ------------------------------------------------------------------ */

// 九家是厂商（lib/<vendor>/index.ts）；两个开放平台没有厂商目录，插件住在
// lib/kinds/（openai.ts、anthropic.ts），因为「哪一类上游」本身就是那一层的事。
section("插件名单：九家厂商 + 两家开放平台，顺序就是组合根里的顺序");

const pluginKey = (p: { id: string; kind?: { kind?: string } }): string => p.kind?.kind ?? p.id;

equal(
  "platformPlugins() 逐项相同",
  platformPlugins().map((plugin) => plugin.id),
  [
    "minimax",
    "qoder",
    "workbuddy",
    "zcode",
    "openai",
    "anthropic",
    "qiniu",
    "xinghuo",
    "sensenova",
    "intern-ai",
    "tokenrhythm",
  ],
);

const notRegistered: string[] = [];
for (const plugin of platformPlugins()) {
  const key = pluginKey(plugin);
  if (plugin.kind && kindOf(plugin.kind.kind) === null) notRegistered.push(`${plugin.id}: kind ${plugin.kind.kind}`);
  if (loginKinds().includes(key) && loginFlowOf(key) === null) notRegistered.push(`${plugin.id}: loginFlow ${key}`);
}
equal("每个插件登记的能力都在对应的登记表里", notRegistered, []);

equal(
  "声明了登录链的插件",
  platformPlugins()
    .filter((plugin) => loginKinds().includes(pluginKey(plugin)))
    .map((plugin) => plugin.id),
  ["minimax", "qoder", "workbuddy", "zcode", "sensenova", "intern-ai", "tokenrhythm"],
);
equal(
  "声明了额度插件的插件",
  platformPlugins()
    .filter((plugin) => hasQuota(plugin.id))
    .map((plugin) => plugin.id),
  ["qiniu", "sensenova", "intern-ai", "tokenrhythm"],
);

// 额度插件按 id 认（插件自己的 id，不是插件的钥匙）：这里逐家对上号。
function hasQuota(id: string): boolean {
  const ids: Record<string, string> = {
    qiniu: QINIU_QUOTA_PLUGIN_ID,
    sensenova: SENSE_NOVA_POOLS_PLUGIN_ID,
    "intern-ai": INTERN_AI_CREDITS_PLUGIN_ID,
    tokenrhythm: TOKENRHYTHM_WALLET_PLUGIN_ID,
  };
  return quotaPluginOf(ids[id] ?? "") !== null;
}

/* ------------------------------------------------------------------ *
 * Platform plugin files stay on their side of the boundary
 * ------------------------------------------------------------------ */

section("平台插件文件不碰上层：登记是组合根的事");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "../..");
const VENDORS = ["minimax", "qoder", "workbuddy", "zcode", "qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"];
// 判据按相对 specifier 写（`../router/…`），不按仓库路径 `lib/router/…`：写后者等于
// 永远匹配不上，那几条断言就成了什么都不看的空转（2026-11 实测：把 anthropic 的
// ANTHROPIC_VERSION 改回从 router 引，断言照样绿）。
const FORBIDDEN = ["/router/", "/route/", "/admin/", "/catalog/"];

const forbiddenHits: string[] = [];
const registrationHits: string[] = [];
for (const vendor of VENDORS) {
  const file = path.join(REPO, `lib/${vendor}/index.ts`);
  const text = fs.readFileSync(file, "utf8");
  const importLines = text.split("\n").filter((line) => line.startsWith("import "));
  for (const line of importLines) {
    // 模块文件只引类型与自家（或 kinds）的东西：上层那几层由组合根挂上去。
    const specifier = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
    if (FORBIDDEN.some((prefix) => specifier.includes(prefix))) forbiddenHits.push(`${vendor}: ${line}`);
    // 不做登记副作用：引了组合根就是「引即登记」，那一条该在别处。
    if (specifier.includes("runtime/platform-modules")) registrationHits.push(`${vendor}: 引了组合根`);
  }
  if (/applyPlugin\(|register(Kind|LoginFlow|QuotaPlugin|PlatformPlugin)\(/.test(text)) {
    registrationHits.push(`${vendor}: 自己登记`);
  }
}
equal("九个插件文件都不引 router/route/admin/catalog", forbiddenHits, []);
equal("九个插件文件都不做登记（只是声明）", registrationHits, []);

/* ------------------------------------------------------------------ *
 * kind 文件也在 router 之下
 * ------------------------------------------------------------------ */

// 插件文件只是声明，真正的 kind 是插件身上那一格。kind 的实现有两处，都在
// router/route/admin 之下，方向必须一样：为了一个常量（协议版本头、被无视的
// 套餐窗口）往上引，整条依赖就倒过来了。
//
//   lib/kinds/          没有厂商目录的两个开放平台，加上各 kind 共用的那一份
//   lib/<vendor>/kind.ts 跟着平台搬回自家目录的 kind（四家模拟客户端都搬完了）：
//                       它与插件文件在同一个目录里，是插件直接依赖的东西，判据
//                       一个字都不能松
//
// 扫描面按目录列而不是按文件列：搬走一家就少看一眼，这条闸门就等于白开了。
//
// catalog 尤其不能值引：它是「一个模型长什么样」，各家 kind 拿它拼自己的目录
// （见各家 models.ts 的 *CatalogModels）。值边一反就是 kinds 与 catalog 的环，
// 代价还是最实的那种 —— 为了一个纯函数把整条平台链拉起来。
// `import type` 不算：类型在求值期不存在，不会把那一层拉起来。
const KIND_FILES = [
  ...fs
    .readdirSync(path.join(REPO, "lib/kinds"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `lib/kinds/${name}`),
  ...fs
    .readdirSync(path.join(REPO, "lib"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `lib/${entry.name}/kind.ts`)
    .filter((file) => fs.existsSync(path.join(REPO, file))),
];
// 四家模拟客户端的 kind 已全部搬回自家目录；这一份被下面钉着，少一家就说明
// 扫描面跟丢了（新加一家模拟客户端时也要加到这里）。
const MOVED_KINDS = [
  "lib/minimax/kind.ts",
  "lib/qoder/kind.ts",
  "lib/workbuddy/kind.ts",
  "lib/zcode/kind.ts",
];
// 扫描面先钉一下：目录改名、或者厂商 kind 又挪了地方而这一行没跟着走时，
// 下面的「零命中」会变成假绿（它什么都不看也全绿）。
check(
  "kind 文件扫到了：lib/kinds 的那几份 + 搬回厂商目录的四家 kind.ts",
  MOVED_KINDS.every((file) => KIND_FILES.includes(file)) && KIND_FILES.includes("lib/kinds/shared.ts"),
  KIND_FILES.join(", "),
);
const KIND_FORBIDDEN = ["/router/", "/route/", "/admin/", "/catalog/"];

const kindHits: string[] = [];
for (const file of KIND_FILES) {
  const text = fs.readFileSync(path.join(REPO, file), "utf8");
  for (const line of text.split("\n")) {
    // 值引与值转出都算边：转出同样会在求值期把那一层拉起来。
    if (!line.startsWith("import ") && !line.startsWith("export ")) continue;
    if (line.startsWith("import type ")) continue;
    const specifier = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
    // 生成的契约（lib/gen/…/admin/v1/admin_pb.ts）里也带着 "admin" 这个词，但它
    // 不是 lib/admin 那一层：跳过 /gen/，否则这条判据只认住了路径碎片。
    if (specifier.includes("/gen/")) continue;
    if (KIND_FORBIDDEN.some((prefix) => specifier.includes(prefix))) kindHits.push(`${file}: ${line}`);
  }
}
equal("kind 文件都不值引 router/route/admin/catalog（目录那一层只以类型被看见）", kindHits, []);

/* ------------------------------------------------------------------ *
 * 目录那一层只站在脚下
 * ------------------------------------------------------------------ */

// lib/catalog 是「一个模型长什么样」和它的几条纯读法。它不该认识注册表、路由、
// 面板与平台行：一旦它往上长一条值边，kinds（要那个形状）与 catalog 就是一个环
// —— 环的代价是求值顺序，而注册表正是最怕求值顺序的那一层。
//
// 账本（与下面响应层的 KNOWN_ADMIN_EDGES 同一形状）：搬进来的边先记在这里，
// 账本外的仍然一条不许有；清掉一条就删一行，账本空了就把账本机制整个拆掉。
const CATALOG_FORBIDDEN = ["/upstream/", "/router/", "/route/", "/admin/", "/platform/"];

const KNOWN_CATALOG_UP_EDGES: string[] = [
  // catalog-cache 的职责就是「上游目录到手，写回平台那一行」（syncPlatformModels），
  // 它从 lib/router 搬进 lib/catalog 时这条值边跟着来了。要清掉它得把同步动作
  // 下沉到平台层或改成组合根注入，那是另一步的事。
  'lib/catalog/catalog-cache.ts: import { syncPlatformModels } from "../platform/open-platforms.ts";',
];

const catalogHits: string[] = [];
for (const name of fs.readdirSync(path.join(REPO, "lib/catalog")).filter((row) => row.endsWith(".ts"))) {
  const file = `lib/catalog/${name}`;
  const body = fs.readFileSync(path.join(REPO, file), "utf8");
  for (const line of body.split("\n")) {
    // 值引与值转出都算边：转出同样会在求值期把那一层拉起来。
    if (!line.startsWith("import ") && !line.startsWith("export ")) continue;
    if (line.startsWith("import type ")) continue;
    const specifier = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
    if (CATALOG_FORBIDDEN.some((prefix) => specifier.includes(prefix))) catalogHits.push(`${file}: ${line}`);
  }
}
equal("目录那一层没有账本之外的值边（注册表 / 路由 / 面板 / 平台行）", catalogHits.filter((key) => !KNOWN_CATALOG_UP_EDGES.includes(key)), []);
equal("账本里每一条都还在（清掉一条就该删账本行）", KNOWN_CATALOG_UP_EDGES.filter((key) => !catalogHits.includes(key)), []);


/* ------------------------------------------------------------------ *
 * 能力位的实现件也住在厂商目录里
 * ------------------------------------------------------------------ */

section("能力实现件同样不碰上层");

// 健康刷新、凭据探测、启动登录、定时活都从 admin/router 那一层搬回来了。它们
// 只该看得到平台自己的东西：搬回来却还引着 admin，等于把那条依赖藏进目录里。
const CAPABILITY_FILES = [
  "lib/minimax/health.ts",
  "lib/minimax/credential.ts",
  "lib/minimax/session.ts",
  "lib/qoder/health.ts",
  "lib/qoder/credential.ts",
  "lib/qoder/session.ts",
  "lib/workbuddy/health.ts",
  "lib/workbuddy/credential.ts",
  "lib/workbuddy/session.ts",
  "lib/zcode/health.ts",
  "lib/zcode/credential.ts",
  "lib/zcode/jobs.ts",
];

const capabilityHits: string[] = [];
for (const file of CAPABILITY_FILES) {
  const text = fs.readFileSync(path.join(REPO, file), "utf8");
  for (const line of text.split("\n").filter((row) => row.startsWith("import "))) {
    const specifier = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
    if (FORBIDDEN.some((prefix) => specifier.includes(prefix))) capabilityHits.push(`${file}: ${line}`);
  }
}
equal("十二个能力实现件都不引 router/route/admin/catalog", capabilityHits, []);

/* ------------------------------------------------------------------ *
 * 能力位：谁有哪一样，从登记表里读
 * ------------------------------------------------------------------ */

section("能力位：从登记表里读，不另起清单");

equal(
  "会转发的是六家：四家模拟客户端 + 两家开放平台",
  ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"].filter((kind) => forwardOf(kind) !== undefined),
  ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"],
);
equal(
  "会写健康快照的也是这四家",
  ["minimax", "qoder", "workbuddy", "zcode"].filter((kind) => healthOf(kind) !== undefined),
  ["minimax", "qoder", "workbuddy", "zcode"],
);
equal(
  "面板上试凭据的四家",
  ["minimax", "qoder", "workbuddy", "zcode"].filter((kind) => credentialOf(kind) !== undefined),
  ["minimax", "qoder", "workbuddy", "zcode"],
);
equal(
  "启动时自己登录的三家",
  startupEntries().map((e) => e.key),
  ["minimax", "qoder", "workbuddy"],
);
equal(
  "定时器上有活的只有 ZCode",
  periodicJobs().map((job) => job.id),
  ["claim"],
);

// 四家模拟客户端的转发适配器都住在各自的厂商目录（lib/<vendor>/deliver.ts），
// 由每家自己的 apply() 登记。这里钉的是「转发表里那一格必须**是**那个适配器」
// —— 少登记一家，那个平台的请求就掉进「没有登记转发」，而用例在这里红。
const { toMinimax } = await import("../../lib/minimax/deliver.ts");
const { toWorkBuddy } = await import("../../lib/workbuddy/deliver.ts");
const { toZcode } = await import("../../lib/zcode/deliver.ts");
const { toQoder } = await import("../../lib/qoder/deliver/index.ts");
const ADAPTERS: Record<string, unknown> = { minimax: toMinimax, qoder: toQoder, workbuddy: toWorkBuddy, zcode: toZcode };
const unattached = Object.entries(ADAPTERS)
  .filter(([kind, adapter]) => forwardOf(kind) !== adapter)
  .map(([kind]) => kind);
equal("四家模拟客户端的转发适配器都在转发表里（每家自己在 apply() 里登记）", unattached, []);


// 厂商转发适配器的住址也是闸门：实现必须住在 lib/<vendor>/（qoder 是
// lib/qoder/deliver/），lib/router/upstreams 里不许再有厂商的 deliver 文件。
// 下次有人图省事把适配器挪回响应层，这里先红。判据按真实文件路径算，不按
// 字符串里有没有 router 字样。
const DELIVER_VENDORS: Record<string, string> = {
  minimax: "lib/minimax/deliver.ts",
  qoder: "lib/qoder/deliver/index.ts",
  workbuddy: "lib/workbuddy/deliver.ts",
  zcode: "lib/zcode/deliver.ts",
};
check(
  "四家模拟客户端的转发实现都在厂商目录",
  Object.values(DELIVER_VENDORS).every((p) => fs.existsSync(path.join(REPO, p))),
  Object.entries(DELIVER_VENDORS).filter(([, p]) => !fs.existsSync(path.join(REPO, p))).map(([v]) => v).join(","),
);
const routerUpstreamDeliver = fs
  .readdirSync(path.join(REPO, "lib/router/upstreams"))
  .filter((name) => name.startsWith("deliver"));
equal("lib/router/upstreams 里没有厂商的转发实现", routerUpstreamDeliver, []);
// 转发实现也不许值引 lib/router：引了就是适配器搬回了响应层。判据按解析后的
// 路径算（相对 specifier 写成 "../router/…" 与 "lib/router" 不是一回事，见上面
// FORBIDDEN 那条注释）。
const deliverRouterHits: string[] = [];
const ROUTER_DIR = path.join(REPO, "lib/router");
for (const [vendor, rel] of Object.entries(DELIVER_VENDORS)) {
  const file = path.join(REPO, rel);
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (!line.startsWith("import ") && !line.startsWith("export ")) return;
      for (const match of line.matchAll(/["'](\.[^"']*)["']/g)) {
        const resolved = path.resolve(path.dirname(file), match[1]);
        if (!path.relative(ROUTER_DIR, resolved).startsWith("..")) {
          deliverRouterHits.push(`${vendor}:${index + 1}: ${match[1]}`);
        }
      }
    });
}
equal("厂商转发文件不值引 lib/router（搬回响应层就红了）", deliverRouterHits, []);

// 两家开放平台比不了引用：它们是工厂现造的闭包（lib/router/upstreams/open-platform.ts
// 一个方言一个）。所以比形状：都登记上了、两家登记在不同的函数上（不是同一个登
// 记两次），并且真的就是 PlatformDeliver 那个签名（一个入参：ForwardRequest）。
const openAiDeliver = forwardOf("openai");
const anthropicDeliver = forwardOf("anthropic");
equal(
  "两家开放平台也登记上了转发",
  [typeof openAiDeliver, typeof anthropicDeliver],
  ["function", "function"],
);
equal(
  "两家登记的是两个适配器（不是一个函数登记了两家）",
  openAiDeliver === anthropicDeliver,
  false,
);
equal(
  "两家的转发都是那个单对象签名",
  [openAiDeliver?.length, anthropicDeliver?.length],
  [1, 1],
);

// 其余三个能力位的实现件住在厂商目录里，登记表里的那一格必须**是**那件实现：
// 拿掉一格，面板与启动那边立刻退回「没有登记」/「没人去问」，而这里红。
const VENDOR_HANDLERS: [string, () => Promise<unknown>][] = [
  ["minimax", async () => (await import("../../lib/minimax/health.ts")).minimaxHealth],
  ["minimax", async () => (await import("../../lib/minimax/credential.ts")).minimaxCredential],
  ["minimax", async () => (await import("../../lib/minimax/session.ts")).minimaxSession],
  ["qoder", async () => (await import("../../lib/qoder/health.ts")).qoderHealth],
  ["qoder", async () => (await import("../../lib/qoder/credential.ts")).qoderCredential],
  ["qoder", async () => (await import("../../lib/qoder/session.ts")).qoderSession],
  ["workbuddy", async () => (await import("../../lib/workbuddy/health.ts")).workbuddyHealth],
  ["workbuddy", async () => (await import("../../lib/workbuddy/credential.ts")).workbuddyCredential],
  ["workbuddy", async () => (await import("../../lib/workbuddy/session.ts")).workbuddySession],
  ["zcode", async () => (await import("../../lib/zcode/health.ts")).zcodeHealth],
  ["zcode", async () => (await import("../../lib/zcode/credential.ts")).zcodeCredential],
];
// 组合根会往启动那一格注入 `afterLogin`（那一步要 router 那一层），所以启动槽比的是
// 平台自己声明的 ensure / describe，不是整个对象。
function sameHandlers(wired: unknown, source: Record<string, unknown>): boolean {
  if (!wired || typeof wired !== "object") return false;
  return Object.entries(source).every(
    ([key, value]) => typeof value !== "function" || (wired as Record<string, unknown>)[key] === value,
  );
}
const unwired: string[] = [];
for (const [kind, handler] of VENDOR_HANDLERS) {
  const impl = (await handler()) as Record<string, unknown>;
  // 凭据实现件也带 refresh（test + refresh），所以先认 test 再认 refresh：
  // 健康与凭据按 kind 键，会话（startup）按 kind 键从启动表里取。
  const known = impl["test"] !== undefined
    ? credentialOf(kind) === (impl as never)
    : impl["refresh"] !== undefined
      ? healthOf(kind) === (impl as never)
      : sameHandlers(startupEntries().find((e) => e.key === kind)?.session, impl);
  if (!known) unwired.push(`${kind}`);
}
equal("三家会话平台与四家健康/凭据能力都登记进了对应的表", unwired, []);
const contract = fs.readFileSync(path.join(REPO, "lib/upstream/platform-plugin.ts"), "utf8");
// 能力位的类型是调用它的那几层给的（转发要路由的请求上下文，健康槽要账号行），
// 所以登记表会 import type 它们。**值**一个都不许引：它在求值期是叶子，谁引它
// 都不该把应用图拖起来 —— 这是「读登记表」与「触发登记」分开的前提。
const contractValueImports = contract
  .split("\n")
  .filter((line) => /^import\b/.test(line))
  .filter((line) => !line.startsWith("import type "));
equal("契约只引类型，一个值 import 都没有", contractValueImports, []);

/* ------------------------------------------------------------------ *
 * 谁先被求值都不炸：登记推迟到第一次查询
 * ------------------------------------------------------------------ */

section("先 import 声明文件、再 import 组合根：不炸（三家用例踩过的顺序）");

// 这三家的模块体里就有「读邻居导出的常量」，组合根求值期去读它们时炸过
// ReferenceError。惰性登记之后，登记发生在第一次查询，那时整张图早就求值完了。
// 顺序只有在独立进程里才复现得出来，所以每条都开一个子进程。
const DECLARING_FIRST = [
  "../../lib/zcode/kind.ts",
  "../../lib/minimax/kind.ts",
  "../../lib/sensenova/auth/flow.ts",
  "../../lib/tokenrhythm/accounts.ts",
  // 这一条必须从 checkin 起：从 oauth/login.ts 起会把 endpoints.ts 先求值完，
  // 撞不出来。炸的形状是 endpoints.ts 求值到一半时组合根回来读 login.ts。
  "../../lib/minimax/checkin.ts",
];

for (const target of DECLARING_FIRST) {
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "test/shared/declaring-first-probe.ts", target],
    { cwd: REPO, encoding: "utf8", env: { ...process.env } },
  );
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  const line = out
    .split("\n")
    .map((row) => row.trim())
    .filter((row) => row.startsWith("{"))
    .pop();
  let parsed: { ok?: boolean; kinds?: string[]; logins?: string[]; plugins?: string[]; why?: string } = {};
  try {
    parsed = line ? JSON.parse(line) : {};
  } catch {
    parsed = {};
  }
  check(`${target} 先求值，登记照样齐全`, parsed.ok === true, line ?? out.trim().slice(0, 300));
  equal(`${target} 先求值，种类顺序不变`, parsed.kinds ?? [], ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"]);
  equal(
    `${target} 先求值，登录链不变`,
    parsed.logins ?? [],
    ["intern-ai", "minimax", "qoder", "sensenova", "tokenrhythm", "workbuddy", "zcode"],
  );
}

/* ------------------------------------------------------------------ *
 * 响应层不再认得管理接口
 * ------------------------------------------------------------------ */

section("响应层与更低的楼层都不引 admin：判定与厂商能力已经搬出管理接口那一层");

// 平台状态判定原来住在 lib/admin，于是路由要反过来引管理接口 —— 谁选号都得先
// 知道管理 API 长什么样。搬走之后这一条就靠这几行钉住：把任意一处判据换回 admin
// 的函数（比如 outOfCredits），这里立刻红。
//
// 判据按目录 specifier 写（`../admin/…`），不按仓库路径 `lib/admin/…`：后者永远
// 匹配不上，断言就成了空转（2026-11 实测过一回，见上面 FORBIDDEN 的注释）。
//
// 按目录扫而不是按文件列：搬家之后文件会挪，列出来的那几行只护住当时写下的三个
// 文件，新加一个响应层文件就漏了。
const LOWER_LAYER_DIRS = [
  "lib/router",
  "lib/core",
  "lib/route",
  "lib/kinds",
  "lib/upstream",
  "lib/platform",
  // 更低的楼层：它们欠管理接口一条边，比响应层欠着更不该。这一行是 2026-11
  // 加上的 —— 在此之前 lib/catalog 引 admin 的错误码表，闸门看不见。
  "lib/catalog",
  "lib/account",
  "lib/system",
  "lib/store",
  "lib/dialect",
];

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...tsFilesUnder(rel));
    else if (entry.name.endsWith(".ts")) out.push(rel);
  }
  return out;
}

const scannedFiles = LOWER_LAYER_DIRS.flatMap(tsFilesUnder);
// 扫到的文件数先钉一下：目录改名或者这一节被挪走时，「零命中」会变成假绿。
check("响应层的文件扫到了", scannedFiles.length > 50, String(scannedFiles.length));

// 生成物不算边：契约在 lib/gen/agentfacade/admin/v1/ 下，路径里那个 admin 是管理
// 协议的命名空间，不是管理接口那一层 —— 名字撞了就判红只会逼人把好代码写歪。
function isGenerated(specifier: string): boolean {
  return specifier.includes("/gen/");
}

/** 一条边：文件 + 相对 specifier；kind 分开标，值依赖才是求值期真正拉起来的那条。 */
type AdminEdge = { file: string; specifier: string; kind: "type" | "value" };

/**
 * 响应层不再欠管理接口任何一条边 —— 账本已清空。
 *
 * 原来这里登记了六条 platform → admin 的边（两条值边、四条类型边）。每一条都是
 * 「定义放错了楼层」：错误信封与机器码词表（lib/core/result.ts）、头模板
 * （lib/system/header-templates.ts）、凭据读取件（lib/platform/credentials.ts）
 * 被平台层与响应层要，却住在管理接口那一层。
 *
 * 账本不删（留这个常量与下面两条断言）：新长出来的边会立刻撞上「没有账本之外的
 * 新耦合」，而 `equal(…, [])` 把「账本又被塞了东西」也钉住。想加一行之前先问：
 * 是不是又一回把定义放错了楼层。
 *
 * 生成物不算边：契约在 lib/gen/agentfacade/admin/v1/ 下，路径里那个 admin 是管理
 * 协议的命名空间，不是管理接口那一层。
 */
const KNOWN_ADMIN_EDGES: AdminEdge[] = [];

const edgeKey = (edge: AdminEdge): string => `${edge.file}: ${edge.specifier} (${edge.kind})`;

/**
 * 一个文件里的 import/export 边。
 *
 * 按语句拼而不是按行看：多行的 import 把 specifier 留在 `} from "…"` 那一行，按行
 * 判会漏掉整条边（2026-11 实测：open-platforms 的 platform-headers 就是这么漏的）。
 */
function importEdgesOf(file: string): AdminEdge[] {
  const text = fs.readFileSync(path.join(REPO, file), "utf8");
  const statements: string[] = [];
  let buffer = "";
  for (const line of text.split("\n")) {
    if (buffer === "") {
      const trimmed = line.trimStart();
      // 注释里写着旧路径是说明，不是边：它既不在求值期拉起那一层，也不影响打包。
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      if (!trimmed.startsWith("import ") && !trimmed.startsWith("export ")) continue;
    }
    buffer += `${line}\n`;
    // 一条语句到分号为止；specifier 是路径，里面不会有分号。
    if (buffer.includes(";")) {
      statements.push(buffer);
      buffer = "";
    }
  }
  const edges: AdminEdge[] = [];
  for (const statement of statements) {
    const specifier = /from\s+"([^"]+)"/.exec(statement)?.[1] ?? /^import\s+"([^"]+)"/.exec(statement.trimStart())?.[1];
    if (!specifier) continue;
    // 跨目录的边才算：同目录里 `./x.ts` 引一下自己的邻居，不是「欠了哪一层」。
    // 判据也不能只看路径里有没有 `/admin/` —— 那样 `lib/core/x.ts` 引
    // `../admin/y.ts` 反倒不算边，正好漏掉最该拦的那些。
    const target = path.posix.dirname(path.posix.join(file, "..", specifier)).split("/")[1] ?? "";
    const own = file.split("/")[1] ?? "";
    if (!target || target === own) continue;
    // 生成物不算边：契约在 lib/gen/agentfacade/admin/v1/ 下。
    if (isGenerated(specifier)) continue;
    if (!specifier.includes("/admin/")) continue;
    const kind = /^(?:import|export)\s+type\b/.test(statement.trimStart()) ? "type" : "value";
    edges.push({ file, specifier, kind });
  }
  return edges;
}

const actualEdges = scannedFiles.flatMap(importEdgesOf).map(edgeKey).sort();
const knownEdges = KNOWN_ADMIN_EDGES.map(edgeKey).sort();

equal("响应层六个目录里没有账本之外的新耦合", actualEdges.filter((key) => !knownEdges.includes(key)), []);
equal("账本里每一条都还在（搬完一条就该删账本行）", knownEdges.filter((key) => !actualEdges.includes(key)), []);
// 账本为空：六条都断完了。这一条同时钉住「没人又把边塞回来」—— 上面第一条断言
// 只在账本有内容时才放行新边，账本空着就没有豁免。
equal("账本为空：平台层不再欠管理接口任何一条边", knownEdges, []);

// 账本只许住在这一个文件里：别处再写一份同名常量，等于给闸门开个后门。
const ledgerCopies: string[] = [];
for (const dir of ["lib", "test"]) {
  for (const file of tsFilesUnder(dir)) {
    if (file === "test/runtime/platform-modules.ts") continue;
    if (fs.readFileSync(path.join(REPO, file), "utf8").includes("KNOWN_ADMIN_EDGES")) ledgerCopies.push(file);
  }
}
equal("账本只有一份", ledgerCopies, []);

/* ------------------------------------------------------------------ *
 * core 是所有人的下面：它不往上看
 * ------------------------------------------------------------------ */

section("core 不往上看：它不认识库，也不认识设置快照");

// core 在依赖图的最底下（store 自己反过来引 core/paths.ts），所以它一旦值引
// store，那条边就是双向的 —— 两个人的下面不可能同时又站在一个人的上面。曾经
// api-keys（写 secrets 表）与额度插件的凭据（读写 secrets 表）就是这两条边：
// 它们不是纯函数，只是被放错了楼层。搬走之后靠这几条钉住：把任意一处读写搬回
// core，或者把 shim 留在原地，这里立刻红。
//
// 判据按目录算而不是按写下来的 specifier：搬家之后文件会挪，写死路径的断言
// 只护住当时那几行。
const coreFiles = tsFilesUnder("lib/core");
check("core 的文件扫到了", coreFiles.length > 15, String(coreFiles.length));

/** 跨目录的边。按语句拼，多行 import 的 specifier 才看得见（见上面 importEdgesOf）。 */
function crossDirEdges(files: string[]): { file: string; target: string; specifier: string; kind: "type" | "value" }[] {
  const out: { file: string; target: string; specifier: string; kind: "type" | "value" }[] = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    const statements: string[] = [];
    let buffer = "";
    for (const line of text.split("\n")) {
      if (buffer === "") {
        const trimmed = line.trimStart();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
        if (!trimmed.startsWith("import ") && !trimmed.startsWith("export ")) continue;
      }
      buffer += `${line}\n`;
      if (buffer.includes(";")) {
        statements.push(buffer);
        buffer = "";
      }
    }
    for (const statement of statements) {
      const specifier = /from\s+"([^"]+)"/.exec(statement)?.[1] ?? /^import\s+"([^"]+)"/.exec(statement.trimStart())?.[1];
      if (!specifier) continue;
      const target = path.posix.dirname(path.posix.join(file, "..", specifier)).split("/")[1] ?? "";
      const own = file.split("/")[1] ?? "";
      if (!target || target === own) continue;
      const kind = /^(?:import|export)\s+type\b/.test(statement.trimStart()) ? "type" : "value";
      out.push({ file, target, specifier, kind });
    }
  }
  return out;
}

const upwardValueEdges = crossDirEdges(coreFiles).filter(
  (edge) => edge.kind === "value" && (edge.target === "store" || edge.target === "system"),
);
equal(
  "core 没有一条值边指向 store 或 system",
  upwardValueEdges.map((edge) => `${edge.file}: ${edge.specifier}`),
  [],
);

// 搬家必须是真搬：新地方在、老地方不在。留一份 shim 等于两层都认识库，闸门
// 扫的是边，扫不出「原地再导出一遍」那种假装。
const moved = [
  ["lib/system/api-keys.ts", "lib/core/api-keys.ts"],
  ["lib/upstream/plugin-credentials.ts", "lib/core/quota-plugin-credentials.ts"],
];
const notMoved = moved.filter(([there, here]) => !fs.existsSync(path.join(REPO, there)) || fs.existsSync(path.join(REPO, here)));
equal("两处读写都真搬走了（新地方在、core 里没有）", notMoved.map(([there]) => there), []);

/* ------------------------------------------------------------------ *
 * 搬走的那份凭据读写与插件声明、与账号那一段是同一个地址
 * ------------------------------------------------------------------ */

section("额度插件那一段凭据：地址只有一个算法");

// 三处必须说的是同一个地址：插件声明的字段名（面板与插件读它）、账号那一段
// 的 id（七牛用它读 cookie）、凭据读写件落的行。任何一处改一个字，读的人就
// 读不到写的人写的那一行 —— 这不是类型错误，是运行时静默无声。
const { providerSecretId } = await import("../../lib/core/credential-ids.ts");
const { qiniuQuotaPlugin } = await import("../../lib/qiniu/quota-plugin.ts");
const { QINIU_ACCOUNT_FIELD, qiniuAccountId, qiniuPortalCookie } = await import("../../lib/qiniu/account.ts");
const { pluginFieldOf, writePluginField } = await import("../../lib/upstream/plugin-credentials.ts");
const { listSecrets, deleteSecret } = await import("../../lib/store/index.ts");

const pluginField = qiniuQuotaPlugin.fields[0];
equal("插件声明的字段名就是账号凭据那一段的后缀", pluginField?.name, QINIU_ACCOUNT_FIELD);
const PROBE_ACCOUNT = "1";
equal(
  "账号那一段的 id 就是凭据 id 那唯一的算法拼出来的",
  qiniuAccountId(PROBE_ACCOUNT),
  providerSecretId(PROBE_ACCOUNT, QINIU_ACCOUNT_FIELD),
);
writePluginField(PROBE_ACCOUNT, pluginField.name, "portal-cookie-TESTONLY");
equal(
  "写进去的那一行就是那个地址（不多一行、不改名）",
  listSecrets(qiniuAccountId(PROBE_ACCOUNT)).map((row) => row.id),
  [qiniuAccountId(PROBE_ACCOUNT)],
);
equal("账号那一段读得回写进去的值", qiniuPortalCookie(PROBE_ACCOUNT), "portal-cookie-TESTONLY");
equal("通用那一段读法与账号那一段是同一行", pluginFieldOf(PROBE_ACCOUNT, QINIU_ACCOUNT_FIELD), "portal-cookie-TESTONLY");
deleteSecret(qiniuAccountId(PROBE_ACCOUNT));

// 组合根钉底：每一家要么状态齐全，要么点名自己缺什么 —— 登记失败被吞掉的时候，
// 这里把「哪家没填上哪一格」钉成一条红线，而不是让启动静默少一个能力。
section("pluginStatus：每一家点齐自己的格子");
const statuses = pluginStatuses();
equal(
  "十一家都有状态",
  statuses.map((s) => s.id),
  platformPlugins().map((p) => p.id),
);
const shortfalls = statuses.filter((s) => s.state === "failed");
equal("没有一家登记失败", shortfalls.map((s) => `${s.id}: ${s.why}`), []);

finish();
