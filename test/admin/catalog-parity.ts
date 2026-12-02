// test/admin/catalog-parity.ts — 面板上的主路由模型，与根路由公布的，是同一套算出来的。
//
//   node --experimental-strip-types test/admin/catalog-parity.ts
//
// 面板上每个主路由模型都写着它能用多少上下文、多少输出 token、哪些思考档位。
// 根路由的 /v1/models 公布同一批模型。两者必须一致 —— 不是「看起来一致」，
// 是同一个函数算出来的同一个数。
//
// 这个测试起一个网关（上游只开 Qoder，用它自己那份模型目录），配几个主路由
// 模型，然后把两边的数拿来比。
//
// 面板上有两个数：contextWindow 是**库里存的那个**（继承时是空的），effective
// 是**现算出来的**（继承时就是目标合出来的那个）。根路由公布的是现算的那个，
// 所以比的是 effective 与根路由 —— 拿 contextWindow 去比会以为两边不一致，
// 其实面板只是把「存着的」与「算出来的」分开报。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startGateway as startHarness, type Gateway as HarnessGateway, check, counts, finish } from "../shared/harness.ts";

interface AdminReply {
  id?: unknown;
  ok?: unknown;
  code?: unknown;
  models?: AdminReply[];
  upstreams?: AdminReply[];
  enabled?: unknown;
  published?: unknown;
  data?: AdminReply[];
  effective?: AdminReply;
  contextWindow?: unknown;
  maxOutputTokens?: unknown;
  displayName?: unknown;
  reasoning?: unknown;
  context_window?: unknown;
  max_output_tokens?: unknown;
  display_name?: unknown;
}
const ROOT = path.dirname(fileURLToPath(import.meta.url)) + "/../..";
// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-catalog-parity-"));


// The router wants a credential for every upstream it serves: without one it
// starts the device flow, which opens a browser and asks qoder.com for a
// challenge. The dummy sessions go into this test's own database.
const fakeSessions = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "test/shared/fake-sessions.ts"],
  { cwd: ROOT, env: { ...process.env, FACADE_DATA_DIR: DATA_DIR }, stdio: "ignore" },
);
if (fakeSessions.status !== 0) {
  throw new Error("the dummy sessions could not be written");
}


/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

// 起网关这件事交给共用的 helper：端口被抢就换号重试，退出时一定收尾。
const gw: HarnessGateway = await startHarness({
  dataDir: DATA_DIR,
  cleanupDataDir: true,
  env: { BENEFITS_DISABLED: "1" },
});
const BASE = gw.base;
/** helper 收集的子进程输出。 */
const routerLog = () => gw.log();

async function adminToken(): Promise<string> {
  return fs.readFileSync(path.join(DATA_DIR, "admin-token"), "utf8").trim();
}

async function call(method: string, body: unknown = {}): Promise<{ status: number; body: AdminReply | null }> {
  const token = await adminToken();
  const r = await fetch(`${BASE}/agentfacade.admin.v1.AdminService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/** The panel's view of one published model. */
async function panelModel(id: string): Promise<AdminReply | undefined> {
  const listed = await call("ListPublishedModels");
  return (listed.body?.models ?? []).find((m: AdminReply) => m.id === id);
}

/**
 * The root route's view of one published model.
 *
 * 显式要 Anthropic 形状：这里比的是 `context_window` / `display_name` 这些
 * Anthropic 形状的平铺字段（默认形状是 OpenAI 的，那里没有它们）。
 */
async function rootModel(id: string): Promise<AdminReply | undefined> {
  const body = await (await fetch(`${BASE}/v1/models?dialect=anthropic`)).json();
  return (body.data ?? []).find((m: AdminReply) => m.id === id);
}


/**
 * 启动不再插行：新库里一个账号都没有。面板上做的是「加一个账号」，这里照做。
 *
 * 新账号是开着的，所以加完平台就是开着的 —— 面板上的开关改的也是这一行。
 */
const qoderOn = await call("AddAccount", { platform: "qoder", alias: "测试 Qoder" });
check("Qoder 的账号加出来了", typeof qoderOn.body?.id === "string" && Boolean(qoderOn.body.id), JSON.stringify(qoderOn.body));
const platformOn = await call("ListUpstreams");
check(
  "Qoder 打开了",
  (platformOn.body?.upstreams ?? []).find((u: AdminReply) => u.id === "qoder")?.enabled === true,
  JSON.stringify(platformOn.body).slice(0, 200),
);

/* ------------------------------------------------------------------ *
 * 一、继承来的数
 * ------------------------------------------------------------------ */

console.log("主路由模型继承来的参数");

const save = await call("SavePublishedModel", {
  model: {
    id: "parity-inherit",
    displayName: "继承",
    strategy: "single",
    enabled: true,
    targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
  },
});
check("模型存得进去", save.status === 200 && Boolean(save.body?.id), JSON.stringify(save.body));

const model = await panelModel("parity-inherit");
check("模型列得出来", Boolean(model), JSON.stringify(model));
check(
  "上下文是继承来的那个（GLM-5.3 的 180000）",
  Number(model?.effective?.contextWindow) === 180000,
  JSON.stringify({ effective: model?.effective?.contextWindow }),
);
check(
  "输出上限是继承来的那个（GLM-5.3 的 131072）",
  Number(model?.effective?.maxOutputTokens) === 131072,
  JSON.stringify({ effective: model?.effective?.maxOutputTokens }),
);
// 继承就是继承：库里存的那个是空的。把现算的值写回库里，「继承」就变成了
// 写死的数字，上游改了也不跟着动（2026-10-24 修过的那个坑）。
check(
  "继承时库里存的那个是空的",
  model?.contextWindow === undefined && model?.maxOutputTokens === undefined,
  JSON.stringify({ contextWindow: model?.contextWindow, maxOutputTokens: model?.maxOutputTokens }),
);

/* ------------------------------------------------------------------ *
 * 二、根路由公布的，就是这些数
 * ------------------------------------------------------------------ */

console.log("");
console.log("根路由公布的");

const root = await rootModel("parity-inherit");
check("根路由公布了它", Boolean(root), JSON.stringify(root));
check(
  "根路由的上下文窗口与面板的一样",
  Number(root?.context_window) === Number(model?.effective?.contextWindow),
  JSON.stringify({ root: root?.context_window, panel: model?.effective?.contextWindow }),
);
check(
  "根路由的输出上限与面板的一样",
  Number(root?.max_output_tokens) === Number(model?.effective?.maxOutputTokens),
  JSON.stringify({ root: root?.max_output_tokens, panel: model?.effective?.maxOutputTokens }),
);
check(
  "显示名也一样",
  root?.display_name === model?.displayName,
  JSON.stringify({ root: root?.display_name, panel: model?.displayName }),
);
check(
  "思考能力也一样",
  Boolean(root?.reasoning) === Boolean(model?.effective?.reasoning),
  JSON.stringify({ root: root?.reasoning, panel: model?.effective?.reasoning }),
);

/* ------------------------------------------------------------------ *
 * 三、几个目标不一致时，取最保守的那个
 * ------------------------------------------------------------------ */

console.log("");
console.log("几个目标不一致时");

await call("SavePublishedModel", {
  model: {
    id: "parity-min",
    displayName: "取最小",
    strategy: "fallback",
    enabled: true,
    targets: [
      { groupName: "qoder", upstreamModel: "deepseek-v4-pro", weight: 1, position: 0, enabled: true },
      { groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 1, enabled: true },
    ],
  },
});
const minModel = await panelModel("parity-min");
check(
  "上下文取最小的那个（180000，不是 1000000）",
  Number(minModel?.effective?.contextWindow) === 180000,
  JSON.stringify({ effective: minModel?.effective?.contextWindow }),
);
check(
  "输出上限取最小的那个（131072，不是 393216）",
  Number(minModel?.effective?.maxOutputTokens) === 131072,
  JSON.stringify({ effective: minModel?.effective?.maxOutputTokens }),
);

const minRoot = await rootModel("parity-min");
check(
  "根路由公布的也是最小值",
  Number(minRoot?.context_window) === 180000 && Number(minRoot?.max_output_tokens) === 131072,
  JSON.stringify(minRoot),
);

/* ------------------------------------------------------------------ *
 * 四、自己写死的数，就是自己写死的
 * ------------------------------------------------------------------ */

console.log("");
console.log("自己写死的数");

await call("SavePublishedModel", {
  model: {
    id: "parity-explicit",
    displayName: "写死",
    strategy: "single",
    enabled: true,
    contextWindow: 123456,
    maxOutputTokens: 6543,
    targets: [{ groupName: "qoder", upstreamModel: "deepseek-v4-pro", weight: 1, position: 0, enabled: true }],
  },
});
const explicitModel = await panelModel("parity-explicit");
check(
  "面板上是自己写的数",
  Number(explicitModel?.contextWindow) === 123456 && Number(explicitModel?.maxOutputTokens) === 6543,
  JSON.stringify(explicitModel),
);
// 自己写死的数就是那个数，现算出来的也是它。
check(
  "现算出来的也是自己写的那个数",
  Number(explicitModel?.effective?.contextWindow) === 123456 &&
    Number(explicitModel?.effective?.maxOutputTokens) === 6543,
  JSON.stringify(explicitModel?.effective),
);
const explicitRoot = await rootModel("parity-explicit");
check(
  "根路由公布的也是自己写的数",
  Number(explicitRoot?.context_window) === 123456 && Number(explicitRoot?.max_output_tokens) === 6543,
  JSON.stringify(explicitRoot),
);

/* ------------------------------------------------------------------ *
 * 五、停用的模型不在根路由里
 * ------------------------------------------------------------------ */

console.log("");
console.log("停用的模型");

await call("SavePublishedModel", {
  model: {
    id: "parity-off",
    displayName: "停用",
    strategy: "single",
    enabled: false,
    targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
  },
});
const offModel = await panelModel("parity-off");
check("面板上列着它", Boolean(offModel), JSON.stringify(offModel));
check("但没公布", offModel?.published === false, JSON.stringify(offModel));
check(
  "根路由里没有它",
  (await rootModel("parity-off")) === undefined,
  JSON.stringify(await rootModel("parity-off")),
);

/* ------------------------------------------------------------------ *
 * 六、这个测试不碰任何平台
 * ------------------------------------------------------------------ */

console.log("");
console.log("这个测试不碰任何平台");

check(
  "没有启动设备登录",
  // routerLog 是函数：少打的一对括号让正则去测函数源码，断言恒真。
  !/device\/selectAccounts|open in a browser/.test(routerLog()),
  routerLog().slice(-400),
);

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

if (counts().fail) {
  console.log(routerLog().slice(-3000));
}
finish();
