// test/upstream/platform-plugin.ts — the platform-plugin registry, and that it is a leaf.
//
//   node --experimental-strip-types test/upstream/platform-plugin.ts
//
// Offline: no database, no upstream. The registry only holds declarations, so this
// file checks two things: that importing the registry registers nothing (it is a
// leaf — whoever reads the table must not drag the app graph in), and that the
// queries answer what was registered, one id per platform.

// 第一个 static import：数据目录先指到临时目录（仓库里每个用例的规矩，见 data-dir-setup.ts）。
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, equal, section, finish } from "../shared/harness.ts";


const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "../..");
const CONTRACT = path.join(REPO, "lib/upstream/platform-plugin.ts");

const {
  platformPluginOf,
  platformPlugins,
  registerPlatformPlugin,
  addPlatformPluginInitializer,
} = await import("../../lib/upstream/platform-plugin.ts");

/* ------------------------------------------------------------------ *
 * The registry is a leaf
 * ------------------------------------------------------------------ */

section("登记表是叶子：求值期不引任何东西");

const source = fs.readFileSync(CONTRACT, "utf8");
const importLines = source.split("\n").filter((line) => line.startsWith("import "));

check("登记表有 import（否则这条判据什么都没看）", importLines.length > 0, String(importLines.length));
check(
  "登记表的每一条 import 都是 import type",
  importLines.every((line) => line.startsWith("import type ")),
  importLines.filter((line) => !line.startsWith("import type ")).join(" | "),
);

// 允许引的地方：每一处都只是类型的出处。转发要路由的请求上下文，健康槽要账号
// 行，登录要那个结论类型 —— 它们的值都由组合根在登记时挂上去，这里一个都不读。
const ALLOWED = [
  '"./provider-kinds.ts"',
  '"./plugin-registries.ts"',
  '"../account/login-flow.ts"',
  '"../core/quota-plugin-registry.ts"',
  '"../system/config.ts"',
  '"../account/login.ts"',
  '"../core/json.ts"',
  '"../platform/providers.ts"',
  '"../router/upstreams/index.ts"',
  '"../route/routes.ts"',
  '"../router/handle/shared.ts"',
  '"koa"',
];
check(
  "登记表的 import 只来自能力位那几个类型的出处",
  importLines.every((line) => ALLOWED.some((allowed) => line.includes(allowed))),
  importLines.join(" | "),
);
check(
  "登记表不引组合根（引了就成了环）",
  !importLines.some((line) => line.includes("runtime/platform-modules")),
);
// 类型引到上层目录是可以的（`import type` 在求值期被擦掉），值不行 —— 上面那条
// 「每一条 import 都是 import type」就是这条边界的判据，所以这里不再按目录判。

// 这一条是「叶子」的实证：本文件到此刻只引过登记表，所以表里应当是空的。
// 任何一条副作用 import 混进来（比如某个平台插件自己登记），这里立刻红。
equal("导入登记表本身不登记任何平台", platformPlugins(), []);

/* ------------------------------------------------------------------ *
 * 转发原语只往下引
 * ------------------------------------------------------------------ */

section("转发原语不引 router");

// lib/upstream/forward 是「一次上游往来」的机械，厂商目录里的转发适配器要引它
// （lib/qoder/deliver 就是这么做的）。它一旦引回 lib/router，适配器就搬不回厂
// 商目录 —— 厂商文件不许引 router —— 环也回来了。判据按解析后的路径算，动态
// import 里独占一行的说明符同样算在内。
const FORWARD_DIR = path.join(REPO, "lib/upstream/forward");
function sourcesOf(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourcesOf(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}
const forwardSources = sourcesOf(FORWARD_DIR);
check(
  "扫到了转发层的文件（否则这条判据什么都没看）",
  forwardSources.length >= 10,
  String(forwardSources.length),
);

const intoRouter: string[] = [];
const ROUTER_DIR = path.join(REPO, "lib/router");
for (const file of forwardSources) {
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      for (const match of line.matchAll(/["'](\.[^"']*)["']/g)) {
        const spec = match[1];
        const resolved = path.resolve(path.dirname(file), spec);
        if (path.relative(ROUTER_DIR, resolved).startsWith("..")) continue;
        intoRouter.push(`${path.relative(REPO, file)}:${index + 1}: ${spec}`);
      }
    });
}
equal(
  "转发层的说明符里没有 lib/router（引了就回到响应层，适配器搬不回家，环也回来）",
  intoRouter,
  [],
);

/* ------------------------------------------------------------------ *
 * Registering and answering
 * ------------------------------------------------------------------ */

section("登记与查询");


const alpha = registerPlatformPlugin({
  id: "test-alpha",
  configGroups: [{ prefix: "TEST_ALPHA_", group: "test-alpha" }],
});
// 只有 id 的插件：xinghuo 的形状。没有任何能力也要能登记、能查回来。
const beta = registerPlatformPlugin({ id: "test-beta" });
const gamma = registerPlatformPlugin({ id: "test-gamma" });

check("登记顺序就是 platformPlugins() 的顺序", platformPlugins().map((m) => m.id).join(",") === "test-alpha,test-beta,test-gamma");
check("platformPluginOf 取回同一个对象", platformPluginOf("test-alpha") === alpha);
check("不认识的 id 是 null（不兜底）", platformPluginOf("test-nothing") === null);
check("只有 id 的插件也查得回来", platformPluginOf("test-beta") === beta);
equal("configGroups 还在插件身上（它是数据，不是登记表）", platformPluginOf("test-alpha")?.configGroups?.length, 1);
check("platformPlugins() 交出去的是副本", platformPlugins().pop() !== undefined && platformPlugins().length === 3);

check(
  "同一个 id 登记两次直接抛",
  throws(() => registerPlatformPlugin({ id: "test-alpha" })),
);
check("抛了之后表没被写坏", platformPlugins().map((m) => m.id).join(",") === "test-alpha,test-beta,test-gamma");

/* ------------------------------------------------------------------ *
 * Registration is deferred to the first question
 * ------------------------------------------------------------------ */

section("登记推迟到第一次查询");

// 这个文件到上面已经查过好几次了，所以「排进去还没跑」在这里看不出来 —— 它
// 只在第一次查询之前成立，而那件事由 test/runtime/platform-modules.ts 的子进程
// 探针钉（先 import 声明文件、再 import 组合根、再查询）。这里钉的是另外三件
// 能观测到的事：只跑一次、查过之后再排立刻跑、重登记仍然抛。
let ran = 0;
addPlatformPluginInitializer(() => {
  ran += 1;
  registerPlatformPlugin({ id: "zcode" });
});
check("已经查过之后排进去的，立刻就跑", ran === 1, String(ran));

// zcode 在 PLATFORM_ORDER 里，所以查询按那份显式顺序给，不按登记先后 ——
// minimax/qoder/workbuddy/zcode/openai/anthropic 的位置是面板的顺序。
equal(
  "顺序按 PLATFORM_ORDER，不按登记先后",
  platformPlugins().map((m) => m.id),
  ["zcode", "test-alpha", "test-beta", "test-gamma"],
);
check("再查一次不会重跑", platformPlugins().length === 4 && ran === 1, `${platformPlugins().length} / ${ran}`);
check(
  "重复登记仍然直接抛",
  throws(() => addPlatformPluginInitializer(() => registerPlatformPlugin({ id: "zcode" }))),
);
finish();

function throws(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}
