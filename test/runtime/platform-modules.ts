// test/runtime/platform-modules.ts — the composition root: what a plain import of it registers.
//
//   node --experimental-strip-types test/runtime/platform-modules.ts
//
// Offline: the registry and the declarations are loaded; no request is made and no
// upstream is touched. What this file pins is the whole point of the composition
// root: importing it once is enough for kinds, login chains and quota plugins to be
// there, in the order the panel and the routers already rely on. A platform module
// that stops being registered — or a capability that silently drops out of one —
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
const { allQuotaPlugins, quotaPluginForBaseUrl, quotaPluginOf } = await import(
  "../../lib/core/quota-plugin-registry.ts"
);
const { platformModules, platformModulesWith } = await import("../../lib/upstream/platform-module.ts");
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

// 九家是厂商（lib/<vendor>/index.ts）；两个开放平台没有厂商目录，模块住在
// lib/kinds/（openai.ts、anthropic.ts），因为「哪一类上游」本身就是那一层的事。
section("模块名单：九家厂商 + 两家开放平台，顺序就是组合根里的顺序");

equal(
  "platformModules() 逐项相同",
  platformModules().map((module) => module.id),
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
for (const module of platformModules()) {
  if (module.kind && kindOf(module.kind.kind) === null) notRegistered.push(`${module.id}: kind ${module.kind.kind}`);
  if (module.loginFlow && loginFlowOf(module.loginFlow.kind) !== module.loginFlow.flow) {
    notRegistered.push(`${module.id}: loginFlow ${module.loginFlow.kind}`);
  }
  if (module.quotaPlugin) {
    const plugin = module.quotaPlugin;
    if (quotaPluginOf(plugin.id) !== plugin) notRegistered.push(`${module.id}: quotaPlugin ${plugin.id}`);
    // 插件是按平台行上的地址认出来的：地址解析不到它，面板上就没有额度区。
    for (const base of plugin.baseUrls) {
      if (quotaPluginForBaseUrl(base) !== plugin) notRegistered.push(`${module.id}: baseUrl ${base}`);
    }
  }
}
equal("每个模块声明的能力都在对应的登记表里", notRegistered, []);

equal(
  "声明了登录链的模块",
  platformModules()
    .filter((module) => module.loginFlow)
    .map((module) => module.id),
  ["minimax", "qoder", "workbuddy", "zcode", "sensenova", "intern-ai", "tokenrhythm"],
);
equal(
  "声明了额度插件的模块",
  platformModules()
    .filter((module) => module.quotaPlugin)
    .map((module) => module.id),
  ["qiniu", "sensenova", "intern-ai", "tokenrhythm"],
);

/* ------------------------------------------------------------------ *
 * Platform module files stay on their side of the boundary
 * ------------------------------------------------------------------ */

section("平台模块文件不碰上层：登记是组合根的事");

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
  if (/register(Kind|LoginFlow|QuotaPlugin|PlatformModule)\(/.test(text)) {
    registrationHits.push(`${vendor}: 自己登记`);
  }
}
equal("九个模块文件都不引 router/route/admin/catalog", forbiddenHits, []);
equal("九个模块文件都不做登记（只是声明）", registrationHits, []);

/* ------------------------------------------------------------------ *
 * kind 文件也在 router 之下
 * ------------------------------------------------------------------ */

// 模块文件只是声明，真正的 kind 建在 lib/kinds/ 里。那三个文件是模块文件直接依赖
// 的东西，方向必须一样：kinds 在 router/route/admin 之下，为了一个常量（协议版本
// 头、被无视的套餐窗口）往上引，整条依赖就倒过来了。`import type` 不算 —— 类型在
// 求值期不存在，不会把那一层拉起来。
const KIND_FILES = ["lib/kinds/openai.ts", "lib/kinds/anthropic.ts", "lib/kinds/shared.ts"];
const KIND_FORBIDDEN = ["/router/", "/route/", "/admin/"];

const kindHits: string[] = [];
for (const file of KIND_FILES) {
  const text = fs.readFileSync(path.join(REPO, file), "utf8");
  for (const line of text.split("\n")) {
    // 值引与值转出都算边：转出同样会在求值期把那一层拉起来。
    if (!line.startsWith("import ") && !line.startsWith("export ")) continue;
    if (line.startsWith("import type ")) continue;
    const specifier = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
    if (KIND_FORBIDDEN.some((prefix) => specifier.includes(prefix))) kindHits.push(`${file}: ${line}`);
  }
}
equal("三个 kind 文件都不值引 router/route/admin", kindHits, []);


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
 * 能力位：谁有哪一样，从模块自己身上读
 * ------------------------------------------------------------------ */

section("能力位：从模块身上读，不另起清单");

equal(
  "会转发的是六家：四家模拟客户端 + 两家开放平台",
  platformModulesWith("deliver").map((module) => module.id),
  ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"],
);
equal(
  "会写健康快照的也是这四家",
  platformModulesWith("refreshHealth").map((module) => module.id),
  ["minimax", "qoder", "workbuddy", "zcode"],
);
equal(
  "面板上试凭据的四家",
  platformModulesWith("credential").map((module) => module.id),
  ["minimax", "qoder", "workbuddy", "zcode"],
);
equal(
  "启动时自己登录的三家",
  platformModulesWith("ensureSession").map((module) => module.id),
  ["minimax", "qoder", "workbuddy"],
);
equal(
  "定时器上有活的只有 ZCode",
  platformModulesWith("periodicJobs").map((module) => module.id),
  ["zcode"],
);

// 转发适配器住在路由那一层（它要请求上下文），由组合根在登记时挂上去。这里钉
// 的就是那一下：四家模拟客户端的 deliver 必须**是**路由导出的那个适配器 ——
// 少挂一家，那个平台的请求就掉进「这个上游还没接」，而用例在这里红。
const { toMinimax, toQoder, toWorkBuddy, toZcode } = await import("../../lib/router/upstreams/index.ts");
const { platformModuleOfKind } = await import("../../lib/upstream/platform-module.ts");
const ADAPTERS: Record<string, unknown> = { minimax: toMinimax, qoder: toQoder, workbuddy: toWorkBuddy, zcode: toZcode };
const unattached = Object.entries(ADAPTERS)
  .filter(([kind, adapter]) => platformModuleOfKind(kind)?.deliver !== adapter)
  .map(([kind]) => kind);
equal("组合根把四家模拟客户端的转发适配器都挂上了", unattached, []);

// 两家开放平台比不了引用：它们是工厂现造的闭包（lib/router/upstreams/open-platform.ts
// 一个方言一个）。所以比形状：都挂上了、两家挂在不同的函数上（不是同一个挂两次），
// 并且真的就是 deliver 那个签名（六个参数：uctx, body, route, dialect, stream, ctx）。
const openAiDeliver = platformModuleOfKind("openai")?.deliver;
const anthropicDeliver = platformModuleOfKind("anthropic")?.deliver;
equal(
  "两家开放平台也挂上了 deliver",
  [typeof openAiDeliver, typeof anthropicDeliver],
  ["function", "function"],
);
equal(
  "两家挂的是两个适配器（不是一个函数挂了两家）",
  openAiDeliver === anthropicDeliver,
  false,
);
equal(
  "两家的 deliver 都是那六个参数",
  [openAiDeliver?.length, anthropicDeliver?.length],
  [6, 6],
);

// 其余三个能力位的实现件住在厂商目录里，模块上的那一格必须**是**那件实现：
// 拿掉一格，面板与启动那边立刻退回「没有这个方法」/「没人去问」，而这里红。
const VENDOR_HANDLERS: [string, string, () => unknown][] = [
  ["minimax", "refreshHealth", async () => (await import("../../lib/minimax/health.ts")).minimaxHealth],
  ["minimax", "credential", async () => (await import("../../lib/minimax/credential.ts")).minimaxCredential],
  ["minimax", "ensureSession", async () => (await import("../../lib/minimax/session.ts")).minimaxSession],
  ["qoder", "refreshHealth", async () => (await import("../../lib/qoder/health.ts")).qoderHealth],
  ["qoder", "credential", async () => (await import("../../lib/qoder/credential.ts")).qoderCredential],
  ["qoder", "ensureSession", async () => (await import("../../lib/qoder/session.ts")).qoderSession],
  ["workbuddy", "refreshHealth", async () => (await import("../../lib/workbuddy/health.ts")).workbuddyHealth],
  ["workbuddy", "credential", async () => (await import("../../lib/workbuddy/credential.ts")).workbuddyCredential],
  ["workbuddy", "ensureSession", async () => (await import("../../lib/workbuddy/session.ts")).workbuddySession],
  ["zcode", "refreshHealth", async () => (await import("../../lib/zcode/health.ts")).zcodeHealth],
  ["zcode", "credential", async () => (await import("../../lib/zcode/credential.ts")).zcodeCredential],
];
// 组合根会在会话那一格上加 `afterLogin`（那一步要 admin 那一层），所以比的是
// 平台自己声明的那几个函数，而不是整个对象。
function sameHandlers(wired: unknown, source: Record<string, unknown>): boolean {
  if (!wired || typeof wired !== "object") return false;
  return Object.entries(source).every(
    ([key, value]) => typeof value !== "function" || (wired as Record<string, unknown>)[key] === value,
  );
}
const unwired: string[] = [];
for (const [kind, slot, handler] of VENDOR_HANDLERS) {
  const module = platformModuleOfKind(kind) as Record<string, unknown> | null;
  if (!sameHandlers(module?.[slot], (await handler()) as Record<string, unknown>)) unwired.push(`${kind}: ${slot}`);
}
equal("三家会话平台与四家健康/凭据能力都挂在模块上", unwired, []);
const contract = fs.readFileSync(path.join(REPO, "lib/upstream/platform-module.ts"), "utf8");
// 能力位的类型是调用它的那几层给的（转发要路由的请求上下文，健康槽要账号行），
// 所以登记表会 import type 它们。**值**一个都不许引：它在求值期是叶子，谁引它
// 都不该把应用图拖起来 —— 这是「读登记表」与「触发登记」分开的前提。
const contractValueImports = contract
  .split("\n")
  .filter((line) => /^import\b/.test(line))
  .filter((line) => !line.startsWith("import type "));
equal("登记表只引类型，一个值 import 都没有", contractValueImports, []);

/* ------------------------------------------------------------------ *
 * 谁先被求值都不炸：登记推迟到第一次查询
 * ------------------------------------------------------------------ */

section("先 import 声明文件、再 import 组合根：不炸（三家用例踩过的顺序）");

// 这三家的模块体里就有「读邻居导出的常量」，组合根求值期去读它们时炸过
// ReferenceError。惰性登记之后，登记发生在第一次查询，那时整张图早就求值完了。
// 顺序只有在独立进程里才复现得出来，所以每条都开一个子进程。
const DECLARING_FIRST = [
  "../../lib/kinds/zcode.ts",
  "../../lib/kinds/minimax.ts",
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

section("响应层六个目录都不引 admin：判定与厂商能力已经搬出管理接口那一层");

// 平台状态判定原来住在 lib/admin，于是路由要反过来引管理接口 —— 谁选号都得先
// 知道管理 API 长什么样。搬走之后这一条就靠这几行钉住：把任意一处判据换回 admin
// 的函数（比如 outOfCredits），这里立刻红。
//
// 判据按相对 specifier 写（`../admin/…`），不按仓库路径 `lib/admin/…`：后者永远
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
 * 响应层已经付清的账之外，还剩的 platform → admin 边。
 *
 * 这几条是既有耦合，收它们在「admin 瘦身」那一单里（lib/admin/accounts/views.ts 的
 * 读取件整段下沉）；这里只登记，不假装已经搬完。账本只会缩：搬掉一条必须同时删掉
 * 这一行，否则下面「账本里每一条都还在」会红。
 *
 * 先盯 `.kind === "value"` 的两条：类型边不产生求值期依赖，值边才真把管理接口那一
 * 层拉进路由的进程图里。
 */
const KNOWN_ADMIN_EDGES: AdminEdge[] = [
  { file: "lib/platform/open-platforms.ts", specifier: "../admin/error-codes.ts", kind: "type" },
  { file: "lib/platform/open-platforms.ts", specifier: "../admin/platform-headers.ts", kind: "value" },
  { file: "lib/platform/platform-state/judgment.ts", specifier: "../../admin/accounts.ts", kind: "value" },
  { file: "lib/platform/platform-state/judgment.ts", specifier: "../../admin/credentials.ts", kind: "value" },
  { file: "lib/platform/platform-templates.ts", specifier: "../admin/platform-headers.ts", kind: "type" },
  { file: "lib/platform/providers.ts", specifier: "../admin/error-codes.ts", kind: "type" },
];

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
    // 生成物不算边：契约在 lib/gen/agentfacade/admin/v1/ 下，路径里那个 admin 是管理
    // 协议的命名空间，不是管理接口那一层 —— 名字撞了就判红只会逼人把好代码写歪。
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
// 六条是今天数出来的实数（按语句扫，含多行 import）。上限同时钉住账本不许长。
check("账本只会缩，不会长", KNOWN_ADMIN_EDGES.length <= 6, String(KNOWN_ADMIN_EDGES.length));

// 账本只许住在这一个文件里：别处再写一份同名常量，等于给闸门开个后门。
const ledgerCopies: string[] = [];
for (const dir of ["lib", "test"]) {
  for (const file of tsFilesUnder(dir)) {
    if (file === "test/runtime/platform-modules.ts") continue;
    if (fs.readFileSync(path.join(REPO, file), "utf8").includes("KNOWN_ADMIN_EDGES")) ledgerCopies.push(file);
  }
}
equal("账本只有一份", ledgerCopies, []);

finish();
