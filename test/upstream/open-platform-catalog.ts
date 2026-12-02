// test/upstream/open-platform-catalog.ts — 开放平台的模型目录：谁去问上游、问的时候带哪把凭据、退避与去重。
//
//   node --experimental-strip-types test/upstream/open-platform-catalog.ts
//
// 离线：临时数据目录 + 本进程里的假上游，不发真请求，不碰真凭据。
//
// 主体是 lib/upstream/open-platform-catalog.ts（拉目录、退避、去重、按方言发鉴权头）
// 与它借用的 lib/platform/open-platforms.ts（平台行里的目录）。
//
// 查的是五件事：
//
//   1. 自动拉目录：上游的 /models 答了，目录就被换成上游答的那一份
//   2. 目录只有上游那一份：人写死的目录不被自动拉覆盖
//   3. 拉目录的退避与去重：拉不到之后不再问上游，成功之后失败也不再问，并发只拉一轮
//   4. 拿各家自己的推理 key 去问目录：中转站带推理 key，不带门户 cookie
//   5. 拉目录的鉴权头跟着方言走：anthropic 用 x-api-key，方言那一侧照旧发 Bearer

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "open-platform-catalog-"));
process.env.FACADE_DATA_DIR = tmp;

/* ------------------------------------------------------------------ *
 * 假的上游
 * ------------------------------------------------------------------ */

/** 假上游收到过的请求。 */
const seen: {
  method: string;
  path: string;
  authorization: string;
  xApiKey: string;
  anthropicVersion: string;
}[] = [];

/** 假上游的 /models 答什么（换形状就改它）。 */
let modelsPayload: unknown = { data: [{ id: "m-1" }, { id: "m-2" }] };

/** 假上游的 /models 答什么状态码（换形状就改它）。 */
let modelsStatus = 200;

const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  seen.push({
    method: req.method ?? "",
    path: url.pathname,
    authorization: String(req.headers.authorization ?? ""),
    xApiKey: String(req.headers["x-api-key"] ?? ""),
    anthropicVersion: String(req.headers["anthropic-version"] ?? ""),
  });
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(modelsStatus, { "content-type": "application/json" });
    res.end(JSON.stringify(modelsPayload));
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        model: "m-1",
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: `no route for ${req.method} ${url.pathname}` }));
});

await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
const upstreamPort = (upstream.address() as { port: number }).port;
const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

/* ------------------------------------------------------------------ *
 * 网关与库
 * ------------------------------------------------------------------ */

const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { refreshOpenPlatformCatalog } = await import("../../lib/upstream/open-platform-catalog.ts");
const { store } = await import("../../lib/store/index.ts");
const { saveSession: saveTokenRhythmSession } = await import("../../lib/tokenrhythm/accounts.ts");

/** 表里那一行现在有的目录。 */
function rowIds(platform: string): string[] {
  return openPlatformOf(platform)?.models.items ?? [];
}

/**
 * 直接写一行平台。
 *
 * 不走 createOpenPlatform：它的 kind 要过「能建哪几种」那张选单（只有两种
 * 方言与预置的模拟客户端）。这里要的是「表里有一行 kind=tokenrhythm 的平台」
 * —— 那是代码里的适配器，不是用户在面板上选的类型。
 */
function insertPlatform(id: string, kind: string, baseUrl: string): void {
  const now = Date.now();
  store()
    .prepare(
      "INSERT INTO platform (id, label, base_url, models, kind, region, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, '', ?, ?)",
    )
    .run(id, id, baseUrl, JSON.stringify({ items: [], traits: {}, fetchedAt: 0 }), kind, now, now);
}

/* ------------------------------------------------------------------ *
 * 5. 自动拉目录
 * ------------------------------------------------------------------ */

section("5. 自动拉目录");

const autoCreated = createOpenPlatform({
  id: "auto-cat",
  label: "Auto Cat",
  baseUrl: upstreamBase,
});
check("自动目录的平台建得起来", autoCreated.ok === true, autoCreated.message);
check(
  "新加的平台没有目录（建平台不预填）",
  (openPlatformOf("auto-cat")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("auto-cat")?.models),
);
const autoAccount = addAccount({ platform: "auto-cat" });
check("账号加得起来", autoAccount.ok === true, autoAccount.message);
setProviderKeys(autoAccount.id ?? "", ["sk-auto-1"]);

modelsPayload = { data: [{ id: "m-1" }, { id: "m-2" }] };
seen.length = 0;
const pulled = await refreshOpenPlatformCatalog("auto-cat");
check("拉到了", pulled.ok === true, pulled.message);
check(
  "假上游收到了 /models",
  seen.some((s) => s.method === "GET" && s.path === "/v1/models"),
  JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)),
);
check(
  "目录是上游答的那两个",
  openPlatformOf("auto-cat")?.models.items.join(",") === "m-1,m-2",
  JSON.stringify(openPlatformOf("auto-cat")?.models.items),
);
check("拉的时刻记下来了", Number(openPlatformOf("auto-cat")?.models.fetchedAt ?? 0) > 0, String(openPlatformOf("auto-cat")?.models.fetchedAt));

// 另一种形状：{ models: [{ name }] }。
modelsPayload = { models: [{ name: "x-1" }, { name: "x-2" }] };
const pulled2 = await refreshOpenPlatformCatalog("auto-cat");
check("另一种形状也认", pulled2.ok === true, pulled2.message);
check(
  "目录换成了那一份",
  openPlatformOf("auto-cat")?.models.items.join(",") === "x-1,x-2",
  JSON.stringify(openPlatformOf("auto-cat")?.models.items),
);

// 认不出来的形状：保留原来那份。
modelsPayload = { whatever: [] };
const pulled3 = await refreshOpenPlatformCatalog("auto-cat");
check("认不出来的形状不报成功", pulled3.ok === false, pulled3.message);
check(
  "原来那份目录留着",
  openPlatformOf("auto-cat")?.models.items.join(",") === "x-1,x-2",
  JSON.stringify(openPlatformOf("auto-cat")?.models.items),
);

/* ------------------------------------------------------------------ *
 * 6. 人写死的目录不被覆盖
 * ------------------------------------------------------------------ */

section("6. 目录只有上游那一份");

const manualCreated = createOpenPlatform({
  id: "manual-cat",
  label: "Manual Cat",
  baseUrl: upstreamBase,
});
check("这一行的平台建得起来", manualCreated.ok === true, manualCreated.message);
const manualAccount = addAccount({ platform: "manual-cat" });
setProviderKeys(manualAccount.id ?? "", ["sk-manual-1"]);
// 上一次拉到的目录留在行里。
const { syncPlatformModels } = await import("../../lib/platform/open-platforms.ts");
syncPlatformModels("manual-cat", ["hand-1"], {});
check(
  "上一次拉到的目录在行里",
  openPlatformOf("manual-cat")?.models.items.join(",") === "hand-1",
  JSON.stringify(openPlatformOf("manual-cat")?.models.items),
);

modelsPayload = { data: [{ id: "m-1" }, { id: "m-2" }] };
seen.length = 0;
const manualPull = await refreshOpenPlatformCatalog("manual-cat");
check("拉得到", manualPull.ok === true, manualPull.message);
check(
  "目录换成了上游答的那份",
  openPlatformOf("manual-cat")?.models.items.join(",") === "m-1,m-2",
  JSON.stringify(openPlatformOf("manual-cat")?.models.items),
);
check(
  "问了一次上游",
  modelsHits() === 1,
  JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)),
);

/* ------------------------------------------------------------------ *
 * 7. 拉目录的退避与去重
 * ------------------------------------------------------------------ */

section("7. 拉目录的退避与去重");

/** 假上游被问过几次目录（GET /models）。 */
function modelsHits(): number {
  return seen.filter((s) => s.method === "GET" && s.path.endsWith("/models")).length;
}

// 拉不到目录：上游答 500。
const failCreated = createOpenPlatform({
  id: "cat-fail",
  label: "Cat Fail",
  baseUrl: upstreamBase,
});
check("平台建得起来", failCreated.ok === true, failCreated.message);
const failAccount = addAccount({ platform: "cat-fail" });
setProviderKeys(failAccount.id ?? "", ["sk-fail-1"]);

modelsStatus = 500;
seen.length = 0;
const failFirst = await refreshOpenPlatformCatalog("cat-fail");
check("拉不到时报失败", failFirst.ok === false, failFirst.message);
check("问过一次上游", modelsHits() === 1, String(modelsHits()));
check(
  "目录没变",
  (openPlatformOf("cat-fail")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("cat-fail")?.models.items),
);

const failSecond = await refreshOpenPlatformCatalog("cat-fail");
check("第二次不再问上游", modelsHits() === 1, String(modelsHits()));
check(
  "第二次说暂不重复查询",
  failSecond.ok === false && failSecond.message.includes("暂不重复查询"),
  failSecond.message,
);

// 成功 → 失败 → 再问一次。
//
// 这条路径以前没被覆盖：成功与失败挨着的时候，退避要分得出「失败在成功之后」
// —— 分不出就多打一次上游。
const backoffCreated = createOpenPlatform({
  id: "cat-backoff",
  label: "Cat Backoff",
  baseUrl: upstreamBase,
});
check("平台建得起来", backoffCreated.ok === true, backoffCreated.message);
const backoffAccount = addAccount({ platform: "cat-backoff" });
setProviderKeys(backoffAccount.id ?? "", ["sk-backoff-1"]);

modelsStatus = 200;
modelsPayload = { data: [{ id: "b-1" }] };
seen.length = 0;
const backoffFirst = await refreshOpenPlatformCatalog("cat-backoff");
check("先拉到一份", backoffFirst.ok === true, backoffFirst.message);
check("问过一次上游", modelsHits() === 1, String(modelsHits()));

modelsStatus = 500;
const backoffFail = await refreshOpenPlatformCatalog("cat-backoff");
check("上游答 500 时报失败", backoffFail.ok === false, backoffFail.message);
check("失败问了一次上游", modelsHits() === 2, String(modelsHits()));

const backoffAgain = await refreshOpenPlatformCatalog("cat-backoff");
check("失败之后不再问上游", modelsHits() === 2, String(modelsHits()));
check(
  "说的是暂不重复查询",
  backoffAgain.ok === false && backoffAgain.message.includes("暂不重复查询"),
  backoffAgain.message,
);
check(
  "原来那份目录留着",
  openPlatformOf("cat-backoff")?.models.items.join(",") === "b-1",
  JSON.stringify(openPlatformOf("cat-backoff")?.models.items),
);

modelsStatus = 200;

// 手动点「刷新模型目录」：那一次要穿透退避。
//
// 退避是给没人看着的调用用的（定时器、启动、/v1/models 上顺手拉）；人点一次是
// 明确的意思，答复「刚刚查询过上游，暂不重复查询」等于让他点了个寂寞。
const forceCreated = createOpenPlatform({
  id: "cat-force",
  label: "Cat Force",
  baseUrl: upstreamBase,
});
check("平台建得起来", forceCreated.ok === true, forceCreated.message);
const forceAccount = addAccount({ platform: "cat-force" });
setProviderKeys(forceAccount.id ?? "", ["sk-force-1"]);

modelsStatus = 500;
seen.length = 0;
const forceFail = await refreshOpenPlatformCatalog("cat-force");
check("第一次拉不到", forceFail.ok === false, forceFail.message);
check("问过一次上游", modelsHits() === 1, String(modelsHits()));

// 不带 force：退避拦下来（后台与请求路径上的调用仍然吃这一层）。
const forceBackoff = await refreshOpenPlatformCatalog("cat-force");
check("不带 force 的第二次不问上游", modelsHits() === 1, String(modelsHits()));
check(
  "不带 force 说的是暂不重复查询",
  forceBackoff.ok === false && forceBackoff.message.includes("暂不重复查询"),
  forceBackoff.message,
);

// 带 force：穿透退避，真去问第二次。
const forceRetry = await refreshOpenPlatformCatalog("cat-force", { force: true });
check("手动刷新穿透退避", modelsHits() === 2, String(modelsHits()));
check("手动刷新拉不到时也报失败", forceRetry.ok === false, forceRetry.message);

// 手动刷新拉到了：照旧记成功并清掉失败状态 —— 之后不带 force 也不被退避拦。
modelsStatus = 200;
modelsPayload = { data: [{ id: "f-1" }] };
const forceOk = await refreshOpenPlatformCatalog("cat-force", { force: true });
check("手动刷新拉到了", forceOk.ok === true, forceOk.message);
check("手动刷新问了上游", modelsHits() === 3, String(modelsHits()));
check(
  "目录换成上游答的那一份",
  openPlatformOf("cat-force")?.models.items.join(",") === "f-1",
  JSON.stringify(openPlatformOf("cat-force")?.models.items),
);
const forceAfterSuccess = await refreshOpenPlatformCatalog("cat-force");
check("成功之后不吃退避", forceAfterSuccess.ok === true, forceAfterSuccess.message);
check("成功之后问上游", modelsHits() === 4, String(modelsHits()));

// 带 force 的并发也只拉一轮：去重不能被 force 改坏。
const forceRaceCreated = createOpenPlatform({
  id: "cat-force-race",
  label: "Cat Force Race",
  baseUrl: upstreamBase,
});
check("平台建得起来", forceRaceCreated.ok === true, forceRaceCreated.message);
const forceRaceAccount = addAccount({ platform: "cat-force-race" });
setProviderKeys(forceRaceAccount.id ?? "", ["sk-force-race-1"]);

modelsStatus = 200;
modelsPayload = { data: [{ id: "fr-1" }] };
seen.length = 0;
const [forceRaceFirst, forceRaceSecond] = await Promise.all([
  refreshOpenPlatformCatalog("cat-force-race", { force: true }),
  refreshOpenPlatformCatalog("cat-force-race", { force: true }),
]);
check("并发两次 force 只问上游一次", modelsHits() === 1, String(modelsHits()));
check(
  "两个都答了",
  forceRaceFirst.ok === true && forceRaceSecond.ok === true,
  `${forceRaceFirst.message} / ${forceRaceSecond.message}`,
);

// 并发：同一个平台只拉一轮。
const raceCreated = createOpenPlatform({
  id: "cat-race",
  label: "Cat Race",
  baseUrl: upstreamBase,
});
check("平台建得起来", raceCreated.ok === true, raceCreated.message);
const raceAccount = addAccount({ platform: "cat-race" });
setProviderKeys(raceAccount.id ?? "", ["sk-race-1"]);

modelsStatus = 200;
modelsPayload = { data: [{ id: "r-1" }] };
seen.length = 0;
const [raceFirst, raceSecond] = await Promise.all([
  refreshOpenPlatformCatalog("cat-race"),
  refreshOpenPlatformCatalog("cat-race"),
]);
check("并发两次只问上游一次", modelsHits() === 1, String(modelsHits()));
check(
  "两个都答了",
  raceFirst.ok === true && raceSecond.ok === true,
  `${raceFirst.message} / ${raceSecond.message}`,
);
check(
  "目录是上游答的那一份",
  openPlatformOf("cat-race")?.models.items.join(",") === "r-1",
  JSON.stringify(openPlatformOf("cat-race")?.models.items),
);

// 没有 key：不去问上游（那是正常状态，不是故障）。
const noKeyCreated = createOpenPlatform({
  id: "cat-nokey",
  label: "Cat No Key",
  baseUrl: upstreamBase,
});
check("平台建得起来", noKeyCreated.ok === true, noKeyCreated.message);
addAccount({ platform: "cat-nokey" });
modelsPayload = { data: [{ id: "m-1" }] };
seen.length = 0;
const noKeyPull = await refreshOpenPlatformCatalog("cat-nokey");
check("没有 key 不报成功", noKeyPull.ok === false, noKeyPull.message);
check(
  "说的是没有 key",
  noKeyPull.message.includes("key"),
  noKeyPull.message,
);
check("没有 key 不问上游", modelsHits() === 0, String(modelsHits()));

/**
 * 三种拉不到的形状：目录留着原来那份。
 *
 * 每个形状一个平台：拉失败之后有退避，同一个平台问不出第二种形状。
 */
async function shapeCase(id: string, label: string, status: number, payload: unknown): Promise<void> {
  const created = createOpenPlatform({ id, label, baseUrl: upstreamBase });
  check(`${label}：平台建得起来`, created.ok === true, created.message);
  const account = addAccount({ platform: id });
  setProviderKeys(account.id ?? "", [`sk-${id}`]);
  // 先成功一次：目录里有一份能用的。
  modelsStatus = 200;
  modelsPayload = { data: [{ id: "keep-1" }] };
  const first = await refreshOpenPlatformCatalog(id);
  check(`${label}：先拉到一份`, first.ok === true, first.message);
  // 再换成拉不到的形状。
  modelsStatus = status;
  modelsPayload = payload;
  const second = await refreshOpenPlatformCatalog(id);
  check(`${label}：不报成功`, second.ok === false, second.message);
  check(
    `${label}：原来那份目录留着`,
    openPlatformOf(id)?.models.items.join(",") === "keep-1",
    JSON.stringify(openPlatformOf(id)?.models.items),
  );
}

await shapeCase("cat-shape-500", "非 2xx", 500, { data: [{ id: "x-1" }] });
await shapeCase("cat-shape-empty", "空清单", 200, { data: [] });
await shapeCase("cat-shape-array", "裸数组", 200, [{ id: "x-1" }]);

// 函数总是 resolve：没有这个平台也是一个答复，不是一个 reject。
const missing = await refreshOpenPlatformCatalog("no-such-platform");
check("没有这个平台也 resolve", missing.ok === false, JSON.stringify(missing));
check(
  "说的是没有这个平台",
  missing.message.includes("没有这个平台"),
  missing.message,
);

/* ------------------------------------------------------------------ *
 * 10. 拿各家自己的推理 key 去问目录
 * ------------------------------------------------------------------ */

section("10. 拿各家自己的推理 key 去问目录");

// 中转站：推理 key 与门户会话是两个东西。问目录要带那把 key，不是 cookie。
insertPlatform("relay-demo", "openai", upstreamBase);
const relayAccount = addAccount({ platform: "relay-demo" });
const relayAccountId = relayAccount.id ?? "";
check("中转站账号加得起来", relayAccount.ok === true && relayAccountId !== "", relayAccount.message);
const relayKey = setProviderKeys(relayAccountId, ["sk-tr-infer-1"]);
check("中转站的推理 key 写进去了", relayKey.ok === true && relayKey.count === 1, relayKey.message);
// 再给它一份门户会话：cookie 只用来读钱包，不是推理凭据。
saveTokenRhythmSession(
  {
    accountId: relayAccountId,
    cookie: "PORTAL-COOKIE-MUST-NOT-BE-SENT",
    csrf: "csrf-1",
    userId: "u-1",
    name: "relay",
    obtainedAtMs: Date.now(),
    expiresAtMs: Date.now() + 30 * 24 * 60 * 60_000,
  },
  { force: true },
);

modelsStatus = 200;
modelsPayload = { data: [{ id: "tr-1" }, { id: "tr-2" }] };
seen.length = 0;
const relayPull = await refreshOpenPlatformCatalog("relay-demo", { force: true });
check("中转站：拉到了", relayPull.ok === true, relayPull.message);
check("中转站：真的问了上游的 /models", modelsHits() === 1, JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)));
check(
  "中转站：带的是推理 key",
  seen.some((s) => s.authorization === "Bearer sk-tr-infer-1"),
  JSON.stringify(seen.map((s) => s.authorization)),
);
check(
  "中转站：不是门户 cookie",
  !seen.some((s) => s.authorization.includes("PORTAL-COOKIE")),
  JSON.stringify(seen.map((s) => s.authorization)),
);
check(
  "中转站：目录写回了表里",
  openPlatformOf("relay-demo")?.models.items.join(",") === "tr-1,tr-2",
  JSON.stringify(openPlatformOf("relay-demo")?.models),
);

// 七牛云：行上的地址不是七牛的规范推理地址（是测试的假上游），额度插件不认
// 这一行 —— 凭据只有推理 key 一段，多发的 cookie 不落库。
insertPlatform("qiniu-demo", "openai", upstreamBase);
const qiniuDemoAccount = addAccount({ platform: "qiniu-demo" });
const qiniuKeyed = setProviderKeys(qiniuDemoAccount.id ?? "", ["sk-qiniu-infer", "PORTAL-COOKIE-QINIU"]);
check("七牛：只写了推理 key（地址对不上插件，插件那一段没有）", qiniuKeyed.ok === true && qiniuKeyed.count === 1, qiniuKeyed.message);
modelsStatus = 200;
modelsPayload = { data: [{ id: "q-1" }] };
seen.length = 0;
const qiniuPull = await refreshOpenPlatformCatalog("qiniu-demo", { force: true });
check("七牛：拉到了", qiniuPull.ok === true, qiniuPull.message);
check("七牛：真的问了上游的 /models", modelsHits() === 1, JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)));
check(
  "七牛：带的是推理 key",
  seen.some((s) => s.authorization === "Bearer sk-qiniu-infer"),
  JSON.stringify(seen.map((s) => s.authorization)),
);
check(
  "七牛：不是门户 cookie",
  !seen.some((s) => s.authorization.includes("PORTAL-COOKIE-QINIU")),
  JSON.stringify(seen.map((s) => s.authorization)),
);
check("七牛：目录写回了表里", rowIds("qiniu-demo").join(",") === "q-1", JSON.stringify(rowIds("qiniu-demo")));

// 没有 key：报那句话，不问上游。（「只配了门户 cookie」的行不再造得出来：
// 地址对不上插件时，门户 cookie 那一段凭据根本没有入口。）
insertPlatform("nokey-demo", "openai", upstreamBase);
addAccount({ platform: "nokey-demo" });
seen.length = 0;
const noKeyPull2 = await refreshOpenPlatformCatalog("nokey-demo", { force: true });
check(
  "没有推理 key：报那句话",
  noKeyPull2.ok === false && /API key/.test(noKeyPull2.message),
  noKeyPull2.message,
);
check("没有推理 key：没问上游", seen.length === 0, JSON.stringify(seen));

// 有 key 但上游 500：保留原来那份目录。
modelsStatus = 500;
modelsPayload = { data: [{ id: "nope" }] };
const relayFail = await refreshOpenPlatformCatalog("relay-demo", { force: true });
check("上游 500：不报成功", relayFail.ok === false, relayFail.message);
check(
  "上游 500：原来那份目录留着",
  openPlatformOf("relay-demo")?.models.items.join(",") === "tr-1,tr-2",
  JSON.stringify(openPlatformOf("relay-demo")?.models),
);
modelsStatus = 200;

/* ------------------------------------------------------------------ *
 * 11. 拉目录的鉴权头跟着方言走
 * ------------------------------------------------------------------ */

section("11. 拉目录的鉴权头跟着方言走");

// Anthropic 兼容的上游不认 `Authorization: Bearer`：问 `/models` 也只用
// `x-api-key` 加版本头。发错了回 401 —— 看着像 key 不对，其实是头不对，
// 目录永远拉不到。
const anthCreated = createOpenPlatform({
  id: "anth-cat",
  label: "Anth Cat",
  baseUrl: upstreamBase,
  kind: "anthropic",
});
check("anthropic 平台建得起来", anthCreated.ok === true, anthCreated.message);
const anthAccount = addAccount({ platform: "anth-cat" });
const anthAccountId = anthAccount.id ?? "";
check("anthropic：账号加得起来", anthAccount.ok === true && anthAccountId !== "", anthAccount.message);
setProviderKeys(anthAccountId, ["sk-anth-1"]);

seen.length = 0;
modelsPayload = { data: [{ id: "a-1" }] };
const anthPull = await refreshOpenPlatformCatalog("anth-cat", { force: true });
check("anthropic：拉到了", anthPull.ok === true, anthPull.message);
const anthModelsHits = seen.filter((s) => s.method === "GET" && s.path.endsWith("/models"));
check("anthropic：问了一次 /models", anthModelsHits.length === 1, JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)));
check(
  "anthropic：带的是 x-api-key",
  anthModelsHits[0]?.xApiKey === "sk-anth-1",
  JSON.stringify(anthModelsHits.map((s) => s.xApiKey)),
);
check(
  "anthropic：带 anthropic-version",
  anthModelsHits[0]?.anthropicVersion === "2023-06-01",
  JSON.stringify(anthModelsHits.map((s) => s.anthropicVersion)),
);
check(
  "anthropic：没有 authorization",
  !anthModelsHits.some((s) => s.authorization !== ""),
  JSON.stringify(anthModelsHits.map((s) => s.authorization)),
);
check(
  "anthropic：目录写回了表里",
  openPlatformOf("anth-cat")?.models.items.join(",") === "a-1",
  JSON.stringify(openPlatformOf("anth-cat")?.models),
);

// 控制组：方言另一侧照旧发 Bearer —— 新加的那一项没有把保底行为改坏。
seen.length = 0;
modelsPayload = { data: [{ id: "o-1" }] };
const openaiPull = await refreshOpenPlatformCatalog("auto-cat", { force: true });
check("openai：拉到了", openaiPull.ok === true, openaiPull.message);
const openaiModelsHits = seen.filter((s) => s.method === "GET" && s.path.endsWith("/models"));
check(
  "openai：带的还是 Bearer",
  openaiModelsHits[0]?.authorization === "Bearer sk-auto-1",
  JSON.stringify(openaiModelsHits.map((s) => s.authorization)),
);
check(
  "openai：没有 x-api-key",
  !openaiModelsHits.some((s) => s.xApiKey !== ""),
  JSON.stringify(openaiModelsHits.map((s) => s.xApiKey)),
);

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */
upstream.close();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
