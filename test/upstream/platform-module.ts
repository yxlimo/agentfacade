// test/upstream/platform-module.ts — the platform-module registry, and that it is a leaf.
//
//   node --experimental-strip-types test/upstream/platform-module.ts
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
import type { LoginFlow } from "../../lib/account/login-flow.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "../..");
const CONTRACT = path.join(REPO, "lib/upstream/platform-module.ts");

const {
  platformModuleOf,
  platformModules,
  platformModulesWith,
  registerPlatformModule,
  addPlatformModuleInitializer,
} = await import("../../lib/upstream/platform-module.ts");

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

// 允许引的三处：它们只是类型的出处，值上仍是一条都不引。
// 允许引的地方：每一处都只是类型的出处。转发要路由的请求上下文，健康槽要账号
// 行，登录要那个结论类型 —— 它们的值都由组合根在登记时挂上去，这里一个都不读。
const ALLOWED = [
  '"./provider-kinds.ts"',
  '"../account/login-flow.ts"',
  '"../core/quota-plugin-registry.ts"',
  '"../system/config.ts"',
  '"../account/login.ts"',
  '"../core/json.ts"',
  '"../platform/providers.ts"',
  '"../router/upstreams/index.ts"',
  '"../router/routes.ts"',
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
// 任何一条副作用 import 混进来（比如某个平台模块自己登记），这里立刻红。
equal("导入登记表本身不登记任何平台", platformModules(), []);

/* ------------------------------------------------------------------ *
 * Registering and answering
 * ------------------------------------------------------------------ */

section("登记与查询");

const testFlow: LoginFlow<unknown> = {
  method: "device",
  label: "test",
  begin: async () => ({
    method: "device",
    authorizationUrl: "",
    userCode: "",
    expiresAtMs: 0,
    message: "",
    state: {},
  }),
  commit: () => "test-credential",
};

const alpha = registerPlatformModule({
  id: "test-alpha",
  loginFlow: { kind: "test-alpha", flow: testFlow },
});
// 只有 id 的模块：xinghuo 的形状。没有任何能力也要能登记、能查回来。
const beta = registerPlatformModule({ id: "test-beta" });
const gamma = registerPlatformModule({
  id: "test-gamma",
  quotaPlugin: {
    id: "test-gamma-quota",
    baseUrls: ["https://gamma.invalid/v1"],
    label: "test",
    fields: [],
    probe: async () => ({ state: "ok", views: [], recoverAt: null, message: "" }),
  },
});

check("登记顺序就是 platformModules() 的顺序", platformModules().map((m) => m.id).join(",") === "test-alpha,test-beta,test-gamma");
check("platformModuleOf 取回同一个对象", platformModuleOf("test-alpha") === alpha);
check("不认识的 id 是 null（不兜底）", platformModuleOf("test-nothing") === null);
check("只有 id 的模块也查得回来", platformModuleOf("test-beta") === beta);
equal("platformModulesWith(loginFlow) 只列声明了登录链的", platformModulesWith("loginFlow").map((m) => m.id), ["test-alpha"]);
equal("platformModulesWith(quotaPlugin) 只列声明了额度插件的", platformModulesWith("quotaPlugin").map((m) => m.id), ["test-gamma"]);
equal("platformModulesWith(kind) 一条也没有", platformModulesWith("kind").map((m) => m.id), []);
check("platformModules() 交出去的是副本", platformModules().pop() !== undefined && platformModules().length === 3);

check(
  "同一个 id 登记两次直接抛",
  throws(() => registerPlatformModule({ id: "test-alpha" })),
);
check("抛了之后表没被写坏", platformModules().map((m) => m.id).join(",") === "test-alpha,test-beta,test-gamma");

/* ------------------------------------------------------------------ *
 * Registration is deferred to the first question
 * ------------------------------------------------------------------ */

section("登记推迟到第一次查询");

// 这个文件到上面已经查过好几次了，所以「排进去还没跑」在这里看不出来 —— 它
// 只在第一次查询之前成立，而那件事由 test/runtime/platform-modules.ts 的子进程
// 探针钉（先 import 声明文件、再 import 组合根、再查询）。这里钉的是另外三件
// 能观测到的事：只跑一次、查过之后再排立刻跑、重登记仍然抛。
let ran = 0;
addPlatformModuleInitializer(() => {
  ran += 1;
  registerPlatformModule({ id: "zcode" });
});
check("已经查过之后排进去的，立刻就跑", ran === 1, String(ran));

// zcode 在 PLATFORM_ORDER 里，所以查询按那份显式顺序给，不按登记先后 ——
// minimax/qoder/workbuddy/zcode/openai/anthropic 的位置是面板的顺序。
equal(
  "顺序按 PLATFORM_ORDER，不按登记先后",
  platformModules().map((m) => m.id),
  ["zcode", "test-alpha", "test-beta", "test-gamma"],
);
check("再查一次不会重跑", platformModules().length === 4 && ran === 1, `${platformModules().length} / ${ran}`);
check(
  "重复登记仍然直接抛",
  throws(() => addPlatformModuleInitializer(() => registerPlatformModule({ id: "zcode" }))),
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
