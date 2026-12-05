// test/upstream/platform-catalog.ts — 平台的目录归上游还是归代码。
//
//   node --experimental-strip-types test/upstream/platform-catalog.ts
//
// 离线：临时数据目录 + 本进程里的假上游，不发真请求，不碰真凭据。
//
// 查的是 lib/upstream/platform-catalog.ts 那条判据（platformCategoryOfKind）与它
// 影响到的几处：
//   1. 平台表里那几行是迁移留下的样子，启动不改写已有行
//   2. 额度插件按行上的地址认（不是行上有「指名插件」那一格）
//   3. 新建平台的族决定目录从哪来：方言族一律从上游拉，模拟客户端由代码给出
//   4. 建平台不预填目录，也不预填额度插件
//   5. 三条判别力：方言族刷新拿上游那份、模拟客户端仍用代码那份、刷新一定打上游
//
// 从 test/platform/open-platform-kind.ts 按主体搬来。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "platform-catalog-"));
process.env.FACADE_DATA_DIR = tmp;

/* ------------------------------------------------------------------ *
 * 假的上游
 * ------------------------------------------------------------------ */

/** 假上游被问过几次目录（GET /models）。 */
const hits: { method: string; path: string }[] = [];

/** 假上游的 /models 答什么（换形状就改它）。 */
let modelsPayload: unknown = { data: [{ id: "m-1" }, { id: "m-2" }] };

/** 假上游的 /models 答什么状态码（换形状就改它）。 */
let modelsStatus = 200;

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  hits.push({ method: req.method ?? "", path: url.pathname });
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(modelsStatus, { "content-type": "application/json" });
    res.end(JSON.stringify(modelsPayload));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: `no route for ${req.method} ${url.pathname}` }));
});

await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
const upstreamPort = (upstream.address() as { port: number }).port;
const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

/** 假上游被打过几次目录。 */
function modelsHits(): number {
  return hits.filter((s) => s.method === "GET" && s.path.endsWith("/models")).length;
}

/* ------------------------------------------------------------------ *
 * 被查的那几个模块
 * ------------------------------------------------------------------ */

const { store, closeStore } = await import("../../lib/store/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { refreshOpenPlatformCatalog } = await import("../../lib/upstream/open-platform-catalog.ts");
const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugin-registry.ts");
// 登记在组合根：只引叶子拿到的是函数，注册表要有人拉过组合根才有内容。
await import("../../lib/runtime/platform-modules.ts");
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");

/** 一个最小的账号行：这几家的 models() 只看 kind（只有开放平台那一类看平台行）。 */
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

/**
 * 直接写一行平台。
 *
 * 不走 createOpenPlatform：它的 kind 要过「能建哪几种」那张选单（只有两种方言
 * 与预置的模拟客户端）。这里要的是「表里有一行 kind=tokenrhythm 的平台」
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
 * 0. 平台表：厂商那几行不再由代码补
 * ------------------------------------------------------------------ */

section("0. 平台表里的厂商行");

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：后面几节要用的行，
// 测试自己造一行。
// 迁移后的形状：kind=openai，地址取常量表（额度插件按行上的地址认）。
insertVendorPlatform("qiniu", "qiniu");
insertVendorPlatform("tokenrhythm", "tokenrhythm");
insertVendorPlatform("sensenova", "sensenova");
insertVendorPlatform("intern-ai", "intern-ai");
// 模拟客户端那一族的行：面板上能建，目录由代码给出。
insertPlatform("minimax", "minimax", "");
insertPlatform("workbuddy-cn", "workbuddy", "");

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
check(
  "陌生地址那行认不出任何额度插件",
  openPlatformOf("plugin-default") !== null &&
    quotaPluginForBaseUrl(openPlatformOf("plugin-default")!.baseUrl) === null,
);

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
hits.length = 0;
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
  Number(
    (store().prepare("SELECT models_auto FROM platform WHERE id = ?").get("dialect-probe") as any)
      ?.models_auto,
  ) === 0,
  "那一列不是 0，这一节就验不到东西",
);
modelsPayload = { data: [{ id: "dialect-1" }] };
hits.length = 0;
const dialectProbeRefresh = await refreshOpenPlatformCatalog("dialect-probe");
check("刷新拉到了", dialectProbeRefresh.ok === true, dialectProbeRefresh.message);
check(
  "打上游一次（假上游计数 1）",
  modelsHits() === 1,
  JSON.stringify(hits.map((s) => `${s.method} ${s.path}`)),
);
check(
  "目录是上游答的那份",
  openPlatformOf("dialect-probe")?.models.items.join(",") === "dialect-1",
  JSON.stringify(openPlatformOf("dialect-probe")?.models.items),
);

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */
upstream.close();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
