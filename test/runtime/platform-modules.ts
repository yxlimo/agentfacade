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
const { platformModules } = await import("../../lib/upstream/platform-module.ts");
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

section("模块名单：九家，顺序就是组合根里的顺序");

equal(
  "platformModules() 逐项相同",
  platformModules().map((module) => module.id),
  ["minimax", "qoder", "workbuddy", "zcode", "qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"],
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
const FORBIDDEN = ["lib/router/", "lib/route/", "lib/admin/", "lib/catalog/"];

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

const contract = fs.readFileSync(path.join(REPO, "lib/upstream/platform-module.ts"), "utf8");
check("登记表不引那几层", !/from "\.\.\/(router|route|admin|catalog)\//.test(contract));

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

finish();
