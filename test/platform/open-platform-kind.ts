// test/platform/open-platform-kind.ts — 开放平台（用户自己加的平台）接上以后的样子。
//
//   node --experimental-strip-types test/platform/open-platform-kind.ts
//
// 离线：临时数据目录 + 本进程里的假上游，不发真请求，不碰真凭据。
//
// 查的是八件事：
//
//   1. kind 登记了：kindOf("openai") 不是 null，平台的状态是 ready
//   2. 目录公布：/v1/models（根路由）与 /<平台>/v1/models 都列得出目录里的模型
//   3. 转发：POST /<平台>/v1/chat/completions 打到假上游并回 200
//   4. 没有 key：平台是 no_credential、不公布模型、请求被拒并说清是「没凭据」
//   5. 自动拉目录：上游的 /models 答了，目录就被换成上游答的那一份（source=auto）
//   6. 人写死的目录（auto=false）不会被自动拉覆盖
//   7. 拉目录的退避与去重：拉不到之后不再问上游，成功之后失败也不再问，并发只拉一轮
//   8. 手动刷新（force）穿透退避，但不穿透去重
//
// 假上游在本进程里（node:http）：它只答两种路 —— /v1/models 与
// /v1/chat/completions —— 并把自己收到过的请求记下来。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { HandlerContext } from "@connectrpc/connect";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "open-platform-kind-"));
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

// 13 那一节要看 SenseNova 的目录落到平台行上（目录是问上游要来的）。把它的推理
// 端点指到假上游：一个字都不出机器。必须在 import 各平台模块之前 —— 那几个
// 地址常量是模块求值时读的。
process.env.SENSENOVA_BASE = upstreamBase;

/* ------------------------------------------------------------------ *
 * 网关（本进程里）
 * ------------------------------------------------------------------ */

const { app } = await import("../../lib/router/app.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { createOpenPlatform, openPlatformOf, syncPlatformModels } = await import(
  "../../lib/platform/open-platforms.ts"
);
const { platformCategoryOfKind } = await import("../../lib/upstream/platform-catalog.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { platformAvailability } = await import("../../lib/admin/platform-state.ts");
const { refreshOpenPlatformCatalog, openPlatformCatalogRefreshable } = await import(
  "../../lib/upstream/open-platform-catalog.ts"
);
const { saveAggregateModel, reloadAggregate } = await import("../../lib/catalog/aggregate.ts");

const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// Different routes answer with different JSON shapes, so the parsed body stays untyped here
/** 打网关一次，拿到状态码与正文。 */
async function call(
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method: init?.method ?? "GET",
    ...(init?.body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
}

/* ------------------------------------------------------------------ *
 * 0. 平台表：厂商那几行不再由代码补
 * ------------------------------------------------------------------ */

section("0. 平台表里的厂商行");

const { store, closeStore } = await import("../../lib/store/index.ts");
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：后面几节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");

/**
 * 一个最小的账号行：这几家的 models() 只看 kind（只有开放平台那一类看平台行）。
 *
 * 造它而不是真去加一个账号：这一节查的是目录，加账号会顺带写凭据。
 */
function bareRow(platform: string) {
  return {
    id: "0",
    platform,
    kind: openPlatformOf(platform)?.kind ?? "",
    region: "",
    alias: "",
    enabled: true,
    weight: 0,
    policy: "single" as const,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** 假上游被问过几次目录（GET /models）。 */
function modelsHits(): number {
  return seen.filter((s) => s.method === "GET" && s.path.endsWith("/models")).length;
}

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

// 全新库启动后厂商那几行不在表里：平台行是用户在面板上自己建的，代码这边只
// 提供适配器（那一类怎么说话、默认指哪台）。
const VENDOR_ROWS = ["qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"];
check(
  "全新库启动后厂商那几行不在表里",
  VENDOR_ROWS.every((id) => openPlatformOf(id) === null),
  VENDOR_ROWS.filter((id) => openPlatformOf(id) !== null).join(","),
);

// 后面几节要用的四行：测试自己造（生产里是用户在面板上建的）。
// 迁移后的形状：kind=openai，地址取常量表（额度插件按行上的地址认）。
insertVendorPlatform("qiniu", "qiniu");
insertVendorPlatform("tokenrhythm", "tokenrhythm");
insertVendorPlatform("sensenova", "sensenova");
insertVendorPlatform("intern-ai", "intern-ai");
check(
  "造出来的四行厂商平台在表里",
  ["qiniu", "tokenrhythm", "sensenova", "intern-ai"].every((id) => openPlatformOf(id) !== null),
);

// 这几行是方言族：目录从上游拉，建行的时候不预填。代码里没有第二份目录。
for (const id of ["qiniu", "tokenrhythm", "sensenova", "intern-ai"]) {
  check(`${id}：行里的目录是空的`, rowIds(id).length === 0, JSON.stringify(rowIds(id)));
  check(
    `${id}：方言族（目录从上游拉）`,
    platformCategoryOfKind(openPlatformOf(id)?.kind ?? "") === "dialect",
    openPlatformOf(id)?.kind ?? "",
  );
}

// 已有库的行不被任何启动逻辑改写：插一行目录空着的厂商行，重启之后它还是那样
// （以前那一轮播种会把它按来源填一遍）。
insertPlatform("vendor-keep", "openai", "https://api.qnaigc.com/v1");
const vendorKeepBefore = JSON.stringify(openPlatformOf("vendor-keep"));
closeStore();
store();
check(
  "已有库的行没被启动改写",
  JSON.stringify(openPlatformOf("vendor-keep")) === vendorKeepBefore,
  JSON.stringify(openPlatformOf("vendor-keep")),
);

/* ------------------------------------------------------------------ *
 * 0.1 额度请求打哪台
 * ------------------------------------------------------------------ */

section("0.1 额度请求打哪台");

// 判据：行上的地址对上哪个插件声明的地址，额度插件就是哪个 —— 用户不选，
// 也没有「没选」这一说。对不上任何插件就是没有额度（不是「没配好」）。
const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugins.ts");
const qiniuBase = String(openPlatformOf("qiniu")?.baseUrl ?? "");
check(
  "前提：行上地址就是七牛的规范推理地址，插件按它认出来",
  qiniuBase === "https://api.qnaigc.com/v1" && quotaPluginForBaseUrl(qiniuBase)?.id === "qiniu",
  qiniuBase,
);
store()
  .prepare("UPDATE platform SET base_url = ? WHERE id = ?")
  .run("https://self-hosted.test/v1", "qiniu");
check(
  "行上的地址被改成陌生域名：没有额度插件（不是「没配好」）",
  quotaPluginForBaseUrl("https://self-hosted.test/v1") === null,
  String(quotaPluginForBaseUrl("https://self-hosted.test/v1")?.id ?? "无"),
);
// 改回去：后面几节还要用这一行。
store().prepare("UPDATE platform SET base_url = ? WHERE id = ?").run(qiniuBase, "qiniu");

/* ------------------------------------------------------------------ *
 * 一个开放平台：一个账号，一把 key，一份手写的目录
 * ------------------------------------------------------------------ */

section("开放平台与账号");

const created = createOpenPlatform({
  id: "acme",
  label: "Acme",
  baseUrl: upstreamBase,
});
check("开放平台建得起来", created.ok === true, created.message);

const added = addAccount({ platform: "acme" });
const accountId = added.id ?? "";
check("账号加得起来", added.ok === true && accountId !== "", added.message);

const keyed = setProviderKeys(accountId, ["sk-acme-1"]);
check("key 写进去了", keyed.ok === true && keyed.count === 1, keyed.message);

// 目录是上游来的：这里直接写进行里（等价于上游答了一次）。
syncPlatformModels("acme", ["m-1"], {});
check(
  "目录写进去了",
  openPlatformOf("acme")?.models.items.join(",") === "m-1",
  JSON.stringify(openPlatformOf("acme")?.models),
);

/* ------------------------------------------------------------------ *
 * 1. kind 登记了
 * ------------------------------------------------------------------ */

section("1. kind 登记了");

const kind = kindOf("openai");
check("kindOf(\"openai\") 不是 null", kind !== null, String(kind));
check("面板上的名字是开放平台", kind?.label === "开放平台（OpenAI 兼容）", String(kind?.label));
check("登录方式是 api_key", kind?.login === "api_key", String(kind?.login));
check("推理凭据是 api_key", kind?.inferWith === "api_key", String(kind?.inferWith));
check("平台在可用性里是 ready", platformAvailability("acme").state === "ready", platformAvailability("acme").state);
check(
  "目录是平台那份（一个模型）",
  platformAvailability("acme").ids.join(",") === "m-1",
  platformAvailability("acme").ids.join(","),
);

/* ------------------------------------------------------------------ *
 * 2. 目录公布
 * ------------------------------------------------------------------ */

section("2. 目录公布");

const prefixed = await call("/acme/v1/models");
check("平台那条路由答 200", prefixed.status === 200, `HTTP ${prefixed.status}`);
check(
  "列得出目录里的模型",
  (prefixed.json?.data ?? []).some((m: { id: string }) => m.id === "m-1"),
  JSON.stringify(prefixed.json?.data ?? []),
);

// 根路由公布的是面板里发布的模型：把目录里的那个模型发布出去，它就该出现。
saveAggregateModel({
  id: "m-1",
  displayName: "m-1",
  strategy: "single",
  targets: [{ group: "acme", upstreamModel: "m-1", weight: 1, position: 0, enabled: true }],
});
reloadAggregate();

const root = await call("/v1/models");
check("根路由答 200", root.status === 200, `HTTP ${root.status}`);
check(
  "根路由也列得出它",
  (root.json?.data ?? []).some((m: { id: string }) => m.id === "m-1"),
  JSON.stringify(root.json?.data ?? []),
);
const rootOpenai = await call("/v1/models?dialect=openai");
check(
  "OpenAI 形状的根路由也列得出它",
  (rootOpenai.json?.data ?? []).some((m: { id: string }) => m.id === "m-1"),
  JSON.stringify(rootOpenai.json?.data ?? []),
);

/* ------------------------------------------------------------------ *
 * 3. 转发
 * ------------------------------------------------------------------ */

section("3. 转发");

seen.length = 0;
const chat = await call("/acme/v1/chat/completions", {
  method: "POST",
  body: { model: "m-1", messages: [{ role: "user", content: "say ok" }] },
});
check("请求答 200", chat.status === 200, `HTTP ${chat.status} ${chat.text.slice(0, 200)}`);
check(
  "假上游收到了推理请求",
  seen.some((s) => s.method === "POST" && s.path.endsWith("/chat/completions")),
  JSON.stringify(seen),
);
check(
  "路径是 /v1/chat/completions",
  seen.some((s) => s.method === "POST" && s.path === "/v1/chat/completions"),
  JSON.stringify(seen.map((s) => s.path)),
);
check(
  "用的是账号上那把 key",
  seen.some((s) => s.authorization === "Bearer sk-acme-1"),
  JSON.stringify(seen.map((s) => s.authorization)),
);
check("答案有内容", Boolean(chat.json?.choices?.[0]?.message?.content), chat.text.slice(0, 200));

/* ------------------------------------------------------------------ *
 * 4. 没有 key
 * ------------------------------------------------------------------ */

section("4. 没有 key");

const cleared = setProviderKeys(accountId, [""]);
check("key 清掉了", cleared.ok === true && cleared.count === 0, cleared.message);
check(
  "平台是 no_credential",
  platformAvailability("acme").state === "no_credential",
  platformAvailability("acme").state,
);

const noKeyModels = await call("/acme/v1/models");
check("平台那条路由还是答 200", noKeyModels.status === 200, `HTTP ${noKeyModels.status}`);
check(
  "但不公布模型",
  (noKeyModels.json?.data ?? []).length === 0,
  JSON.stringify(noKeyModels.json?.data ?? []),
);

seen.length = 0;
const refused = await call("/acme/v1/chat/completions", {
  method: "POST",
  body: { model: "m-1", messages: [{ role: "user", content: "say ok" }] },
});
check("请求被拒", refused.status === 400, `HTTP ${refused.status}`);
check(
  "说的是没有凭据",
  /凭据/.test(String(refused.json?.hint ?? refused.json?.error?.message ?? refused.text)),
  `${refused.status} ${refused.text.slice(0, 200)}`,
);
check(
  "没有打到上游",
  seen.length === 0,
  JSON.stringify(seen),
);

// 把 key 放回去：后面的检查还要用它。
setProviderKeys(accountId, ["sk-acme-1"]);


/* ------------------------------------------------------------------ *
 * 9. 面板上的额度结论（ListUpstreams 的三格）
 * ------------------------------------------------------------------ */

section("9. 面板上的额度结论");

// 额度这一格有两半：数字（余额/积分/套餐）与结论（状态/恢复时刻/一句话）。
// 问不到数字的账号以前被塞一条数字全 0 的额度 —— 那是在说「额度是 0」。
// 现在只说结论：面板看得见原因，看不见一行零。
const { adminService } = await import("../../lib/admin/service.ts");

// 进程内直调管理服务：没有 HTTP 上下文可给。
const noContext = {} as HandlerContext;
const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");

const quotaCreated = createOpenPlatform({
  id: "quota-demo",
  label: "Quota Demo",
  // 额度插件按地址认：这一行用 SenseNova 的规范推理地址，插件才认得出。
  baseUrl: "https://token.sensenova.cn/v1",
});
check("开放平台建得起来（地址对上插件，额度按它读）", quotaCreated.ok === true, quotaCreated.message);
const quotaAccount = addAccount({ platform: "quota-demo" });
const quotaAccountId = quotaAccount.id ?? "";
setProviderKeys(quotaAccountId, ["sk-quota-demo"]);
check("账号加得起来", quotaAccount.ok === true && quotaAccountId !== "", quotaAccount.message);

/** 能打印的形状：proto 里有 int64，JSON.stringify 碰到 BigInt 会抛。 */
function show(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? Number(v) : v));
}

/** 面板上这个平台的那一行（走 ListUpstreams，不自己拼）。 */
async function upstreamOf(id: string): Promise<any> {
  const listed = await adminService.listUpstreams!({} as never, noContext);
  return (listed.upstreams ?? []).find((u) => u.id === id);
}

const RECOVER_AT = Date.now() + 2 * 60 * 60_000;
putHealthSnapshot({
  plugins: {
    "sensenova-pools": {
      [quotaAccountId]: {
        state: "no_quota",
        views: [],
        recoverAt: RECOVER_AT,
        message: "积分池用完了，等下一周期",
      },
    },
  },
});

const spentUpstream = await upstreamOf("quota-demo");
const spentQuota = spentUpstream?.quota;
check("额度这一格报得出来", Boolean(spentQuota), show(spentUpstream));
check(
  "quota_state 是 no_quota",
  spentQuota?.quotaState === "no_quota",
  show(spentQuota?.quotaState),
);
check(
  "recover_at_ms 是快照里那个时刻",
  Number(spentQuota?.recoverAtMs) === RECOVER_AT,
  `${spentQuota?.recoverAtMs} / ${RECOVER_AT}`,
);
check(
  "message 有那句话",
  typeof spentQuota?.message === "string" && spentQuota.message.includes("用完了"),
  show(spentQuota?.message),
);
check(
  "没有数字：余额、积分、套餐额度都没给（不是 0，是没给）",
  spentQuota?.balance === undefined && spentQuota?.credits === undefined && spentQuota?.tokenPlan === undefined,
  show(spentQuota),
);

// 控制组：同样的路，数字在的时候状态照快照走 —— 上面那条不是写死的。
putHealthSnapshot({
  plugins: {
    "sensenova-pools": {
      [quotaAccountId]: {
        state: "ok",
        views: [
          {
            upstreamId: quotaAccountId,
            accountId: quotaAccountId,
            credits: { total: 100, used: 40, remaining: 60, lots: [], note: "池子剩 60" },
          },
        ],
        recoverAt: null,
        message: "池子剩 60",
      },
    },
  },
});
const okUpstream = await upstreamOf("quota-demo");
const okQuota = okUpstream?.quota;
check("有数字的时候 quota_state 是 ok", okQuota?.quotaState === "ok", show(okQuota?.quotaState));
check(
  "数字照快照里那一份",
  Number(okQuota?.credits?.remaining) === 60,
  show(okQuota?.credits),
);
check(
  "ok 的恢复时刻是 0（不知道）",
  Number(okQuota?.recoverAtMs) === 0,
  String(okQuota?.recoverAtMs),
);

// 没有数字的结论也要到面板。以前只放行 no_quota / blocked，其余几种在面板上
// 一律是一个「—」—— 前端按七种状态写的那一半是死代码。状态与一句话本身就是
// 面板要看的东西，与有没有数字是两件事。
const quietStates = [
  { state: "blocked", recoverAt: RECOVER_AT, message: "账号被停用（access_status 0）" },
  { state: "unauthorized", recoverAt: null, message: "门户拒了这份 cookie（HTTP 401）" },
  { state: "rate_limited", recoverAt: RECOVER_AT, message: "门户限流了（HTTP 429）" },
  { state: "missing", recoverAt: null, message: "账号上没有门户 cookie" },
  { state: "unknown", recoverAt: null, message: "门户没问到：超时" },
] as const;
for (const c of quietStates) {
  putHealthSnapshot({
    plugins: {
      "sensenova-pools": {
        [quotaAccountId]: { state: c.state, views: [], recoverAt: c.recoverAt, message: c.message },
      },
    },
  });
  const quiet = (await upstreamOf("quota-demo"))?.quota;
  check(`${c.state}：额度这一格报了`, Boolean(quiet), show(quiet));
  check(`${c.state}：quota_state 是那个状态`, quiet?.quotaState === c.state, show(quiet?.quotaState));
  check(`${c.state}：message 是插件那句话`, quiet?.message === c.message, show(quiet?.message));
  check(
    `${c.state}：三格数字都没给（不是 0，是没给）`,
    quiet?.balance === undefined && quiet?.credits === undefined && quiet?.tokenPlan === undefined,
    show(quiet),
  );
  check(
    `${c.state}：恢复时刻照快照（没有就是 0）`,
    Number(quiet?.recoverAtMs ?? -1) === (c.recoverAt ?? 0),
    `${quiet?.recoverAtMs} / ${c.recoverAt ?? 0}`,
  );
  // 三处口径一致：账号那一行也是同一个结论。
  const listedAccounts = await adminService.listAccounts!({} as any, {} as any);
  const accountQuota = (listedAccounts.accounts ?? []).find((a) => a.id === quotaAccountId)?.quota;
  check(
    `${c.state}：ListAccounts 上也是这个状态与那句话`,
    accountQuota?.quotaState === c.state && accountQuota?.message === c.message,
    show(accountQuota),
  );
  check(
    `${c.state}：ListAccounts 上也没给数字`,
    accountQuota?.balance === undefined && accountQuota?.credits === undefined && accountQuota?.tokenPlan === undefined,
    show(accountQuota),
  );
}

// 控制组：没有结论时就不报这一格 ——「没有结论」不是一种结论。
putHealthSnapshot({ plugins: { "sensenova-pools": {} } });
const noConclusion = await upstreamOf("quota-demo");
check("没有结论就不报这一格", noConclusion?.quota === undefined, show(noConclusion?.quota));


// 这一节刷的是「auto-cat」那一行：拉目录那几节搬到 test/upstream/ 以后，
// 这一行在这里现造（平台、账号、key），断言本身没动。
const autoCatCreated = createOpenPlatform({
  id: "auto-cat",
  label: "Auto Cat",
  baseUrl: upstreamBase,
});
const autoCatAccount = addAccount({ platform: "auto-cat" });
setProviderKeys(autoCatAccount.id ?? "", ["sk-auto-1"]);

/* ------------------------------------------------------------------ *
 * 12. 方言族（用户自己建的那一族）：目录一律从上游拉
 * ------------------------------------------------------------------ */

section("12. 方言族的目录一律从上游拉");

// 面板上那个「刷新模型目录」按钮走的就是这条路。厂商那几行也是方言族：一样拉。
const vendorRefresh = await adminService.refreshPlatformModels!({ platformId: "qiniu" } as any, noContext);
check(
  "方言族的厂商行：刷新去问上游（没 key 时答的是没有 key）",
  vendorRefresh.ok === false && /key/.test(String(vendorRefresh.message)),
  vendorRefresh.message,
);

modelsPayload = { data: [{ id: "m-9" }, { id: "m-10" }] };
const dialectRefresh = await adminService.refreshPlatformModels!({ platformId: "auto-cat" } as any, noContext);
check("方言行：还能刷新", dialectRefresh.ok === true, dialectRefresh.message);
check(
  "方言行：目录换成了上游那份",
  openPlatformOf("auto-cat")?.models.items.join(",") === "m-9,m-10",
  JSON.stringify(openPlatformOf("auto-cat")?.models),
);

/* ------------------------------------------------------------------ *
 * 13. 行是权威：kind 的目录读平台那一行
 * ------------------------------------------------------------------ */

section("13. 行是权威");

// 目录现在由平台行说了算（各 kind 的 models() 读它），代码里的表降成「按 id 查
// 元数据」。这一节查的就是那个次序：行说有哪些、什么顺序；表说它们是什么。

/** 直接写行里的目录（不经面板那条路：这一节要的是行本身的样子）。 */
function putRowModels(platform: string, items: string[]): void {
  store()
    .prepare("UPDATE platform SET models = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ items, traits: {}, fetchedAt: 0 }), Date.now(), platform);
}

/** 行里的目录。 */
function rowItems(platform: string): string[] {
  return openPlatformOf(platform)?.models.items ?? [];
}

/** 一个不在表里的平台 id：模板行本该由迁移补出，这是「意料之外」的那一种。 */
const orphanRow = { ...bareRow("qiniu"), platform: "no-such-platform" };

// 一、行是权威。
putRowModels("qiniu", ["only-this-one"]);
const onlyRow = kindOf("openai")!.models(bareRow("qiniu"));
check(
  "qiniu：只返回行里的那一条",
  onlyRow.length === 1 && onlyRow[0]?.id === "only-this-one",
  JSON.stringify(onlyRow.map((m) => m.id)),
);
check(
  "qiniu：displayName 就是 id（元数据表里没有它，不猜一个名字）",
  onlyRow[0]?.displayName === "only-this-one",
  String(onlyRow[0]?.displayName),
);
check(
  "qiniu：报出去的就是行里的那一条",
  onlyRow.map((m) => m.id).join(",") === "only-this-one",
  JSON.stringify(onlyRow.map((m) => m.id)),
);
check(
  "qiniu：元数据表里没有的 id 只给最小形状（能力不编：缺键，不是 false）",
  onlyRow[0]?.contextWindow === undefined &&
    onlyRow[0]?.maxOutputTokens === undefined &&
    !("reasoning" in (onlyRow[0] ?? {})) &&
    !("toolCall" in (onlyRow[0] ?? {})),
  JSON.stringify(onlyRow[0]),
);

// 二、行空即没有。这是本单的判据：空退回代码目录，这一条立刻红。
putRowModels("tokenrhythm", []);
check(
  "tokenrhythm：行空就是没有（不退回代码目录）",
  kindOf("openai")!.models(bareRow("tokenrhythm")).length === 0,
  JSON.stringify(kindOf("openai")!.models(bareRow("tokenrhythm")).map((m) => m.id)),
);
// 行空时它会在上游目录到手后被填上（见下面第八条），不是永久没有 —— 但「现在
// 没有」就是没有，不从代码目录借。
check(
  "tokenrhythm：行空就是空（不靠退回代码目录蒙上去的）",
  kindOf("openai")!.models(bareRow("tokenrhythm")).length === 0,
  JSON.stringify(openPlatformOf("tokenrhythm")?.models),
);

// 三、这一族没有代码目录：行里的 id 报出去就是最小形状（不编能力）。
putRowModels("tokenrhythm", ["relay-model-1"]);
const tokenFromRow = kindOf("openai")!.models(bareRow("tokenrhythm"));
check(
  "tokenrhythm：id 是行里那个",
  tokenFromRow[0]?.id === "relay-model-1",
  String(tokenFromRow[0]?.id),
);
check(
  "tokenrhythm：只有最小形状（没有编出来的能力与窗口）",
  JSON.stringify(tokenFromRow[0]) === JSON.stringify({ id: "relay-model-1", displayName: "relay-model-1" }),
  JSON.stringify(tokenFromRow[0]),
);

// 四、顺序跟着行。
putRowModels("qiniu", ["model-b", "model-a"]);
const orderFromRow = kindOf("openai")!
  .models(bareRow("qiniu"))
  .map((m) => m.id);
check(
  "qiniu：顺序跟着行",
  orderFromRow.join(",") === "model-b,model-a",
  orderFromRow.join(","),
);

// 五、模拟客户端那几家不动：它们的模型口径是逆推加实测来的，以代码为准。
//
// 造一行同名的平台（目录里写着别的），它们的 models() 也不许读它。
// 播种已经把 qoder 这一行补进表里（模拟客户端的平台全在表里了）：直接往那一行
// 写一份别人的目录，够验「它们的 models() 不读行」。
putRowModels("qoder", ["row-should-be-ignored"]);
const { qoderCatalogModels } = await import("../../lib/catalog/catalog-models.ts");
const { qoderModelsForRegion } = await import("../../lib/qoder/models.ts");
const { regionOf: qoderRegionOf } = await import("../../lib/qoder/auth.ts");
const qoderRow = { ...bareRow("qoder"), id: "qoder" };
const qoderIds = kindOf("qoder")!
  .models(qoderRow)
  .map((m) => m.id);
const codeQoderIds = qoderCatalogModels(qoderModelsForRegion(qoderRegionOf("qoder"))).map(
  (m) => m.id,
);
check(
  "qoder：目录还是代码那一份（与改动前逐条一致）",
  qoderIds.join(",") === codeQoderIds.join(","),
  `${qoderIds.join(",")} / ${codeQoderIds.join(",")}`,
);
check(
  "qoder：行里的目录没被读（多一个模型都不行）",
  !qoderIds.includes("row-should-be-ignored"),
  qoderIds.join(","),
);

// 六、行读不到：没有目录。方言族的目录只有上游那一份，代码里没有第二份。
const orphanIds = kindOf("openai")!
  .models(orphanRow)
  .map((m) => m.id);
check(
  "行读不到：没有目录（不拿代码里的目录顶）",
  orphanIds.length === 0,
  orphanIds.join(","),
);

// 七、同步的那条路、拉取时刻与幂等。
//
// 上游目录到手以后写平台行的那条路（lib/router/catalog-cache.ts）没有闸门：
// 方言族的目录归上游，拿到就写。老库里那一列（models_auto）留着，但没有人
// 读它 —— 判据只有平台的族。

/** 把老库里那一列翻一下：证明没有人读它。 */
function setRowAuto(platform: string, auto: boolean): void {
  store().prepare("UPDATE platform SET models_auto = ? WHERE id = ?").run(auto ? 1 : 0, platform);
}

const safety = createOpenPlatform({ id: "gate-probe", label: "Gate Probe", baseUrl: upstreamBase });
check("闸门那行的平台建得起来", safety.ok === true, safety.message);
putRowModels("gate-probe", ["code-pick-1"]);
setRowAuto("gate-probe", false);
syncPlatformModels("gate-probe", ["upstream-1", "upstream-2"]);
check(
  "那一列写着 0：同步照样写（判据不是那一列）",
  rowItems("gate-probe").join(",") === "upstream-1,upstream-2",
  JSON.stringify(openPlatformOf("gate-probe")?.models),
);
check(
  "那一列写着 0：也照旧说要去拉目录",
  openPlatformCatalogRefreshable(openPlatformOf("gate-probe")!) === true,
  JSON.stringify(openPlatformOf("gate-probe")?.models),
);
setRowAuto("gate-probe", true);

// 代码里不再有按厂商写死的名单：加一家平台不需要动 store（模板表加一条就行）。
// 只查那一句真删干净了 —— 判据从此只存在库里（models_auto 那一列）。
// store 也拆成了门面 + lib/store/ 分片，按整个 store 模块搜，不认文件位置。
const storeDir = path.join(import.meta.dirname, "../..", "lib", "store");
const storeSource = [
  ...fs.existsSync(storeDir)
    ? fs.readdirSync(storeDir, { recursive: true })
        .filter((f) => String(f).endsWith(".ts"))
        .map((f) => path.join(storeDir, String(f)))
    : [],
].map((f) => fs.readFileSync(f, "utf8")).join("\n");
check(
  "store 模块里没有按 kind 写死的目录名单",
  !storeSource.includes("UPSTREAM_CATALOG_KINDS"),
  storeSource.split("\n").filter((line) => line.includes("UPSTREAM_CATALOG_KINDS")).join(" | "),
);

// 行空的时候：kind 报空（目录只有上游那一份），上游答了就填上。
putRowModels("sensenova", []);
setRowAuto("sensenova", true);
check(
  "行空的目录：kind 报空",
  kindOf("openai")!.models(bareRow("sensenova")).length === 0,
  String(kindOf("openai")!.models(bareRow("sensenova")).length),
);
syncPlatformModels("sensenova", ["sense-new"]);
check(
  "上游答了就填上",
  rowItems("sensenova").join(",") === "sense-new",
  JSON.stringify(openPlatformOf("sensenova")?.models),
);

// 同步函数对每一行都一样 —— 上面那条不是「同步什么都不写」蒙过去的。
putRowModels("intern-ai", []);
setRowAuto("intern-ai", true);
syncPlatformModels("intern-ai", ["intern-new"]);
check(
  "同步写进去了",
  rowItems("intern-ai").join(",") === "intern-new",
  JSON.stringify(openPlatformOf("intern-ai")?.models),
);

// 同步也要记「上次拉取的时刻」：0 是「没拉过」，面板照它显示「上次拉取」。
// 刚拉回来的目录不能还说没拉过。
const syncedAt = openPlatformOf("intern-ai")?.models.fetchedAt ?? 0;
check(
  "同步之后 fetchedAt 是刚才（不是 0）",
  syncedAt > 0 && Date.now() - syncedAt < 60_000,
  `${syncedAt} / ${Date.now()}`,
);

// 幂等：目录没变不动 updated_at（那是「最后修改」），但「上次拉取」还是要跟着
// 往前挪 —— 两件事。
const internUpdatedAt = openPlatformOf("intern-ai")?.updatedAt ?? 0;
await new Promise((resolve) => setTimeout(resolve, 5));
syncPlatformModels("intern-ai", ["intern-new"]);
check(
  "同步是幂等的：目录没变就不动 updated_at",
  (openPlatformOf("intern-ai")?.updatedAt ?? 0) === internUpdatedAt,
  `${openPlatformOf("intern-ai")?.updatedAt} / ${internUpdatedAt}`,
);
check(
  "同步是幂等的：拉取时刻仍然跟着往前挪",
  (openPlatformOf("intern-ai")?.models.fetchedAt ?? 0) > syncedAt,
  `${openPlatformOf("intern-ai")?.models.fetchedAt} / ${syncedAt}`,
);

// 老库里那一列写着 0 的那一行：同步照样写（那一列没有人读）。
setRowAuto("intern-ai", false);
syncPlatformModels("intern-ai", ["intern-should-not-land"]);
check(
  "那一列写着 0：同步照样写",
  rowItems("intern-ai").join(",") === "intern-should-not-land",
  JSON.stringify(openPlatformOf("intern-ai")?.models),
);
setRowAuto("intern-ai", true);

// 方言族的厂商行：一样从上游拉，一样写进行里。
putRowModels("qiniu", []);
setRowAuto("qiniu", false);
syncPlatformModels("qiniu", ["qiniu-upstream-1"]);
check(
  "方言族的厂商行：上游那份写进行里",
  rowItems("qiniu").join(",") === "qiniu-upstream-1",
  JSON.stringify(openPlatformOf("qiniu")?.models),
);

/* ------------------------------------------------------------------ *
 * 人工元数据：发布目录的最后一道覆盖
 * ------------------------------------------------------------------ */

// 开放平台的目录从平台那一行来（catalogModelsFromRow），模板平台的从代码表来；
// 人工写的那一层两者都不是 —— 它是注册表在目录出口上加的一层，两条出口都得走
// 得到它。这一节查的正是「表里那一行说了算」这条出口。
const OVER = "override-probe";
insertPlatform(OVER, "openai", "https://probe.example");
putRowModels(OVER, ["row-one", "row-two"]);
const { upsertModelOverrides, deleteModelOverride, listModelOverrides } = await import(
  "../../lib/catalog/model-overrides.ts"
);
/** 写入口是按 id 覆盖、不替人删；这一节要的是「换成这一份」，所以先删干净。 */
const replaceModelOverrides = (platform: string, rows: { id: string; [key: string]: unknown }[]) => {
  for (const row of listModelOverrides(platform)) deleteModelOverride(platform, row.id);
  return upsertModelOverrides(platform, rows as never);
};
const rowBefore = kindOf("openai")!.models(bareRow(OVER));
check(
  "开放平台：行里的目录就是发布的目录",
  rowBefore.map((m) => m.id).join(",") === "row-one,row-two",
  rowBefore.map((m) => m.id).join(","),
);

replaceModelOverrides(OVER, [{ id: "row-one", displayName: "改过的名字", contextWindow: 32768 }]);
const rowAfter = kindOf("openai")!.models(bareRow(OVER));
check("开放平台：人工写的名字盖上了", rowAfter[0]?.displayName === "改过的名字", JSON.stringify(rowAfter[0]));
check("开放平台：人工写的上下文盖上了", rowAfter[0]?.contextWindow === 32768, JSON.stringify(rowAfter[0]));
check(
  "开放平台：没写的那几格不凭空长出来",
  JSON.stringify(rowAfter[0]) === JSON.stringify({ id: "row-one", displayName: "改过的名字", contextWindow: 32768 }),
  JSON.stringify(rowAfter[0]),
);
check("开放平台：没被写的那一条一动不动", JSON.stringify(rowAfter[1]) === JSON.stringify(rowBefore[1]), JSON.stringify(rowAfter[1]));

replaceModelOverrides(OVER, [{ id: "row-three", displayName: "人工加的" }]);
check(
  "开放平台：人工加的模型在末尾",
  kindOf("openai")!
    .models(bareRow(OVER))
    .map((m) => m.id)
    .join(",") === "row-one,row-two,row-three",
  kindOf("openai")!
    .models(bareRow(OVER))
    .map((m) => m.id)
    .join(","),
);
check(
  "开放平台：人工条目不在时不会出现在别的平台上",
  kindOf("openai")!
    .models(bareRow("sensenova"))
    .every((m) => m.id !== "row-three"),
);

replaceModelOverrides(OVER, []);
check(
  "开放平台：清空之后逐字段回到行里的目录",
  JSON.stringify(kindOf("openai")!.models(bareRow(OVER))) === JSON.stringify(rowBefore),
  JSON.stringify(kindOf("openai")!.models(bareRow(OVER))),
);

/* ------------------------------------------------------------------ *
 * 14. 新建平台：目录归上游还是归代码，由平台的族说了算
 * ------------------------------------------------------------------ */

section("14. 新建平台的族");

// 判据只有一处（lib/upstream/platform-catalog.ts 的 platformCategoryOfKind）：方言族一律
// 从上游拉，模拟客户端那一族由代码给出。
// 厂商那五家不再是能新建的一类：建平台被拒（它们名下的存量行由启动时的迁移
// 改成 openai，见 lib/store/index.ts 的 migrateLegacyVendorKinds）。
const VENDOR_KINDS = ["qiniu", "tokenrhythm", "xinghuo", "sensenova", "intern-ai"];
for (const kind of VENDOR_KINDS) {
  const id = `new-${kind}`;
  const created = createOpenPlatform({
    id,
    label: kind,
    baseUrl: upstreamBase,
    kind,
  });
  check(`${kind}：不再能建平台`, created.ok === false, created.message);
  check(`${kind}：那一行没写进表`, openPlatformOf(id) === null, String(openPlatformOf(id)));
  // kind 也从登记表里退场了：迁移之后的行上是 openai，不再有「靠旧 kind 解析」
  // 的存量行。
  check(`${kind}：kind 已从登记表退场`, kindOf(kind) === null, String(kindOf(kind)));
}

// 方言：一样从上游拉。
for (const kind of ["openai", "anthropic"]) {
  const id = `new-dialect-${kind}`;
  const created = createOpenPlatform({
    id,
    label: kind,
    baseUrl: upstreamBase,
    ...(kind === "openai" ? {} : { kind }),
  });
  check(`${kind}：平台建得起来`, created.ok === true, created.message);
  check(
    `${kind}：建出来时没有目录`,
    (openPlatformOf(id)?.models.items ?? []).length === 0,
    JSON.stringify(openPlatformOf(id)?.models),
  );
}

// 模拟客户端：目录由代码给出（行上不预填）。
check(
  "模拟客户端：行上不预填目录",
  (openPlatformOf("minimax")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("minimax")?.models),
);

/* ------------------------------------------------------------------ *
 * 15. 面板的 kind 清单：默认地址取自注册表
 * ------------------------------------------------------------------ */

section("15. ListPlatformKinds 的默认地址");

const kindsAnswer = await adminService.listPlatformKinds!({} as any, {} as any);
const kindsListed = (kindsAnswer.kinds ?? []) as any[];
// 厂商那五家不再提供给新建：面板下拉那一份里没有它们（能建的清单只剩两种
// 方言，见 lib/upstream/platform-catalog.ts）。
for (const one of VENDOR_KINDS) {
  const row = kindsListed.find((k) => k.kind === one);
  check(`${one}：下拉里不再提供`, row === undefined, String(row));
}
// 登记表里也没有它们了：默认地址随 kind 退场，改由迁移写进行里
// （lib/store/index.ts 的 LEGACY_VENDOR_KINDS）；行上地址是不是「我们自己写的」由
// 插件 id 对表判断（lib/core/quota-plugin-registry.ts 的 VENDOR_INFERENCE_BASES）。
check(
  "厂商 kind 已从登记表退场",
  VENDOR_KINDS.every((kind) => kindOf(kind) === null),
  VENDOR_KINDS.map((kind) => `${kind}:${String(kindOf(kind)?.kind ?? "无")}`).join(","),
);
check(
  "下拉里剩下的方言就是那两种",
  kindsListed
    .filter((k) => k.category === "dialect")
    .map((k) => k.kind)
    .join(",") === "openai,anthropic",
  kindsListed.map((k) => `${k.category}:${k.kind}`).join(","),
);
// 并排的一条：接口也不接 —— 「不提供」不是只在界面上藏起来，能建的白名单里
// 已经没有它了。写不进去，所以没有要收尾的行。
let refusedKind = "";
try {
  await adminService.addPlatform!(
    {
      id: "qiniu-rebuilt",
      label: "重建的七牛",
      baseUrl: "https://qiniu.example.test/v1",
      kind: "qiniu",
    } as any,
    {} as any,
  );
} catch (e) {
  refusedKind = String((e as { message?: string })?.message ?? e);
}
check("AddPlatform 不再接受 kind=qiniu", refusedKind !== "", refusedKind);
check("那一行没写进表", openPlatformOf("qiniu-rebuilt") === null, String(openPlatformOf("qiniu-rebuilt")));

/* ------------------------------------------------------------------ *
 * 16. 建平台：额度插件与目录都预填
 * ------------------------------------------------------------------ */

section("16. 建平台时预填额度插件与目录");

// 「建平台时按这一类的默认插件预填」随厂商 kind 退场消失：默认插件写在 kind
// 注册表里，五家退场后没有可建的 kind 带默认插件。存量行上的插件是迁移原样
// 留下的（不按 kind 补）。

// 目录：建平台一律不预填（目录归上游，刷新才拿得到）。
for (const kind of ["openai", "anthropic"]) {
  const id = `prefill-models-${kind}`;
  const created = createOpenPlatform({
    id,
    label: kind,
    baseUrl: upstreamBase,
    kind,
  });
  check(`${kind}：平台建得起来`, created.ok === true, created.message);
  const row = openPlatformOf(id);
  check(
    `${kind}：目录不预填`,
    (row?.models.items ?? []).length === 0,
    JSON.stringify(row?.models.items),
  );
  check(`${kind}：没拉过上游`, row?.models.fetchedAt === 0, String(row?.models.fetchedAt));
}

// 目录归上游的那几家：建的时候目录是空的，等上游那份。
for (const kind of ["openai", "anthropic"]) {
  const id = `prefill-empty-${kind}`;
  const created = createOpenPlatform({
    id,
    label: kind,
    baseUrl: upstreamBase,
    ...(kind === "openai" ? {} : { kind }),
  });
  check(`${kind}：平台建得起来`, created.ok === true, created.message);
  check(
    `${kind}：目录是空的`,
    openPlatformOf(id)?.models.items.length === 0,
    JSON.stringify(openPlatformOf(id)?.models.items),
  );
}

// 用户自己给了目录：那一格已经不在契约里，写不进去 —— 建出来仍然没有目录。
const given = createOpenPlatform({
  id: "prefill-given",
  label: "given",
  baseUrl: upstreamBase,
  models: ["my/model-a", "my/model-b"],
} as never);
check("给了目录的平台建得起来", given.ok === true, given.message);
check(
  "用户给的目录写不进去（目录不是建平台的人说了算）",
  (openPlatformOf("prefill-given")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("prefill-given")?.models.items),
);

// 额度插件没有「给不给」这一说了：按行上的地址认（createOpenPlatform 也不收
// quota_plugin）。地址是哪家厂商的规范推理地址，插件就是哪家；陌生地址就是
// 没有额度，不是「没配好」。
// 插件这一格不存在了：额度插件只看行上的地址。陌生地址（这里的假上游）就是
// 没有额度插件 —— 这正是这条要钉住的行为。
const noPluginCreate = {
  id: "plugin-default",
  label: "陌生地址的平台",
  baseUrl: upstreamBase,
  kind: "openai",
};
const noPluginRow = createOpenPlatform(noPluginCreate);
check("陌生地址的平台照样建得起来", noPluginRow.ok === true, noPluginRow.message);
check("陌生地址那行认不出任何额度插件", openPlatformOf("plugin-default") !== null && quotaPluginForBaseUrl(openPlatformOf("plugin-default")!.baseUrl) === null);

/* ------------------------------------------------------------------ *
 * 17. 三条判别力：目录归上游还是归代码
 * ------------------------------------------------------------------ */

section("17. 目录归上游还是归代码");

// 一、方言族建平台时没有目录，刷新之后目录是上游答的那份。
// 一家原来的厂商平台，迁移之后就是这个形状：kind 是 openai、地址在行上。
const qiniuProbeCreate = {
  id: "qiniu-probe",
  label: "Qiniu Probe",
  baseUrl: upstreamBase,
};
const qiniuProbeCreated = createOpenPlatform(qiniuProbeCreate);
check("方言族的平台建得起来", qiniuProbeCreated.ok === true, qiniuProbeCreated.message);
check(
  "行里没有目录（建平台不预填）",
  (openPlatformOf("qiniu-probe")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("qiniu-probe")?.models),
);
const qiniuProbeAccount = addAccount({ platform: "qiniu-probe" });
check("账号加得起来", qiniuProbeAccount.ok === true, qiniuProbeAccount.message);
setProviderKeys(qiniuProbeAccount.id ?? "", ["sk-qiniu-probe"]); // privacy:allow — 编造的样例
modelsPayload = { data: [{ id: "qiniu-up-1", context_length: 4096 }] };
seen.length = 0;
const qiniuProbeRefresh = await refreshOpenPlatformCatalog("qiniu-probe");
check("刷新拉到了", qiniuProbeRefresh.ok === true, qiniuProbeRefresh.message);
check(
  "目录是上游答的那份",
  openPlatformOf("qiniu-probe")?.models.items.join(",") === "qiniu-up-1",
  JSON.stringify(openPlatformOf("qiniu-probe")?.models.items),
);
check(
  "参数也跟上来",
  openPlatformOf("qiniu-probe")?.models.traits["qiniu-up-1"]?.contextWindow === 4096,
  JSON.stringify(openPlatformOf("qiniu-probe")?.models.traits),
);

// 二、模拟客户端那一族：目录仍来自代码，不因这次改动变空。
const { workbuddyCatalogModels } = await import("../../lib/catalog/catalog-models.ts");
const { workbuddyPublishList } = await import("../../lib/workbuddy/models.ts");
const workbuddyRow = { ...bareRow("workbuddy-cn"), kind: "workbuddy", region: "cn" };
const workbuddyIds = kindOf("workbuddy")!.models(workbuddyRow).map((m) => m.id);
const workbuddyCodeIds = workbuddyCatalogModels(workbuddyPublishList("cn")).map((m) => m.id);
check(
  "模拟客户端的目录仍来自代码（不是空的）",
  workbuddyIds.length > 0,
  JSON.stringify(workbuddyIds),
);
check(
  "模拟客户端的目录与代码那一份逐条一致",
  workbuddyIds.join(",") === workbuddyCodeIds.join(","),
  `${workbuddyIds.join(",")} / ${workbuddyCodeIds.join(",")}`,
);
check(
  "模拟客户端的行上不预填目录",
  (openPlatformOf("workbuddy-cn")?.models.items ?? []).length === 0,
  JSON.stringify(openPlatformOf("workbuddy-cn")?.models),
);

// 三、方言族的刷新一定打上游一次（假上游计数 1）。
const dialectProbeCreated = createOpenPlatform({
  id: "dialect-probe",
  label: "Dialect Probe",
  baseUrl: upstreamBase,
});
check("方言平台的平台建得起来", dialectProbeCreated.ok === true, dialectProbeCreated.message);
const dialectProbeAccount = addAccount({ platform: "dialect-probe" });
check("账号加得起来", dialectProbeAccount.ok === true, dialectProbeAccount.message);
setProviderKeys(dialectProbeAccount.id ?? "", ["sk-dialect-probe"]); // privacy:allow — 编造的样例
// 老库里那一列（models_auto）写着 0 的那一行：判据不是那一列，刷新照样打上游。
store().prepare("UPDATE platform SET models_auto = 0 WHERE id = ?").run("dialect-probe");
check(
  "那一列确实写着 0",
  Number((store().prepare("SELECT models_auto FROM platform WHERE id = ?").get("dialect-probe") as any)?.models_auto) === 0,
  "那一列不是 0，这一节就验不到东西",
);
modelsPayload = { data: [{ id: "dialect-1" }] };
seen.length = 0;
const dialectProbeRefresh = await refreshOpenPlatformCatalog("dialect-probe");
check("刷新拉到了", dialectProbeRefresh.ok === true, dialectProbeRefresh.message);
check(
  "打上游一次（假上游计数 1）",
  modelsHits() === 1,
  JSON.stringify(seen.map((s) => `${s.method} ${s.path}`)),
);
check(
  "目录是上游答的那份",
  openPlatformOf("dialect-probe")?.models.items.join(",") === "dialect-1",
  JSON.stringify(openPlatformOf("dialect-probe")?.models.items),
);

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */
server.close();
upstream.close();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
