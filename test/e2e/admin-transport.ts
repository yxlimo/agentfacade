// test/e2e/admin-transport.ts — 管理接口的传输层。
//
//   node --experimental-strip-types test/e2e/admin-transport.ts
//
// 起一个真的网关，验那些只有经 HTTP 才存在的东西：令牌、404、坏 JSON、静态托管、
// 重启。方法本身的契约与语义在 test/system/admin-contract.ts（进程内直调）。
//
// 还有一条对拍：同一个方法，经 HTTP 拿到的 JSON 与进程内直调
// （lib/admin/dispatch.ts）拿到的必须一样。这条红就说明两处接缝与线上漂了 ——
// 比如某一边的 JSON 选项改了（零值不写出来了），或者某一边的答复多包了一层。

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Code } from "@connectrpc/connect";
import { startGateway as startHarness, type Gateway, check, finish } from "../shared/harness.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICE = "/agentfacade.admin.v1.AdminService";
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-admin-transport-"));

// 这个进程自己也要开库（对拍那一半在进程内跑），所以数据目录是网关那一个：
// 两边看的是同一个库，答案才可比。
process.env.FACADE_DATA_DIR = DATA_DIR;

// 跟网关那一份环境对齐：配置项的值两边必须一样，对拍才比的是形状而不是配置。
process.env.BENEFITS_DISABLED = "1";
process.env.PERIODIC_ENABLED = "false";
process.env.ROUTER_RETRY_BUDGET_MS = "10000";
for (const key of ["MINIMAX_CODE", "QODER_GLOBAL", "QODER_CN", "WORKBUDDY_CN", "TOKENRHYTHM"]) {
  process.env[key] = "";
}

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

let router: Gateway;
try {
  router = await startHarness({
    dataDir: DATA_DIR,
    keepDataDir: true,
    // 上游全关：不碰任何平台，也不花上游额度。
    env: {
      MINIMAX_CODE: "",
      QODER_GLOBAL: "",
      QODER_CN: "",
      WORKBUDDY_CN: "",
      TOKENRHYTHM: "",
    },
    // 平台行是用户在面板上自己建的，这里建出 /health 要看的那几个。
    presets: ["qoder", "minimax", "workbuddy-cn"],
  });
} catch (e) {
  // helper 的错里带着子进程的输出：起不来的原因就在里面。
  console.log("  FAIL 网关没起来");
  console.log(String(e));
  process.exit(1);
}
const base = router.base;

const token = fs.readFileSync(path.join(DATA_DIR, "admin-token"), "utf8").trim();

/** 打一个 Connect 方法。 */
async function call(
  method: string,
  body: unknown = {},
  auth: string | null = token,
): Promise<{ status: number; body: any; contentType: string; text: string }> {
  const res = await fetch(`${base}${SERVICE}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, contentType: res.headers.get("content-type") ?? "", text };
}

/** 不带令牌打一个地址。 */
async function raw(p: string, init: RequestInit = {}): Promise<{ status: number; type: string; text: string }> {
  const res = await fetch(`${base}${p}`, init);
  const text = await res.text();
  return { status: res.status, type: res.headers.get("content-type") ?? "", text };
}

/* ------------------------------------------------------------------ *
 * 请求的解析：只有经 HTTP 才有的那几种
 * ------------------------------------------------------------------ */

console.log("");
console.log("请求的解析");

const badField = await call("ListCredentials", { accountid: "qoder-cn" });
check("请求里拼错的字段名被忽略（不是 400）", badField.status === 200, String(badField.status));

const badType = await call("ListCredentials", { accountId: 123 });
check("请求里类型不对的是 400", badType.status === 400, String(badType.status));
check("类型不对的答复是 JSON", (badType.contentType ?? "").includes("json"), badType.contentType);
// 字段类型不对的请求：线上怎么答，钉死（这三个值是实测出来的，见下面的对拍）。
// 同一个请求在进程内（lib/admin/dispatch.ts）也必须给出同一个 code —— 解析失败
// 要是抛异常而不是回失败结果，两边就漂了。
const MALFORMED = { method: "ListUsageEvents", request: { limit: "abc" } };
const malformedRes = await fetch(`${base}${SERVICE}/${MALFORMED.method}`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify(MALFORMED.request),
});
const malformedText = await malformedRes.text();
const malformedBody = malformedText ? JSON.parse(malformedText) : null;
check("字段类型不对是 400", malformedRes.status === 400, String(malformedRes.status));
check(
  "字段类型不对的 code 是 invalid_argument",
  malformedBody?.code === "invalid_argument",
  JSON.stringify(malformedBody),
);
// 解析失败不是服务层的错，所以没有机器码（面板靠它分辨失败的原因，这里该没有）。
check(
  "字段类型不对没有 buddy-error 头",
  malformedRes.headers.get("buddy-error") === null,
  malformedRes.headers.get("buddy-error") ?? "null",
);

/* ------------------------------------------------------------------ *
 * 错误路径
 * ------------------------------------------------------------------ */

console.log("");
console.log("错误路径");

const noToken = await call("GetSystemStatus", {}, null);
check("没有令牌是 401", noToken.status === 401, String(noToken.status));
check("没有令牌的答复是 JSON", (noToken.contentType ?? "").includes("json"), noToken.contentType);
check("没有令牌说的是没鉴权", noToken.body?.code === "unauthenticated", JSON.stringify(noToken.body));

const badToken = await call("GetSystemStatus", {}, "not-the-token");
check("令牌不对是 401", badToken.status === 401, String(badToken.status));

const noSpace = await fetch(`${base}${SERVICE}/GetSystemStatus`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer${token}` },
  body: "{}",
});
check("没有空格的 Bearer 也认", noSpace.status === 200, String(noSpace.status));

const unknown = await call("NoSuchMethod", {});
check("不知道的方法是 404", unknown.status === 404, String(unknown.status));
check("不知道的方法的答复是 JSON", (unknown.contentType ?? "").includes("json"), unknown.contentType);
check("不知道的方法说的是没这个方法", unknown.body?.code === "unimplemented", JSON.stringify(unknown.body));

const badJson = await fetch(`${base}${SERVICE}/GetSystemStatus`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: "{not json",
});
const badJsonText = await badJson.text();
check("坏 JSON 是 4xx", badJson.status >= 400 && badJson.status < 500, String(badJson.status));
check(
  "坏 JSON 的答复是 JSON 不是 HTML",
  (badJson.headers.get("content-type") ?? "").includes("json"),
  badJson.headers.get("content-type") ?? "",
);
check("坏 JSON 的答复说得清是什么错", badJsonText.includes("invalid_argument"), badJsonText.slice(0, 120));

const options = await fetch(`${base}${SERVICE}/GetSystemStatus`, { method: "OPTIONS" });
check("OPTIONS 是 204", options.status === 204, String(options.status));

/* ------------------------------------------------------------------ *
 * /health
 * ------------------------------------------------------------------ */

console.log("");
console.log("/health");

const health = await raw("/health");
check("/health 不带令牌也能访问", health.status === 200, String(health.status));
const healthBody = JSON.parse(health.text);
check(
  "/health 的形状没变",
  healthBody?.status === "ok" && Array.isArray(healthBody?.dialects),
  health.text.slice(0, 120),
);
// 每个平台一条，键就是平台 id（路径里那一段）。
check(
  "/health 里有各平台",
  Boolean(healthBody?.upstreams?.minimax) &&
    Boolean(healthBody?.upstreams?.qoder) &&
    Boolean(healthBody?.upstreams?.["workbuddy-cn"]),
  JSON.stringify(Object.keys(healthBody?.upstreams ?? {})),
);
check(
  "/health 的平台带着区域与账号",
  healthBody?.upstreams?.qoder?.region === "global" && Array.isArray(healthBody?.upstreams?.qoder?.accounts),
  JSON.stringify(healthBody?.upstreams?.qoder).slice(0, 200),
);
// 开关只有一份：provider 表里的 enabled，/health 的 providers 段报的就是它。
const healthProviders = healthBody?.providers ?? [];
check(
  "/health 里有各上游的开关",
  healthProviders.length > 0 && healthProviders.every((p: { enabled: boolean }) => typeof p.enabled === "boolean"),
  JSON.stringify(healthProviders),
);
check("/health 里有快照", Boolean(healthBody?.snapshot?.maxAgeMs), JSON.stringify(healthBody?.snapshot));
check("/health 里有权益", Boolean(healthBody?.benefits), JSON.stringify(healthBody?.benefits));
check("/health 里没有令牌", !health.text.includes(token));

/* ------------------------------------------------------------------ *
 * 面板的静态托管
 * ------------------------------------------------------------------ */

console.log("");
console.log("面板的静态托管");

// 静态托管读的是 web/dist：没先 web:build 就没有可托管的东西，这一段只能跳过
// （mise run build / web:build 之后再跑就会测到）。跳过要说出来，不能装作过了。
const DIST_INDEX = path.join(ROOT, "web", "dist", "index.html");
const HAS_DIST = fs.existsSync(DIST_INDEX);
let skippedStatic = 0;
function checkStatic(name: string, ok: boolean, detail = ""): void {
  if (HAS_DIST) {
    return check(name, ok, detail);
  }
  skippedStatic++;
}

const index = await raw("/admin");
checkStatic("/admin 答得上来", index.status === 200, String(index.status));
checkStatic("/admin 答的是 HTML", index.type.includes("text/html"), index.type);
const indexSlash = await raw("/admin/");
checkStatic("/admin/ 答得上来", indexSlash.status === 200, String(indexSlash.status));
const deep = await raw("/admin/config");
checkStatic("/admin/config 是深链接", deep.status === 200, String(deep.status));
checkStatic("/admin/config 答的是 index.html", deep.text.includes('<div id="root">'), deep.text.slice(0, 120));
const deepUsage = await raw("/admin/usage?window=day");
checkStatic("/admin/usage 带查询串也答得上来", deepUsage.status === 200, String(deepUsage.status));

const assetMatch = /src="(\/admin\/assets\/[^"]+\.js)"/.exec(index.text);
checkStatic("index.html 里的静态资源带 /admin/ 前缀", Boolean(assetMatch), index.text.slice(0, 200));
if (assetMatch) {
  const asset = await raw(assetMatch[1]);
  checkStatic("静态资源答得上来", asset.status === 200, String(asset.status));
  checkStatic("静态资源的类型是 JS", asset.type.includes("javascript"), asset.type);
  const rootAsset = await raw(assetMatch[1].replace("/admin", ""));
  checkStatic("根上的那一份静态资源也答得上来", rootAsset.status === 200, String(rootAsset.status));
}

const missingAsset = await raw("/admin/assets/does-not-exist.js");
check("不存在的静态资源是 404", missingAsset.status === 404, `${missingAsset.status} ${missingAsset.type}`);
const missingRoute = await raw("/admin/does-not-exist-page");
checkStatic(
  "不存在的深链接回 index.html",
  missingRoute.status === 200 && missingRoute.type.includes("text/html"),
  `${missingRoute.status} ${missingRoute.type}`,
);

const postDeep = await fetch(`${base}/admin/config`, { method: "POST" });
check("深链接不接受 POST", postDeep.status === 404, String(postDeep.status));
checkStatic(
  "深链接的 404 是 JSON",
  (postDeep.headers.get("content-type") ?? "").includes("json"),
  postDeep.headers.get("content-type") ?? "",
);

/** 不让库把路径改掉：自己发一个请求。 */
function rawSocket(request: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(router.port, "127.0.0.1", () => {
      socket.write(`${request}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let text = "";
    socket.on("data", (c: Buffer) => {
      text += c.toString();
    });
    socket.on("close", () => resolve(text));
    socket.on("error", () => resolve(text));
    setTimeout(() => socket.destroy(), 3000);
  });
}

const traversal = await rawSocket("GET /admin/../../etc/passwd HTTP/1.1");
checkStatic("目录穿越被挡住", traversal.includes("403"), traversal.split("\r\n")[0]);
if (!HAS_DIST) console.log(`  note 没有 web/dist（先跑 web:build），跳过了 ${skippedStatic} 项静态托管检查`);

const oldRoute = await raw("/admin/usage");
check("老的 JSON 路由没了", !oldRoute.text.includes('"data"'), oldRoute.text.slice(0, 80));

/* ------------------------------------------------------------------ *
 * 对拍：经 HTTP 与进程内直调，答复必须一样
 * ------------------------------------------------------------------ */

console.log("");
console.log("对拍：HTTP 与进程内直调");

// 进程内直调：同一个服务实现，同一份 JSON 选项（lib/admin/dispatch.ts）。
const { callAdminMethod } = await import("../../lib/admin/dispatch.ts");

/**
 * 要对的拍的方法。
 *
 * `skip` 里的是天生因进程而异的字段：uptimeSec 是进程启动时间，网关与这个进程
 * 不可能一样。除此之外每一格都要相等。
 */
const PARITY: Array<{ method: string; request: unknown; skip: string[] }> = [
  // 零值字段多的那一个：pendingRestart 与 adminTokenSet 都是 false/true 这样的零值，
  // 线上写出来（alwaysEmitImplicit），进程内也必须写出来。
  { method: "GetSystemStatus", request: {}, skip: ["uptimeSec"] },
  { method: "ListPlatformKinds", request: {}, skip: [] },
  { method: "ListProviderKinds", request: {}, skip: [] },
  { method: "ListQuotaPlugins", request: {}, skip: [] },
];

/** 去掉天生因进程而异的字段，剩下的是要比的。 */
function comparable(body: unknown, skip: string[]): Record<string, unknown> {
  const obj = { ...(body as Record<string, unknown>) };
  for (const key of skip) delete obj[key];
  return obj;
}

for (const { method, request, skip } of PARITY) {
  const overHttp = await call(method, request);
  const inProcess = await callAdminMethod(method, request);
  if (overHttp.status !== 200 || !inProcess.ok) {
    check(
      `${method}：经 HTTP 与进程内直调都能答得上来`,
      false,
      `HTTP ${overHttp.status} / 进程内 ${inProcess.ok ? "ok" : inProcess.code}`,
    );
    continue;
  }
  const httpBody = comparable(overHttp.body, skip);
  const localBody = comparable(inProcess.body, skip);
  let same = true;
  let detail = "";
  try {
    assert.deepStrictEqual(localBody, httpBody);
  } catch (e) {
    same = false;
    detail = String((e as Error)?.message ?? e)
      .split("\n")
      .slice(0, 6)
      .join(" ");
  }
  check(
    `${method}：经 HTTP 与进程内直调的答复一样${skip.length ? `（${skip.join("、")} 除外：那是进程启动时间）` : ""}`,
    same,
    detail,
  );
}

// 零值字段：两边的写法都要一样（写出来，而不是缺了）。
const httpStatus = await call("GetSystemStatus");
const localStatus = await callAdminMethod("GetSystemStatus", {});
check(
  "零值字段两边的写法一样（pendingRestart 写出来，不是缺了）",
  httpStatus.body?.pendingRestart === false &&
    localStatus.ok &&
    (localStatus.body as Record<string, unknown>)?.pendingRestart === false &&
    "pendingRestart" in (httpStatus.body ?? {}),
  JSON.stringify({
    http: httpStatus.body?.pendingRestart,
    local: localStatus.ok ? (localStatus.body as any)?.pendingRestart : null,
  }),
);

// Connect 的 JSON 答复里状态码是字符串（"invalid_argument"），枚举里是数字（3）：
// 线上答的是字符串，进程内回的是枚举，所以对拍要先把枚举翻成线上的那个名字。
function wireCode(code: number): string {
  return String(Code[code] ?? code)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

// 错误路径也对拍：畸形请求的 code 两边必须一样。
// 成功路径对拍过，错误路径也要：解析失败在进程内要是抛异常而不是回失败结果，
// 这条接缝就跟线上漂了（线上是 invalid_argument 的错误答复）。
const malformedOverHttp = await call(MALFORMED.method, MALFORMED.request);
const malformedInProcess = await callAdminMethod(MALFORMED.method, MALFORMED.request);
check(
  "畸形请求：经 HTTP 与进程内直调的 code 一样",
  malformedOverHttp.status === 400 &&
    !malformedInProcess.ok &&
    malformedInProcess.code === Code.InvalidArgument &&
    malformedOverHttp.body?.code === wireCode(malformedInProcess.code),
  `HTTP ${malformedOverHttp.status} ${JSON.stringify(malformedOverHttp.body)} / 进程内 ${malformedInProcess.ok ? "ok" : malformedInProcess.code}`,
);
/* ------------------------------------------------------------------ *
 * 重启
 * ------------------------------------------------------------------ */

console.log("");
console.log("重启");

// RestartSystem 会让进程退出去，所以另起一个网关来试。
const restartData = fs.mkdtempSync(path.join(os.tmpdir(), "test-admin-transport-restart-"));
const restartRouter = await startHarness({
  dataDir: restartData,
  // 这个目录本来就是临时的：helper 收尾的时候一起删掉。
  cleanupDataDir: true,
  env: {
    MINIMAX_CODE: "",
    QODER_GLOBAL: "",
    QODER_CN: "",
    WORKBUDDY_CN: "",
    TOKENRHYTHM: "",
  },
});
const restartBase = restartRouter.base;
// helper 等到健康才返回，所以它一定起来了。
check("另一个网关起来了", Boolean(restartRouter.base));
{
  const restartToken = fs.readFileSync(path.join(restartData, "admin-token"), "utf8").trim();
  const res = await fetch(`${restartBase}${SERVICE}/RestartSystem`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${restartToken}` },
    body: "{}",
  });
  const body = await res.json().catch(() => null);
  check("RestartSystem 答得上来", res.status === 200, String(res.status));
  check("RestartSystem 说接下了", body?.accepted === true, JSON.stringify(body));
  // 进程会自己退出去：/health 不再答就是走了。
  let exited = false;
  for (let i = 0; i < 40 && !exited; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const alive = await fetch(`${restartBase}/health`, { signal: AbortSignal.timeout(1000) });
      await alive.text();
    } catch {
      exited = true;
    }
  }
  check("RestartSystem 之后进程退了出去", exited);
}
restartRouter.stop();

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

// 先关库，等网关进程退了，再删目录：Windows 上开着的库删不掉（EPERM）。
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
await router.stopAndWait();
fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
